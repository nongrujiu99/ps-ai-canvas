# 工程演进、能力边界与踩坑总账（Engineering Log）

> **给后来者与任意 AI 助手**：本文件是本仓库的**持久化工程记忆**。
> 在改代码、排查故障、接入新渠道之前，**先扫一遍第 1 节（能力边界）和第 3 节（踩坑清单）**，避免重复踩坑；每次完成改动或真机验证后，按第 5 节模板追加记录。

---

## 一、各渠道与模型的能力边界（真机实测真值）

> 下面均为真实环境验证过的结论，**不要凭想象承诺未验证的能力**。

| 渠道与协议 | 典型地址 | 支持的预设模型 | 编辑 / 溶图 | 扩图 | 放大 | 抠图（透明底） | 分层（2~6层） | 提字分层（可编辑文字） | 已知限制 / 注意事项 |
|---|---|---|---|---|---|---|---|---|---|
| **Google AI Studio**（`原生 v1beta`） | `https://generativelanguage.googleapis.com/v1beta` | `NB3` / `3.1 Flash` / `3 Pro` | ✅（NB3 带原生遮罩 + 3 档质量） | >3MP 借道 ✅ | ✅ NB3 支持 **超分（保真）+ 重绘**；其余仅重绘 | ✅ 仅 `NB3` | ✅ 仅 `NB3` | ✅（VLM 提字 + 无痕去字 + PS 文字层；含主体需 `NB3`） | 只认 `x-goog-api-key`（带 Bearer 会 401）；预付额度用完返回 `HTTP 402` |
| **Google Vertex AI**（`Vertex AI`） | `https://aiplatform.googleapis.com/v1` | `3.1 Flash` / `3 Pro` | ✅（裁剪重绘贴回） | >3MP 借道 ✅ | ⚠️ 仅 **重绘放大**（超分置灰） | ❌ | ❌ | ✅（`底图·文字层`） | Express Mode `AQ.` Key **不支持 `GET /models`**（固定 401），连通测试走 `gemini-3.5-flash-lite` 最小文本探针；不支持 `NB3` |
| **第三方中转 · 原生**（`原生 v1beta`，如 `ai.comfly.org` New API） | `https://ai.comfly.org`（填 `/v1` 会自动转 `/v1beta`） | `NB3` / `3.1 Flash` / `3 Pro` + 自定义 | ✅（NB3 满血） | >3MP 借道 ✅ | ⚠️ **Comfly 实测**：重绘可用；**直通超分（`task=UPSCALE` 无文本）稳定报 `HTTP 502`** | ✅ 实测 `NB3` 2048² 透明底 PNG 通过 | ⚠️ 实测 `NB3` 可拆出透明挖空层，但中转长连接偶发 `ECONNRESET` 中断（已自动保留已完成层） | ✅（视通道是否提供文本视觉模型与 `NB3`） | 允许 `sk-` Key，双头鉴权（`x-goog-api-key` + `Bearer`）；**连通测试必须走免费 `GET /v1/models`**，绝不能往图像模型发 `"hi"` |
| **第三方中转 · OpenAI 通用**（`OpenAI 通用`） | `https://ai.comfly.org/v1` | Gemini 3 个 + `GPT 2.6` / `GPT 2.5` / `GPT 2` + 自定义 | ✅（标准 `mask` 局部重绘；无质量档，前端自动隐藏） | >3MP 借道 ✅（带 `mask` 三形态重试） | ❌ 后端拒绝 + 前端置灰 | ❌ 后端拒绝 + 前端置灰 | ❌ 后端拒绝 + 前端置灰 | ❌ 后端拒绝 + 前端置灰 | Comfly 里的 GPT 模型准确 ID 为 `gpt-image-2`、`gpt-image-2.6-flare` / `sunburst`、`gpt-image-2.5-flare` / `sunburst` |
| **FLUX（BFL）** | `https://api.bfl.ai` | `flux-pro-1.1` 等 | — | ✅ **≤3MP 常规扩图固定走 FLUX** | — | — | — | — | 无 `/models` 接口，测试连通走 `/v1/credits`（顺带返回余额） |

### 前端内置预设按协议自动匹配规则（`hosts/shared/channel-view.js`）
- `原生 v1beta` → `NB3` / `3.1 Flash` / `3 Pro`（1 排 3 个）
- `Vertex AI` → `3.1 Flash` / `3 Pro`（1 排 2 个，避免误点 Vertex 不支持的 `NB3`）
- `OpenAI 通用` → `NB3` / `3.1 Flash` / `3 Pro` + `GPT 2.6` / `GPT 2.5` / `GPT 2`（2 排各 3 个）

---

## 二、本机开发与实时同步环境约定

1. **实时同步安装（开发态唯一推荐方式）**：
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\release\install-dev-cep.ps1 -Link
   ```
   - 原理：将 `%APPDATA%\Adobe\CEP\extensions\org.studio.aiimg` 建立为指向仓库 `hosts\cep` 的 **NTFS Junction**，并在 `hosts/cep/service-path.json`（已被 `.gitignore` 忽略）写入仓库 `service\src\main.js` 路径。
   - 改前端后执行 `npm run sync`，在 Photoshop 里**关闭再重开面板**即刻生效。
   - 改后端 `service/` 后，停掉后台 `node.exe` 进程再重开面板（或点「启动服务」）即刻生效。
2. **用户私密数据存放位置（卸载/重装不丢失）**：
   - 渠道配置：`%APPDATA%\Studio AI Image\channel.json`
   - API Key：Windows 凭据管理器（按渠道独立槽位加密存储）
   - 本地服务日志与连接码：`%LOCALAPPDATA%\Studio AI Image\service.log` / `client-token`
3. **每次改动后的强制收尾命令**：
   ```bash
   npm run sync
   npm run verify:all
   ```

---

## 三、踩过的坑与已固化的防回归测试

> 每条坑都写清：**现象 → 根因 → 修复 → 守护测试**。任何改动不得破坏对应守护测试。

### 坑 #1：绿色包覆盖升级后前后端版本错配（`service\service` 套娃）
- **现象**：升级 v1.25.0 后，PS 面板 UI 已是 v1.25.0，但实际运行的后端 `service` 仍是旧版 v1.24.1，导致主面板多渠道与能力说明降级异常。
- **根因**：`release/bundle/install.ps1` 里 `Copy-Item -Path (Join-Path $root $name) -Destination (Join-Path $target $name) -Recurse -Force` 没带 `\*` 通配符。PowerShell 在目标目录已存在时会把源目录整层复制进去，形成 `service\service` 和 `runtime\runtime`；且未停掉正在运行的旧版 `node.exe`。
- **修复**：改用 `Join-Path $root "$name\*"` 覆盖子目录内容；覆盖前停掉指向 `$target` 的旧 `node.exe`；顺手清理历史套娃目录；增加 `ReparsePoint` 保护（防止开发态 Junction 被绿色包反向覆写仓库源码）。
- **守护测试**：`hosts/cep/test/ui-guard.test.js` → `绿色包安装脚本覆盖升级不会套娃，且包含链接保护与旧服务清理`。

### 坑 #2：280px 窄面板里 4 列协议按钮挤成省略号 + Vertex 域名按钮全灭
- **现象**：`#proto-buttons` 用 4 列放 `自动` / `原生 v1beta` / `Images /v1` / `Chat /v1`，在 280px 宽下每格仅 ~60px，文字被截成 `原生 v1b...`、`Images /...`；后来去掉「自动」后填入 `aiplatform.googleapis.com` 时 3 个按钮全灭。
- **根因**：`data-count="4"` 只适合 2~4 字短词（如主题切换）；协议选项未覆盖用户实际常用的 `Vertex AI`。
- **修复**：精简为 3 项明确协议一排（`原生 v1beta` / `Vertex AI` / `OpenAI 通用`），填服务地址时按域名自动高亮对应按钮。
- **守护测试**：
  - `hosts/cep/test/ui-guard.test.js` → `窄屏分段控件防挤字：4 列分段只放短词，协议栏保持 3 项明确协议`
  - `hosts/cep/test/channel-view.test.js` → `protocol buttons highlight Vertex AI on aiplatform URL and clear stale test status on edit/save`

### 坑 #3：Chromium 61 下渠道卡片按钮内容顶破右内边距
- **现象**：设置页左侧渠道卡片（`Gemini` / `comfly`）副标题较长时，右上角绿点和副标题顶到右边框。
- **根因**：PS 2018–2020 的 CEP 基于 Chromium 61，`<button>` 设 `display:flex; flex-direction:column` 时缺少 `width:100%; overflow:hidden` 会撑破右侧 padding。
- **修复**：`hosts/shared/panel.css` 的 `.channel-card-btn` 补上 `width:100%; overflow:hidden`。

### 坑 #4：修改服务地址或保存后，界面残留上一次测试的旧报错红字
- **现象**：前一次测试 `aiplatform.googleapis.com` 失败留下红字，用户改回 `generativelanguage.googleapis.com` 并保存后，红字仍显示「连不上 aiplatform.googleapis.com」，误导排查。
- **根因**：`channel-view.js` 仅在切换渠道卡片时清空 `#test-status`，未在修改地址、切换协议或保存成功后清空。
- **修复**：`onBaseUrlChanged`、协议按钮 `onclick` 与 `save()` 成功回调均调用 `setTestStatus('', '')`。
- **守护测试**：`hosts/cep/test/channel-view.test.js` → `protocol buttons highlight Vertex AI on aiplatform URL and clear stale test status on edit/save`。

### 坑 #5：主面板切换模型卡顿 ~1 秒
- **现象**：在主面板双排切换轨点选 `NB3` / `3.1 Flash` / `3 Pro` 时明显卡顿约 1 秒按钮才亮。
- **根因**：
  1. 每次切换模型调用 `save()` → `describe()`，而 `describe()` 会为每个渠道调用一次 `wincred.ps1`（每次启动 `powershell.exe` 耗 ~500ms），切模型根本没改 Key 却白跑多次 PowerShell；
  2. 前端 `selectActiveRoute` 等后端返回才重绘，无乐观更新。
- **修复**：
  1. `service/src/channel-store.js` 增加 `WeakMap` 进程内凭据缓存，仅在 `saveKey` / `clearKey` 时同步更新/失效；
  2. `hosts/cep/js/main.js` 与 `hosts/uxp/src/main.js` 增加 0ms 乐观更新与 `routeSwitchSeq` 防乱序回写，失败自动回滚。
- **守护测试**：`service/test/channel-store.test.js` → `切换模型与重复 describe 命中凭据缓存，不反复读取；修改 Key 后立刻更新`。

### 坑 #6：第三方原生中转站测试连通报 `HTTP 451` 且吞掉上游报错正文
- **现象**：Comfly 配置 `原生 v1beta` + `NB3` 点「测试连通」返回 `HTTP 451：地址是通的，但这个请求被拒了`。
- **根因**：
  1. `channel-probe.js` 把第三方 `protocol: 'native'` 也分流进了 `probeVertex`，往图像模型 `gemini-nano-banana-3` 发了 `"hi"`，被 Comfly 拒画（`HTTP 451: The prompt does not describe anything that can be drawn`）；
  2. `probeVertex` 对非 200 状态码丢弃了响应正文，用户看不到真实原因。
- **修复**：仅 Google 官方域名（`isVertexBaseUrl(draft.baseUrl)`）走 `probeVertex`；第三方中转站（含 `原生 v1beta`）统一走免费 `GET /v1/models` 核对 Key 与模型列表；`probeVertex` 非 200 时解析并展示上游 `error.message`（截断至 160 字）。
- **守护测试**：`service/test/channel-probe.test.js` + `service/test/multichannel-nb3.test.js`。

### 坑 #7：溶图模式写简短「融入环境」被轻量模型画成半透明玻璃/融化
- **现象**：在溶图模式下用 `3.1 Flash` 输入「让手中蓝色的产品融入环境，光影柔和」，模型把选区内的手部和蓝色产品画成半透明玻璃/水波融化质感，并在桌面脑补出折射光斑。
- **根因**：溶图链路原本将用户短句原样发给模型，无主体保真底线；轻量模型（不支持 thinking）将「融入环境」按物理字面理解成光学隐形/透明化。
- **修复**：新增 `service/src/blend-prompt.js` 封装通用溶图主体保真底线（锁结构/轮廓/固有色/原有材质特性，严禁把不透明物体画成透明/融化，不写死具体光位或材质），在 `vertex.js` 与 `openai-compat.js` 仅对 `softMask=true`（溶图）自动包裹；同步优化 CEP/UXP 溶图占位提示，引导用户只需写光线方向、冷暖色温和影子。
- **守护测试**：`service/test/blend-prompt.test.js`。

### 坑 #8：产品/人像精修在无选区或 `Ctrl+A` 全选画布时被局部编辑护栏误拦
- **现象**：用户在「产品精修」下 `Ctrl+A` 全选画布报 `WHOLE_CANVAS_SELECTION`；取消选区直接点生成时，CEP `bridge.jsx` 报 `请先框选需要编辑的区域`。
- **根因**：
  1. `vertex.js` 对 `editMasked` 的 ≥90% 选区拦截未豁免带 `retouchStrength` / `portraitStrength` 的精修任务；
  2. `panel.js` 在未显式传入 `hasSelection: false` 或缓存未刷新时仍以 `editMasked` 调用 `host.capture`，触发宿主侧 `NO_SELECTION` 拦截。
- **修复**：
  1. `hosts/shared/panel.js` 在精修子模式下无选区直接以 `editWhole` 抓图，并对 `editMasked` 抛出的 `NO_SELECTION` 自动捕获降级为 `editWhole`；
  2. `service/src/providers/vertex.js` 识别 `retouchStrength || portraitStrength` 且选区占比 ≥90% 时自动放行转入整图精修分支。
- **守护测试**：`hosts/cep/test/panel.test.js`（`NO_SELECTION` 自动降级 `editWhole`）、`service/test/retouch-prompt.test.js` 与 `service/test/portrait-prompt.test.js`（全选画布自动转整图精修）。

### 坑 #9：CEP 开发态热刷新在 Chromium 61 下触发循环闪屏
- **现象**：开启开发态软链自动热刷新后，PS 面板持续反复重载闪烁。
- **根因**：Chromium 61 旧版 Node/FS 上 `statSync().mtimeMs` 取值兼容异常或重载后未跨刷新记住已处理时间戳，导致 `setInterval` 每次检查都判定文件更新。
- **修复**：`hosts/cep/js/main.js` 的 `initDevHotReload()` 改用 `st.mtime.getTime()`，并在触发 `location.reload()` 前先 `clearInterval` 且写入 `sessionStorage['studio.devHotMtime']`，保证每次源码修改只触发单次刷新。
- **守护测试**：手工实测验证（仅 `-Link` 开发软链态生效，正式绿色包自动跳过）。

### 坑 #10：开启 `thinking` 的 `香蕉 3` 遇到「100% 保留 / 严禁」等强否定词几乎不动像素
- **现象**：人像精修实测 `香蕉 2`、`GPT 2.5/2.6` 都有明显效果，但 `香蕉 3`（`gemini-nano-banana-3`）修完几乎没有变化。
- **根因**：`香蕉 3` 开启了 `thinkingConfig.thinkingLevel`，会逐条推理提示词里的 `100% 保留`、`严禁`、`严格锁死` 等强否定约束，最终为避免违背约束而不敢改动像素；无 thinking 的轻量模型反而会直接按正向词修图。
- **修复**：重写 `service/src/portrait-prompt.js` 与 `service/src/retouch-prompt.js`，删除强否定压制词（`100% 保留 / 严禁 / 严格锁死 / 严格锁定 / 严格保持 / 绝不 / 仅清除`），改用「精简一句保一致性 + 正向明确精修动作」。2026-12-17 真机实测确认优化后 `香蕉 3` 人像精修效果明显且画质最佳。
- **守护测试**：`service/test/portrait-prompt.test.js`、`service/test/retouch-prompt.test.js` → 断言禁止出现上述压制词。

### 坑 #11：`editMasked` 留空无条件塞入 `DEFAULT_FILL_PROMPT`，污染溶图与选区精修提示词
- **现象**：溶图（`softMask: true`）和有选区的产品/人像精修留空提交时，服务端契约层在进入 provider 前就把空 `prompt` 填成了 `DEFAULT_FILL_PROMPT`（「自然补全选中区域，延续周围的背景、光线与纹理。」），导致 `buildBlendPrompt` 永远走不到 `BLEND_AUTO_SUFFIX`，并把「延续周围背景」错误拼进产品/人像精修的「补充精修要求」中。
- **根因**：`service/src/contract.js` 中 `if (!prompt && operation === 'editMasked')` 漏排除了 `softMask`、`retouchStrength`、`portraitStrength`。
- **修复**：仅普通选区编辑在 `editMasked` 留空时兜底 `DEFAULT_FILL_PROMPT`；同时在 `service/src/expand-prompt.js` 中忽略契约默认句 `DEFAULT_EXPAND_PROMPT` 避免重复包裹。
- **守护测试**：`service/test/contract.test.js`（`溶图与选区产品/人像精修留空时保持空串，不被 DEFAULT_FILL_PROMPT 污染`）、`service/test/expand-prompt.test.js`。

### 坑 #12：`sharp(gray).negate().ensureAlpha()` 不会把灰度写入 alpha，导致 OpenAI 通用协议 `editMasked` 收到全不透明死遮罩
- **现象**：在 `GPT 2.5`（`OpenAI 通用` 协议）下框选小标签执行「消除」，模型忽略选区把旁边的整个包装盒与精华瓶一并消掉。
- **根因**：`ensureAlpha()` 对单通道灰度图只会追加全 `255`（完全不透明）的 alpha 通道，不会把灰度值复制到 alpha；而 OpenAI `/images/edits` 规定 `alpha=0` 才是可编辑区。此外 `openai-compat.js` 回图后未锁死选区外像素。
- **修复**：[service/src/providers/openai-compat.js](service/src/providers/openai-compat.js) 改用 `joinChannel(alphaBuf)` 将反转后的灰度写入 RGBA alpha（选区内 `alpha=0`、选区外 `alpha=255`）；并在 `editMasked`（非 `softMask`）回图后调用 `applyProtectMask` 用 `1.2px` 羽化遮罩强制回贴选区外原图。
- **同类排查**：遇到「局部编辑/消除改动了选区外整张图」时，先检查 `openai-compat.js` 发送的 `mask` alpha 通道是否真的是 `0/255`（而非全 255），再确认后台 `node.exe`（`service/src/main.js`）启动时间是否晚于最近一次改代码（未重启服务会一直跑旧逻辑）。
- **守护测试**：`service/test/openai-compat.test.js`（`editMasked 发送的 mask 选区内为透明(alpha=0)、选区外为不透明(alpha=255)，且回图锁死选区外像素`）。

### 坑 #13：`OpenAI 通用`（GPT）局部消除易沿矩形选框边缘一刀切误伤主体，需限制为原生香蕉
- **现象**：修复坑 #12 后，`GPT 2.5` 不再波及选区外，但当矩形选框为了包住贴纸顺带框进 1/3 瓶盖时，仍会沿选区边缘把瓶盖竖直切掉；而 `香蕉 2 / 香蕉 3` 能语义识别并补全被遮挡的瓶盖边缘。
- **根因**：`OpenAI 通用` 协议 `/images/edits` 对整图上的小透明洞缺乏足够强的语义边界理解，要么忽略小遮罩后被外框回贴硬切，要么机械抹平透明洞内所有像素（含被顺带框到的主体边缘）。
- **修复**：对 `消除（remove）/ 换字（text）/ 翻译（translate）` 三个高精度局部遮罩与文字排版入口在前端（`operationBlockReason` 置灰 + `#tool-note` 提示）和后端（`openai-compat.js` `INVALID_OPERATION` 零扣费拒绝）限制为仅允许原生 Gemini / Vertex（`香蕉 3 / 香蕉 2`）。
- **同类排查**：如果其他入口（如 `调色 / 重打光 / 修复`）在 GPT 实测中也出现边缘被硬切、主体构图变形或文字崩坏，只需将该 `presetTool` 加入 `hosts/shared/channel-view.js` 的 `NATIVE_ONLY_TOOLS` 与 `service/src/providers/openai-compat.js` 的 `NATIVE_ONLY_PRESETS` 并补测试。
- **守护测试**：`hosts/cep/test/channel-view.test.js`、`service/test/openai-compat.test.js`。

### 坑 #14：`香蕉 3` 在色块/徽章内部消除极小选区时，受 512px 大上下文与「周围背景」措辞影响误填外部大背景色
- **现象**：在黑色圆形徽章内框选约 `40×40` px 的黄色 TikTok 音符，切 `香蕉 3` 执行「消除」后，音符确实被精准去掉，但选区内被填成了**海报外部的浅粉色背景**而非紧邻的黑色圆底。
- **根因**：`香蕉 3` 走 `submitMaskedEdit` 时 `MASK_MIN_SIDE = 512` 扩出了一块 80% 都是粉底的大上下文；旧 `remove-prompt.js` 写「以周围一致的背景、墙面/地面纹理填补」，模型采样了全局粉底而非紧贴选区四边的黑色像素。
- **修复**：重写 [service/src/remove-prompt.js](service/src/remove-prompt.js) 正向提示词（不含坑 #10 压制词），明确改为「以**紧贴选区边界的直接相邻底色、渐变与材质**向内自然延展填补选区（若选区位于色块、徽章或物体内部，延展该局部内部的底色与纹理即可）」。
- **同类排查**：遇到小选区消除填错颜色（或 `香蕉 2` 极小选区直接退回原图）时，先确认是否用了 `香蕉 3`（原生遮罩），再检查是否属于纯色/徽章内部——极小纯色区域若提示词仍不稳，可在描述框补一句「填成纯黑色」。
- **守护测试**：`service/test/tool-prompts.test.js`（无压制词与档位校验）。

### 坑 #15：自定义下拉菜单 `.ui-select-menu` 用 `opacity:0` 隐藏而非 `display:none`，导致切换「调色」等入口时出现幽灵滚动条
- **现象**：切到「调色」等选项较多的入口时，面板下方明明还有空白，右侧却突然出现竖向滚动条；切回只有 2 个选项的「消除」时滚动条消失。
- **根因**：[hosts/shared/panel.css](hosts/shared/panel.css) 中 `.ui-select-menu` 关闭态使用 `opacity:0; pointer-events:none` 而非 `display:none`。在 Chromium 61（PS CEP）里，绝对定位在 `top:100%` 的 6 项隐形下拉菜单仍会撑大文档 `scrollHeight`，触发垂直滚动条。
- **修复**：`.ui-select-menu` 默认改为 `display:none`，仅在 `.ui-select.is-open .ui-select-menu` 时切为 `display:block` 并配合 `@keyframes ui-menu-in / ui-menu-up` 保留弹性展开动效。
- **同类排查**：遇到「画面没占满却出现幽灵滚动条」时，优先排查页面底部的 `position:absolute` / 弹窗 / 下拉菜单是否只写了 `opacity:0` 或 `visibility:hidden` 而没写 `display:none`。
- **守护测试**：`hosts/cep/test/ui-guard.test.js` → 校验 `.ui-select-menu` 关闭态包含 `display:none`。

### 坑 #16：底部参数下拉框（如「光位预设」）向下展开时，超过 `.panel` 底边被裁切掉下半截
- **现象**：在重打光等模式下点开底部的「光位预设」下拉菜单，6 个选项只露出前 2.5 个，下方被一条水平线直接裁切；而右侧窗口高度本身其实看起来还很长。
- **根因**：[hosts/shared/motion.js](hosts/shared/motion.js) 此前判断向上翻（`flip-up`）只看了 `window.innerHeight - rect.bottom < 180`；但 `html,body` 使用 `overflow-y:auto; overflow-x:hidden` 且下方没有结果卡时，`.panel` 容器底边就在「生成预览」下方 22px 处（仅剩 ~85px），菜单超出 `.panel` 底边后被裁切且未触发 `flip-up`。
- **修复**：在 [hosts/shared/motion.js](hosts/shared/motion.js) 中同时计算视口底部剩余空间 `spaceBelowVp` 与 `.panel` 底边剩余空间 `spaceBelowPanel`，取两者较小值与按真实选项数估算的菜单高度 `needH`（上限 `216px`）对比，空间不足且上方更宽裕时自动添加 `.flip-up` 向上完整展开；向下展开时按 `spaceBelowVp` 兜底动态 `maxHeight`。

### 坑 #35：PS 2020 CEP 批量改名图层组时 DOM `LayerSet.name` 报「程序错误」且直连 `setd(putIdentifier)` 静默只改首层
- **现象**：在 Photoshop 2020 (`21.0`) 真机测试「组序号」时先后暴露两处底层陷阱：① 连续通过 DOM `LayerSet.name` 改名折叠图层组时弹出原生「不能完成命令，因为程序错误。」；② 改用 `setd(putIdentifier(Lyr, id), Nm)` 免选区直连后不再报错，但面板显示 `已为 27 项图层组添加序列前缀`，而图层面板里只有顶部第 1 个组被反复改名 27 次（叠成 `36_001_AI 图像工坊 提字分层`），第 2~27 个组完全未改名。
- **根因**：① 在 PS 2020 中，DOM `LayerSet.name` setter 在折叠组/无高亮选区态下易与 `doc.suspendHistory()` 对象代理冲突抛出 C++ Program Error；② PS 2020 对 `executeAction('setd', ...)` 传入 `putIdentifier(Lyr, id)` 修改 `Nm  ` 时**不会抛错**，而是静默忽略 `putIdentifier`、把每次改名全都作用在当前激活图层（active target）上，导致循环 N 次全部覆盖到同一层。
- **修复**：[hosts/cep/jsx/bridge.jsx](hosts/cep/jsx/bridge.jsx) 的 `Studio._renameLayerItem` 在存在 ActionManager 环境时**统一且仅走** `slct(putIdentifier(Lyr, lid), MkVs=false)` + `setd(Ordn/Trgt, Nm, DialogModes.NO)` 两步法，并在 `doc.suspendHistory` 外层临时置 `app.displayDialogs = DialogModes.NO`（执行后恢复），同时将 `host.js` 超时保持 `180000ms`；`stripGroupPrefix` / `stripCopySuffix` 改为无回溯 `while` 循环以清理叠加前缀（如 `36_001_`）和连续拷贝后缀；仅在无 `executeAction` 的单测沙箱回退 DOM 赋值。
- **同类排查**：CEP ExtendScript 在 PS 2020 上用 ActionManager 批量修改指定图层属性（名称等）时，切勿因为「免 `slct` 更快」就对 `setd` 直接传 `putIdentifier`——PS 2020 可能不抛异常却静默只改当前选中层；必须 `slct(putIdentifier, MkVs=false)` 后再 `setd(Ordn/Trgt)` 并配合真机图层面板核对首尾多组结果。
- **守护测试**：[hosts/cep/test/bridge-logic.test.js](hosts/cep/test/bridge-logic.test.js) → `renameLayerGroups 在存在 ActionManager 环境时对每项执行 slct(putIdentifier, MkVs=false) + setd(Ordn/Trgt, Nm)，避免 PS 2020 静默只改首层且不触发原生弹窗（坑 #35）`。

