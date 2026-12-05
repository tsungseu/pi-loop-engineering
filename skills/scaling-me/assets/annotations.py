"""Map canonical predictions to the separate detection, track and platform formats."""

import math
import uuid

import cv2
import numpy as np

from .clip_io import dump, numeric, rz, timestamp


def integer(value, name, minimum=0):
    if isinstance(value, (bool, np.bool_)) or not isinstance(value, (int, np.integer)) or value < minimum:
        raise ValueError(f"{name}: expected an integer >= {minimum}")
    return int(value)


def rect3(box):
    return ((float(box[0]), float(box[1])), (float(box[3]), float(box[4])), math.degrees(box[6]))


def iou(a, b):
    if len(a) == 4:
        wh = np.maximum(0, np.minimum(a[2:], b[2:]) - np.maximum(a[:2], b[:2]))
        intersection = np.prod(wh)
        total = np.prod(a[2:] - a[:2]) + np.prod(b[2:] - b[:2])
    else:
        _, poly = cv2.rotatedRectangleIntersection(rect3(a), rect3(b))
        intersection = abs(cv2.contourArea(poly)) if poly is not None else 0
        total = a[3] * a[4] + b[3] * b[4]
    return intersection / max(total - intersection, 1e-12)


def detections(rows, cfg, view=None):
    candidates = []
    for item in rows:
        label = cfg["classes"][integer(item["class_id"], "class_id")]
        score = float(numeric(item["score"], (), "score"))
        if not 0 <= score <= 1:
            raise ValueError("score outside [0,1]")
        if view is None:
            box = numeric(item["box"], (7,), "3D box")
            if min(box[3:6]) <= 0:
                raise ValueError("non-positive 3D dimensions")
            trans = cfg["model_from_vcs"]
            box[:3] = rz(-trans["yaw"]) @ (box[:3] - trans["translation"])
            box[6] = (box[6] - trans["yaw"] + np.pi) % (2 * np.pi) - np.pi
        else:
            raw = numeric(item["box"], (4,), "2D box")
            if np.any(raw[:2] >= raw[2:]):
                raise ValueError("reversed or degenerate xyxy")
            box = view.restore_box(raw)
            if np.any(box[:2].astype(int) >= box[2:].astype(int)):
                continue  # outside the source image or subpixel after clipping
        if score >= cfg["score_min"]:
            candidates.append((label, score, box, item.get("track_id")))
    keep = []
    for row in sorted(candidates, key=lambda c: -c[1]):
        if not any(prev[0] == row[0] and iou(prev[2], row[2]) > cfg["nms_iou"] for prev in keep):
            keep.append(row)
    return keep


def xyz(values):
    return dict(zip("xyz", map(float, values)))


def geometry(box):
    return {
        "center": xyz(box[:3]),
        "size": xyz(box[3:6]),
        "rotation": {"roll": 0.0, "pitch": 0.0, "yaw": float(box[6])},
    }


class ClipTracker:
    """A deterministic class-gated baseline; create one per Clip."""

    def __init__(self, cfg):
        self.cfg = cfg
        self.active = {}
        self.next_id = 1

    def assign(self, rows, frame, index):
        pose = frame.pose
        now = timestamp(frame.key)
        self.active = {k: v for k, v in self.active.items() if index - v[2] <= 1 + self.cfg["max_gap_frames"]}
        q = pose[3:6]
        # Rotation from VCS to world, with quaternion in x,y,z,w order.
        cross = np.array([[0, -q[2], q[1]], [q[2], 0, -q[0]], [-q[1], q[0], 0]])
        rotation = np.eye(3) + 2 * (pose[6] * cross + cross @ cross)
        centers = [rotation @ box[:3] + pose[:3] for _, _, box, _ in rows]
        if self.cfg["mode"] == "passthrough":
            ids = [integer(row[3], "track_id") for row in rows]
            if len(set(ids)) != len(ids):
                raise ValueError("duplicate track_id in frame")
        else:
            if any(row[3] is not None for row in rows):
                raise ValueError("select tracking.mode: passthrough for backend track_id")
            matches = sorted(
                (np.linalg.norm(center - prev), k, i)
                for i, center in enumerate(centers)
                for k, (label, prev, _, _) in self.active.items()
                if rows[i][0] == label
            )
            ids = [None] * len(rows)
            used = set()
            for distance, k, i in matches:
                if distance <= self.cfg["distance_m"] and ids[i] is None and k not in used:
                    ids[i] = k
                    used.add(k)
        result = []
        for i, (tid, center) in enumerate(zip(ids, centers)):
            velocity = np.zeros(3)
            if tid is None:
                tid = self.next_id
                self.next_id += 1
            elif tid in self.active:
                _, previous, _, then = self.active[tid]
                velocity = rotation.T @ (center - previous) / float(now - then)
            self.active[tid] = (rows[i][0], center, index, now)
            result.append((tid, {"x": float(velocity[0]), "y": float(velocity[1])}))
        return result


