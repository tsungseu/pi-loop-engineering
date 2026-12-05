"""Exercise a real single-node graph or an isolated, real Redis/RQ worker."""

import importlib
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import time

import yaml

from readback import check, validate_output
from smoke import make_clip


def run_host(kind, upstream, folder, names, temp, switch):
    clip = make_clip(temp / "host-clip")
    sys.path.insert(0, str(upstream))
    cfg = importlib.import_module(folder.name + ".plugin_template").checked_config(
        folder / "plugin_template.yaml"
    )
    if kind == "graph":
        previous = Path.cwd()
        (temp / "runs/log/app").mkdir(parents=True)
        try:
            os.chdir(temp)
            from src.core.base.module_graph import TaskGraphManage
        finally:
            os.chdir(previous)
        adapter = importlib.import_module(folder.name + ".graph_plugin")
        cls = getattr(adapter, names["graph"])
        root = adapter.CAIC_DATA_KNOWLEDGE_PIPELINE
        registered = [
            name
            for name, entry in root.module_dict.items()
            if entry is cls and adapter.PLUGIN_NODES.module_dict.get(name) is cls
        ]
        check(registered, "node class must be registered in both the host and standalone scope")
        node_name = registered[0]
        graph_cfg = temp / "single_node.py"
        graph_cfg.write_text(
            f"custom_imports = dict(imports=['{adapter.__name__}'], allow_failed_imports=False)\n"
            f"data_knowledge_pipeline_graph = dict(modules_names=[{node_name!r}], dependencies_map={{}})\n"
        )
        with adapter.CAIC_DATA_KNOWLEDGE_PIPELINE.switch_scope_and_registry(adapter.PLUGIN_NODES.scope):
            graph = TaskGraphManage(str(graph_cfg))
        graph.run({"detect_path": str(clip)})
        validate_output(clip, clip / "annotations", cfg, True)
        graph.graph.modules[node_name].runner.plugin.close()
        return
    worker_queue(upstream, folder, temp, clip, cfg, switch)


def worker_queue(upstream, folder, temp, clip, cfg, switch):
    import redis
    from rq import Queue

    binary = shutil.which("redis-server") or str(Path(sys.executable).parent / "redis-server")
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    env = dict(
        os.environ,
        REDIS_HOST="127.0.0.1",
        REDIS_PORT=str(port),
        PYTHONPATH=os.pathsep.join(
            map(str, [upstream / "projects/DetectionService", upstream, folder.parent])
        ),
    )
    db = redis.Redis(host="127.0.0.1", port=port, socket_timeout=2)
    server = subprocess.Popen(
        [
            binary,
            "--bind",
            "127.0.0.1",
            "--port",
            str(port),
            "--dir",
            str(temp),
            "--save",
            "",
            "--appendonly",
            "no",
        ],
        stdout=subprocess.DEVNULL,
    )
    worker = None
    try:
        for _ in range(100):
            check(server.poll() is None, "isolated Redis exited")
            try:
                if db.ping():
                    break
            except redis.ConnectionError:
                time.sleep(0.05)
        check(db.info("server")["process_id"] == server.pid, "isolated Redis PID mismatch")
        queue = Queue("scaling_me_smoke", connection=db)
        active = temp / "worker.yaml"
        active_cfg = dict(cfg, backend=dict(cfg["backend"]))
        options = dict(active_cfg["backend"]["options"])
        if "model_path" in options:
            options["model_path"] = str((folder / options["model_path"]).resolve())
        active_cfg["backend"]["options"] = options
        active.write_text(yaml.safe_dump(active_cfg))
        jobs = [("valid", clip, b"completed")]
        if switch:
            jobs.append(("switch", make_clip(temp / "reload-clip"), b"completed"))
        jobs.append(("missing", temp / "absent", b"failed"))
        with (temp / "worker.log").open("w+") as log:
            worker = subprocess.Popen(
                [
                    sys.executable,
                    "-m",
                    folder.name + ".worker_plugin",
                    "--queue",
                    queue.name,
                    "--config",
                    str(active),
                ],
                env=env,
                cwd=temp,
                stdout=log,
                stderr=subprocess.STDOUT,
            )
            for tid, input_dir, expected in jobs:
                if tid == "switch":
                    # The ONNX smoke prepared active.yaml and tiny.onnx in this workspace.
                    replacement = temp / "reload.yaml"
                    shutil.copyfile(temp / "active.yaml", replacement)
                    replacement.replace(active)
                queue.enqueue("worker.detect3d_worker.execute", tid, str(input_dir))
                for _ in range(300):
                    if db.hget("det3d:task:" + tid, "steps.detect3d") == expected:
                        break
                    if worker.poll() is not None:
                        break
                    time.sleep(0.1)
                if db.hget("det3d:task:" + tid, "steps.detect3d") != expected:
                    log.seek(0)
                    raise RuntimeError(f"worker state for {tid}: {log.read()[-1800:]}")
                if expected == b"completed":
                    validate_output(
                        input_dir, input_dir / "annotations_caic", yaml.safe_load(active.read_text()), True
                    )
                if tid == "switch":
                    from readback import read
                    from smoke import KEYS

                    row = read(input_dir / "annotations_caic" / (KEYS[0] + ".json"))["labels"][0]
                    check(abs(row["lidar_3d_bbox"]["score"] - 0.83) < 1e-6, "worker did not activate ONNX")
    finally:
        for process in (worker, server):
            if process is not None and process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()
