"""Read a synchronized Clip and retain the geometry needed to undo preprocessing."""

from dataclasses import dataclass
from decimal import Decimal, InvalidOperation
import json
from pathlib import Path

import cv2
import numpy as np
from pypcd4 import PointCloud


def numeric(value, shape, name):
    raw = np.asarray(value)
    if raw.dtype.kind not in "uif" or raw.shape != tuple(shape) or not np.isfinite(raw).all():
        raise ValueError(f"{name}: expected finite numeric shape {shape}")
    return raw.astype(float)


def timestamp(key):
    try:
        value = Decimal(key)
    except (InvalidOperation, TypeError):
        raise ValueError(f"invalid timestamp {key!r}") from None
    if not value.is_finite() or Path(key).name != key:
        raise ValueError(f"invalid timestamp {key!r}")
    return value


def frame_files(root, camera_only=False):
    folder, pattern = ("data", "*.json") if camera_only else ("perception", "*.pcd")
    files = sorted((root / folder).glob(pattern), key=lambda p: timestamp(p.stem))
    if not files or len({timestamp(p.stem) for p in files}) != len(files):
        raise ValueError(f"{root / folder}: expected distinct timestamped frames")
    return files


@dataclass
class View:
    key: str
    image: np.ndarray  # BGR, letterboxed
    hw: tuple
    scale: tuple
    pad: tuple
    resized_wh: tuple
    K: np.ndarray
    D: np.ndarray
    Tx: np.ndarray
    source_path: Path = None

    def restore_box(self, box):
        xyxy = (numeric(box, (4,), "xyxy") - np.tile(self.pad, 2)) / np.tile(self.scale, 2)
        return np.clip(xyxy, 0, np.tile(self.hw[::-1], 2))

    def restore_mask(self, mask):
        raw = np.asarray(mask)
        if raw.shape != self.image.shape[:2] or not np.isin(raw, (0, 1)).all():
            raise ValueError("lane mask: expected binary letterboxed H x W")
        x, y = self.pad
        w, h = self.resized_wh
        return cv2.resize(
            raw[y : y + h, x : x + w].astype(np.uint8), self.hw[::-1], interpolation=cv2.INTER_NEAREST
        )


def calibration(sensor, camera):
    K = numeric(sensor["intrinsics"], (3, 3), "intrinsics")
    D = np.asarray(sensor["D"]).ravel()
    D = numeric(D, (D.size,), "D")
    Tx = numeric(sensor["Tx"], (4, 4), "Tx")
    if (
        K[0, 0] <= 0
        or K[1, 1] <= 0
        or len(D) not in (4, 5, 8, 12, 14)
        or not np.allclose(Tx[3], [0, 0, 0, 1])
        or not np.allclose(Tx[:3, :3].T @ Tx[:3, :3], np.eye(3), atol=1e-4)
        or not np.isclose(np.linalg.det(Tx[:3, :3]), 1, atol=1e-4)
    ):
        raise ValueError(f"{camera}: invalid intrinsics, D or rigid Tx")
    return K, D, Tx


def load_view(root, camera, sensor, image_hw):
    key = sensor["time"]
    timestamp(key)
    path = root / camera / (key + ".jpg")
    image = cv2.imread(str(path))
    if image is None:
        raise ValueError(f"{path}: JPEG decode failed")
    h, w = image.shape[:2]
    H, W = image_hw
    ratio = min(W / w, H / h)
    rw, rh = max(1, round(w * ratio)), max(1, round(h * ratio))
    x, y = (W - rw) // 2, (H - rh) // 2
    canvas = np.full((H, W, 3), 114, np.uint8)
    canvas[y : y + rh, x : x + rw] = cv2.resize(image, (rw, rh))
    K, D, Tx = calibration(sensor, camera)
    return View(key, canvas, (h, w), (rw / w, rh / h), (x, y), (rw, rh), K, D, Tx, path)


def rz(angle):
    c, s = np.cos(angle), np.sin(angle)
    return np.array([[c, -s, 0], [s, c, 0], [0, 0, 1]])


@dataclass
class Frame:
    key: str
    points: np.ndarray  # float32 x,y,z,intensity in model frame, original PCD order
    views: dict
    pose: object  # tx,ty,tz,qx,qy,qz,qw if supplied


def load_points(path, transform):
    cloud = PointCloud.from_path(path)
    xyz = cloud.numpy(("x", "y", "z")).astype(np.float32)
    intensity = (
        cloud.numpy(("intensity",)) if "intensity" in cloud.fields else np.zeros((len(xyz), 1), np.float32)
    )
    if not np.isfinite(xyz).all() or not np.isfinite(intensity).all():
        raise ValueError(f"{path}: non-finite points")
    transformed = xyz @ rz(transform["yaw"]).T + transform["translation"]
    return np.column_stack((transformed, intensity)).astype(np.float32)


def load_frame(path, cfg, require_pose):
    root = path.parent.parent
    points = (
        load_points(path, cfg["model_from_vcs"]) if path.suffix == ".pcd" else np.empty((0, 4), np.float32)
    )
    sensors = json.loads((root / "data" / (path.stem + ".json")).read_text())["sensors"]
    views = {
        cam: load_view(root, cam, sensors[f"/{cam}/image_raw/compressed"], cfg["image_hw"])
        for cam in cfg["cameras"]
    }
    pose = sensors.get("/perception/pcd_in_map", {}).get("pose_slerp", {}).get("pose")
    if require_pose or pose is not None:
        pose = numeric(pose, (7,), "pose_slerp.pose")
        if not np.isclose(np.linalg.norm(pose[3:]), 1, atol=1e-4):
            raise ValueError("pose_slerp.pose: quaternion must have unit norm")
    return Frame(path.stem, points, views, pose)


def dump(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.exists():
        # Two lidar frames can refer to the same acquisition on a slower camera.
        if json.loads(path.read_text()) == data:
            return
        raise ValueError(f"{path}: conflicting predictions for the same acquisition")
    with path.open("x", encoding="utf-8") as stream:
        json.dump(data, stream, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
