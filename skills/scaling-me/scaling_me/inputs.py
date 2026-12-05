"""Yield images at exposure timestamps and clouds at acquisition timestamps."""
from decimal import Decimal
from heapq import merge
from pathlib import Path

import av
import numpy as np
from PIL import Image

from .common import read, require, sha
from .templates.clip_io import calibration, frame_files, load_points, numeric, timestamp


def nanoseconds(key):
    n = timestamp(key) * Decimal(10**9)
    require(n == n.to_integral_value() and 0 <= n < 2**64, f"timestamp outside MCAP precision: {key}")
    return int(n)


def one(root, pattern):
    paths = list(root.glob(pattern))
    require(len(paths) == 1, f"{root}: expected one {pattern}, found {len(paths)}")
    return paths[0]


def m18_calibration(repo):
    profile = read(repo / "tools/mdas-replay/profiles/projection_m18_12_assumed_v1.json")
    directory = repo / "configs/calibration/vehicle/M18-12"
    assets = {k: v for k, v in profile["assets"].items() if k.startswith(("camera/", "lidar/", "imu/"))}
    for name, digest in assets.items():
        require(sha(directory / name) == digest, f"M18 calibration mismatch: {name}")
    return directory, assets


def video_events(container, table, camera, size):
    stream = container.streams.video[0]
    stream.codec_context.thread_count = 1
    last_pts = None
    count = 0
    for frame in container.decode(stream):
        require(count < len(table), f"{camera}: extra video frame {count}")
        require(
            frame.pts is not None and (last_pts is None or last_pts < frame.pts),
            f"{camera}: unordered PTS",
        )
        require((frame.width, frame.height) == tuple(size), f"{camera}: unexpected image dimensions")
        ns = table[count]
        last_pts = frame.pts
        count += 1
        yield ns, camera, f"{ns//10**9}.{ns%10**9:09d}", frame.to_image()
    require(count == len(table), f"{camera}: decoded {count} images for {len(table)} timestamps")


def m18_clouds(path, nav, calib_dir, pairs, tables, scan_poses):
    from mdas_replay.lidar import calibration
    from mdas_replay.nav import read_navigation
    from mdas_replay.projection.geometry import lidar_mount, rigid, P
    from mdas_replay.projection.timing import decoded_scans, nearest, Poses, to_world, quat_from_matrix

    mount, _ = lidar_mount(read(calib_dir / "lidar/front-lidar.json")["extrinsic_matrix"])
    imu, _ = rigid(read(calib_dir / "imu/ins2car.json")["Extrinsic"], rounded=True)
    events, _ = read_navigation(nav)
    rows = []
    for _, ns, topic, _, m, _ in events:
        if topic == "/sensor/ins":
            valid = (
                m["ins_status"]["status"],
                m["pos_type"]["type"],
                m["nov_header"]["time_status"],
            ) == (3, 56, 180)
            rows.append(dict(m, timestamp_ns=ns, valid_state=valid))
    poses = Poses.from_ins(rows, P @ imu)
    for scan in decoded_scans(path, calibration(path)):
        ns = scan["midpoint_ns"]
        hits = {c: t[nearest(t, ns)] for c, t in tables.items()}
        source = scan["points"]
        world, covered = to_world(source, scan["point_times"], poses, P @ mount)
        rot, trans, valid = poses.query([ns])
        require(valid[0] and covered.all(), f"EM4 {ns}: missing INS coverage")
        qw, qx, qy, qz = quat_from_matrix(rot[0])
        scan_poses[ns] = np.array([*trans[0], qx, qy, qz, qw])
        cloud = np.empty((len(source), 4), dtype="<f4")
        cloud[:, :3] = (world - trans[0]) @ rot[0]
        cloud[:, 3] = source[:, 3]
        pairs.append(dict(scan_ns=ns, cameras=hits))
        yield ns, "", "", cloud
    require(pairs, f"{path}: no complete scans")


