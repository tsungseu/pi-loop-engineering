"""Small failure and clock regressions for the offline CLI."""
import json
from contextlib import ExitStack
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from scaling_me.backend import select_roi
from scaling_me.common import sha
from scaling_me.inputs import Sources, m18_calibration, nanoseconds


class OfflineInputs(unittest.TestCase):
    def test_device_precision(self):
        self.assertEqual(nanoseconds("1790065595.933304500"), 1790065595933304500)
        for value in ("1.0000000001", "-0.1", "NaN", "../1"):
            with self.subTest(value=value), self.assertRaises(ValueError):
                nanoseconds(value)

    def test_reject_changed_calibration(self):
        with TemporaryDirectory() as name:
            root = Path(name)
            asset = root / "configs/calibration/vehicle/M18-12/imu/ins2car.json"
            asset.parent.mkdir(parents=True)
            asset.write_text("{}")
            profile = root / "tools/mdas-replay/profiles/projection_m18_12_assumed_v1.json"
            profile.parent.mkdir(parents=True)
            digests = {"imu/ins2car.json": sha(asset)}
            profile.write_text(json.dumps({"assets": digests}))
            self.assertEqual(m18_calibration(root)[1], digests)
            asset.write_text('{"different": true}')
            with self.assertRaisesRegex(ValueError, "M18 calibration mismatch"):
                m18_calibration(root)

    def test_lamp_evidence(self):
        self.assertEqual(select_roi(None, [], (100, 80)), (None, "missing_ego_lane_roi"))
        region = dict(
            ego_lane=True, source="clip-review", xyxy=[5, 5, 70, 50], refine_with_detector=True
        )
        light = dict(label="traffic light", xyxy=[10.1, 12.2, 16.6, 30.2])
        self.assertEqual(select_roi(region, [light], (100, 80)), ([10, 12, 17, 31], None))
        self.assertIsNone(select_roi(region, [light, light], (100, 80))[0])
        with self.assertRaises(ValueError):
            select_roi(dict(region, xyxy=[0, 0, 101, 20]), [], (100, 80))

    def test_clip_calibration_and_missing_image(self):
        with TemporaryDirectory() as name, ExitStack() as stack:
            root = Path(name)
            (root / "data").mkdir()
            path = root / "data/1.0.json"
            sensor = dict(
                time="1.0",
                intrinsics=[[1, 0, 0], [0, 1, 0], [0, 0, 1]],
                D=[0] * 5,
                Tx=[[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]],
            )
            payload = {"sensors": {"/front/image_raw/compressed": sensor}}
            path.write_text(json.dumps(payload))
            src = Sources(root, root, {}, stack)
            self.assertEqual(src.anchors, {10**9: [20, 50, 80]})
            with self.assertRaises(FileNotFoundError):
                next(src.events())
            sensor["intrinsics"][0][0] = 0
            path.write_text(json.dumps(payload))
            with self.assertRaisesRegex(ValueError, "intrinsics"):
                Sources(root, root, {}, stack)


if __name__ == "__main__":
    unittest.main()