def platform_frame(source, objects):
    seg = dict(
        labelsType="uint16",
        labels="",
        labelsMapping={},
        labelPointsCount={},
        instanceLabels={},
        labelsContentAndQuality={},
        qualityResult=[],
    )
    return dict(
        sources=source,
        frameId=1,
        objects=objects,
        isvalid=True,
        missing2d=[],
        missing3d=[],
        frameAttr={"content": {}},
        segmentation=seg,
        info={},
        extra={},
    )


def write_3d(out, frame, rows, tracker, idx):
    filename = frame.key + ".json"
    params = {"ego_pos_token": 0, "calibrated_sensor_token": 0}
    labels = [
        {
            "type": label,
            "lidar_3d_bbox": dict(geometry(box), score=score, num_lidar_pts=-1),
            "crowding": 0,
            "state": 0,
            "ignore": 0,
            "occupied": 0,
            "occlusion": {},
        }
        for label, score, box, _ in rows
    ]
    path = out / "annotations" / filename if tracker is not None else out / filename
    dump(path, dict(labels=labels, params=params, num_lidar_pts=len(frame.points)))
    if tracker is None:
        return
    tracks, objects = [], []
    for (label, score, box, _), (tid, vel) in zip(rows, tracker.assign(rows, frame, idx)):
        geom = geometry(box)
        tracks.append(
            dict(
                type=label,
                score=score,
                tracker_id=tid,
                tracker_state="INIT",
                lidar_3d_bbox_vcs=dict(geom, vel=vel),
                lidar_3d_bbox_model={},
                lidar_3d_bbox_annotation={},
                lidar_3d_bbox_map={},
                ignore=0,
                state=0,
                occupied=0,
                crowding=0,
                num_lidar_pts=0,
                occlusion=None,
            )
        )
        name = label.lower()
        # Match convert_single_file's platform filtering and category spelling.
        if name == "none" or (name == "car" and np.hypot(*box[:2]) < 2 and box[3] > 3 and box[4] > 1.5):
            continue
        objects.append(
            dict(
                shapeType="cube",
                objectId=tid,
                label=name,
                box2d={},
                static=name in {"traffic_signs", "cone"},
                box3d=dict(
                    center=geom["center"],
                    dimensions=dict(zip(("length", "width", "height"), map(float, box[3:6]))),
                    rotation=xyz([0, 0, box[6]]),
                    generateMode=2,
                    isExist=True,
                    isFake2d=False,
                    distance=str(float(np.linalg.norm(box[:3]))),
                    content={},
                    isMove=False,
                ),
            )
        )
    pose = {"pos": xyz(frame.pose[:3]), "quat": dict(zip("xyzw", map(float, frame.pose[3:])))}
    dump(
        out / "lidar_trk_annos" / filename,
        dict(labels=tracks, TX_V_M=pose, object_size=len(tracks), time=filename, params=params),
    )
    dump(out / "caic_trk_annos" / filename, {"markResult": {"frames": [platform_frame(filename, objects)]}})


