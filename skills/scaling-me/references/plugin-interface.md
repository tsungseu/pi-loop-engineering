# 插件接口与宿主接入

核对版本为 `bev_2.x@ba8687a15135578215e8ed061b7a1d880657c4a7`。仓库 README 标注仅供内部使用。以下路径相对 smart_unilabel 根目录。模板的 Python 协议、YAML、CLI 和测试参数由本 Skill 提供。项目说明（`README.md:467`）

## 原生调用契约

| 入口 | 参数、调用和结果 |
|---|---|
| `src/core/service/registry.py` | `CAIC_DATA_KNOWLEDGE_PIPELINE` 是 scope 为 `mmengine` 的 Registry，带有多个 built-in import locations。导入带 `@CAIC_DATA_KNOWLEDGE_PIPELINE.register_module()` 的模块完成注册。单独向 `MODELS` 注册只覆盖模型注册表。 |
| `src/core/base/module_graph.py` | `TaskGraphManage(config=None)` 实际需要可由 `Config.fromfile` 读取的图配置。`BaseModuleFactory(name)` 用 `build(dict(type=name))` 构造节点，未传节点 YAML。`run(self, consume_msg)` 按图序调用各节点的 `consume(consume_msg)`，忽略节点返回值。`dependencies_map[A]=[B]` 在此实现中令 A 先于 B。通过共享消息与约定产物路径连接节点。 |
| `src/core/service/abc/abc_module.py` | 可选的 `BaseEventModule.__init__(self, config=None)` 存储 config 并调用 `self.initialization()`。抽象声明写作 `initialization(self, config)`，现有融合节点实际覆盖 `initialization(self)` 与 `infer(self)`。基类的 `consume(self, consume_msg)` 更新消息、清结果、调用 infer 并捕获异常。注册节点也可直接实现 `consume`。 |
| `src/core/service/modules/aiengine/detect_handler.py` | `CaicAi3DDetHandler(config=None)` 构造 dataset、DataLoader 和模型。`consume(self, consumer_msg)` 读 `detect_path`，调用 `dataset.update_data(data_root=...)`，清结果、推理并保存。示例产生 `annotations/*.json` 和含 boxes_lidar、score、name、pose、sequence_name、frame_id 的检测 PKL。只接读取 JSON 的消费者时使用模板 detection stage。需要 PKL 的旧 tracker 须另接这一 writer。 |
| `src/core/service/modules/aiengine/detect2d_handler.py` | `AiEngineDetector2D(config=None)` 同时注册进图与 MODELS。`consume(self, consumer_msg)` 从 `data_root` 更新数据集，调用 `infer()`、`save()`。`build_model()` 的 JIT 权重、anchor 解码、ROI 分类和特有属性头是替换点。 |
| `projects/DetectionService/worker/base_worker.py` | `BaseWorker(queue_name: str, gpu_id: int = 0)` 通过 `run()` 取 Redis/RQ job 并调用 `execute(self, task_id: str, clip_path: str) -> dict`。子类更新步骤状态。成功返回 status、output_path 和 message，失败返回 status 与 error。调度器处理失败状态、依赖及后续步骤。 |

源文件可在固定提交中复核。注册表（`src/core/service/registry.py`） · 图（`src/core/base/module_graph.py`） · 可选基类（`src/core/service/abc/abc_module.py`） · 3D handler（`src/core/service/modules/aiengine/detect_handler.py:217`） · Worker（`projects/DetectionService/worker/base_worker.py`）

## Backend contract

| 模板接口 | 输入与职责 |
|---|---|
| `build_backend(options: dict)` | 返回具有 `predict`、`close` 的实例。工厂构造一次 session。工厂初始化中途失败时自行释放已申请的资源。相对 `options.model_path` 按 YAML 所在目录解析。 |
| `predict(batch: list[Frame]) -> list[dict]` | 保留输入长度和顺序，每项的 `key` 等于 `Frame.key` 原始时间戳字符串。只需返回启用的任务头。异步引擎在返回前等待本批完成。 |
| `Frame.points`、`Frame.views`、`Frame.pose` | 点是模型系 float32 [N,4]，列为 x,y,z,intensity。相机字典按角色索引，`View.image` 是 letterbox 后的 uint8 BGR。相机几何和采集键保留在同一 View。pose 为可选车体到世界位姿。 |
| `close()` | 关闭后端拥有的执行上下文、缓冲区和会话。相同 YAML 在同一进程复用会话，每条 Clip 新建跟踪状态。更新 YAML 时用临时文件原子替换，同一条 Clip 始终使用开始时的配置。记录加载失败并终止当前任务。 |

同时启用 2D 和 3D 检测头时，每帧返回以下结构。

```python
{
    "key": frame.key,
    "boxes3d": [{"box": [12, 1, 1.1, 4.2, 1.8, 1.4, 0.4], "score": 0.92, "class_id": 0}],
    "views": {"front_wide": {"boxes2d": [{"box": [25, 18, 70, 38], "score": 0.88, "class_id": 0}]}},
}
```

