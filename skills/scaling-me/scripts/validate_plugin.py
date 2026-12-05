#!/usr/bin/env python3
"""Check a trusted, copied plugin package and optionally execute isolated smoke tests."""

import argparse
import ast
import importlib
from pathlib import Path
import re
import sys
import tempfile

import yaml

from readback import check, validate_output

COUPLED = re.compile(
    r"(?:projects[./](?:Centerpoint|LidarLM|Pointcept|TrafficLight|Detect2D|Segment2D)(?:[./]|$)"
    r"|front_1st(?:crop)?large_|traced_(?:ped|veh|rear|cyc)_model|roadblock_res50_epoch|laneline_1920_headv3"
    r"|vision_postprocess|build_jit_engine|lidar_postprocess|fusion_postprocess"
    r"|/gemini(?:-gpfs)?/|/opt/autolabel/|(?:obs|s3)://[^\s]*smart_unilabel)",
    re.I,
)
BINARY = re.compile(r"\.(?:pth|pt|ckpt|onnx|engine|plan|safetensors)(?:$|[?#])", re.I)


def scan(folder):
    names = {}
    for name in ("plugin_template.py", "plugin_template.yaml", "graph_plugin.py", "worker_plugin.py"):
        check((folder / name).is_file(), f"{folder}: missing {name}")
    for path in sorted(folder.rglob("*")):
        if not path.is_file() or path.suffix not in {".py", ".yaml", ".yml", ".json"}:
            continue
        if path.suffix == ".py":
            tree = ast.parse(path.read_text(), str(path))
            literals = []
            for node in ast.walk(tree):
                if isinstance(node, (ast.Import, ast.ImportFrom, ast.Call, ast.Attribute)):
                    # Inspect executable imports/callees, including unquoted module paths.
                    fragment = ast.unparse(node.func if isinstance(node, ast.Call) else node)
                    check(not COUPLED.search(fragment), f"{path}:{node.lineno}: upstream coupling")
                if isinstance(node, ast.Constant) and isinstance(node.value, str):
                    literals.append(node.value)
                if isinstance(node, ast.Call) and ast.unparse(node.func).split(".")[-1] in {
                    "InferenceSession",
                    "load",
                    "load_model",
                    "from_pretrained",
                }:
                    values = [*node.args, *(kw.value for kw in node.keywords)]
                    if any(
                        isinstance(v, ast.Constant) and isinstance(v.value, str) and BINARY.search(v.value)
                        for v in values
                    ):
                        raise ValueError(f"{path}:{node.lineno}: configure model_path in YAML")
            if path.name == "graph_plugin.py":
                candidates = [
                    n.name
                    for n in tree.body
                    if isinstance(n, ast.ClassDef)
                    and any(
                        isinstance(dec, ast.Call)
                        and ast.unparse(dec.func) == "CAIC_DATA_KNOWLEDGE_PIPELINE.register_module"
                        for dec in n.decorator_list
                    )
                ]
                check(len(candidates) == 1, f"{path}: expected one project-registered graph node")
                names["graph"] = candidates[0]
            if path.name == "worker_plugin.py":
                candidates = [
                    n.name
                    for n in tree.body
                    if isinstance(n, ast.ClassDef)
                    and any(ast.unparse(base) == "BaseWorker" for base in n.bases)
                    and any(isinstance(fn, ast.FunctionDef) and fn.name == "execute" for fn in n.body)
                ]
                check(len(candidates) == 1, f"{path}: expected one BaseWorker with execute")
                names["worker"] = candidates[0]
        else:
            literals = [str(yaml.safe_load(path.read_text()))]
        for value in literals:
            check(
                not COUPLED.search(value)
                and not re.search(r"https?://[^\s'\"<>]+\.(pt|pth|onnx|engine|ckpt)\b", value, re.I),
                f"{path}: source-specific runtime, storage path or weight URL",
            )
    return names


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("plugin_dir", type=Path)
    parser.add_argument("--config", type=Path)
    parser.add_argument("--smoke", choices=["mock", "onnx"])
    parser.add_argument("--upstream-root", type=Path)
    parser.add_argument("--host", choices=["graph", "worker"])
    parser.add_argument("--clip", type=Path)
    parser.add_argument("--check-output", type=Path)
    parser.add_argument("--detect-only", action="store_true")
    args = parser.parse_args()
    folder = args.plugin_dir.resolve()
    check(folder.name.isidentifier(), "give the copied Python package an importable directory name")
    check(bool(args.clip) == bool(args.check_output), "supply both --clip and --check-output")
    check(not args.host or args.upstream_root, "--host requires --upstream-root")
    names = scan(folder)
    sys.path.insert(0, str(folder.parent))
    module = importlib.import_module(folder.name + ".plugin_template")
    path = (args.config or folder / "plugin_template.yaml").resolve()
    check(not COUPLED.search(path.read_text()), f"{path}: source-specific backend configuration")
    cfg = module.checked_config(path)
    backend_module, fn = cfg["backend"]["factory"].split(":")
    factory = getattr(importlib.import_module(backend_module, folder.name), fn)
    check(callable(factory), f"{path}: factory is not callable")
    print("OK package, source scan, configured factory and static host declarations")
    if args.clip:
        validate_output(args.clip, args.check_output, cfg, args.detect_only)
        print("OK supplied outputs")
    with tempfile.TemporaryDirectory(prefix="scaling-me-") as temp:
        temp = Path(temp)
        if args.smoke:
            from smoke import run

            fixture = run(module, path, temp, args.smoke)
            if args.upstream_root:
                from check_failures import compare_upstream

                compare_upstream(args.upstream_root, temp / "mock", fixture)
                print("OK upstream platform converter and semantic reader")
            print(f"OK {args.smoke} full-chain fixture")
        if args.host:
            from host_check import run_host

            run_host(args.host, args.upstream_root.resolve(), folder, names, temp, args.smoke == "onnx")
            print(f"OK native {args.host} fixture")


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(f"FAIL {type(exc).__name__}: {exc}", file=sys.stderr)
        sys.exit(1)
