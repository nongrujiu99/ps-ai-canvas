# 图片转分层可编辑 PSD · 技术方案

> 日期：2026-12-03
> 状态：方案设计（未实现）
> 适用：ps-ai-canvas，作为面板新能力接入

---

## 0. 一句话结论

把「扁平图 → 分层可编辑 PSD」拆成三条**互相独立**的管线——素材 RGBA 分解、文字 OCR 与重建、排版保真校验——最后在 Node 侧用 `ag-psd` 组装成 PSD。
不要指望任何一个端到端模型一次搞定；也不要把它当成现有 `editMasked` 的一种变体。

推荐路线：**B 混合自建**（外部分解 API + 本地 OCR + 本地 ag-psd 组装），分三个阶段落地。见第 4、6 节。

---

## 1. 目标与非目标

### 目标

| 编号 | 目标 | 可验收定义 |
|---|---|---|
| G1 | 素材分层 | 背景、主体、主要装饰各自成为独立图层，带 alpha，位置与原图一致 |
| G2 | 文字可编辑 | 识别出的文字成为 Photoshop 原生文字图层，可直接在 PS 里改字 |
| G3 | 排版不变 | 打开 PSD 的**默认视觉**与原图逐像素一致（这是可做到的） |
| G4 | 输出标准 PSD | Photoshop / Photopea / Affinity 能正常打开，图层结构清晰 |
| G5 | 本地可控 | 分解服务可替换；不依赖某一家在线转换站 |

### 非目标（明确不做）

| 不做 | 原因 |
|---|---|
| 精确还原原字体 | 做不到，见 2.1。只做风格匹配 + 用户可替换 |
| 文字特效 100% 还原（发光/描边/复杂渐变） | 只能写成图层样式近似；无法逐像素等价 |
| 像素级还原被遮挡的背景 | 遮挡区是模型"脑补"的，只能保证视觉合理 |
| 矢量图形还原（把 logo 变成路径） | 需要 Potrace 式的二次管线，超出本期范围 |
| 完全离线 | 分解模型需要 GPU 或外部 API，本机没有可用 GPU 服务 |

---

## 2. 两个必须先说清的硬真相

这两条决定了整个方案的形态。如果跳过它们，做出来的一定是"看起来能跑、交付给设计师就被打回"的东西。

### 2.1 文字可编辑 ≠ 字体能还原

- OCR（PaddleOCR / PP-OCRv3 / 云 OCR）能可靠给出**文字内容 + 包围盒 + 置信度**。
- 但**字体识别**只能做风格分类（粗黑 / 宋体 / 圆体 / 手写…），无法命中具体字体文件。Adobe 官方对自家 `Convert to Text Layers` 的措辞也只是 *"retain original styling as closely as possible"*。
- 换字体必然改变字宽和字距 → **排版漂移**。所以"文字可编辑"和"排版不变"在物理上冲突。

**解法：双轨制。** 每个文字组同时输出两层：

```
文字组「标题」
├── 标题            [文字图层, 可见]   ← 真正可编辑，字体为风格匹配
└── 标题_原像素      [像素层,   隐藏]   ← 原图那一块，保证排版绝对不变
```

- 默认显示像素层 → G3 成立（逐像素一致）。
- 设计师要改字 → 隐藏像素层、显示文字层、替换字体（若有原字体文件）→ G2 成立。
- LayerPSD 等商业产品就是这么做的；Adobe 自己也是"文字图层 + 去掉文字的背景"的思路，只是没保留双轨。

### 2.2 素材分层 ≠ 图像分割

- **SAM / Mask R-CNN 只给二值 mask**，不给带 alpha 的 RGBA 层，更不会补回被前景挡住的背景。直接拿 mask 切图，移动图层时会露出黑洞。
- 真正能出"RGBA 层 + 自动重建遮挡背景"的是**扩散式图层分解模型**：
  - **Qwen-Image-Layered**（阿里，2025-12，Apache 2.0，开源）：3–8 层 RGBA，可递归再拆，自带背景补全。社区 API 约 $0.007–0.05/图。
  - **OmniPSD**（NUS + Lovart，arXiv 2512.09247）：端到端出 text / 前景 / 背景，含 OCR + 字体检索 + 矢量文字重渲染，论文指标最好，但目前是研究原型，没有稳定服务。