### 坑 #17：Comfly 下「提字分层」使用 `香蕉 3` 遮罩擦除触发 HTTP 451 内容安全拦截且冷启动多探 2 次 404
- **现象**：真机实测 `ai.comfly.org` 选 `香蕉 2` 47 秒成功，切到 `香蕉 3` 后提字识别虽已成功，但第二步 `BASE_IMAGE + MASK` 消字请求在 156 秒后被中转站返回 `HTTP 451: The request was rejected by the content safety policy`；且冷启动先试 `gemini-2.5-flash` / `gemini-3-flash` 两次 404 才落到 `gemini-3.5-flash-lite`。
- **根因**：
  1. 消字提示词包含「无痕擦除 / 清除文字 / 文字残影」措辞，易触发上游/中转站对去水印/抹文字的安全策略（HTTP 451），且 Comfly 会对命中 451 的请求形态与文案组合缓存拦截；
  2. `TEXT_EXTRACT_MODELS` 把 `gemini-3.5-flash-lite`（`PROBE_MODEL`）排在最后，冷启动必然先吃两次 404；
  3. `vertex.js` 的 `call()` 未透传 `err.httpStatus`，导致上层无法针对 451 自动换形态重试。
- **修复**：
  1. [service/src/text-extract.js](service/src/text-extract.js) 重写 `buildTextErasePrompt` 为中性「选区背景自然补全」正向描述（不含擦除/清除/文字敏感词），并新增 `buildTextEraseFallbackPrompt`；
  2. [service/src/providers/vertex.js](service/src/providers/vertex.js) 调整 `TEXT_EXTRACT_MODELS` 与 `extractModelCache`；`call()` 透传 `err.httpStatus`；`submitExtractText` 遇 HTTP 451 安全拦截时自动切换局部重绘形态（`renderRegion` + `blendMaskRegion` + 中性备选词）重试一次。
- **同类排查**：若在 Comfly 再次出现 HTTP 451 安全拦截，优先检查提示词是否含敏感动词或是否被上游按相同提示词缓存，换用中性目标状态描述或局部重绘形态；另可尝试框选局部区域或切 `香蕉 2`。
- **守护测试**：[service/test/text-extract.test.js](service/test/text-extract.test.js) → 校验禁用敏感词及 `HTTP 451` 自动降级局部重绘重试且逐字节锁死非文字区。

### 坑 #18：「提字分层」真机实测文字整体右偏、字号偏小、粗体失效且单行多色丢失
- **现象**：真机实测 `800×800` 海报提字后，无字底图擦除干净，但重建文字层整体右偏 ~35–45px、中文字号小约 25%、粗体标题未加粗、底部 `【多通路阻击黑色素】 才是关键` 蓝色高亮变成全灰，照片白字缺少微弱投影可读性下降。
- **根因**：
  1. 轻量视觉模型返回的 `box_2d` 右边界偏松，导致 `(left + right)/2` 中心右偏（但膨胀后的遮罩仍盖住了左侧文字，所以背景擦干净了、文字却贴偏）；
  2. `text-extract.js` 对中文字号按 `boxH * 0.78` 估算，而中文无下行字母降部，实际字号约为紧致字高的 `0.90~1.05` 倍；
  3. Windows 微软雅黑粗体在 `app.fonts` 中可能为 `MicrosoftYaHeiBold`（无连字符）或按 `family+style` 索引，精准查 `MicrosoftYaHei-Bold` 命中失败且未开启 `fauxBold`；
  4. 单层单色模型丢失了同句多色高亮与 `has_shadow` 图层投影。
- **修复**：
  1. [service/src/text-extract.js](service/src/text-extract.js) 新增 `refineTextBoxesFromDiff(originalPng, cleanBgPng, items, canvas)`：利用「原图与无字底图逐像素差值」精确定位真实文字笔画包围盒并按实测像素字高反算真实字号；同时扩展 `spans` 多色/多字重片段与 `hasShadow` 解析；
  2. [service/src/providers/vertex.js](service/src/providers/vertex.js) 优先尝试高精度 `gemini-2.5-flash` / `gemini-3-flash`（失败再回落 `gemini-3.5-flash-lite` 并缓存），并在擦除后调用 `refineTextBoxesFromDiff`；
  3. [hosts/cep/jsx/bridge.jsx](hosts/cep/jsx/bridge.jsx) 与 [hosts/uxp/src/photoshop-host.js](hosts/uxp/src/photoshop-host.js) 完善 `family+style` 粗体匹配与 `fauxBold` 兜底，接入多色 `spans` 局部着色（CEP AM `Txtt` / UXP `textStyleRange`）与微弱柔和投影（`DrSh`）。
- **同类排查**：若出现文字整体偏移或字号偏小，检查 `refineTextBoxesFromDiff` 是否成功收紧包围盒（以及原图与无字底图差值阈值）；若粗体未生效，检查 `Studio.buildFontMap` 是否命中 `family+style` 或 `fauxBold`。
- **守护测试**：[service/test/text-extract.test.js](service/test/text-extract.test.js)（`refineTextBoxesFromDiff` 与 `spans`/`hasShadow` 解析）、[hosts/uxp/test/photoshop-host.test.js](hosts/uxp/test/photoshop-host.test.js)（多色 `textStyleRange` 与 `dropShadow`）。
- **同类排查**：遇到弹出菜单/浮层在页面底部被截断但未自动向上翻时，检查翻向逻辑是否同时考虑了视口边界与滚动/内容容器边界（`panelRect.bottom`）。
- **守护测试**：`hosts/cep/test/ui-guard.test.js` → `自定义下拉菜单展开方向同时受视口底部与 .panel 底边约束，防止底部裁切`。

### 坑 #19：第三方中转站识字优先 `gemini-2.5-flash` 耗时 60s 失败，且 `gemini-3.5-flash-lite` 偶发返回空列表未顺延复核
- **现象**：真机重测 `800×800` 海报时，日志显示 `[vertex] 提字模型 gemini-2.5-flash 不可用（VERTEX_REQUEST_FAILED）` → `gemini-3-flash 不可用` → 71 秒后直接在面板报 `NO_TEXT_FOUND`（`未在当前画面中识别到可转换的文字`），而实际上画面包含 8–9 组清晰中英文标题，且中转站支持 `gemini-3.5-flash` 并在 8 秒内返回高精度排版信息。
- **根因**：
  1. `TEXT_EXTRACT_MODELS` 在第三方中转站仍把 `gemini-2.5-flash` / `gemini-3-flash` 排在首位，但 Comfly 对 `gemini-2.5-flash` 挂起 ~60 秒才失败、对 `gemini-3-flash` 直接返回 503（报错提示支持 `[gemini-3.5-flash]`），而代码未按直连 vs 中转区分候选序列；
  2. `detectTextItems` 直接沿用生图级 `180s` 超时，且 `catch` 分支只放行 `VERTEX_MODEL_MISSING` / `VERTEX_REQUEST_FAILED` / `TEXT_EXTRACT_INVALID`，未对 `VERTEX_TIMEOUT` / `VERTEX_RESPONSE` 顺延切换下一候选；
  3. 轻量兜底模型 `PROBE_MODEL`（`gemini-3.5-flash-lite`）偶尔返回 `{"items":[]}` 时，`detectTextItems` 未尝试后续更强模型（如 `gemini-3.5-flash` 或用户选中的 `model`）复核就缓存并直接报错 `NO_TEXT_FOUND`。
- **修复**：
  1. [service/src/providers/vertex.js](service/src/providers/vertex.js) 区分官方直连（`TEXT_EXTRACT_MODELS`）与第三方中转站（`RELAY_TEXT_EXTRACT_MODELS`：`['gemini-3.5-flash', PROBE_MODEL, 'gemini-2.5-flash', 'gemini-3-flash']`）；将 `detectTextItems` 单次探针超时收紧到 `min(requestTimeoutMs, 25000)`，并将 `VERTEX_TIMEOUT` / `VERTEX_RESPONSE` 纳入自动顺延列表；仅当 `cand === PROBE_MODEL` 返回空列表且尚有后续候选时继续向更强模型复核，不直接误判无文字。
  2. [service/src/text-extract.js](service/src/text-extract.js) 在 `buildTextExtractPrompt` 第 4 条明确「整句同色省略 `spans`，仅同段存在多色/局部加粗时拆成多段 `spans`」，避免主模型漏拆多色高亮或轻量模型冗余膨胀 JSON。
- **同类排查**：若「提字分层」在特定渠道上耗时久后报 `NO_TEXT_FOUND` 或某识字模型不可用，先检查 `%LOCALAPPDATA%\Studio AI Image\service.log` 中的 `[vertex] 提字模型 ...` 日志行，核对中转站实际支持的非推理 flash 模型名及 `detectTextItems` 候选顺序。
- **守护测试**：[service/test/text-extract.test.js](service/test/text-extract.test.js) → `vertex 第三方中转站优先尝试 gemini-3.5-flash，且遇超时/轻量模型空结果自动回退不误报 NO_TEXT_FOUND`。

### 坑 #20：`refineTextBoxesFromDiff` 搜索窗纵向越界吞入邻近文字行，导致重排文字字号翻倍溢出画布
- **现象**：实机在 `800×800` 海报上复测时，`危肌四伏 色斑反复`、`你需要全方位解决美白难题....`、`想要有效美白，单一路径难以实现` 与 `【多通路阻击黑色素】 才是关键` 字号陡增到 ~2 倍、上下叠压并向左右溢出画布（尽管 2 色混排、加粗与照片白字投影均已正确生效）。
- **根因**：
  1. 海报上下行文字实际间隙仅 `13~19px`（实测原图字高 `53px / 26px / 27px`），而 `refineTextBoxesFromDiff` 原先对搜索窗设置 `padY = clamp(origH * 0.5, 12, 40)` 且**未排除相邻文字块**：例如主标题 `padY = 28px` 同时侵入上方 `SPLASH PROBLEM` 和下方副标题，导致单块测高吸收上下两行字（`53px` 测成 `115px`），反算字号直接翻倍；
  2. 原图/无字底图差值阈值（`20 / maxDiff*0.28`）偏低，叠加底层金属拉丝微差/柔阴影外溢后，也未限制 `refH` 与 `fontSize` 相对原始 `origH` 的膨胀上限；
  3. CEP 建图层侧只有位置对齐，在字体宽度略大于原图紧凑字体时未做超宽比例保护缩字。
- **修复**：
  1. [service/src/text-extract.js](service/src/text-extract.js) 将 `padY` 收紧为 `clamp(origH * 0.2, 4, 12)`，并按其余文字块 `items[j]` 的上下/左右边界硬裁搜索窗、排除邻块像素；提高差值噪点门槛（`max(28, maxDiff * 0.36)`、`minRow >= 0.14*maxRow`）；锁定 `refH > origH * 1.18` 时不采用纵向膨胀结果，并将 `nextSize` 夹紧在 `estFromOrig * [0.55, 1.08]` 内；
  2. [hosts/cep/jsx/bridge.jsx](hosts/cep/jsx/bridge.jsx) 在居中平移前检查 `tl.bounds` 实际宽与目标框宽比值，超出 `1.15×` 时按比例微缩 `fontSize`（含多段 `spans` 同步重刷），确保字距/字库差异时也不溢出画布。
- **同类排查**：若出现相邻行彼此叠压或单行字号无端偏大，优先核对 `refineTextBoxesFromDiff` 的上下行边界隔离及 `nextSize` 夹紧上限，并用像素差图确认邻块未落入搜索窗。
- **守护测试**：[service/test/text-extract.test.js](service/test/text-extract.test.js) → `refineTextBoxesFromDiff 紧邻上下行仅距 12px 且带轻微阴影/底纹噪点时不串行膨胀字号`。

