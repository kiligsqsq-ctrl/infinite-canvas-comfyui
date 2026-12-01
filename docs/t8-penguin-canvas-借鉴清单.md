# T8-penguin-canvas（贞贞的无限画布 · 企鹅共创版）借鉴清单

> 仓库：https://github.com/T8mars/T8-penguin-canvas （本地克隆：`D:\dsf\tmp\t8-penguin-canvas`，v3.5.9）
> 范围：只看**纯画布功能**与**本地工作流上传/配置**。广告、外接平台、游戏化玩法、运营活动一律不列。
> 用途：给「无限画布 · ComfyUI 版」的借鉴清单，**不实装**。每条注明来源文件与借鉴价值。

---

## 一、本地工作流上传 / 配置（最值得借鉴）

### 1. 上传 JSON 即自动分析（字段识别）
- 来源：`src/utils/comfyuiWorkflow.ts` → `analyzeComfyWorkflow()`
- 做法：遍历 API 格式工作流节点，按节点类型识别可编辑字段：
  - 提示词：`CLIPTextEncode`（区分正/负面提示词）
  - 参考素材：`LoadImage`/`LoadVideo`/`LoadAudio`（自动编号 image1..N / video1..N / audio1..N）
  - 尺寸：`EmptyLatentImage` 的 width/height/batch_size
  - 采样：`KSampler` 的 seed/steps/cfg/sampler_name/scheduler/denoise
  - 模型：ckpt_name/clip_name/vae_name/lora_name/unet_name 等
  - 兜底：按输入名启发式（文本类→prompt、图片类→imageN…）
- 输出：`ComfyWorkflowAnalysis`（字段列表 + 各类输入数量 + 输出节点 + 警告：无效工作流、缺 class_type、缺提示词、图片未映射）。
- 借鉴价值：我们目前只有 5 个固定映射（提示词/时长/比例/分辨率/种子）+ 参考槽位；可借鉴"**按节点类型自动识别可编辑字段 + 警告清单**"的完整分析模型，把映射做得更细（负面提示词、steps/cfg/采样器、模型名等）。

### 2. 字段来源枚举（ComfyFieldSource）
- 来源：`src/utils/comfyuiWorkflow.ts` → `ComfyFieldSource` / `COMFY_FIELD_SOURCE_OPTIONS`
- 做法：一个字段可以绑定"来源"：prompt/negative/image1-6/video1-3/audio1-3/width/height/batch_size/seed/steps/cfg/sampler_name/scheduler/denoise/model_name/ckpt_name/clip_name/vae_name/lora_name/strength_model/strength_clip/fixed 等。
- 借鉴价值：我们生成配置只覆盖 5 项；可借鉴"**字段←来源**"的映射模型，为以后接入更多工作流参数（负面词、采样步数、CFG、LoRA 强度）预留结构。

### 3. 导入前检查清单（Checklist）
- 来源：`src/utils/comfyuiWorkflow.ts` → `buildComfyWorkflowImportChecklist()`
- 做法：生成六项检查（API 格式 / 提示词 / 负面提示词 / 尺寸 / 模型 / 输出），每项 ok/warn/info + 文案。
- 借鉴价值：我们的工作流弹窗只有"已找到/缺失"一句话；可借鉴**分项检查清单 UI**（保存前一眼看完哪里不对）。

### 4. 字段排除规则（exclude rules）+ 导入导出备份
- 来源：`src/utils/comfyuiWorkflow.ts` → `parseComfyFieldExcludeRules` / `createComfyFieldExcludeRulesBackup` / `filterComfyFieldsByExcludeRules`；UI 在 `src/components/ApiSettings.tsx`
- 做法：用文本规则排除不需要的字段（一键排除 + 粘贴规则），规则支持导出/导入 JSON 备份（带 schema + version + 时间 + 来源），并与自动映射联动。
- 借鉴价值：工作流多、字段多时，我们目前的"全部自动映射"可能带出无关字段；可借鉴**排除规则**让用户裁剪映射，并支持备份迁移。

