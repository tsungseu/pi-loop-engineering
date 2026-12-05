"""Read back published labels, protobuf messages, and source identities independently."""
from collections import Counter
from decimal import Decimal
from io import BytesIO
import json
from pathlib import Path
import sys

from mcap.reader import make_reader
import numpy as np
from PIL import Image
from foxglove_schemas_protobuf.CompressedImage_pb2 import CompressedImage
from foxglove_schemas_protobuf.ImageAnnotations_pb2 import ImageAnnotations
from foxglove_schemas_protobuf.PointCloud_pb2 import PointCloud

from .common import read, require, sha, state_path
from .preview import masks
from .lidar_verify import load_boxes, verify_scene, point_support

ROLES = {"det", "weather", "lanes", "scenario", "domain", "lamp"}


def source_times(m, trusted_repo):
    root = Path(m["source"])
    for name, digest in m["inputs"].items():
        p = (root / name).resolve()
        require(p.is_relative_to(root) and sha(p) == digest, f"source file mismatch: {name}")
    frames = m["frames"]
    for camera, rows in frames.items():
        require(camera and Path(camera).name == camera and camera not in (".", ".."), "invalid camera")
        times = [ns for ns, _ in rows]
        require(times and sorted(set(times)) == times, f"{camera}: non-monotonic timestamps")
        for ns, key in rows:
            require(
                Path(key).name == key and ns == Decimal(key) * 10**9,
                f"{camera}/{key}: invalid timestamp",
            )
    if m["kind"] == "m18":
        repo = Path(trusted_repo or read(state_path())["repo"])
        sys.path.insert(0, str(repo / "tools/mdas-replay"))
        from mdas_replay.readers import camera_times
        from mdas_replay.projection.timing import raw_scans, nearest
        from .inputs import m18_calibration

        profile = read(repo / "tools/mdas-replay/profiles/m18_12.json")
        _, calibration = m18_calibration(repo)
        require(calibration == m["calibration"], "published M18 calibration differs")
        tables = {}
        for cam in profile["cameras"]:
            csv = root / "camera" / f"{profile['session']}_camera{cam['index']:02d}.csv"
            tables[cam["name"]] = camera_times(csv)
            require(tables[cam["name"]] == [r[0] for r in frames[cam["name"]]], csv)
        require(set(tables) == set(frames), "camera inventory differs")
        scans = raw_scans(root / profile["lidar"]["source_file"])
        expected = [
            dict(scan_ns=t, cameras={c: ts[nearest(ts, t)] for c, ts in tables.items()})
            for _, _, _, _, t in scans
        ]
        require(expected == m["pairs"], "EM4 scan/camera association differs")
    else:
        from .templates.clip_io import frame_files

        refs = {c: set() for c in frames}
        metadata = {}
        for path in frame_files(root, camera_only=True):
            sensors = read(path)["sensors"]
            metadata[path.stem] = {}
            for cam in refs:
                key = sensors[f"/{cam}/image_raw/compressed"]["time"]
                refs[cam].add(key)
                metadata[path.stem][cam] = int(Decimal(key) * 10**9)
        require(
            all(keys == {key for _, key in frames[c]} for c, keys in refs.items()),
            "Clip camera references differ",
        )
        expected = (
            [
                dict(scan_ns=int(Decimal(p.stem) * 10**9), cameras=metadata[p.stem])
                for p in frame_files(root)
            ]
            if (root / "perception").is_dir()
            else []
        )
        require(expected == m["pairs"], "Clip scan/camera association differs")


