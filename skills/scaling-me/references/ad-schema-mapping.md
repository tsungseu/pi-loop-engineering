# Clip 输入与预刷标注字段

以下表格对应 `bev_2.x@ba8687a15135578215e8ed061b7a1d880657c4a7` 的指定 producer/consumer。模板中的 `Frame`、`View` 和预测字典是本地适配层。表中的路径相对输入 Clip 或本次输出根目录。

## 同步、标定与点序

| 来源 | 含义 | 模板处理 |
|---|---|---|
| `perception/<ts>.pcd`、`data/<ts>.json` | LiDAR 采集键及同帧传感器元数据。相机单模态可从 data 枚举帧。 | 以十进制秒排序，保留原字符串和小数位作为文件名。按字段解码 PCD，逐点产生 float32 x,y,z,intensity。缺 intensity 补 0。 |
| `sensors["/<camera>/image_raw/compressed"]` | `time` 指向 `<camera>/<time>.jpg`，`intrinsics` 为 3×3 K，`Tx` 为 4×4 刚体变换，`D` 为畸变系数。 | 保留每路采集时间、原图宽高、K/D/Tx 和实际缩放/填边。遇缺失的已选相机或标定时报出帧键。重复引用同一采集时要求该图的预测一致。 |
| `sensors["/perception/pcd_in_map"]` | 多模态原生 dataset 读取 `TX_V_M`。MCTrack 的 `load_pose_from_data_file` 读取 `pose_slerp.pose`，顺序 tx,ty,tz,qx,qy,qz,qw。 | 完整跟踪采用 MCTrack 的位姿输入，将 VCS 中心变到世界系关联，再输出 VCS 几何和车体系速度 m/s。仅检测阶段可无 pose。 |
| `model_from_vcs` | 模板的点云模型输入约定。 | 将已在 VCS 的点按 `p_model = Rz(yaw) @ p_vcs + translation` 送入模型，导出时应用逆变换并减去 yaw。角度为弧度，坐标和尺寸为米。 |

相机投影消费端 `Projector.projectPoint2Image` 对齐次点左乘 `T_image_lidar`。使用该方向的 Tx 时先求相机坐标，再按 K 和相机模型投影。模板传递原始畸变图和标定；需要去畸变的模型应保存新 K 和像素反映射。供应商点云若位于传感器系，先用对应标定转换到 VCS。模板只支持直立朝向框，模型的底面中心应在适配器内转换为几何中心；涉及 roll/pitch 的任意 3D 旋转需使用完整朝向表示。上游车型分支里的固定高度补偿只适用于其标定配置。多模态 dataset（`projects/EnsembleMultimodal/multimodalhandler/dataset/caic_multimodal_dataset.py:531`） · 投影（`src/core/utils/projector.py:35`） · 跟踪位姿（`projects/MCTrack/scripts/track_annotations.py:301`）

## 检测、跟踪与平台 JSON

| 预测字段或处理阶段 | 写出路径和字段 | 检查 |
|---|---|---|
| `views[cam].boxes2d[].box` | `detect2d/<cam>/det/json/<image_key>.json` 的 `objects[].rect_data.{left,top,right,bottom}` | 输入为 letterbox 像素 xyxy，去 pad、除实际 x/y 缩放、裁到原图后写整数。去掉裁剪后无面积的框。保留顶层 `image_key,width,height,objects`。 |
| `class_id,score` | 2D `objects[].label`、`rect_data.score`。3D `labels[].type`、`lidar_3d_bbox.score`。 | 通过 YAML `classes` 显式映射。要求分数有限且在 [0,1]。低于 `score_min` 丢弃。按分数做同类 NMS，分别使用原图 IoU 和旋转 BEV IoU。2D 分数落盘保留三位小数。 |
| `boxes3d[].box` | `annotations/<ts>.json` 或 Worker 的 `annotations_caic/<ts>.json`，写 `labels[].lidar_3d_bbox.center.{x,y,z}`、`size.{x,y,z}`、`rotation.{roll,pitch,yaw}`。 | 输入顺序 cx,cy,cz,length,width,height,yaw。尺寸为正；`size.x/y/z` 分别对应长宽高。以同帧原始点数写顶层 `num_lidar_pts`。 |
| 身份 | 2D `objects[].id` 是图内编号。3D 跟踪写 `lidar_trk_annos/<ts>.json` 的 `labels[].tracker_id`。 | 后端已有跨帧 ID 时传 `boxes3d[].track_id`，选择 passthrough，保留整数 0 并检查帧内唯一性。独立 associate 示例在世界系按类别、距离门限和一对一匹配分配 ID。跨批延续，跨 Clip 重置。 |
| 跟踪几何与分数 | `labels[].lidar_3d_bbox_vcs` 为跟踪几何，`vel.{x,y}` 用车体系，`labels[].score` 保留浮点置信度。 | 位置差分用相邻关联的采集时间。首观测速度初始化为零。原生服务可在其 tracking_chain 使用 MCTrack 等已有跟踪器。 |
| 平台交付 | `caic_trk_annos/<ts>.json` 的 `markResult.frames[0].objects[]`。写 `objectId,label,shapeType="cube",box3d`。 | `objectId=tracker_id`，`box3d.center` 为 VCS 中心，`dimensions.length/width/height` 对应 x/y/z 尺寸，`rotation.z` 透传 yaw。按 `convert_single_file` 的规则过滤 NONE 与指定自车框。平台该转换阶段省略 score；需要阈值或审计时读中间件。 |

