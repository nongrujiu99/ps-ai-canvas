<div align="center">

<img src="docs/assets/logo-badge.svg" width="104" height="104" alt="AI 图像工坊 Logo">

<h1>AI 图像工坊 · PS AI Canvas</h1>

<p>
  <b>面向 Adobe Photoshop 的原生 AI 图像处理工作台</b><br>
  选区编辑 · 产品精修 · 人像精修 · 提字分层 · 电商洗图 · 图层组 · 画板 · 定点复制 · 去杂物/换背景/调色/打光/修复/改字/翻译 · 溶图 · 扩图 · 放大 · 抠图 · 分层
</p>

[![Version](https://img.shields.io/badge/version-v1.29.1-d99026?style=flat-square)](https://github.com/nongrujiu99/ps-ai-canvas/releases/tag/v1.29.1)
[![Platform](https://img.shields.io/badge/platform-Windows%2010%20%2F%2011-2b313a?style=flat-square)](#环境要求)
[![Photoshop](https://img.shields.io/badge/Photoshop-CC%202018%20--%202025%2B%20(CEP%20%26%20UXP)-2b313a?style=flat-square)](#快速安装)
[![Node.js](https://img.shields.io/badge/Node.js-20.9%2B-3c873a?style=flat-square)](#环境要求)

<p>
  <a href="#快速安装"><b>快速安装</b></a> &nbsp;·&nbsp;
  <a href="#核心能力">核心能力</a> &nbsp;·&nbsp;
  <a href="#使用教程">使用教程</a> &nbsp;·&nbsp;
  <a href="#故障排查">故障排查</a> &nbsp;·&nbsp;
  <a href="#开发者说明">开发者文档</a>
</p>

</div>

---

**AI 图像工坊** 是一套专为修图师与设计师打造的 Photoshop 原生面板（兼容 CEP 与 UXP 双宿主）。插件通过本地 Node.js 微服务安全调度云端图像大模型，所有生成结果均先回传面板预览，支持原图滑块实时对比，确认后以**独立图层**或**新建文档**无损写回 PSD。

> **原型项目声明**：CEP / UXP 在真实 Photoshop 各版本中的加载与蒙版细节尚未逐版本全覆盖实测，详见 [兼容性矩阵](docs/compatibility-matrix.md)。所有云端推理请求可能产生 API 费用，请在操作前配置渠道并核对单价。

<p align="center">
  <img src="preview/live-result.png" width="31%" alt="主面板与扩图倍率推导">&nbsp;
  <img src="preview/live-settings.png" width="31%" alt="多渠道与协议配置">&nbsp;
  <img src="preview/live-running.png" width="31%" alt="任务执行与实时进度">
</p>

---

## 核心特性

- **原画零破坏**：选区编辑逐像素锁死选区外区域；扩图、抠图均生成独立图层；放大独立新建文档，绝不覆盖原稿。
- **20 入口专业工作流（7 固定 +「更多」抽屉，支持拖拽排序）**：包含 17 个 AI 修图入口（**编辑、产品、人像、提字分层、洗图、溶图、扩图、放大、抠图、分层** 与 **去杂物、换背景、调色、重打光、修复、改字、翻译**）以及 3 个纯本地批处理入口 **图层组**（序号/改名/清理/打组/转智能对象）、**画板**（分组转画板/网格排列/贴合整理/转回分组）与 **定点复制**（跨画板聚合扫描参考层、4 种参考定位与缺层策略、智能对象共享/独立控制），均免服务零扣费并支持单次 `Ctrl+Z` 一步撤销。
- **统一输入条、多图参考与真实账单核对**：主面板支持切换底图来源（`合并可见` / `当前图层`）及挂载参考图；支持中转站真实扣费与账户余额/配额查询。
- **多渠道零卡顿调度**：支持 **Google AI Studio (`原生 v1beta`)**、**Google Vertex AI**、**OpenAI 通用中转** 与 **FLUX (BFL)**。主面板分段轨支持 0ms 乐观切换模型，>3MP 大画布扩图自动旁路。
- **安全与隐私闭环**：API Key 按渠道独立加密存放在 **Windows 凭据管理器** 中，不写入明文配置、不随安装包拷贝；本地服务仅监听 `127.0.0.1:32145` 并强制校验随机连接码。

---

## 环境要求

| 组件 | 规格要求 |
| --- | --- |
| **操作系统** | Windows 10 / Windows 11 |
| **Photoshop** | CC 2018 (19.x) – 2023 使用 **CEP** 面板；2024 (25.x) 及以上使用 **UXP** 面板 |
| **构建环境** | [Git for Windows](https://git-scm.com/)、[Node.js 20.9+](https://nodejs.org/)、PowerShell 5.1（系统自带） |
| **绿色包运行** | 已内置便携版 `runtime/node.exe` 与本地服务，部署到目标机器后**无需额外安装 Node.js** |
| **云端凭据** | 至少配置一条图像渠道（Gemini / Vertex / OpenAI 兼容中转）；常规扩图另需 BFL FLUX Key |
| **文档模式** | RGB 颜色、8 位通道（选区编辑与扩图需有活动文档） |

---

## 快速安装

仓库源码托管于 <https://github.com/nongrujiu99/ps-ai-canvas>，采用本地构建绿色包方式部署（不依赖外部云盘或第三方下载器）。

### 1. CEP 一键安装（PS 2018 – 2023，推荐）

1. **完全退出 Photoshop**（安装脚本会检测进程，未退出将安全中止）。
2. 按 `Win + R` 输入 `powershell` 回车打开普通 PowerShell 窗口（**无需**管理员权限）。
3. 复制下方完整指令并粘贴回车，脚本将自动完成 **环境自检 → 拉取源码 → 安装依赖 → 构建绿色包 → 写入扩展目录与调试注册表**：

```powershell
# AI 图像工坊 · Windows CEP 一键构建与安装脚本
$ErrorActionPreference = 'Stop'
function Fail($msg) { Write-Host "`n[安装中止] $msg" -ForegroundColor Red; throw $msg }

Write-Host "[1/5] 检查前置环境与 Photoshop 进程..." -ForegroundColor Cyan
foreach ($cmd in @('git', 'node', 'npm')) {
  if (-not (Get-Command $cmd -ErrorAction SilentlyContinue)) {
    Fail "未检测到 $cmd。请先安装 Git for Windows 与 Node.js 20.9+，安装后重开 PowerShell 再试。"
  }
}
$nodeVer = (node -v).TrimStart('v')
if ([int]($nodeVer.Split('.')[0]) -lt 20) { Fail "当前 Node.js 版本 ($nodeVer) 过低，请升级至 20.9+。" }
if (Get-Process Photoshop -ErrorAction SilentlyContinue) { Fail "检测到 Photoshop 正在运行，请完全关闭后再执行安装。" }

$tmpSrc = Join-Path $env:TEMP ('ps-ai-canvas-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
Write-Host "[2/5] 克隆仓库至临时目录: $tmpSrc" -ForegroundColor Cyan
git clone --depth 1 https://github.com/nongrujiu99/ps-ai-canvas.git "$tmpSrc"
if ($LASTEXITCODE -ne 0) { Fail "仓库克隆失败。请检查网络或代理设置后重试。" }

Write-Host "[3/5] 安装本地服务依赖..." -ForegroundColor Cyan
$svcDir = Join-Path $tmpSrc 'service'
cmd /c "npm --prefix `"$svcDir`" ci"
if ($LASTEXITCODE -ne 0) { Fail "npm ci 安装依赖失败。请确认可访问 registry.npmjs.org。" }

Write-Host "[4/5] 构建绿色扩展包..." -ForegroundColor Cyan
powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $tmpSrc 'release\build-bundle.ps1')
if ($LASTEXITCODE -ne 0) { Fail "绿色包构建失败，请检查上方输出日志。" }

Write-Host "[5/5] 部署扩展至 Photoshop CEP 目录..." -ForegroundColor Cyan
powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $tmpSrc 'dist\studio\install.ps1')
if ($LASTEXITCODE -ne 0) { Fail "扩展安装失败。" }

Write-Host "`n[安装完成] 请启动 Photoshop，在顶部菜单打开：窗口 > 扩展 > AI 图像工坊" -ForegroundColor Green
Write-Host "提示：临时源码目录 ($tmpSrc) 可随时删除，不影响已安装的绿色扩展。" -ForegroundColor DarkGray
```

> **说明**：脚本会自动为 `CSXS.8` ~ `CSXS.12` 写入 `PlayerDebugMode = 1` 以加载未签名扩展。部署目录位于 `%APPDATA%\Adobe\CEP\extensions\org.studio.aiimg`。

---

### 2. 分步构建与手动安装（含手动复制目录说明）

如需保留源码目录或离线部署到其他工作站，可按步构建：

```powershell
git clone https://github.com/nongrujiu99/ps-ai-canvas.git
cd ps-ai-canvas
cmd /c "npm --prefix service ci"
powershell -NoProfile -ExecutionPolicy Bypass -File .\release\build-bundle.ps1
```

构建完成后，绿色包产物位于 `dist/studio/`：

```text
dist/studio/
├── install.bat          # 关闭 PS 后双击即可自动部署
├── install.ps1          # PowerShell 安装脚本（支持平滑覆盖升级）
├── README.txt
├── runtime/node.exe     # 内置便携版 Node 运行时
├── service/             # 本地服务源码与原生依赖（含 sharp）
└── extension/           # CEP 面板前端资源
```

#### 手动复制目录安装位置（CEP）

若需手动拷贝部署到目标机器的 Photoshop 扩展目录：

| 目标范围 | 复制目标路径 | 权限要求 |
| --- | --- | --- |
| **当前用户（推荐）** | `%APPDATA%\Adobe\CEP\extensions\org.studio.aiimg` | 普通用户 |
| **所有用户（系统级）** | `C:\Program Files (x86)\Common Files\Adobe\CEP\extensions\org.studio.aiimg` | 管理员 |

> **手动复制必读**：
> 1. 将 `dist/studio/extension/` 内的所有文件复制到目标 `org.studio.aiimg\` 根目录，同时将 `dist/studio/runtime/` 与 `dist/studio/service/` 文件夹一并放进 `org.studio.aiimg\` 中（确保 `service-path.json` 指向包内相对路径）。
> 2. 在注册表 `HKEY_CURRENT_USER\Software\Adobe\CSXS.8` 至 `CSXS.12` 中添加字符串值 `PlayerDebugMode = 1`。

---

### 3. UXP 安装（PS 2024 及以上）

UXP 扩展需通过 Adobe 官方开发者工具加载：

1. 安装并打开 **UXP Developer Tool**，在 Photoshop 首选项及工具中开启开发者模式。
2. 构建 UXP 包：
   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File .\release\build-uxp.ps1
   ```
3. 在 UXP Developer Tool 中点击 **Add Plugin**，选择 `dist/uxp/org.studio.aiimg.uxp/manifest.json`，点击 **Load**。
4. 在 Photoshop 顶部菜单 **插件 > AI 图像工坊** 打开面板。
5. UXP 沙箱无法自动拉起子进程，请另开终端手动启动本地服务，并将控制台输出的 **Local connection code** 填入面板 **设置 > 本地服务**：
   ```powershell
   cd service
   npm ci
   node src/main.js
   ```

---

## 核心能力

面板集成 20 个专业入口（4×2 图标网格 7 个固定 + 第 8 格「更多」展开抽屉，支持长按拖拽排序），17 个 AI 入口由服务端自动路由至最合适的云端链路，3 个纯本地工具直接调用 Photoshop 脚本批处理：

| 模式 | 路由渠道 | 适用场景 | 交付结果 |
| --- | --- | --- | --- |
| **编辑** | 当前图像渠道 | 选区局部重绘/物体替换/自然补全；参数行勾选「整张重绘」可免选区改全幅 | 按选区灰度蒙版贴回新图层，选区外零改动 |
| **产品** | 当前图像渠道 | 商业产品精修（去瑕 / 质感 / 棚拍）；支持「换纯白底」与有选区时「锁 Logo/文字」 | 新图层交付，勾选保护选区时原图 Logo/文字像素羽化锁死 |
| **人像** | 当前图像渠道 | 商业人像精修（自然 / 质感 / 影棚）；支持有选区时「锁五官/细节」，无选区自动整图 | 新图层交付，保留真实皮肤质感并锁住五官与细节 |
| **提字分层** | 原生 Gemini / Vertex（含主体需 NB3） | 识别海报/详情页文字并分层：提取无字底图、可选透明主体与原生可编辑文字图层 | **一次建组**，生成无字底图 + 可选主体 + 可编辑 `TextLayer` |
| **洗图** | 当前图像渠道 | 电商场景洗图（微改过查重 / 换搭换景 / 同风重构）；支持 `构图`/`商品`/`人像`/`色调` 4 项自由多选锁定与海报文字开关 | 整图场景重构回新图层；有选区时锁选区像素 |
| **7 个专用修图入口** | 当前图像渠道（消除/换字/翻译仅原生香蕉） | **去杂物、换背景、调色、重打光、修复、改字、翻译**，支持选区/整图与参考图挂载 | 新图层交付或选区回贴 |
| **溶图** | 当前图像渠道 | 将素材融入场景，v1.25+ 启用软框选并羽化贴回边缘，支持留空自动匹配光影 | 按羽化选区贴回新图层 |
| **扩图** | FLUX (≤3MP) / 图像渠道 (>3MP) | 四向画布延展（1.0–2.0×），支持从画布透明边缘自动推算倍率 | 扩展画布并新建独立图层，原图层零改动 |
| **放大** | 当前图像渠道 (原生/Vertex) | **超分（保真）**：`task=UPSCALE` 只补纹理、文字/LOGO 不变<br>**重绘（增强细节）**：分轻/标/强三档救糊图 | **新建独立文档**（2K / 4K 档位），原文档不动 |
| **抠图** | 当前图像渠道 (支持 NB3) | 一键主体抠图，提示词可留空或限定保留对象 | 真透明底（Alpha PNG）新图层，原图层不动 |
| **分层** | 当前图像渠道 (支持 NB3) | 将画面拆解为 2–6 层独立透明底元素（按张数计费，支持中途止损交付） | **一次铺出 N 个图层**，单次 `Ctrl+Z` 即可还原 |
| **图层组** | 纯本地宿主 API（免服务·零扣费） | 支持批量加序号、统一改名/查找替换、批量清理前缀与「拷贝/copy」、选中图层分别打组并按图层名命名、批量转为智能对象及干跑预览 | 直接改名、新建分组或转为智能对象，单次 `Ctrl+Z` 一步还原 |
| **画板** | 纯本地宿主 API（免服务·零扣费） | 分组转画板（按原组名或序号）、按组内底图/继承文档尺寸、网格/单行/单列/自定义排列及常规整理/转回分组 | 直接创建/重排/整理画板，单次 `Ctrl+Z` 一步还原 |
| **定点复制** | 纯本地宿主 API（免服务·零扣费） | 拾取图层组/智能对象并跨画板聚合扫描参考层，支持按名称/关键词+类型/从上数/从下数、4 种缺层策略、坐标对齐与干跑预览 | 复制并精确插入目标指定层位，单次 `Ctrl+Z` 一步还原 |

---

## 使用教程

### 第一步：初始化连接与配置渠道

1. **启动本地服务**：CEP 绿色包点击面板顶部提示条「点击启动」或直接触发任务即可自动拉起服务；UXP 请先运行 `node service/src/main.js` 并填入连接码。
2. **配置模型渠道**：点击右上角齿轮进入 **设置**：
   - **图像渠道**（支持多条，可自定义简称）：选择协议（**原生 v1beta** / **Vertex AI** / **OpenAI 通用**），填入服务地址与 API Key，点亮需要的模型预设（如 `NB3`、`3.1 Flash`、`3 Pro`、`GPT 2.6` 等）或添加自定义模型 ID。
   - **FLUX 渠道**：填入 Black Forest Labs API Key，专门负责 `≤3MP` 的高质量四向精确扩图。
3. **验证与保存**：点击 **测试连通** 确认网络与鉴权通过后，点击 **保存**。配置好多个渠道/模型后，主面板上方会自动出现 **分段切换轨**，支持单点毫秒级切换。

### 第二步：各模式操作指南

#### 1. 选区编辑 / 产品精修 / 人像精修
1. **普通编辑**：在画布中用套索或选框工具选中目标区域（请勿同时跨照片与透明区），写指令或留空智能填充；若要改整幅画面，直接在参数行勾选 **整张重绘**（勾选后无需画选区）。
2. **产品精修**：选择档位（去瑕 / 质感 / 棚拍），可勾选 **换纯白底**；若不想让产品上的 Logo 或小字变形，先用选区框住文字区域并勾选 **锁 Logo/文字**（不画选区时自动整图精修）。
3. **人像精修**：选择档位（自然 / 质感 / 影棚），有选区时可勾选 **锁五官/细节** 保护局部原像素不变；不画选区或全选画布时自动整图精修。
4. 可在参数行调整 **质量档**（快速 / 标准 / 精细），点击底部单按钮 **生成预览**（运行中按钮切换为 **停止生成**），确认满意后点击 **应用** 贴回 PSD。

#### 2. 溶图
1. 用选区框住待融合素材及周围一小圈环境（**不可框满 ≥90% 画布**，否则请改用「整张画面重绘」）。
2. 在「画面描述」中填写光影与材质融合要求（**溶图模式下描述为必填**），可在「光影模板」下拉中选「＋ 存为当前模板」复用常用提示词。
3. 生成后应用即可保留自然的接触阴影与边缘泛光。

#### 3. 智能扩图
- **透明边自动推导（推荐）**：先用 Photoshop 裁剪工具拉大画布留出透明边，用选区框选透明区域，面板会自动推算四向倍率（输入框变为只读灰度读数）。
- **手动输入倍率**：在四向网格中填入 `1.0` ~ `2.0` 倍率。
- **最佳实践**：单边扩展建议控制在 **15% 以内**；描述框**可留空**，若填写请仅描述延展区域的材质与光线（如 `深色木地板延续、柔和自然光`），切勿列举新物体。照片超过 **3MP** 时将自动切换至图像渠道整图扩图以消除接缝暗角。

#### 4. 超分放大
1. 切换至「放大」，选择 **放大方式** 与目标 **输出档位**（`2K` / `4K`）：
   - **超分（保真）**：仅 `NB3` 及兼容别名支持，适合轻微压缩、噪点图，**严格保持原有构图、文字与 LOGO 不变形**。
   - **重绘（增强细节）**：所有原生模型支持，适合严重模糊救片，支持设置 **增强强度**（轻 / 标准 / 强）。
2. 应用后会自动打开全新尺寸的文档，保护原文档不被破坏。

#### 5. 抠图与分层
- **抠图**：无需选区，支持留空直接提取主体，或描述保留范围（如 `仅保留前景人物`），输出真透明底图层。
- **分层**：选择拆解层数（`2`–`6` 层）与质量档。生成后点击应用会一次性平铺 N 个带编号的透明图层；若中途某层因网络中断，已完成的层数仍会保留交付并按实际出图数计费。

### 快捷键与高频技巧

| 操作 | 快捷方式 / 说明 |
| --- | --- |
| **快速生成** | 描述框内按 `Ctrl + Enter`（macOS 为 `Cmd + Enter`） |
| **原图实时对比** | 点击结果卡片缩略图进入大图对比，拖拽竖线或按 `←` / `→` 方向键对比；**长按 `Space` 空格键**瞬间切换查看 100% 原图，松开恢复 |
| **快速应用与切换** | 按数字键 `1`~`4` 切换候选焦点，`Enter` 直接应用，键盘 `[` / `]` 翻看历史生成批次（不重复计费） |
| **主题与界面** | 设置页底部支持切换 **自动 / 深色 / PS 灰 / 浅色**，最小适配 280px 窄面板 |
| **带选区快速启动** | CEP 可通过 **文件 > 脚本** 运行 `dist/cep/studio-selection.jsx` 携带当前选区打开面板 |

---

## 故障排查

| 常见问题 | 排查与解决方法 |
| --- | --- |
| **一键安装脚本报错** | 缺 `git`/`node` → 安装 Git 与 Node 20.9+ 后**重开 PowerShell**；报「PS 正在运行」→ 完全关闭 Photoshop 后重试；依赖拉取失败 → 检查能否访问 `registry.npmjs.org` 或使用代理后走分步安装。 |
| **本地服务未启动 / 超时** | 点击面板顶部状态条重试；查看日志 `%LOCALAPPDATA%\Studio AI Image\service.log`。检查绿色包安装目录下是否同时包含 `runtime/node.exe` 和 `service/src/main.js`。 |
| **连接码无效** | 本地服务与面板连接码不匹配。重启服务后在 **设置 > 本地服务** 中重新填入控制台显示的连接码。 |
| **测试连通成功但生成报错** | 连通测试仅校验地址、Key 与模型列表，不扣费也不校验账户余额/出图配额，请核对平台账单与模型权限。 |
| **设置页底部提示版本不一致** | 后台常驻了旧版 `node.exe`。完全退出 Photoshop 并结束后台 `node.exe` 进程，重新打开面板即可加载新版服务。 |

---

## 开发者说明

仓库工程化脚本与详细开发文档：

- **常用命令**：
  - `npm run sync`：将 `hosts/shared/` 的 6 个唯一源（`panel.js`、`panel.css`、`channel-view.js`、`compare-view.js`、`theme.js`、`motion.js`、`blend-presets.js` 等共享文件）同步至 CEP 与 UXP 两端。
  - `npm run verify:ui`：快速校验共享同步、`ui-guard` 视觉基准与双端一致性。
  - `npm run verify:all`：执行 UI 基准校验 + 工程日志守卫（`verify:log`）+ 全量前端/后端自动化测试 + 打包完整性校验。
  - `npm run build`：一键打包绿色安装产物至 `dist/studio/`。
  - `powershell -ExecutionPolicy Bypass -File .\release\install-dev-cep.ps1 -Link`：以 NTFS Junction 软链方式安装 CEP 开发态，修改代码执行 `npm run sync` 后在 PS 重开面板即刻生效。
- **扩展阅读**：
  - [功能与能力边界](docs/capabilities.md) — 六模式阈值、超分与重绘差异、实测耗时与费用说明
  - [工程演进与踩坑总账](docs/engineering-log.md) — 各渠道实测真值、历史故障排查与防回归守卫
  - [二次开发指南](docs/development-guide.md) — 接入新渠道、新增模式、修改贴回逻辑指南
  - [UI 样式与规范](docs/ui-style-guide.md) — 暗房仪器视觉体系与 Chromium 61 兼容性红线
  - [项目强制约定](AGENTS.md) — AI 与协作者必须遵守的编码与测试规范
