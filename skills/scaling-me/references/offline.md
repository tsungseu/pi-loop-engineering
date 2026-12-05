# 离线预刷与 Foxglove 回读

在 MDAS 工作区根目录使用 Ubuntu 22.04 的系统 Python 3.10。准备本地 A1 full 清单、清单引用的六份同后端工件和该 Python ABI 对应的 `mdas_scene_native`。可在 本地 MDAS 工作区中的 `src/mdas_label/README.md` 查找构建和导出步骤。运行时使用本地工件。模板开发、图和 Worker 可独立按 [宿主接口](plugin-interface.md) 使用。

## 首次绑定

在已激活的系统 Python 虚拟环境中执行。将示例路径替换为本地部署产物和数据目录。

```bash
python -m pip install -e "${CODEX_HOME:-$HOME/.codex}/skills/scaling-me[lidar]"
scaling-me prepare-models --manifest /path/to/model/label.json \
  --runner-dir /path/to/native-runner
scaling-me prepare-lidar --bundle '/path/to/lidar-model-bundle.zip'
scaling-me /path/to/clip
```

用 `--mdas-root /path/to/mdas` 从其他目录绑定 MDAS。绑定记录位于 `$XDG_CONFIG_HOME/scaling-me/local.json`，默认在 `~/.config/scaling-me`。切换后端时重新运行绑定。使用 TensorRT 须选择与驱动匹配的 GPU 引擎与支持 TensorRT 的原生 Runner。每次绑定和推理都会核对清单和六个工件摘要。使用独立的 `XDG_CONFIG_HOME` 可同时验收 CPU 和 GPU 部署。

## 输入和模型

- 对 M18-12 样片读取 `m18_12.json` 指定的七路相机 MP4/CSV、前向 EM4 PCAP、RTK PCAP 与冻结标定。每张相机图按 CSV 微秒转换为纳秒。每帧扫描取设备时间中点，最近相机采集差值最多 8 ms，等距选早帧。按点包时间、INS 位姿和外参补偿至扫描中点车辆坐标系。输出 XYZ 单位米，保留回波强度。几何状态为 DIAGNOSTIC_ONLY。
- 对标准 Clip，从 `data/*.json` 的相机时间引用读取原图 JPEG 和标定，按相机去重。存在 `perception/` 时按 PCD 字段读取 VCS 点云并使用元数据关联相机。用 `--config profile.json` 指定前视和相机，例如 `{"front_camera":"front_wide","cameras":["front_wide"]}`。采集键须能精确表示整数纳秒。
- 使用 `det` 对每张图执行原生 RT-DETR 配方。复用已解码的原图框与模型类别、分数。平台整数框丢弃量化后宽或高为零的目标。按前视第一帧到最后一帧的 20%、50%、80% 选择最近采集帧，等距选早帧。短 Clip 的多个锚点落在同一采集帧时只推理一次，记录包含全部百分比。
- 在检查点复用该帧的检测结果，执行 weather、scenario、lanes、domain。沿用 A1 NCHW batch=1 的模型形状和各自归一化。两个掩膜的 CHW 形状分别为 3×80×160、1×320×640。按大端位序解包。画面以青色、黄色、紫色、橙色分别表示本车道左界、右界、其他边界、施工前景。
- 在同一配置中提供可追溯的本车道灯组 ROI。使用 `clip_id` 绑定输入目录名，`ego_lamps` 的键为本片前视检查点真实采集纳秒字符串，值含 `source`、`ego_lane: true` 和原图整数 `xyxy`（右下开区间）。设置 `refine_with_detector: true` 可要求搜索区内有唯一完整交通灯检测。缺少归属或未找到唯一候选时按状态查缺。回放数值测试裁剪只用于双后端比较。
- 在模板中使用本地 2D 适配器时设置 `tasks: [boxes2d]`、`backend.factory: scaling_me.backend:build_backend`、`backend.options: {}`，按部署清单 det 的 `parameters.labels` 填写整数键 `classes`。设 `score_min: 0`、`nms_iou: 1` 保留本地检测头的筛选结果。由通用适配器承载另行验证的 3D 检测头。

## 打开与验收