上游 `CaicAi3DDetHandler.save_pkl_json` 将 score 放入 PKL，其 JSON 分支省略该字段；`Lidar3DDetectionCaicAiEngineInferHandler._format_json` 及 DetectionService writer 在嵌套框内写 score。模板采用供跟踪读取的嵌套字段。平台转换先选择 `lidar_3d_bbox_model.use` 有效的框，否则读取 `lidar_3d_bbox_vcs`。模板的目标是 `convert_single_file` 这一阶段。下游车型类别归并、v2/v3 优化、速度回填、队列级跨类抑制由原服务各自处理。2D writer（`src/core/service/modules/aiengine/detect2d_handler.py:1011`） · 3D writer（`src/core/service/modules/aiengine/detect3d_handler.py:34`） · 平台 writer（`projects/Dongfeng_utils/scripts/dongfeng_dataset_detect3d_convert_lidar_trk_annos.py:45`）

## 分割格式

| 已选任务 | 后端返回 | 转换与验证 |
|---|---|---|
| `lanes` | `views[cam].lanes[]`，每项含 `class_id` 与 letterbox 尺寸的二值 `mask[H,W]`。 | 裁掉 pad，以最近邻恢复至原图，取外轮廓，按 `lane_classes` 写 `detect2d/<cam>/seg/json/<image_key>.json` 的 `originalAnswer.result[0].elements[].points[{x,y}]` 和 attribute。该 writer 适用于无洞车道区域，多连通区域产生多个 area。通用实例如行人 mask 应实现目标平台对应的 writer。 |
| `point_semantics` | 原始点序整数数组 `[N]`。 | 写 `seg_results/<ts>.bin` 的 int8 类别值，无效值 255 写 -1。相邻 JSON 按 `semantic_map` 重映射平台 ID，`labels` 交错存放 `[id,0,...]`，并写 `labelsMapping`、`labelPointsCount`。配置显式列出消费方字典。模板提供小型字典。完整项目请从目标平台配置完整类表。固定提交的 27 类转换器在代码中将 255 映射到 20，名称表中 20 为 Barrier_gates_and_gate_rods，注释与名称表存在差异。沿用模板的此项映射前，请核对接收方的无效点定义。读历史 bin 时传真实 `n_points` 给 `read_seg_bin`，尤其避免 8 的倍数个 int8 点被误判为 float64。 |
| `point_instances` | 原始点序整数数组 `[N,2]`，各列为语义号、帧内实例号，均在 0–65535。 | 在 `instances/00/predictions/<ts>.label` 写 little-endian uint32，`(semantic << 16) | instance`。全零表示背景。此位序取自 AutoMos 的 convert_detection_to_instance 路径，读取其他 SemanticKITTI 工具时需按其协议显式转换。 |

上游 lane writer 的固定三头模型与几何输出可以分别替换。Pointcept 的 `seg_io.py` 定义二进制读写，平台转换器另有标签映射。AutoMos 的逐点实例号在单帧内产生，其生命周期独立于时序 tracker_id。车道线（`src/core/utils/laneseg_process.py:722`） · 点语义 I/O（`projects/Pointcept/seg_io.py`） · 平台标签编码（`projects/Pointcept/convert.py:5`） · 逐点实例（`projects/AutoMos/py/convert_detection_to_instance.py:94`）

## 空帧与错误处理

为有效的无目标帧保留时间键，写 `labels: []`、`objects: []` 和相应的空平台帧。保持语义、实例数组长度等于原始点数。按实际 `sources` 文件名复核帧归属，平台每文件单帧的 `frameId` 固定为 1。对坏标定、未知类别、非有限数、预测错帧、少返回一项或冲突的同键结果终止当前 Clip。模板在同一文件系统的临时目录完成所有帧后发布，新结果不覆盖已有的不同内容。
