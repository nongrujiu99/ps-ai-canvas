# AI 图像工坊 本地服务

首版支持 Windows。需要 Node.js 20.9 或更新版本。服务只监听 `127.0.0.1:32145`，供 Photoshop CEP / UXP 面板使用；Gemini / FLUX 的 API Key 分别保存在当前 Windows 用户的凭据管理器，目标名为 `Studio.AiImg.ThirdParty` 与 `Studio.AiImg.BFL`。

## 启动

在源码目录执行：

```powershell
npm ci
npm start
```

从 `release/build-service.ps1` 生成的 `dist/service` 包含本机 Windows 依赖，可以直接执行 `node src/main.js`；移到其他架构时先重新运行 `npm ci`。

若 32145 已占用，可以设置 `STUDIO_PORT`，同时修改面板的服务端口。服务需要在使用面板时保持运行。服务首次启动时生成一条本机连接码，保存在当前用户的 `%LOCALAPPDATA%\Studio AI Image\client-token`，启动窗口也会显示；先在面板“设置”中输入连接码，再填 Gemini 与 FLUX 的 API Key（各自的凭据槽：`Studio.AiImg.ThirdParty`、`Studio.AiImg.BFL`）。连接码不要公开。切勿在命令行、截图或工单中粘贴真实 Key。

## 本地接口

所有 `/v1` 请求须带 `X-STUDIO-Client: studio-plugin` 和 `X-STUDIO-Token: <本机连接码>`。JSON 请求须带 `Content-Type: application/json`。存在 `Origin` 的请求只接受插件允许的来源。`GET /health` 不需要标识。

- `POST /v1/inspect`：非付费选区检查。
- `POST /v1/jobs`：提交 `editMasked`、`editWhole`、`expand`、`upscale`、`generate` 任务；默认仅生成 1 张。前两种、`upscale` 与 `generate` 默认走 Gemini，`expand` 固定走 FLUX；此调用可能产生渠道费用。
  - `upscale` 是「重绘放大」：要 `image` + 可选 `tier`（`2K`/`4K`，缺省 `4K`），拒绝 `mask`/`scales`/`strength`。**结果不缩回画布尺寸**——整个链路只有这一处不做 resize；面板拿到后开新文档，原文档不动。目前仅 Vertex 渠道支持，中转站与 FLUX 会明确拒绝。
- `GET /v1/jobs/{jobId}`：查询任务，不会重复提交付费任务。
- `GET /v1/results/{jobId}/{index}`：读取本地结果 PNG；附加 `/raw` 返回 RGBA 字节。
- `DELETE /v1/jobs/{jobId}`：停止本地等待；不能撤销已提交的云端任务。
- `GET /v1/channel`：查看两块渠道凭据的「有 / 无 Key」状态和五条操作路由（不含 Key 明文），面板探活也用它。
- `PUT /v1/channel`：保存 Gemini 或 FLUX 一块凭据，以及 `generate` 走哪条；另外两条路由固定，不在此设置。
- `POST /v1/channel/test`：用草稿参数做只读连通测试，不写配置、不出图。

示例（虚拟值）：

```powershell
$headers = @{ 'X-STUDIO-Client' = 'studio-plugin'; 'X-STUDIO-Token' = (Get-Content "$env:LOCALAPPDATA\Studio AI Image\client-token" -Raw).Trim() }
Invoke-RestMethod http://127.0.0.1:32145/v1/channel -Headers $headers
```

Gemini 侧的选区编辑使用 `gemini-3.1-flash-image`（Vertex Express 与 OpenAI 兼容中转均可），扩图使用 FLUX 的 `/flux-pro-1.0-expand` 参数化端点；文生图模型由用户在设置页选择。自动测试用模拟响应，不会调用付费接口。
