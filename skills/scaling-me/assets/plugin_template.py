"""Run with python -m <package>.plugin_template --clip CLIP --output NEW_DIR."""

import argparse
import filecmp
import importlib
from pathlib import Path
import tempfile

import numpy as np
import yaml

from .annotations import ClipTracker, detections, integer, write_3d, write_camera, write_points
from .clip_io import frame_files, load_frame, numeric

DEFAULT_CONFIG = Path(__file__).with_name("plugin_template.yaml")
TASKS = {"boxes2d", "boxes3d", "lanes", "point_semantics", "point_instances"}


def checked_config(path):
    cfg = yaml.safe_load(Path(path).read_text())
    required = {
        "backend",
        "tasks",
        "cameras",
        "image_hw",
        "batch_size",
        "classes",
        "score_min",
        "nms_iou",
        "model_from_vcs",
        "tracking",
        "lane_classes",
        "semantic_names",
        "semantic_map",
    }
    if not isinstance(cfg, dict) or set(cfg) != required:
        raise ValueError(f"YAML keys: expected {sorted(required)}")
    tasks, cameras = cfg["tasks"], cfg["cameras"]
    if not isinstance(tasks, list) or not tasks or set(tasks) - TASKS or len(set(tasks)) != len(tasks):
        raise ValueError("tasks: expected unique supported tasks")
    if (
        not isinstance(cameras, list)
        or len(set(cameras)) != len(cameras)
        or any(not isinstance(x, str) or x in ("", ".", "..") or Path(x).name != x for x in cameras)
        or (not cameras and {"lanes", "boxes2d"}.intersection(tasks))
    ):
        raise ValueError("cameras: expected distinct sensor directory names for image tasks")
    hw = cfg["image_hw"]
    if not isinstance(hw, list) or len(hw) != 2:
        raise ValueError("image_hw: expected [height,width]")
    for n in hw + [cfg["batch_size"]]:
        integer(n, "image_hw / batch_size", 1)
    for key in ("nms_iou", "score_min"):
        if not 0 <= numeric(cfg[key], (), key) <= 1:
            raise ValueError(f"{key}: expected [0,1]")
    backend = cfg["backend"]
    if set(backend) != {"factory", "options"} or not isinstance(backend["options"], dict):
        raise ValueError("backend: expected factory and options")
    module, sep, factory = backend["factory"].partition(":")
    if (
        not sep
        or not factory.isidentifier()
        or not all(s.isidentifier() for s in module.lstrip(".").split("."))
    ):
        raise ValueError("backend.factory: expected module:callable")
    if module.startswith(".."):
        raise ValueError("backend.factory: use one leading dot for this package")
    for k in ("classes", "lane_classes", "semantic_names", "semantic_map"):
        if not isinstance(cfg[k], dict):
            raise ValueError(f"{k}: expected a YAML mapping")
        for index in cfg[k]:
            integer(index, k)
    for k in ("classes", "semantic_names"):
        if any(not isinstance(v, str) or not v.strip() for v in cfg[k].values()):
            raise ValueError(f"{k}: expected non-empty names")
    for attrs in cfg["lane_classes"].values():
        if not isinstance(attrs, dict) or not isinstance(attrs.get("type"), str):
            raise ValueError("lane_classes: expected attributes including type")
    for src, dst in cfg["semantic_map"].items():
        if (
            (src > 127 and src != 255)
            or integer(dst, "platform ID") > 65535
            or dst not in cfg["semantic_names"]
        ):
            raise ValueError("semantic_map: expected int8 classes or 255 and a named platform ID")
    if any(i > 65535 for i in cfg["semantic_names"]):
        raise ValueError("semantic_names: platform ID outside uint16")
    if "point_semantics" in tasks and not cfg["semantic_map"]:
        raise ValueError("semantic_map: empty")
    transform = cfg["model_from_vcs"]
    numeric(transform["translation"], (3,), "translation")
    numeric(transform["yaw"], (), "yaw")
    track = cfg["tracking"]
    integer(track["max_gap_frames"], "max_gap_frames")
    if (
        track["mode"] not in ("associate", "passthrough")
        or numeric(track["distance_m"], (), "distance_m") <= 0
    ):
        raise ValueError("tracking: check mode and distance_m")
    return cfg


class MockBackend:
    """Create measurements from the decoded input; never load a model or use a network."""

    def predict(self, batch):
        output = []
        for frame in batch:
            views = {}
            for cam, view in frame.views.items():
                gray = view.image[:, :, 0]
                mask = gray > 180
                yy, xx = np.where(mask)
                boxes = []
                if len(xx):
                    box = [int(xx.min()), int(yy.min()), int(xx.max()) + 1, int(yy.max()) + 1]
                    boxes = [dict(box=box, class_id=0, score=p) for p in (0.9, 0.7, 0.1)]
                views[cam] = {"boxes2d": boxes, "lanes": [{"class_id": 0, "mask": mask}]}
            fg = frame.points[:, 3] > 0.5
            boxes = []
            if fg.any():
                box = [*frame.points[fg, :3].mean(axis=0), 4.2, 1.8, 1.4, 0.4]
                boxes = [dict(box=box, score=p, class_id=0) for p in (0.91, 0.72, 0.15)]
            ids = fg.astype(np.int16)
            output.append(
                dict(
                    key=frame.key,
                    views=views,
                    boxes3d=boxes,
                    point_semantics=ids,
                    point_instances=np.column_stack((ids, ids)),
                )
            )
        return output

    def close(self):
        pass