### 5. 自动映射 + 手动逐字段修正 + 规范化
- 来源：`src/utils/comfyuiWorkflow.ts` → `canonicalizeComfyFieldsByWorkflow` / `compactComfyFields`；`ApiSettings.tsx` → `updateComfyField` / `removeComfyField` / `updateComfyFields`（字段 JSON 直接编辑）
- 做法：自动映射后允许逐字段改"来源"、删除字段、直接编辑字段 JSON，保存前按工作流重新规范化校验。
- 借鉴价值：我们现在"自动识别 + 高级选项手改下拉"已经接近；可借鉴**字段级编辑 + 规范化兜底**（改完后再校验一遍）。

### 6. 内置最小样例工作流
- 来源：`src/utils/comfyuiWorkflow.ts` → `createBasicComfyTextToImageWorkflow()` / `stringifyBasicComfyTextToImageWorkflow()`；`ApiSettings.tsx` → `applyComfySampleWorkflow`
- 做法：内置一份基础文生图 API 工作流 JSON，一键载入，让用户先跑通再换成自己的。
- 借鉴价值：新手 0 到 1 成本高；可借鉴**内置最小可用工作流样例**（配合"检查当前 ComfyUI"按钮）。

### 7. 工作流整包配置（workflow = JSON + 字段映射 + 排除规则）
- 来源：`src/components/ApiSettings.tsx`（`provider.comfyuiConfig.workflows[]`：id/name/workflowJson/fields/excludeRules）
- 借鉴价值：我们已把"工作流 = JSON + 映射"存在 IndexedDB；可借鉴**排除规则一并随工作流保存/导出**，让配置可迁移。

### 8. 工作流 → 画布应用/节点 的封装
- 来源：`src/components/nodes/ComfyUIAppMakerNode.tsx` + `src/utils/comfyuiApps.ts`
- 做法：在画布内把一份 ComfyUI 工作流包装成"应用"（标题/说明/字段/图标等），保存为可复用节点。
- 借鉴价值：我们现在"工作流列表 + 生成配置节点"是隐式的；可借鉴"**把工作流做成一个可见的应用节点**"的封装方式（配置一次、到处用）。

### 9. 生成前置巡检（工作流医生里的 provider/model/asset/run 规则）
- 来源：`src/utils/workflowDoctor.ts` → `WORKFLOW_DOCTOR_RULES`（`provider.selection-unavailable`、`model.capability-mismatch`、`asset.invalid`、`run.stale-writeback`、`run.failure-evidence`、`limits.*` 等）
- 借鉴价值：我们生成失败才报错；可借鉴**生成前巡检**（模型能力与节点不匹配、素材不可用、上次运行失败证据）在提交前拦住。

---

## 二、画布巡检 / 诊断（强借鉴）

### 10. 画布/工作流诊断规则集 + 自动修复补丁
- 来源：`src/utils/workflowDoctor.ts`（31 条规则）
  - 拓扑：悬空连线、自连、重复连线、循环依赖、孤立节点、可执行节点无上游、输出节点无来源
  - 身份/布局：节点 ID 重复、未知节点类型、坐标无效
  - 端口：端口不存在、类型不兼容、连接数超限、必需输入未连接
  - 子流程/路由：子工作流定义缺失、随机路由数量无效、子流程版本无效
  - 内容/运行：空文本、缺提示词、运行状态过期、运行失败证据
  - 规模/载荷：大型画布、连线密度高、内嵌 Base64 过大
  - 平台/模型/素材/限额：扩展平台不可用、区域凭据缺失、模型能力不匹配、素材不可用、成本预算、并发容量
- 每条规则带：`severity`（error/warning/info）、`fixability`（automatic/manual/none）、定位（canvas/node/edge/subflow/provider/asset/run）、证据、自动修复补丁（`CanvasPatchDraft` → `applyCanvasPatchDraft`）
- 借鉴价值：**画布巡检面板 + 一键修复**，比我们现在"节点报错才提示"强很多。尤其"悬空连线/重复连线/循环依赖/端口类型不兼容/必需输入未连接"对 ComfyUI 画布直接适用。

---

## 三、画布交互（可选借鉴）

### 11. 可自定义快捷键 + 冲突检测
- 来源：`src/stores/shortcuts.ts` + `src/utils/keyboardShortcuts.ts`
- 做法：动作→组合键映射，校验组合键合法性、检测冲突、单动作/全部重置、持久化。
- 借鉴价值：我们快捷键固定；可借鉴"快捷键自定义 + 冲突提示"，至少把"改键"能力做出来。