- 通过 `backend.factory: .my_backend:build_backend` 载入同目录模块，或用 `my_package.backend:build_backend` 导入已安装包。把具体 YOLO 检测头、SAM mask、GroundingDINO 文本类别映射、OpenMMLab DataSample 或 Transformers 输出转成上表结构。按引擎需要在适配器内做 BGR→RGB、归一化、张量布局转换或设备拷贝。其他模型有不同的输入输出张量，需要对应的解码器。
- 示例 ONNX 接收 float32 `[N,4]`，每帧返回浮点 `boxes[M,7]`、`scores[M]` 和整数 `classes[M]`。点数可变时逐帧调用同一 session，外层按批保序。使用 `CPUExecutionProvider`。将现有 YAML 中下列键替换为本地模型的信息，保留其余设置。用 `--smoke onnx` 先验证小图，再对自有 ONNX 运行真实 Clip。
- 接入 PyTorch 时在构造时调用 `eval()`，在 `predict` 内使用推理模式并把返回值转为 CPU 数组。接入异步设备后端时把同步与资源释放封装在后端内，保持宿主接口一致。

```yaml
tasks: [boxes3d]
cameras: []
backend:
  factory: .onnx_backend:build_backend
  options:
    model_path: models/detector.onnx
    bindings: {points: xyzi, boxes: detections, scores: confidence, classes: category}
```

## Host integration

**算法图。** 将 assets 中的 Python 与 YAML 一起复制到 `projects/scaling_me/`。将以下内容保存为开发 checkout 中的 `single_node.py`。实际多节点配置可参照 `configs/_base_/pipeline/dynamic_ele_task.py`。

```python
custom_imports = dict(imports=["projects.scaling_me.graph_plugin"], allow_failed_imports=False)
data_knowledge_pipeline_graph = dict(modules_names=["ScalingMePreannotation"], dependencies_map={})
```

在上游仓库根目录设置 `CLIP` 为可写的输入副本，并导出该变量。使用下列入口运行单节点图。子 scope 使 MMEngine 0.7.3 只发现这个节点，避免主动导入其他内置模型及其算子。节点也注册进原生父表，完整安装的混合图可使用原来的 scope。

```bash
python - <<'PY'
import os
from src.core.base.module_graph import TaskGraphManage
from projects.scaling_me.graph_plugin import CAIC_DATA_KNOWLEDGE_PIPELINE, PLUGIN_NODES
with CAIC_DATA_KNOWLEDGE_PIPELINE.switch_scope_and_registry(PLUGIN_NODES.scope):
    graph = TaskGraphManage("single_node.py")
graph.run({"detect_path": os.environ["CLIP"]})
PY
python "$S/scripts/validate_plugin.py" "$PKG" --clip "$CLIP" --check-output "$CLIP/annotations" --detect-only
```

节点默认写 `<detect_path>/annotations`。`scaling_output` 是本模板的可选消息键，传入独立目录时写全部已启用任务。不同消费者有各自的消息键，如 2D 原生节点需要 `data_root`，跟踪节点可能读取 `track_path` 或 `base_path`。

**异步服务。** 在名为 `smart_unilabel` 的原生 checkout 中运行，原版 BaseWorker 按这个目录名定位项目。在现有 DetectionService 环境中绑定已选 Redis 和队列，将本 Worker 用作 detect3d 步骤的消费者。使用兼容的 sensor、模型和类别配置。原 `api/main.py::submit_jobs_to_queues` 负责投递；`config.py` 定义步骤、队列及依赖。本模板沿用 detect3d 的状态和 `annotations_caic/` 输出。其他步骤继续消费既有文件。

```bash
cd "$UPSTREAM"
PYTHONPATH="$PWD/projects/DetectionService:$PWD" python -m projects.scaling_me.worker_plugin \
  --config "$PKG/plugin_template.yaml" --queue "$QUEUE" --gpu-id 0
```

停止开发 Worker 时等待正在执行的 Clip 发布完成再按 Ctrl-C。测试可直接使用 `validate_plugin.py --host worker --upstream-root ...`，其临时 Redis 仅绑定本机，验证 RQ 入队、出队、成功、失败及磁盘结果，并在完成后收回进程。同一命令加上 `--smoke onnx` 可复核同一 Worker 在下一条队列任务切换本地 ONNX。需要 `redis`、`rq`、宿主依赖及 `redis-server` 可执行文件。图测试需要上游 `src.core.service` 的导入依赖，包括 Sanic 与 PrettyTable。

**诊断与证据。** 将 `--smoke mock|onnx` 用于固定的合成合同样例，这些选项会在临时 YAML 中选择样例后端。用模板 CLI 与 `--check-output` 验收选定配置的真实输出。静态检查覆盖包内 Python 导入、调用、字符串和 YAML/JSON 的已知耦合模式，外置工厂需检查其实际实现与依赖。运行时注册结果以 `--host graph` 为准。模板对内容相同的重试复用已发布目录，对产物有差异的重试报错并保留原结果。
