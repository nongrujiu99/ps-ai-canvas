# 实施与验收方案：下线文生图 + 接入 Gemini API（Nano Banana 3）

> 日期：2026-12-11 · 状态：**待评审**（评审通过后按 §6 的 T1–T11 顺序实施，T12 独立验收）
> 依据：`.workbuddy/memory/2026-12-11.md`（官方能力与限制核对）、`docs/ui-style-guide.md`
> 目标模型：`gemini-nano-banana-3` · 通道：Gemini API（AIza 付费 Key，`generativelanguage.googleapis.com`）

---

## 0. 目标与非目标

**目标**

1. **下线文生图**：面板去掉「生成」模式，服务端移除 `generate` operation，设置页去掉「文生图渠道」路由。
2. **通道换血**：Gemini 通道以 **Gemini API（AIza Key）** 为主形态；Vertex 的 Express Mode（`AQ.` Key）降级为「旧通道只读兼容」，不再作为 NB3 的接入方式。
3. **现有四个操作对齐 NB3 原生能力**：选区编辑走二进制遮罩、放大走 `task=UPSCALE`、质量档走 `thinkingLevel`。
4. **UI 解冻后重组为 4 模式**（Wave 2 扩到 6），视觉语言、三条铁律、token 阶梯一律不变。

**非目标（本次明确不做，写进代码注释，避免下一个人「顺手补上」）**

| 不做 | 原因 |
|---|---|
| 8K 输出 | 67MP + 需 GCS/stream + ≥300 秒，本地服务与 CEP 渲染都吃不消 |
| `SVG_LAYERING` | Photoshop 不能原生编辑 SVG 文本，产出无处消费 |
| Interactions 多轮会话 | 需要服务端会话存储与 TTL，属于独立一期 |
| 多参考图入口 | 涉及新的抓图与素材面板，UI 改动量超过本次范围 |
| 改 `expand` 几何 / 换掉 FLUX 主路 | FLUX 是唯一按四边像素延展的端点，动它等于重做扩图 |
| 删除 Vertex 分支 | 旧用户还在用 `gemini-3.1-flash-image`，只做「不支持 NB3」的明确提示 |
| Batch / 整文件夹批量 | 交互式面板用不上，是另一个产品形态 |

---

## 1. 六条硬约束（动手前先看）

1. **「解除冻结」不等于自由发挥。** 流程照旧：先改 `docs/ui-style-guide.md` 第 5 节 + `skeleton.html`，再改 `index.html`；三条铁律（单色、灰阶层次、等宽数字）不变；改完在 9.3 加 `v1.23` 一行。
2. **`generate` 必须是显式拒绝，不是静默忽略。** `contract.OPERATIONS` 移除它；旧面板发过来直接 `INVALID_OPERATION`——本项目最忌「收了却不生效」。
3. **参数由模型能力表驱动。** NB3 对 `seed` / `temperature` / `topP` 返回 400，对 `UPSCALE` 忽略 `thinkingLevel`；不能对所有模型一刀切发同一份 body。
4. **共享源码唯一源。** 改完 `hosts/shared/**` 必须 `npm run sync`；`panel-parity.test.js` 逐字节比对，不一致直接红。
5. **几何契约不变。** `canvasBounds` 仍是几何真值；结果图必须是画布尺寸（放大除外，它新建文档）。
6. **Chromium 61 红线不变。** 不引入 `gap` / `:has` / `:is` / `clamp()` / `inset:0`，`ui-guard` 会拦。

---

## 2. 改造项清单（业务范围）

| 编号 | 改造项 | 本期 | 说明 |
|---|---|---|---|
| B1 | 下线文生图 | ✅ Wave 1 | 面板模式、服务端 operation、设置路由、后台契约、文档五处一起删 |
| B2 | Gemini API 原生通道 | ✅ Wave 1 | AIza Key + `/v1beta/models/{id}:generateContent`；带 mask / UPSCALE / thinking 参数 |
| B3 | 选区编辑改二进制遮罩 | ✅ Wave 1 | 白改黑留，区域 ≤4.2MP；输出尺寸=底图，不再 resize |
| B4 | 放大改 `task=UPSCALE` | ✅ Wave 1 | 去掉提示词重绘，保构图保细节；文案必须同步改 |
| B5 | 质量档 `thinkingLevel` | ✅ Wave 1 | 快速 / 标准 / 精细 → MINIMAL / MEDIUM / HIGH |
| B6 | 抠图（透明底） | ✅ Wave 2 | `background=TRANSPARENT` + PNG；新操作 `cutout`；真机返回真 alpha（透明像素 95.8%） |
| B7 | 拆图层（3~6 层） | ✅ Wave 2 | bridge 新增 `applyLayers`（一次 modal、失败逆序回滚）；按输出张数计费 |
| — | 溶图保持**无遮罩**软编辑 | ✅ Wave 1 | 官方明确「遮罩外阴影不更新」，正是溶图要的效果，别套 mask |

---

## 3. 契约变更

### 3.1 `POST /v1/jobs`

| 字段 | 变更 | 规则 |
|---|---|---|
| `operation` | **删除** `generate` | 只允许 `editMasked` / `editWhole` / `expand` / `upscale` / `cutout` / `decompose`；其余 `INVALID_OPERATION` |
| `layers` | **Wave 2 新增** | 只属 `decompose`：3~6（默认 4，字符串 `'6'` 也收），越界 `INVALID_LAYERS`；别的操作传了 `UNSUPPORTED_OPTION` |
| `size` | **删除** | 只服务文生图；残留字段一律拒绝，不静默忽略 |
| `n` | 保留但恒为 1 | 面板不再有候选数量；服务端仍接受 1–4 以兼容旧面板 |
| `seed` | **面板删除，服务端按模型决定是否发送** | NB3 不发送，并在 `submit` 返回 `notice: '该模型不支持固定种子'`；旧模型照旧 |
| `strength` | **删除** | 只被 `editWhole` 用，且新通道不认；留着等于假旋钮 |
| `tier` | 保留 `2K` / `4K`，**且只属 `upscale`** | 8K 不开放（§0 非目标）；其他操作传了一律 `UNSUPPORTED_OPTION`（Wave 2 收紧） |

### 3.2 `GET/PUT /v1/channel`

**实际落地的形状（v4）**：

```jsonc
{
  "version": 4,
  "routes": {
    "editMasked": "gemini", "editWhole": "gemini", "expand": "bfl",
    "upscale": "gemini", "cutout": "gemini", "decompose": "gemini"
  },
  "gemini": { "protocol": "native", "baseUrl": "https://generativelanguage.googleapis.com", "model": "gemini-nano-banana-3", "name": "", "hasKey": true },
  "bfl": { "baseUrl": "https://api.bfl.ai", "name": "", "hasKey": true }
}
```

- `protocol` 明确三值：`native`（AIza + generativelanguage）/ `vertex`（项目 + OAuth 或旧 Express）/ `openai`（中转站）。
- 删除 `generate` 路由字段、`sizeMode`、`bfl.model`——三家都真的删了（v3 时只从视图拿掉，T1b 才连字段一起删）。
  `sizeMode` 现在是**推导值**：`sizeModeFor(model, override)`，`STUDIO_SIZE_MODE` 可覆盖。
- `channel.json` 升 v4：v2 的 `generate` 丢弃、`gemini.sizeMode` 丢弃（`migrate` **克隆后**删，不动调用方）、
  `gemini` 块保留；**不静默改渠道**，迁移后若 Key 是 `AQ.` 开头而模型是 NB3，设置页给一条明确提示。

### 3.3 参数矩阵（代码里的唯一真值）

| 能力 | `gemini-nano-banana-3` | `gemini-3.1-flash-image`（旧） |
|---|---|---|
| `imageConfig.task=UPSCALE` | ✅ | ❌ |
| 二进制遮罩 `imageMetadata` | ✅（≤2K / 4.2MP） | ❌ |
| `background=TRANSPARENT` | ✅ | ❌ |
| `thinkingLevel` | ✅ MINIMAL/MEDIUM/HIGH | ❌ |
| `seed` / `temperature` | ❌ 传即 400 | ✅ |
| 分辨率档 | 1K / 2K / 4K / 8K(不做) | 1K / 2K / 4K |
| 自定义宽高 | ✅ 512²–2048²，与比例互斥 | ❌ |