def write_rectangles(out, camera, key, width, height, rows):
    objects = []
    for i, (label, score, xyxy) in enumerate(rows):
        rect = dict(zip(("left", "top", "right", "bottom"), map(int, xyxy)))
        objects.append(dict(id=i, label=label, sublabel=None, subscore=None,
                            rect_data=dict(rect, score=round(score, 3))))
    data = dict(image_key=key, width=width, height=height, objects=objects)
    dump(out / "detect2d" / camera / "det/json" / (key + ".json"), data)
    return data


def write_camera(out, camera, view, prediction, cfg, tasks):
    h, w = view.hw
    base = out / "detect2d" / camera
    header = dict(image_key=view.key, width=w, height=h)
    if "boxes2d" in tasks:
        rows = detections(prediction["boxes2d"], cfg, view)
        write_rectangles(out, camera, view.key, w, h, ((label, score, box) for label, score, box, _ in rows))
    if "lanes" in tasks:
        elements = []
        for instance in prediction["lanes"]:
            attrs = cfg["lane_classes"][integer(instance["class_id"], "lane class")]
            mask = view.restore_mask(instance["mask"])
            contours, _ = cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
            for contour in contours:
                if cv2.contourArea(contour) <= 0:
                    continue
                points = [{"x": int(x), "y": int(y)} for x, y in contour[:, 0]]
                uid = uuid.uuid5(uuid.NAMESPACE_URL, f"{camera}/{view.key}/{len(elements)}")
                elements.append(
                    dict(
                        markType="area",
                        typeId="area_1",
                        attribute=attrs,
                        text=attrs["type"],
                        points=points,
                        uuid=str(uid),
                        rotation=0,
                    )
                )
        entry = dict(
            elements=elements,
            size={"width": w, "height": h},
            dimension={"dimension1": 1},
            relations={k: [] for k in ("composition", "inclusion", "overlap", "junction")},
        )
        dump(
            base / "seg" / "json" / (view.key + ".json"),
            dict(
                header, video_index=1, video_name="vehicle", originalAnswer={"result": [entry], "extra": []}
            ),
        )


def point_array(value, shape, low, high, name):
    arr = np.asarray(value)
    if arr.shape != shape or arr.dtype.kind not in "iu" or np.any(arr < low) or np.any(arr > high):
        raise ValueError(f"{name}: expected integer {shape} within [{low},{high}]")
    return arr


def write_points(out, frame, pred, cfg, tasks):
    count = len(frame.points)
    if "point_semantics" in tasks:
        arr = point_array(pred["point_semantics"], (count,), 0, 255, "point_semantics")
        mapping = cfg["semantic_map"]
        if not set(np.unique(arr)).issubset(mapping):
            raise ValueError("point_semantics contains an unmapped class")
        directory = out / "seg_results"
        directory.mkdir(exist_ok=True)
        np.where(arr == 255, -1, arr).astype(np.int8).tofile(directory / (frame.key + ".bin"))
        lut = np.zeros(256, np.uint16)
        for src, dest in mapping.items():
            lut[src] = dest
        mapped = lut[arr]
        counts = np.bincount(mapped, minlength=max(cfg["semantic_names"]) + 1)
        record = platform_frame(frame.key + ".pcd", [])
        record.update(info={"points": count}, extra={"encode": "binary", "points": count})
        names = cfg["semantic_names"]
        record["segmentation"].update(
            labelsType="uint16",
            zipType="gzip",
            labels=np.column_stack((mapped, np.zeros_like(mapped))).ravel().tolist(),
            labelsMapping=names,
            labelPointsCount={k: int(counts[k]) for k in names},
            labelsContentAndQuality={k: {"relationCubeIds": [], "content": {}} for k in names},
        )
        dump(directory / (frame.key + ".json"), {"markResult": {"frames": [record]}})
    if "point_instances" in tasks:
        arr = point_array(pred["point_instances"], (count, 2), 0, 65535, "point_instances").astype("<u4")
        dest = out / "instances" / "00" / "predictions"
        dest.mkdir(parents=True, exist_ok=True)
        ((arr[:, 0] << 16) | arr[:, 1]).astype("<u4").tofile(dest / (frame.key + ".label"))
