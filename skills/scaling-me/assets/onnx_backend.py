"""CPU example for point detectors exporting packed XYZ/intensity and per-frame rows."""


class OnnxDetector:
    def __init__(self, options):
        import onnxruntime as ort

        self.names = options["bindings"]
        if set(self.names) != {"points", "boxes", "scores", "classes"}:
            raise ValueError("bindings: set points, boxes, scores and classes")
        self.session = ort.InferenceSession(options["model_path"], providers=["CPUExecutionProvider"])
        if {i.name for i in self.session.get_inputs()} != {self.names["points"]} or not {
            self.names[k] for k in ("boxes", "scores", "classes")
        }.issubset({o.name for o in self.session.get_outputs()}):
            self.close()
            raise ValueError("ONNX tensor names do not match bindings")

    def predict(self, batch):
        predictions = []
        outputs = [self.names[k] for k in ("boxes", "scores", "classes")]
        # Each ragged point cloud is one ORT call; preserve outer batch ordering.
        for frame in batch:
            boxes, scores, labels = self.session.run(outputs, {self.names["points"]: frame.points})
            if (
                boxes.ndim != 2
                or boxes.shape[1] != 7
                or scores.shape != (len(boxes),)
                or labels.shape != scores.shape
                or labels.dtype.kind not in "iu"
            ):
                raise ValueError("ONNX outputs must be boxes[N,7], scores[N], integer classes[N]")
            rows = [
                dict(box=box, score=score, class_id=cls) for box, score, cls in zip(boxes, scores, labels)
            ]
            predictions.append(dict(key=frame.key, boxes3d=rows))
        return predictions

    def close(self):
        self.session = None


def build_backend(options):
    return OnnxDetector(options)