---

## 4. 面板 UI 改造（解冻后仍与现风格统一）

### 4.1 模式行

- **Wave 1（已完成）**：`编辑 / 溶图 / 扩图 / 放大` → `.modes` 改 `repeat(4, 1fr)`。
- **Wave 2（已完成）**：`+ 抠图 / + 分层` → `repeat(6, 1fr)`，`.mode` 字号 12.5 → 12px。
  280px 下**实测每格 39px**（内宽 250）、单行不换行，`scrollWidth == clientWidth`。
  **只允许两字**；再加模式必须同时改列数——列数写死，只加按钮会掉进隐式行变两行，
  改 `repeat(7,1fr)` 则每格 33px（余量 5px）已贴边（规范 5.1 / 9.3 已记）。

### 4.2 参数行 `.param-row`

| 模式 | 常显项 | 说明 |
|---|---|---|
| 编辑 / 溶图 | **质量**（快速 / 标准 / 精细） | `thinkingLevel` 的真实映射；精细会计思考 token |
| 放大 | **输出档位**（2K / 4K）+ 预估成本 | `UPSCALE` 忽略思考等级，所以放大时不显示质量 |
| 分层 | **层数**（3 / 4 / 5 / 6，默认 4） | `decompose` 的 N 张，按张计费；只在这一模式可见 |
| 抠图 | 无 | 它一项可调参数都没有（提示词可留空，质量档不适用），参数行整块收起 |
| 扩图 | 无 | 走 FLUX，没有可调档位；参数行整块收起（见下） |

- 删除 `#count`、`#seed`、`#size`（三者只服务文生图）。
- **扩图模式参数行为空**：这里不给「质量」是刻意的——扩图固定走 FLUX，`thinkingLevel` 对它无效，放一个不起作用的旋钮比空一行更糟。为此给 `.param-row` 补一条与 `.advanced-fields` 相同的规则：**内部无可见项时整块 `hidden`**，由 `main.js` 在 `modeChanged` 里判断（不新增组件）。扩图并不缺参数：倍率十字 `#scale-grid` 就在它上方。
- `ui-guard.test.js` 第 160 行起的断言改为：`#upscale-tier` 与 `#quality` 在 `.param-row` 内、`#count`/`#seed`/`#size` **不存在**；同时新增一条「`#scale-grid` 不在 `.param-row` 内」。

### 4.3 设置页

| 变更 | 内容 |
|---|---|
| 组名 | 「生成渠道」→「图像渠道」 |
| 删除 | 文生图渠道路由下拉（`#generate-channel`）、尺寸模式（`#openai-size-mode`）、FLUX 文生图模型（`#bfl-model`） |
| Gemini 字段 | 服务地址（默认 `https://generativelanguage.googleapis.com`）→ API Key（`AIza…`）→ 模型（NB3 推荐）→ 显示名称 |
| FLUX 字段 | API Key → 服务地址 → 显示名称；提示改为「只用于扩图」 |
| 新增 | 协议徽章（`native` / `vertex` / `openai`）——用现有 `.provider-chip` 形态，不新造组件 |

### 4.4 文案必须同步的三处

1. 放大提示：`AI 重绘放大：构图保持，纹理、小字与 LOGO 可能与原图不同` → **`细节增强：构图、文字与 LOGO 保持不变，只补纹理`**（换了 `task=UPSCALE` 之后旧文案就是撒谎）。
2. 顶栏渠道行 detail：去掉「文生图」字样，改为「选区 / 扩图 / 放大」。
3. 无模式可用的空状态：不再出现「请先生成一张图」这类 instructive（文生图已不存在）。

### 4.5 线框（Wave 2 定稿，六格）

```
┌────────────────────────────────────┐
│ ● AI 图像工坊                   ⚙ │
│ Photoshop · 2048 × 1536 · RGB      │
│ Gemini  Nano Banana 3      ● 就绪  │
│ ┌────┬────┬────┬────┬────┬────┐    │
│ │编辑│溶图│扩图│放大│抠图│分层│    │
│ └────┴────┴────┴────┴────┴────┘    │
│ 画面描述                   可留空  │
│ ┌────────────────────────────────┐ │
│ │                                │ │
│ └────────────────────────────────┘ │
│ 编辑模板  [ 去除物体            ▾ ]│
│ 质量      [ 标准                ▾ ]│
│ [            生成预览             ]│
│ 已提交生成任务…                    │
└────────────────────────────────────┘
```

切到「分层」时参数行换成 `层数 [ 4 层 ▾ ]` 并在下方多一行说明条；
切到「抠图」时参数行整块消失、说明条换成「透明底 PNG，单独成一个图层，原图层不动」。

---

## 5. 服务端实施

### 5.1 文件级改动

| 文件 | 改什么 | 风险点 |
|---|---|---|
| `service/src/contract.js` | `OPERATIONS` 去 `generate`；删 `size` / `strength` 分支；`seed` 保留字段 | 旧面板发 `generate` 要落到 `INVALID_OPERATION`，别被其他错误码抢先 |
| `service/src/channel-store.js` | `FIXED_ROUTES` 4 条；`GATED_ROUTES` 清空后 `routeFor` 的兜底要显式；v3 迁移；删 `generate`/`sizeMode`/`bfl.model` | 兜底一旦按旧 `saved.generate` 走，会静默选错渠道 |
| `service/src/providers/vertex.js` | 改名定位为「Gemini 适配器」，内部按 `protocol` 分支 URL 与 auth；加 `MODEL_CAPS`；`extractImage` 跳过 `part.thought`；**遮罩编辑不传 `imageConfig`**（`imageOutputOptions` 会被 400） | 原生 URL 是 `/v1beta/models/{id}:generateContent`，**不是** `/publishers/google/models/...`；格式由内容决定，不要试图指定 PNG |
| `service/src/providers/openai-compat.js` | 删 `submitGenerate` 分支；保留 `aspectForCanvas` / `ratioValue`（vertex 仍在用） | 删过头会让扩图的比例推导断掉 |
| `service/src/providers/bfl.js` | 删 `submitGenerate`；只剩 expand / fill | 别动 `submitExpand` 的端点与 credits |
| `service/src/cost.js` | 按输出档位计价：1K ¥0.23 / 2K ¥0.34 / 4K ¥0.76；分层按张数乘 | 现在只按模型名前缀，NB3 一律算成 1K 价 |
| `service/src/jobs.js` | `hasOrigin` 注释去掉「纯生成」；`seed` 为 null 时不再回传 | 面板仍读 `job.seed`，返回 null 要能处理 |
| `service/src/main.js` | 启动 Routes 行去 `generate`；`buildProvider` 增加 native 判定 | 判定顺序：bfl → native → vertex → openai |
| `service/src/channel-probe.js` | 探针按协议选：native 走 `GET /v1beta/models?key=` 或 NB3 最小请求；vertex 保持现探针 | AIza Key 能列模型，Express 不能，别再混用 |

### 5.2 建议的模型能力表（唯一真值，UI 与 provider 都读它）

```js
const MODEL_CAPS = {
  'gemini-nano-banana-3': { task: true, mask: true, transparent: true, thinking: true, seed: false, maxSafe: '4K' },
  'gemini-3.1-flash-image': { task: false, mask: false, transparent: false, thinking: false, seed: true, maxSafe: '4K' },
  'gemini-3-pro-image': { task: false, mask: false, transparent: false, thinking: false, seed: true, maxSafe: '4K' }
};
```

### 5.3 三段新代码