### 12. 径向菜单（长按空白弹出）
- 来源：`src/stores/radialMenu.ts` + `src/utils/radialMenu.ts`
- 做法：长按画布空白弹出环形菜单，快速添加常用节点；槽位可配置（节点类型、启用、排序、长按时长 180–650ms），持久化。
- 借鉴价值：我们只有双击创建菜单；长按径向菜单可作为一个更快的节点创建方式（可选）。

### 13. 画布模板（一键铺节点+连线）
- 来源：`src/config/canvasTemplates.ts`
- 做法：预置"文生图 / 图生视频 / LLM 提示词扩写"等模板，一键生成节点与连线（带默认间距 320/200）。
- 借鉴价值：我们可加"新建画布时选模板"，降低空画布起步成本。

### 14. 快速添加菜单的键盘导航与视口适配
- 来源：`src/components/CanvasQuickAddMenu.tsx`
- 做法：分类过滤（只列 input/core）、上下/Home/End/Esc 键导航、`ResizeObserver` + `visualViewport` 自动定位避免溢出、滚动隔离。
- 借鉴价值：我们的创建菜单是鼠标操作；可借鉴**键盘导航 + 小窗口边缘适配**。

### 15. 历史快照规范化
- 来源：`src/hooks/useCanvasHistory.ts`
- 做法：50 步历史；快照比较时忽略 `selected/dragging/measured` 等瞬态字段；瞬态选择不产生历史；过滤子流程运行时节点。
- 借鉴价值：我们已 200 步；可借鉴"**忽略瞬态字段比较**"减少无意义历史（我们靠 180ms 防抖，仍可能被选中态干扰）。

### 16. 缩放分级（LOD）+ 设备像素对齐
- 来源：`src/utils/canvasZoomReadability.ts`
- 做法：detail（≥0.9）/compact（0.45–0.9）/overview（<0.45）三档；视口坐标按 devicePixelRatio 取整。
- 借鉴价值：缩放到很小时节点详情没必要全渲染；可借鉴**三档紧凑渲染**与像素对齐。

### 17. 自动性能模式
- 来源：`src/utils/canvasPerformance.ts` + `src/components/CanvasPerformanceControl.tsx`
- 做法：auto/balanced/performance 三档；按节点数≥500、连线≥700、重媒体≥30、CPU 核数≤4、内存≤4GB、reduced-motion 自动降级，并把"降级原因"显示在控件里。
- 借鉴价值：我们画布节点多时没有自适应；可借鉴"**按规模自动降级 + 显示原因**"。

### 18. 视口持久化
- 来源：`src/utils/canvasViewportStorage.ts`
- 做法：按画布 id 存视口（LRU 100 条）、缩放范围 0.02–4、坐标上限校验、写之前用 `validCanvasViewport` 兜底。
- 借鉴价值：我们已保存视口；可借鉴"**按画布配额 + 严格校验**"避免坏数据。

### 19. 剪贴板策略（大媒体不进系统剪贴板）
- 来源：`src/utils/canvasClipboard.ts`
- 做法：复制节点时节点数据留在内存，系统剪贴板只写轻量标记（`T8 Penguin Canvas nodes:N`），2 秒内优先内部粘贴；粘贴定位按选中节点包围盒计算。
- 借鉴价值：我们已支持复制粘贴；可借鉴"**大媒体不进系统剪贴板**"与"粘贴定位"。

### 20. 节点对齐工具
- 来源：`src/utils/nodeAlign.ts`（Canvas.tsx `applyNodeAlignment` + 工具栏"对齐"按钮）；网格吸附 `SNAP_GRID=[20,20]`、`ALIGN_THRESHOLD=6`
- 借鉴价值：我们已有对齐/吸附；可借鉴"**工具栏一键对齐 + 网格吸附参数**"的交互组织。

### 21. 图片对比节点
- 来源：`src/components/nodes/ImageCompareNode.tsx`（mode: slider、align: contain、split、opacity、threshold）
- 借鉴价值：生成对比时很实用；可作为节点类型加入（纯画布功能，不依赖外部服务）。

### 22. 素材集合节点（MaterialSet / 有序引用）
- 来源：`src/components/nodes/MaterialSetNode.tsx`、`useOrderedMaterials.ts`、`useUpstreamMaterials.ts`
- 做法：把多张素材装进一个"素材集合"节点，按顺序传给下游；上游素材自动排序。
- 借鉴价值：我们现在靠画布连线顺序；可借鉴"素材集合/有序引用"节点，让多图参考更可控。

