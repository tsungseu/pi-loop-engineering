---
name: scaling-me
description: >-
  Pre-annotate supported autonomous driving and robotics recordings offline.
  Generate 2D image bounding boxes and oriented 3D LiDAR boxes, and assign
  track IDs when ego poses are available. Use to verify annotation files,
  review time-aligned overlays in MCAP recordings, or develop inference
  adapters for pre-annotation plugins. Excludes model training and
  general-purpose MCAP playback.
---

# Run offline pre-annotation

## Label a dataset or verify a run

1. Use the existing local model bindings when given a dataset. Follow [the offline runbook](references/offline.md) to bind a new A1 deployment with `scaling-me prepare-models`.
2. For learned LiDAR boxes, use the bound 3D model or bind the requested bundle with `scaling-me prepare-lidar --bundle ZIP`. Follow [the CenterPoint guide](references/lidar.md) for coordinate checks and tracking.
3. Run `scaling-me DATASET` in the prepared environment. Pass a JSON file with `--config` to select the front camera of a standard Clip. Open the printed MCAP and import its sibling layout into Foxglove.
4. For an existing result, run `scaling-me verify RUN_DIR`. Read `verification.json`, inspect the checkpoint outcomes and report any missing lamp association. Treat M18 geometry as diagnostic. Report 3D detections, pose-associated track observations and measured annotation quality separately.

## Develop a model adapter or plugin

Use the following steps when asked to integrate a model or develop a smart_unilabel plugin.

### Establish the contract

1. Identify the consumer first. Read [plugin interfaces](references/plugin-interface.md) for graph registration, Worker replacement, configuration and session lifetime. Read [annotation mappings](references/ad-schema-mapping.md) before changing sensors, model outputs, coordinates, class mappings or tracking.
2. From the upstream checkout, run the commands below. Compare the revision with the reviewed commit. Inspect the named methods again when adapting to a different revision.

   ```bash
   git rev-parse HEAD
   git log -1 --oneline ba8687a15135578215e8ed061b7a1d880657c4a7
   rg -n 'class BaseModuleFactory|def execute_pipeline|def run\(' src/core/base/module_graph.py
   rg -n 'register_module|def consume\(' src/core/service/modules/aiengine/{detect_handler,detect2d_handler}.py
   rg -n 'class BaseWorker|def execute\(|def run\(' projects/DetectionService/worker/base_worker.py
   rg -n 'mmengine==' install/requirements.txt
   ```

3. Confirm the requested output stage. Choose detection-only for the existing detect3d queue, or full output for a local Clip run. Check which real consumer expects detector JSON, track JSON, platform cubes, point labels or image polygons. Use the documented writer for that stage.
4. Keep the input Clip read-only for offline work. Use a writable Clip copy for native graph/Worker tests that publish under the Clip. Use a fresh result path when changing a model for an already processed Clip.

### Prepare a runnable package

1. Use the installed user skill directory in the commands below. Set `UPSTREAM` to your writable smart_unilabel checkout for plugin development. Use an importable Python package name such as `scaling_me` for the copied code.

   ```bash
   S="${CODEX_HOME:-$HOME/.codex}/skills/scaling-me"
   UPSTREAM=/path/to/smart_unilabel
   PKG="$UPSTREAM/projects/scaling_me"
   mkdir "$PKG"
   cp "$S"/assets/*.py "$S"/assets/plugin_template.yaml "$PKG/"
   ```

2. Use a clean Python 3.10 environment for the standalone template and validator. Install the open codecs and array libraries in that environment. Add the ONNX packages only for the ONNX example. Use the project's own compatible environment for native integration.

   ```bash
   python -m pip install 'numpy<2' PyYAML opencv-python-headless pypcd4
   python "$S/scripts/validate_plugin.py" "$PKG" --smoke mock
   python -m pip install onnx onnxruntime
   python "$S/scripts/validate_plugin.py" "$PKG" --smoke onnx
   ```

3. Run from the upstream root for an actual local input. Supply an existing Clip and a new output directory. Expect the bundled Mock to identify bright image regions and high-intensity points. Select the intended real adapter before generating business annotations.

   ```bash
   cd "$UPSTREAM"
   python -m projects.scaling_me.plugin_template --clip "$CLIP" --output "$RESULT"
   python "$S/scripts/validate_plugin.py" "$PKG" --clip "$CLIP" --check-output "$RESULT"
   ```

### Replace inference

1. Copy the input decoding, batching, coordinate restoration, NMS, tracking and writer modules together. Keep backend-specific imports inside the selected backend module. Replace checkpoint loading, proprietary postprocess bindings, fixed detection heads and device selection at the backend boundary.
2. Implement `build_backend(options)`, `predict(batch)` and `close()` as specified in [the backend contract](references/plugin-interface.md#backend-contract). Supply one keyed prediction per input in the original order. Include each enabled head, even when its output contains zero detections.
3. Put the import path in `backend.factory`. Put model paths, tensor bindings and backend options in YAML. Match `tasks`, camera roles, class tables, geometry and tracker mode to that backend. Use the example ONNX binding for models with its declared tensor layout. Add a short decoder for other heads or frameworks.
4. Route image-only jobs through `data/*.json`. Route point and combined jobs through `perception/*.pcd` and the matching metadata. Use `View.pad` and `View.scale` for inverse image transforms. Restore model-frame boxes once using `model_from_vcs`. Preserve the original point order through sampling and scatter results back before export.
5. Choose `tracking.mode: passthrough` for real backend track IDs, including zero. Choose `associate` for detections without IDs. Reset tracking at each Clip and preserve association across batches. Let the existing downstream tracker own association when replacing only the detection step.
6. Re-read YAML at the next Clip boundary. Drain backend work before returning predictions, copy outputs to host memory, and release model/session resources in `close()`. Use versioned paths when replacing weights. Close the runner in a `finally` block.

### Register and verify

1. Use the exact registration and queue examples in [the host instructions](references/plugin-interface.md#host-integration). Check graph results on disk even when `TaskGraphManage.run()` returns normally. Check both `steps.detect3d` and the published directory in the Worker.
2. Run the checker on trusted local Python packages. Use `--config PATH` for the selected YAML. Run the following checks in the corresponding upstream environments from the repository root:

   ```bash
   python "$S/scripts/validate_plugin.py" "$PKG" --smoke mock --upstream-root "$UPSTREAM"
   python "$S/scripts/validate_plugin.py" "$PKG" --host graph --upstream-root "$UPSTREAM"
   python "$S/scripts/validate_plugin.py" "$PKG" --host worker --upstream-root "$UPSTREAM"
   ```

3. Diagnose a missing registration by checking the actual registry's scope, module import, constructor arguments and graph `modules_names`. Diagnose missing images from the camera's own `time`. Diagnose an empty batch or shifted boxes by checking prediction keys, resize padding, coordinate direction, box origin and score location. Diagnose a failed reload from the Worker error and configured tensor names.
4. Require the checker to exit zero and print the selected test's `OK` line. Check empty-frame files, tail-batch counts, cross-frame IDs and source-frame geometry. Report fixture, revision, backend and checks run. Record real-model quality, throughput and GPU memory separately when measured.