1. **选区二值化**：`decodeCapture` 已给 `maskBytes`，用 `sharp().greyscale().threshold(127)` 得黑白 PNG，尺寸必须与底图一致；全黑直接报「选区里没有可编辑像素」。区域面积 >4.2MP 时先降采样到 2048 长边，并在 `notice` 里说明。
2. **放大直通**：NB3 走 `task=UPSCALE`，**不再补画布、不拼提示词**；只把 `imageSize` 设为用户档位，结果原尺寸返回、不 resize。旧模型仍走现有重绘路径。
3. **响应解析**：`parts` 里 `thought=true` 的段落跳过；只取 `inlineData`；`finishReason !== 'STOP'` 时把原因带进错误文案。

---

### 5.4 开工前置：真实链路实测（10 分钟，先跑再写代码）

官方 NB3 文档全部基于 **Vertex**（`aiplatform.googleapis.com` + `fileData` + GCS），
而本次要走 **Gemini API**（`generativelanguage` + `inlineData`）。两处有三点没法从文档推断：

1. Gemini API 侧 NB3 的**模型 ID**（列表里叫什么，是否已放量）
2. `parts[].imageMetadata.referenceType = BASE_IMAGE | MASK` 在 HTTP 层是否被接受（proto 可能不同步）
3. **计费口径**：`usageMetadata` 里图片算多少 token，决定 `cost.js` 的档位单价

脚本：`.tmp-verify/probe-nb3.js`（不碰产品代码，产物落 `.tmp-verify/nb3/`）

```powershell
# Key 放 .tmp-verify/.gemini-key（一行，该目录已 gitignore），或设环境变量
node .tmp-verify/probe-nb3.js text    # ① 1K 文生图
node .tmp-verify/probe-nb3.js mask    # ② 遮罩编辑 + 逐像素差
node .tmp-verify/probe-nb3.js caps    # ③ imageConfig 字段可用性
```

`mask` 会自动对结果做「遮罩内 / 遮罩外平均绝对差」比对：遮罩外显著小于遮罩内，
才证明"只改选区"成立。这个数值也是 T5 验收的基准。

#### 实测结果（2026-12-11，AQ. Key + 付费项目，全部通过）

| 项目 | 结果 |
|---|---|
| 端点 | `generativelanguage.googleapis.com/v1beta/models/gemini-nano-banana-3:generateContent` |
| 鉴权 | `x-goog-api-key` 一次通过。**`AQ.` 前缀有效**；不需要 `?key=` 回退，也**不发 Bearer** |
| 1K 文生图 | `200` / 7.4s / 1024×1024 / **jpeg** / image 1120 tok + thoughts 366 tok |
| 二进制遮罩 `imageMetadata` | **被接受**（第一个变体即通），21.4s，输出 1024×1024 与底图一致 |
| 遮罩外逐像素差 | **0.3 / 255**（遮罩内 60.6）→ 「只改选区」成立 |
| `imageConfig.imageSize = "2K"` | 被接受，实测 1752×2336（4.1MP） |
| `imageConfig.background = "TRANSPARENT"` | 被接受，**真 alpha PNG**（透明像素 95.8%） |
| `imageConfig.imageOutputOptions` | **`400 Unknown name`** —— Vertex 专有，Gemini API 不认 |
| 不传 `aspectRatio` | 默认 **3:4**，必须显式传 |

#### 三条会改变实现的细节

1. **不能靠 `imageOutputOptions` 要 PNG。** 返回格式由内容决定（prompt 要透明底时自动给 PNG+alpha）。
   遮罩编辑返回 jpeg —— 贴回取 RGB 没问题，但 Wave 2 抠图必须走 `background=TRANSPARENT`。
2. **计费看 `candidatesTokensDetails[modality=IMAGE]` + `thoughtsTokenCount`**：
   1K≈1120、2K≈1680，思考 token 另算。`cost.js` 用这个反推单价，别按张数硬编。
3. **耗时**：1K 7.4s、2K 16s、遮罩 21.4s。现 `180s` 超时够用，4K/8K 需单独压测。

**结论：Gemini API 路线成立，Wave 1 全量可做；T2 只需要新增 native 协议分支，不碰 Vertex。**

> 方法论提醒：**假 Key 的返回不能用来推断前缀是否被接受**。`AQ.` 假串会被格式校验归为
> access token（`ACCESS_TOKEN_TYPE_UNSUPPORTED`），真 Key 则正常通过。上一版据此得出的
> "AQ. 不能打 generativelanguage" 是错的，已由真机实测推翻。

#### T1 + T2 已完成（2026-12-11）

真机端到端验收脚本：`.tmp-verify/accept-t12.js`（隔离临时目录，不碰用户配置）。

| 验收项 | 结果 |
|---|---|
| `GET /v1/channel` | 200；`baseUrl`/`model` 正确；**不回显 Key** |
| `POST /v1/channel/test` | 200 / 1153ms / `probe=vertex-generate-content`（探针走 `/models` 路径） |
| 旧面板发 `generate` | **400 `INVALID_OPERATION`**，未计费、未静默改操作 |
| `editMasked` 全链路 | **succeeded / 13.2s / 1024×1024 PNG** |
| 逐像素差 | 选区内 47.4，**重画区外 0.00**（贴回零污染） |

门禁：服务端 278 项、前端 169 项、`sync:check` 全绿。

改了什么（T1）：`contract.OPERATIONS` 去掉 `generate`；删 `size` 校验与 `size` 返回；
`n` 恒为 1（旧面板传 2~4 不报错但不生效）；`INVALID_COUNT` 随之退场；
`vertex.js` 的 `submitGenerate`、`parseRequestedSize` 与 `download` 的 `target` 分支一并删除。

改了什么（T2）：`isGeminiNativeBaseUrl()` 按 host 分流，`vertexGenerateUrl` 在 native 下拼
`/models/{id}`、Vertex 下保持 `/publishers/google/models/{id}`；`vertexRoot` 的默认版本段
native 补 `/v1beta`、Vertex 补 `/v1`；模型清单拆成 `GEMINI_NATIVE_MODELS`（含 NB3，默认）
与 `VERTEX_MODELS`（不含 NB3）；`isVertexExpress` 对 native 返回 false；探针与所有错误文案
不再硬编码 `aiplatform`，改用真实 host。

**遗留（T1b）**：`bfl.js` 与 `openai-compat.js` 里的 `generate` 实现仍在（共 28 条测试依赖），
契约已拦、入口不可达，代码里已加"⚠ 不可达"注释。删除它们要连带改两个测试文件，
建议单独一轮做，避免和协议改动混在一起验收。

---

## 6. 任务清单（每项先写失败测试）

| # | 任务 | 先失败的测试 | 状态 |
|---|---|---|---|
| T1 | `generate` 下线 + 契约收敛 | `service/test/contract.test.js`、`server.test.js` | ✅ Wave 1 |
| T2 | native 通道 URL / auth / 探针 | `service/test/vertex.test.js`、`channel-probe.test.js` | ✅ Wave 1 |
| T3 | `channel.json` v3 + `describe().protocol` | `channel-store.test.js` | ✅ v3（T7 收尾）→ **v4**（T1b） |
| T4 | 选区二值化与 ≤4.2MP 降采样 | `service/test/image-inspection.test.js` | ✅ Wave 1 |
| T5 | `editMasked` 发送 `imageMetadata`、输出不 resize | `vertex.test.js` | ✅ Wave 1 |
| T6 | `upscale` 走 `task=UPSCALE`、不拼提示词 | `vertex.test.js` | ✅ Wave 1 |
| T7 | 成本按档位 + 分层乘张数 | `service/test/cost.test.js` | ✅ 档位 Wave 1；**张数 Wave 2** |
| T8 | 面板删模式/参数、加质量档、参数行空时收起 | `hosts/cep/test/panel.test.js`、`ui-guard.test.js` | ✅ Wave 1（Wave 2 又加两模式） |
| T9 | 设置页删路由/尺寸/FLUX 模型、加协议徽章 | `channel-view.test.js` | ✅ Wave 1 |
| T10 | 规范第 4/5/9.3 节 + `skeleton.html` + `preview/live.html` | `ui-guard` 的 skeleton id 覆盖检查 | ✅ Wave 1；v1.24 已补六模式 |
| T11 | 旧面板 / 旧配置 / 错误 Key 的明确提示 | `e2e.test.js`、`main.test.js` | ✅ Wave 1；Wave 2 补 `HOST_TOO_OLD` |
| T12 | Wave 2：`cutout` / `decompose` + `applyLayers` | `bridge-logic.test.js`、新 e2e | ✅ Wave 2 |
| T1b | 删 `generate` 残机 + `sizeMode` 转推导值 | `bfl.test.js`、`openai-compat.test.js`、`channel-store.test.js` | ✅ 2026-12-11 |

