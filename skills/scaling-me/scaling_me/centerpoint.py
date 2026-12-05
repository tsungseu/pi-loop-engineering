"""Offline, single-sweep CenterPoint Tiny v4.1 adapter for the supplied HF bundle."""
from hashlib import sha256
import json
from pathlib import Path
from zipfile import ZipFile

import numpy as np
import yaml

from .common import read, require, sha, state_path
from .templates.annotations import iou

CATEGORIES = ("UNKNOWN", "CAR", "TRUCK", "BUS", "TRAILER", "MOTORBIKE", "BICYCLE", "PEDESTRIAN")


def bind_bundle(path):
    path = Path(path).resolve(strict=True)
    digest = sha(path)
    with ZipFile(path) as archive:
        names = archive.namelist()
        require(len(names) == len(set(names)), "duplicate ZIP member")
        sums = {}
        for line in archive.read("SHA256SUMS.txt").decode().splitlines():
            checksum, name = line.split("  ", 1)
            require(name not in sums, f"duplicate archive checksum: {name}")
            sums[name] = checksum
        require(set(names) == set(sums) | {"SHA256SUMS.txt"}, "incomplete archive inventory")
        for name, checksum in sums.items():
            require(sha256(archive.read(name)).hexdigest() == checksum, f"archive checksum: {name}")
        lock = json.loads(archive.read("hf_models.lock.json"))
        for model in lock["models"].values():
            for entry in model["files"]:
                name = entry["local_path"]
                require(
                    sums[name] == entry["sha256"] and archive.getinfo(name).file_size == entry["bytes"],
                    name,
                )
        item = lock["models"]["centerpoint_tiny"]
        require(sha(path) == digest, "3D bundle changed during verification")
        return dict(
            bundle=str(path),
            bundle_sha256=digest,
            model="centerpoint_tiny",
            revision=item["revision"],
            verified_models=sorted(lock["models"]),
        )


