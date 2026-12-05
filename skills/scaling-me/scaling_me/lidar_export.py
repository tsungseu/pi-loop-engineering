"""Export detection, track and Foxglove representations of one LiDAR sweep."""
import math
from pathlib import Path

from foxglove_schemas_protobuf.SceneUpdate_pb2 import SceneUpdate
from foxglove_schemas_protobuf.SceneEntityDeletion_pb2 import SceneEntityDeletion

from .common import read
from .templates.annotations import ClipTracker, write_3d
from .templates.clip_io import Frame

TRACKING = dict(mode="associate", distance_m=3.0, max_gap_frames=2)


def scene(ns, objects):
    msg = SceneUpdate()
    clear = msg.deletions.add(type=SceneEntityDeletion.ALL)
    clear.timestamp.FromNanoseconds(ns)
    for label, score, box, object_id in objects:
        e = msg.entities.add(id=object_id, frame_id="vehicle")
        e.timestamp.FromNanoseconds(ns)
        e.metadata.add(key="class", value=label)
        e.metadata.add(key="score", value=str(score))
        cube = e.cubes.add()
        cube.pose.position.x, cube.pose.position.y, cube.pose.position.z = box[:3]
        cube.pose.orientation.z, cube.pose.orientation.w = math.sin(box[6] / 2), math.cos(box[6] / 2)
        cube.size.x, cube.size.y, cube.size.z = box[3:6]
        cube.color.r, cube.color.g, cube.color.b, cube.color.a = 1, 0.54, 0.07, 0.55
        text = e.texts.add(text=f"{object_id} {label} {score:.2f}", font_size=0.55, billboard=True)
        text.pose.CopyFrom(cube.pose)
        text.pose.position.z += box[5] / 2 + 0.35
        text.color.r = text.color.g = text.color.b = text.color.a = 1
    return msg


class LidarExport:
    def __init__(self, model, root):
        self.model = model
        self.root = Path(root)
        self.tracker = ClipTracker(TRACKING)
        self.frames = []

    def emit(self, ns, key, points, pose):
        key = key or f"{ns//10**9}.{ns%10**9:09d}"
        frame = Frame(key, points, {}, pose)
        rows = self.model.detect(points)
        idx = len(self.frames)
        if pose is None:
            # Restart association after a missing pose, preserving monotonic IDs.
            self.tracker.active.clear()
            write_3d(self.root / "annotations", frame, rows, None, idx)
            names = [f"frame-{ns}-{i}" for i in range(len(rows))]
        else:
            write_3d(self.root, frame, rows, self.tracker, idx)
            tracks = read(self.root / "lidar_trk_annos" / (key + ".json"))["labels"]
            names = [f"track-{track['tracker_id']}" for track in tracks]
        self.frames.append(dict(ns=ns, key=key, boxes=len(rows), tracked=pose is not None))
        return scene(
            ns, [(name, score, box, obj_id) for (name, score, box, _), obj_id in zip(rows, names)]
        )