- 代价：生成模型有随机性，**同一张图两次分解结果不同**。所以 G1/G3 在素材层上只能"视觉接近"，不能承诺像素级复现。文字部分由双轨制兜底，不受此影响。

---

## 3. 路线对比

| 路线 | 代表 | 素材分层 | 文字可编辑 | 排版不变 | 主要代价 |
|---|---|---|---|---|---|
| **A 现成工具** | PS beta「Convert to text layers」、LayerPSD、Image Layered | PS beta 只做文字；另两家做文字+物体 | 原生文字层，字体风格匹配 | 视觉接近；LayerPSD 有像素兜底 | 按层计费、图片上传云端、无法集成进面板、不可批量定制 |
| **B 混合自建**（推荐） | Qwen-Image-Layered + PaddleOCR + ag-psd | RGBA + 背景重建 | 原生文字层 + 像素兜底 | 像素层兜底，可做到一致 | 工程量最大；需要接 GPU 或外部 API |
| **C 端到端学术** | OmniPSD | text/FG/BG 一次出 | OCR + 字体检索 + 矢量文字 | 论文称 better preserving | 研究原型，无稳定 API，需自建数据集与 Flux 微调 |

**判断**：A 适合"现在就有几张图要改"；B 适合"做成产品能力"；C 只值得跟踪。
用户已明确本次是"先做方案、落在项目里"，因此按 B 展开。

---

## 4. 推荐方案：B 混合自建

### 4.1 整体数据流

```text
扁平图 (PNG/JPG)
   │
   ├─[管线① 素材分解]── Qwen-Image-Layered ──► N 张 RGBA 层 + 重建背景层
   │
   ├─[管线② 文字重建]── PaddleOCR ──► 文本框 + 内容 + 置信度
   │                   └─ 字体风格匹配（候选字体渲染 → 相似度选优）
   │
   ├─[管线③ 排版校验]── 合成图与原图逐像素 diff ──► 差异热区 → 决定哪些文字必须保留像素层
   │
   ▼
Node 侧 ag-psd 组装
   ├─ 素材层（RGBA canvas）
   ├─ 文字组（文字图层 + 隐藏原像素层）
   ├─ 背景层（重建背景）
   └─ 预览合成图（隐藏，便于 PS 里快速比对）
   │
   ▼
output.psd  +  preview.png（双结果通道，见 5.2）
```

### 4.2 三条子管线细节

**管线① 素材分解**

- 首选 Qwen-Image-Layered：输入原图，指定 `num_layers`（简单 3–4，复杂 6–8），拿到若干 RGBA PNG + 自动补全的背景。
- 备选：SAM 出 mask → 调项目现成的 Gemini `editMasked` 链路补背景。优点是不引入新模型；缺点是 Gemini 是整图重绘，补背景的一致性不如专用分解模型。
- 可替换性要求：把分解封装成 provider 接口 `decompose(image) → { layers: Buffer[], background: Buffer }`，上层不关心具体实现。这与 `docs/development-guide.md` 第 5 章的 Provider 范式一致。

**管线② 文字重建**

- OCR 用 PaddleOCR / PP-OCRv3（中文准确率好，本地可跑）或云 OCR。输出：文本、四点包围盒、置信度。
- 语义分组可选：用 Gemini 读整图，判断哪些文本属于同一标题/段落，避免把一行字拆成多个图层。
- 字体匹配：准备一组候选字体（系统常见CJK字体 + 用户可指定品牌字体），把 OCR 文本按各候选渲染成图，与原文字区域算相似度（SSIM 或归一化像素差），取最优者作为文字层的 `fontFamily`。
- 低置信度文字（艺术字、竖排、变形字、小字号）**直接只保留像素层，不生成文字层**——这比给一个错误的可编辑层诚实得多。

**管线③ 排版校验**

- 用 `sharp` 把"分解层 + 重建背景"合成回一张图，与原图做逐像素 diff。
- 差异超过阈值的区域：标记出来，强制保留原像素兜底层；同时在结果里给出一份差异报告（可选展示）。
- 这一步是把"排版不变"从口号变成可验证指标的关键，不能省。

### 4.3 输出 PSD 的层结构（契约）

