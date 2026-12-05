import argparse
from collections import Counter
from contextlib import ExitStack
from datetime import datetime, timezone
import json
from pathlib import Path
import sys
import uuid
from zipfile import BadZipFile

from mcap.writer import CompressionType
from mcap_protobuf.writer import Writer

from .backend import LocalModels, bind, select_roi
from .common import read, require, save, state_path
from .inputs import Sources
from .preview import cloud_message, image_message, layout, mask_image, overlays
from .templates.annotations import write_rectangles
from .lidar_export import LidarExport, TRACKING


def checkpoints(engine, image, det, entry):
    results = {"det": det}
    for role in ("weather", "lanes", "scenario", "domain"):
        results[role] = engine.infer(role, image)
    crop, reason = select_roi(entry, det["detections"], image.size)
    if crop:
        cut = image.crop(crop)
        results["lamp"] = dict(
            engine.infer("lamp", cut), roi=crop, source=entry["source"], ego_lane=True
        )
    return results, reason


def produce(root, dest, cfg, options):
    engine = LocalModels(cfg)
    with ExitStack() as stack:
        stack.callback(engine.close)
        src = Sources(Path(cfg["repo"]), root, options, stack)
        lidar = None
        lidar_info = "no_lidar_model_bound" if src.cloud else "no_point_cloud_input"
        binding = state_path().with_name("lidar.json")
        if src.cloud and binding.exists():
            from .centerpoint import Tiny

            model = Tiny(read(binding))
            stack.callback(model.close)
            lidar = LidarExport(model, dest / "labels")
            lidar_info = dict(model=model.identity, tracking=TRACKING, frames=lidar.frames)
        rows = stack.enter_context((dest / "model-results.jsonl").open("x"))
        stream = stack.enter_context((dest / "preview.mcap").open("xb"))
        writer = stack.enter_context(Writer(stream, compression=CompressionType.LZ4, enable_crcs=True))
        counts, index = Counter(), {cam: [] for cam in src.tables}
        roi_table = options.get("ego_lamps", {})
        allowed = {str(n) for n in src.anchors}
        require(not set(roi_table) - allowed, "ROI timestamp outside front checkpoints")
        if roi_table:
            require(options.get("clip_id") == root.name, "ROI context clip_id mismatch")

        def write(topic, msg, ns):
            writer.write_message(topic, msg, log_time=ns, publish_time=ns, sequence=counts[topic])
            counts[topic] += 1

        for ns, camera, key, payload in src.events():
            if not camera:
                write("/lidar/points", cloud_message(payload, ns), ns)
                if lidar is not None:
                    write("/lidar/boxes", lidar.emit(ns, key, payload, src.scan_poses.get(ns)), ns)
                continue
            prefix = "/camera/" + camera
            det = engine.infer("det", payload)
            rects = [
                (d["label"], d["score"], d["xyxy"])
                for d in det["detections"]
                if int(d["xyxy"][0]) < int(d["xyxy"][2]) and int(d["xyxy"][1]) < int(d["xyxy"][3])
            ]
            record = write_rectangles(dest / "labels", camera, key, *payload.size, rects)
            annotations = overlays(record, ns)
            if camera == src.front and ns in src.anchors:
                results, reason = checkpoints(engine, payload, det, roi_table.get(str(ns)))
                for role, spec in engine.specs.items():
                    result = results.get(role)
                    row = dict(
                        role=role,
                        camera=camera,
                        capture_ns=ns,
                        checkpoints=src.anchors[ns],
                        backend=spec["backend"],
                        sha256=spec["sha256"],
                        result=result,
                        status="ok" if result is not None else reason,
                    )
                    rows.write(json.dumps(row, allow_nan=False) + "\n")
                caption = " | ".join(
                    f"{k}: {results[k]['label']} {results[k]['score']:.2f}"
                    for k in ("weather", "scenario")
                )
                caption += " | lamp: " + (reason or results["lamp"]["label"])
                text = annotations.texts.add(text=caption, font_size=30)
                text.timestamp.FromNanoseconds(ns)
                text.position.x, text.position.y = 10, 35
                text.text_color.r = text.text_color.g = text.text_color.b = text.text_color.a = 1
                text.background_color.a = 0.8
                write(
                    prefix + "/masks",
                    image_message(mask_image(payload, results), ns, camera, "png"),
                    ns,
                )
            write(prefix + "/image", image_message(payload, ns, camera), ns)
            write(prefix + "/annotations", annotations, ns)
            index[camera].append([ns, key])
            if sum(map(len, index.values())) % 500 == 0:
                print(f"Processed {sum(map(len, index.values()))} images", flush=True)
        for cam, table in src.tables.items():
            require([r[0] for r in index[cam]] == table, f"{cam}: camera timeline differs")
        save(dest / "layout.json", layout(src.tables, src.front, src.cloud, lidar is not None))
        save(
            dest / "manifest.json",
            dict(
                version=1,
                source=str(root),
                kind=src.kind,
                inputs=src.fingerprints(),
                deployment=cfg,
                models={k: v["sha256"] for k, v in engine.specs.items()},
                counts=counts,
                frames=index,
                front=src.front,
                checkpoints=src.anchors,
                pairs=src.pairs,
                calibration=src.calibration,
                options=options,
                geometry="DIAGNOSTIC_ONLY" if src.kind == "m18" else "Clip VCS",
                lidar_detection=lidar_info,
            ),
        )