**代码层面 12/12 全部落地**；未完成的只有「真机验收」这一层（见 §7.2 状态列），
原因是本机没有 Photoshop 2024+（UXP 无法真机验），且 CEP 安装目录是源码副本要手工同步。

---

## 7. 验收方案

### 7.1 每次提交的门禁

| 命令 | 期望 |
|---|---|
| `npm run sync && npm run verify` | 5 个共享文件字节一致；前端测试全绿；打包脚本通过 |
| `cd service && npm test` | 服务端测试全绿（含新增 T1–T7 用例） |
| `node --test hosts/cep/test/ui-guard.test.js` | 无新增字号/色值；`#count/#seed/#size` 已不存在 |
| 280px 定宽 iframe 截图 | `scrollWidth === clientWidth`，模式行不换行 |

### 7.2 功能验收（逐条勾选，证据留档）

| # | 操作 | 期望结果 | 状态 |
|---|---|---|---|
| F1 | 设置页填 AIza Key，地址留默认，点「测试连通」 | 2 秒内返回「连通正常」，模型列表认得 NB3 | ✅ 真机 |
| F2 | 编辑：框选一处 + 写描述 → 生成预览 → 应用 | 只有选区内的像素变化；选区外逐像素与抓图一致（脚本比对） | ✅ 真机 |
| F3 | 编辑：不给选区直接点生成 | 本地就拦下「请先框选」，**不产生付费请求** | ✅ 测试（`panel.test.js`） |
| F4 | 溶图：框产品 + 光影描述 → 应用 | 贴回位置正确；遮罩外的阴影允许变化（这是软编辑，不做逐像素断言） | ✅ 真机（观感） |
| F5 | 扩图：拉大画布 + 透明边 → 生成 → 应用 | 结果只有新增条带有像素；原图层零改动；照片 >3MP 时日志写明改走 Gemini | ✅ 真机 |
| F6 | 放大 2K / 4K | 结果在新文档；长边≥2× 原图；文字与 LOGO 与原文一致（肉眼）；提示语为新文案 | ✅ 真机 |
| F7 | 质量档三档各跑一次 | 快速明显更快；精细对密集文字更准；日志里能看到 `thinkingLevel` | ✅ 真机（8.7s / 9.9s / 14.4s） |
| F8 | 4K 放大 | 面板先给成本提示（约 ¥0.76）并二次确认；拒绝则不发请求 | ⬜ 待真机 |
| F9 | 手动把 `channel.json` 的 Key 改坏 | 面板说「Key 无效，请重新填写」，不出现英文 401 | ✅ 测试（`e2e.test.js`） |
| F10 | 旧面板（未更新副本）发 `generate` | 服务端返回 `INVALID_OPERATION`，**不生成、不计费、不静默改操作** | ✅ 真机（`resolve('generate')` 报错文案） |
| F11 | 旧 `channel.json` v2（含 `generate: bfl`） | 迁移后路由正确；设置页无报错；`generate` 字段消失 | ✅ 真机（磁盘迁移；v4 后为六条路由） |
| F12 | 把模型改成 `gemini-nano-banana-3` 但 Key 是 `AQ.` | 保存时就提示「Express Key 不支持该模型，请改用 Gemini API Key」 | ✅ 测试（`channel-view.test.js`） |
| F13 | 抠图：任意画面 → 生成 → 应用 | 结果是**透明底**图层的真 alpha；原图层不动；不出现白底或白边 | ⏳ 一半：服务端真 alpha 已验（透明像素 95.8%），**贴回到 PS 待真机**（P3） |
| F14 | 分层 3 / 4 / 6 层各一次 | 一次铺出 N 层、带序号命名；**一次撤销**即全部还原；成本按张数报 | ⏳ 真机跑出**两个 bug 并已修**：① `duplicate` 前切了前台 → PS 报「您只能从最前面的文档复制图层」；② 结果属于另一个文档时复用「关闭或改变尺寸」的模糊提示。已用假 PS 环境补回归测试，待重跑真机 |
| F15 | 用旧 CEP 副本（无 `applyLayers`）点「应用」 | 明确提示「请更新插件」，**不出现只贴第一层的半截结果** | ✅ 测试（`panel.test.js` 的 `HOST_TOO_OLD`） |
| F16 | 分层过程中让第 2 层贴回失败 | 已建的层被逆序删干净，不留半个图层栈；历史回退到操作前 | ✅ 测试（`bridge-logic` / `photoshop-host`） |

### 7.3 UI 验收

- 模式行 **6 格**等宽（v1.24 实测每格 39px），280px 不换行；参数行在编辑/溶图显示质量、
  放大显示档位、分层显示层数，**扩图与抠图整块收起且不留空壳**（逐模式实测见 §10 T12 表）。
- 全界面只有一个 `.primary`；焦点线是 `box-shadow:inset`；四主题 token 等长（`ui-guard` 已覆盖）。
- 键盘 Tab 走通主操作 → 结果卡 → 设置返回；鼠标点过不残留焦点框。
- 结果预览：有原图时是滑块对比，无原图时退化为单图。
  **拆层多图已定**（Wave 2）：不做「N 张网格选一张」，`accept()` 一次把 N 层全部铺上去；
  `.previews` 仍按结果张数渲染缩略图，供用户逐张看细节。

### 7.4 性能与成本观测（上线后第一周）

| 档位 | 单价（估算） | 实测 P50 / P95 | 备注 |
|---|---|---|---|
| 1K 编辑 | ¥0.23 | 待填 | 选区区域实际按 ≤2K 送 |
| 2K 放大 | ¥0.34 | 待填 | `task=UPSCALE` |
| 4K 放大 | ¥0.76 | 待填 | 超过 120 秒要查线路，不是模型慢 |

### 7.5 发布与回滚

- 发布：`npm run sync` → `npm run build:cep`（或直接复制 `hosts/cep/**` 到 `%APPDATA%\Adobe\CEP\extensions\org.studio.aiimg`）→ 重启 `node src/main.js` → 重开面板。
- 回滚：保留 `vertex` 旧分支与 `channel.json` v2 读取路径；把面板副本换回上一版即可，**服务端不需要回滚**（旧 operation 是被拒绝而不是被删除的代码路径）。
- 回滚后已知行为：NB3 相关请求不可用，旧模型照常。

### 7.6 验收签字

| 角色 | 验收内容 | 证据 |
|---|---|---|
| 开发 | §7.1 门禁 + T1–T11 | CI 输出、测试数量 |
| 使用者（你） | F1–F12 逐条过 | 截图 + 三张实测图（编辑/扩图/放大） |
| 维护 | 规范 v1.24 与 `AGENTS.md` 已同步 | 文档 diff |

---

## 8. 风险与开放问题

1. **Gemini API 侧的字段拼写需实测**：Cloud（Vertex）文档是 camelCase（`imageMetadata` / `referenceType`），SDK 是 snake_case（`image_metadata` / `reference_type`）。REST 直连 `v1beta` 先用一条 mask 请求确认，别照抄其中一份。
2. **NB3 是否在 `generativelanguage` 上开放全部能力**：模型页在 AI Studio 已上架，mask / UPSCALE 均标注支持；但真实账号需付费层，先跑一条最小验证再全量改。
3. **成本跃升**：4K 从估算 ¥0.26 涨到 ¥0.76/张，Wave 2 拆 5 层按 5 张计费。成本提示必须默认展开，不做「点开才看见」。
4. **中文长文案**：官方承认排版改进，但换行与字形仍需人工核；精细档不是「保证正确」。
5. **UXP 无法真机验证**：`applyLayers` 与透明图层贴回只能靠测试与 headless，发版说明里要写清。
6. **合规**：每张图带 SynthID + C2PA，商用交付需告知客户。

