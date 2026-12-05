"""Start this module on the existing detect3d queue in a DetectionService environment."""

import argparse
from pathlib import Path

import config
from worker.base_worker import BaseWorker

from .plugin_template import DEFAULT_CONFIG, Plugin


class ScalingMeWorker(BaseWorker):
    def __init__(self, config_path=DEFAULT_CONFIG, queue_name=None, gpu_id=0):
        super().__init__(queue_name or config.QUEUE_DETECT3D, gpu_id)
        self.plugin = Plugin(config_path)

    def execute(self, task_id: str, clip_path: str) -> dict:
        self._update_step_status(task_id, "detect3d", config.STATUS_RUNNING)
        try:
            out = self.plugin.run(clip_path, Path(clip_path) / "annotations_caic", stage="detect")
        except Exception as exc:
            self._update_step_status(task_id, "detect3d", config.STATUS_FAILED, str(exc))
            return {"status": "failed", "error": str(exc)}
        self._update_step_status(task_id, "detect3d", config.STATUS_COMPLETED)
        return {"status": "completed", "output_path": str(out), "message": "published detection frames"}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", default=DEFAULT_CONFIG)
    parser.add_argument("--queue", default=config.QUEUE_DETECT3D)
    parser.add_argument("--gpu-id", type=int, default=0)
    args = parser.parse_args()
    worker = ScalingMeWorker(args.config, args.queue, args.gpu_id)
    try:
        worker.run()
    finally:
        worker.plugin.close()


if __name__ == "__main__":
    main()
