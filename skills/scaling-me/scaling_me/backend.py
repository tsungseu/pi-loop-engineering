"""Load the optional MDAS A1 deployment only after binding a local checkout."""
from importlib.util import module_from_spec, spec_from_file_location
import sys
from pathlib import Path

from .common import read, require, sha, state_path


def bind(repo, manifest, runner):
    repo, manifest, runner = (Path(p).resolve(strict=True) for p in (repo, manifest, runner))
    return dict(
        repo=str(repo), manifest=str(manifest), runner=str(runner), manifest_sha256=sha(manifest)
    )


class LocalModels:
    def __init__(self, cfg):
        root = Path(cfg["repo"])
        require(
            sha(cfg["manifest"]) == cfg["manifest_sha256"],
            "deployment manifest changed; run prepare-models",
        )
        for path in (cfg["runner"], str(root / "tools/mdas-replay")):
            if path not in sys.path:
                sys.path.insert(0, path)
        source = spec_from_file_location("scaling_me_a1_models", root / "src/mdas_label/scene/models.py")
        module = module_from_spec(source)
        source.loader.exec_module(module)

        specs = read(cfg["manifest"])["models"]
        module.validate_model_sources(specs)
        for spec in specs:
            require(sha(spec["path"]) == spec["sha256"], f"{spec['name']}: deployment hash mismatch")
        self.specs = {s["name"]: s for s in specs}
        self.runtime = module.Models(specs)
        self.resize = module.resized

    def infer(self, role, image):
        return self.runtime.infer(role, self.resize(image, role), image.size, publish_outputs=True)

    def predict(self, batch):
        """Implement the graph adapter's boxes2d contract on original JPEG pixels."""
        from PIL import Image

        classes = {v: int(k) for k, v in self.specs["det"]["parameters"]["labels"].items()}
        predictions = []
        for frame in batch:
            views = {}
            for camera, view in frame.views.items():
                with Image.open(view.source_path) as original:
                    detections = self.infer("det", original.convert("RGB"))["detections"]
                rows = []
                for obj in detections:
                    box = [v * view.scale[i % 2] + view.pad[i % 2] for i, v in enumerate(obj["xyxy"])]
                    rows.append(dict(box=box, class_id=classes[obj["label"]], score=obj["score"]))
                views[camera] = dict(boxes2d=rows)
            predictions.append(dict(key=frame.key, views=views))
        return predictions

    def close(self):
        self.runtime.runners.clear()


def build_backend(options):
    """Load the deployment bound by prepare-models at the next Clip boundary."""
    require(not set(options) - {"binding"}, "unsupported A1 backend options")
    return LocalModels(read(options.get("binding", state_path())))


def select_roi(entry, detections, size):
    require(entry is None or isinstance(entry, dict), "ROI must be an object")
    if entry is None or entry.get("ego_lane") is not True or not entry.get("source"):
        return None, "missing_ego_lane_roi"
    box = entry["xyxy"]
    require(len(box) == 4 and all(type(v) is int for v in box), "ROI xyxy must use integer pixels")
    x, y, r, b = box
    require(0 <= x < r <= size[0] and 0 <= y < b <= size[1], "ROI outside original image")
    if entry.get("refine_with_detector"):
        import math

        matches = [
            d["xyxy"]
            for d in detections
            if d["label"] == "traffic light"
            and x <= d["xyxy"][0]
            and y <= d["xyxy"][1]
            and d["xyxy"][2] <= r
            and d["xyxy"][3] <= b
        ]
        if len(matches) != 1:
            return None, "missing_or_ambiguous_lamp_detection"
        a, c, e, f = matches[0]
        box = [math.floor(a), math.floor(c), math.ceil(e), math.ceil(f)]
    return box, None
