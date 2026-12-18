# 工程演进、能力边界与踩坑总账（Engineering Log）

> **给后来者与任意 AI 助手**：本文件是本仓库的**持久化工程记忆**。
> 在改代码、排查故障、接入新渠道之前，**先扫一遍第 1 节（能力边界）和第 3 节（踩坑清单）**，避免重复踩坑；每次完成改动或真机验证后，按第 5 节模板追加记录。

---

## 一、各渠道与模型的能力边界（真机实测真值）

> 下面均为真实环境验证过的结论，**不要凭想象承诺未验证的能力**。

| 渠道与协议 | 典型地址 | 支持的预设模型 | 编辑 / 溶图 | 扩图 | 放大 | 抠图（透明底） | 分层（2~6层） | 已知限制 / 注意事项 |
|---|---|---|---|---|---|---|---|---|
| **Google AI Studio**（`原生 v1beta`） | `https://generativelanguage.googleapis.com/v1beta` | `NB3` / `3.1 Flash` / `3 Pro` | ✅（NB3 带原生遮罩 + 3 档质量） | >3MP 借道 ✅ | ✅ NB3 支持 **超分（保真）+ 重绘**；其余仅重绘 | ✅ 仅 `NB3` | ✅ 仅 `NB3` | 只认 `x-goog-api-key`（带 Bearer 会 401）；预付额度用完返回 `HTTP 402` |
| **Google Vertex AI**（`Vertex AI`） | `https://aiplatform.googleapis.com/v1` | `3.1 Flash` / `3 Pro` | ✅（裁剪重绘贴回） | >3MP 借道 ✅ | ⚠️ 仅 **重绘放大**（超分置灰） | ❌ | ❌ | Express Mode `AQ.` Key **不支持 `GET /models`**（固定 401），连通测试走 `gemini-3.5-flash-lite` 最小文本探针；不支持 `NB3` |
| **第三方中转 · 原生**（`原生 v1beta`，如 `ai.comfly.org` New API） | `https://ai.comfly.org`（填 `/v1` 会自动转 `/v1beta`） | `NB3` / `3.1 Flash` / `3 Pro` + 自定义 | ✅（NB3 满血） | >3MP 借道 ✅ | ⚠️ **Comfly 实测**：重绘可用；**直通超分（`task=UPSCALE` 无文本）稳定报 `HTTP 502`** | ✅ 实测 `NB3` 2048² 透明底 PNG 通过 | ⚠️ 实测 `NB3` 可拆出透明挖空层，但中转长连接偶发 `ECONNRESET` 中断（已自动保留已完成层） | 允许 `sk-` Key，双头鉴权（`x-goog-api-key` + `Bearer`）；**连通测试必须走免费 `GET /v1/models`**，绝不能往图像模型发 `"hi"` |
| **第三方中转 · OpenAI 通用**（`OpenAI 通用`） | `https://ai.comfly.org/v1` | Gemini 3 个 + `GPT 2.6` / `GPT 2.5` / `GPT 2` + 自定义 | ✅（标准 `mask` 局部重绘；无质量档，前端自动隐藏） | >3MP 借道 ✅（带 `mask` 三形态重试） | ❌ 后端拒绝 + 前端置灰 | ❌ 后端拒绝 + 前端置灰 | ❌ 后端拒绝 + 前端置灰 | Comfly 里的 GPT 模型准确 ID 为 `gpt-image-2`、`gpt-image-2.6-flare` / `sunburst`、`gpt-image-2.5-flare` / `sunburst` |
| **FLUX（BFL）** | `https://api.bfl.ai` | `flux-pro-1.1` 等 | — | ✅ **≤3MP 常规扩图固定走 FLUX** | — | — | — | 无 `/models` 接口，测试连通走 `/v1/credits`（顺带返回余额） |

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