---

## 9. 评审时的三个议题（已定，留档）

| 议题 | 选项 | 建议 | 实际结论 |
|---|---|---|---|
| Wave 2 是否同批上线 | 一起 / 分开 | **分开**：`cutout`/`decompose` 要动 bridge 与计费，先让 4 模式稳定 | **代码同批落地**（T1b + T12 一起做）。发版若要分两次，这两个操作可单独后置——它们是**新增**操作，不改旧四条的任何行为，所以拆分不需要回滚任何东西 |
| 质量档默认值 | 标准 / 精细 | 标准；精细只对密集文字与拆层推荐，避免默认变慢变贵 | 标准（面板默认项），精细留给用户按需选 |
| 旧 Vertex（`AQ.`）用户怎么办 | 保留只读 / 强制迁移 | 保留并明确提示，不删分支；NB3 在 `vertex` 下不出现在模型清单 | 保留：`describe().protocol` 判 `native` 在前，`AQ.` 探活走 `generateContent` + `maxOutputTokens:1`，不调 `/models`；保存时若模型与 Key 类型冲突直接提示（F12） |

---

## 10. 实施记录（滚动更新）

### 2026-12-11 · T1 + T2（已完成）

- `contract.OPERATIONS` 去掉 `generate`：旧面板发过来直接 `400 INVALID_OPERATION`，不静默改操作。
  `size` / `strength` 一并删，`n` 保留恒为 1 以兼容旧面板。
- `vertex.js` 按 host 分流：`generativelanguage` → `/v1beta/models/{id}:generateContent`，
  `aiplatform` → `/v1/publishers/google/models/{id}:generateContent`；版本段按端点补
  `/v1beta` 或 `/v1`（补错是 404 不是 401，最难猜）。
- 模型清单拆两份：native 含 NB3 且作默认，Vertex 不含 NB3（老用户不能被换成没权限的模型）。
- 验收：服务端 278 / 前端 169 全绿，9/9 真机项通过（13.2s 出图，`INVALID_OPERATION` 生效）。

### 2026-12-11 · T4 + T5 + T6（已完成）

**T4：遮罩素材准备**（`image-inspection.js`，`image-inspection.test.js`）

| 新增 | 作用 |
|---|---|
| `binaryMaskPng` | 抗锯齿灰边 → 纯黑白（阈值 128，与 `inspectImage` 同口径）；全黑报 `MASK_EMPTY`、尺寸不符报 `MASK_DIMENSIONS`，都在发付费请求之前 |
| `planMaskFrame` | 选区 + 30% 上下文取景；短边不足 512 先长框（长框比上采样清楚），画布本身不够才上采样且封顶 4 倍；超过 4.2MP 按 `sqrt` 降采样，比例不变 |
| `blendMaskRegion` | 用「膨胀 + 羽化」后的遮罩当权重做混合，遮罩外逐字节保留 |

**T5：`editMasked` 走 `imageMetadata`**（`vertex.js`）

- 新增 `MODEL_CAPS` / `capsFor()` 能力表（provider 与后续面板共用的唯一真值）。
- NB3 路径：两段 `inlineData`，分别标 `imageMetadata.referenceType = BASE_IMAGE / MASK`；
  **不传 `imageConfig`**（输出尺寸由底图决定，传 4K/8K 反而 400）、**不传 `seed`**（NB3 收到即 400）。
- 底图带透明区时用 `buildExpandInput` 边缘外推补成完全不透明——官方要求底图不得有透明像素，
  补出来的部分按遮罩贴回，不会落到成品上。
- 结果按遮罩羽化混合回画布；旧模型（`gemini-3.1-flash-image` / `gemini-3-pro-image`）保持裁剪重绘。
- 遮罩全黑不再悄悄退回整张重绘，而是明确报「选区里没有可编辑像素」。

**T6：`upscale` 走 `task=UPSCALE`**

- 请求体只有一张图：`imageConfig = { task: 'UPSCALE', imageSize: 2K|4K }`，
  **不带任何文本**（官方：非空 text part 直接 400）、不补画布、不传 `aspectRatio`。
- 结果不缩回画布尺寸；回图比例偏差 >0.5% 时按长边裁回原比例（裁掉模型多画的一条，不压扁画面）。
- 原图长边已达到所选档位时给明确 notice（官方：4K 输入 + 2K 档 = 缩到 2K）。
- 旧模型仍走「补画布 + 提示词重绘」那条路。

**真机验收（`.tmp-verify/accept-t56.js`，9/9，单次成本约 ¥0.68）**

| 项 | 结果 |
|---|---|
| 遮罩编辑 | 26.3s / 1024×1024 / 取景 512×512 |
| 遮罩外逐像素差（膨胀 6px 后） | **0.00**（旧链路是 4 灰度级的方框印子） |
| 遮罩内变化 | 明显改动面积 5.9%，峰值 149 |
| 放大 1024×768 → 2K | 12.1s / **2048×1536**（比例 1.333） |
| 放大保真 | 缩回原尺寸后 MAE **0.50/255**，小字 `fine print · 12pt` 原样 |

> 判据说明：遮罩内不能看「均值」——只插一盏灯时，灯只占遮罩面积的一小部分，
> 均值会被大片未动像素稀释。要看「明显改动的面积占比 + 峰值」。

### 2026-12-11 · T8 + T9 + T10（已完成）

**流程照铁律走：先规范 → 再骨架 → 最后代码。** `docs/ui-style-guide.md`（4.1 分段控件 /
参数行规则 / 页面结构图 / 模式责任表 / 放大段 / 设置页段 / 9.3 新增 v1.23 一行）与
`docs/ui-template/skeleton.html` 先落地，`hosts/{cep,uxp}/index.html` 随后照抄。

**面板（T8）**

| 改动 | 细节 |
|---|---|
| 删「生成」模式 | `.modes` 回到 `repeat(4,1fr)`；四格各两个字，280px 下每格约 66px，不换行 |
| 删 4 个参数 | `#count` / `#seed` / `#size` / `#strength`（前三者只服务已下线的文生图；`strength` 面板不再发，契约侧 `editWhole` 仍按 0.5 兜底） |
| 加「质量」档 | `#quality` = 快速 / 标准 / 精细 → `generationConfig.thinkingConfig.thinkingLevel` |
| 参数行条件化 | 质量仅 `edit` / `blend`，输出档位仅 `upscale`；一项都不可见时（`expand`）整块 `hidden` |
| 放大描述框整块隐藏 | `UPSCALE` 拒绝任何非空 text part，所以 `#prompt-head` + `#prompt` 一起 toggle；文案改「构图、文字与 LOGO 保持不变，只补纹理」 |
| 旧模式明确拒绝 | `panel.beginRun` 加模式白名单，`generate` 抛 `INVALID_MODE` 且走不到 `capture`（测试断言 `calls.length === 0`，不产生付费请求） |

**质量档是探出来的，不是猜的**（`.tmp-verify/probe-thinking*.js`，真 Key，一成功即停）

| 写法 | 结果 |
|---|---|
| `generationConfig.thinkingConfig.thinkingLevel = MINIMAL` | 200 / 8.7s / thoughts 316 |
| 同上 `MEDIUM` | 200 / 9.9s / thoughts 748 |
| 同上 `HIGH` | 200 / 14.4s / thoughts 2065 |
| `thinkingLevel = LOW` | **400** `Thinking level LOW is not supported for this model` |
| `generationConfig.thinkingLevel`（平铺） | **400** `Unknown name "thinkingLevel"` |