运行结束后在 Foxglove Desktop 打开打印的 `preview.mcap`，在布局菜单选择“从文件导入”，选同目录的 `layout.json`。在按相机命名的标签页查看类别、分数和原图框。选择 Checkpoint masks 查看前视检查点。在 LiDAR 页查看 vehicle 系米制点云、已绑定模型产生的立方体及逐框 ID。暂停时切换隐藏页签后若出现等待画面，点一下时间轴刷新该页。选取片首、片中、片尾检查，再倒退跳转并重新打开文件。

- `labels/detect2d/<camera>/det/json/<time>.json` 保存每张原图的上游 2D 格式。空 objects 是合法的逐帧结果。
- `model-results.jsonl` 保存逐角色、逐检查点的原生预测、状态、视角、采集时间与模型 SHA-256。分类、掩膜与像素对齐遵循 本地 MDAS 工作区中的 `src/mdas_label/README.md`。纳秒为 JSON 整数，解析时须保留整数精度。
- `manifest.json` 保存时间轴、配对、源文件指纹、模型部署和几何状态。`scaling-me verify RUN_DIR` 在保留输入及绑定部署清单的机器上复算源指纹，并逐消息回读索引、时间、类别框、掩膜及点云。查看 `verification.json` 的覆盖计数、缺 ROI 数和摘要。
- `--output NEW_DIR` 指定新的输出目录。中断后查看同名 `.partial/failure.json`，修复来源后用新目录重跑。成功目录通过完整回读后发布。输入和历史输出都可复用。

## 代码依据与实施顺序

| 顺序 | 入口及影响范围 | 验收标准 |
|---|---|---|
| 1. 确认宿主 | 对照 smart_unilabel `bev_2.x@ba8687a` 的图注册、Worker、消费者和模板替换点。[插件契约](plugin-interface.md) · [标注字段](ad-schema-mapping.md) | Mock、ONNX 完整链路和原生 MMEngine、Redis/RQ 作业都返回 OK，磁盘有对应产物。 |
| 2. 绑定模型并读输入 | `scaling_me/backend.py::LocalModels` 校验部署并复用 MDAS `src/mdas_label/scene/models.py::Models`。`scaling_me/inputs.py::Sources` 读取 Clip 或 M18，按原始时钟对齐。 | 检查源文件 SHA-256、采集键精度、图像帧数、标定和模型摘要。坏输入留下失败现场。 |
| 3. 推理与出标 | `scaling_me/cli.py::produce` 逐帧运行 2D 和检查点模型，并把扫描交给可选的 3D 后端。通用模板及离线入口共用 `assets/annotations.py` 的 writer。 | 每张图有 2D 文件，每个实际检查点有六项状态。绑定 3D 后为每次扫描写框，有位姿时输出关联 ID。[3D 接口与限制](lidar.md) |
| 4. 回读与发布 | `scaling_me/verify.py::verify` 校验输入、输出与 MCAP 索引、时间、protobuf 和 SHA-256，再发布结果目录。 | 执行 `scaling-me verify RUN_DIR`，核对业务状态及 Foxglove 图层。用独立真值评估精度。 |

本机的 Skill、模板和校验脚本安装在 `~/.codex/skills/scaling-me/`，终端入口为 `~/.local/bin/scaling-me`。模型绑定位于用户配置目录。推理时仍从绑定的 MDAS 工作区读取模型工件、原生推理组件、标定和回放解码器。

## M18 工作站验收

使用 MDAS `62d01ea` 加本工作树与 `/path/to/clip`。相机全片使用 A40-8Q 上的 TensorRT，本机日常命令默认绑定 ONNX Runtime CPU。六模型基线产出 6,301 份 2D 标注、39,959 个框、300 帧前向点云和 2,100 条配对。三个前视检查点共 18 条记录，其中 15 条有预测、3 条灯色为 `missing_ego_lane_roi`。独立的 6 秒、15 秒、24 秒 RAW 同输入对照使用固定灯组裁剪，六模型 ONNX CPU 与 TensorRT 共 18/18 项通过。部署复核、业务 ROI 与检测精度分别记录。

首次实片验收暴露旧版 Pillow 的最近邻常量差异，已修订掩膜编码。复审中补入了输入执行期间变更检查、独立回读九份冻结标定、显式加载本地模型模块和输出目录重用检查。三种业务输入仍需分别确认：本车道灯组归属、标定与该片的生产级匹配，以及带人工真值的检测和关联精度。
