"""Small real-format inputs and observable end-to-end checks for the supplied template."""

import json
from pathlib import Path

import cv2
import numpy as np
import yaml
from pypcd4 import Encoding, PointCloud

from readback import check, read, validate_output

KEYS = ["1740000000.010000", "1740000000.110000", "1740000000.210000"]


def make_clip(root):
    for folder in ("data", "front_wide", "perception"):
        (root / folder).mkdir(parents=True)
    for i, key in enumerate(KEYS):
        bright = i != 1
        pc = root / "perception" / (key + ".pcd")
        # intensity deliberately follows an unrelated field; one point is background.
        pc.write_text(
            "VERSION .7\nFIELDS x y z ring intensity\nSIZE 4 4 4 4 4\n"
            "TYPE F F F F F\nCOUNT 1 1 1 1 1\nWIDTH 3\nHEIGHT 1\n"
            f"POINTS 3\nDATA ascii\n{10 - i} 1 2 7 {int(bright)}\n"
            f"{12 - i} 1 2 8 {int(bright)}\n0 0 0 9 0\n"
        )
        if i:
            cloud = PointCloud.from_path(pc)
            cloud.save(pc, encoding=(Encoding.BINARY if i == 1 else Encoding.BINARY_COMPRESSED))
        img_key = key[:-1] + "7"
        image = np.zeros((48, 96, 3), np.uint8)
        if bright:
            image[10:30, 25:70] = 245
        check(cv2.imwrite(str(root / "front_wide" / (img_key + ".jpg")), image), "JPEG writer")
        tx = [[0, -1, 0, 1], [0, 0, -1, 0], [1, 0, 0, 0], [0, 0, 0, 1]]
        sensor = dict(time=img_key, intrinsics=[[40, 0, 48], [0, 42, 24], [0, 0, 1]], D=[0, 0, 0, 0], Tx=tx)
        data = {
            "sensors": {
                "/front_wide/image_raw/compressed": sensor,
                "/perception/pcd_in_map": {"pose_slerp": {"pose": [i, 0, 0, 0, 0, 0, 1]}},
            }
        }
        (root / "data" / (key + ".json")).write_text(json.dumps(data))
    return root


def make_onnx(path):
    import onnx
    from onnx import TensorProto as T, helper as h, numpy_helper

    def tensor(name, values, dtype):
        return numpy_helper.from_array(np.asarray(values, dtype=dtype), name)

    constants = [
        tensor("idx", [0, 1, 2], np.int64),
        tensor("extent", [[4.0, 2.0, 1.0, 0.0]], np.float32),
        tensor("confidence", [0.83], np.float32),
        tensor("category", [0], np.int64),
    ]
    nodes = [
        h.make_node("ReduceMean", ["xyzi"], ["mean"], axes=[0], keepdims=1),
        h.make_node("Gather", ["mean", "idx"], ["center"], axis=1),
        h.make_node("Concat", ["center", "extent"], ["detections"], axis=1),
    ]
    graph = h.make_graph(
        nodes,
        "mean_point_box",
        [h.make_tensor_value_info("xyzi", T.FLOAT, ["points", 4])],
        [
            h.make_tensor_value_info("detections", T.FLOAT, [1, 7]),
            h.make_tensor_value_info("confidence", T.FLOAT, [1]),
            h.make_tensor_value_info("category", T.INT64, [1]),
        ],
        initializer=constants,
    )
    model = h.make_model(graph, opset_imports=[h.make_opsetid("", 13)], ir_version=8)
    onnx.checker.check_model(model)
    onnx.save(model, str(path))


def assert_mock(out):
    tracks = []
    for i, key in enumerate(KEYS):
        bright = i != 1
        det = read(out / "annotations" / (key + ".json"))["labels"]
        check(len(det) == int(bright), "NMS or empty-frame handling")
        if bright:
            box = det[0]["lidar_3d_bbox"]
            check(
                np.allclose(list(box["center"].values()), [11 - i, 1, 2], atol=1e-5),
                "inverse model transform",
            )
            check(np.isclose(box["rotation"]["yaw"], 0.4 - 0.25), "inverse yaw")
            tracks.append(read(out / "lidar_trk_annos" / (key + ".json"))["labels"][0]["tracker_id"])
        image = read(out / "detect2d" / "front_wide" / "det" / "json" / (key[:-1] + "7.json"))
        check(len(image["objects"]) == int(bright), "2D NMS")
        if bright:
            r = image["objects"][0]["rect_data"]
            check([r[k] for k in ("left", "top", "right", "bottom")] == [25, 10, 70, 30], "inverse letterbox")
        instances = np.fromfile(out / "instances" / "00" / "predictions" / (key + ".label"), "<u4")
        check(
            instances.tolist() == ([65537, 65537, 0] if bright else [0, 0, 0]), "point instance bit ordering"
        )
    check(tracks == [1, 1], "track ID lost across tail batch/empty frame")


def run(module, template_cfg, temp, mode):
    clip = make_clip(temp / "clip")
    cfg = yaml.safe_load(template_cfg.read_text())
    # The golden fixture has one camera and uses all task heads, independent of user weights.
    cfg.update(
        tasks=sorted(module.TASKS),
        cameras=["front_wide"],
        image_hw=[64, 96],
        batch_size=2,
        classes={0: "Car"},
        score_min=0.4,
        nms_iou=0.5,
        model_from_vcs=dict(translation=[2.0, -3.0, 0.5], yaw=0.25),
        tracking=dict(mode="associate", distance_m=0.2, max_gap_frames=1),
        backend=dict(factory=".plugin_template:build_mock", options={}),
        semantic_map={0: 1, 1: 3, 255: 20},
        semantic_names={1: "ground", 3: "car", 20: "Barrier_gates_and_gate_rods"},
        lane_classes={0: {"type": "solid", "color": "white"}},
    )
    path = temp / "active.yaml"
    path.write_text(yaml.safe_dump(cfg))
    runner = module.Plugin(path)
    try:
        out = runner.run(clip, temp / "mock")
        validate_output(clip, out, cfg)
        assert_mock(out)
        old = runner.backend
        runner.run(clip, out)  # identical retry
        check(runner.backend is old, "unnecessary session rebuild")
        from check_failures import exercise

        exercise(module, cfg, clip, temp)
        if mode == "onnx":
            make_onnx(temp / "tiny.onnx")
            cfg.update(
                tasks=["boxes3d"],
                cameras=[],
                backend=dict(
                    factory=".onnx_backend:build_backend",
                    options=dict(
                        model_path="tiny.onnx",
                        bindings=dict(
                            points="xyzi", boxes="detections", scores="confidence", classes="category"
                        ),
                    ),
                ),
            )
            path.write_text(yaml.safe_dump(cfg))
            import shutil

            next_clip = Path(shutil.copytree(clip, temp / "next-clip"))
            released = []
            old.close = lambda: released.append(True)
            out = runner.run(next_clip, temp / "onnx")
            check(released == [True], "previous backend was not released once")
            validate_output(next_clip, out, cfg)
            check(runner.backend is not old, "configuration change ignored")
            box = read(out / "annotations" / (KEYS[0] + ".json"))["labels"][0]["lidar_3d_bbox"]
            check(
                np.isclose(box["score"], 0.83) and np.isclose(box["center"]["x"], 22 / 3),
                "ONNX computation or binding error",
            )
            session = runner.backend
            runner.close()
            check(session.session is None, "ORT session retained after close")
    finally:
        runner.close()
    return clip