所以字段位置只有一种写法成立，且 `LOW` 是无效枚举——三档单调递增说明它不是假旋钮。
契约层只允许 `editMasked` / `editWhole` 带 `quality`：`upscale` 传了 `UNSUPPORTED_OPTION`
（UPSCALE 忽略思考等级），`expand` 同理（走 FLUX，没这个概念）；非法值 `INVALID_QUALITY`。
`caps.thinking=false` 的旧模型不发该字段，并在 `notice` 里说明「本次按默认质量出图」。

**设置页（T9）**

- 组名「生成渠道」→「**图像渠道**」；组标题右侧加 `#protocol-chip`，读服务端
  `describe().protocol` 的三值（`native` / `vertex` / `openai` → `Gemini API` / `Vertex AI` /
  `兼容中转`），面板不自己猜；未知协议干脆不显示。
- 删「文生图渠道」路由下拉、尺寸模式 `#openai-size-mode`、FLUX 文生图模型 `#bfl-model`。
- FLUX 只剩扩图：字段顺序改为 Key → 地址 → 提示（「只用于扩图，走参数化的 expand 端点，
  没有模型可选」）→ 显示名称；顶部渠道行显示「FLUX · 扩图端点」，不再编一个没被用到的模型名。
- **顺带修了一处历史错误**：`channel-store.describe()` 原先让 `generativelanguage` 落到
  `vertex` 分支（两者共用的地址判定顺序写反），界面写「Vertex」、实际打 Gemini API。
  现在先判 native，并用一条测试钉住三种地址的返回值。

**T10：`preview/live.html` 也跟着对齐**（parity 断言会查 id 覆盖）

模式行去「生成」、补 `#prompt-head`、参数行改 `#param-row` + `#quality` + `#upscale-tier`、
设置页改名并加 `#protocol-chip`；mock 侧一并收敛：`routes` 去 `generate`、
`gemini.protocol='native'`、`hasOrigin` 恒 true、`channel.json` 假数据版本号写 3。
`?gen=bfl` 这个演示参数随路由下拉一起删除。

**门禁（全绿）**

| 命令 | 结果 |
|---|---|
| `npm run sync` + `npm run verify` | 5 个共享文件字节一致；前端 **171/171**；CEP/UXP/服务端打包检查通过 |
| `cd service && npm test` | **301/301**（新增 4 条：quality 契约 1、thinkingConfig 落位 1、旧模型 notice 1、protocol 三值 1） |
| 280px 定宽探针 | 见下表 |

| 宽度 / 状态 | 模式行 | 参数行 | 质量 | 档位 | 描述框 | 溢出 |
|---|---|---|---|---|---|---|
| 280 `edit` | 4 格 · 42px（一行） | 53px | on | off | on | `panelScroll == clientWidth == 280`，`over=none` |
| 280 `blend` | 4 格 · 42px | 53px | on | off | on | 同上 |
| 280 `expand` | 4 格 · 42px | **collapsed** | off | off | on | 同上 |
| 280 `upscale` | 4 格 · 42px | 53px | off | on | **off** | 同上 |
| 280 / 320 / 380 / 492 设置页 | 4 格 · 42px | — | — | — | — | 全部无溢出 |

截图存 `.workbuddy/verify/t8-{edit,upscale,settings,settings-bfl}-280.png`。

> 探针踩坑：`class="hidden"` 与 `hidden` 属性是两回事。第一版探针读 `el.hidden`，
> 每一格都报「on」（包括本该隐藏的扩图质量档和放大描述框），看起来像全绿——实际没验。
> 判可见必须用 `!classList.contains('hidden') && height > 0`。

### 2026-12-11 · T7 + T3 收尾（已完成）

**T7：成本按输出档位计价**

改之前 NB3 不在 `PER_IMAGE_USD` 里，落到 `CHANNEL_DEFAULT_USD.openai = $0.039`（1K 价），
于是 4K 放大也报「约 ¥0.26」——比实际少报近 3 倍。用户是拿这一行判断「这一下花多少钱」的，
少报比不报更坏。

| 档位 | 单价（USD） | 文案 |
|---|---|---|
| 1K | 0.0343 | 约 ¥0.23 |
| 2K | 0.0507 | 约 ¥0.34 |
| 4K | 0.1133 | 约 ¥0.76 |

- `cost.js` 新增 `TIER_USD`（按模型 + 档位），`perImageUsd(channel, model, tier)` 先查它再做前缀匹配；
  档位大小写不敏感，**没报档位一律按 1K 兜底**（兜底不是推断：宁可按最低档说，也不要凭字面猜 4K
  把默认预期抬成「每次都很贵」）。
- `vertex.js` 六个 `cost` 上报点全部补 `tier`，且都是**这次真正请求的那一档**：
  直通放大报用户选的 `job.tier`；扩图/选区编辑/整图重绘报 `imageSize || sizeTierFor(padded)`，
  与 `buildBody` 里 `imageConfig.imageSize` 同一个表达式；遮罩编辑不传 imageConfig，报画布自身的档位。
- 旧模型（NB2 / NB Pro）不受影响：单一价 $0.039，传 4K 也还是 ¥0.26（官方就是这个价）。

**T3：配置升到 v3，对外视图不再回 generate / sizeMode**

- `CONFIG_VERSION` 2 → 3；`migrate()` 现在只做「搬 gemini/bfl 两块、丢掉 aliyun、删 generate」。
  迁移结果照旧**写回磁盘**（真机验过：v2 的 `generate: 'bfl'` 从文件里消失）。
- `describe()` 的 `routes` 只剩四条固定路由，不再回 `generate`；`gemini.sizeMode` 不再外露。
- `routeFor()` 删掉 `saved.generate` 兜底，未登记的操作**直接报 `INVALID_OPERATION`**
  （以前会猜一个渠道，猜错就是静默送错渠道还照常扣费）。

> **为什么 `gemini.sizeMode` 与 `bfl.model` 只从 describe 里拿掉、不删配置字段**：
> 它们仍有内部消费方——`openai-compat` 的输出尺寸拼装读 `sizeMode`（像素/档位两种拼法），
> BFL 探针把 `model` 当「用户填的模型名」回显。删字段要连带改那条路径，属 T1b 范围，
> 顺手删会静默改变中转站用户的尺寸行为。配置里留着、对外不暴露，是当前唯一安全的形状。
> `GATED_ROUTES`（只有 `generate`）随之整体删除。

**验收**

| 项 | 结果 |
|---|---|
| `cd service && npm test` | **310/310**（新增 10 条：cost 4、vertex 2、channel-store 4） |
| `npm run sync && npm run verify` | 前端 171/171；5 个共享文件字节一致；打包检查通过 |
| 真实 `cost.describe` 输出 | 1K ¥0.23 / 2K ¥0.34 / 4K ¥0.76 / 无档位 ¥0.23 / 旧模型 4K ¥0.26 |
| 真实 v2 配置迁移 | `describe().version = 3`，`routes` 四条，`sizeMode` 不外露，磁盘上 `generate` 消失 |
| `resolve('generate')` | `INVALID_OPERATION：这个操作没有对应渠道：generate` |

**仍未做**：~~T1b~~ → 见下一节（已完成）；~~T12 Wave 2~~ → 见「T12 / Wave 2」（已完成）。

### 2026-12-11 · T1b（已完成）：清掉不可达的 `generate`，先把 `sizeMode` 变成推导值

顺序是先清 `sizeMode` 再删机器——`sizeMode` 是 `openai-compat` 尺寸拼装唯一还在读的生成期配置，
不先给它找到替代真值，删 `generate` 就会顺手把中转站用户的尺寸行为改掉。

**`sizeMode`：从「派生值」改成「推导值」**

它从来不是用户选项，而是旧面板「选中模型时顺手写进配置」的产物（`channel-view.js` 的 `MODELS`
每项自带 `sizeMode`）。现在由模型推导，唯一真值一个函数：

```js
const TIER_SIZED_MODEL = /nano-banana|^gemini-[\w.-]*-image/i;
function sizeModeFor(model, override) {
  const forced = String(override || '').trim().toLowerCase();
  if (forced === 'tier' || forced === 'pixels') return forced;
  return TIER_SIZED_MODEL.test(String(model || '').trim()) ? 'tier' : 'pixels';
}
```