### 23. 子流程节点（Subflow）
- 来源：`src/components/nodes/SubflowNode.tsx` + `src/utils/canvasPatchMerge` 等对 `__subflowRuntime` 的处理
- 借鉴价值：把一组节点封装成可复用子流程；比单纯分组进一步（分组我们已有）。

### 24. 端口类型系统（连接校验）
- 来源：`src/config/portTypes.ts` + `backend/src/shared/canvasNodeSchema.json`
- 做法：节点声明输入/输出端口类型（text/image/video/audio/model3d/metadata/config/any），连接时校验类型交集；schema 由前后端共享，节点可执行性/生成白名单也由 schema 驱动。
- 借鉴价值：我们现在连线基本不校验类型；可借鉴"**端口类型 + schema 驱动节点注册**"，从结构上避免错误连线。

### 25. 画布保存/恢复可靠性
- 来源：`src/components/CanvasCloseGuard.tsx`、`CanvasSaveConflictNotice.tsx`、`CanvasRestoreDialog.tsx`、`src/utils/canvasSaveRecovery.ts`、`canvasDatabaseRecovery.ts`、`canvasPatchMerge.ts`
- 做法：关闭窗口前等待保存完成（防丢数据）；保存冲突面板（重试/导出/保留本地/用服务端）；修订冲突自动重试（CAS + 补丁合并）；数据库恢复计划。
- 借鉴价值：我们本地 IndexedDB 场景可借鉴"**关闭前保存守卫 + 保存失败提示/恢复**"，避免丢画布。

### 26. 多画布管理
- 来源：`src/stores/canvas.ts`
- 做法：置顶排序（pinned 优先再按更新时间）、分页加载（50/200）、删除代际校验（防止过期响应覆盖）、activeId 持久化、完成通知标记。
- 借鉴价值：我们画布列表已有搜索/排序；可借鉴"**置顶 + 分页 + 完成通知**"。

### 27. 画布工作区数据整包（资源包）
- 来源：`src/utils/canvasCreativeWorkflow.ts`（`createCanvasResourcePackageManifest` / `prepareCanvasResourcePackageImport` / 缩略图/历史摘要）、`src/utils/workflowResource.ts`（工作流片段 manifest + 拓扑预览）
- 借鉴价值：我们已有画布导出 zip；可借鉴"**片段/资源包 manifest + 拓扑预览**"，让导出物可读可预览。

---

## 四、明确不借鉴（按要求忽略）

- 广告/推广/邀请链接（README 首屏的 ai.t8star.org、runninghub/pebbling 邀请码等）
- 外接平台节点：RH、FAL、Grok、Codex CLI、Feishu、RunningHub、云存储（Backblaze/夸克）等
- 游戏化/运营玩法：农场画布、防御游戏、圣斗士、成就、龙珠雷达、灵感之源等
- 外部服务/付费/限额体系（成本预算、并发容量、区域凭据等规则虽写了，但属于外部平台，暂不纳入）
- Electron 打包/自动更新/后端服务（我们有自己的方案）
- 他们的 canvasAgent / Agent 面板（我们的方向不同）

---

## 五、和我们现状对照（建议优先级）

| 借鉴点 | 我们现状 | 建议 |
|---|---|---|
| 自动分析 + 字段清单 + 警告 | 已有 5 项自动识别 | 加"分项检查清单"与负面提示词/steps/cfg 可选字段 |
| 端口类型校验 + schema | 无 | 低成本可做：至少校验 text/image/video/audio 类型不互连 |
| 画布巡检 + 一键修复 | 无 | 高价值：悬空/重复/循环/必需输入检测 |
| 保存冲突/关闭守卫 | 无（IndexedDB 本地） | 可借鉴"关闭前保存 + 保存失败提示" |
| 自动性能模式 | 无 | 按节点数降级（简单版） |
| 快捷键盘导航/径向菜单 | 无 | 可选 |
| 画布模板 | 无 | 可选（快速起步） |
| 内置样例工作流 | 无 | 低成本可做，降低新手门槛 |

> 备注：T8 的 `Canvas.tsx` 有 76 万字节（单文件），我们 `project.tsx` 也偏大；这一点是**反面参考**——借鉴功能前先把我们的画布逻辑继续拆成 hook。
