"""Run negative fixtures in the smoke test's temporary workspace."""

import json
import shutil

import numpy as np
import yaml

from readback import check


def rejects(action, expected):
    try:
        action()
    except Exception as exc:
        check(expected in str(exc), f"expected {expected!r}, got {exc!r}")
        return
    raise ValueError(f"expected failure containing {expected!r}")


def exercise(module, cfg, clip, temp):
    import copy
    from smoke import KEYS

    path = temp / "negative.yaml"
    path.write_text(yaml.safe_dump(cfg))
    # Capture exactly what the backend sees, including non-identity calibration.
    first = module.load_frame(clip / "perception" / (KEYS[0] + ".pcd"), cfg, True)
    view = first.views["front_wide"]
    cam = view.Tx @ [10.0, 1.0, 2.0, 1.0]
    uv = view.K @ cam[:3]
    check(np.allclose(uv[:2] / uv[2], [48.0, 15.6]), "camera projection direction or intrinsics")
    check(np.array_equal(first.points[:, 3], [1, 1, 0]), "intensity field lookup")
    from importlib import import_module

    algorithms = import_module(".annotations", module.__package__)
    long_box = np.array([0.0, 0.0, 0.0, 4.0, 1.0, 1.0, 0.0])
    turned = long_box.copy()
    turned[6] = np.pi / 2
    check(np.isclose(algorithms.iou(long_box, turned), 1 / 7), "rotated BEV IoU")
    rows = [dict(box=long_box, score=0.39, class_id=0)]
    check(not algorithms.detections(rows, cfg), "independent score threshold")
    bad_data = clip / "data" / (KEYS[-1] + ".json")
    original = bad_data.read_text()
    damaged = json.loads(original)
    damaged["sensors"]["/front_wide/image_raw/compressed"]["Tx"] = [[1]]
    bad_data.write_text(json.dumps(damaged))
    out = temp / "broken-result"
    runner = module.Plugin(path)
    try:
        rejects(lambda: runner.run(clip, out), "Tx")
        check(
            not out.exists() and runner.backend is None, "partial result or leaked backend after failed tail"
        )
    finally:
        bad_data.write_text(original)

    def missing(batch):
        return []

    def bad_score(batch):
        result = baseline(batch)
        result[0]["boxes3d"][0]["score"] = float("nan")
        return result

    def duplicate(batch):
        result = baseline(batch)
        for pred in result:
            for row in pred["boxes3d"]:
                row["track_id"] = 41
            if pred["boxes3d"]:
                other = copy.deepcopy(pred["boxes3d"][0])
                other["box"][0] += 20
                pred["boxes3d"].append(other)
        return result

    camera_clip = temp / "camera-only"
    shutil.copytree(clip / "data", camera_clip / "data")
    shutil.copytree(clip / "front_wide", camera_clip / "front_wide")
    camera_cfg = dict(cfg, tasks=["boxes2d", "lanes"])
    path.write_text(yaml.safe_dump(camera_cfg))
    try:
        from readback import validate_output

        out_images = runner.run(camera_clip, temp / "camera-results")
        validate_output(camera_clip, out_images, camera_cfg)
    finally:
        runner.close()
    cfg = copy.deepcopy(cfg)
    cfg["tracking"]["mode"] = "passthrough"
    path.write_text(yaml.safe_dump(cfg))
    for modify, expected in (
        (missing, "cardinality"),
        (bad_score, "score"),
        (duplicate, "duplicate track_id"),
    ):
        runner.configure()
        baseline = runner.backend.predict
        runner.backend.predict = modify
        rejects(lambda: runner.run(clip, out), expected)
        check(not out.exists() and runner.backend is None, f"incomplete cleanup: {expected}")
    # Keep backend-supplied IDs, including zero, across a gap.
    runner.configure()
    baseline = runner.backend.predict

    def preserve(batch):
        predictions = baseline(batch)
        for pred in predictions:
            for row in pred["boxes3d"]:
                row["track_id"] = 0
        return predictions

    runner.backend.predict = preserve
    try:
        runner.run(clip, temp / "ids")
        for key in (KEYS[0], KEYS[-1]):
            f = json.loads((temp / "ids/caic_trk_annos" / (key + ".json")).read_text())
            check(f["markResult"]["frames"][0]["objects"][0]["objectId"] == 0, "ID zero lost")
    finally:
        runner.close()


def compare_upstream(root, out, clip):
    import runpy
    from smoke import KEYS

    convert = runpy.run_path(
        str(root / "projects/Dongfeng_utils/scripts/dongfeng_dataset_detect3d_convert_lidar_trk_annos.py")
    )["convert_single_file"]
    read_seg = runpy.run_path(str(root / "projects/Pointcept/seg_io.py"))["read_seg_bin"]
    for key in KEYS:
        filename = key + ".json"
        official = convert(str(out / "lidar_trk_annos" / filename))
        actual = json.loads((out / "caic_trk_annos" / filename).read_text())
        # The upstream converter serializes distance as a string. Compare the measurement.
        for doc in (official, actual):
            for obj in doc["markResult"]["frames"][0]["objects"]:
                obj["box3d"]["distance"] = round(float(obj["box3d"]["distance"]), 8)
        check(actual == official, f"{filename}: platform converter disagreement")
        ids = read_seg(str(out / "seg_results" / (key + ".bin")), n_points=3)
        check(
            ids.tolist() == ([0, 0, 0] if key == KEYS[1] else [1, 1, 0]), f"{key}: upstream semantic readback"
        )