```text
output.psd · 尺寸与原图完全一致
├── 00_原图对照            [像素层, 隐藏]   原图整张，供比对
├── 10_文字组
│   ├── 标题_01            [文字图层, 可见] ag-psd text 字段
│   ├── 标题_01_原像素      [像素层, 隐藏]   OCR 框内原图裁片
│   ├── 正文_02            [文字图层, 可见]
│   └── 正文_02_原像素      [像素层, 隐藏]
├── 20_素材组
│   ├── 主体               [RGBA 像素层]
│   └── 装饰_01            [RGBA 像素层]
└── 30_背景_重建            [像素层, 不透明]
```

命名前缀 `00_/10_/20_/30_` 保证 PS 图层面板里的顺序稳定。

---

## 5. 与本项目现有架构的接入点

以下基于对当前代码库的实测探查（不是推测）。

### 5.1 服务端改动面

| 文件 | 改动 |
|---|---|
| `service/src/contract.js:3` | `OPERATIONS` 增加 `decompose`；`validateJob()` 加参数分支；不登记会被 `INVALID_OPERATION` 拒绝 |
| `service/src/channel-store.js:37` | `FIXED_ROUTES` 登记 `decompose` → 新渠道；`describe().routes`、`ROUTE_LABELS`、`resolveChannel()`、`save()`、`readiness()` 同步。不登记会**静默兜底走 Gemini**，非常危险 |
| `service/src/credential-store.js` | 新增凭据 target（如 `Studio.AiImg.Decompose`） |
| `service/src/main.js:167-174` | `buildProvider()` 加新渠道分支；启动日志加操作 |
| `service/src/channel-probe.js` | 新增 `probeDecompose()`，现有 `runProbe()` 只有 vertex/bfl/openai 三分流 |
| `service/src/cost.js` | 加计价条目 |
| `service/src/providers/*.js` | 三个现有 provider 的 `submit()` 顶部显式拒绝 `decompose`，防止掉进"整图重绘 + 照常计费" |
| `service/package.json` | 新增 `ag-psd`、`@napi-rs/canvas`。当前唯一运行时依赖是 `sharp@0.35.5`，Node >=20.9.0 |

### 5.2 结果通道（PNG-only 是关键约束）

现状：`/v1/results/:id/:index` 写死 `Content-Type: image/png`，`service-client.js:43` 硬编码 `data:image/png;base64,`，`panel.js` 把结果当 `<img>` 源。**`<img>` 无法预览 PSD。**

因此必须做成**双结果通道**：

| 通道 | 内容 | 用途 |
|---|---|---|
| `preview.png` | 合成缩略图（≤1400px） | 面板内预览、对比滑块 |
| `output.psd` | PSD 字节，`application/octet-stream` + `Content-Disposition` | 下载 / 宿主打开 |

需要改：`server.js:207-221` 新增 psd 路由或 `?format=psd`；`jobs.js:45` 的 `publicState` 加 `resultKind`；`service-client.js` 参数化 mime 前缀。
注意 `server.js:155-158` 的 `previewPng()` / `inspectImage()` 不能处理 PSD，PSD 任务必须另行附带 PNG 预览。

### 5.3 面板

- 现有 5 个模式（`edit` / `blend` / `expand` / `upscale` / `generate`），其中 `blend` 是溶图回退后的遗留按钮。新增分解模式是**第 6 个按钮**，或替换 `blend`（产品决策项，见第 8 节）。
- UI 改动必须走冻结规范：先改 `docs/ui-style-guide.md` §5 + `docs/ui-template/skeleton.html`，再改代码。模式栅格 `panel.css:170` 要从 5 列改 6 列，280px 下按钮文案须两字。
- `hosts/shared/panel.js` 是唯一源，`beginRun()` 里 capture 名三元分支、`prepared` 分流必须在 `!capture.mask` 之前；改完同步两份副本，`npm run sync && npm run verify`。
- `hosts/shared/channel-view.js:491-498` 的 `routeKeyForMode()` 要加分支，否则顶部渠道行显示错。
- CEP 是 Chromium 61，前端只做触发与预览，**所有重型计算放服务端**，不碰黑名单语法。

### 5.4 宿主层回写

