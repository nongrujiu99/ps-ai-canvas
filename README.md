# AI 图像工坊

Windows Photoshop 的 AI 选区编辑、扩图与文生图面板。面板在 Photoshop 里运行，图像处理交给你本机的 Node.js 服务，服务再把任务转发给云端的图像模型；结果先回面板预览，确认后才写回 PSD。

- **PS 2018–2023**：CEP 面板，可一键安装。
- **PS 2024 及更新**：UXP 面板，需要用 UXP Developer Tool 加载。
- **生成渠道**：按操作分工——选区编辑与整图重绘走 Gemini（OpenAI 兼容中转 / Vertex AI Express），扩图走 Black Forest Labs FLUX；文生图二选一。
- **API Key**：存在 Windows 凭据管理器，按当前 Windows 用户加密，不写进配置文件，也不随安装包拷贝。

> 这是原型项目。CEP/UXP 在真实 Photoshop 中的加载、蒙版羽化与图层回填尚未逐版本实测；详见 [兼容性记录](docs/compatibility-matrix.md)。生成请求可能产生费用，请先配置渠道并确认单价。

**第一次用？** 直接跳到 [快速上手](#快速上手)（装好后三步跑通），或先看 [从 GitHub 安装](#从-github-安装)。

## 界面预览

面板运行在 Photoshop 内部，五种模式、倍率推导、预览对比、渠道配置都在同一处完成。

<p align="center">
  <img src="preview/live-result.png" width="32%" alt="扩图结果与倍率推导">
  <img src="preview/live-settings.png" width="32%" alt="渠道设置页">
  <img src="preview/live-running.png" width="32%" alt="生成中状态">
</p>

## 目录

- [环境要求](#环境要求)
- [从 GitHub 安装](#从-github-安装)
  - [CEP 一键安装](#cep-一键安装ps-20182023)
  - [分步安装](#分步安装)
  - [UXP 安装](#uxp-安装ps-2024)
- [快速上手](#快速上手)
- [功能范围](#功能范围)
- [使用教程](#使用教程)
- [常见问题](#常见问题)
- [开发者说明](#开发者说明)
- [实现约定](#实现约定)
- [边界与参考](#边界与参考)

## 环境要求

| 项目 | 要求 |
| --- | --- |
| 操作系统 | Windows 10 / 11 |
| Photoshop | CC 2018（19.x）或更新；2018–2023 用 CEP，2024+ 用 UXP |
| 一键安装 | Node.js 20.9+、Git for Windows、PowerShell 5.1（系统自带） |
| 已安装的绿色包 | 自带 Node 运行时与本地服务，目标机不需要另装 Node |
| 账号 | Gemini 与 FLUX 各一个 API Key；只用一个操作的话配一条也能跑 |
| 文档 | RGB、8 位；选区编辑与扩图需要有活动文档 |

一键安装脚本会先构建绿色包，因此**构建时**需要 Node.js 和 Git；安装完成后的扩展目录里已经带上 `runtime/node.exe` 和 `service/`，之后可以删掉临时源码目录。

## 从 GitHub 安装

仓库地址：<https://github.com/nongrujiu99/ps-ai-canvas>

仓库**没有发布 GitHub Release 安装包**，安装方式是克隆源码后本地构建。下面的「一键安装」已经把
克隆、构建、安装三步合成一条可复制的命令；只想手动控制每一步的话看 [分步安装](#分步安装)。

### CEP 一键安装（PS 2018–2023）

1. **关闭 Photoshop。** 安装脚本会检查进程，开着 PS 会直接退出。
2. **确认前置条件**：本机已装 Git for Windows 和 Node.js 20.9+（`node -v` 可查看），两者都要在 PATH 里。
3. **打开 PowerShell**（不是 cmd），把下面这一整行整段复制后回车：

```powershell
$ErrorActionPreference='Stop'; $src=Join-Path $env:TEMP ('ps-ai-canvas-'+[guid]::NewGuid().ToString('N').Substring(0,8)); git clone --depth 1 https://github.com/nongrujiu99/ps-ai-canvas.git "$src"; if ($LASTEXITCODE -ne 0) { throw 'git clone failed' }; $svc=Join-Path $src 'service'; npm --prefix "$svc" ci; if ($LASTEXITCODE -ne 0) { throw 'npm ci failed' }; $build=Join-Path $src 'release\build-bundle.ps1'; powershell -NoProfile -ExecutionPolicy Bypass -File "$build"; if ($LASTEXITCODE -ne 0) { throw 'build failed' }; $install=Join-Path $src 'dist\studio\install.ps1'; powershell -NoProfile -ExecutionPolicy Bypass -File "$install"; if ($LASTEXITCODE -ne 0) { throw 'install failed' }; Write-Host "安装完成，源码临时目录：$src"
```

这一行按顺序做四件事，任一步失败就停下来并报错：**克隆仓库 → `npm ci` 装依赖 → `build-bundle.ps1` 构建绿色包 → `install.ps1` 装扩展**。成功后会打印安装位置：`%APPDATA%\Adobe\CEP\extensions\org.studio.aiimg`。临时源码目录可以删，不影响已安装的扩展。

4. 打开 Photoshop，选择 **窗口 > 扩展 > AI 图像工坊**。若面板没有出现，重启 Photoshop 后重试。

一键安装会为 CSXS 8–12 写入 `PlayerDebugMode=1`，让未签名的 CEP 扩展能加载。仓库不包含 Adobe 签名证书，因此这里不提供 ZXP 正式签名包。

### 分步安装

如果一键命令中的某一步失败，或你想保留源码，按需执行：

```powershell
git clone https://github.com/nongrujiu99/ps-ai-canvas.git
cd ps-ai-canvas
npm --prefix service ci
powershell -NoProfile -ExecutionPolicy Bypass -File .\release\build-bundle.ps1
```

构建结果在 `dist/studio/`：

```text
dist/studio/
├── install.bat          双击这个
├── install.ps1
├── README.txt
├── runtime/node.exe     面板用来启动服务的便携 Node
├── service/             本地服务（含 sharp 二进制）
└── extension/           CEP 面板
```

关掉 Photoshop，双击 `dist/studio/install.bat`，再打开 **窗口 > 扩展 > AI 图像工坊**。

也可以只构建开发加载用的 CEP 包：`powershell -File .\release\build-cep.ps1`，然后按 Photoshop 版本安装：

```powershell
# PS 2018（19.x）
powershell -ExecutionPolicy Bypass -File .\release\install-dev-cep.ps1 -CsxsVersion 8
# PS 2019–2020（20–21.x）：-CsxsVersion 9
# PS 2021（22.x）：-CsxsVersion 10
# PS 2022–2023（23–24.x）：-CsxsVersion 11
```

开发安装会把扩展放进同一个 `%APPDATA%` 目录，但 `service-path.json` 指向你克隆的源码目录；移动或删除源码后，面板将拉不起服务。已存在同名扩展时该脚本会停止，需先手动移走旧目录。

### UXP 安装（PS 2024+）

UXP 不能通过上面的 CEP 安装脚本加载，也没有一键入口：

1. 安装并打开 **UXP Developer Tool**，在 Photoshop 与工具中启用开发者模式。
2. 构建 UXP 包：`powershell -NoProfile -ExecutionPolicy Bypass -File .\release\build-uxp.ps1`。
3. 在 UXP Developer Tool 中选择 **Add Plugin**，打开 `dist/uxp/org.studio.aiimg.uxp/manifest.json`，点 **Load**。
4. 在 Photoshop 的 **插件** 菜单打开 **AI 图像工坊**。

UXP 面板不会自动启动本地服务。另开一个终端，在克隆目录执行：

```powershell
cd service
npm ci
node src/main.js
```

记下启动窗口显示的 **Local connection code**（本机连接码），在面板 **设置 > 本地服务** 里填入并点「使用此连接码」。服务窗口要保持打开；服务只监听 `127.0.0.1:32145`。

## 快速上手

装好扩展后，最短路径是三步：**拉起本地服务 → 在设置里填两条渠道的 Key → 框选后生成并应用**。
下面按这个顺序展开（以 CEP 绿色包为例；UXP 需先手动启动服务，见 [UXP 安装](#uxp-安装ps-2024)）。

1. **确认服务已启动。** 面板顶部状态条显示「本地服务未启动 · 点此启动」时点一下，绿色包会用自带 Node 直接拉起服务，连接码自动读取。直接点「生成预览」也会尝试拉起。
2. **打开设置（右上角齿轮）> 生成渠道**，两块凭据分别填：

   | 通道 | 需要填写 | 服务哪条操作 |
   | --- | --- | --- |
   | Gemini | 服务地址（以 `/v1` 结尾）、API Key、模型、尺寸模式 | 选区编辑、整图重绘，以及「文生图渠道」选它时的文生图。填 Vertex AI 地址会自动切换 Vertex 预设模型；`AQ.` 开头的 Key 是 Express Mode，连通探针不会去调 `/models` |
   | FLUX | API Key、文生图模型 | 扩图（走 `/flux-pro-1.0-expand`，按四边像素延展，不靠提示词）；「文生图渠道」选它时的文生图 |

   分组开头的**文生图渠道**只影响「生成」这一种模式：选区编辑与扩图的路由是固定的，面板上不可改，因而两条通道的 Key 互不覆盖。

3. 点 **测试连通** 先验 Key、地址和模型名，再点 **保存**。测试连通只回答「地址通不通、Key 有没有效、模型名在不在列表里」，不验证余额、出图权限和模型此刻是否可用；通过不等于一定能出图。
4. 回主界面，打开一张 RGB 8 位文档，选一种模式开始生成。

API Key 保存后不会在面板回显。它存在当前 Windows 用户的凭据管理器里（Gemini `Studio.AiImg.ThirdParty`、FLUX `Studio.AiImg.BFL`），换电脑或重装系统后要重新填一次。

## 功能范围

五种模式，服务端按操作固定分渠道（只有文生图可切）：

| 模式 | 渠道 | 能做什么 |
| --- | --- | --- |
| 编辑 | Gemini | 圈选区改局部，选区外不动；可勾「整张画面重绘」并调修改幅度 |
| 溶图 | Gemini | 把素材融进场景，链路与编辑相同，靠提示词约束光影 |
| 扩图 | FLUX | 四向扩 1–2 倍，倍率可从画布透明边自动推算；结果永远是独立图层 |
| 放大 | Gemini | AI 重绘放大到 2K / 4K，结果新建文档，当前文档不动 |
| 生成 | Gemini / FLUX | 六组比例 × 三档 = 18 个精确尺寸（长边 1024 / 2048 / 4096），候选 1–4 张 |

跨模式的通用件：结果预览 + 原图对比滑块、历史批次翻看（不重复付费）、失败重试只重下载不重新生成、
长任务可停止、提示词模板（编辑四条内置，溶图只用自己的）、四套主题、面板内配渠道并测试连通。

几条要知道的边界：**4K 是输出上限**，照片超过 **3MP** 的扩图会自动改走 Gemini 整图扩（原图像素不动，
但宽画布采样约 0.74×、条带略软；`STUDIO_EXPAND_LARGE_MP=6.7` 可回到旧口径）；**放大是 AI 重绘**，小字与 LOGO 可能变化；**多候选只有兼容中转支持**，
FLUX 一次一张；**没有批处理、没有队列持久化、没有本地模型**；**UXP（PS 2024+）尚未真机验证**。

完整的模式清单、自动判定阈值、实测耗时与费用、做不到的事，见 [docs/capabilities.md](docs/capabilities.md)。

## 使用教程

面板顶部依次是：文档状态、渠道信号行、模式切换（**编辑 / 溶图 / 扩图 / 放大 / 生成**）、画面描述、短参数（候选数量、随机种子，生成模式还有输出尺寸）、「更多选项」和「生成预览」。

### 选区编辑

1. 在 Photoshop 里框选要修改的区域。
2. 保持「选区编辑」，在「画面描述」里写需求，例如「把选区里的杯子换成白色陶瓷花瓶」。
3. 描述留空时走自然补全：服务端会按周围内容填充；有描述时按指令局部重绘。
4. 想重画整幅画面，展开 **更多选项**，勾选「整张画面重绘」，并按需调「修改幅度」。
5. 点 **生成预览**。结果先出现在候选卡片区，原 PSD 不会被改动；满意后点卡片上的 **应用**，结果作为新像素图层贴回，选区灰度用作图层蒙版。

选区同时压住照片和透明区时会被判为「不明确」，面板会要求只框照片内部；没有选区时不会提交付费请求。

### 溶图

1. 用选区圈住要融进去的那块素材（选区可以略大于素材，留一圈环境）。
2. 保持「溶图」，在「光影模板」下拉里选一条自己存的模板，或直接在描述框里写光线与材质——
   **这一栏必须自己写**：溶图没有内置模板，留空等于不送提示词，服务端只会「自然补全」。
3. 写好之后点 **生成预览**，后续与应用流程和选区编辑完全相同（按选区贴回）。

想复用：在同一个下拉里选「＋ 存为当前模板」，名字取描述第一句、最多 10 字；模板存在本机，CEP 与 UXP 各存各的。
内置模板删不掉，自定义的可以选「－ 删除当前模板」。

### 扩图

两种方式：

- **透明边推导（推荐）**：先在 Photoshop 里把画布向要扩的方向拉大，再框选新增的透明边缘。面板会从透明边自动推导四向倍率；推导成功时倍率框是灰色只读「读数」，推不出来才是可编辑输入。
- **四向比例**：直接在画布示意图的上/右/下/左四个框里填倍率（1.0–2.0，1 表示不扩）。

填写提示：单边延伸建议控制在 **15% 以内**；超过 20% 更容易出现物体被复制或整张画面被重画。描述只写材质、光线、景深，不要列「右边加一个架子」这类物体清单；模型会把清单理解成「要新画的东西」。

照片超过 **3MP** 时，**这一次任务会改用 Gemini 整图一次扩**：它看得见整张照片，画布补到标准比例后一次出图，只取新增条带（原图像素零改动）。这条线不是 FLUX 的容量上限（它能一次吃 6.7MP），而是**质量线**：FLUX 的新增条带会自带暗角、对比度偏低，和原图之间留下一道看得出颜色的接缝，且重试之间很稳定——那是模型的系统性偏差，靠重试解决不了。代价是 4K 输出对宽画布会略低一档采样——5504 宽的画布约 0.74×，条带放大约 1.34×，轻微发虚但场景是同一张；面板的提示行会写明这次走了哪条路。之前这里是「分段接着画」，实测在 7 段时底部会整条变成另一个场景，已不再作默认。想保留旧口径，用 `STUDIO_EXPAND_LARGE_MP=6.7` 启动服务。

没配 Gemini 的机器仍然退回到分段模式（滑窗 + 96px 羽化，一次只能扩一条边）。

生成后点候选图进大图，用中间的竖线对比：左边原图、右边生成后；拖滑块或按方向键都能移动。点 **只看结果** 切到单图。结果尺寸与画布一致时，点应用会扩展当前 PSD 并新建 `AI 图像工坊 扩图` 图层；尺寸对不上或文档在处理期间变化时，会把结果另开为文档，避免错位。

### 放大

1. 切到「放大」，选输出档位：**4K（约 4800）** 或 **2K（约 2400）**。
2. 点 **生成预览**。这是 AI 重绘放大：构图保持，但纹理、小字与 LOGO 可能与原图不同。
3. 点应用后结果写进**新建的文档**，当前文档一个像素都不动——避免「放大一次把原图覆盖了」。

实测 1448×1086 → 4800×3584 约 29 秒（4K 档，走 Gemini）。

### 生成

1. 切到「生成」模式，写画面描述（此模式必填）。
2. 选输出尺寸、候选数量（1–4 张）；需要复现时填随机种子，留空为随机。尺寸每组三档：
   长边 1024（1K）/ 2048（2K）/ 4096（4K）。4K 走模型的 4K 档，出图更慢也更贵
   （实测 4096×2304 一张约 ¥0.26、一两分钟），但结果是面板上写的那一级像素。
3. 点 **生成预览**，挑一张后应用。生成模式没有底稿，大图预览里只显示单张结果，面板会说明原因。

### 常用操作速查

| 想做的事 | 怎么操作 |
| --- | --- |
| 看生成前后差别 | 点候选图进大图，拖中间的竖线滑块，或按方向键；**左边是原图、右边是生成后**。纯生成没有底稿，只显示单张结果 |
| 换一批候选 / 找回旧结果 | 预览区上方「上一批 / 下一批」翻看历史，不重复付费；点「只看结果」切到单图 |
| 把结果放回 PSD | 点候选卡片上的 **应用**；编辑/溶图按选区贴回，扩图新建独立图层，放大另开文档 |
| 停掉正在跑的长任务 | 生成中点停止；已提交的请求可能仍会计费，取消只避免后续下载 |
| 复用提示词 | 描述框下方的模板下拉选「＋ 存为当前模板」/「－ 删除当前模板」；编辑有四条内置，溶图只有自定义的 |
| 少点确认弹窗 | UXP 在「更多选项」勾「额外请求不再确认」；CEP 在追加候选/重生成前会弹确认 |
| 换主题 | 设置页底部：自动 / 深色 / PS 灰 / 浅色；PS 灰与 Photoshop 面板同色 |
| 带选区快速打开面板 | CEP 用 `dist/cep/studio-selection.jsx`（Photoshop **文件 > 脚本**）；UXP 用命令「按选区打开 AI 图像工坊」。只带选区，不会自动提交付费任务 |

费用注意：结果卡片会显示本次「约 ¥x」——BFL 用真实 credits，其余渠道按公开价估算并标注「约」，实际以账单为准。

## 常见问题

| 现象 | 处理 |
| --- | --- |
| 面板显示「本地服务未启动」或「启动超时 30 秒」 | 先点状态条重试。仍失败时看 `%LOCALAPPDATA%\Studio AI Image\service.log`：**绿色包**的安装目录（`%APPDATA%\Adobe\CEP\extensions\org.studio.aiimg`）里应同时有 `runtime/node.exe` 和 `service/src/main.js`，缺任一都说明安装不完整。**开发加载**方式还要检查扩展目录下 `service-path.json` 里的 `node` 路径是否仍存在——它指向构建时的 Node，IDE 升级删掉旧 Node 后会失效（绿色包用包内 `runtime\node.exe`，不受影响） |
| 「连接码无效」 | 服务在跑但码对不上。重启服务；CEP 可在 设置 > 本地服务 > 手填连接码，UXP 直接在设置页填 |
| 32145 端口被占用 | 关闭占用程序；进阶用户可设 `STUDIO_PORT`，但必须同时改面板写死的服务地址 |
| 测试连通通过但生成失败 | 连通测试不查余额、出图权限和模型可用性；换模型或确认账号额度 |
| 模型清单里没有要用的模型 | 选「自定义模型名…」手填，再点测试连通。Vertex Express 不提供模型列表，只能用内置预设 |
| 扩图区是空的或整张被重画 | 缩小单边比例、改成一次只扩一个方向，描述只写材质和光线；面板会自动换请求形态重试 |
| 安装时提示 Photoshop 正在运行 | 完全退出 Photoshop 再运行 `install.ps1` / `install.bat` |
| UXP 面板连不上服务 | UXP 不会自动拉起服务；先在 `service` 目录 `node src/main.js`，再填连接码 |

## 开发者说明

仓库根目录提供开发工作流命令（需要 Git、Node 20.9+）：

- `npm run sync`：把 `hosts/shared/` 的 5 个唯一源同步到 CEP/UXP 两端。
- `npm run verify`：同步检查 + 宿主测试 + 打包完整性验证。
- `npm test`：全量自动化测试（CEP/UXP 与 Service）。
- `npm run build`：构建绿色包，等价于 `release/build-bundle.ps1`。

也可以直接调用脚本：

```powershell
# 测试
node --test hosts/cep/test/*.test.js hosts/uxp/test/*.test.js
npm --prefix service test

# 同步唯一源（手动等价命令）
cp hosts/shared/panel.css hosts/cep/css/panel.css
cp hosts/shared/panel.css hosts/uxp/css/panel.css

# 构建三个包
powershell -File .\release\build-cep.ps1
powershell -File .\release\build-uxp.ps1
powershell -File .\release\build-service.ps1
powershell -File .\release\verify-packages.ps1
```

浏览器里调试 UI 不必开 Photoshop：打开 `preview/live.html` 看可交互面板，打开 `preview/ui-template.html` 看组件活文档。两者引用真实 CSS，跟随源码变化。

完整二次开发流程见 [docs/development-guide.md](docs/development-guide.md)；UI 强制规范见 [docs/ui-style-guide.md](docs/ui-style-guide.md)；给 AI 会话和协作者的硬约束见 [AGENTS.md](AGENTS.md)。

## 实现约定

这几条是跨端几何与 UI 的底线，改代码前先看：

- **`canvasBounds` 是几何真值**：扩图只用它算「原照片在画布里的位置」；alpha 反推只是备胎。活动图层可能是画面一角或透明带，不能当照片本体。
- **结果图必须是画布尺寸，且只有新增区有像素**：`apply` 依赖这个前提把结果贴成独立图层，原图层一个像素都不改。
- **扩图结果永远是独立图层**，不合并回原图层；可对比、可单独删、不会把智能对象光栅化。
- **面板视觉只有一处源**：`hosts/shared/panel.css`，CEP/UXP 两份副本逐字节一致（`panel-parity.test.js` 断言）。视觉方向是「暗房仪器」：石墨底 + 单一琥珀强调色，层次靠 1px 细线和灰阶差，数字等宽。
- **CEP 是 Chromium 61**：`flex` 的 `gap`、`:has`、`:is`、`clamp()`、`conic-gradient`、`aspect-ratio`、`inset:0` 都不能用——降级是静默的，界面只是「没生效」。
- **鉴权契约**：面板请求带 `X-STUDIO-Client: studio-plugin` 和 `X-STUDIO-Token: <连接码>`；Origin 白名单按 `plugin://` 前缀放行。

更多实测结论与踩坑记录见 [docs/development-guide.md](docs/development-guide.md) 第 7 节。

## 边界与参考

- 当前没有在真实 Photoshop 中逐版本跑通 CEP/UXP 全流程；[兼容性表](docs/compatibility-matrix.md)如实标记「未测试」。
- 大图局部编辑会裁出最多 4096 像素的工作区域；画布尺寸需在 512–8192 像素之间。扩图走 FLUX 的 expand 端点，它按四边像素精确生长；照片超过 **3MP** 时，这一次任务会改走 **Gemini 整图一次扩**（画布补到标准比例后出图，只取新增条带，原图像素零改动），代价是宽画布采样低一档（5504 宽约 0.74×）。3MP 是质量线而不是 FLUX 的容量线（它能吃 6.7MP）：FLUX 的新增条带自带暗角、对比度偏低，接缝色差稳定存在，重试不改善。没配 Gemini 的机器仍走 FLUX，超过 6.7MP 时退回滑窗分段：沿扩展方向切窄条、串行、96px 羽化，一次只扩一条边；分块每窗只看得到自己那条窄边，段数多时会各画各的，仅作兜底。阈值与开关（`STUDIO_EXPAND_LARGE` / `STUDIO_EXPAND_LARGE_MP`）见 [docs/capabilities.md](docs/capabilities.md)。
- 已经实现和明确没实现的清单在 [docs/capabilities.md](docs/capabilities.md)：五种模式、跨模式能力、自动判定阈值、实测费用，以及批处理、队列持久化、本地模型这些尚未具备的部分。
- 原生画布右键菜单没有接入；快捷入口位于脚本/插件命令菜单。
- 生成接口：[OpenAI Images API](https://platform.openai.com/docs/api-reference/images)、[Gemini 图像生成](https://ai.google.dev/gemini-api/docs/image-generation)、[Black Forest Labs FLUX](https://docs.bfl.ai/)。
- Photoshop 接口：[Adobe CEP](https://github.com/Adobe-CEP/CEP-Resources)、[Adobe UXP Imaging API](https://developer.adobe.com/photoshop/uxp/ps_reference/media/imaging/)。
