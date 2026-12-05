"""Import this module through the graph config's custom_imports."""

import atexit
from pathlib import Path

from mmengine.registry import Registry
from src.core.service.registry import CAIC_DATA_KNOWLEDGE_PIPELINE

from .plugin_template import Plugin

# Use the child scope for a graph containing only this plugin. The parent registry
# otherwise imports every built-in handler location during its first lookup.
PLUGIN_NODES = Registry("scaling_me_nodes", parent=CAIC_DATA_KNOWLEDGE_PIPELINE, scope="scaling_me")


@PLUGIN_NODES.register_module()
@CAIC_DATA_KNOWLEDGE_PIPELINE.register_module()
class ScalingMePreannotation:
    def __init__(self):
        self.plugin = Plugin()
        atexit.register(self.plugin.close)

    def consume(self, consume_msg):
        clip = Path(consume_msg["detect_path"])
        if "scaling_output" in consume_msg:
            return self.plugin.run(clip, consume_msg["scaling_output"])
        return self.plugin.run(clip, clip / "annotations", stage="detect")
