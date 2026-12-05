import base64
from io import BytesIO
import zlib

import numpy as np
from PIL import Image
from foxglove_schemas_protobuf.CompressedImage_pb2 import CompressedImage
from foxglove_schemas_protobuf.ImageAnnotations_pb2 import ImageAnnotations
from foxglove_schemas_protobuf.PackedElementField_pb2 import PackedElementField
from foxglove_schemas_protobuf.PointCloud_pb2 import PointCloud
from foxglove_schemas_protobuf.PointsAnnotation_pb2 import PointsAnnotation


def image_message(image, ns, camera, fmt="jpeg"):
    stream = BytesIO()
    image.save(stream, format=fmt, **({"quality": 90} if fmt == "jpeg" else {}))
    msg = CompressedImage(frame_id=camera, data=stream.getvalue(), format=fmt)
    msg.timestamp.FromNanoseconds(ns)
    return msg


def overlays(labels, ns):
    msg = ImageAnnotations()
    msg.timestamp.FromNanoseconds(ns)
    for obj in labels["objects"]:
        rect = obj["rect_data"]
        shape = msg.points.add(type=PointsAnnotation.LINE_LOOP, thickness=4)
        shape.timestamp.FromNanoseconds(ns)
        shape.outline_color.g = shape.outline_color.a = 1
        x, y, r, b = (rect[k] for k in ("left", "top", "right", "bottom"))
        for u, v in ((x, y), (r, y), (r, b), (x, b)):
            shape.points.add(x=u, y=v)
        label = msg.texts.add(text=f"{obj['label']} {rect['score']:.3f}", font_size=28)
        label.timestamp.FromNanoseconds(ns)
        label.position.x, label.position.y = x, y
        label.text_color.r = label.text_color.g = label.text_color.b = label.text_color.a = 1
        label.background_color.a = 0.75
    return msg


def cloud_message(points, ns):
    msg = PointCloud(frame_id="vehicle", point_stride=16, data=np.asarray(points, dtype="<f4").tobytes())
    msg.pose.orientation.w = 1
    msg.timestamp.FromNanoseconds(ns)
    for i, name in enumerate(("x", "y", "z", "intensity")):
        msg.fields.add(name=name, offset=i * 4, type=PackedElementField.FLOAT32)
    return msg


def masks(result):
    spec = result["mask"]
    shape = tuple(spec["shape"])
    raw = zlib.decompress(base64.b64decode(spec["data"], validate=True))
    size = int(np.prod(shape))
    if spec["encoding"] != "packbits-big+zlib+base64" or len(raw) != (size + 7) // 8:
        raise ValueError("invalid mask encoding or length")
    return np.unpackbits(np.frombuffer(raw, np.uint8), count=size).reshape(shape)


def mask_image(image, results):
    canvas = np.array(image)
    palette = ((30, 210, 255), (255, 220, 40), (250, 50, 220), (255, 85, 35))
    layers = [*masks(results["lanes"]), *masks(results["domain"])]
    for layer, color in zip(layers, palette):
        mask = (
            np.asarray(
                Image.fromarray(layer).resize(image.size, getattr(Image, "Resampling", Image).NEAREST)
            )
            != 0
        )
        canvas[mask] = canvas[mask] * 0.45 + np.array(color) * 0.55
    return Image.fromarray(canvas)


def layout(cameras, front, cloud, boxes=False):
    configs, tabs = {}, []

    def panel(kind, name, cfg):
        ident = kind + "!" + name
        configs[ident] = cfg
        return ident

    for cam in cameras:
        topic = f"/camera/{cam}"
        annotation = topic + "/annotations"
        pid = panel(
            "Image",
            cam,
            dict(
                title=cam,
                imageMode=dict(
                    imageTopic=topic + "/image", annotations={annotation: dict(visible=True)}
                ),
                topics={annotation: dict(visible=True)},
                synchronize=True,
            ),
        )
        tabs.append(dict(title=cam, layout=pid))
    pid = panel(
        "Image",
        "masks",
        dict(title="Front • lanes / construction", imageMode=dict(imageTopic=f"/camera/{front}/masks")),
    )
    tabs.append(dict(title="Checkpoint masks", layout=pid))
    if cloud:
        pid = panel(
            "3D",
            "points",
            dict(
                title="LiDAR • vehicle",
                fixedFrame="vehicle",
                followTf="vehicle",
                topics={
                    **({"/lidar/boxes": dict(visible=True)} if boxes else {}),
                    "/lidar/points": dict(
                        visible=True, colorMode="colormap", colorField="intensity", pointSize=2
                    )
                },
                cameraState=dict(
                    distance=65, phi=60, thetaOffset=90, targetOffset=[20, 0, 0], perspective=True
                ),
            ),
        )
        tabs.append(dict(title="LiDAR", layout=pid))
    main = panel("Tab", "views", dict(activeTabIdx=0, tabs=tabs))
    return dict(
        layout=main,
        configById=configs,
        globalVariables={},
        userNodes={},
        playbackConfig=dict(speed=1),
        metadata=dict(name="Scaling-me offline pre-annotation"),
    )