def run(args):
    cfg = read(state_path())
    root = Path(args.dataset).resolve(strict=True)
    options = read(args.config) if args.config else {}
    require(
        isinstance(options, dict)
        and not set(options) - {"front_camera", "cameras", "clip_id", "ego_lamps"},
        "unknown config fields",
    )
    require(
        not ("cameras" in options and not (root / "data").is_dir()), "M18 uses the seven-camera profile"
    )
    name = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ") + "-" + uuid.uuid4().hex[:8]
    out = (args.output or Path("runs/scaling-me") / root.name / name).resolve()
    require(
        not out.is_relative_to(root) and not root.is_relative_to(out), "result path overlaps dataset"
    )
    require(not out.exists(), f"output already exists: {out}")
    tmp = out.with_name(out.name + ".partial")
    tmp.mkdir(parents=True, exist_ok=False)
    try:
        produce(root, tmp, cfg, options)
        from .verify import verify

        save(tmp / "verification.json", verify(tmp, cfg["repo"]))
        require(not out.exists(), f"output already exists: {out}")
        tmp.rename(out)
    except BaseException as exc:
        save(tmp / "failure.json", dict(error=str(exc), type=type(exc).__name__))
        raise
    for item in ("labels", "preview.mcap", "layout.json", "verification.json"):
        print(out / item)


def main():
    argv = sys.argv[1:]
    parser = argparse.ArgumentParser(
        prog="scaling-me",
        description="Offline pre-annotation. Commands: prepare-models, prepare-lidar, verify, or DATASET.",
    )
    try:
        if argv[:1] == ["prepare-models"]:
            parser.add_argument("--manifest", type=Path, required=True)
            parser.add_argument("--runner-dir", type=Path, required=True)
            parser.add_argument("--mdas-root", type=Path, default=Path.cwd())
            args = parser.parse_args(argv[1:])
            cfg = bind(args.mdas_root, args.manifest, args.runner_dir)
            engine = LocalModels(cfg)
            engine.close()
            save(state_path(), cfg)
            print(f"Verified six local models; binding saved to {state_path()}")
        elif argv[:1] == ["prepare-lidar"]:
            from .centerpoint import bind_bundle, Tiny

            parser.add_argument("--bundle", type=Path, required=True)
            cfg = bind_bundle(parser.parse_args(argv[1:]).bundle)
            model = Tiny(cfg)
            model.close()
            save(state_path().with_name("lidar.json"), cfg)
            print(f"Verified {len(cfg['verified_models'])} 3D model inventories; bound {cfg['model']}")
        elif argv[:1] == ["verify"]:
            from .verify import verify

            parser.add_argument("run_dir", type=Path)
            result = verify(parser.parse_args(argv[1:]).run_dir)
            print(json.dumps(result, ensure_ascii=False))
        else:
            parser.add_argument("dataset")
            parser.add_argument("--config", type=Path)
            parser.add_argument("--output", type=Path)
            run(parser.parse_args(argv))
    except (OSError, ValueError, KeyError, RuntimeError, ImportError, BadZipFile) as exc:
        parser.exit(1, f"scaling-me: {exc}\n")


if __name__ == "__main__":
    main()