- CEP：`ExtendScript app.open(File)` 可直接打开 PSD。
- UXP：需走 `batchPlay` 的 open 命令，路径不同。
- 两个宿主的 `apply()` 目前接受 dataURL 贴回画布；PSD 应走"打开为独立文档"（复用现有 `openSeparate()` 思路），**不要试图把图层结构塞回当前文档的图层栈**——那是另一个数量级的工程量。

---

## 6. 分阶段实施

按 superpowers 纪律，每阶段先写失败测试，再写实现。

### P0 · 可行性验证（不写生产代码）

- 目标：用 3–5 张代表性真实图（中文海报、电商主图、带产品照的页面）跑通 B 路线，拿到 PSD，在 Photoshop 里打开确认文字层可编辑。
- 产出：`output/*.psd` + 一份实测记录（识别率、字体匹配效果、diff 指标、失败案例）。
- 决策门：若素材分解的背景重建出现明显伪影，或文字识别率低于可用阈值，退回路线 A 做过渡。

### P1 · MVP（单图手动触发）

- 服务端：`contract` / `channel-store` / provider / ag-psd 组装 / 双结果通道。
- 面板：新增模式 + 预览 + "下载 PSD" 按钮。
- 宿主：两端打开 PSD 为独立文档。
- 验收：`npm run verify` + 服务端测试全绿；280px 无横向滚动；真实链路在 CEP 侧跑通。

### P2 · 质量闭环

- 排版 diff 报告可视化（差异热区）。
- 字体候选集管理（设置页配置品牌字体）。
- 低置信度文字的降级策略与人工确认。
- 批量处理（多图队列）。

---

## 7. 风险与已知代价

| 风险 | 影响 | 应对 |
|---|---|---|
| 字体无法精确还原 | 改字后排版必然变化 | 双轨制；允许用户在设置页指定字体候选 |
| 分解模型随机性 | 同图两次结果不同，不可复现 | 固定 seed / 记录任务参数；不承诺像素级复现 |
| 遮挡背景是脑补 | 移动素材层后可能露破绽 | 差异报告标记；保留原图对照层 |
| 文字特效丢失 | 发光/描边/渐变变成近似图层样式 | 低置信度特效文字只留像素层 |
| `ag-psd` 限制 | 垂直文字可能损坏文件；段落/字符样式支持有限 | 竖排文字走像素层；PSD 写完后用 `readPsd` 回读校验 |
| 新增渠道改动面大 | channel-store / probe / cost / 两端设置页都要动 | 严格照 `upscale` 计划 T0–T16 范式，每步先红后绿 |
| 结果通道 PNG-only | 前端无法预览 PSD | 双结果通道，PSD 走下载/打开，PNG 走预览 |
| 无本机 GPU | 无法本地部署分解模型 | 先用社区 API（fal.ai / runware）验证；后续可自托管 |

**已知代价（写清楚，不藏）**：
这是一条"70 分自动 + 30 分人工"的管线。它不能替代设计师，只能把"从零重绘"变成"打开后微调"。任何把它包装成"一键完美还原可编辑设计稿"的说法都不成立。

---

## 8. 待决策项

| 编号 | 问题 | 影响 |
|---|---|---|
| D1 | 分解模型走社区 API 还是自托管？ | 决定凭据槽形态和成本模型 |
| D2 | 新增第 6 个模式，还是替换遗留的 `blend` 按钮？ | 决定 UI 栅格与规范改动 |
| D3 | 输出是"下载 PSD 文件"还是"在 PS 里打开为独立文档"，还是两者都要？ | 决定宿主层工作量 |
| D4 | 是否需要批量处理？ | 决定 P2 是否必须 |
| D5 | 字体候选集从哪来？系统字体扫描，还是用户显式配置？ | 决定匹配质量与设置页形态 |

---

## 9. 参考材料

- Adobe Help：Convert text to layers（PS beta）——官方能力与措辞
- LayerPSD / Image Layered：双轨制图层的产品化实践
- Qwen-Image-Layered（GitHub: QwenLM/QwenImage-Layered，Apache 2.0）
- OmniPSD（arXiv 2512.09247，NUS + Lovart）
- ag-psd v34.2.2（MIT）+ `@napi-rs/canvas`：Node 写原生文字图层的实测链路
- 本项目：`docs/superpowers/plans/2026-11-26-upscale-operation.md`（新增 operation + 新模式的完整范式）
- 本项目：`docs/development-guide.md` 第 5 章（接入新 Provider）