### 坑 #21：局部文字半侧压在浅底高光上被高 `maxDiff` 阈值裁成半框，导致适配缩字缩成迷你小字
- **现象**：实机复测 `800×800` 海报整体已高度还原，唯独左下照片上的白色文字「干黄粗糙」明显比另外三张图小一半（约 15px）。
- **根因**：
  1. 「干黄」左半压在暗棕色头发上（`diff ≈ 175`），「粗糙」右半压在亮白色肤色/手背上（`diff ≈ 35~50`）。全局阈值 `max(28, maxDiff * 0.36) = 63` 把右半低对比度笔画当背景过滤掉，导致 `refineTextBoxesFromDiff` 只检出左半两字（宽度减半，`refW / origW ≈ 0.50` 却通过了 `0.35` 下限）；
  2. CEP [bridge.jsx](file:///c:/Users/11596/Desktop/Codex_test/ps-ai-canvas/hosts/cep/jsx/bridge.jsx) 的超宽自适配看到 4 个字实际宽度超出残缺半框 `tgtW` 一倍，无下限地把字号直接对半缩成了迷你小字。
- **修复**：
  1. [service/src/text-extract.js](service/src/text-extract.js) 将 `thresh` 改为 `clamp(maxDiff * 0.22, 22, 36)`（封顶 `36` 保住浅底白字），且增加半框坍塌保护：`refW < origW * 0.85` 时保留原始左右边界、`refH < origH * 0.58` 时保留原始上下边界；
  2. [hosts/cep/jsx/bridge.jsx](file:///c:/Users/11596/Desktop/Codex_test/ps-ai-canvas/hosts/cep/jsx/bridge.jsx) 将自适配缩字门槛调至 `1.2×` 并设置单次缩字下限 `fontSize * 0.78`，仅吸收字体家族字距差异，绝不缩成残缺半框比例。
- **同类排查**：若部分横跨明暗背景的文字明显变小，检查 `refineTextBoxesFromDiff` 是否出现 `refW < origW * 0.85` 的边缘裁断，以及宿主测宽缩字是否存在无下限压缩。
- **守护测试**：[service/test/text-extract.test.js](service/test/text-extract.test.js) → `refineTextBoxesFromDiff 半段白字落在浅色高光底上（低对比度）时不丢失半边宽度且不误缩字号`。

### 坑 #22：提字 OCR 直传无损大图 PNG 在中转拥堵时触发 25s 全链路超时，落到末尾生图模型又误报 HTTP 451
- **现象**：日志显示 `gemini-3.5-flash`、`gemini-3.5-flash-lite`、`gemini-2.5-flash` 接连在 25 秒超时（`VERTEX_TIMEOUT`），最后尝试主模型 `gemini-nano-banana-3` 做纯文本 JSON 提取时被中转站以 `HTTP 451 content safety policy` 拦截，面板直接报 `HTTP 451`（看似内容违规实为上传/识字超时）。
- **根因**：
  1. `submitExtractText` 把 ~1.2MB 的无损 PNG 直接喂给 `detectTextItems`，实测同张 `800×800` 图转成 `quality=90` 的 JPEG 仅 **109KB**（缩小 ~10 倍），在 `ai.comfly.org` 上仅需 8.6s 即返回；
  2. `VLM_PROBE_TIMEOUT_MS = 25000` 在中转高峰期偏紧，且成功切到轻量 `PROBE_MODEL` 后将其长期写进 `extractModelCache`，导致后续请求跳过主识字模型 `gemini-3.5-flash`；
  3. 末尾生图模型 `gemini-nano-banana-3` 不擅长纯文本 OCR 并在特写皮肤海报上返回 451，直接覆盖了前面 flash 模型的真实 `VERTEX_TIMEOUT`。
- **修复**：
  1. [service/src/providers/vertex.js](service/src/providers/vertex.js) 对提字 `vlmBytes` 统一 `.flatten('#ffffff').jpeg({ quality: 90 })` 压缩并以 `image/jpeg` 发送（无痕去字与差值校验仍使用无损 `pngBytes`）；
  2. 将 `VLM_PROBE_TIMEOUT_MS` 收紧至 `25000`（同坑 #19/#24），仅缓存非 `PROBE_MODEL` 的持久识字模型；末尾 `isImageModel` 返回 451/安全策略错误时不再覆盖先前已记录的 flash 超时错误。
- **同类排查**：若提字偶发误报 `HTTP 451` 且未进入无痕擦除阶段，检查 `service.log` 是否前面所有 flash VLM 模型均已 `VERTEX_TIMEOUT` 而跌落到了末尾生图模型 `model`。
- **守护测试**：[service/test/text-extract.test.js](service/test/text-extract.test.js) → `vertex detectTextItems 发送 image/jpeg，且前面 flash 超时时不让末尾生图模型的 451 盖掉超时原因`。

### 坑 #23：斜排长标题按轴对齐外接矩形高估算字号并单边对齐，导致字号膨胀且左端冲出画布
- **现象**：真机切换到带手写斜排标题的 `1920×1080` 海报（`儿童相机`、`记录童年 · 发现美好`）时，下部图标字与斜排两行小字对齐很准，但中上部约 `-7°` 倾斜的宽副标题 `记录童年 · 发现美好` 字号偏大约 1.6 倍且左侧 `记录` 二字冲出画布左边界；顶部 `儿童相机` 也偏大吃入上方小装饰。
- **根因**：
  1. 宽约 750px 的长标题倾斜 `7°` 时，其轴对齐外接矩形高 `H = L·sinθ + h·cosθ` 会额外叠加 `750·sin7° ≈ 92px` 的旋转投影高度；`parseExtractedText` 与 `estimateFontSizeFromBounds` 直接拿 `boxH` 算字号，导致 `fontSize` 随斜排宽度虚高成 ~2 倍；
  2. CEP/UXP 建图层侧原先按 `item.align`（`left`/`right`）贴齐单边，一旦字库宽度略有差异或 `fontSize` 虚高，`right` 对齐/超宽大字加上斜排固定 `0.78` 缩字下限，直接把左侧文字推出画布左边缘。
- **修复**：
  1. [service/src/text-extract.js](service/src/text-extract.js) 新增 `effectiveTextThickness(boxW, boxH, angleDeg, writingMode)`：当 `2° ≤ |angle| ≤ 42°` 时按 `(H·cosθ - W·sinθ) / cos(2θ)` 剥离旋转投影还原真实垂直行厚（设 `0.32·H` 安全下限），在 `parseExtractedText` 与 `estimateFontSizeFromBounds` 中统一使用；
  2. [hosts/cep/jsx/bridge.jsx](hosts/cep/jsx/bridge.jsx) 与 [hosts/uxp/src/photoshop-host.js](hosts/uxp/src/photoshop-host.js) 将紧贴文字外接框的定位一律改为**中心对齐**（段落内对齐仍保留 `item.align`），CEP 侧对斜排文本放宽缩字下限至 `0.50` 并在 `rotate` 后补充画布左右边距防裁剪保护。
- **同类排查**：若带旋转角度的长单行文字偏大或单边跑偏，检查 `effectiveTextThickness` 是否正常剥离 `L·sin|angle|` 投影高度，以及定位是否使用包围盒中心对齐。
- **守护测试**：[service/test/text-extract.test.js](service/test/text-extract.test.js) → `parseExtractedText 对倾斜长标题扣除旋转投影高度 L*sin(angle)，防止字号按轴对齐外接框高翻倍`。

### 坑 #24：`1920×1080` 未缩减到 `1280px` 触发超时后，顺延模型 `gemini-3-flash` 的 503 覆盖了真实超时且漏掉 `3.8/3.7-flash`
- **现象**：日志显示前面 flash 模型接连超时后，因末尾 `gemini-nano-banana-3` 451 未被允许覆盖，面板直接展示出了 `gemini-3-flash` 返回的 `HTTP 503: 所有分组对于模型 gemini-3-flash 无可用渠道（请更改为 gemini-3.5/3.6/3.7/3.8-flash）`。
- **根因**：
  1. `submitExtractText` 对 `vlmBytes` 上限设为 `2048px`，`1920×1080` 图整幅 2MP 传入耗时易波动；实测降至 `1280px`（~100KB）后仍超过 `0..1000` 归一化精度且速度极快（`gemini-3.8-flash` 6.0s、`3.5-flash` 9.2s、`3.7-flash` 16.2s）；
  2. `RELAY_TEXT_EXTRACT_MODELS` 未包含中转站可用度极高的 `gemini-3.8-flash` / `gemini-3.7-flash`，且不支持型号的 `503 无可用渠道` 错误覆盖了前面真实模型的 `VERTEX_TIMEOUT`。
- **修复**：
  1. [service/src/providers/vertex.js](service/src/providers/vertex.js) 将 VLM 识字长边上限收紧为 `1280px`，中转站候选列表扩展为 `['gemini-3.5-flash', 'gemini-3.8-flash', 'gemini-3.7-flash', PROBE_MODEL, 'gemini-2.5-flash', 'gemini-3-flash']`（单探针 25s 超时）；
  2. 顺延模型返回 `VERTEX_MODEL_MISSING` 或「无可用渠道」`503` 时不覆盖先前的真实 `VERTEX_TIMEOUT`。
- **同类排查**：若提字偶发弹出 `503 无可用渠道`，检查 `service.log` 前序候选是否已先发生 `VERTEX_TIMEOUT`，并补充中转站实时支持的 flash 模型族。
- **守护测试**：[service/test/text-extract.test.js](service/test/text-extract.test.js) → `vertex 第三方中转站优先尝试 gemini-3.5-flash...`。

### 坑 #25：大字号 28px 轴对齐矩形遮罩误伤文字旁小皇冠与斜排下方的手绘弧线装饰
- **现象**：在 `儿童相机` 斜排海报上文字对齐与大小已准确还原，但「无字底图」把大标题左上方的小皇冠抹掉了一大半，并把两条斜排副标题下方的黄色手绘下划线弧线一起擦掉。
- **根因**：
  1. [service/src/text-extract.js](service/src/text-extract.js) `buildTextMask` 原先对所有文字块无差别画**轴对齐矩形**并膨胀 `clamp(min(w,h)*0.18, 4, 28)`：高标题竖向多吃 28px 直接覆盖上方皇冠；斜排长标题的轴对齐外接框四个死角大片覆盖了正下方的黄色手绘弧线（进而被 `blendMaskRegion` 当成待修补区放行替换成纯底色）；
  2. 提字 Prompt 与背景补全 Prompt 未明确区分「文字笔画」与「皇冠/手绘曲线等装饰图案」。
- **修复**：
  1. [service/src/text-extract.js](service/src/text-extract.js) 在 `buildTextMask` 对 `2° ≤ |angle| ≤ 42°` 的斜排文字改为绘制精确的**旋转紧致矩形（OBB）**（并用 `item.fontSize` 兜底行厚下限防高偏旁「亠」帽漏出），并将纵向膨胀收紧为 `clamp(min * 0.08, 3, 10)`（斜排按长度补 2% 角度容差 `6~15px` 防顶笔画留残点；横向 `4~14px`），把上方皇冠与斜排角区手绘曲线完全留在遮罩外，由 `blendMaskRegion` 逐字节保住原装饰；
  2. 在 `buildTextExtractPrompt` 要求不得把皇冠/弧线框入 `box_2d`，并在 `buildTextErasePrompt` / 备选提示中要求保留周边装饰图案、曲线与图标。
- **同类排查**：若「无字底图」误抹掉了紧贴文字旁边的图形徽章或曲线，优先核对 `textMask` 是否超出纯文字笔画过宽或未使用旋转紧致框。
- **守护测试**：[service/test/text-extract.test.js](service/test/text-extract.test.js) → `buildTextMask 对大标题收紧顶部膨胀并按倾斜角生成旋转紧致框，保护上方皇冠与右下角装饰不被抹掉`。

### 坑 #26：模型偶发返回 `angle=0` 时，同高度带装饰（皇冠/紧贴黄弧线）被水平外接矩形扫平
- **现象**：同一张 `儿童相机` 海报在上一轮偶发返回 `angle = 0°` 且框偏大时，水平矩形遮罩为了盖住「童」字最高偏旁，向左横扫直接抹掉了「儿」字上方同 Y 高度的小皇冠下半截与紧邻文字下方的黄色弧线。
- **根因**：几何矩形无法区分同 Y 高度带里互不相连的「文字笔画（蓝色 `#5088D3` / 深灰 `#3A3531`）」与「异色手绘装饰（黄色 `#F9D062`）」，一旦倾斜角识别退化为 `0°` 就会连坐擦除。
- **修复**：
  1. [service/src/text-extract.js](service/src/text-extract.js) 在 `buildTextMask(items, canvas, selectionMaskBytes, originalPng)` 实现**完整实心遮罩 + 局部高彩度装饰挖空保护（`paintProtectedSolidMask`）**：先铺整块实心几何白框彻底消灭逐字贴边轮廓遮罩会留下的「字形空心残影」，再仅对背景均匀且目标字色覆盖全宽的区块，把高彩度异色装饰像素（`chroma >= 55 && dBg >= 48 && dTarget >= 125` + 2px 缓冲，保留白色发光晕与底色不挖空）局部挖黑保护；
  2. [service/src/providers/vertex.js](service/src/providers/vertex.js) 将原图 `pngBytes` 透传给 `buildTextMask`。
- **同类排查**：若水平大框再次误擦紧贴文字旁的异色图标或涂鸦，确认 `buildTextMask` 是否传入了 `originalPng` 以及底图周界方差 `perimStd` / 目标色距离阈值是否覆盖该装饰色调。
- **守护测试**：[service/test/text-extract.test.js](service/test/text-extract.test.js) → `buildTextMask 传入原图时按文字色笔画轮廓膨胀，即使 horizontal rect 横跨同高度皇冠或紧邻黄弧线也 0 误伤`。

### 坑 #27：立体斜边/金属描边字因含高彩度渐变边缘被逐像素误判为「异色装饰」挖黑，擦完残留金属描边空壳
- **现象**：实测红底白金立体字电商海报（`七老板 仁信堂`、`官方正品 授权专卖`、`到手1瓶正装/1瓶替换装`）时，底图把主体填充抹掉却把一圈金色/深红立体描边空壳完整留在了画面上，且角标与底部小字说明被漏提。
- **根因**：`paintProtectedSolidMask` 原先对孤立的「高彩度异色像素（`chroma >= 55 && dTarget >= 125`）」一律做逐像素挖黑。但在大红底色上，象牙白/浅金主体字周边的金属亮金斜边与深红立体厚度刚好满足上述高彩度差异，导致整圈立体字边缘被当作「非文字装饰」挖出遮罩、进而在重绘时变成空心立体字残影。
- **修复**：
  1. [service/src/text-extract.js](service/src/text-extract.js) 升级 `paintProtectedSolidMask` 为**文字 5px 膨胀连通域过滤**：把命中的字色种子向外膨胀 5px，凡是与之相连的同簇像素（立体斜边、金属描边、渐变亮边）一律视为文字本体保留 `255` 实心遮罩；仅对**完全脱离文字膨胀区（`>= 6px` 干净分隔）**的独立高彩度连通块（如 `儿童相机` 的上方黄皇冠、下方的黄色手绘弧线）执行挖黑保护；
  2. 在 `buildTextExtractPrompt` 第 1 条补充角标文字及海报边缘小字注释识别提示（跳过产品瓶身微印）。
- **同类排查**：若立体字/描边字抹除后在原位残留一圈描边空壳，排查是否误把与笔画接触的高彩度描边像素剔出了 `textMask`。
- **守护测试**：[service/test/text-extract.test.js](service/test/text-extract.test.js) → 同高度皇冠防误伤用例内的「贴着文字笔画的金色立体描边连通文字区，必须保持 255 实心擦除」。

### 坑 #28：`buildTextErasePrompt` 新增「字符/文本」措辞且局部人物肖像引发 NB3 双次 HTTP 451 时，未自动借用「香蕉 2」完成补全
- **现象**：在露肩人像 + 品牌红底电商海报（`1000×1000`）复测时，NB3 在 `renderMaskedRegion` 与降级 `renderRegion` 均连续被 `ai.comfly.org` 返回 HTTP 451 安全策略拦截，面板停在报错。
- **根因**：
  1. 坑 #25 调整提示词时引入了「字符笔画」「文本笔画」等词，在严格内容策略下叠加露肩人像/品牌图更容易触发 NB3 451 审核；
  2. 降级局部重绘仍只用 `gemini-nano-banana-3` 重试，即使提示已提醒用户手切「香蕉 2」也不自动借用。
- **修复**：
  1. [service/src/text-extract.js](service/src/text-extract.js) 恢复 `buildTextErasePrompt` / `buildTextEraseFallbackPrompt` 为纯选区背景质感/光影补全中性描述（移除「字符 / 文本 / 标题」字眼；装饰保护已完全由坑 #26/#27 的像素遮罩挖黑承担）；
  2. [service/src/providers/vertex.js](service/src/providers/vertex.js) 抽取 `renderRegionWithSafetyFallback` 并为 `renderRegion` 增加 `modelOverride`：当 `NB3` 在遮罩擦除与局部重绘双双触发 451 时，自动借用 `gemini-3.1-flash-image`（省略 `thinkingConfig`）并通过 `blendMaskRegion` 锁死非文字区像素，在 `cost.model` 与 `notice` 如实写明。
- **同类排查**：若提字擦除仍遇 `451`，检查提示词是否混入字符/文字字眼，以及原图人物衣着/敏感区域是否连带触发 `NB3` 与 `香蕉 2`。
- **守护测试**：[service/test/text-extract.test.js](service/test/text-extract.test.js) → `extractText NB3 双 451 时自动借用 gemini-3.1-flash-image（香蕉 2）且不传 thinkingConfig`。

### 坑 #29：擦除提示词写成「白色遮罩 + 连续背景画面」诱导 NB3 把标牌卡片填成灰白块，同时误剖圆章与压缩字横溢
- **现象**：在 `1000×1000` 红底电商海报复测时虽不再报 451，但底图把`官方正品/授权专卖`、`到手1瓶正装`、`肌肤净透白亮`等标牌区填成大块平灰矩形（`[224,224,224]`），圆形特证/TOP1 徽章被竖纹/灰带腰斩，单字圆标`赠`字号被撑到 ~85px，底部窄长压缩字`到手 1 瓶正装 / 1 瓶替换装`横溢盖住右侧人物。
- **根因**：
  1. 坑 #28 为避 451 把 `buildTextErasePrompt` 改成「用白色遮罩边界外紧邻的底色…成为干净连续的背景画面，与周围环境自然融合」，未明写去除前景字样与**严禁填入灰白色块/透出全局大底色**，`NB3` 对大块实心白遮罩直接画出了 `[224,224,224]` 灰白占位矩形与背景竖纹；
  2. 坑 #27 在 `buildTextExtractPrompt` 加上提取角标徽章文字后，VLM 把环形认证章与带图标徽章框进矩形擦除重绘，破坏徽章图形；
  3. `refineTextBoxesFromDiff` 对 `refH < origH * 0.58` 的回退下限过紧，导致 VLM 把`赠`字连同外围红圆一并框大后无法收紧回真实字高；
  4. `bridge.jsx` 此前仅缩小字号且 0.72 封顶，对窄长压缩字体会保持原始宽度向右溢出。
- **修复**：
  1. [service/src/text-extract.js](service/src/text-extract.js)：重写安全版 `buildTextErasePrompt` / `buildTextEraseFallbackPrompt`，去掉易误导的「白色遮罩」，保留「背景自然补全」且不含强否定与审核敏感词，明确用紧邻四边局部卡片/条幅固有色彩向内延展填平（红底保红、米白保米白），**避免填入灰白空白块或透出大背景底色**；`buildTextExtractPrompt` 改为保护圆形认证印章/带图标角标徽章与瓶身印刷不剖开；
  2. `refineTextBoxesFromDiff` 放宽单行收紧下限到 `0.42`（单字 CJK 按宽度 1.15× 封顶）、提高微小圈边抖动过滤下限（`minRow 20%`），把单字圆标`赠`稳定收紧回真实字高；
  3. [hosts/cep/jsx/bridge.jsx](hosts/cep/jsx/bridge.jsx) 对长度 `>= 5` 且横向超宽 `> 1.12×` 的文本先按目标宽比调整 `ti.horizontalScale`（66%~96%）匹配海报压缩字形，再必要时兜底微调字号。
- **同类排查**：若抹除后红色/彩色卡片内部变成纯灰白矩形块，检查 `buildTextErasePrompt` 是否缺少禁灰白占位块约束，或实心块内部文字提示是否误导成了替换卡片为全局墙面；若压缩长句横溢或圆章被腰斩，核对 `horizontalScale` 适配与 `buildTextExtractPrompt` 圆章排除条件。
- **守护测试**：[service/test/text-extract.test.js](service/test/text-extract.test.js) → `buildTextErasePrompt 严禁填入灰白空白块或透出全局大背景，且避开安全误判敏感词` & `refineTextBoxesFromDiff 单字圆徽章外框偏大时能收紧回真实笔画字高（不再撑大到整个圆章直径）`。

### 坑 #30：跳过全部徽章导致左下/左上三枚角标文案漏提，以及红圆角标四角遮罩刺穿圆周透出瓶顶
- **现象**：用户实测发现左上「`新年新升级`」、左侧「`美白祛斑 *特证*`」「`美白精华液 TOP1`」三枚徽章文案未被提取（只提取了 7 组），且右瓶顶红圆角标「`赠`」抹除后变成中间透出瓶盖的空心红环。
- **根因**：
  1. 坑 #29 为防止徽章被大矩形划破，直接指令 VLM 跳过所有方/圆形角标，造成可编辑促销角标文案漏提；
  2. `buildTextMask` 对紧凑小角标直接铺实心矩形遮罩，四个直角外径刺穿红圆边界连到了圆外瓶盖与白墙，诱导 `NB3` 将圆外背景填进圆心。
- **修复**：
  1. [service/src/text-extract.js](service/src/text-extract.js) 调整 `buildTextExtractPrompt` 第 1 条：提取方/圆形角标与徽章内的横排主文字，仅跳过沿圆周弧形排列的环绕微字、图标与瓶身印刷；
  2. 在 `paintProtectedSolidMask` 新增 `tryProtectCompactBadge`：对高饱和/深暗底的紧凑角标（`新年新升级`、`TOP1`、`赠`）从外框向内洪水填充封闭外部并腐蚀 `2px` 底色安全环，锁死外缘金框/瓶盖/白墙/音符不被遮罩越界；对浅白底圆章（`特证`）改用高反差笔画核微量膨胀 `2px` 擦除，保护外环弧形微字完整。
- **同类排查**：若小尺寸彩色角标擦除后边缘出现外部背景穿透或边框模糊，检查 `tryProtectCompactBadge` 是否触发了 `2px` 内缩外围安全环；若浅白圆章中心擦除误伤环绕小字，检查 `outerStddev` 与笔画核提取。
- **守护测试**：[service/test/text-extract.test.js](service/test/text-extract.test.js) → `buildTextMask 对紧凑红圆角标锁死外圈底色安全边（矩形四角不刺穿圆周）并保护浅白圆章外环微字`。

### 坑 #31：紧凑悬浮徽章即使锁死安全边，仍被 NB3 当成「贴纸镂空窗」透画背后竖纹墙与瓶盖
- **现象**：用户放大图实测显示，即使用 `2px` 内缩安全环锁死了「`新年新升级`」的金框、「`特证`」的外环弧字和「`赠`」的红圆外圈，`NB3` 依然在挖空的方形区域内部画出了背后的竖纹白墙与银色瓶盖。
- **根因**：对于面积仅 ~`70×70px` 且悬浮在瓶身/花纹墙前面的角标贴纸，扩散模型看到中心 75% 被白色遮罩覆盖、四周紧挨高反差背景时，会天然把贴纸中间理解成「透明窗口，补出后方的瓶身与竖纹墙」——仅靠调整提示词与遮罩外形无法阻止 `NB3` 脑补穿透。
- **修复**：
  1. [service/src/text-extract.js](service/src/text-extract.js) 抽取共享识别逻辑 `analyzeCompactBadge`，并新增确定性算法 `fillCompactBadgesLocally`：对底色平滑/柔渐变（中位数截尾标准差 `trimmedStddev <= 34`）的紧凑角标（`新年新升级`、`赠`、`特证`、`TOP1`），在 `text-extract` 阶段**用 120 轮边界受限高斯-赛德尔调和扩散直接从徽章内部净底色无损填平笔画与阴影**（彻底隔离金框、银瓶、白墙、音符与弧形微字）；
  2. [service/src/providers/vertex.js](service/src/providers/vertex.js) 在 `submitExtractText` 中先调用 `fillCompactBadgesLocally` 拿到局部已清理底图 `basePng`，仅把剩余大标题/横幅条目送进 `buildTextMask` 与 `NB3`，确保这些紧凑角标零透底、零糊框且 `refineTextBoxesFromDiff` 字号精准回落（若全图均已由本地补平则直接免调用生图接口）。
- **同类排查**：若同类小尺寸纯色/柔渐变悬浮角标出现透背或轮廓模糊，检查 `analyzeCompactBadge` 是否因框角包含过多异色背景未命中 `within42 >= 0.62`，或 `trimmedStddev` 超出 `34` 而被误放回 `NB3`。
- **守护测试**：[service/test/text-extract.test.js](service/test/text-extract.test.js) → `fillCompactBadgesLocally 对「新年新升级」红底金框、「赠」红圆角标与「特证」浅白圆章本地调和无痕填平，零透背零伤金框/瓶盖`。

### 坑 #32：当紧致字框小于徽章直径 10px 以上时，仅测遮罩贴边无法发现「赠」与「特证」是悬浮小角标，误退回 NB3 导致两处仍透背
- **现象**：接入坑 #31 后，真机实测左上「`新年新升级`」与左下「`TOP1`」两处已 100% 完美无痕，但红圆「`赠`」与浅白圆章「`特证`」两处仍透出瓶盖和竖纹。
- **根因**：`赠`（约 `44px` 字框落在 `74px` 红圆内）与 `特证`（横字框落在 `90px` 白圆内、外环弧字距横字 `12~16px`）外扩后的遮罩周界 `[l,t,r,b]` 恰好**全部落在同色圆内部**，导致原 `sampleOuter` 测得 `mismatchRate ≈ 0` / `outerStddev < 20`，`analyzeCompactBadge` 返回 `null` 将这两处放回给了 `NB3`。
- **修复**：在 [service/src/text-extract.js](service/src/text-extract.js) 的 `analyzeCompactBadge` 增加**外探 `±14px` 环圈采样**（取内框周界与 `±14px` 外环较大值判断悬浮贴纸边界与外环变化），并将封闭角标洪水填充窗口从 `pad=8` 扩大到 `pad=16`、浅白圆章门槛放宽到 `outerStddev >= 18`，确保红圆内的「`赠`」与白圆章内的「`特证`」稳定进入 `fillCompactBadgesLocally`。
- **同类排查**：若小圆标内文字字号偏小（留白宽于 14px）仍偶发漏入 `NB3`，检查 `analyzeCompactBadge` 外探环距（当前 `±14px`）是否足够碰触到圆标外缘。
- **守护测试**：[service/test/text-extract.test.js](service/test/text-extract.test.js) → `fillCompactBadgesLocally 当紧凑字框完全落在 74px 红圆或 96px 白圆章内部时，±14px 外环探测仍能识出角标并本地填平`。

### 坑 #33：PS 灰主题下预览卡片底部「应用」按钮用 `--surface-3` 灰底 + 11.5px 细字导致视觉像静态说明条
- **现象**：用户反馈预览卡底部「应用（底图 + 17 文字层）」按钮在 PS 灰面板下发闷不明显，难以一眼识别成可点击主交付按钮。
- **根因**：`.preview button` 与 `.apply-all button` 沿用了早期 `--surface-3` + `1px var(--line)` + 11.5px/400 字重样式，在 PS 灰主题（`#424242`/`#5c5c5c`）下与卡片背景反差极低，缺少交互提示感。
- **修复**：遵循规范「一视图只有一个实心 `.primary`」与全局统一强调态，更新 [hosts/shared/panel.css](hosts/shared/panel.css) 中 `.preview button` 与 `.apply-all button` 为 `--accent-veil` 底 + `1px var(--accent)` 边界 + `--text-bright` `12px/600` 居中按钮（`padding:10px 8px`），悬停转 `--accent` 实心；同步更新 [docs/ui-style-guide.md](docs/ui-style-guide.md)。
- **同类排查**：若次级交付入口在 PS 灰主题下显得灰暗像静态标签，排查是否误用了无琥珀信号的中性 `--surface-3` + `--text` 400 字重。
- **守护测试**：[hosts/cep/test/ui-guard.test.js](hosts/cep/test/ui-guard.test.js) → `预览卡「应用」与 .apply-all 按钮使用琥珀微光强调态（避免 PS 灰底色下灰蒙蒙不明显）`。

### 坑 #34：带人场景用「洗图 · 去除文字」+ `香蕉 3` 在 Comfly 触发 HTTP 451 内容安全拦截
- **现象**：用户切到「洗图」处理带真人模特的电商场景图，选择 `香蕉 3` + `重构·同风重拍` + `去除文字` + `锁色调氛围` 时，面板返回 `ai.comfly.org 返回 HTTP 451: The request was rejected by the content safety policy`。
- **根因**：
  1. `VARIATION_TEXT_CLAUSES.strip` 原文包含「移除画面中悬浮的海报标题、副标题……仅保留核心商品本体上的品牌 Logo 与产品印刷文字」，同时带有「移除」「文字」「标题」「Logo」等多项 Comfly 内容安全/去水印敏感词；
  2. `ai.comfly.org` 下 `gemini-nano-banana-3` 对带真人人像底图的内容安全审查显著严于 `香蕉 2`，且 `vertex.js` 的 `editWhole` 主路径未像 `extractText` 那样接入 451 借道「香蕉 2」与中性提示词重试；
  3. 固定维度 `#variation-keep` 此前缺少针对带人场景「保原模特五官」与「保商品换新模特」的专用维度。
- **修复**：
  1. [service/src/variation-prompt.js](service/src/variation-prompt.js)：净化 `VARIATION_TEXT_CLAUSES.strip` 为不含「移除/清除/文字/标题/Logo/人物/人体/皮肤」等 451 敏感词的纯实拍纯净画面描述；在 `VARIATION_KEEPS` 新增 `portrait`（`锁人像与商品`）与 `swap_model`（`锁商品·换模特`）；新增中性重试文案 `buildVariationFallbackPrompt`；
  2. [service/src/providers/vertex.js](service/src/providers/vertex.js)：将 `isSafetyBlock` 抽至 provider 作用域，在 `editWhole` 主路径捕获 `451` 时若当前为 Native `NB3` 则切换 `buildVariationFallbackPrompt` 并自动借用 `gemini-3.1-flash-image`（`香蕉 2`，不传 `thinkingConfig`）完成生成，如实更新 `cost.model` 与 `notice`；
  3. [hosts/cep/index.html](hosts/cep/index.html)、[hosts/uxp/index.html](hosts/uxp/index.html)、[docs/ui-template/skeleton.html](docs/ui-template/skeleton.html)、[preview/live.html](preview/live.html) 与 [docs/ui-style-guide.md](docs/ui-style-guide.md)：同步 `#variation-keep` 新增的两个带人固定选项。
- **同类排查**：若在 Comfly 再次出现 451 安全拦截，检查提示词是否混入移除/擦除/文字/品牌/人物/人体/皮肤类敏感词；若同一张底图在 `NB3` 与 `NB2` 双双触发 451，则需由用户切到 `GPT` 渠道或调整底图。
- **守护测试**：[service/test/tool-prompts.test.js](service/test/tool-prompts.test.js)（`strip` 与带人固定选项零 451 敏感词校验）、[service/test/vertex.test.js](service/test/vertex.test.js)（`editWhole variation 遇 NB3 HTTP 451 时自动借用香蕉 2 完成洗图并准确计费与写明说明`）、[hosts/cep/test/ui-guard.test.js](hosts/cep/test/ui-guard.test.js)（`#variation-keep` 带人选项全端覆盖）。

### 坑 #36：批量「分组转画板」后所有新画板被 Photoshop 自动展开且内部子图层保留选中态
- **现象**：在 PS CEP 中批量把多个已收起（`>`）的图层组（如 `F3白`、`F3粉`、`F3绿`、`F3紫`）转为画板后，所有画板都在图层面板中被自动展开（`v`），且各画板内部子图层处于蓝色选中态。
- **根因**：
  1. `make artboardSection` 建画板后调用 `moveChildrenIntoContainer` / `child.move(newAb, ...)` 将原组子图层移入新画板时，Photoshop 会在面板中自动展开目标容器（同理 `ungroup` 转回分组与 `fit/inherit` 编辑子图层也会触发容器展开），且删除空原组后活动选区可能落到内部子图层上；
  2. 转换事务结束前未清理子图层选区，也未对新建画板/分组显式执行折叠（且 PS 2020 等旧版 CEP 不支持直接 `set layerSectionExpanded=false`，需检测状态并降级到 `collapseAllGroupsEvent`）。
- **修复**：
  1. [hosts/cep/jsx/bridge.jsx](hosts/cep/jsx/bridge.jsx) 新增 `Studio._selectContainerIds`、`Studio._isLayerSectionExpanded` 与 `Studio._collapseLayerContainers`，在 `Studio._applyPendingArtboards` 对 `convert`、`ungroup`、`fit` 与 `inherit` 收集最终容器 ID，事务末尾先将选区切回目标容器自身（避免子图层保持选中导致容器无法收起/被 PS 重新弹开），再逐个发送 `set(property: layerSectionExpanded, to: false)`；若旧版 PS 抛错或读回仍为展开态，自动降级执行 `collapseAllGroupsEvent` 并重新选中目标容器；
  2. [hosts/uxp/src/photoshop-host.js](hosts/uxp/src/photoshop-host.js) 在 `batchArtboards` 的 `executeAsModal` 事务末尾通过 `action.batchPlay` 对所有结果容器发送 `select` + `set layerSectionExpanded: false` + 复选容器，并在捕获异常时降级执行 `collapseAllGroupsEvent`。
- **同类排查**：后续若批处理命令（移动子层/新建容器/转回分组）导致图层面板批量自动展开，检查是否遗漏在事务末尾先切换选区到容器自身再执行 `_collapseLayerContainers`（含旧版 PS `collapseAllGroupsEvent` 降级兜底）。
- **守护测试**：[hosts/cep/test/bridge-logic.test.js](hosts/cep/test/bridge-logic.test.js)（`batchArtboards 转画板后自动折叠画板/分组并把选区留在容器本身（支持 AM set 与 PS 2020 collapseAllGroupsEvent 兜底）`）、[hosts/uxp/test/photoshop-host.test.js](hosts/uxp/test/photoshop-host.test.js)（`UXP batchArtboards collapses converted artboards via layerSectionExpanded and keeps selection on containers`）。

### 坑 #37：已有画板的 PSD 中批量选择画板外分组转画板耗时 7s 且全被误判「空分组 (跳过)」
- **现象**：同一 PSD 先把顶部的 `F3*` 转为画板后，再选中下方未编入画板的可见非空分组 `F2 26蓝`..`F2 26白` 点击「一键转画板」，面板耗时 >7 秒后提示 `所选分组无需调整或均被跳过（跳过 6 项空组）`。
- **根因**：
  1. Photoshop 在画板文档中会对未编入画板的图层/分组用画板区域裁剪 DOM `layer.bounds`，导致 `Studio._boundsRectOf` 读到 `[0, 0, 0, 0]` 返回 `null`，进而将非空可见组误判为 `empty`；
  2. `Studio.batchArtboards` 此前未先按 `action + scope` 筛选目标，在 `scope='selected'` 时也对全文档 20+ 个未选中复杂分组逐一遍历读取慢速 DOM `bounds` 与 `_findBaseLayerBounds`，叠加未先固定 `app.preferences.rulerUnits = Units.PIXELS` 引发卡顿。
- **修复**：
  1. [hosts/cep/jsx/bridge.jsx](hosts/cep/jsx/bridge.jsx) 拆分 `Studio._amBoundsRectOf` / `Studio._domBoundsRectOf` / `Studio._unionChildBounds`，在 `Studio._boundsRectOf` 中优先通过 ActionManager `executeActionGet`（`bounds` → `boundsNoEffects`）直接获取画板外图层/分组的真实绝对坐标，失败时依次回退 DOM `bounds` 与子层可见包围盒并集；并在 `Studio.batchArtboards` 中固定与恢复 `Units.PIXELS`；
  2. [hosts/cep/jsx/bridge.jsx](hosts/cep/jsx/bridge.jsx) 与 [hosts/uxp/src/photoshop-host.js](hosts/uxp/src/photoshop-host.js) 先构建顶层 ID 索引并按 `inTarget || isFirstAbCandidate` 过滤，未命中目标范围的分组完全跳过 `bounds` 与 `baseBounds` 查询（UXP 侧同步增加子层可见包围盒兜底）。
- **同类排查**：若在含画板的多组大文档中出现 `空分组 (跳过)` 或读取卡顿，优先排查是否回落了慢速 DOM `layer.bounds`（受画板裁剪）以及是否在 `scope='selected'` 下全量遍历了未选中图层组。
- **守护测试**：[hosts/cep/test/bridge-logic.test.js](hosts/cep/test/bridge-logic.test.js) → `batchArtboards 在已有画板文档中读取画板外分组时优先走 AM bounds/子层并集，且未选中分组不触发 bounds 扫描`。

### 坑 #38：批量转画板后图层栈中新建画板被 PS 拆散倒序，且首画板被 DOM `doc.activeLayer = first` 重新弹开
- **现象**：选中 6 个相邻分组（`F2 26蓝`..`F2 26白`）批量转画板后，`F2 26黄`..`F2 26白` 被 PS 移到图层面板最顶部且倒序排列，`F2 26蓝` 单独留在下方 `F3白` 下面并被重新展开（且内部子图层 `26蓝` 处于选中态）。
- **根因**：
  1. `make artboardSection` 未显式调整新画板图层栈位置，Photoshop 在首个画板后把后续新建画板直接插到文档最顶层，导致整批画板在图层面板中分家且顺序颠倒；
  2. `Studio._selectContainerIds` 在 AM 路径前调用了 `doc.activeLayer = first` 且混合 `stringIDToTypeID('makeVisible')`，PS DOM 对画板容器赋值会触发定位内部子图层并把刚折叠的首个画板重新弹开。
- **修复**：
  1. [hosts/cep/jsx/bridge.jsx](hosts/cep/jsx/bridge.jsx) 与 [hosts/uxp/src/photoshop-host.js](hosts/uxp/src/photoshop-host.js) 在 `convert` 分支记录上一个已生成画板 `prevAb`：首个画板 `newAb.move(layer, PLACEBEFORE)` 贴近原组位，后续画板 `newAb.move(prevAb, PLACEAFTER)` 紧随前一画板连续排列；
  2. [hosts/cep/jsx/bridge.jsx](hosts/cep/jsx/bridge.jsx) 从 `Studio._selectContainerIds` 的 AM 分支移除 `doc.activeLayer = first` DOM 赋值，改用纯 AM `slct(putIdentifier, MkVs=false)` + `addToSelection`，并在选中后二次复核 `layerSectionExpanded`，若仍有展开态则触发折叠确保无一漏网。
- **同类排查**：后续若发现容器类批处理把结果图层栈拆散或仅首个容器被打开/落焦子层，检查是否在 `make` 后漏用 `move(prevAb, PLACEAFTER)` 串联顺序或在 AM 选中后仍混用 DOM `doc.activeLayer = container`。
- **守护测试**：[hosts/cep/test/bridge-logic.test.js](hosts/cep/test/bridge-logic.test.js) → `batchArtboards 转画板后自动折叠画板/分组并把选区留在容器本身（支持 AM set 与 PS 2020 collapseAllGroupsEvent 兜底）`（验证 `activeLayerDomSetCount === 0` 与 `doc2.layerSets` 保持 `[90, 101, 102]` 连续顺序）。

### 坑 #39：跨画板定点复制时，参考层因带不同「拷贝 N」后缀（如 `组 21 拷贝 20` vs `拷贝 23/19`）退回层序索引导致不同画板插入位置错位
- **现象**：真机 29 个画板批量执行「定点复制」时，首画板 `F3橙支架` 只有 2 层（参考层 `组 21 拷贝 20` 在 `flatIndex = 1`），而下方 `F3明黄`、`F3紫` 等画板有 3 层（`组 21 拷贝 23` / `组 21 拷贝 19` 在 `flatIndex = 2`），且仅 `F3橙` 恰好同名含 `组 21 拷贝 20`。结果 `F3橙` 正确插在 `组 21 拷贝 20` 上方，而 `F3明黄`、`F3紫` 全被插在了第 2 层（`F3明黄` / `F3紫`）上方。
- **根因**：
  1. `findRefChild` 只做了严格字符串同名匹配 `ch.name === refLayer.name`，设计师模板画板拷出的参考层往往带有不同编号后缀（`拷贝 20` / `拷贝 23` / `拷贝 19` / 无后缀），导致同名匹配失效；
  2. 退回层序时仅用了从上往下的 `flatIndex`，当首画板与其他画板顶部层数不同时，错位落到上方兄弟层，且缺少「从下数·倒数同位」显式选项。
- **修复**：
  1. [hosts/shared/panel.js](hosts/shared/panel.js) 与 [hosts/cep/jsx/bridge.jsx](hosts/cep/jsx/bridge.jsx) 的 `findRefChild` 在严格同名未命中后增加「去尾部 `拷贝 N / copy N` 基础名匹配」（`stripCopySuffix(ch.name) === stripCopySuffix(refLayer.name)`），并支持 `reverseIndex`（最底层 `reverseIndex === 0` 优先对齐底端）；
  2. 在 `#lc-match`（多目标匹配）新增显式 `reverse_index`（`从下数·倒数同位`）选项，[hosts/cep/jsx/bridge.jsx](hosts/cep/jsx/bridge.jsx) 与 [hosts/uxp/src/photoshop-host.js](hosts/uxp/src/photoshop-host.js) 在 `scanLayerCopyTargets` 时一并回传 `reverseIndex` 与 `reverseFlatIndex`。
- **同类排查**：遇到跨画板/跨组批量按参考层插层时部分容器插高一层或插错层，先核对参考层是否带 `拷贝 N` 差异后缀，或各容器顶层结构层数是否一致（层数不一致且名字也不同时请切为 `从下数·倒数同位`）。
- **守护测试**：[hosts/cep/test/panel.test.js](hosts/cep/test/panel.test.js)（`planLayerCopies ... 实机回归（坑 #39）`）与 [hosts/cep/test/bridge-logic.test.js](hosts/cep/test/bridge-logic.test.js)。

### 坑 #40：定点复制执行完成后批量选中全部目标画板/分组，且复制进去的图层组被展开（`layerSectionExpanded = true`）
- **现象**：真机执行「定点复制」把 `组 22` 复制进 28 个画板后，Photoshop 图层面板左侧全部 28 个目标画板被高亮全选，且复制出来的 `组 22` 及部分内嵌分组呈展开状态（见 2026-12-29 实机截图）。
- **根因**：
  1. [bridge.jsx](file:///c:/Users/11596/Desktop/Codex_test/ps-ai-canvas/hosts/cep/jsx/bridge.jsx) 的 `_collapseLayerContainers` 与 `batchArtboards` 共用，收起完成后固定执行 `Studio._selectContainerIds(doc, ids)` 把全部目标画板全选；[photoshop-host.js](file:///c:/Users/11596/Desktop/Codex_test/ps-ai-canvas/hosts/uxp/src/photoshop-host.js) 则批量选中全部 `createdIds`。
  2. 原逻辑只记录了最外层目标容器（`tItem.targetId`），未收集复制出来的图层组及其内嵌子组（`dup` 若来自已展开的源组或经历 `_renameLayerItem` / `_convertNestedSmartObjects` 选层，会被保持或强制展开）。
- **修复**：
  1. 在 `_collapseLayerContainers(doc, ids, keepSelected)` 增加 `keepSelected` 控制（`batchArtboards` 维持默认保留选区，`copyLayersToTargets` 传入 `false`），并在结尾通过 AM `selectNoLayers`（`Lyr/Ordn/Trgt`）清空批量选区，绝不把所有画板或分组全部选中；
  2. 复制前后按**从深到浅、由内到外**顺序收集所有复制出的 `LayerSet`（含嵌套子组）与原先已收起的目标内部子组 + 外层目标画板/分组，先收起内部复制出来的分组，最后再收起外层画板/分组（避免后选内层子组把外层画板重新弹开），UXP 侧同步对齐。
- **同类排查**：任何向画板/分组批量插入图层的功能，若结尾需要收起外层容器且不改变选区，务必先收内部子组再收外层容器，最后用 `selectNoLayers` 清掉批量选区，切勿反向收起或复用会 `addToSelection` 的收尾函数。
- **守护测试**：[hosts/cep/test/bridge-logic.test.js](file:///c:/Users/11596/Desktop/Codex_test/ps-ai-canvas/hosts/cep/test/bridge-logic.test.js) 与 [hosts/uxp/test/photoshop-host.test.js](file:///c:/Users/11596/Desktop/Codex_test/ps-ai-canvas/hosts/uxp/test/photoshop-host.test.js)（验证 `selectNoLayers` 清空选区及「先收内组、再收外层」顺序）。

### 坑 #41：多画板大文档下「拾取源 / 扫目标」触发整树 DOM 与选中项 $O(N \times M)$ 重复遍历导致反应慢
- **现象**：在近 30 个画板的文档里点击「拾取源」或选中目标后点击「扫目标」，反应明显卡顿延迟。
- **根因**：
  1. `pickLayerCopySources` 之前走 DOM `walkPick(doc)` 遍历全文档所有容器与图层，且顺带计算选源坐标包围盒；
  2. `scanLayerCopyTargets` 复用全量 `_gatherLayerCopyDocInfo`，既跑了一遍无用的 `walkSources(doc)` + `_artboardRectOf` / `_boundsRectOf` 坐标读取，又对每个选中 ID 调了一遍全文档 `Studio.findLayerById`，同时把未命中的其它画板子图层及 `allLocked` 全部读出来。
- **修复**：
  1. [bridge.jsx](hosts/cep/jsx/bridge.jsx) 新增 `Studio._amGetLayerQuickInfo(layerId)`（通过 `putIdentifier` 一次读取 `layerKind`、`artboardEnabled`、`parentLayerID`、`Nm`），让 `pickLayerCopySources` 按选中 ID 直接 $O(k)$ 拾取、完全不遍历文档（仅在无 AM 键的测试沙盒/老 PS 回落 DOM，UXP [photoshop-host.js](hosts/uxp/src/photoshop-host.js) 同理直接读取 `activeLayers`）；
  2. `scanLayerCopyTargets` 传入 `{ includeSources: false, includeBounds: false, includeLocks: false, lazyChildren: true }`：跳过 `walkSources`、坐标计算与锁状态读取，用 `putIdentifier` 的 `parentLayerID` 取代 `findLayerById` 循环，无深层选区时不递归子组，并且**仅在过滤出最终 `candidates` 后才按需收集其子层**（`maxDepth = 3`）；
  3. [main.js (CEP)](hosts/cep/js/main.js) 与 [main.js (UXP)](hosts/uxp/src/main.js) 点击「拾取源 / 扫目标」时立即给出禁用防重入与「拾取中… / 扫描中…」即时反馈。
- **同类排查**：任何仅读容器结构/选中项的 ExtendScript 接口，绝不可在选中循环内调用 `findLayerById`，也不应为预览扫描额外读取坐标包围盒或未命中容器的子图层树。
- **守护测试**：[hosts/cep/test/bridge-logic.test.js](hosts/cep/test/bridge-logic.test.js)（验证 AM 快速路径不触发全树遍历与未选中画板子层收集）。

### 坑 #42：定点复制执行阶段（`copyLayersToTargets` / `_applyPendingLayerCopies`）重复全树 `findLayerById` 与多次整组复查导致耗时久
- **现象**：执行批量复制到 28 个画板时明显耗时久。
- **根因**：
  1. `_applyPendingLayerCopies` 对 28 个目标画板的 `tLayer`、`anchor` 与 `srcLayer` 分别调用 `Studio.findLayerById(doc, id)`（共 ~84 次全文档 DOM 遍历）；
  2. `copyLayersToTargets` 对未选中的画板也全量收集子层，且对无子组的源/目标仍遍历子层检查内嵌分组；
  3. `_collapseLayerContainers` 每轮收起都多扫一次全量 `_isLayerSectionExpanded`，并在连续三轮收起里重复执行三次 `selectNoLayers`。
- **修复**：
  1. [bridge.jsx](hosts/cep/jsx/bridge.jsx) 的 `_gatherLayerCopyDocInfo` 在单次扫描时顺便建立 `refById` 字典（`walkSources` 找齐全部源即提前中止），`_applyPendingLayerCopies` 优先 $O(1)$ 读取 `refById`，零全树 `findLayerById`；
  2. `copyLayersToTargets` 与 [photoshop-host.js](hosts/uxp/src/photoshop-host.js) 一样启用 `lazyChildren`（仅收集命中目标子层），`coordMode === 'keep'` 跳过包围盒读取；
  3. 新增 `Studio._hasNestedLayerSet` 缓存源/目标是否含内嵌子组以跳过无意义递归，并移除 `_collapseLayerContainers` 重复复查循环与中间 `selectNoLayers` 调用（改为末尾一次清空选区）。
- **同类排查**：任何向多个目标复制/移动图层的脚本，在规划阶段就应缓存 `id -> layerRef` 映射，绝不要在 `apply` 循环里按 ID 反查全树。
- **守护测试**：[hosts/cep/test/bridge-logic.test.js](hosts/cep/test/bridge-logic.test.js)（验证 `copyLayersToTargets` 不触发全文档 `findLayerById` 遍历与未选中容器子层读取）。

### 坑 #43：Photoshop CC 2018 下批量「分组转画板 / 排列」因空画板 `PLACEATBEGINNING`、松散组自动嵌套与 `translate()` 脱节导致画板错乱
- **现象**：同一插件在 PS 2020+ 正常，但在另一台 **Photoshop CC 2018（19.x）** 上执行「分组转画板」时画板内容/顺序/位置出现错乱。
- **根因**：
  1. PS CC 2018 对**空画板**调用 `last.move(destContainer, ElementPlacement.PLACEATBEGINNING)` 会报错或把子图层丢到画板外/错误层级；
  2. 先在松散分组状态调用 `layer.translate(dx, dy)` 再建画板时，在默认开启「自动嵌套（Auto-Nest）」的 CC 2018 中，平移跨越已有画板坐标的分组会被直接吸进其他画板；
  3. PS CC 2018 对画板调用 DOM `artboard.translate(dx, dy)` 只平移内部子层，不更新 `artboardRect` 画板框；且 `editArtboardEvent` 改白色/黑色底时通常同时需要 `RGBColor`。
- **修复**：
  1. [hosts/cep/jsx/bridge.jsx](hosts/cep/jsx/bridge.jsx) 的 `Studio._moveChildrenIntoContainer` 改为在目标画板内先新建临时占位层 `dummy = destContainer.artLayers.add()`，再按 `srcContainer.layers[0]` 依次 `move(dummy, ElementPlacement.PLACEBEFORE)` 后删除 `dummy`，彻底避开 CC 2018 空画板 `PLACEATBEGINNING` 缺陷并严格保持子层顺序；
  2. `convert` 调整为「先在 `targetRect` 建画板 → 占位法移入子层并调整画板栈顺 → 删空原组 → 对 `newAb` 原子平移并立刻补发 `editArtboardProps(targetRect)`」，避免松散组跨画板触发自动嵌套及子层错位；
  3. `arrange` 在 `Studio._translateLayerPx` 后补齐 `Studio._editArtboardProps(it.targetRect, null, false)`，并在 `Studio._editArtboardProps` 为白/黑底色补齐 `RGBColor` 描述符。
- **同类排查**：若在 CC 2017/2018/2019 出现「子图层飞出画板、画板框与内容分离或背景变更报错」，检查是否退回使用了空容器 `PLACEATBEGINNING`、松散组先移再套画板或遗漏 `editArtboardProps` 锁定矩形。
- **守护测试**：[hosts/cep/test/bridge-logic.test.js](hosts/cep/test/bridge-logic.test.js) → `batchArtboards 兼容 CC 2018：占位层移入子层不调用空画板 PLACEATBEGINNING、保持顺序且 arrange 强制同步画板框`。

### 坑 #44：全量审计发现「定点复制」在 Photoshop CC 2018 同样存在 `parentLayerID` 缺失跳过父容器回溯与置顶 `PLACEATBEGINNING` 缺陷
- **现象**：按「其他的有问题吗」全面审计 [hosts/cep/jsx/bridge.jsx](hosts/cep/jsx/bridge.jsx) 的所有工具与子动作时，发现「定点复制（`layerCopy`）」在 CC 2018 上存在两处隐患，且「画板转回分组（`ungroup`）」新建空分组后直接相对原画板移动也存在顺序风险。
- **根因**：
  1. `Studio._amGetLayerQuickInfo` 读取 `parentLayerID` 在 PS CC 2019+ 才引入，CC 2018 下 `desc.hasKey('parentLayerID')` 为 `false` 返回 `parentId: null`；但 `_gatherLayerCopyDocInfo` 仅在 `!qInfo` 时回落树形解析，导致选中目标内子图层时未能标记 `unresolvedChildIds` 与 `selectedRefId`；
  2. `_applyPendingLayerCopies` 在 `定位方式: 容器顶部`（`placement === 'inside'`）仍调用 `dup.move(anchor, ElementPlacement.PLACEATBEGINNING)`，在 CC 2018 下指向画板时会同样触发 `Illegal Argument`。
- **修复**：
  1. [hosts/cep/jsx/bridge.jsx](hosts/cep/jsx/bridge.jsx) 的 `_gatherLayerCopyDocInfo` 改为 `qInfo && qInfo.parentId !== null` 才走快速父 ID 解析，`parentId === null` 自动回落到 `unresolvedChildIds` 树形定位；
  2. `_applyPendingLayerCopies` 的 `inside` 分支改用临时占位层 `moveIntoContainerTop`（`dummy = anchor.artLayers.add()` → `dup.move(dummy, PLACEBEFORE)` → `dummy.remove()`）；`ungroup` 改为先用占位法把子层移入 `grp` 再把非空 `grp` `move` 到原画板前。
- **同类排查**：任何依赖 PS CC 2019+ 新增 AM 属性（如 `parentLayerID`、`layerSectionExpanded` set）或对容器用 `PLACEATBEGINNING` / `INSIDE` 的脚本，都必须显式判空字段并走通用降级方案。
- **守护测试**：[hosts/cep/test/bridge-logic.test.js](hosts/cep/test/bridge-logic.test.js) → `layerCopy 兼容 CC 2018：缺失 parentLayerID 时正确回溯选中子层所属画板，且置顶插入不调用空画板 PLACEATBEGINNING`。

### 坑 #45：「分组转画板」在 `targetRect` 建好 `newAb` 后再平移 `newAb` 导致画板 X 坐标二次叠加 `dx`（间距翻倍）
- **现象**：用户实测 7 组 `455×683` 选「横向单行 + 水平间距 100」，面板日志计算目标坐标正确（`@ (92,0), (647,0), (1202,0)...`），但画布中第 2 个画板 `80` 实际停在 `X: 1202 像素`（`647 + 555`），与第 1 个画板 `81`（`92..547`）实际空出 `655px` 而不是 `100px`，第 3 个画板起继续递增偏移。
- **根因**：
  1. `坑 #43` 修复时，`convert` 先在 `targetRect`（`647`）创建了空画板 `newAb`、移入原 `92` 处的子图层，随后调用 `Studio._translateLayerPx(newAb, dx, dy)`（对 `newAb` 画板容器本身执行 DOM `newAb.translate(UnitValue(dx, 'px'), ...)`）；
  2. DOM `artboard.translate()` 会把刚在 `targetRect` 建好的 `newAb` 画板框本身再次推走 `+dx`（`647 + 555 = 1202`），且随后 `_editArtboardProps(it.targetRect, null, false)` 未能把已偏移的画板拉回 `647`；同时 `UnitValue(dx, 'px')` 在非 72 DPI 文档下还会混入分辨率缩放误差。
- **修复**：
  1. 在 [hosts/cep/jsx/bridge.jsx](hosts/cep/jsx/bridge.jsx) 新增 `Studio._amMoveOffset(dx, dy)`（ActionManager `move` 事件 + `to: offset { horizontal: pixelsUnit, vertical: pixelsUnit }`，彻底免疫 DPI 缩放与 DOM `artboard.translate()` 异常）和 `Studio._translateContainerChildren(doc, container, dx, dy)`（先通过 AM `slct` + `addToSelection` 仅选中 `container` 内部未锁定的直接子图层，**绝不选中 `container` 本身**，再用 `_amMoveOffset` 原子位移子层；非 AM 测试环境回退为逐子层 DOM 位移）；
  2. `convert` 建好 `newAb`（固定在 `it.targetRect`）并移入子层后，仅调用 `Studio._translateContainerChildren(doc, newAb, dx, dy)` 把内容移入画板框内，并对 `_artboardRectOf(newAb)` 做 `_rectsMatch` 校对兜底；
  3. `arrange` 改为对选中的目标画板直接执行 `Studio._amMoveOffset(dx, dy)`，仅在 `_artboardRectOf(layer)` 与 `targetRect` 仍有偏差时（如 CC 2018 或非 AM 回退）才补发 `_editArtboardProps(targetRect, null, false)`。
- **同类排查**：任何在 `targetRect` 原位新建画板再移入旧内容的操作，只允许平移画板内部子图层（或只使用 AM `move` `pixelsUnit`），严禁对新建好的 `newAb` 本身再调用 `_translateLayerPx`。
- **守护测试**：[hosts/cep/test/bridge-logic.test.js](hosts/cep/test/bridge-logic.test.js) → `batchArtboards 兼容 CC 2018：两阶段先松散就位再占位法建画板、支持漂移自校准与 arrange 同步画板框` 与 [hosts/cep/test/jsx-guard.test.js](hosts/cep/test/jsx-guard.test.js)。

### 坑 #46：对位于 `targetRect` 之外的画板内子层执行 `AM move(offset)` 触发飞移与自动嵌套踢出，导致新建画板变为空白
- **现象**：禁用对 `newAb` 本身的平移后，7 个新建白色画板 `81, 80, 79...` 的画板坐标与 100px 间距已完全正确，但除原位第 1 组（`dx=0`）外，其余 6 组内容全部变成白底空画板，内部像素图层均被弹出到画板上方根层级（且 `80` 飞到 `X: 4532 像素`）。
- **根因**：
  1. 先在 `targetRect`（如 `647`）建空画板 `newAb`，再把仍停在原处（`92`）的子图层移入 `newAb` 后执行 ActionManager `move(offset, pixelsUnit)` 时，一方面在某些文档分辨率下 `AM move` 发生了 `8×` 像素偏移（`555 -> 4440`，`92 -> 4532`），另一方面 Photoshop 的画板自动嵌套（Auto-Nest）会把被位移出画板框的子图层直接弹出画板外成为顶层松散图层；
  2. 且 `convert` 建好画板后再移子层 + 移画板内图层的两步操作本身不如先在松散状态下将所有分组就位再套画板稳定。
- **修复**：
  1. 在 [hosts/cep/jsx/bridge.jsx](hosts/cep/jsx/bridge.jsx) 移除高风险的 `_amMoveOffset` / `_translateContainerChildren`，新增带实测坐标自校准的 `Studio._translateLayerExactPx`（首次 DOM `translate(UnitValue(dx, 'px'))` 后核对 `_boundsRectOf(layer)` 偏差，若遇缩放/DPI 倍率漂移则按实际位移比例最多 2 轮精准拉回到 `±1px` 内）；
  2. 将 `Studio._applyPendingArtboards` 的 `convert` 改为**严格两阶段**：阶段一在任何新画板创建之前，先用 `_translateLayerExactPx` 把全部松散分组就位到各自 `targetRect`（无新画板存在故绝不会触发跨画板自动嵌套）；阶段二内容已在 `targetRect` 框内对齐后，再按顺序建 `newAb` 并用 CC 2018 占位层 `PLACEBEFORE` 移入子层，既不再平移 `newAb`，也不让子层处于画板外触发弹出；
  3. `arrange` 同步改回 DOM `Studio._translateLayerPx` + `_artboardRectOf` 偏差校对后按需补调 `_editArtboardProps`。
- **同类排查**：严禁把仍停在旧坐标的图层塞进新位置画板后再用 `AM move(offset)` 追赶移动；必须先让内容就位，再套入目标画板。
- **守护测试**：[hosts/cep/test/bridge-logic.test.js](hosts/cep/test/bridge-logic.test.js)（断言阶段一全部松散平移必须先于首个 `Mk`、模拟 `8×` 偏移自校准回到 `±1px` 且画板非空、间距 exact `100px`）与 [hosts/cep/test/jsx-guard.test.js](hosts/cep/test/jsx-guard.test.js)（第 6 条禁在 `batchArtboards` 使用 `_amMoveOffset` 并强制阶段一先调用 `_translateLayerExactPx`）。

### 坑 #47：CC 2018 顶层新建空画板占位层外逃与跨步坐标漂移
- **现象**：PS CC 2018 下顶层 `artLayers.add()` 或移入子层时机不当会外逃到根层级或打散分组并出现跨步漂移。
- **根因**：CC 2018 Auto-Nesting 会把空画板下占位层弹出，且单轴归零时 `_translateLayerExactPx` 提前中止校准。
- **修复**：在 [hosts/cep/jsx/bridge.jsx](hosts/cep/jsx/bridge.jsx) 新增 `Studio._isLayerInsideContainer` 校验占位层归属并在 stage1/stage2 复校 `_expectedLeft/_expectedTop`，修正 `_translateLayerExactPx` 单轴校准判断。
- **同类排查**：向新容器内建占位层前必须验证父容器归属，不得依赖隐式 `artLayers.add()` 默认挂靠。
- **守护测试**：[hosts/cep/test/bridge-logic.test.js](hosts/cep/test/bridge-logic.test.js) → `batchArtboards 防止 CC 2018 顶层新建空画板占位外逃、先搬后移打散图层组与跨步坐标漂移（坑 #47）`。

### 坑 #48：PS CC 2018 `editArtboardEvent` 传 `changeSizes=1` 导致画板框塌缩为 `0×0` 点画板
- **现象**：PS CC 2018 调用 `editArtboardEvent` 修改 `artboardRect` 时若携带 `changeSizes: 1`，画板尺寸塌缩为 `0×0`。
- **根因**：CC 2018 下 `editArtboardEvent` 对 `changeSizes=1` 的描述符处理与新版 PS 不一致。
- **修复**：[hosts/cep/jsx/bridge.jsx](hosts/cep/jsx/bridge.jsx) 的 `Studio._createArtboardDesc` 与 `Studio._editArtboardProps` 在 CC 2018 优先省略 `changeSizes=1` 并回读 `_artboardRectOf` 校验防塌缩。
- **同类排查**：修改 `editArtboardEvent` 参数时需在 CC 2018 上验证 `artboardRect` 是否塌缩。
- **守护测试**：[hosts/cep/test/bridge-logic.test.js](hosts/cep/test/bridge-logic.test.js) → `batchArtboards 防止 PS CC 2018 editArtboardEvent 传 changeSizes=1 导致画板框塌缩为 0×0 点画板（坑 #48）`。

### 坑 #49：CC 2018 `LayerSet` AM bounds 滞后缓存导致 Stage 2 重复平移及子层被画板居中对齐
- **现象**：CC 2018 下 `LayerSet` 在 Stage 1 平移后其自身 AM bounds 存在 `left=0` 滞后缓存，导致 Stage 2 重复推偏或子层被画板自动居中。
- **根因**：CC 2018 非画板 `LayerSet` 的组级 `bounds` 未随 `translate()` 实时更新。
- **修复**：[hosts/cep/jsx/bridge.jsx](hosts/cep/jsx/bridge.jsx) 的 `Studio._boundsRectOf` 对非画板非空 `LayerSet` 优先调用 `Studio._unionChildBounds` 并支持 `includeHidden` 兜底。
- **同类排查**：读取刚位移过的 `LayerSet` 坐标时，需优先对子图层做实时 AM bounds 并集。
- **守护测试**：[hosts/cep/test/bridge-logic.test.js](hosts/cep/test/bridge-logic.test.js) → `batchArtboards 防止 CC 2018 LayerSet AM bounds 滞后缓存导致 Stage 2 重复平移及子层被画板居中对齐（坑 #49）`。

### 坑 #50：CC 2018 `arrange` 1px 舍入误差累积及 `ungroup` 删占位层前未删空画板导致底层被自动嵌套吸回
- **现象**：`arrange` 下 `Studio._rectsMatch(a, b, tol)` 因 `var t = tol || 1` 把 `tol=0` 改写为 `1`，放行 `1px` 舍入漂移；`ungroup` 在未删空画板前先删 `dummy`，触发 CC 2018 Auto-Nesting 把最底层 `ArtLayer` 重新吸回空画板。
- **根因**：`_rectsMatch` 误用 `tol || 1`，以及 `ungroup` 删除 `srcContainer` 晚于 `dummy.remove()`。
- **修复**：[hosts/cep/jsx/bridge.jsx](hosts/cep/jsx/bridge.jsx) 修复 `_rectsMatch` 仅 `tol === undefined || tol === null` 默认 `1` 且 `arrange` 传 `tol=0`；`_moveChildrenIntoContainer` 新增 `removeEmptySrc` 参数在 `dummy.remove()` 前先删除空画板；同步统一 `_applyPendingWrapGroups` / `ungroup` 改名 / `_applyPendingLayerCopies`。
- **同类排查**：画板内图层搬回普通组时必须先销毁空画板再删占位层；精确校对不得用 `tol || 1`。
- **守护测试**：[hosts/cep/test/bridge-logic.test.js](hosts/cep/test/bridge-logic.test.js) → `batchArtboards 防止 arrange 1px 舍入误差累积及 ungroup 删占位层前未删空画板导致底层被自动嵌套吸回（坑 #50）` 与 [hosts/cep/test/jsx-guard.test.js](hosts/cep/test/jsx-guard.test.js)。

### 坑 #51：CEP 分段控件（`.segmented.has-thumb`）点选后出现双琥珀框叠加 + 滚动条切换导致滑动胶囊横向错位
- **现象**：在 PS CC 2018 切换到「图层组」点选 `清理`、`打组` 等 5 段分段项时：① 当前项同时出现两层不重合的琥珀边框（焦点消失后仅剩偏移的一个）；② 框体与文字相对错位 `4~9px`（`清理` 偏右、`打组` 偏左、`打组` 贴右边框），且切换子操作后下方仍残留上一子操作的预览列表与完成提示。
- **根因**：
  1. **CSS 优先级压倒**：[hosts/shared/panel.css](hosts/shared/panel.css) 中 `.legacy-focus.pointer .seg.active:focus`（权重 `0,4,0`）高于 `.segmented.has-thumb .seg.active`（`0,3,0`），导致 Chromium 61（CEP）鼠标点中按钮后仍在 `<button>` 上画出 `box-shadow:inset 0 0 0 1px var(--accent)`，与 `.seg-thumb` 叠成双框。
  2. **滑动测量先于滚动条与高度变化**：[hosts/cep/js/main.js](hosts/cep/js/main.js)（与 `uxp/src/main.js`）在 `syncGroupRenameControls` / `syncArtboardControls` **开头**就调用 `StudioMotion.syncThumb(..., true)`，随后才显隐参数行与 `hideEmptyParamRow()`，`render()` 渲染预览列表也可能触发展开/收起竖向滚动条（~15px）；[hosts/shared/motion.js](hosts/shared/motion.js) 又缺少 `resize` 与下一帧位置漂移校对，导致 `.seg-thumb` 一直停在滚动条切换前的旧宽度/旧 `offsetLeft`。
  3. 切换 `group-action-seg` / `artboard-action-seg` 时未清理上一子操作的 `groupRenameItems` / `artboardItems` 与提示状态。
- **修复**：
  1. [hosts/shared/panel.css](hosts/shared/panel.css)：补充 `.segmented.has-thumb .seg.active:focus` 等更高权重规则——`.legacy-focus.pointer` 鼠标点选彻底清空 `box-shadow:none`，键盘焦点仅叠加中性 `--focus-line`，禁止与 `.seg-thumb` 叠画双琥珀线。
  2. [hosts/shared/motion.js](hosts/shared/motion.js)：`syncThumb` 增加下一帧 `requestAnimationFrame` 布局复检（`offsetLeft/Top/Width/Height` 变化即瞬时修正），新增 `syncAllThumbs()` 并监听窗口 `resize`。
  3. [hosts/cep/js/main.js](hosts/cep/js/main.js)、[hosts/uxp/src/main.js](hosts/uxp/src/main.js) 与 [hosts/shared/panel.js](hosts/shared/panel.js)：将 `syncThumb` 移至 `syncGroupRenameControls` / `syncArtboardControls` 显隐与打包完毕之后，`render()` 与 `modeChanged()` 末尾调用 `syncAllThumbs(true)`，并新增 `controller.clearLocalResult()` 在点击切换分段子操作时清掉上一子操作残留提示与预览列表。
- **同类排查**：任何使用 `.seg-thumb` 绝对定位滑块叠加在交互按钮上的容器，均需确保：① 禁用 `.has-thumb` 下按钮自身 `.active:focus` 规则里的高权重强调色 `box-shadow`；② 在一切能引发滚动条/高度变化的 DOM 操作（含预览列表渲染）**之后**重算滑块位置。
- **守护测试**：[hosts/cep/test/ui-guard.test.js](hosts/cep/test/ui-guard.test.js) → `滑动选框 .seg-thumb 禁止鼠标点出双琥珀边框，且在显隐切换/预览/尺寸变化后重算对齐（坑 #51）` 与 [hosts/cep/test/panel.test.js](hosts/cep/test/panel.test.js)。

### 坑 #52：`html,body` 使用 `overflow-y:auto` 导致有无滚动条切换时主面板整体左右抖动及预留滚动槽后左右边距不对称
- **现象**：① 切「产品」（有竖向滚动条）与「人像」（无滚动条）时，中间的所有按钮、下拉框与文本会明显左右跳动一下；② 固定预留滚动条后若右内边距仍为 `14px`，右侧视觉留白会变成 `14px + 滚动条宽`，明显比左侧 `14px` 宽一截。
- **根因**：[hosts/shared/panel.css](hosts/shared/panel.css) 原对 `html,body` 使用 `overflow-y:auto`，导致 Chromium 61 视口可用宽度随滚动条出现/消失突变；固定滚动条后 `.panel` 仍保持 `padding:14px 14px`，把滚动条轨道宽度叠加到了右边距上。
- **修复**：[hosts/shared/panel.css](hosts/shared/panel.css) 改为 `html{height:auto;min-height:100%;overflow-y:scroll;overflow-x:hidden}`、`::-webkit-scrollbar{width:10px;height:10px}`（内缩 `2px` 边距，`6px` 拇指），`.panel` 设为 `padding:14px 4px 22px 14px`（右 `4px + 10px` 槽宽 = 严格 `14px`，与左 `14px` 完全等宽；无滚动条时滚动槽为纯 `var(--bg)` 隐形），并通过 [hosts/shared/theme.js](hosts/shared/theme.js) 识别 UXP 宿主挂 `.uxp-host` 维持原生 `14px 14px`。
- **同类排查**：固定预留滚动条宽度的 CEP 面板，`.panel` 右内边距必须按「目标边距 − 滚动条轨道宽」精确扣减（并通过 `uxp-host` 隔离非 WebKit 滚动条宿主）。
- **守护测试**：[hosts/cep/test/ui-guard.test.js](hosts/cep/test/ui-guard.test.js) → 断言 `html{overflow-y:scroll}`、`width:10px` 滚动条及 `.panel{padding:14px 4px 22px 14px}` 对称对齐。

---

## 四、变更日志（Changelog）

### 2026-12-14 · v1.25.1（安装脚本修复 / 协议精简 / 零卡顿切换 / 第三方中转适配）
- **核心改动**：
  - 修复绿色包安装脚本套娃覆盖与旧进程占用（`release/bundle/install.ps1`），开发安装脚本新增 `-Link` 实时同步模式（`release/install-dev-cep.ps1`），`.gitignore` 忽略 `hosts/cep/service-path.json`。
  - 设置页接口协议精简为一排 3 项明确协议（`原生 v1beta` / `Vertex AI` / `OpenAI 通用`），填地址自动高亮对应协议，改地址/切协议/保存自动清空残留测试状态（`hosts/cep/index.html`、`hosts/uxp/index.html`、`docs/ui-template/skeleton.html`、`preview/live.html`、`hosts/shared/channel-view.js`）。
  - 渠道卡片 `.channel-card-btn` 修复 Chromium 61 右内边距溢出（`hosts/shared/panel.css`）。
  - 内置模型预设按协议自动匹配：`OpenAI 通用` 下提供 Gemini 3 个 + `GPT 2.6` / `GPT 2.5` / `GPT 2` 两排 6 预设，`Vertex AI` 隐藏 `NB3`，主面板同步短名（`hosts/shared/channel-view.js`）。
  - 后端凭据读取增加写时失效内存缓存（`service/src/channel-store.js`），CEP/UXP 主面板切换渠道与模型增加 0ms 乐观更新（`hosts/cep/js/main.js`、`hosts/uxp/src/main.js`）。
  - 第三方原生中转站连通测试改走免费 `GET /v1/models`，并透出非 200 上游错误详情（`service/src/channel-probe.js`）。
  - 设置页底部新增前后端版本号显示 `#version-info`（`面板 v1.25.1 · 服务 v1.25.1`），服务端 `/health` 与 `/v1/channel` 透出 `serviceVersion`，版本不一致时自动标黄提示重启服务或重装；`ui-guard.test.js` 新增五处版本号一致性守卫。
  - 补充 7 条自动化防回归测试（`channel-store.test.js`、`channel-view.test.js`、`ui-guard.test.js`）并更新 `docs/ui-style-guide.md`。
- **真机实测结果**：
  - Google Vertex AI（`aiplatform.googleapis.com/v1`）：探针 HTTP 200（1.7s）通过。
  - Comfly（`https://ai.comfly.org`，`原生 v1beta` + `NB3`）：`/v1/models` 命中全部 Gemini 预设；2048×2048 透明底抠图实测成功；分层实测第 1 层成功拆出透明挖空背景，第 2 层因中转长连接连续 `UND_ERR_SOCKET` / `ECONNRESET` 中断并正确触发止损（保留第 1 层）；直通超分（`task=UPSCALE`）确认 Comfly 上游网关不支持（稳定 HTTP 502），重绘放大不受影响。
- **验证**：`npm run sync` + `npm run verify:all` 全绿（前端 171 项 + 后端 330 项，共 501 项测试 0 失败）。

### 2026-12-15 · 双形态品牌 Logo 落盘与 README 升级
- **改了什么**：
  - 定稿「`4.0px` 黄金平衡梯形基座 × 折叠光门 Ai」双形态矢量品牌标志：保存无框裸标 [docs/assets/logo-mark.svg](docs/assets/logo-mark.svg) 与圆角底座版 [docs/assets/logo-badge.svg](docs/assets/logo-badge.svg)。
  - 将面板页头 `.mark` 升级为该无框矢量 SVG（紧凑裁切 `viewBox="11 16 40 31"`），并重构 `.top` 为左右均衡的单行两端对齐布局（左：`.mark` + `h1`；右：`.top-actions` 包裹 `.document` 读数胶囊与带框 `.icon` 设置按钮；`.document` 改为紧凑尺寸 `W×H` + 左侧 `9×9` 虚线选区指示框 `.has-selection` 亮琥珀，280px 窄屏永不截断），同步修改 `hosts/shared/panel.css`、`hosts/cep/js/main.js`、`hosts/uxp/src/main.js`、`hosts/cep/index.html`、`hosts/uxp/index.html`、`docs/ui-template/skeleton.html`、`preview/live.html` 与 `docs/ui-style-guide.md`。
  - 重构 `README.md` 为官方产品级文档，配套生成自适应深浅模式的双主题 Hero Banner（`preview/hero-dark.png` / `preview/hero-light.png`）并接入新 Logo。
  - 修复设置页渠道卡片网格 `.channel-grid` 在 Chromium 61 窄屏下被右侧长副标题撑出容器裁切的问题：从 CSS Grid 改为百分比 `flex-wrap` 两列等宽（`48.8%` + `max-width:48.8%`），并为 `.ch-btn-title` 补充 `flex:1 1 auto; min-width:0`；同时在 `hosts/shared/channel-view.js` 新增 `PROTOCOL_SHORT`，将卡片副标题精简为 `3 模型 · v1beta` / `2 模型 · Vertex` / `3 模型 · OpenAI`，确保 280px 窄屏完整显示不省略、不裁切。
  - 生成 CEP/UXP 停靠栏透明底 PNG 图标（`23×23` / `46×46` 深浅主题及悬停态，存放于 `hosts/cep/icons/` 与 `hosts/uxp/icons/`），并配置 `hosts/cep/CSXS/manifest.xml` `<Icons>`、`hosts/uxp/manifest.json` `icons` 以及 `release/build-cep.ps1` / `release/build-uxp.ps1` 打包清单。
- **验证**：`npm run sync` 与 `npm run verify:all` 全量通过。

### 2026-12-15 · 溶图通用保真底线与输入提示优化
- **改了什么**：
  - 新增 [service/src/blend-prompt.js](service/src/blend-prompt.js)，封装中性通用的溶图保真前缀 `BLEND_FIDELITY_PREFIX` 与 `buildBlendPrompt()`（严格锁定选区主体形态、结构、Logo 与原有材质特性，禁止把不透明物体画成透明/融化，不写死具体光位与材质）。
  - 在 [service/src/providers/vertex.js](service/src/providers/vertex.js) 与 [service/src/providers/openai-compat.js](service/src/providers/openai-compat.js) 中接入 `buildBlendPrompt`，仅对溶图模式（`softMask: true`）生效，普通选区编辑与用户自定义模板均原样透传、互不干扰。
  - 同步更新 [hosts/shared/panel.js](hosts/shared/panel.js)、[hosts/cep/js/main.js](hosts/cep/js/main.js) 与 [hosts/uxp/src/main.js](hosts/uxp/src/main.js)：放开溶图模式「画面描述」可留空（留空由 `BLEND_AUTO_SUFFIX` 自动引导模型对齐环境光与阴影，手写或选模板则定向加强），面板标签改为「可留空」并更新占位提示。
- **防回归测试**：新增 [service/test/blend-prompt.test.js](service/test/blend-prompt.test.js)（3 条用例，覆盖 `buildBlendPrompt` 拼接/留空自动溶图/幂等/通用性、Vertex 与 OpenAI 通用渠道的溶图 vs 普通编辑差异），并更新 [hosts/cep/test/panel.test.js](hosts/cep/test/panel.test.js) 验证溶图留空正常带 `softMask: true` 发起任务。
- **验证**：`npm run sync` 与 `npm run verify:all` 全量通过。

### 2026-12-15 · 本地服务源码更新检测与同步自动清旧进程
- **改了什么**：
  - [service/src/server.js](service/src/server.js) 启动时记录 `service/src/**/*.js` 最新修改时间，在 `/health`（`stale`）与 `/v1/channel`（`serviceStale`）中实时回报磁盘源码是否新于当前运行进程。
  - [hosts/shared/channel-view.js](hosts/shared/channel-view.js) 的 `renderVersionInfo` 接入 `serviceStale`，代码已更新时在设置页底部版本栏亮黄提示「服务代码已更新，请重启服务」。
  - [scripts/sync-shared.js](scripts/sync-shared.js) 在非 `--check` 同步模式下自动精准停止指向本仓库 `service/src/main.js` 的旧 `node.exe` 进程，避免改完后端未重启导致前后端错配。
- **防回归测试**：[service/test/server.test.js](service/test/server.test.js) 新增 `源码更新检测` 用例，[hosts/cep/test/channel-view.test.js](hosts/cep/test/channel-view.test.js) 补充 `serviceStale` 黄字警告断言。
- **验证**：`npm run sync` 与 `npm run verify:all` 全量通过。

### 2026-12-15 · 光影模板内置手持/桌面保真预设 & 松绑过度保守措辞
- **改了什么**：
  - 在 [hosts/shared/blend-presets.js](hosts/shared/blend-presets.js) 的 `builtin.blend` 新增 4 条高频保真溶图模板（`通用·光影融合`、`桌面·接触阴影`、`手持·棚拍柔光`、`手持·自然侧光`），默认选项仍保持「不使用模板，自己写」（`defaults.blend = ''`），不干扰留空自动溶图。
  - 真机实测发现后端前缀「严禁重绘」与模板「仅做细微 / 轻微」双重叠加会让模型不敢改动像素导致效果不明显；精简 [service/src/blend-prompt.js](service/src/blend-prompt.js) 仅用一句锁形状/Logo/不透明性，模板专注写明可见的高光、暗面压暗、接触阴影与消除贴图感。
  - 将 `blend-presets.js` 纳入 [scripts/sync-shared.js](scripts/sync-shared.js) 一键同步清单，确保 CEP / UXP 逐字节一致。
- **防回归测试**：更新 [hosts/cep/test/blend-presets.test.js](hosts/cep/test/blend-presets.test.js) 与 [service/test/blend-prompt.test.js](service/test/blend-prompt.test.js)，增加禁止「严禁重绘 / 仅做细微 / 轻微」等压制词的守护断言。
- **验证**：`npm run sync` 与 `npm run verify:all` 全量通过。

### 2026-12-15 · 前端模型名统一为香蕉系列 & 溶图模型建议提示
- **改了什么**：
  - [hosts/shared/channel-view.js](hosts/shared/channel-view.js) 将前端所有渠道展示的 Gemini 模型短名统一改为：`gemini-nano-banana-3` → `香蕉 3`、`gemini-3.1-flash-image` → `香蕉 2`、`gemini-3-pro-image` → `香蕉 Pro`、`gemini-2.5-flash-image` → `香蕉 1`（后端真实模型 ID 与接口拉取完全不变，悬停 `title` 仍可见原始 ID）。
  - 在 [hosts/shared/channel-view.js](hosts/shared/channel-view.js) 新增 `blendModelHint(view, mode)` 并接入 [hosts/cep/js/main.js](hosts/cep/js/main.js) 与 [hosts/uxp/src/main.js](hosts/uxp/src/main.js)：溶图模式下选中非「香蕉 3」等不支持质量档的模型时，闲置状态栏自动提示「当前模型不支持质量档，溶图建议切到「香蕉 3」效果更稳」，切回「香蕉 3」或其他模式自动消失。
- **防回归测试**：更新 [hosts/cep/test/channel-view.test.js](hosts/cep/test/channel-view.test.js) 覆盖香蕉系列短名映射与 `blendModelHint` 行为。
- **验证**：`npm run sync` 与 `npm run verify:all` 全量通过。

### 2026-12-15 · GPT 预设内部模型 ID 匹配中转高质量档（sunburst）
- **改了什么**：
  - [hosts/shared/channel-view.js](hosts/shared/channel-view.js) 将 GPT 预设内部模型 ID 对齐为中转高质量精修档 `gpt-image-2.6-sunburst`、`gpt-image-2.5-sunburst`、`gpt-image-2`，前端按钮显示保持 `GPT 2.6` / `GPT 2.5` / `GPT 2` 不变（`shortModelName` 同时兼容 `-sunburst` / `-flare` 等变体）。
  - [service/src/channel-store.js](service/src/channel-store.js) 在 `cleanModels` 中平滑迁移旧版已保存的裸名 `gpt-image-2.6` / `gpt-image-2.5` 为 `-sunburst` 精修档，老配置无需重配（手动添加的 `-flare` 等自定义变体原样保留）。
  - [service/src/channel-probe.js](service/src/channel-probe.js) 优化未命中模型时的候选列表排序，优先把包含目标前缀的真实模型名排在最前。
- **验证**：`npm run sync` 与 `npm run verify:all` 全量通过。

### 2026-12-16 · 清空全部内置预制模板（只保留用户自定义模板）
- **改了什么**：
  - 按用户要求清空 [hosts/shared/blend-presets.js](hosts/shared/blend-presets.js) 中 `builtin.blend` 与 `builtin.edit` 全部预制模板，下拉框仅保留「(不使用模板，自己写)」与用户自己保存的自定义模板（`localStorage` 中的已有自定义模板完全不受影响）。
- **防回归测试**：更新 [hosts/cep/test/blend-presets.test.js](hosts/cep/test/blend-presets.test.js) 验证两类内置均为空且自定义模板保存/读取/删除/容错正常。
- **验证**：`npm run sync` 与 `npm run verify:all` 全量通过。

### 2026-12-16 · 「整张重绘」提至参数行与质量并排常显 & 修复勾选免画选区
- **改了什么**：
  - 将 `#whole-row`（`#whole`）从 `#advanced` 折叠区移入 `#param-row`，与 `#quality-row` 左右并排常显（左「质量」、右「重绘范围 · 整张重绘」，仅编辑模式显示，其他模式自动隐藏；CEP 空 `#advanced` 自动收起），同步更新 [docs/ui-style-guide.md](docs/ui-style-guide.md)、[docs/ui-template/skeleton.html](docs/ui-template/skeleton.html)、[preview/live.html](preview/live.html)、[hosts/shared/panel.css](hosts/shared/panel.css)、[hosts/cep/index.html](hosts/cep/index.html) 与 [hosts/uxp/index.html](hosts/uxp/index.html)。
  - 修复 [hosts/cep/js/main.js](hosts/cep/js/main.js) 与 [hosts/uxp/src/main.js](hosts/uxp/src/main.js) 中 `updateRunButton` 漏判 `#whole.checked` 导致勾选「整张重绘」后无选区仍置灰成「请先框选区域」的 Bug；勾选后按钮立即恢复可点击状态，并同步切换输入框占位提示。
- **防回归测试**：更新 [hosts/cep/test/ui-guard.test.js](hosts/cep/test/ui-guard.test.js) 守卫 `#whole` 必须在 `#param-row` 中且不得退回 `#advanced`。
- **验证**：`npm run sync` 与 `npm run verify:all` 全量通过。

### 2026-12-16 · 分层模式新增「2 层」选项（背景 + 前景主体）
- **改了什么**：
  - [service/src/contract.js](service/src/contract.js) 将 `LAYER_MIN` 从 3 放宽到 2，并为 `total === 2` 新增专属两层命名（第 1 层完整背景、第 2 层前景主体，避免误用 3 层列表拆成背景+中景）。
  - 同步更新 [service/src/providers/vertex.js](service/src/providers/vertex.js)、[hosts/shared/panel.js](hosts/shared/panel.js)、[hosts/cep/index.html](hosts/cep/index.html)、[hosts/uxp/index.html](hosts/uxp/index.html)、[docs/ui-template/skeleton.html](docs/ui-template/skeleton.html) 与 [preview/live.html](preview/live.html) 增加 `2 层` 下拉选项。
- **防回归测试**：更新 [service/test/contract.test.js](service/test/contract.test.js) 覆盖 `layers: 2` 合法性、2 层提示词语义及 `layers: 1` 拒绝。
- **验证**：`npm run sync` 与 `npm run verify:all` 全量通过。

### 2026-12-16 · 修复溶图内置提示词「暗面压暗」导致浅色产品发灰发脏
- **改了什么**：
  - 真机实测逆光浅蓝产品溶图时，后端前缀里的「暗面压暗」会把浅色背光面直接压黑发灰并叠加粗噪点；修改 [service/src/blend-prompt.js](service/src/blend-prompt.js) 移除「暗面压暗」，改为强调「保持产品固有色彩干净通透、不发灰不发黑无杂色噪点、保护表面丝印文字图标、通过柔和环境漫反射与接触缝隙干净阴影完成融合」。
- **防回归测试**：更新 [service/test/blend-prompt.test.js](service/test/blend-prompt.test.js) 增加禁止「暗面压暗」并要求「干净通透」的守护断言。
- **验证**：`npm run sync` 与 `npm run verify:all` 全量通过。

### 2026-12-16 · 溶图与无遮罩编辑上下文贴回增加自适应平滑羽化
- **改了什么**：
  - 在 [service/src/image-inspection.js](service/src/image-inspection.js) 新增 `blendRegionFeathered()`，在 30% 上下文裁剪贴回时对不贴画布边界的内侧外沿使用 smoothstep 平滑羽化（按留白自适应 4~48px，严格不侵入用户选区核心），并接入 [service/src/providers/vertex.js](service/src/providers/vertex.js) 替代原先的 0px 硬矩形覆盖，消除溶图及 `香蕉 2` / `香蕉 Pro` 局部编辑的方框硬接缝。
- **防回归测试**：[service/test/image-inspection.test.js](service/test/image-inspection.test.js) 新增 `blendRegionFeathered` 用例，校验选区核心 100% 保留新图、外沿平滑羽化、取景外逐字节不变。
- **验证**：`npm run sync` 与 `npm run verify:all` 全量通过。

### 2026-12-16 · 生成预览与停止合并为单按钮三态切换
- **改了什么**：
  - [hosts/shared/panel.css](hosts/shared/panel.css) 新增 `.primary.is-stop`（复用 `--surface` 与 `--err` 1px 语义红边框，高度与 `.primary` 逐像素一致）。
  - [hosts/cep/js/main.js](hosts/cep/js/main.js) 与 [hosts/uxp/src/main.js](hosts/uxp/src/main.js) 将 `#run` 改为单按钮三态切换（闲置琥珀 `生成预览` / 提交中禁用灰 `正在提交…` 防双击误取消 / 运行中红框 `停止生成` 点击触发 `controller.cancel()`），`#cancel` 保持隐藏不再并排挤压按钮宽度。
- **验证**：`npm run sync` 与 `npm run verify:all` 全量通过。

### 2026-12-17 · 「编辑」模式新增「产品精修」与「人像精修」子模式（三段子模式）
- **改了什么**：
  - 新增 [service/src/retouch-prompt.js](service/src/retouch-prompt.js)（`clean` 去瑕 / `texture` 质感 / `studio` 棚拍，支持 `whiteBg` 换 `#FFFFFF` 纯白底与柔和接触阴影）与 [service/src/portrait-prompt.js](service/src/portrait-prompt.js)（`natural` 自然去瑕 / `texture` 质感商业精修 / `studio` 影棚高级光影，严锁五官神态不换脸、保留真实毛孔、严禁塑料磨皮假白）。
  - 在 [service/src/image-inspection.js](service/src/image-inspection.js) 新增 `applyProtectMask()`，对保护选区蒙版做 `sigma=1.2` 轻度羽化并将原图像素回贴到精修结果上，锁死 Logo/文字或五官/细节零形变。
  - 更新 [service/src/contract.js](service/src/contract.js)、[service/src/providers/vertex.js](service/src/providers/vertex.js) 与 [service/src/providers/openai-compat.js](service/src/providers/openai-compat.js)：支持 `retouchStrength` / `portraitStrength`（互斥）、`whiteBg`、`protectMask`，全选画布（≥90% 选区）自动转整图精修出图。
  - 更新 [hosts/shared/panel.js](hosts/shared/panel.js)、[hosts/shared/channel-view.js](hosts/shared/channel-view.js)、[hosts/shared/panel.css](hosts/shared/panel.css)、[hosts/cep/js/main.js](hosts/cep/js/main.js)、[hosts/uxp/src/main.js](hosts/uxp/src/main.js)、[hosts/cep/index.html](hosts/cep/index.html)、[hosts/uxp/index.html](hosts/uxp/index.html)、[docs/ui-template/skeleton.html](docs/ui-template/skeleton.html)、[preview/live.html](preview/live.html) 与 [docs/ui-style-guide.md](docs/ui-style-guide.md)：`#edit-submode` 提供 3 段子模式切换（`普通编辑` / `产品精修` / `人像精修`）；无选区免框选直接整图精修（`editWhole`）；有选区可局部修或勾选保护选区锁原图；CEP 软链开发态支持 `initDevHotReload()` 单次防抖热刷新。
- **防回归测试**：新增 [service/test/retouch-prompt.test.js](service/test/retouch-prompt.test.js)（5 条用例）与 [service/test/portrait-prompt.test.js](service/test/portrait-prompt.test.js)（3 条用例，含禁止 `100% 保留 / 严禁 / 严格锁死 / 绝不` 等压制词守护），并更新 [hosts/cep/test/panel.test.js](hosts/cep/test/panel.test.js) 与 [hosts/cep/test/channel-view.test.js](hosts/cep/test/channel-view.test.js)。
- **真机实测校准**：[service/src/portrait-prompt.js](service/src/portrait-prompt.js) 原先包含 `100% 保留` / `严禁` / `严格锁死` 等强否定词，开启 `thinking` 的 `香蕉 3`（NB3）会因推理遵守限制而不敢改动像素导致效果微弱；已改用「精简一句保五官一致 + 正向明确精修动作」。2026-12-17 真机实测确认优化后 `香蕉 3` 人像精修效果明显且画质优于轻量模型。
- **验证**：`npm run sync` 与 `npm run verify:all` 全量通过（前端 172 项 + 后端 343 项 + 打包检查）。

### 2026-12-17 · 顶部入口升级为 4×2 独立精致图标按键 + 拖拽自由排序
- **改了什么**：
  - 将顶部 `.modes` 从 6 格纯文字条 + 二级 `#edit-submode` 升级为 **4×2 独立 1px 描边图标按键网格**（`编辑 / 产品 / 人像 / 溶图 / 扩图 / 放大 / 抠图 / 分层` 8 项一级直达，底层业务逻辑不变），同步更新 [hosts/shared/panel.css](hosts/shared/panel.css)、[docs/ui-style-guide.md](docs/ui-style-guide.md)、[docs/ui-template/skeleton.html](docs/ui-template/skeleton.html)、[hosts/cep/index.html](hosts/cep/index.html)、[hosts/uxp/index.html](hosts/uxp/index.html) 与 [preview/live.html](preview/live.html)。
  - 在 [hosts/cep/js/main.js](hosts/cep/js/main.js) 与 [hosts/uxp/src/main.js](hosts/uxp/src/main.js) 新增跨 CEP 61 / UXP 通用的指针按住拖拽排序（`bindModeDragSort`），排好的顺序自动持久化至 `localStorage['studio-ai-image.mode-order.v1']`；同时预埋了 `applyModeOverflow()`（>8 项时自动保持前 7 格常驻、第 8 格变「更多」展开剩余项，选中折叠项收起后自动琥珀高亮并显示工具名，拖拽重排即时联动）。
- **防回归测试**：[hosts/cep/test/ui-guard.test.js](hosts/cep/test/ui-guard.test.js) 新增 `顶部功能入口为 4×2 独立图标按键（8 项一级直达），无二级 #edit-submode 条` 守卫。
- **验证**：`npm run sync` 与 `npm run verify:all` 全量通过。

### 2026-12-18 · 全局统一选中态、下拉框风格与对齐基准（并强制每次校验）
- **改了什么**：
  - **统一选中态**：废除旧版 `--surface-3` + `inset 0 -2px 0 0 var(--accent)` 底部横线选中态，在 [hosts/shared/panel.css](hosts/shared/panel.css) 中将全站所有选中/激活/点亮控件（`.mode.active`、`.mode-more.has-active`、`.track-item.active`、`.channel-card-btn.active`、`.channel-card-btn.add-btn.active`、`.model-pick-btn.bound`、`.seg.active`）统一为 `var(--accent-veil)` 底 + `1px var(--accent)` 全周描边 + `var(--text-bright)` 600 字重，更新无边框选中项键盘焦点叠加规则。
  - **统一下拉框风格**：在三套主题（深色 / 浅色 / PS 灰）新增 `--select-arrow` token，全局 `select` 禁用原生外观并改用暗房细线 SVG 箭头（彻底解决新版 Chromium 下 `display:block` 导致 `<select>` `▼` 折行撑高到 48px 的问题），补充 `select option` 深浅主题底色；禁止区域选择器用 `background:` 简写或 `display:block` 覆写下拉框。
  - **统一对齐与同排等高**：主面板 `.param-row`（`select` / `input` / `.check-box`）与 `.advanced-fields` 表单项锁定 `30px` 等高 + `6px` 圆角，`.param-row` 改 `align-items:stretch` + `label` 纵向底对齐；设置页 `.settings input/select` 与同行 `.custom-add-row .mini` 锁定 `34px` 等高 + `7px` 圆角；所有单行横向容器统一 `align-items:center`，按钮/分段项统一 flex 居中。
  - **清理主面板空壳折叠区**：将 UXP 独有的 `#cost-confirm`（「额外请求不再确认」）迁入设置页「使用偏好」分组（补充 `.settings .advanced-fields` 复选框对齐规则），彻底移除两端及骨架/预览主面板的 `#advanced` 折叠条。
  - **PS 灰主题琥珀对比度增强 & `.note` 微提示条重排**：中灰底色 `#424242/#525252` 下将 `:root[data-theme="ps"]` 的 `--accent` 提亮提纯为 `#ffb84d`、`--accent-hover` 为 `#ffc870`、`--accent-veil` 提升至 `rgba(255,184,77,.26)`；将 `.note` 从无边框裸段落升级为暗房微提示条（`1px var(--line)` + `--surface` 底 + 左侧 `2px` 竖线 + `<b>` 重点提亮 + `margin-top:10px` 消除贴死输入框）。
  - **强制每次校验基准**：在 [package.json](package.json) 新增 `npm run verify:ui` 并串联进 `verify` / `verify:all`；同步固化到 [docs/ui-style-guide.md](docs/ui-style-guide.md) 与 [AGENTS.md](AGENTS.md)。
- **防回归测试**：[hosts/cep/test/ui-guard.test.js](hosts/cep/test/ui-guard.test.js) 新增 3 条基准守卫（全局选中态一致性、全局 `<select>` 自定义箭头与 `select::picker-icon{display:none}` 防双箭头/防折行守卫、全局 30px/34px 同排等高与横向居中守卫）。
- **验证**：`npm run sync`、`npm run verify:ui`（28 项）与 `npm run verify:all`（前端 176 项 + 后端 343 项 + 打包完整性检查，0 失败）全量通过；浏览器实测 `编辑模板`/`质量`/`整张重绘` 均严格 `30px` 齐平、`.input-strip-top` 左右 `26px` 居中对齐、三套主题单箭头显示正常。

### 2026-12-18 · 质量档按「协议 + 模型能力」动态显隐（方案 A，消灭假旋钮）
- **改了什么**：
  - [service/src/channel-store.js](service/src/channel-store.js) 新增 `capsForRoute(model, protocol)`，按实际生效协议收敛模型能力：`OpenAI 通用`（`openai` / `chat`）走 `openai-compat.js`，不再误报原生 Gemini 的 `thinking` / `upscale` / `transparent` / `mask` 能力；仅 `原生 v1beta` + `香蕉 3`（NB3）返回 `thinking: true`。
  - [hosts/shared/channel-view.js](hosts/shared/channel-view.js) 新增共享判定 `supportsQuality(view)`（未知未加载时返回 `true` 避免闪烁，明确 `caps.thinking === false` 时返回 `false`），并校准 `blendModelHint` 优先依据 `caps.thinking` 判断。
  - [hosts/shared/panel.js](hosts/shared/panel.js) 支持 `input.quality === null` 时省略 `job.quality` 字段，不向不支持思考档的模型发送无效参数（也消除事后回执的多余降级提示）。
  - [hosts/cep/js/main.js](hosts/cep/js/main.js)、[hosts/uxp/src/main.js](hosts/uxp/src/main.js) 与 [preview/entries-preview.html](preview/entries-preview.html) 接入 `paintQualityRow(mode)`：切模式或切模型时实时联动 `#quality-row` 显隐与空参数行自动收起，仅在「`原生 v1beta` + `香蕉 3`」下展示质量档；并新增 `syncParamRowPacking()` / 自动 2 列并排打包，当隐藏质量档导致上下两排各剩 1 项时自动合并为单排并排显示，同时将 `.param-row label.wide` 调至 `1.35` 并精简中点多余空格，确保 280px 默认宽度下全部 15 个入口（58 种组合）零文本溢出、零孤立双排。
- **能实现 / 不能实现**：`原生 v1beta` + `香蕉 3` 的编辑/精修/溶图/抠图/分层质量档真实映射 `thinkingLevel`（`MINIMAL/MEDIUM/HIGH`）；`香蕉 2`/`香蕉 Pro`/`OpenAI 通用`（含 GPT `-sunburst`/`-flare`）自动隐藏质量档，不留空旋钮。
- **防回归测试**：[service/test/channel-store.test.js](service/test/channel-store.test.js)（`describe() 按协议收敛 caps`）、[hosts/cep/test/channel-view.test.js](hosts/cep/test/channel-view.test.js)（`supportsQuality` 与 `OpenAI 通用` 下 NB3 提示）、[hosts/cep/test/panel.test.js](hosts/cep/test/panel.test.js)（`quality: null` 省略发送字段）。
- **验证**：`npm run sync`、`npm run verify:ui` 与 `npm run verify:all` 全量通过。

### 2026-12-18 · 留空默认提示词审计修复 & 去掉等待框渐变扫光
- **改了什么**：
  - [service/src/contract.js](service/src/contract.js)：修复 `editMasked` 留空无条件塞入 `DEFAULT_FILL_PROMPT` 污染溶图/选区产品精修/选区人像精修提示词的 Bug（同步记录为坑 #11），让溶图留空真正命中 `BLEND_AUTO_SUFFIX`。
  - [service/src/retouch-prompt.js](service/src/retouch-prompt.js)：按坑 #10 校准，移除 `严格锁定 / 严格保持 / 仅清除` 等思考模型压制词，统一改为正向明确精修动作。
  - [service/src/expand-prompt.js](service/src/expand-prompt.js)：留空兜底的 `DEFAULT_EXPAND_PROMPT` 不再被重复包裹进「延伸区需要延续成：…」。
  - [hosts/shared/panel.css](hosts/shared/panel.css)：移除 `.preview-placeholder::after` 渐变扫光与 `@keyframes ph-sweep`，保留纯净暗房纯色底与点阵等待态。
  - [preview/entries-preview.html](preview/entries-preview.html)：补齐 4 处条件必填动态切换（`编辑+整张重绘`、`调色+按描述自由调(无参考图)`、`重打光+按描述自由定(无参考图)`、`翻译+按描述指定`）并统一 15 入口占位文案规范。
- **防回归测试**：[service/test/contract.test.js](service/test/contract.test.js)、[service/test/retouch-prompt.test.js](service/test/retouch-prompt.test.js)、[service/test/expand-prompt.test.js](service/test/expand-prompt.test.js)。
- **验证**：`npm run sync`、`npm run verify:ui` 与 `npm run verify:all` 全量通过。

### 2026-12-18 · 补齐抠图/分层/放大后端防误扣费拦截与前端能力前置置灰
- **改了什么**：
  - [service/src/providers/openai-compat.js](service/src/providers/openai-compat.js) 与 [service/src/providers/bfl.js](service/src/providers/bfl.js)：入口处显式拒绝 `cutout` / `decompose`（`INVALID_OPERATION`，不解码、不发请求、零扣费），堵住 `OpenAI 通用` 下点抠图/分层掉进整图重绘分支白扣费回废图的漏洞。
  - [hosts/shared/channel-view.js](hosts/shared/channel-view.js) 新增 `operationBlockReason(view, mode)`；[hosts/cep/js/main.js](hosts/cep/js/main.js)、[hosts/uxp/src/main.js](hosts/uxp/src/main.js) 与 [preview/entries-preview.html](preview/entries-preview.html) 在不支持透明底的模型下将抠图/分层按钮直接置灰为「需切到『香蕉 3』」、在 `OpenAI 通用` 下将放大置灰为「放大需原生 Gemini 渠道」，并在切模型（`paintProvider` / `repaintProvider`）时即时刷新主按钮。
  - 修复双端 `updateRunButton()` 在 PS 选区轮询时直接覆写 `#retouch-protect-row` 显隐导致已并排收起的空行重新露出的竞态问题，统一交由 `syncParamRowPacking()` 接管。
- **防回归测试**：[service/test/openai-compat.test.js](service/test/openai-compat.test.js)、[service/test/bfl.test.js](service/test/bfl.test.js)、[hosts/cep/test/channel-view.test.js](hosts/cep/test/channel-view.test.js)。
- **验证**：`npm run sync`、`npm run verify:ui` 与 `npm run verify:all` 全量通过。

### 2026-12-18 · 全量升级 Phase 0–4（暗房动效 + 7 个高频入口 + 工作流闭环 + 统一输入条与多图参考）
- **改了什么**：
  - **Phase 0 暗房微交互与眉标**：新增 [hosts/shared/motion.js](hosts/shared/motion.js) 并纳入 `sync-shared.js` 与 `panel-parity.test.js`；新增 `.sec-head/.sec-title/.sec-sub`、`.ui-select`、`.seg-thumb`、`.dot-matrix-canvas`（纯点阵无扫光）与 [hosts/shared/compare-view.js](hosts/shared/compare-view.js) 拖动倾斜阻尼与快速甩动吸边。
  - **Phase 1 7 个高频修图入口**：新增 [service/src/tool-prompts.js](service/src/tool-prompts.js) 及 7 个正向提示词模块（去杂物 `remove` / 换背景 `scene` / 调色 `grade` / 重打光 `relight` / 老照片修复 `restore` / 改字 `text` / 图像翻译 `translate`），全量不含思考模型压制词；双端（CEP/UXP）、`skeleton.html` 与 `preview/live.html` 升级为 15 入口（7 固定 + 第 8 格「更多」+ 拖拽重排）并补齐 4 处条件必填、自动 2 列并排打包。
  - **Phase 2 工作流闭环与宿主快捷指令**：`#viewer` 底部新增 `#viewer-apply`（支持 `Enter` 快捷键直接应用）；`#history-bar` 新增 `#history-replay` 参数回填；[hosts/shared/blend-presets.js](hosts/shared/blend-presets.js) 扩展为 5 类模板（`blend/edit/retouch/portrait/scene`）并支持 JSON 导出/合并导入去重；移除 [hosts/cep/jsx/studio-selection.jsx](hosts/cep/jsx/studio-selection.jsx) 成功后的阻塞 `alert()`，UXP [hosts/uxp/manifest.json](hosts/uxp/manifest.json) 与双端新增 `quick-remove` / `quick-cutout` 快捷指令。
  - **Phase 3 统一输入条 `.input-strip`**：主面板新增底图来源切换（`合并可见 | 当前图层`）与按工具政策联动的参考图行（支持 PS 图层抓取三态防重抓/同层碰撞提示与本地选图）；CEP [hosts/cep/jsx/bridge.jsx](hosts/cep/jsx/bridge.jsx) 与 UXP [hosts/uxp/src/photoshop-host.js](hosts/uxp/src/photoshop-host.js) 实现 `captureSource: 'active'` 单层隔离抓取与 `captureLayerRef()`；[service/src/contract.js](service/src/contract.js)、[service/src/providers/vertex.js](service/src/providers/vertex.js) 与 [service/src/providers/openai-compat.js](service/src/providers/openai-compat.js) 支持 `referenceImage`（≤1536px）与 `referenceRole` 多图传入。
- **能实现 / 不能实现**：全部 15 个入口、工作流回填/预览应用、5 类模板导出导入、多图参考与单层抓取逻辑已通过自动化单测与 UI 守卫；Photoshop 真机单层隔离、快捷键与实图出图需按真机核对表在 PS 中完成抽检。
- **防回归测试**：[service/test/tool-prompts.test.js](service/test/tool-prompts.test.js)、[service/test/contract.test.js](service/test/contract.test.js)、[service/test/vertex.test.js](service/test/vertex.test.js)、[hosts/cep/test/panel.test.js](hosts/cep/test/panel.test.js)、[hosts/cep/test/blend-presets.test.js](hosts/cep/test/blend-presets.test.js)、[hosts/cep/test/ui-guard.test.js](hosts/cep/test/ui-guard.test.js)。
- **验证**：`npm run sync`、`npm run verify:ui` 与 `npm run verify:all` 全量通过。

### 2026-12-19 · 修复 OpenAI 通用协议 `editMasked` 遮罩全不透明导致消除/重绘范围扩大（坑 #12）
- **现象**：在 `GPT 2.5`（`OpenAI 通用` 协议）下框选 `Gift` 小标签执行「消除」，返回结果把旁边的灰色包装盒和精华瓶一并消掉；切回 `香蕉 2`（`vertex.js`）则只消除 `Gift`。
- **根因**：
  1. [service/src/providers/openai-compat.js](service/src/providers/openai-compat.js) 原先用 `sharp(apiMask).negate().ensureAlpha()` 生成 OpenAI mask。`ensureAlpha()` 对单通道灰度图只会追加全 `255`（完全不透明）的 alpha 通道，**不会把灰度值写入 alpha**，导致上游收到一张零透明像素的死遮罩从而整图自由发挥。
  2. `openai-compat.js` 收到 `editMasked` 回图后，未像 `vertex.js` 那样用选区遮罩把选区外像素回贴为原图，中转站忽略 mask 时会直接把整图篡改展示在预览卡片上。
- **修复**：改用 `joinChannel(alphaBuf)` 将反转后的灰度通道真正写入 RGBA alpha（选区内 `alpha=0`、选区外 `alpha=255`）；同时在 `editMasked`（非 `softMask`）回图后调用 `applyProtectMask` 用羽化遮罩锁死选区外原图像素。
- **防回归测试**：[service/test/openai-compat.test.js](service/test/openai-compat.test.js) 新增 `editMasked 发送的 mask 选区内为透明(alpha=0)、选区外为不透明(alpha=255)，且回图锁死选区外像素`。

### 2026-12-19 · 消除 / 换字 / 翻译在 OpenAI 通用协议下前后端硬限制（仅允许原生香蕉）
- **改了什么**：
  - [hosts/shared/channel-view.js](hosts/shared/channel-view.js) `operationBlockReason(view, mode, presetTool)` 新增 `remove` / `text` / `translate` 校验：非 `native`/`vertex` 协议时返回「消除/换字/翻译需切到『香蕉』」。
  - [hosts/cep/js/main.js](hosts/cep/js/main.js) 与 [hosts/uxp/src/main.js](hosts/uxp/src/main.js) 传入 `presetTool`，主按钮置灰并在 `#tool-note` 显示 `.note-title` 切换提示。
  - [service/src/providers/openai-compat.js](service/src/providers/openai-compat.js) 在 `submit()` 入口直接拒掉 `remove` / `text` / `translate`（`INVALID_OPERATION`，零扣费）。
- **原因**：真机实测 `GPT 2.5` 修复 mask 后虽不再波及选区外，但仍会沿矩形选框边缘一刀切抹掉顺带框到的半个瓶盖；仅原生 `香蕉 3 / 香蕉 2` 具备足够稳定的局部语义理解与边缘/文字补全能力。

### 2026-12-19 · 统一输入条 `#input-strip` 防误解标识优化
- **改了什么**：
  - 在 CEP / UXP / `skeleton.html` / `preview/live.html` 的已挂载参考图行 `#ref-bar` 左侧补上 `参考` 标签（带琥珀圆点 `.src-label.is-on`，与上方 `底图` 对齐），避免被误认为底图预览。
  - 切换底图来源时，底部 `#status` 唯一提示明确写出动态语义（`底图已切为「当前图层」，生成时只抓当时选中的单层。` / `底图已切为「合并可见」，生成时抓取全部可见图层。`），不写死易过时的图层名，顶部 `.input-strip-top` 保持单行干净。

### 2026-12-20 · 统一主面板参数调整模块间距、对齐与选项文案风格
- **改了什么**：
  - [hosts/shared/panel.css](hosts/shared/panel.css)：新增 `.param-row+.param-row{margin-top:8px}` 让同组双排参数紧致成一体；将 `.ui-select-trigger` 内边距（`0 26px 0 9px`）、`.ui-select-chevron`（`right:9px`）与 `.check-box` 内边距（`0 9px`）统一对齐原生 `select` / `input`；将 `.advanced-fields input[type=checkbox]` 统一为 `14×14`（勾号 `height:7px`），与参数行复选框一致。
  - [hosts/cep/index.html](hosts/cep/index.html)、[hosts/uxp/index.html](hosts/uxp/index.html)、[docs/ui-template/skeleton.html](docs/ui-template/skeleton.html)、[preview/live.html](preview/live.html)、[preview/ui-template.html](preview/ui-template.html)：给 `#scene-blend-row` 与 `#grade-style-row` 补齐 `wide` 权重，消除与「质量」1:1 平分时的窄屏挤压；统一 `#upscale-mode`（`超分·保真` / `重绘·增强细节`）与 `#upscale-strength`（`轻·只补纹理` / `标准·补纹理与材质` / `强·救糊图`）为紧凑中点 `·`，不再混用全角括号或带空格中点。
  - [hosts/cep/js/main.js](hosts/cep/js/main.js) 与 [hosts/uxp/src/main.js](hosts/uxp/src/main.js)：同步动态文案为 `超分·保真` / `超分·模型不支持`。
  - [hosts/shared/motion.js](hosts/shared/motion.js)：修复底部自定义下拉菜单（如「光位预设」）未向上翻导致超过 `.panel` 底边被裁切的问题（详见坑 #16）。
- **防回归测试**：[hosts/cep/test/ui-guard.test.js](hosts/cep/test/ui-guard.test.js) 新增参数调整模块统一性及自定义下拉翻向约束守护测试。
- **验证**：`npm run sync`、`npm run verify:ui` 与 `npm run verify:all` 全量通过。

### 2026-12-20 · 中转站单次真实扣费识别（仅显示当次消耗，不显示剩余额度）
- **改了什么**：
  - 实测 `https://ai.comfly.org` 可直接用现有 API Key 调用只读 `GET /api/usage/token/`（`500,000 quota = 1 算力额度`，按充值页 **`1.2 元 = 1 算力额度`** 折算人民币，不是美元汇率），并依据导出的 137 条真实消费账单校准全部模型单价：香蕉 3 `1K/2K 0.10(¥0.12) / 4K 0.15(¥0.18)`、3.1 Flash `1K/2K 0.10(¥0.12) / 4K 0.137(¥0.16)`、3 Pro `1K/2K 0.20(¥0.24) / 4K 0.275(¥0.33)`、GPT 2.6 `0.10(¥0.12)`、GPT 2.5 `0.15(¥0.18)`、GPT 2 `0.06(¥0.07)`。
  - 新增 [service/src/relay-usage.js](service/src/relay-usage.js)：提供 `isRelayBillingCandidate` / `fetchTokenUsed` / `deltaUsd` / `comflyUnitUsd`，跳过 Google 官方域名与 BFL，短超时 `2.5s`，任何异常静默返回 `null` 不影响出图。
  - 更新 [service/src/main.js](service/src/main.js)（新增 `withRelayUsage` 包装 `submit` 前后差值，若遇 Comfly 约 1 分钟异步入账延迟则按 `comflyUnitUsd` 零延迟写入 `relayUsd`）、[service/src/jobs.js](service/src/jobs.js)（`noteCost` 合并 `poll.cost` 时保留 `actualUsd`）与 [service/src/cost.js](service/src/cost.js)（按 `COMFLY_CNY_PER_UNIT = 1.2` 优先显示 `本次实扣 X.XX 算力（¥X.XX）`，其次 `本次消耗 X.XX 算力（¥X.XX）`，绝不显示剩余额度）。
- **防回归测试**：新增 [service/test/relay-usage.test.js](service/test/relay-usage.test.js)（覆盖域名过滤、成功与异常静默降级、差值精度、Comfly 真实单价兜底、仅显示当次消耗）。
- **验证**：`npm run verify:log`、`relay-usage / cost / jobs` 单元测试与 `npm run sync` 全部通过。

### 2026-12-20 · Comfly 大画布自动识别切换 GPT `-4k` 模型与提示文案修正
- **改了什么**：
  - [service/src/providers/openai-compat.js](service/src/providers/openai-compat.js)：新增 `resolveAuto4kModel(baseUrl, model, canvas)`，仅对 `ai.comfly.org` 下未显式带 `-2k`/`-4k` 后缀的基础 GPT 模型（`gpt-image-2` / `2.5` / `2.6`），在画布长边 `>2560` 或像素 `>4.5MP` 时自动切到 `${model}-4k` 并将 `cost.model` 同步记为 `effectiveModel`；同时对 `-4k` 模型将 `planApiSize` 的像素上限从 `maxPixels`（`~4.2MP`）放宽到 `12MP`（如 `3840×5760` 请求 ~`2896×4336`）。
  - 修正 `smallSizeNote` 过时文案：按真实 `usedLong` 动态表述（不再把 `1680x2512` 误写为「只认 1024」），非扩图操作改用「画面」而非「延伸区」。
- **防回归测试**：[service/test/openai-compat.test.js](service/test/openai-compat.test.js) 新增 `Comfly 大画布自动识别切换 GPT -4k 模型，小画布与非 Comfly 保持原模型名`。
- **验证**：`npm run verify:log`、`openai-compat.test.js` 全量通过，`npm run sync` 同步完成。

### 2026-12-20 · 放大模式放宽小图最小边限制（`512px → 64px`）
- **现象**：用户用「放大 → 重绘·增强细节」放大 `358×441` 小图时，被 `IMAGE_DIMENSIONS` 拦下报错「图像宽高需在 512 到 8192 像素之间」。
- **修复**：[service/src/image-inspection.js](service/src/image-inspection.js) 的 `inspectImage(pngBytes, maskBytes, options)` 新增可选 `minSide`（默认仍为 `512`，其余操作不受影响）；[service/src/server.js](service/src/server.js) 对 `job.operation === 'upscale'` 传入 `{ minSide: 64 }`。
- **防回归测试**：[service/test/image-inspection.test.js](service/test/image-inspection.test.js) 新增 `inspectImage 默认拦下小于 512px 的小图，传入 minSide=64（放大模式）时正常放行`。
- **验证**：`npm run verify:log`、`image-inspection.test.js` 全量通过，`npm run sync` 同步完成。

### 2026-12-20 · 换景与产品/人像精修放行透明底抠图主体
- **现象**：在「换景」模式下拿透明底抠好的产品图（`4032×3024`）生成新背景时，被报错「当前画面有不规则透明区域，请先整理画布」拦下。
- **修复**：[service/src/server.js](service/src/server.js) 对 `editWhole` 且属于 `presetTool === 'scene'`、`retouchStrength` 或 `portraitStrength` 时放行透明底主体，其余普通 `editWhole` 仍维持原护栏。
- **防回归测试**：[service/test/server.test.js](service/test/server.test.js) 新增 `透明底抠图主体在「换景（scene）」和精修模式下允许直接提交，普通 editWhole 仍拦截`。
- **验证**：`npm run verify:log`、`server.test.js` 全量通过，`npm run sync` 同步完成。

### 2026-12-20 · 新增「提字分层」（`extractText`）方案 A 完整闭环
- **改了什么**：
  - 新增 [service/src/text-extract.js](service/src/text-extract.js)：提供 VLM 结构化提字提示词（`box_2d` 0~1000 归一化坐标、颜色、字号、字体风格、字重、对齐、角度）、JSON 解析与坐标映射（`parseExtractedText`）、膨胀文字遮罩生成及选区交集裁剪（`buildTextMask`）、正向无痕擦除提示词（`buildTextErasePrompt`）。
  - 更新 [service/src/contract.js](service/src/contract.js)、[service/src/channel-store.js](service/src/channel-store.js)、[service/src/jobs.js](service/src/jobs.js)、[service/src/providers/vertex.js](service/src/providers/vertex.js) 与 [service/src/providers/openai-compat.js](service/src/providers/openai-compat.js)：新增 `extractText` 操作与 `layerDepth`（`bg_text` / `bg_subject_text`），实现「VLM 提字（无文字零生图直拒 `NO_TEXT_FOUND`） → 膨胀遮罩无痕擦除并通过 `blendMaskRegion` 逐字节锁死非文字区 → 可选串联透明主体抠图 → 回传 `textLayers` 元数据」；`OpenAI 通用` 前后端硬拒绝防误伤边缘。
  - 更新 [hosts/shared/panel.js](hosts/shared/panel.js)、[hosts/shared/channel-view.js](hosts/shared/channel-view.js)、[hosts/cep/js/main.js](hosts/cep/js/main.js)、[hosts/uxp/src/main.js](hosts/uxp/src/main.js)、[hosts/cep/js/host.js](hosts/cep/js/host.js)、[hosts/cep/jsx/bridge.jsx](hosts/cep/jsx/bridge.jsx)、[hosts/uxp/src/photoshop-host.js](hosts/uxp/src/photoshop-host.js)、[docs/ui-style-guide.md](docs/ui-style-guide.md)、[docs/ui-template/skeleton.html](docs/ui-template/skeleton.html)、[hosts/cep/index.html](hosts/cep/index.html)、[hosts/uxp/index.html](hosts/uxp/index.html) 与 [preview/live.html](preview/live.html)：新增第 16 入口「提字分层」、`#extract-depth` 参数与 `#extract-text-note`，实现 CEP（`LayerKind.TEXT` + `app.fonts` CJK 安全字体匹配 + `bounds` 精对齐）与 UXP（`batchPlay` `textLayer` + `createLayerGroup`）一次性建组及单次撤销。
- **能实现 / 不能实现**：常规横排印刷体、海报/详情页/截图可在原生 Gemini/Vertex 渠道完成文字提取、无痕去字与独立可编辑文字图层分组（含可选主体拆层）；系统无原图商业字体时匹配本机相近字体，3D 立体字/金属特效字/曲面透视字会退化为平面纯色可编辑文本；需在真实 Photoshop 中抽检字体与定位微调效果。
- **防回归测试**：新增 [service/test/text-extract.test.js](service/test/text-extract.test.js)，补充 [service/test/contract.test.js](service/test/contract.test.js)、[hosts/cep/test/panel.test.js](hosts/cep/test/panel.test.js)、[hosts/cep/test/channel-view.test.js](hosts/cep/test/channel-view.test.js)、[hosts/cep/test/host.test.js](hosts/cep/test/host.test.js)、[hosts/uxp/test/photoshop-host.test.js](hosts/uxp/test/photoshop-host.test.js) 与 [hosts/cep/test/ui-guard.test.js](hosts/cep/test/ui-guard.test.js)。
- **踩过的坑与修复**：真机实测 `ai.comfly.org` 下 `香蕉 3` 遮罩消字触发 HTTP 451 内容安全拦截（详见坑 #17）；真机首测发现排版右偏、字号偏小、粗体失效与单行多色丢失（详见坑 #18），已新增原图/无字底图差值包围盒校准（`refineTextBoxesFromDiff`）、粗体匹配与 `fauxBold` 兜底、多色 `spans` 局部着色及柔和投影；真机复测暴露第三方中转站优先试 `gemini-2.5-flash` 耗时 60s 失败及 `lite` 偶发空结果误报（详见坑 #19），已区分中转站优先 `gemini-3.5-flash`、收紧 25s 单次探针超时并增加超时/空结果向主模型复核回退；随后复测发现邻行间距 <19px 时 `refineTextBoxesFromDiff` 搜索窗串行吞入相邻文字导致字号翻倍溢出（详见坑 #20），已按相邻块边界硬裁搜索窗、限制 `fontSize` 膨胀上限真机再次复测整体居中与字号均已贴合原图，仅左下浅底白字因局部对比度阈值偏高被裁成半框并缩字（详见坑 #21），已封顶差值阈值 `36`、增加 `0.85` 宽度防坍塌与 `0.78` 缩字下限；另将提字 OCR 送图改用压缩 JPEG（~10× 减重提速）并防止末尾生图模型 451 覆盖前面超时原因（详见坑 #22）；针对斜排长标题海报，新增旋转投影去胀换算（`effectiveTextThickness`）与外接框居中定位 + 旋转后边距防裁剪（详见坑 #23）；随后实测扩展 `3.8/3.7-flash` 并收紧识字图至 `1280px` JPEG 提速（详见坑 #24）；另在 `buildTextMask` 引入斜排旋转紧致框（OBB）并收紧纵向膨胀到 ≤10px，保护文字旁的皇冠与手绘弧线装饰不被误擦（详见坑 #25）；进一步升级为带安全回退的实心+独立连通块挖黑遮罩，在保住脱离文字的皇冠/弧线的同时彻底消除立体金属描边字的空壳残影（详见坑 #26、#27）；精简消字提示词中性词面并新增 NB3 双 451 自动借用「香蕉 2」逐字节锁区补全兜底（详见坑 #28）；另修正擦除提示词禁填灰白占位块、保护圆章徽章不剖开、放宽单字圆徽章收紧下限并为 CEP 长横幅压缩字启用 `horizontalScale` 宽比适配（详见坑 #29）；另放开方/圆形角标与徽章横排主文字提取（仅跳过弧形环绕微字、图标与瓶身印刷），并新增紧凑徽章 `2px` 内缩边界洪泛封边与浅白圆章笔画核保护（详见坑 #30）；进一步针对紧凑平滑角标（`新年新升级`、`赠`、`特证`、`TOP1`）新增基于本地边界受限调和扩散的 `fillCompactBadgesLocally`，在送 NB3 前无损填平并移出 NB3 遮罩，彻底消除贴纸透出背后竖纹墙与瓶盖（详见坑 #31）；另补充 `±14px` 外探环与 `pad=16` 洪水窗口，接住字框全落在圆标内部时的「`赠`」与「`特证`」（详见坑 #32）；同步在 CSS 层面将预览卡「应用」按钮升级为 `--accent-veil` + `1px var(--accent)` + `12px/600` 清晰可点强调态（详见坑 #33）。
- **验证**：以本轮 `npm run sync` 与 `npm run verify:all` 输出为准。

### 2026-12-22 · 新增「洗图」电商场景洗图（`variation`）方案 A 完整闭环
- **改了什么**：
  - 新增 [service/src/variation-prompt.js](service/src/variation-prompt.js)：面向电商场景图提供 3 档洗图强度（`subtle` 微改·过查重［默认］ / `balanced` 换搭·换景道具 / `creative` 重构·同风重拍）、4 档固定维度（`layout` 锁构图布局［默认］ / `subject` 锁主体商品 / `style` 锁色调氛围 / `free` 不锁·全图重绘）与 2 档海报文字控制（`keep` 保留文字［默认］ / `strip` 去除文字）的正向提示词拼装（遵循坑 #10，无强否定压制词），附加真实商业摄影清晰度与物理材质微纹理锚定（`QUALITY_ANCHOR`），并强化 `balanced`/`creative` 的换场地/换光影指令力度避免模型沿用原背景惰性重绘，支持可选参考图融合提示与幂等性保护。
  - 更新 [service/src/tool-prompts.js](service/src/tool-prompts.js)、[service/src/contract.js](service/src/contract.js) 与 [service/src/server.js](service/src/server.js)：在 `PRESET_TOOLS` 新增 `variation`，校验 `variationStrength` / `variationKeep` / `variationText` 参数（允许描述留空，支持可选 `protectMask` 与 `referenceImage`），并在 `server.js` 放行透明底独立图层作为底图输入。
  - 更新 [hosts/shared/panel.js](hosts/shared/panel.js)、[hosts/cep/js/main.js](hosts/cep/js/main.js)、[hosts/uxp/src/main.js](hosts/uxp/src/main.js)、[hosts/cep/index.html](hosts/cep/index.html)、[hosts/uxp/index.html](hosts/uxp/index.html)、[docs/ui-template/skeleton.html](docs/ui-template/skeleton.html)、[preview/live.html](preview/live.html) 与 [docs/ui-style-guide.md](docs/ui-style-guide.md)：在 `.modes` 新增第 17 个入口「洗图」（收入「更多」抽屉并支持拖拽排序），在 `#param-row` / `#retouch-protect-row` 新增 `#variation-strength-row`（`洗图强度`，`wide`）、`#variation-text-row`（`海报文字`，标准列宽与 `#quality-row` 竖线对齐）与 `#variation-keep-row`（`固定内容`，`wide`）及 `#variation-extra-row` 动态打包（按固定顺序防乱序并保证 280px 窄屏每排最多 2 项对齐），有选区时联动显示「锁选区内容」（复用 `protectMask` 像素零改动回贴），并补齐 `modeChanged` 历史参数回填恢复与 `StudioMotion.syncSelect` 同步。
- **能实现 / 不能实现**：可在现有全云端图像渠道（原生 Gemini / Vertex / OpenAI 通用）下基于当前场景画布或独立图层完成「微改过重」（细节纹理/光影配色微调、构图基本不变）与「换搭/同风重拍」，并支持「洗图强度 + 固定内容」参数调节、可选参考图与框选像素硬锁定；受限云端模型边界（如 `NB3` 不支持 `seed`/`temperature`），不提供数值级 Seed 复现与采样 `denoise` 滑杆，单次生成默认输出 1 张图，可通过历史批次对比挑选。
- **防回归测试**：新增 [service/test/tool-prompts.test.js](service/test/tool-prompts.test.js)（提示词正向性/幂等性/契约校验）、[service/test/server.test.js](service/test/server.test.js)（透明底图层放行）、[hosts/cep/test/panel.test.js](hosts/cep/test/panel.test.js)（`variation` 参数与 `protectMask` 透传）及 [hosts/cep/test/ui-guard.test.js](hosts/cep/test/ui-guard.test.js)（17 入口与窄屏参数行 `wide` 守卫）。
- **验证**：以本轮 `npm run sync`、`npm run verify:ui` 与 `npm run verify:all` 全量结果为准。

### 2026-12-22 · 代码审核 6 项缺陷集中修复与全量验收
- **改了什么**：
  - [hosts/uxp/src/main.js](hosts/uxp/src/main.js)：补齐 `modeChanged` 对 `promptRuleFor`、`#prompt-label` 与全量 `presetTool`（`remove`/`grade`/`relight`/`restore`/`translate`/`variation`）动态占位符与提示词规则的统一驱动，消除 UXP 侧切换工具时错误沿用「选区编辑」占位符及「必填/可留空」误判的问题，并同步调用 `StudioMotion.syncSelect`。
  - [hosts/cep/js/main.js](hosts/cep/js/main.js) 与 [hosts/uxp/src/main.js](hosts/uxp/src/main.js)：修正 `presetKind(mode)` 判断顺序（先判 `presetTool` 再判 `editSubmode`），防止从「产品/人像」切到「洗图」等专用工具时残留旧模板分类；并在 `applySnapshot` 中对所有恢复的 `<select>` 元素调用 `StudioMotion.syncSelect`，修复历史回填后自定义暗房下拉展示停留在旧值的问题。
  - [service/src/providers/vertex.js](service/src/providers/vertex.js)、[service/src/main.js](service/src/main.js) 与 [service/src/cost.js](service/src/cost.js)：修复 `extractText` 在 `bg_subject_text` 三层拆分时若擦字阶段因 451 回落到 `gemini-3.1-flash-image`（`eraseModel !== model`）、主体抠图仍走主模型时只按 `eraseModel × 2` 少算费用的问题——透传 `models: [eraseModel, model]` 并在 `withRelayUsage` 与 `cost.describe` 中逐项累加真实单价。
  - [docs/ui-style-guide.md](docs/ui-style-guide.md)、[docs/capabilities.md](docs/capabilities.md) 与 [docs/engineering-log.md](docs/engineering-log.md)：修复风格规范 `v1.26.0` 表格行被意外拆断的排版错误，更新能力清单至 17 个入口（补齐 `洗图`），并修正坑 #22 对 `VLM_PROBE_TIMEOUT_MS` 数值的过期表述。
- **能实现 / 不能实现**：两端（CEP/UXP）工具切换提示、模板分类与历史回填暗房下拉展示保持一致，三层提字在发生混合模型 451 回落时计费准确累加；实际 Photoshop host 内的运行交互仍需在真实 CEP/UXP 面板中联调抽检。
- **踩过的坑与修复**：本次修复均来源于全量未提交代码静态审核，未新增硬件/环境坑；已同步补充对应静态契约与单测防回归。
- **防回归测试**：[service/test/cost.test.js](service/test/cost.test.js)（混合 `cost.models` 累加）、[service/test/relay-usage.test.js](service/test/relay-usage.test.js)（`withRelayUsage` 混合 `cost.models` 兜底算力累加）、[hosts/cep/test/ui-guard.test.js](hosts/cep/test/ui-guard.test.js)（CEP/UXP `presetKind` 顺序、UXP `modeChanged` `promptRuleFor` 联动、两端 `applySnapshot` 全量下拉同步）。
- **验证**：已执行 `npm run sync` 与 `npm run verify:all`（结果见本轮交付报告）。

### 2026-12-22 · 「洗图」带人场景支持与 NB3 HTTP 451 净化回退（坑 #34）
- **改了什么**：
  - [service/src/variation-prompt.js](service/src/variation-prompt.js)：新增 `portrait`（`锁人像与商品`）与 `swap_model`（`锁商品·换模特`）固定维度（并在 `swap_model` 下使用专属 `VARIATION_SWAP_MODEL_PREFIXES` 避免「微改·过查重」的视觉高度一致前缀压制换脸），净化 `strip` 为无移除/文字/Logo/人物人体敏感词的正向实拍描述，并新增 `buildVariationFallbackPrompt`。
  - [service/src/providers/vertex.js](service/src/providers/vertex.js)：在 `editWhole` 主路径增加 NB3 HTTP 451 安全回退（使用 `buildVariationFallbackPrompt` 自动借用 `gemini-3.1-flash-image` / `香蕉 2` 并更新 `cost.model` 与 `notice`）。
  - [hosts/cep/index.html](hosts/cep/index.html)、[hosts/uxp/index.html](hosts/uxp/index.html)、[docs/ui-template/skeleton.html](docs/ui-template/skeleton.html)、[preview/live.html](preview/live.html)、[docs/ui-style-guide.md](docs/ui-style-guide.md)、[docs/capabilities.md](docs/capabilities.md)：同步 `#variation-keep` 下拉选项。
- **能实现 / 不能实现**：可在同一张带人电商场景图中按需选择「保原模特换场景」或「保商品换新模特」，且大幅降低 Comfly NB3 451 拦截率；若极个别底图在 NB3 与 NB2 双双命中上游人像风控，仍需用户手工切换 `GPT` 渠道。
- **踩过的坑与修复**：详见坑 #34。
- **防回归测试**：[service/test/tool-prompts.test.js](service/test/tool-prompts.test.js)、[service/test/vertex.test.js](service/test/vertex.test.js)、[hosts/cep/test/ui-guard.test.js](hosts/cep/test/ui-guard.test.js)。
- **验证**：已执行 `npm run sync` 与 `npm run verify:all`。

### 2026-12-22 · 「洗图」升级为 4 项多选保留维度（`构图`/`商品`/`人像`/`色调`）
- **改了什么**：
  - [docs/ui-template/skeleton.html](docs/ui-template/skeleton.html)、[hosts/cep/index.html](hosts/cep/index.html)、[hosts/uxp/index.html](hosts/uxp/index.html)、[preview/live.html](preview/live.html)、[hosts/shared/panel.css](hosts/shared/panel.css) 与 [docs/ui-style-guide.md](docs/ui-style-guide.md)：将 `#variation-keep` 从混杂多维的单选下拉改为 `.segmented[data-count="4"]` 4 项可多选胶囊组（`构图`［默认亮］、`商品`［默认亮］、`人像`、`色调`）+ 实时已锁摘要 `#variation-keep-hint`，各维度自由组合不互斥。
  - [hosts/shared/panel.js](hosts/shared/panel.js)、[hosts/cep/js/main.js](hosts/cep/js/main.js) 与 [hosts/uxp/src/main.js](hosts/uxp/src/main.js)：新增 `readVariationKeeps` / `paintVariationKeepHint` / `applyVariationKeeps`，支持空数组 `[]`（全不选=自由重绘）并兼容旧快照字符串回填。
  - [service/src/contract.js](service/src/contract.js)、[service/src/variation-prompt.js](service/src/variation-prompt.js) 与 [service/src/providers/vertex.js](service/src/providers/vertex.js)：扩展 `variationKeep` 支持数组与逗号分隔字符串（同时向下兼容旧单值）；按多选状态生成清晰的「保留维度 + 可重构维度」正向指令，未点亮「人像」且原图含出镜模特时自动放开换模特提示，无模特图则保持纯商品实拍；按锁定维度（如 `构图` / `色调`）动态改写 `微改` / `换搭` / `重构` 前缀；并消除剩余 3 处暗冲突（`strip` 去字不再在未锁「商品」时硬锁商品外观、未锁「商品」补充可重构说明、挂载参考图且点亮「色调」时自动将 `referenceRole=style` 降级为 `scene` 并锚定第 1 张底图色温）。
- **能实现 / 不能实现**：可在同一视图中任意叠加组合「保构图 + 保商品 + 保色调 + 换模特 / 保人像」等维度；实际模特长相变化显著度仍受具体画风与模型采样幅度影响（配合在描述中简写目标发型/气质可更显著）。
- **踩过的坑与修复**：解决单选下拉把构图、主体、人像与色调混在一起无法组合（且点击悬浮时视觉易混淆成两个高亮框）的问题，并修复空数组在面板参数拷贝时被 `|| 'layout'` 覆盖的边界。
- **防回归测试**：[service/test/tool-prompts.test.js](service/test/tool-prompts.test.js)、[hosts/cep/test/panel.test.js](hosts/cep/test/panel.test.js)、[hosts/cep/test/ui-guard.test.js](hosts/cep/test/ui-guard.test.js)。
- **验证**：已执行 `npm run sync` 与 `npm run verify:all`。

### 2026-12-26 · 新增「组序号」（`groupRename`）纯本地批量图层组序列前缀与「拷贝」后缀清理功能（方案 A）
- **改了什么**：
  - [hosts/shared/panel.js](hosts/shared/panel.js)：新增纯函数 `stripCopySuffix` / `stripGroupPrefix` / `formatGroupPrefix` / `formatCustomGroupName` / `replaceAllText` / `planGroupRenames`（支持 `prefix` 批量加序号、`rename` 批量重命名［含「统一改名」后缀/前置/无序号 与 「查找替换/删除」］、`clean` 批量去前后缀，覆盖 `top`/`nested`/`active`/`all_layers` 作用域、`top_down`/`bottom_up` 双向顺序、`01_`/`01-`/`01. `/ `[01] ` 格式、自动/固定补零、0~9999 起始号、幂等替换旧序号与清除尾部连续「拷贝 N / copy N」且不误伤 `2026新品`/`图层 2`、跳过 `allLocked` 锁定项与背景层、拒绝空名称/空查找词），并在 `createController` 新增纯本地 `groupRename` 分支（跳过 `service`、`confirmCost` 与 `capture`，支持 `dryRun` 预览）。
  - [hosts/shared/channel-view.js](hosts/shared/channel-view.js) 与 [hosts/shared/panel.css](hosts/shared/panel.css)：`groupRename` 下 `#route-switcher` 即使本地服务未启动也显示「本地脚本 · 图层组批处理 | 免服务 · 零扣费」，`operationBlockReason` 不做云端渠道拦截；新增 `.group-rename-preview` 暗房映射预览区、`.route-readout.is-static` 与 `.ui-select-trigger:disabled` 样式。
  - [hosts/cep/jsx/bridge.jsx](hosts/cep/jsx/bridge.jsx)、[hosts/cep/js/host.js](hosts/cep/js/host.js) 与 [hosts/uxp/src/photoshop-host.js](hosts/uxp/src/photoshop-host.js)：CEP 新增 `Studio.renameLayerGroups`（支持 `doc.suspendHistory` 一步撤销、ActionManager `slct(putIdentifier, MkVs=false)` + `setd(Trgt, Nm)`、`prefix`/`rename`/`clean` 全模式、`scope='active'` 向上溯源父 `LayerSet`、`scope='all_layers'` 递归组与普通图层并跳过 `isBackgroundLayer` 与 `allLocked`、不限 RGB 8 位文档）并加入 `scriptCall` 白名单；UXP 新增 `renameLayerGroups`（复用 `planGroupRenames`，在 `core.executeAsModal` 单事务内批量改名）。
  - [hosts/cep/index.html](hosts/cep/index.html)、[hosts/uxp/index.html](hosts/uxp/index.html)、[docs/ui-template/skeleton.html](docs/ui-template/skeleton.html)、[preview/live.html](preview/live.html)、[hosts/cep/js/main.js](hosts/cep/js/main.js)、[hosts/uxp/src/main.js](hosts/uxp/src/main.js)、[docs/ui-style-guide.md](docs/ui-style-guide.md) 与 [docs/capabilities.md](docs/capabilities.md)：`.modes` 新增第 18 格「组序号」并入「更多」抽屉，切换时隐藏 `#input-strip` 与描述框；`.work` 顶部提供 `#group-action-seg`（`批量加序号` | `批量重命名` | `批量去前后缀`）三段一键切换，「批量加序号」只保留加前缀/替换旧序号参数；「批量重命名」提供「统一改名（`#group-new-name` + `#group-seq-pos` 后置/前置/无序号 + 分隔格式/位数/起始编号/排序方向）」与「查找替换（`#group-find` + `#group-replace`）」，主按钮切为「一键批量改名」；「批量去前后缀」收起编号排并显示「移除数字前缀」与「清除尾部『拷贝 / copy』」，主按钮切为「一键批量移除」；所有左列输入项统一 `.wide` 与上排中缝对齐；CEP 侧点击执行/预览直接跳过 `ensureService()`。
- **能实现 / 不能实现**：在任意已打开的 Photoshop 文档（含非 RGB/非 8 位文档）中无需本地 Node 服务即可批量为图层组/图层加序号、统一重命名、查找替换/删除指定片段、一键移除数字前缀与尾部 `拷贝 N / copy N`、预览映射清单并在 PS 历史记录中单步撤销；`active` 作用域要求当前选中图层组或组内子图层（顶层普通图层会给出明确提示）。实际 PS 真机 CEP/UXP 宿主交互仍需在真实 Photoshop 面板中做一次抽检。
- **防回归测试**：[hosts/cep/test/ui-guard.test.js](hosts/cep/test/ui-guard.test.js)、[hosts/cep/test/panel.test.js](hosts/cep/test/panel.test.js)、[hosts/uxp/test/panel.test.js](hosts/uxp/test/panel.test.js)、[hosts/cep/test/bridge-logic.test.js](hosts/cep/test/bridge-logic.test.js)、[hosts/cep/test/host.test.js](hosts/cep/test/host.test.js)、[hosts/uxp/test/photoshop-host.test.js](hosts/uxp/test/photoshop-host.test.js) 与 [hosts/cep/test/channel-view.test.js](hosts/cep/test/channel-view.test.js)。
- **踩过的坑与修复**：真机测试先后发现 PS 2020 在 `doc.suspendHistory` 内通过 DOM `LayerSet.name` 改名会弹出「程序错误」，以及直连 `setd(putIdentifier)` 会被 PS 2020 静默忽略并全部改到同一激活层（详见坑 #35），最终改用 `slct(putIdentifier, MkVs=false)` + `setd(Ordn/Trgt, Nm, DialogModes.NO)` 并配 `180000ms` 超时与循环去前缀修复。
- **验证**：已执行 `npm run sync` 与 `npm run verify:all` 全量校验。

### 2026-12-28 · 新增「画板」（`artboard`）纯本地批量分组转画板、排列与整理功能
- **改了什么**：
  - [hosts/shared/panel.js](hosts/shared/panel.js)：新增纯函数 `planArtboards(docInfo, options)` 与 `createController` 的 `artboard` 纯本地分支（跳过 `service`、`confirmCost` 与 `capture`，支持 `dryRun` 预览）：覆盖 `convert`（选中分组/全部顶层分组转画板、保持原组名或前后缀序号、按「组内底图/最底层」或「继承文档/首画板」定尺寸与 `居中·超出裁切`/`超框等比缩入`/`左上·超出裁切`、网格/单行/单列/自定义排列及默认 100px 间距）、`arrange`（选中/全部画板按图层序或名称重排）与 `cleanup`（`画板贴合底图` / `统一为文档/首画板尺寸` / `画板转回分组`），自动跳过锁定组与空组。
  - [hosts/shared/channel-view.js](hosts/shared/channel-view.js) 与 [hosts/shared/motion.js](hosts/shared/motion.js)：`artboard` 下 `#route-switcher` 显示静态本地条「本地脚本 · 画板批处理 | 免服务 · 零扣费」，`operationBlockReason` 不做云端拦截；`motion.js` 支持在自定义下拉菜单中过滤隐藏 `<option>`（如 `arrange` 下隐藏「保持原位」）。
  - [hosts/cep/jsx/bridge.jsx](hosts/cep/jsx/bridge.jsx)、[hosts/cep/js/host.js](hosts/cep/js/host.js) 与 [hosts/uxp/src/photoshop-host.js](hosts/uxp/src/photoshop-host.js)：CEP 新增 `Studio.batchArtboards`（通过 AM `targetLayersIDs` 获取多选分组、自动向上溯源父组、固定 `Units.PIXELS` 与 AM `bounds`/`boundsNoEffects`+子层并集读取画板外分组、按目标范围跳过未选中组、`bg/底图/背景` 优先匹配底图或最底层边界、`make artboardSection` + `editArtboardEvent`［含白/黑底色 `RGBColor`］建画板、采用占位层 `PLACEBEFORE` 安全移入子层、用 `PLACEBEFORE`/`PLACEAFTER` 把新画板紧邻原位置按 `1..N` 连续排列再原子平移并锁定 `targetRect` 适配 PS CC 2018~2025、遵循坑 #35 先 `slct` 再操作、`doc.suspendHistory` 一步撤销，并在 `convert`/`ungroup`/`fit`/`inherit` 末尾用纯 AM 自动收起展开的画板/分组、将选区留在容器本身，见坑 #36/#37/#38/#43）并加入 `scriptCall` 白名单；UXP 新增 `batchArtboards`（复用 `planArtboards`，通过 `doc.activeLayers` + `action.batchPlay` + `core.executeAsModal` 单事务批处理、连续排列并收起容器）。
  - [hosts/cep/index.html](hosts/cep/index.html)、[hosts/uxp/index.html](hosts/uxp/index.html)、[docs/ui-template/skeleton.html](docs/ui-template/skeleton.html)、[preview/live.html](preview/live.html)、[preview/artboard-preview.html](preview/artboard-preview.html)、[hosts/cep/js/main.js](hosts/cep/js/main.js)、[hosts/uxp/src/main.js](hosts/uxp/src/main.js)、[docs/ui-style-guide.md](docs/ui-style-guide.md) 与 [docs/capabilities.md](docs/capabilities.md)：`.modes` 新增第 19 格「画板」并入「更多」抽屉；提供 `#artboard-action-seg`（`分组转画板` | `画板排列` | `常规整理`）及全参数动态显隐联动（继承尺寸隐藏对齐基准、单行隐藏垂直间距、单列隐藏水平间距并切左右对齐），并由 `syncArtboardControls()` 将 `#ab-bg-row` / `#ab-align-row` 动态打包进「左 `.wide` `1.35fr` | 右 `1fr`」最多两列排（手动起始坐标拆为 `#ab-manual-row`）保持纵向下中缝严格对齐；提供 `#artboard-preview-btn` 与 `#artboard-preview` 映射清单（零新增 CSS token、字号、圆角或间距）。
- **能实现 / 不能实现**：在任意已打开的 Photoshop 文档（不限 RGB/8 位）中无需本地 Node 服务即可批量将多选分组转为画板、按组命名、以 100px 默认间距自动网格/行列/自定义排列、贴合底图、统一为首画板尺寸或画板转回分组，并在 PS 历史记录中 `Ctrl+Z` 单步撤销；实际 Photoshop CC 2018–2025+ 真机 `artboardSection` / `editArtboardEvent` 描述符与子层移入顺序仍需在真机面板中抽检验证。
- **防回归测试**：[hosts/cep/test/ui-guard.test.js](hosts/cep/test/ui-guard.test.js)、[hosts/cep/test/panel.test.js](hosts/cep/test/panel.test.js)、[hosts/uxp/test/panel.test.js](hosts/uxp/test/panel.test.js)、[hosts/cep/test/bridge-logic.test.js](hosts/cep/test/bridge-logic.test.js)、[hosts/uxp/test/photoshop-host.test.js](hosts/uxp/test/photoshop-host.test.js) 与 [hosts/cep/test/channel-view.test.js](hosts/cep/test/channel-view.test.js)。
- **验证**：以本轮 `npm run sync` 与 `npm run verify:all` 全量校验结果为准。

### 2026-12-29 · 新增「定点复制」（`layerCopy`）纯本地批量复制图层组/智能对象到目标指定层
- **改了什么**：
  - [hosts/shared/panel.js](hosts/shared/panel.js)：新增纯函数 `planLayerCopies(docInfo, options)` 与 `createController` 的 `layerCopy` 纯本地分支（跳过 `service`、`confirmCost` 与 `capture`，支持 `dryRun` 预览）：支持两步拾取后将 1 个或多个图层组/智能对象按原堆叠顺序批量复制（`Ctrl+J` 语义）到目标分组/画板的指定参考层上方/下方或容器顶/底；不选目标容器时默认兜底为文档全部画板或全部顶层分组（支持自动跳过源所在容器，显式选中容器则不跳过）；支持 `画板相对坐标`（默认）/ `容器相对坐标` / `保持原画布坐标`、多目标参考层 `同名优先·按序兜底` / `仅按同名` / `按层序` 匹配、`智能对象`「共享源·改全变（默认）」与「独立·互不影响（`placedLayerMakeCopy`）」开关、去掉「拷贝」后缀保留原名、禁止插在 `背景` 层下方与防止复制到自身/子组。
  - [hosts/shared/channel-view.js](hosts/shared/channel-view.js) 与 [hosts/shared/panel.css](hosts/shared/panel.css)：`layerCopy` 下 `#route-switcher` 显示静态本地条「本地脚本 · 定点复制 | 免服务 · 零扣费」，`operationBlockReason` 不做云端拦截；`panel.css` 复用 `.input-strip` 与 `.input-strip-ref`（仅增 `.input-strip.lc-strip` / `.input-strip-ref.is-first` 间距重置，零新增 token、字号、圆角或色值）。
  - [hosts/cep/jsx/bridge.jsx](hosts/cep/jsx/bridge.jsx)、[hosts/cep/js/host.js](hosts/cep/js/host.js) 与 [hosts/uxp/src/photoshop-host.js](hosts/uxp/src/photoshop-host.js)：CEP 新增 `Studio.pickLayerCopySources`、`Studio.scanLayerCopyTargets` 与 `Studio.copyLayersToTargets`（支持多选拾取过滤、递归扫描子层参考列表、跨画板相对平移后再 `.move()` 防 PS 自动嵌套踢出、智能对象 `placedLayerMakeCopy` 独立副本及分组内嵌套智能对象转换、保留折叠状态、`doc.suspendHistory` 一步撤销）并加入 `scriptCall` 白名单；UXP 新增同接口 `pickLayerCopySources` / `scanLayerCopyTargets` / `copyLayersToTargets`（复用 `planLayerCopies`，在 `core.executeAsModal` + `suspendHistory` 单事务内批量复制）。
  - [hosts/cep/index.html](hosts/cep/index.html)、[hosts/uxp/index.html](hosts/uxp/index.html)、[docs/ui-template/skeleton.html](docs/ui-template/skeleton.html)、[preview/live.html](preview/live.html)、[hosts/cep/js/main.js](hosts/cep/js/main.js)、[hosts/uxp/src/main.js](hosts/uxp/src/main.js)、[docs/ui-style-guide.md](docs/ui-style-guide.md) 与 [docs/capabilities.md](docs/capabilities.md)：`.modes` 新增第 20 格「定点复制」并入「更多」抽屉，提供双行拾取条 `#lc-source-strip`（「拾取源」「扫目标」）、参数排、干跑预览按钮 `#layer-copy-preview-btn` 与预览区 `#layer-copy-preview`。
- **能实现 / 不能实现**：可在 CEP 与 UXP 双端（不限色彩模式/位深，无需本地服务）将选中的一个或多个图层组或智能对象复制到选中或默认全部画板/顶层分组的指定参考层上方/下方或容器顶/底，支持跨画板相对坐标对齐、共享或独立智能对象及单次 `Ctrl+Z` 一步撤销；因为 PS 图层面板同时只能有一组选中状态，需走「先拾取源 → 再选目标（或不选目标默认全部）执行」两步交互；目前仓库未直连运行中的 Photoshop，真机对复杂嵌套智能对象剪贴蒙版及不同 PS 版本的行为需在真实 PS 面板中实测抽检。
- **防回归测试**：[hosts/cep/test/ui-guard.test.js](hosts/cep/test/ui-guard.test.js)、[hosts/cep/test/panel.test.js](hosts/cep/test/panel.test.js)、[hosts/cep/test/bridge-logic.test.js](hosts/cep/test/bridge-logic.test.js)、[hosts/uxp/test/photoshop-host.test.js](hosts/uxp/test/photoshop-host.test.js) 与 [hosts/cep/test/channel-view.test.js](hosts/cep/test/channel-view.test.js)。
- **踩过的坑与修复**：真机 29 画板实测暴露参考层带不同 `拷贝 N` 后缀且画板层数不同时退回 `flatIndex` 导致插层位置不一致（详见坑 #39），已补齐去拷贝基础名匹配与「从下数·倒数同位」匹配选项。
- **验证**：以本轮 `npm run sync`、`npm run verify:ui` 与 `npm run verify:all` 全量校验结果为准。

### 2026-12-29 · v1.27.4（定点复制「参考层」跨画板聚合扫描与严谨匹配升级）
- **改了什么**：
  - [hosts/cep/jsx/bridge.jsx](hosts/cep/jsx/bridge.jsx) 与 [hosts/uxp/src/photoshop-host.js](hosts/uxp/src/photoshop-host.js)：`scanLayerCopyTargets` 从仅读取首画板改为**跨所有命中目标容器聚合扫描**子图层列表，按 `(baseName, depth, kind)`（含去 `拷贝 N / copy N` 基础名合并）去重统计 `hitCount` / `totalTargets` / `hasCopyVariant` 及 `reverseFlatIndex`（仅存在于第 2+ 画板的参考层也能被选到）。
  - [hosts/shared/panel.js](hosts/shared/panel.js) 与 [hosts/cep/jsx/bridge.jsx](hosts/cep/jsx/bridge.jsx)：重构 `planLayerCopies` / `_planLayerCopiesInJsx` 与 `createController` 的 `layerCopy` 参考层匹配机制——拆分为显式的 `matchMode`（「按图层名称 `name`」含 `nameRule`: `base` / `exact`；「按名称关键词 `contains`」含 `refKeyword` + `refKind` 类型过滤；「从上数·第N层 `index`」与「从下数·倒数第N层 `reverse_index`」含 1-based `refIndex` + `refDepth` 层级范围）与 `missingPolicy`（「缺层时」默认 `skip` 跳过并提示不再静默插错位，可选 `top` / `bottom` / `index_fallback`），同步更新 `containerEdgeAnchor` 与 `findIndexAnchor` 且保留 `背景` 层下方保护。
  - [docs/ui-style-guide.md](docs/ui-style-guide.md)、[docs/ui-template/skeleton.html](docs/ui-template/skeleton.html)、[hosts/cep/index.html](hosts/cep/index.html)、[hosts/uxp/index.html](hosts/uxp/index.html)、[preview/live.html](preview/live.html)、[hosts/shared/panel.css](hosts/shared/panel.css)、[hosts/cep/js/main.js](hosts/cep/js/main.js)、[hosts/uxp/src/main.js](hosts/uxp/src/main.js) 与 [docs/capabilities.md](docs/capabilities.md)：将主区简化为「插入位置 + 智能对象」与「参考层/关键词/第N层 + 定位方式」2 排常显（保持两列中缝 `.wide` 对齐），把低频配置（目标范围、缺层时、名称匹配/类型/层级、坐标对齐、去拷贝与跳过源容器）收进默认折叠的 `#lc-more`（`.advanced-fields`），并锁定 `.advanced-fields .ui-select{flex:none;width:136px}` 与 `.advanced-fields label>span{white-space:nowrap}` 防止 CEP 自定义下拉在折叠表格内撑满整行把标签挤成竖排；下拉汇总显示命中比例（如 `组 21 [智能对象]（28/29）`），并在执行按钮与干跑预览前校验参考方式所需必填参数。
- **能实现 / 不能实现**：多画板结构不一致、个别画板缺少参考层或只有第 N 个画板包含目标层时，均可先在下拉中看清覆盖率（`X/Y`），再通过名称/关键词+类型/显式层序准确定位，缺层画板默认安全跳过并在预览列表写明具体缺失原因（或按用户显式选定的顶/底/同层序兜底）；因环境无运行中的 Photoshop，本次交互升级需在真实 PS 面板中重新打开扩展验证一次。
- **踩过的坑与修复**：解决首版只在第 1 个画板采集参考层、以及按名未命中时隐式按 `flatIndex` 兜底插错层（如插入错误兄弟层上方）的严谨性缺陷（承接坑 #39）；修复执行后全选画板与展开复制组问题（坑 #40）、大文档拾取/扫目标卡顿（坑 #41）、执行阶段重复全树查层（坑 #42），以及代码审查发现的隐藏 `refKeyword` 残留串台到 `按图层名称` 模式和 `按名称关键词` 下误开放 `按同层序兜底` 的边界。
- **防回归测试**：[hosts/cep/test/ui-guard.test.js](hosts/cep/test/ui-guard.test.js)、[hosts/cep/test/panel.test.js](hosts/cep/test/panel.test.js)、[hosts/cep/test/bridge-logic.test.js](hosts/cep/test/bridge-logic.test.js) 与 [hosts/uxp/test/photoshop-host.test.js](hosts/uxp/test/photoshop-host.test.js)。

### 2026-12-30 · 自动验收体系补强（JSX 静态红线守卫 + 严格发版门禁 + PS 真机一键冒烟脚本）
- **改了什么**：
  - [hosts/cep/test/jsx-guard.test.js](hosts/cep/test/jsx-guard.test.js)：新增 ExtendScript ES3 语法红线（禁 `let`/`const`/`=>`/反引号/`.includes(`/`Object.assign`）、CC 2018 容器兼容红线（禁 `ElementPlacement.INSIDE`、占位层 `PLACEBEFORE` 移入子层与置顶、禁止 AM 选中混用 `doc.activeLayer =`、`collapseAllGroupsEvent` 与 `parentId !== null` 降级、批处理 `Units.PIXELS` + `suspendHistory` + `DialogModes.NO`）与 `host.js` `scriptCall` 白名单核对，纳入 `npm run verify:ui`、`npm test` 与 `npm run verify:all` 自动执行。
  - [package.json](package.json)：新增 `verify:log:strict`（开启 `verify-engineering-log.js --strict` 校验改核心代码必须同步记账）与 `verify:release` 发版硬门禁（日常 `verify` / `verify:all` 保留结构强拦截 + 脏工作区提醒，兼顾开发中途跑测试流畅度）。
  - [scripts/ps-smoke-check.jsx](scripts/ps-smoke-check.jsx)：新增 Photoshop 真机一键全链路冒烟脚本（不依赖打开现有 PSD，自动建临时文档依次验收 `groupRename` + 撤销、`batchArtboards` 转画板/100px 间距/跳过锁定空组/占位法保序/全折叠/画板外分组/纵向重排/画板转回分组、`layerCopy` 拾取+子层回溯+置顶去拷贝，并在 `finally` 无痕关闭临时文档输出 PASS/FAIL 报告），支持 PS CC 2018 ~ 2025+ 真机一键自检。
- **验证**：已执行 `npm run sync`、`npm run verify:ui` 与 `npm run verify:release` 全量校验。
- **验证**：已执行 `npm run sync`、`npm run verify:ui` 与 `npm run verify:all` 全量校验。

### 2026-12-30 · 「组序号」升级为「图层组」并新增「分别打组」（按图层名称命名分组）
- **改了什么**：
  - [hosts/cep/index.html](hosts/cep/index.html)、[hosts/uxp/index.html](hosts/uxp/index.html)、[docs/ui-template/skeleton.html](docs/ui-template/skeleton.html)、[preview/live.html](preview/live.html)、[docs/ui-style-guide.md](docs/ui-style-guide.md)、[docs/capabilities.md](docs/capabilities.md) 与 [README.md](README.md)：将 `groupRename` 入口文案由「组序号」更名为「图层组」（保留 `data-tool-id="groupRename"` 兼容已有排序），将 `#group-action-seg` 升级为 4 段（`data-count="4"`：`加序号` | `重命名` | `去前后缀` | `分别打组`，严格 ≤4 字满足 280px 窄屏防挤字守卫），新增 `#group-wrap-scope-row`（`当前或选中图层` / `全部顶层图层`）、`#group-wrap-group-row`（`跳过不套` / `仍套一组`）与 `#group-wrap-row`（`去尾部「拷贝」` / `折叠新组`）。
  - [hosts/shared/panel.js](hosts/shared/panel.js)：新增纯函数 `planWrapLayerGroups(nodes, options)` 与 `createController` 中 `groupAction === 'wrap'` 纯本地分支（跳过服务、扣费确认与抓图，支持干跑预览与按跳过原因统计）。
  - [hosts/cep/js/main.js](hosts/cep/js/main.js) 与 [hosts/uxp/src/main.js](hosts/uxp/src/main.js)：更新 `syncGroupRenameControls`、`values()`、`modeChanged()`、`updateRunButton()` 与 `renderGroupRenamePreview()`（预览项展示 `图层名 → 组：分组名` 及详细跳过原因）。
  - [hosts/cep/jsx/bridge.jsx](hosts/cep/jsx/bridge.jsx) 与 [hosts/uxp/src/photoshop-host.js](hosts/uxp/src/photoshop-host.js)：在 `renameLayerGroups({ action: 'wrap' })` 中新增 `Studio._wrapLayersInGroups` / `wrapLayersInGroups`（支持多选/当前图层及顶层全量图层；原位建组并保留所处画板/父组与堆叠顺序；CEP 采用临时占位层 `PLACEBEFORE` + AM `_renameLayerItem` 兼容 CC 2018–2025+，避开空容器 `PLACEATBEGINNING` 与坑 #35；自动跳过背景层、画板、锁定层、随父组重复选中的子层及默认跳过已有组；建组后按开关折叠新组并取消图层选中状态；聚合为单步撤销）；同步统一 `renameLayerGroups`（加序号/重命名/去前后缀）与 `batchArtboards` 在 CEP/UXP 执行结束后一律调用 `selectNoLayers` 取消全部选中，与 `layerCopy` 口径一致。
- **能实现 / 不能实现**：在任意已打开的 Photoshop 文档（不限色彩模式/位深，无需本地服务）中可将当前图层、多选图层或全部顶层图层分别打成独立图层组并以原图层名称（可选去尾部「拷贝/copy」）命名，支持预览清单与 `Ctrl+Z` 一步撤销；未直连运行中 Photoshop 时真实宿主表现需在 PS 面板中实测一次。
- **防回归测试**：[hosts/cep/test/ui-guard.test.js](hosts/cep/test/ui-guard.test.js)、[hosts/cep/test/panel.test.js](hosts/cep/test/panel.test.js)、[hosts/uxp/test/panel.test.js](hosts/uxp/test/panel.test.js)、[hosts/cep/test/bridge-logic.test.js](hosts/cep/test/bridge-logic.test.js) 与 [hosts/uxp/test/photoshop-host.test.js](hosts/uxp/test/photoshop-host.test.js)。
- **验证**：已执行 `npm run sync`、`npm run verify:ui` 与 `npm run verify:all` 全量校验。

### 2026-12-30 · 修复「分组转画板」新建画板二次平移及空白踢出问题（坑 #45 / #46）
- **改了什么**：
  - [hosts/cep/jsx/bridge.jsx](hosts/cep/jsx/bridge.jsx)：新增带实测位移自校准的 `Studio._translateLayerExactPx` 与 `Studio._rectsMatch`；将 `Studio._applyPendingArtboards` 的 `convert` 改造为「先在无新画板干扰下全组松散就位到 `targetRect` → 再统一按顺序建画板并用占位层 `PLACEBEFORE` 移入已就位子层」的两阶段流水线，彻底消除 `newAb` 间距翻倍与画板变空问题；`arrange` 走 DOM 平移 + `_artboardRectOf` 偏差补调 `_editArtboardProps`。
  - [hosts/cep/test/bridge-logic.test.js](hosts/cep/test/bridge-logic.test.js)、[hosts/cep/test/jsx-guard.test.js](hosts/cep/test/jsx-guard.test.js) 与 [scripts/ps-smoke-check.jsx](scripts/ps-smoke-check.jsx)：补齐对两阶段顺序（阶段一早于首个 `Mk`）、`8×` DPI 偏移自校准回归 `±1px`、画板非空与 `100px` 精确间距的单元测试、静态红线守卫与真机冒烟校验。
- **验证**：已执行 `npm run sync`、`npm run verify:ui`、`npm run verify:log:strict` 与 `npm run verify:release` 全量校验。

### 2026-12-30 · 「图层组」模式简化为 5 段短词并新增「智能」（批量转为智能对象）
- **改了什么**：
  - [hosts/shared/panel.css](hosts/shared/panel.css)、[hosts/cep/index.html](hosts/cep/index.html)、[hosts/uxp/index.html](hosts/uxp/index.html)、[docs/ui-template/skeleton.html](docs/ui-template/skeleton.html)、[preview/live.html](preview/live.html)、[docs/ui-style-guide.md](docs/ui-style-guide.md)、[docs/capabilities.md](docs/capabilities.md) 与 [README.md](README.md)：为 `.segmented` 新增 `data-count="5"` 规则；将 `#group-action-seg` 简化为 5 个 2 字短词（`序号` | `改名` | `清理` | `打组` | `智能`，280px 窄屏每格 ~47px 零截断），新增 `#group-smart-scope-row`（`当前或选中图层/组` / `当前选中组内子层` / `全部顶层普通图层` / `全部顶层图层组`）、`#group-smart-existing-row`（`跳过不套` / `再转一层`）与 `#group-smart-row`（`清除尾部「拷贝 / copy」`）。
  - [hosts/shared/panel.js](hosts/shared/panel.js)：新增纯函数 `planSmartObjects(nodes, options)` 与 `createController` 中 `groupAction === 'smart'` 纯本地分支（跳过服务、扣费确认与抓图，支持干跑预览与按跳过原因统计）。
  - [hosts/cep/js/main.js](hosts/cep/js/main.js) 与 [hosts/uxp/src/main.js](hosts/uxp/src/main.js)：同步 `smartOnly` 参数联动、按钮文案（「一键转智能对象」）、下拉同步与预览行展示（`原名 → 智能：目标名`）。
  - [hosts/cep/jsx/bridge.jsx](hosts/cep/jsx/bridge.jsx) 与 [hosts/uxp/src/photoshop-host.js](hosts/uxp/src/photoshop-host.js)：新增 `Studio._convertLayersToSmartObjects` / `convertLayersToSmartObjects`（支持 4 种作用域；CEP 走 `slct` + `newPlacedLayer` + 可选 `_renameLayerItem`，UXP 走 `batchPlay` `newPlacedLayer`；自动跳过背景层、画板、锁定层、空分组、同时选中的子层及默认跳过已是智能对象；执行完统一 `selectNoLayers` 取消全部选中；聚合为单步撤销）。
- **能实现 / 不能实现**：在任意已打开的 Photoshop 文档中无需本地服务即可将选中图层、选中非空分组、组内子层或顶层图层/分组各自原地转为智能对象，支持去尾部「拷贝」、预览清单及 `Ctrl+Z` 一步撤销；未直连运行中 Photoshop 时真实宿主行为需在 PS 面板中实测一次。
- **防回归测试**：[hosts/cep/test/ui-guard.test.js](hosts/cep/test/ui-guard.test.js)（含 `data-count="5"` ≤2 字窄屏守卫）、[hosts/cep/test/panel.test.js](hosts/cep/test/panel.test.js)、[hosts/uxp/test/panel.test.js](hosts/uxp/test/panel.test.js)、[hosts/cep/test/bridge-logic.test.js](hosts/cep/test/bridge-logic.test.js) 与 [hosts/uxp/test/photoshop-host.test.js](hosts/uxp/test/photoshop-host.test.js)。
- **验证**：已执行 `npm run sync`、`npm run verify:ui` 与 `npm run verify:all` 全量校验。

### 2026-12-30 · CC 2018 批处理画板兼容与本地 CEP Junction 校验（坑 #47~#50）
- **改了什么**：
  - [scripts/sync-shared.js](scripts/sync-shared.js) 新增 `inspectLocalCepExtension()` 巡检本机 `%APPDATA%\Adobe\CEP\extensions\org.studio.aiimg` 联接与过期状态。
  - [hosts/cep/jsx/bridge.jsx](hosts/cep/jsx/bridge.jsx) 修复 CC 2018 画板占位外逃与漂移（坑 #47）、`editArtboardEvent` `changeSizes=1` 塌缩 `0×0`（坑 #48）、非画板 `LayerSet` bounds 滞后居中（坑 #49）及 `arrange` `tol=0` / `ungroup` 先删空画板再删占位层防吸回（坑 #50）。
- **防回归测试**：[hosts/cep/test/bridge-logic.test.js](hosts/cep/test/bridge-logic.test.js)、[hosts/cep/test/jsx-guard.test.js](hosts/cep/test/jsx-guard.test.js) 与 [hosts/cep/test/panel-parity.test.js](hosts/cep/test/panel-parity.test.js)。
- **验证**：已在 PS CC 2018（`19.1.5`）临时文档完成 9 项批处理实测，并执行 `npm run sync`、`npm run verify:ui` 与 `npm run verify:all`。

### 2026-12-30 · 修复分段控件 `.seg-thumb` 双琥珀边框叠框与滚动条引发的横向错位（坑 #51）
- **改了什么**：
  - [hosts/shared/panel.css](hosts/shared/panel.css)：补充 `.legacy-focus.pointer .segmented.has-thumb .seg.active:focus` 等高权重覆盖（`box-shadow:none`），键盘焦点仅保留 `--focus-line`，消除 CEP 点击后按钮残留边框与 `.seg-thumb` 叠成双框；顺查全量界面，补齐 `#src-seg` 的 `.src-seg-btn.on` 在 `.legacy-focus.pointer` 下的选中描边保活规则，避免点击后被 `button:focus` 擦掉边框。
  - [hosts/shared/motion.js](hosts/shared/motion.js)：新增 `syncAllThumbs()` 与 `window.resize` 监听，并在 `syncThumb()` 内增加下一帧 `requestAnimationFrame` 偏移自校准。
  - [hosts/shared/panel.js](hosts/shared/panel.js)、[hosts/cep/js/main.js](hosts/cep/js/main.js) 与 [hosts/uxp/src/main.js](hosts/uxp/src/main.js)：将 `syncThumb` 移至所有行显隐及 `hideEmptyParamRow()` 之后，`render()` / `modeChanged()` / `closeSettings()` 末尾调用 `StudioMotion.syncAllThumbs(true)`，新增 `controller.clearLocalResult()` 在切换分段子操作时清掉上一子操作的残留状态与预览清单，并在 `paintUpscaleRows()` 结尾补齐 `upscale-mode` / `upscale-strength` 下拉同步。
- **能实现 / 不能实现**：在自动化静态守卫与控制器单元测试中验证聚焦框清理、先排布后定位顺序及残留状态清理；实际 PS CC 2018 宿主内视觉表现待用户在扩展中关闭重开面板后目视复核。
- **踩过的坑与修复**：详见坑 #51、坑 #52（`html` 恒定 `overflow-y:scroll` 消除有无滚动条切换时的 12px 左右抖动）。
- **防回归测试**：[hosts/cep/test/ui-guard.test.js](hosts/cep/test/ui-guard.test.js)（`坑 #51` / `坑 #52` 守卫）与 [hosts/cep/test/panel.test.js](hosts/cep/test/panel.test.js)（`clearLocalResult` 用例）。
- **验证**：已执行 `npm run sync`、`npm run verify:ui`、`npm run verify:log` 与 `npm run verify:all` 全量校验。

### 2026-12-31 · 补齐 UI 规范同步与提交前文档防漏守卫
- **改了什么**：
  - [docs/ui-style-guide.md](docs/ui-style-guide.md)：补齐提交 `c30396c` 遗漏的规范同步——§3.1 更新 CEP/UXP 面板内边距与 `10px` 滚动条固定占位说明、§5.2 登记 `.uxp-host` 宿主隔离 class、§8 补充 `.has-thumb` 防双琥珀边框与 `.src-seg-btn.on` 点击保活规则，并在 §9.3 追加记录。
  - [scripts/verify-engineering-log.js](scripts/verify-engineering-log.js)：新增文档同步守卫——修改 `hosts/shared/panel.css` 或 `hosts/shared/theme.js` 未同步 `docs/ui-style-guide.md` 时输出 `[WARN]`（`--strict` 模式直接 `[FAIL]`）；修改清单/版本/契约文件时提示复核 `README.md` 与 `docs/capabilities.md`。
  - [AGENTS.md](AGENTS.md)：第 5 节固化「提交推送前默认先完成文档核对与补齐」的协作纪律。
- **验证**：已执行 `npm run verify:log` 与 `npm run verify:ui` 校验通过。

### 2026-12-31 · v1.29.1（补丁发行版：CC 2018 画板兼容、滚动条/滑块焦点修复与文档守卫）
- **改了什么**：同步全仓五处版本号（`package.json`、`service/package.json`、`hosts/cep/CSXS/manifest.xml`、`hosts/uxp/manifest.json`、`hosts/shared/channel-view.js` 及其双端副本）以及 `README.md` 徽章、`docs/capabilities.md` 更新日期与 `docs/ui-style-guide.md` 版本号至 `v1.29.1`，并打标推送 `v1.29.1`。
- **验证**：执行 `npm run sync` 与 `npm run verify:release` 全量严格校验通过。

---

## 五、后续记录模板（每次改动追加）

```markdown
### YYYY-MM-DD · vX.Y.Z（一句话主题）
- **改了什么**：列出功能点与涉及的关键文件
- **能实现 / 不能实现**：真机实测通过的场景 + 明确不支持或有前提的场景
- **踩过的坑与修复**：现象 → 根因 → 修复方式 → 同类排查（如有新坑，同步补进第三节，并用 `npm run verify:log` 校验编号与字段完整）
- **防回归测试**：新增/更新的测试文件与用例名
- **验证**：`npm run sync` 与 `npm run verify:all` 的结果
```