`STUDIO_SIZE_MODE` 保留为逃生口（自建中转能按需强指）。`channel.json` 升到 **v4**，`migrate` 只做一件事：

```js
next.gemini = { ...gemini };
delete next.gemini.sizeMode;   // 必须先克隆：直接改 data 会污染调用方与 v1 的 openai 块
```

**BFL 只剩两个固定端点**

`/v1/{model}` 文生图端点、`TEXT_MODELS`、`DEFAULT_TEXT_MODEL`、`parseRequestedSize`、
`TEXT_SIZE_LIMITS`、`assertTextSize`、`modelFromBaseUrl`、返回值里的 `model` 全部删除。
`listModels()` 改成回 `[]`——如实表达「FLUX 不给模型列表」，比让调用方去判 `undefined` 省事。
`channel-probe` 不再编一个默认模型名，只回显用户填过的值（可能为空）。

**openai-compat**：删 `sendGeneration` / `isGenerate` / `requestedSize`；`decodeCapture` 去掉
`job.image ?` 三元（契约保证每个操作都有底图，四条操作都以底图为前提）。

**测试是「改挂」不是「删」**：28 条依赖里只有 5 条真在验文生图逻辑（bfl 4 + openai 1），
其余 23 条验的是传输层、错误归因、轮询、下载、尺寸降级——它们与操作无关。做法是统一底座
（`editJob()` / `rawCapture(await solid(512,512,'#fff'))`）把它们改挂到 `editWhole`，
既保住覆盖面又删掉不可达代码。

| 项 | 结果 |
|---|---|
| `cd service && npm test` | 全绿（bfl 24、openai-compat 41、channel-store 36） |
| 新增的三条口径测试 | 尺寸拼法不再存盘 / 跟着模型走（`gemini-nano-banana-3`、`nano-banana-pro`、`gemini-3.1-flash-image` → tier，`gpt-image-2.6-flare` → pixels）/ `STUDIO_SIZE_MODE` 可覆盖 |

### 2026-12-11 · T12 / Wave 2（已完成）：抠图 + 拆层 + `applyLayers`

**契约**（`contract.js`）：`OPERATIONS` 六条；`tier` 收紧为只属 `upscale`；`layers` 只属 `decompose`
（`INVALID_LAYERS`，3~6，默认 4，字符串也收）；cutout/decompose 拒绝选区、倍率、幅度。
`cutout` 留空提示词时用 `DEFAULT_CUTOUT_PROMPT`（写成目标状态「选区只剩背景、主体保留」，
不写删除动作——无 mask 的模型不执行删除，它只重画）。

**provider（`vertex.js`）**：抠图 = `imageConfig.background='TRANSPARENT'`，真机验过返回**真 alpha**
（透明像素 95.8%），不是白底抠图；`caps.transparent=false` 的旧模型明确 `UNSUPPORTED_OPERATION`。
拆层 = N 次**串行** `generateContent`（`candidateCount` 帮不上：候选是同一层的变体），
`cost.imageCount = total` 实现按张计费。多结果链路：`poll` 回 `vertex-inline:{id}/{index}`，
`download` 正则解析序号，**多图任务不能在第一张下载后删缓存**（否则第二张就报结果失效）。

**桥**：`bridge.jsx` 新增 `Studio.applyLayers`（逐个 `app.open` → 校验尺寸 ±2px →
`duplicate(target, PLACEATBEGINNING)` → 命名带序号；失败逆序 `remove()` 已建层 + 回退历史）；
`host.js` 的 `scriptCall` 白名单加 `applyLayers`；UXP 侧 `photoshop-host.js` 用**一个** `executeAsModal`
建完 N 层、失败逆序 `delete()`。粒度要求是「一次撤销即可还原」，不是逐张贴回。

**面板**：`.modes` → `repeat(6,1fr)`，`.mode` 字号 12.5 → 12px；新增 `#layers-row`（仅分层）、
`#cutout-note` / `#decompose-note`。抠图与分层**必须在 `!capture.mask` 之前分流**
（否则「没有遮罩」被当成扩图，按 FLUX 计费——放大当初踩过同一个坑）。
`accept()` 拆层走一次 `host.applyLayers`；宿主没有它（安装目录是源码副本、不跟 `sync`）时
抛 `HOST_TOO_OLD` 明确拒绝，**不悄悄只贴第一层**。

| 项 | 结果 |
|---|---|
| `cd service && npm test` | **315/315**（contract +3、vertex +3、e2e +1、channel-store +3、bfl 24、openai 41） |
| `npm run verify` | 前端 **182/182**（bridge-logic +3、photoshop-host +2、panel CEP +4 / UXP +2）+ 5 个共享文件字节一致 + 打包检查通过 |
| 280px 定宽探针（`.workbuddy/verify/probe-modes.html`） | `.modes` 内宽 250 → 六格**每格 39px、单行不换行**，`docScroll == clientWidth == 280`；`repeat(7,1fr)` 时每格 33px（余量 5px）；分层「层数」下拉 252px 文案完整 |
| 参数行逐模式实测 | 编辑/溶图 → 质量；放大 → 输出档位 + upscale-note；分层 → 层数 + decompose-note；**扩图与抠图整块收起** |
| 截图 | `.workbuddy/verify/v124-{edit,cutout,decompose}-280.png` |

**仍未验证**：本机没有 Photoshop 2024+，UXP 侧只能靠测试与 headless 渲染；
CEP 安装目录（`%APPDATA%\Adobe\CEP\extensions\org.studio.aiimg`）是源码副本，
本轮改了 `bridge.jsx` / `host.js` / `main.js`，**需要手动复制并重开面板**才算真机生效。

---


## 11. 进度总览（2026-12-11 15:35）

**结论：代码、测试、文档、打包、CEP 安装全部完成。剩真机验收 3 条（P1–P3）+ UXP 真机（P4），
而这三条有一个前置条件：当前配的模型不是 NB3。**

| 层 | 完成度 | 证据 |
|---|---|---|
| 服务端契约 / 渠道 / provider / 成本 | ✅ 100% | `cd service && npm test` → **316/316**；六条操作、`FIXED_ROUTES` 六条、`describe().routes` 六条、`channel.json` v4 |
| 前端面板 / 桥 / 左右端一致 | ✅ 100% | `npm run verify` → 前端 **182/182** + 5 个共享文件字节一致 |
| 规范与文档（本文件、UI 规范、README、能力文档、安装包说明） | ✅ 100% | `ui-guard` 骨架 id 检查通过；README / `capabilities.md` / `release/bundle/README.txt` 按 v1.24 重写 |
| 打包（CEP / UXP）与安装 | ✅ 100% | 两个包各含全部共享模块；`verify-packages` 新增「引用对账」后通过；CEP 安装目录 15 个文件与包逐字节一致 |
| 版本号 | ✅ 1.24.0 | `package.json` ×2、CEP `ExtensionBundleVersion`、UXP `manifest.json` 四处统一 |
| 真机验收（F1–F16） | ⏳ 13/16 | 见 §7.2 状态列 |

### 11.1 剩下没做的

**A. 只能真机验（4 条）——其中三条被同一个前置条件卡住**

| # | 事项 | 卡在哪 |
|---|---|---|
| P1 | F8：4K 放大前的成本提示（约 ¥0.76）+ 二次确认，拒绝时不发请求 | 要真 Key 跑一次 4K |
| P2 | F14：分层 3 / 4 / 6 层各一次——一次铺 N 层、带序号、**一次撤销**全还原、成本按张数报 | 要真 PS 验 `applyLayers` 的历史粒度 |
| P3 | F13 后半：抠图结果的透明底**真的贴回** PS | 服务端 alpha 已验（95.8%），`duplicate` 对透明层的处理未验 |
| P4 | UXP 侧 `applyLayers` 与透明图层贴回 | 本机无 PS 2024+；发版说明必须写清 |