def checkpoints(root, m):
    records = {}
    front = m["front"]
    times = [ns for ns, _ in m["frames"][front]]
    anchors = {}
    for pct in (20, 50, 80):
        target = times[0] + (times[-1] - times[0]) * pct // 100
        ns = min(times, key=lambda t: (abs(t - target), t))
        anchors.setdefault(str(ns), []).append(pct)
    require(anchors == m["checkpoints"], "unexpected checkpoints")
    for line in (root / "model-results.jsonl").read_text().splitlines():
        row = json.loads(line)
        role, ns = row["role"], row["capture_ns"]
        require(role in ROLES and row["sha256"] == m["models"][role], "model identity mismatch")
        require(row["camera"] == front and row["checkpoints"] == anchors[str(ns)], "wrong checkpoint")
        require((ns, role) not in records, "duplicate checkpoint result")
        val = row["result"]
        if val is None:
            require(
                role == "lamp"
                and row["status"] in {"missing_ego_lane_roi", "missing_or_ambiguous_lamp_detection"},
                "invalid missing result",
            )
        else:
            require(
                row["status"] == "ok"
                and row["backend"] == val["backend"]
                and row["sha256"] == val["sha256"],
                "wrong result identity",
            )
            if role in ("lanes", "domain"):
                a = masks(val)
                require(
                    a.shape == ((3, 80, 160) if role == "lanes" else (1, 320, 640)),
                    "mask shape differs",
                )
                require(a.sum(axis=(1, 2)).tolist() == val["foreground"], "mask count differs")
            elif role != "det":
                require(
                    val["label"] in val["scores"] and 0 <= val["score"] <= 1, "invalid classification"
                )
                if role == "lamp":
                    require(
                        val.get("ego_lane") and val.get("source") and len(val["roi"]) == 4,
                        "missing lamp attribution",
                    )
        records[ns, role] = val
    require(set(records) == {(int(ns), r) for ns in anchors for r in ROLES}, "incomplete role coverage")
    return records


