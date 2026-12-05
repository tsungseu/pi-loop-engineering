"""Read exported files independently of the template's writers."""

import json

import cv2
import numpy as np
from pypcd4 import PointCloud


def check(ok, message):
    if not ok:
        raise ValueError(message)


def read(path):
    try:
        return json.loads(path.read_text())
    except Exception as exc:
        raise ValueError(f"{path}: {exc}") from exc


def number(v):
    return type(v) in (int, float) and np.isfinite(v)


def geometry(box):
    for k in ("center", "size"):
        check(all(number(box[k][axis]) for axis in "xyz"), f"invalid {k}")
    check(all(box["size"][k] > 0 for k in "xyz"), "invalid box dimensions")
    check(all(number(box["rotation"][k]) for k in ("roll", "pitch", "yaw")), "invalid orientation")


def score(v):
    check(number(v) and 0 <= v <= 1, "invalid confidence")


def read_3d(out, key, cfg, count, detect_only):
    file = key + ".json"
    det = read((out if detect_only else out / "annotations") / file)
    check(det["num_lidar_pts"] == count, "detection point count")
    labels = det["labels"]
    check(isinstance(labels, list), "labels: expected list")
    for row in labels:
        check(row["type"] in cfg["classes"].values(), "unknown detection class")
        geometry(row["lidar_3d_bbox"])
        score(row["lidar_3d_bbox"]["score"])
    if detect_only:
        return
    trk = read(out / "lidar_trk_annos" / file)
    check(
        trk["time"] == file and trk["object_size"] == len(trk["labels"]) == len(labels), "track frame/count"
    )
    ids = set()
    expected = {}
    for t, det in zip(trk["labels"], labels):
        tid = t["tracker_id"]
        check(type(tid) is int and tid >= 0 and tid not in ids, "invalid or duplicate tracker_id")
        ids.add(tid)
        g = t["lidar_3d_bbox_vcs"]
        geometry(g)
        d = det["lidar_3d_bbox"]
        check(
            t["score"] == d["score"]
            and t["type"] == det["type"]
            and all(g[k] == d[k] for k in ("center", "size", "rotation")),
            "track lost detection fields",
        )
        name = t["type"].lower()
        size, center = g["size"], g["center"]
        ego = name == "car" and np.hypot(center["x"], center["y"]) < 2 and size["x"] > 3 and size["y"] > 1.5
        if name != "none" and not ego:
            expected[tid] = (name, g)
    frames = read(out / "caic_trk_annos" / file)["markResult"]["frames"]
    check(len(frames) == 1 and frames[0]["sources"] == file and frames[0]["frameId"] == 1, "platform source")
    objects = frames[0]["objects"]
    check(len(objects) == len(expected) and {o["objectId"] for o in objects} == set(expected), "platform IDs")
    for obj in objects:
        name, g = expected[obj["objectId"]]
        b = obj["box3d"]
        check(
            type(obj["objectId"]) is int
            and obj["shapeType"] == "cube"
            and obj["label"] == name
            and b["center"] == g["center"]
            and b["rotation"]["z"] == g["rotation"]["yaw"]
            and [b["dimensions"][k] for k in ("length", "width", "height")] == [g["size"][k] for k in "xyz"],
            "platform geometry or class mismatch",
        )


def read_camera(out, cam, path, tasks, cfg):
    image = cv2.imread(str(path))
    check(image is not None, str(path))
    h, w = image.shape[:2]
    base = out / "detect2d" / cam
    for task, folder in (("boxes2d", "det"), ("lanes", "seg")):
        if task not in tasks:
            continue
        j = read(base / folder / "json" / (path.stem + ".json"))
        check((j["height"], j["width"], j["image_key"]) == (h, w, path.stem), "camera image identity")
        if task == "boxes2d":
            check(isinstance(j["objects"], list), "objects must be a list")
            for i, obj in enumerate(j["objects"]):
                b = obj["rect_data"]
                check(
                    all(type(b[k]) is int for k in ("left", "top", "right", "bottom")),
                    "pixel coordinate type",
                )
                check(0 <= b["left"] < b["right"] <= w and 0 <= b["top"] < b["bottom"] <= h, "pixel bounds")
                score(b["score"])
                check(obj["id"] == i and obj["label"] in cfg["classes"].values(), "2D id/class")
        else:
            for obj in j["originalAnswer"]["result"][0]["elements"]:
                check(
                    obj["markType"] == "area"
                    and obj["attribute"] in cfg["lane_classes"].values()
                    and len(obj["points"]) >= 3
                    and all(0 <= p["x"] < w and 0 <= p["y"] < h for p in obj["points"]),
                    "invalid lane polygon",
                )


def validate_output(clip, out, cfg, detect_only=False):
    tasks = {"boxes3d"} if detect_only else set(cfg["tasks"])
    camera_only = tasks <= {"boxes2d", "lanes"}
    pc = sorted((clip / "data").glob("*.json") if camera_only else (clip / "perception").glob("*.pcd"))
    check(pc, f"{clip}: no source frames")
    keys = {p.stem for p in pc}
    for name in [""] if detect_only else ["annotations", "lidar_trk_annos", "caic_trk_annos"]:
        if "boxes3d" in tasks:
            check({p.stem for p in (out / name).glob("*.json")} == keys, f"{out / name}: wrong frame set")
    expected_files = set()
    for p in pc:
        try:
            key = p.stem
            n = 0 if camera_only else PointCloud.from_path(p).points
            if "boxes3d" in tasks:
                read_3d(out, key, cfg, n, detect_only)
                dirs = [""] if detect_only else ["annotations", "lidar_trk_annos", "caic_trk_annos"]
                expected_files.update(out / d / (key + ".json") for d in dirs)
            if tasks.intersection({"boxes2d", "lanes"}):
                sensors = read(clip / "data" / (key + ".json"))["sensors"]
                for cam in cfg["cameras"]:
                    ts = sensors[f"/{cam}/image_raw/compressed"]["time"]
                    read_camera(out, cam, clip / cam / (ts + ".jpg"), tasks, cfg)
                    for task, d in (("boxes2d", "det"), ("lanes", "seg")):
                        if task in tasks:
                            expected_files.add(out / "detect2d" / cam / d / "json" / (ts + ".json"))
            if "point_semantics" in tasks:
                base = out / "seg_results"
                path = base / (key + ".bin")
                ids = np.fromfile(path, np.int8).astype(np.int32)
                frame = read(base / (key + ".json"))["markResult"]["frames"][0]
                seg = frame["segmentation"]
                check(
                    len(ids) == n and not np.any(ids < -1) and seg["labelsType"] == "uint16",
                    "point label layout",
                )
                mapped = [cfg["semantic_map"][255 if i == -1 else i] for i in ids]
                check(seg["labels"][::2] == mapped and seg["labels"][1::2] == [0] * n, "point label order")
                check(
                    seg["labelsMapping"] == {str(k): v for k, v in cfg["semantic_names"].items()}
                    and seg["labelPointsCount"] == {str(k): mapped.count(k) for k in cfg["semantic_names"]},
                    "point label mapping/count",
                )
                expected_files.update([path, base / (key + ".json")])
            if "point_instances" in tasks:
                path = out / "instances" / "00" / "predictions" / (key + ".label")
                check(path.stat().st_size == n * 4, "instance label count")
                expected_files.add(path)
        except Exception as exc:
            raise ValueError(f"{out}, frame {p.stem}: {exc}") from exc
    found = {p for p in out.rglob("*") if p.is_file()}
    check(found == expected_files, f"{out}: unexpected/missing outputs {found ^ expected_files}")