**前置条件：先把模型切成 `gemini-nano-banana-3`。** 当前 `channel.json` 里是
`gemini-3.1-flash-image`，它在这张表里属于「旧模型」：

| 模型 | mask | upscale | transparent | thinking |
|---|---|---|---|---|
| `gemini-nano-banana-3` | ✅ | ✅ | ✅ | ✅ |
| `gemini-3.1-flash-image` | ❌ | ❌ | ❌ | ❌ |
| `gemini-3-pro-image` | ❌ | ❌ | ❌ | ❌ |

所以在现配置下：**抠图与分层会被 `UNSUPPORTED_OPERATION` 直接拒**（`caps.transparent=false`），
**放大不会走 `task=UPSCALE`**（退到重绘兜底），**质量档发了也不生效**（只回一条 notice）。
这不是本轮代码的问题，是配置漂移——F6 / F7 当初真机通过时用的就是 NB3。

**B. 已完成的发版收尾（原 P5–P7，本轮做完）**

| # | 事项 | 结果 |
|---|---|---|
| P5 | 同步 CEP 安装目录 | ✅ 备份在 `.workbuddy/backup/cep-install-20261211-152625`（349K），随后复制新包；安装目录 15 个文件与 `dist/cep` **逐字节一致**，`service-path.json` 原样保留（指向 `C:\Program Files\nodejs\node.exe`） |
| P6 | 重建 `dist/` | ✅ `build:cep` + `build:uxp`；`dist/service` 未重建（发版才需要，`verify-packages` 用的是既有产物） |
| P7 | 版本号 | ✅ 四处统一 `1.24.0` |

**C. 明确不做（本轮结论）**

- 文生图（B1 已删）、百炼渠道（2026-11-18 整体移除）。
- 候选数量 / 随机种子 / 尺寸模式 / `sizeMode`（v1.22–v1.24 陆续删净，均无用户入口）。
- 批处理、队列持久化、本地模型、自动挑图 —— 见 `docs/capabilities.md` §6。
- §7.4 的 P50 / P95 三行：上线后第一周才有数据。
- **不按能力表在面板上禁用模式**：`gemini-3.1-flash-image` 下点抠图仍会发一次请求、由服务端拒绝。
  本地拦更省钱，但那要做「面板读 caps 表」的第二份规则，本轮不做（记在这里，不是忘了）。

### 11.2 本轮修掉的四个真 bug

前两个不是文档问题，是**打包/视图层真的缺东西**，而且都靠「碰巧」没在用户面前炸；
后两个是**第一次真机跑分层时当场炸出来的**——也就是说假 PS 环境骗过了 184 条自动化测试。

**① `build-cep.ps1` / `build-uxp.ps1` 的清单漏了三个共享模块**

`theme.js` / `blend-presets.js` / `compare-view.js` 既不在 CEP 的 `$files` 里，也不在 UXP 的，
而 `verify-packages.ps1` 的检查清单同样漏了它们——**打包和校验两边一起漏，于是"打包后跑一遍
verify"永远绿**。之所以没当场报错，是因为安装目录里躺着更早手工复制的旧副本在顶。

- CEP 表现会更糟：`index.html` 里 `<script src="js/theme.js">` 404 是**静默**的，面板只是不换肤、
  对比滑块消失，不报错（Chromium 61 对缺失脚本不弹错）。UXP 因为是 `require('./theme')`，
  会直接抛「Cannot find module」，反而好发现。
- 修法不是补三行清单，而是**让校验从引用反推**：`verify-packages.ps1` 现在解析 CEP
  `index.html` 的 `<script src>`、UXP `main.js` 的 `require('./…')`，逐个对账包内是否真存在。
  已验证它不是假绿：临时移走 `dist/cep/.../js/theme.js` 后立刻红
  （`CEP index.html 引用了包里不存在的脚本：js/theme.js`）。

**② `describe().routes` 手抄四条，T12 加了操作却漏了视图**

`FIXED_ROUTES` 加了 `cutout` / `decompose`，但 `channel-store.js` 里 `describe()` 的返回视图
仍写死四条，注释还写着「只有四条」。面板那句 `routes[key] === 'bfl' ? 'bfl' : 'gemini'`
**缺键时默认 gemini**，而这两条本来就走 Gemini——所以显示是对的，纯属运气。
`channel-store.test.js` 当时还断言「routes 恰好四键」，等于把漏洞写进了测试。

- 改成从 `FIXED_ROUTES` 派生，一处真值；顺手把 `OPERATIONS` 从 `contract.js` 导出。
- 新增守卫：`describe().routes` 的键集合必须 `deepEqual` `contract.OPERATIONS`。
  以后加操作忘了改视图，这条直接红。
- 面板兜底对象补到六条（真值仍在服务端）。

**③ 分层贴回：`duplicate` 之前把目标文档切回前台，PS 直接拒绝**

真机报错原文：**「您只能从最前面的文档复制图层。」** 一层都没铺上。
原因是 `applyLayers` 里写了：

```js
app.activeDocument = target;                                   // ← 把前台切走了
var layer = sourceLayer.duplicate(target, ElementPlacement.PLACEATBEGINNING);
```

PS 的跨文档复制图层**只认「最前面的文档」当来源**（和 `activeHistoryState` 同一条规矩，
`apply` 里早就为此写过注释）。源文档是 `app.open` 刚打开的，本来就是前台，直接
`duplicate(target, …)` 就够；切回 target 的时机必须挪到 `source.close()` 之后。

- **假 PS 环境骗过了测试**：`layersBridge()` 里 `duplicate` 不检查前台，所以「先切前台」这种
  写法在 184 条自动化里全绿。现在假对象补上同一条规则（非前台直接抛同一句中文），
  并新增一条用例钉住「每次复制时来源文档仍是前台」。
- 红绿验证过：把旧那行注回去，两条用例立刻变红，报错文案与真机完全一致。

**④ 结果属于另一个文档时，提示指向了错的东西**

用户在 2048×2048 的文档出图，切到 1200×1200 的文档点应用，看到的是
「文档在等待期间被关闭或改变了尺寸」——他会去量画布，而真正的问题是「这不是那个文档」。
现在拆成两句：

- 文档 id 不同 → 「这批结果属于另一个文档，请回到生成它的那个文档再点应用。」
- 同一文档但画布尺寸变了 → 「画布尺寸在等待期间变了（改过画布大小或裁切过），结果没法对齐，请重新生成。」

**⑤（顺手改的 UI）分层不再给每张卡配「应用」**

用户的问题就是「点第 3 张是不是只贴第 3 层」——说明按钮在撒谎：`accept()` 在 `decompose`
分支里根本不看索引，点哪张都是 N 层一起铺。改成卡片底部按钮在分层模式隐藏，
结果区下方一个整宽 `#apply-all-btn`，文案「应用全部 4 层」跟着张数走。
规范 §5 / §5.1 与骨架同步改（流程仍是「规范 → 骨架 → 代码」）。

### 11.3 真机三条的操作顺序（前置条件已写在前面）
1. 设置页把模型切成 `gemini-nano-banana-3`（当前是 `gemini-3.1-flash-image`，不支持抠图/放大/透明底）。
2. 关掉 Photoshop 再打开（CEP 面板会重新加载 `main.js`，`applyLayers` 才在。
   只关面板不关 PS 有时会用到缓存的旧脚本）。
3. **P2 分层**：切「分层」，层数选 3，生成 → 点应用。预期：一次出现 3 个
   `AI 图像工坊 分层 1..3` 图层，原图层不动，`Ctrl+Z` **一次**全部消失。
   再跑 4 层、6 层各一次。
4. **P3 抠图**：切「抠图」，生成 → 应用。预期：新层背景透明（棋盘格），主体边缘无白边；
   关掉下面所有图层看是否真透。
5. **P1 4K**：切「放大」选 4K，预期先弹成本提示（约 ¥0.76）并要二次确认；点「取消」时
   服务日志里**不应出现新任务**。
6. 三条都过就把 §7.2 的 F8 / F13 / F14 改成 ✅，真机计数 13/16 → 16/16。