def verify(root, trusted_repo=None):
    root = Path(root)
    m = read(root / "manifest.json")
    require(m["version"] == 1 and set(m["models"]) == ROLES, "invalid run manifest")
    deployment = m["deployment"]
    require(sha(deployment["manifest"]) == deployment["manifest_sha256"], "bound deployment changed")
    specs = read(deployment["manifest"])["models"]
    require({s["name"]: s["sha256"] for s in specs} == m["models"], "model manifest mismatch")
    source_times(m, trusted_repo)
    records = checkpoints(root, m)
    labels, image_sizes = {}, {}
    scenes, expected, lidar_report = load_boxes(root, m)
    support_samples = (
        {min(scenes, key=lambda n: (abs(n - int(t)), n)) for t in m["checkpoints"]} if scenes else set()
    )
    if scenes:
        lidar_report["point_support"] = {}
    for cam, rows in m["frames"].items():
        for ns, key in rows:
            path = root / "labels/detect2d" / cam / "det/json" / (key + ".json")
            data = read(path)
            w, h = data["width"], data["height"]
            require(data["image_key"] == key and w > 0 and h > 0, path)
            for i, obj in enumerate(data["objects"]):
                box = obj["rect_data"]
                require(
                    obj["id"] == i
                    and obj["label"]
                    and 0 <= box["score"] <= 1
                    and 0 <= box["left"] < box["right"] <= w
                    and 0 <= box["top"] < box["bottom"] <= h,
                    path,
                )
            expected.add(path)
            labels[cam, ns] = data["objects"]
            image_sizes[cam, ns] = (w, h)
    require(
        expected == set(p for p in (root / "labels").rglob("*") if p.is_file()),
        "unexpected label files",
    )
    for (ns, role), value in records.items():
        if role != "det":
            continue
        expected_boxes = []
        for det in value["detections"]:
            coords = list(map(int, det["xyxy"]))
            if coords[0] < coords[2] and coords[1] < coords[3]:
                expected_boxes.append((det["label"], round(det["score"], 3), coords))
        boxes = [
            (
                obj["label"],
                obj["rect_data"]["score"],
                [obj["rect_data"][k] for k in ("left", "top", "right", "bottom")],
            )
            for obj in labels[m["front"], ns]
        ]
        require(boxes == expected_boxes, "checkpoint detections differ from published labels")
    scans = {r["scan_ns"] for r in m["pairs"]}
    counts = Counter()
    seen = set()
    cloud_points = 0
    previous = -1
    with (root / "preview.mcap").open("rb") as f:
        reader = make_reader(f, validate_crcs=True)
        require(reader.get_summary().chunk_indexes, "missing MCAP index")
        for schema, channel, record in reader.iter_messages(log_time_order=False):
            ns = record.log_time
            topic = channel.topic
            require(
                ns >= previous and record.publish_time == ns and record.sequence == counts[topic],
                "message ordering",
            )
            require((topic, ns) not in seen, "duplicate topic time")
            seen.add((topic, ns))
            previous = ns
            counts[topic] += 1
            if topic == "/lidar/boxes":
                require(ns in scenes, "unexpected 3D annotation time")
                msg = verify_scene(record.data, ns, scenes[ns][1])
            elif topic == "/lidar/points":
                msg = PointCloud.FromString(record.data)
                require(
                    ns in scans
                    and msg.frame_id == "vehicle"
                    and msg.point_stride == 16
                    and [(v.name, v.offset, v.type) for v in msg.fields]
                    == [(n, i * 4, 7) for i, n in enumerate(("x", "y", "z", "intensity"))],
                    "cloud layout",
                )
                pts = np.frombuffer(msg.data, "<f4").reshape(-1, 4)
                require(np.isfinite(pts).all(), "non-finite cloud")
                if scenes:
                    require(len(pts) == scenes[ns][0], "3D detector point count mismatch")
                    if ns in support_samples:
                        lidar_report["point_support"][str(ns)] = point_support(pts, scenes[ns][1])
                cloud_points += len(pts)
            else:
                _, prefix, cam, kind = topic.split("/")
                require(
                    prefix == "camera" and (cam, ns) in labels, f"unmatched image time: {topic}/{ns}"
                )
                if kind == "annotations":
                    msg = ImageAnnotations.FromString(record.data)
                    objs = labels[cam, ns]
                    checkpoint = cam == m["front"] and (ns, "det") in records
                    require(
                        len(msg.points) == len(objs) and len(msg.texts) == len(objs) + int(checkpoint),
                        "overlay count",
                    )
                    for p, text, obj in zip(msg.points, msg.texts, objs):
                        b = obj["rect_data"]
                        x, y, r, bottom = (b[k] for k in ("left", "top", "right", "bottom"))
                        require(
                            [(v.x, v.y) for v in p.points] == [(x, y), (r, y), (r, bottom), (x, bottom)]
                            and p.timestamp.ToNanoseconds() == ns
                            and text.timestamp.ToNanoseconds() == ns
                            and text.text == f"{obj['label']} {b['score']:.3f}",
                            "overlay differs from label",
                        )
                else:
                    require(
                        kind == "image"
                        or (kind == "masks" and cam == m["front"] and (ns, "lanes") in records),
                        "unexpected image",
                    )
                    msg = CompressedImage.FromString(record.data)
                    with Image.open(BytesIO(msg.data)) as im:
                        require(
                            im.size == image_sizes[cam, ns]
                            and im.format == ("PNG" if kind == "masks" else "JPEG")
                            and msg.frame_id == cam,
                            "image dimensions/format",
                        )
                        im.verify()
            require(
                schema.name == msg.DESCRIPTOR.full_name
                and (topic == "/lidar/boxes" or msg.timestamp.ToNanoseconds() == ns),
                "message schema or acquisition time",
            )
    expected_counts = {
        f"/camera/{cam}/{kind}": len(rows)
        for cam, rows in m["frames"].items()
        for kind in ("annotations", "image")
    }
    expected_counts[f"/camera/{m['front']}/masks"] = len(m["checkpoints"])
    if scans:
        expected_counts["/lidar/points"] = len(scans)
    if scenes:
        expected_counts["/lidar/boxes"] = len(scenes)
    require(counts == expected_counts == m["counts"], "MCAP topic coverage differs")
    report = dict(
        status="Verified",
        images=len(labels),
        scans=len(scans),
        pairs=sum(len(r["cameras"]) for r in m["pairs"]),
        checkpoint_results=len(records),
        missing_lamp=sum(v is None for v in records.values()),
        points=cloud_points,
        preview_sha256=sha(root / "preview.mcap"),
        layout_sha256=sha(root / "layout.json"),
    )
    report.update(
        manifest_sha256=sha(root / "manifest.json"), results_sha256=sha(root / "model-results.jsonl")
    )
    report.update(lidar_report)
    if (root / "verification.json").exists():
        require(
            read(root / "verification.json") == report, "published verification digest or totals differ"
        )
    return report