def build_mock(options):
    if options:
        raise ValueError("MockBackend takes no options")
    return MockBackend()


def equivalent(first, second):
    def inventory(root):
        return {p.relative_to(root) for p in root.rglob("*") if p.is_file()}

    files = inventory(first)
    return (
        second.is_dir()
        and files == inventory(second)
        and all(filecmp.cmp(first / path, second / path, shallow=False) for path in files)
    )


class Plugin:
    def __init__(self, config=DEFAULT_CONFIG):
        self.path = Path(config).resolve()
        self.cfg = None
        self.backend = None

    def close(self):
        old, self.backend, self.cfg = self.backend, None, None
        if old is not None:
            old.close()

    def configure(self):
        cfg = checked_config(self.path)
        if cfg == self.cfg:
            return
        self.close()
        module, attr = cfg["backend"]["factory"].split(":")
        factory = getattr(importlib.import_module(module, __package__), attr)
        options = dict(cfg["backend"]["options"])
        if "model_path" in options:
            options["model_path"] = str((self.path.parent / options["model_path"]).resolve())
        backend = factory(options)
        if not callable(getattr(backend, "close", None)):
            raise TypeError("backend must supply close()")
        if not callable(getattr(backend, "predict", None)):
            backend.close()
            raise TypeError("backend must supply predict(batch)")
        self.backend, self.cfg = backend, cfg

    def run(self, clip, output, stage="full"):
        clip, output = Path(clip).resolve(), Path(output).resolve()
        if stage not in ("full", "detect"):
            raise ValueError("stage: expected full or detect")
        if output == clip or output in clip.parents:
            raise ValueError("output must be a separate result directory")
        try:
            self.configure()
            tasks = set(self.cfg["tasks"])
            if stage == "detect":
                if "boxes3d" not in tasks:
                    raise ValueError("detect stage requires boxes3d")
                tasks = {"boxes3d"}
            paths = frame_files(clip, camera_only=tasks <= {"boxes2d", "lanes"})
            tracker = ClipTracker(self.cfg["tracking"]) if stage == "full" and "boxes3d" in tasks else None
            output.parent.mkdir(parents=True, exist_ok=True)
            with tempfile.TemporaryDirectory(dir=output.parent, prefix=".scaling-") as temp:
                spool = Path(temp) / "result"
                spool.mkdir()
                self._batches(paths, spool, tasks, tracker)
                # A successful retry may observe an already published immutable result.
                if not output.exists():
                    try:
                        spool.rename(output)
                        return output
                    except OSError:
                        if not output.exists():
                            raise
                if not equivalent(spool, output):
                    raise FileExistsError(
                        f"{output}: differs from generated result; select a fresh destination"
                    )
            return output
        except Exception:
            self.close()
            raise

    def _batches(self, paths, out, tasks, tracker):
        size = self.cfg["batch_size"]
        for start in range(0, len(paths), size):
            batch = []
            for path in paths[start : start + size]:
                try:
                    batch.append(load_frame(path, self.cfg, tracker is not None))
                except Exception as exc:
                    raise ValueError(f"{path}: {exc}") from exc
            predictions = self.backend.predict(batch)
            if not isinstance(predictions, (list, tuple)) or len(predictions) != len(batch):
                raise ValueError(f"{batch[0].key}: backend batch cardinality mismatch")
            for offset, (frame, pred) in enumerate(zip(batch, predictions)):
                try:
                    if pred["key"] != frame.key:
                        raise ValueError("prediction timestamp/order mismatch")
                    if "boxes3d" in tasks:
                        rows = detections(pred["boxes3d"], self.cfg)
                        write_3d(out, frame, rows, tracker, start + offset)
                    if tasks.intersection({"boxes2d", "lanes"}):
                        if set(pred["views"]) != set(frame.views):
                            raise ValueError("prediction camera set mismatch")
                        for cam, view in frame.views.items():
                            write_camera(out, cam, view, pred["views"][cam], self.cfg, tasks)
                    write_points(out, frame, pred, self.cfg, tasks)
                except Exception as exc:
                    raise ValueError(f"{frame.key}: {exc}") from exc


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, default=DEFAULT_CONFIG)
    parser.add_argument("--clip", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    plugin = Plugin(args.config)
    try:
        print(plugin.run(args.clip, args.output))
    finally:
        plugin.close()


if __name__ == "__main__":
    main()