class Sources:
    def __init__(self, repo, root, options, stack):
        self.root = root
        self.file_ids = {}
        self.calibration = {}
        self.tables = {}
        self.pairs = []
        self.scan_poses = {}
        self.streams = []
        self.cloud = False
        if (root / "data").is_dir():
            self.kind = "smart_unilabel"
            self._clip(options)
        else:
            self.kind = "m18"
            self._m18(repo, stack)
        require(self.tables, "no cameras in dataset")
        default = next(iter(self.tables)) if len(self.tables) == 1 else "center_camera_fov120"
        self.front = options.get("front_camera", default)
        require(self.front in self.tables, f"configure front_camera for this Clip: {list(self.tables)}")
        times = self.tables[self.front]
        self.anchors = {}
        for pct in (20, 50, 80):
            target = times[0] + (times[-1] - times[0]) * pct // 100
            hit = min(times, key=lambda n: (abs(n - target), n))
            self.anchors.setdefault(hit, []).append(pct)

    def _identity(self, path):
        require(path.resolve().is_relative_to(self.root), f"input escapes dataset: {path}")
        st = path.stat()
        return (st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns, st.st_ctime_ns)

    def _admit(self, *paths):
        for path in paths:
            self.file_ids[path] = self._identity(path)

    def fingerprints(self):
        result = {}
        for path, identity in sorted(self.file_ids.items()):
            digest = sha(path)
            require(self._identity(path) == identity, f"input changed during inference: {path}")
            result[str(path.relative_to(self.root))] = digest
        return result

    def _m18(self, repo, stack):
        from mdas_replay.readers import camera_times

        profiles = repo / "tools/mdas-replay/profiles"
        profile = read(profiles / "m18_12.json")
        calib_dir, self.calibration = m18_calibration(repo)
        for cam in profile["cameras"]:
            stem = f"{profile['session']}_camera{cam['index']:02d}"
            csv = self.root / "camera" / (stem + ".csv")
            video = csv.with_suffix(".mp4")
            self._admit(csv, video)
            times = camera_times(csv)
            self.tables[cam["name"]] = times
            container = stack.enter_context(av.open(str(video)))
            self.streams.append(video_events(container, times, cam["name"], cam["size"]))
        lidar = self.root / profile["lidar"]["source_file"]
        nav = one(self.root / "ins", "*_rtk.pcap")
        self._admit(lidar, nav)
        self.cloud = True
        self.streams.append(m18_clouds(lidar, nav, calib_dir, self.pairs, self.tables, self.scan_poses))

    def _clip(self, options):
        meta = frame_files(self.root, camera_only=True)
        images = {}
        frames = {}
        cameras = options.get("cameras")
        for path in meta:
            self._admit(path)
            sensors = read(path)["sensors"]
            if cameras is None:
                cameras = sorted(
                    k.split("/")[1]
                    for k in sensors
                    if k.startswith("/") and k.endswith("/image_raw/compressed")
                )
            require(
                isinstance(cameras, list) and len(set(cameras)) == len(cameras), "invalid camera list"
            )
            refs = {}
            for cam in cameras:
                require(cam not in ("", ".", "..") and Path(cam).name == cam, "invalid camera name")
                sensor = sensors[f"/{cam}/image_raw/compressed"]
                calibration(sensor, cam)
                key = sensor["time"]
                ns = nanoseconds(key)
                by_time = images.setdefault(cam, {})
                require(ns not in by_time or by_time[ns] == key, f"{cam}: ambiguous timestamp {key}")
                by_time[ns] = key
                refs[cam] = ns
            frames[path.stem] = refs
            pose = sensors.get("/perception/pcd_in_map", {}).get("pose_slerp", {}).get("pose")
            if pose is not None:
                pose = numeric(pose, (7,), "pose_slerp.pose")
                require(
                    np.isclose(np.linalg.norm(pose[3:]), 1, atol=1e-4), "invalid Clip pose quaternion"
                )
                self.scan_poses[nanoseconds(path.stem)] = pose
        for cam, rows in images.items():
            self.tables[cam] = sorted(rows)
            self.streams.append(self._images(cam, rows))
        if (self.root / "perception").is_dir():
            self.cloud = True
            self.streams.append(self._point_files(frames))

    def _point_files(self, frames):
        for path in frame_files(self.root):
            ns = nanoseconds(path.stem)
            self._admit(path)
            self.pairs.append(dict(scan_ns=ns, cameras=frames[path.stem]))
            yield ns, "", path.stem, load_points(path, dict(yaw=0, translation=[0, 0, 0]))

    def _images(self, camera, rows):
        for ns, key in sorted(rows.items()):
            path = self.root / camera / (key + ".jpg")
            self._admit(path)
            with Image.open(path) as image:
                yield ns, camera, key, image.convert("RGB")

    def events(self):
        return merge(*self.streams, key=lambda row: (row[0], row[1]))
