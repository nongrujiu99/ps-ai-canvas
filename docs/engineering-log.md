# 工程演进、能力边界与踩坑总账（Engineering Log）

> **给后来者与任意 AI 助手**：本文件是本仓库的**持久化工程记忆**。
> 在改代码、排查故障、接入新渠道之前，**先扫一遍第 1 节（能力边界）和第 3 节（踩坑清单）**，避免重复踩坑；每次完成改动或真机验证后，按第 5 节模板追加记录。

---

## 一、各渠道与模型的能力边界（真机实测真值）

> 下面均为真实环境验证过的结论，**不要凭想象承诺未验证的能力**。

| 渠道与协议 | 典型地址 | 支持的预设模型 | 编辑 / 溶图 | 扩图 | 放大 | 抠图（透明底） | 分层（3~6层） | 已知限制 / 注意事项 |
|---|---|---|---|---|---|---|---|---|
| **Google AI Studio**（`原生 v1beta`） | `https://generativelanguage.googleapis.com/v1beta` | `NB3` / `3.1 Flash` / `3 Pro` | ✅（NB3 带原生遮罩 + 3 档质量） | >3MP 借道 ✅ | ✅ NB3 支持 **超分（保真）+ 重绘**；其余仅重绘 | ✅ 仅 `NB3` | ✅ 仅 `NB3` | 只认 `x-goog-api-key`（带 Bearer 会 401）；预付额度用完返回 `HTTP 402` |
| **Google Vertex AI**（`Vertex AI`） | `https://aiplatform.googleapis.com/v1` | `3.1 Flash` / `3 Pro` | ✅（裁剪重绘贴回） | >3MP 借道 ✅ | ⚠️ 仅 **重绘放大**（超分置灰） | ❌ | ❌ | Express Mode `AQ.` Key **不支持 `GET /models`**（固定 401），连通测试走 `gemini-3.5-flash-lite` 最小文本探针；不支持 `NB3` |
| **第三方中转 · 原生**（`原生 v1beta`，如 `ai.comfly.org` New API） | `https://ai.comfly.org`（填 `/v1` 会自动转 `/v1beta`） | `NB3` / `3.1 Flash` / `3 Pro` + 自定义 | ✅（NB3 满血） | >3MP 借道 ✅ | ⚠️ **Comfly 实测**：重绘可用；**直通超分（`task=UPSCALE` 无文本）稳定报 `HTTP 502`** | ✅ 实测 `NB3` 2048² 透明底 PNG 通过 | ⚠️ 实测 `NB3` 可拆出透明挖空层，但中转长连接偶发 `ECONNRESET` 中断（已自动保留已完成层） | 允许 `sk-` Key，双头鉴权（`x-goog-api-key` + `Bearer`）；**连通测试必须走免费 `GET /v1/models`**，绝不能往图像模型发 `"hi"` |
| **第三方中转 · OpenAI 通用**（`OpenAI 通用`） | `https://ai.comfly.org/v1` | Gemini 3 个 + `GPT 2.6` / `GPT 2.5` / `GPT 2` + 自定义 | ✅（标准 `mask` 局部重绘） | >3MP 借道 ✅（带 `mask` 三形态重试） | ❌ 后端直接拒绝 | ❌ 无透明底支持 | ❌ 无透明底分层 | Comfly 里的 GPT 模型准确 ID 为 `gpt-image-2`、`gpt-image-2.6-flare` / `sunburst`、`gpt-image-2.5-flare` / `sunburst` |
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

---

## 五、后续记录模板（每次改动追加）

```markdown
### YYYY-MM-DD · vX.Y.Z（一句话主题）
- **改了什么**：列出功能点与涉及的关键文件
- **能实现 / 不能实现**：真机实测通过的场景 + 明确不支持或有前提的场景
- **踩过的坑与修复**：现象 → 根因 → 修复方式（如有新坑，同步补进第三节）
- **防回归测试**：新增/更新的测试文件与用例名
- **验证**：`npm run sync` 与 `npm run verify:all` 的结果
```
