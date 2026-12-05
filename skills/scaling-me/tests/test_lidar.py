"""Regression tests for LiDAR geometry, object identity and replay."""
from tempfile import TemporaryDirectory
from pathlib import Path
import unittest
from zipfile import ZipFile

import numpy as np
from scaling_me.centerpoint import CATEGORIES, bind_bundle, decode, pillars
from scaling_me.lidar_export import LidarExport
from scaling_me.lidar_verify import point_support, verify_scene


class LidarContracts(unittest.TestCase):
    def test_bundle_refuses_checksum_mismatch(self):
        with TemporaryDirectory() as directory:
            path = Path(directory) / "bad.zip"
            with ZipFile(path, "w") as archive:
                archive.writestr("SHA256SUMS.txt", "0" * 64 + "  hf_models.lock.json\n")
                archive.writestr("hf_models.lock.json", "{}")
            with self.assertRaisesRegex(ValueError, "archive checksum"):
                bind_bundle(path)

    def test_single_sweep_features(self):
        params = dict(point_cloud_range=[0, 0, 0, 2, 2, 2], voxel_size=[1, 1, 2], max_voxel_size=2)
        pts = np.array([[0.2, 0.3, 0.4, 171], [0.6, 0.7, 0.8, 128], [2, 1, 1, 255]], np.float32)
        features, keys, grid = pillars(pts, params)
        self.assertEqual(grid, (2, 2))
        self.assertEqual(keys.tolist(), [0])
        np.testing.assert_allclose(
            features[0, 0], [0.2, 0.3, 0.4, 0, -0.2, -0.2, -0.2, -0.3, -0.2], atol=1e-6
        )
        self.assertFalse(features[0, 2:].any())

    def test_decode_order_and_yaw(self):
        def tensor(values):
            return np.array(values, np.float32).reshape(1, -1, 1, 1)

        params = dict(
            class_names=["CAR"],
            detection_score_thresholds=dict(
                distance_bin_upper_limits=[50], min_confidence_scores={"CAR": [0.4]}
            ),
            yaw_norm_thresholds=[0.3],
            point_cloud_range=[0, 0, -4, 10, 10, 6],
            voxel_size=[0.32, 0.32, 10],
            downsample_factor=2,
        )
        outs = list(map(tensor, ([2], [0.5, 0.25], [1], np.log([2, 4, 1.5]), [1, 0], [0, 0])))
        remap = [np.zeros((len(CATEGORIES), len(CATEGORIES))) for _ in range(3)]
        ((name, _, box, _),) = decode(outs, params, remap)
        self.assertEqual(name, "CAR")
        np.testing.assert_allclose(box[:6], [0.32, 0.16, 1, 4, 2, 1.5], atol=1e-6)
        self.assertAlmostEqual(np.cos(box[6]), -1)

    def test_scene_identity_and_pose_gap(self):
        box = np.array([5, 0, 1, 4, 2, 2, np.pi / 2])

        class Detector:
            def detect(self, pts):
                return [("CAR", 0.7, box, None)]

        pts = np.array([[5, 1.8, 1, 0], [6.5, 0, 1, 0], [5, 0, 4, 0]])
        pose = np.array([0, 0, 0, 0, 0, 0, 1])
        with TemporaryDirectory() as name:
            path = Path(name)
            export = LidarExport(Detector(), path)
            for i, (p, ident) in enumerate(
                [(pose, "track-1"), (pose, "track-1"), (None, "frame-3000000000-0"), (pose, "track-2")],
                1,
            ):
                ns = i * 10**9
                expected = {ident: ("CAR", 0.7, box.tolist())}
                msg = export.emit(ns, str(i), pts, p)
                verify_scene(msg.SerializeToString(), ns, expected)
                self.assertEqual(point_support(pts, expected)["points_per_box"], [1])
                self.assertEqual(
                    (path / "lidar_trk_annos" / (str(i) + ".json")).exists(), p is not None
                )
                msg.entities[0].cubes[0].size.x += 1
                with self.assertRaisesRegex(ValueError, "Foxglove"):
                    verify_scene(msg.SerializeToString(), ns, expected)