def pillars(points, params):
    bounds = np.array(params["point_cloud_range"], np.float32)
    pitch = np.array(params["voxel_size"], np.float32)
    grid = np.rint((bounds[3:] - bounds[:3]) / pitch).astype(int)
    xyz = points[:, :3]
    require(np.isfinite(xyz).all() and grid[2] == 1, "invalid single-sweep pillar input")
    xyz = xyz[((xyz >= bounds[:3]) & (xyz < bounds[3:])).all(axis=1)]
    xy = np.floor((xyz[:, :2] - bounds[:2]) / pitch[:2]).astype(np.int32)
    valid = (xy < grid[:2]).all(axis=1)
    xyz, xy = xyz[valid], xy[valid]
    ids = xy[:, 1] * grid[0] + xy[:, 0]
    order = np.argsort(ids, kind="stable")
    keys, start, counts = np.unique(ids[order], return_index=True, return_counts=True)
    # Retain pillars in first-observed order if capacity is reached.
    keep = np.sort(np.argsort(order[start])[: params["max_voxel_size"]])
    keys, start, counts = keys[keep], start[keep], np.minimum(counts[keep], 32)
    features = np.zeros((len(keys), 32, 9), np.float32)
    if len(keys):
        pillar, slot = np.nonzero(np.arange(32) < counts[:, None])
        data = xyz[order[start[pillar] + slot]]
        features[pillar, slot, :3] = data
        mean = features[:, :, :3].sum(axis=1) / counts[:, None]
        xy_center = np.column_stack((keys % grid[0], keys // grid[0]))
        xy_center = (xy_center + 0.5) * pitch[:2] + bounds[:2]
        features[pillar, slot, 4:7] = data - mean[pillar]
        features[pillar, slot, 7:] = data[:, :2] - xy_center[pillar]
    return features, keys, tuple(grid[:2])


def decode(outputs, params, remap):
    heat, reg, height, dim, rot, _ = (v[0] for v in outputs)
    names = params["class_names"]
    require(all(np.isfinite(v).all() for v in outputs), "non-finite CenterPoint head")
    label = heat.argmax(axis=0)
    score = 1.0 / (1.0 + np.exp(-np.clip(heat.max(axis=0), -80, 80)))
    thresholds = params["detection_score_thresholds"]
    limits = thresholds["distance_bin_upper_limits"]
    cutoffs = np.array([thresholds["min_confidence_scores"][n] for n in names])
    ys, xs = np.where(score >= cutoffs.min())
    grid = np.column_stack((xs, ys)) + reg[:, ys, xs].T
    xy = (
        grid * np.array(params["voxel_size"][:2]) * params["downsample_factor"]
        + params["point_cloud_range"][:2]
    )
    radial_bin = np.searchsorted(limits, np.linalg.norm(xy, axis=1), side="right")
    candidates = []
    for j, (y, x) in enumerate(zip(ys, xs)):
        cls, conf = label[y, x], float(score[y, x])
        if radial_bin[j] == len(limits) or conf < cutoffs[cls, radial_bin[j]]:
            continue
        sn, cs = rot[:, y, x]
        if np.hypot(sn, cs) < params["yaw_norm_thresholds"][cls]:
            continue
        w, length, h = np.exp(dim[:, y, x])
        yaw = -np.arctan2(sn, cs) - np.pi / 2
        box = np.array([*xy[j], height[0, y, x], length, w, h, np.arctan2(np.sin(yaw), np.cos(yaw))])
        require(np.isfinite(box).all() and (box[3:6] > 0).all(), "invalid CenterPoint box")
        candidates.append((names[cls], conf, box, None))
    circles, accepted = [], []
    for entry in sorted(candidates, key=lambda r: -r[1]):
        name, conf, box, _ = entry
        distances = [np.linalg.norm(other[2][:2] - box[:2]) for other in circles]
        if any(d < 0.5 for d in distances):
            continue
        overlap = any(
            d <= 10
            and (name == other[0] or "PEDESTRIAN" not in (name, other[0]))
            and iou(box, other[2]) > 0.1
            for d, other in zip(distances, circles)
        )
        circles.append(entry)
        if not overlap:
            area = box[3] * box[4]
            src = CATEGORIES.index(name)
            for idx in range(len(CATEGORIES)):
                if remap[0][src, idx] and remap[1][src, idx] <= area <= remap[2][src, idx]:
                    name = CATEGORIES[idx]
                    break
            accepted.append((name, conf, box, None))
    return accepted


class Tiny:
    def __init__(self, binding):
        import onnxruntime as ort

        require(sha(binding["bundle"]) == binding["bundle_sha256"], "3D bundle changed; bind it again")
        opts = ort.SessionOptions()
        opts.intra_op_num_threads = 4
        with ZipFile(binding["bundle"]) as archive:
            item = json.loads(archive.read("hf_models.lock.json"))["models"][binding["model"]]
            require(item["revision"] == binding["revision"], "3D revision differs")
            cfg = next(
                f["local_path"]
                for f in item["files"]
                if f["repo_path"].endswith("ml_package.param.yaml")
            )
            folder = Path(cfg).parent

            def params(name):
                return yaml.safe_load(archive.read(str(name)))["/**"]["ros__parameters"]

            manifest = params(cfg)
            self.params = manifest["model_params"]
            require(
                manifest["version"] == "v4.1" and self.params["encoder_in_feature_size"] == 9,
                "unsupported pillar recipe",
            )
            table = params(folder / manifest["class_remapper_param_path"])
            self.remap = [
                np.asarray(table[k]).reshape(8, 8)
                for k in ("allow_remapping_by_area_matrix", "min_area_matrix", "max_area_matrix")
            ]
            self.encoder, self.head = [
                ort.InferenceSession(
                    archive.read(str(folder / manifest[k])),
                    sess_options=opts,
                    providers=["CPUExecutionProvider"],
                )
                for k in ("encoder_onnx_path", "head_onnx_path")
            ]
            self.identity = dict(
                binding,
                runtime="onnxruntime-cpu",
                runtime_version=ort.__version__,
                precision="fp32",
                sweeps=1,
                point_cap=32,
                weights={f["repo_path"]: f["sha256"] for f in item["files"] if f["kind"] == "weight"},
            )

    def detect(self, points):
        features, keys, (nx, ny) = pillars(points, self.params)
        if not len(keys):
            return []
        bev = np.zeros((1, 32, ny, nx), np.float32)
        # Bound temporary encoder activations on dense real EM4 scans.
        for start in range(0, len(keys), 2048):
            data = features[start : start + 2048]
            (encoded,) = self.encoder.run(["pillar_features"], {"input_features": data})
            bev.reshape(32, -1)[:, keys[start : start + len(data)]] = encoded[:, 0, :].T
        out = self.head.run(
            ["heatmap", "reg", "height", "dim", "rot", "vel"], {"spatial_features": bev}
        )
        return decode(out, self.params, self.remap)

    def predict(self, batch):
        return [
            dict(
                key=frame.key,
                boxes3d=[
                    dict(class_id=CATEGORIES.index(name), score=score, box=box.tolist())
                    for name, score, box, _ in self.detect(frame.points)
                ],
            )
            for frame in batch
        ]

    def close(self):
        self.encoder = self.head = None


def build_backend(options):
    require(not set(options) - {"binding"}, "unsupported CenterPoint backend options")
    return Tiny(read(options.get("binding", state_path().with_name("lidar.json"))))
