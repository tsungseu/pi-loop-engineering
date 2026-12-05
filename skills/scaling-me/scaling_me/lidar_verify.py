"""Validate model provenance, Clip 3D files and native Foxglove geometry."""
import math
import hashlib
from zipfile import ZipFile
import json

import numpy as np
from foxglove_schemas_protobuf.SceneUpdate_pb2 import SceneUpdate
from foxglove_schemas_protobuf.SceneEntityDeletion_pb2 import SceneEntityDeletion

from .common import require, sha
from .inputs import nanoseconds


def load_boxes(root, m):
    info = m["lidar_detection"]
    if not isinstance(info, dict):
        require(
            info in ("no_lidar_model_bound", "no_point_cloud_input", "pending_real_3d_backend"),
            "invalid LiDAR detection state",
        )
        return {}, set(), {}
    model = info["model"]
    require(sha(model["bundle"]) == model["bundle_sha256"], "LiDAR bundle digest differs")
    with ZipFile(model["bundle"]) as archive:
        lock = json.loads(archive.read("hf_models.lock.json"))["models"][model["model"]]
    require(
        lock["revision"] == model["revision"]
        and model["weights"]
        == {f["repo_path"]: f["sha256"] for f in lock["files"] if f["kind"] == "weight"},
        "3D model identity",
    )
    require([x["ns"] for x in info["frames"]] == [r["scan_ns"] for r in m["pairs"]], "3D scan coverage")
    expected, scenes, ids_seen = set(), {}, set()
    label_hash = hashlib.sha256()
    boxes = tracked_boxes = 0
    for frame in info["frames"]:
        ns, key = frame["ns"], frame["key"]
        require(nanoseconds(key) == ns, "3D label timestamp")

        def get(directory):
            path = root / "labels" / directory / (key + ".json")
            expected.add(path)
            raw = path.read_bytes()
            label_hash.update(
                str(path.relative_to(root)).encode() + b"\0" + hashlib.sha256(raw).digest()
            )
            return json.loads(raw)

        det = get("annotations")
        rows = det["labels"]
        require(len(rows) == frame["boxes"] and det["num_lidar_pts"] >= 0, "3D detection count")
        tracks, cubes = [], {}
        if frame["tracked"]:
            trk = get("lidar_trk_annos")
            tracks = trk["labels"]
            pose = trk["TX_V_M"]
            position = [pose["pos"][k] for k in "xyz"]
            quat = [pose["quat"][k] for k in "xyzw"]
            require(
                np.isfinite(position + quat).all() and np.isclose(np.linalg.norm(quat), 1, atol=1e-4),
                "3D track pose",
            )
            (platform,) = get("caic_trk_annos")["markResult"]["frames"]
            cubes = {v["objectId"]: v for v in platform["objects"]}
            require(
                trk["time"] == key + ".json"
                and platform["sources"] == trk["time"]
                and len(tracks) == trk["object_size"] == len(rows)
                and len(cubes) == len(platform["objects"]),
                "3D tracked frame mismatch",
            )
            require(len({v["tracker_id"] for v in tracks}) == len(rows), "duplicate track ID")
        entities = {}
        for i, row in enumerate(rows):
            label, geom = row["type"], row["lidar_3d_bbox"]
            center, size, yaw = geom["center"], geom["size"], geom["rotation"]["yaw"]
            score = geom["score"]
            box = [*[center[k] for k in "xyz"], *[size[k] for k in "xyz"], yaw]
            require(
                label and 0 <= score <= 1 and np.isfinite(box).all() and min(box[3:6]) > 0,
                "3D geometry",
            )
            obj_id = f"frame-{ns}-{i}"
            if tracks:
                t = tracks[i]
                tid = t["tracker_id"]
                tgeom = t["lidar_3d_bbox_vcs"]
                require(
                    type(tid) is int
                    and tid > 0
                    and t["type"] == label
                    and t["score"] == score
                    and np.isfinite([tgeom["vel"]["x"], tgeom["vel"]["y"]]).all()
                    and all(geom[k] == tgeom[k] for k in ("center", "size", "rotation")),
                    "3D track geometry",
                )
                ids_seen.add(tid)
                tracked_boxes += 1
                obj_id = f"track-{tid}"
                ego = (
                    label.lower() == "car" and math.hypot(*box[:2]) < 2 and box[3] > 3 and box[4] > 1.5
                )
                if not ego and label.lower() != "none":
                    platform = cubes.pop(tid)
                    cube = platform["box3d"]
                    require(
                        platform["label"] == label.lower()
                        and cube["center"] == center
                        and [cube["dimensions"][k] for k in ("length", "width", "height")] == box[3:6]
                        and cube["rotation"]["z"] == yaw,
                        "3D platform geometry",
                    )
            entities[obj_id] = (label, score, box)
        require(not cubes, "extra platform cubes")
        scenes[ns] = (det["num_lidar_pts"], entities)
        boxes += len(rows)
    return (
        scenes,
        expected,
        dict(
            detection_scans=len(scenes),
            boxes3d=boxes,
            tracked_boxes=tracked_boxes,
            distinct_track_ids=len(ids_seen),
            labels3d_sha256=label_hash.hexdigest(),
        ),
    )


def verify_scene(data, ns, expected):
    msg = SceneUpdate.FromString(data)
    (clear,) = msg.deletions
    require(
        clear.type == SceneEntityDeletion.ALL and clear.timestamp.ToNanoseconds() == ns, "scene reset"
    )
    require(
        {e.id for e in msg.entities} == set(expected) and len(msg.entities) == len(expected),
        "scene IDs",
    )
    for e in msg.entities:
        label, score, box = expected[e.id]
        (cube,) = e.cubes
        (text,) = e.texts
        p, q = cube.pose.position, cube.pose.orientation
        require(
            e.frame_id == "vehicle"
            and e.timestamp.ToNanoseconds() == ns
            and {v.key: v.value for v in e.metadata} == {"class": label, "score": str(score)}
            and [p.x, p.y, p.z, cube.size.x, cube.size.y, cube.size.z] == box[:6]
            and [q.x, q.y] == [0, 0]
            and np.allclose([q.z, q.w], [math.sin(box[6] / 2), math.cos(box[6] / 2)])
            and text.text == f"{e.id} {label} {score:.2f}",
            "Foxglove 3D annotation differs",
        )
    return msg


def point_support(points, entities):
    """Count observed returns inside each oriented box at an audit sweep."""
    counts = []
    for _, _, (x, y, z, length, width, height, yaw) in entities.values():
        # A conservative square avoids rotating the whole dense scan per prediction.
        radius = math.hypot(length, width) / 2
        nearby = points[
            (np.abs(points[:, 0] - x) <= radius)
            & (np.abs(points[:, 1] - y) <= radius)
            & (np.abs(points[:, 2] - z) <= height / 2)
        ]
        dx, dy = nearby[:, 0] - x, nearby[:, 1] - y
        c, s = math.cos(yaw), math.sin(yaw)
        counts.append(
            int(
                (
                    (np.abs(c * dx + s * dy) <= length / 2) & (np.abs(-s * dx + c * dy) <= width / 2)
                ).sum()
            )
        )
    return dict(boxes=len(counts), with_returns=sum(n > 0 for n in counts), points_per_box=counts)
