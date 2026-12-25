# GenStudio Provider for Copilot

[English](https://github.com/drewzhao/infini-ai-copilot/blob/infini-ai-copilot/README.md) · [0.7.8 更新说明](https://github.com/drewzhao/infini-ai-copilot/blob/infini-ai-copilot/CHANGELOG.md)

在 VS Code 中添加 GenStudio API Key 后，您可以在 Chat 中向模型提问，也可以让 Agent 读取和修改项目文件。

重启 VS Code 后，您可以打开原来的对话继续工作。使用[支持推理回传的模型](#为思考模型避免-http-400)时，扩展会把与此前回复和工具调用相匹配的推理内容发回模型，无需设置系统环境变量。

**0.7.8 更新**　Copilot 和 Local 都能使用 GenStudio 返回的 Token 用量。在 GenStudio 公有云上通过 Chat Completions 使用 `qwen4-max` 时，诊断报告会提示输入是否接近上限，并在超限时说明如何继续对话。

已安装旧版的用户请参见[从旧版本升级](#从旧版本升级)。

## 文档导航

- [快速开始](#快速开始)
- [提供方分组与 Group Name](#提供方分组与-group-name)
- [API Key 管理](#api-key-管理)
- [添加部署或账号](#添加部署或账号)
- [配置](#配置)
- [模型控制项与 Agents](#模型选择器控制项)
- [路由与协议切换](#路由与协议切换)
- [思考与回放](#为思考模型避免-http-400)
- [检查配置和测试模型连接](#检查配置和测试模型连接)
- [排查回复中断](#排查回复中断)
- [管理本地推理历史](#管理本地推理历史)
- [查看本地用量](#查看本地用量)
- [命令参考](#命令参考)
- [故障排查](#故障排查)

## 快速开始

1. 从 [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=drewzhao.infiniai-copilot) 安装 **GenStudio Provider for Copilot**。如果已有 VSIX 文件，请运行 **Extensions: Install from VSIX...**，选择该文件安装。
2. 打开命令面板，在 macOS 上按 `Cmd+Shift+P`，在 Windows/Linux 上按 `Ctrl+Shift+P`，运行 **GenStudio: 添加提供方分组**。阅读 Group Name 说明后选择 **打开语言模型**。
3. 在 Language Models 窗口中选择 **Add Models** > **GenStudio**。
4. 只使用一个 API Key 时，保留默认的 **Group Name** `GenStudio`。使用多个 API Key 时，按用途为分组命名，例如 `Work` 或 `Personal`。在下一个提示框中输入 GenStudio API Key。
5. 返回 **Chat**，点击 **New Chat**（`+`）。建议在 **Session Target** 中选择 **Copilot**。我们在该模式下验证了重启 VS Code 和自动压缩上下文后的推理回传。
6. 从模型选择器中选择一个 GenStudio 模型，发送一条消息。例如，请模型解释当前文件中的一个函数。

使用[内置推理回传设置的模型](#为思考模型避免-http-400)时，保留默认的协议和推理设置即可。如果没有看到模型，请[检查分组并刷新模型列表](#没有模型出现)。

如果还要连接另一个网关，请[添加部署](#添加部署或账号)，为它单独设置 API Key。扩展会先显示缓存中的模型，再在后台更新列表。要手动重试，请运行 **GenStudio: 刷新模型列表**。

### 提供方分组与 Group Name

**Group Name** 是 VS Code 内置的本地标签，用来区分同一个语言模型提供方的多个配置。它不是 GenStudio
API 字段，不会发送给 GenStudio，也不会影响请求或 API Key 是否有效。

- 只有一个 API Key 时，保留默认名称 `GenStudio`。
- 使用多个 Key 时，使用 `Work`、`Personal`、`Team A` 等简短用途名称。名称在 GenStudio 分组之间必须唯一。
- 不要把 API Key 或其他秘密写入 Group Name；这个标签会显示在 VS Code UI 和非秘密配置中。
- 可通过提供方分组菜单中的 **Rename Group** 修改标签。重命名不会修改 API Key 或上游账户。

通过 **Language Models** 添加的分组各自保存 API Key，共用默认网关和协议设置。VS Code 1.130 的 Agents 窗口可能无法区分不同分组中的同名模型。使用该版本时，请只在一个分组中添加同一模型。

### API Key 管理

使用默认网关时，请在 VS Code 的 **Language Models** 窗口管理分组和 API Key。

| 目标 | 操作 |
| --- | --- |
| 添加 API Key | 运行 **GenStudio: 添加提供方分组**，然后选择 **Add Models** > **GenStudio**，输入 Group Name 和 API Key。 |
| 替换 API Key | 打开 GenStudio 提供方分组菜单，选择 **Update API Key**。 |
| 重命名分组 | 打开分组菜单，选择 **Rename Group**。 |
| 查看非秘密配置 | 选择 **Open in Language Models (JSON)**；API Key 不会显示在该 JSON 中。 |
| 删除 API Key 和分组 | 在分组菜单中选择 **Delete** 并确认。 |
| 完全重置 | 删除分组，再通过 **Add Models** > **GenStudio** 重新创建。 |

### 添加部署或账号

要同时使用 GenStudio 公有云和公司内部的网关，或为另一个账号单独选择协议，可以为它添加一份独立配置。例如，两个网关都有同一款模型时，您可以只更改公司网关中这款模型使用的协议。

1. 运行 **GenStudio: 管理部署和账号**，选择 **添加部署或账号**。
2. 输入便于辨认的名称，再填写可信的 HTTPS 网关根地址，例如 `https://gateway.example.com/maas`。请省略 `/v1/messages` 等具体接口路径。
3. 核对提示框中的网关地址，输入该部署的 API Key。返回 Chat，选择名称旁标有该部署名称的模型。

扩展将这份配置和 API Key 保存在 VS Code 的安全存储（SecretStorage）中。同一部署内，获取模型列表和通过各协议调用模型共用一个 API Key。扩展不会自动改用其他部署的密钥。要更换密钥或删除部署，请再次运行该命令，选中相应的部署，再选择**更换 API Key** 或**移除部署**。要更换网关地址，请新建一份配置。

### GenStudio 入口

- **GenStudio** 活动栏的 **模型** 树用于查看分组状态、刷新模型、控制提供方可见性、配置逐模型 Agent
  可用性和切换协议。
- **本地用量** 面板根据流式响应在本地记录请求用量，支持导出 CSV，并通过 VS Code 原生确认框清空记录。
- 在**模型**视图中展开**操作**，可以[检查配置和测试模型连接](#检查配置和测试模型连接)。也可以从命令面板运行这些命令。

## 使用前提

- VS Code 1.130 或更高的 1.x 版本
- 有效的 GenStudio API Key，可从 [GenStudio 控制台](https://cloud.infini-ai.com) 获取

扩展使用 VS Code 内置的 Chat 与语言模型提供方 API。不需要独立安装 Copilot Chat 扩展。

## 开发

如需从源码构建扩展，请使用 Node.js 24 和 npm。

```bash
npm ci
npm run lint
npx prettier --check .
npm run compile
npm test
npm run test:replay
npm run catalog:check
npm run build
```

更新公开的模型配置 `config/model-profiles.json` 或内置元数据 `reports/genstudio-model-metadata.generated.json` 后，运行 `npm run catalog:sync` 重新生成 TypeScript 文件。只需检查文件是否一致时，运行 `npm run catalog:check`。这两个命令都只读取当前仓库中的输入文件，可以离线运行。

本地运行扩展：

1. 使用 VS Code `1.130+` 打开本仓库。
2. 按 `F5` 启动 Extension Development Host。
3. 在开发主机中通过模型选择器添加 GenStudio 模型，或运行 **GenStudio: 查看诊断信息**。

## 激活与日志

使用 GenStudio 模型、打开 GenStudio 视图或运行 GenStudio 命令时，VS Code 会自动激活扩展。

日志写入名为 `GenStudio` 的 VS Code `LogOutputChannel`。扩展会脱敏 API Key、认证头、提示词、工具结果、图片数据和完整响应体。

常见日志字段包括 request id、model id、提供方传输类型、端点 host/path、HTTP 状态码、重试次数、耗时、流式字节数和结束原因。

## 配置

使用 GenStudio 公有云时，请将 `genstudio.gatewayUrl` 留空。扩展默认连接 `https://cloud.infini-ai.com/maas`。

要为通过 **Language Models** 添加的所有 GenStudio 分组更换网关，请先确认每个分组的密钥都适用于新网关。在 VS Code 的用户设置文件 `settings.json` 中添加以下设置，将示例地址替换为实际的网关根地址。末尾的 `/v1` 可以省略。

```json
{
  "genstudio.gatewayUrl": "https://gateway.example.com/maas"
}
```

扩展会自动生成模型列表和各协议的接口地址。填写后，扩展会忽略[旧版地址设置](#旧版设置)和 `genstudio.modelRoutes` 中的 `baseUrl`，保留原有的协议选择规则。要同时使用多个网关，请[添加部署](#添加部署或账号)。

- 工作区设置中的网关地址和路由规则不生效。原先在项目中配置过这些内容的用户，请先确认地址可信，再将需要保留的设置移至**用户设置**。
- `genstudio.modelDiscoveryTimeoutMs`: 完整模型发现超时，包括响应体下载与解析。默认 15 秒。
- `genstudio.modelCacheTtlMs`: 模型发现缓存 TTL，单位毫秒。设为 `0` 表示每次请求都刷新。
- `genstudio.claudePromptCacheTtl` 指定向服务端请求的提示词缓存时长，可选 `"5m"`（默认）或 `"1h"`。此设置仅对通过 Anthropic Messages 调用的 Claude 模型生效，不影响模型列表缓存或本地推理回传。您可以在诊断信息中[查看缓存读写量](#查看本地用量)。
- `genstudio.modelRoutes` 为默认分组指定模型使用的协议。扩展使用第一条匹配模型 ID 的 `pattern` 规则中的 `transport` 值。详见[路由与协议切换](#路由与协议切换)。
- `genstudio.imageInputModels`: 为匹配的模型 ID 强制启用图片输入能力。支持 `*` 通配符。
- `genstudio.disableImageInputModels`: 为匹配的模型 ID 强制禁用图片输入能力。支持 `*` 通配符。
- `genstudio.toolCallingModels` 为指定模型启用工具调用，允许在 Agent 中选择该模型。建议通过 **GenStudio: 配置 Agent 可用性** 选择单个模型。需要使用 `*` 通配符时，再直接编辑此设置。
- `genstudio.disableToolCallingModels`: 为匹配的模型 ID 强制禁用工具调用和 Agent 可用性，优先级高于
  `genstudio.toolCallingModels`。没有 API、扩展或用户确认的未知模型默认不会被标记为 Agent 可用。
- `genstudio.disableThinkingForModels` 用于关闭指定模型的思考模式。所选模型和协议需支持关闭思考。手动添加的禁用规则优先于内置和自定义的回传规则，详见[为思考模型避免 HTTP 400](#为思考模型避免-http-400)。
- `genstudio.enableThinkingRoundTripForModels` 用于在内置回传列表之外追加模型。扩展需支持该模型在所选协议下的推理回传。以上两项设置都默认为 `[]`，留空即可使用内置规则。两项都支持通配符 `*`，不区分大小写。内置回传列表包括
  `kimi-k2-thinking`、`kimi-k2.5`、`kimi-k2.6`、`kimi-k2.7-code`、`kimi-k2.7-code-highspeed`、`kimi-k3`、
  `kimi-k3.1-pro`、`deepseek-v4-pro`、`deepseek-v4-flash`、`deepseek-v4.1-flash-1214`、`deepseek-r1`、
  `deepseek-v3.2-thinking`、`mimo-v2*`、`glm-5*`、`glm-4.7*` 和 `minimax*`。
  使用 GenStudio 默认服务地址时，下表中的 Claude 型号和 Qwen4 Max 无需另外填写回传规则。
- `genstudio.thinkingReplayStore` 控制推理历史的保存方式。默认值为 `"localEncrypted"`。扩展使用 VS Code SecretStorage 中的密钥派生加密密钥，按条目使用 AES-256-GCM 加密后写入 `thinking-replay-v3.jsonl`。密钥存储不可用时，扩展仅在内存中保存推理历史。每份缓存最多保留 7 天，上限为 2,000 条或 16 MB。升级后，扩展会删除当前存储目录中旧版未加密的缓存。原来选择了 `"localPlaintext"` 的用户会改用加密存储。
- `genstudio.retry` 控制对话请求的[自动重试](#处理请求限流)。

### 旧版设置

以下设置仅在已配置时显示。使用独立地址的用户可以继续在用户设置 `settings.json` 中编辑这些地址，并将 `genstudio.gatewayUrl` 留空。

- `genstudio.baseUrl` 用于 Chat Completions 和 Responses，通常以 `/v1` 结尾。私有部署的 Gemini 接口默认也使用这个基础地址。
- `genstudio.anthropic.baseUrl` 用于 Messages。扩展会追加 `/v1/messages`。
- `genstudio.modelDiscoveryUrl` 用于单独指定模型列表的完整地址。留空时，扩展会在 Chat Completions 基础地址后追加 `/models`。

`genstudio.delay` 指定上一次对话请求结束到下一次请求开始之间的最短间隔，单位为毫秒。除非服务要求两次请求之间留出间隔，否则建议保留默认值 `0`，避免拖慢连续工具调用。

## 模型选择器控制项

在 **Manage Models** 中可以查看和调整模型设置。

- **Max output tokens** 用于限制回复长度。通过 Chat Completions 使用大多数模型时，**Automatic** 采用 VS Code 显示的输出预算。你或 Copilot 设置的上限更低时，以较低的值为准。其他协议沿用各自的模型上限。
- 在 GenStudio 公有云上通过 Chat Completions 使用 `qwen4-max` 时，VS Code 的上下文窗口最多为 1,000,000 个 Token。通常分配给输入 967,232 个，给输出 32,768 个。在 Copilot 中使用 **Automatic** 时，空间充足的普通文本对话单次最多可输出 64K。要保持原来的上限，请选择 32K。开启思考时，推理和回答合计最多可选 256K。关闭思考后，输出最多为 128K。回复越长，等待时间和费用可能越多。
  开启思考时，服务端最多接受 983,616 个输入 Token，关闭思考时为 991,808 个。接近上限时，扩展可在继续相同对话时缩小输出预算。如果输入过长，请缩短消息、减少附件，或使用 `/compact` 压缩对话。如果生成摘要时仍然超限，请新建会话。
- **输入和输出预算**共用一个上下文窗口。默认情况下，扩展最多为输出预留四分之一的上下文，上限为 32,768 个 Token。通过原生协议使用 Gemini 4 时，上限为 65,536 个 Token。模型的输出上限更低时，以模型为准。除 Gemini 原生协议外，未获取到输出上限时，按 4,096 计算。其余 Token 留给输入。例如，上下文长度为 128,000、输出上限为 64,000 时，VS Code 显示的输入和输出预算分别为 96,000 和 32,000。请求中实际发送的输出限制取决于协议和 **Max output tokens** 设置。
- **Reasoning effort** 用于设置推理强度。通过 Chat Completions 使用 `kimi-k3.1-pro` 时，可选择 `Low`、`High` 或 `Max`。扩展会忽略以前为该模型保存的 `Medium`。使用 `deepseek-v4.1-flash-1214` 时，还可选择 `Medium`。这两款模型在普通对话中选择 **Automatic** 时，扩展会省略 `reasoning_effort`，由服务端决定推理强度。
  使用同一协议时，`kimi-k3`、GLM-5.3 和 GLM-5.3-flash 提供 `Low`、`High` 和 `Max`，默认值为 `Max`。
  `deepseek-v4.1-flash` 和 `deepseek-v4-pro-0813` 提供 `Low`、`High` 和 `Max`，开启思考后默认使用 `High`。
  `deepseek-v4-pro`、`deepseek-v4-flash` 与 GLM-5.2 提供 `High` 和 `Max`。
  通过 Messages 使用 DeepSeek V3.2 时，可选择 `Low`、`Medium` 或 `High`。
- **Thinking mode** 用于开启或关闭思考模式。通过 Chat Completions 使用 `deepseek-v4.1-flash-1214` 时，默认开启思考。该模型和 Kimi K2.5、K2.6、`deepseek-v4.1-flash` 一样，可以在 **Manage Models** 中选择 `Enabled` 或 `Disabled`。使用同一协议时，Kimi K2.7 Code、`kimi-k3`、`kimi-k3.1-pro`、GLM-5.3 和 GLM-5.3-flash 不提供此开关。使用 GenStudio 默认服务地址时，Claude Opus 4.6、4.7、4.8 和 Sonnet 4.6 默认启用自适应推理。要关闭推理，请选择 `Disabled`。`claude-sonnet-4-5-20250929` 使用 budgeted extended thinking。

VS Code 在模型发现返回配置 schema 后渲染这些控制项。修改后的值从下一次请求开始生效，不会追溯到
已经发送的请求。Agents 窗口当前不会渲染该 schema；需要非自动值时，请先在普通 **Manage Models**
中保存。

通过 Gemini 原生协议接入时，**Reasoning effort** 对应 `thinkingLevel`。保留 **Automatic** 时，Gemini 3 自行决定推理强度。对于 Gemini 4，扩展为 Argon 指定 `MEDIUM`，为 Hydrogen 和 Neon 指定 `HIGH`。Neon 在 GenStudio 上的 Agent 能力尚未验证。**Max output tokens** 对应 `generationConfig.maxOutputTokens`。扩展会把推理摘要和回答分开处理，能否显示摘要取决于宿主。

需要 Gemini 4 生成超长回复时，请将 **Max output tokens** 保持为 **Model default**，在用户设置中将 `genstudio.gemini.longDecodeMaxTokens` 设为 `131072`、`262144` 或 `524288`。服务端返回的输出上限和上下文长度需要满足所选额度，接口也需要支持[续传](https://ai.google.dev/gemini-api/docs/long-decode?generate-content=true)。提高额度后，推理和回答会占用更多上下文，能输入的内容相应减少。回复可能分批显示，并产生多次计费请求。保留默认值 `0` 可关闭续传。

这些选项可在 VS Code 稳定版中使用，无需启用提案阶段的 API。

### Agents 窗口

扩展会根据当前协议判断模型能否调用工具。将鼠标指针移到 **GenStudio** > **模型** 中的模型上，可以查看所用协议和判断依据。

在 GenStudio 公有云上，如果服务没有说明工具调用能力，扩展优先使用该模型的内置配置，再参考模型系列的默认设置。例如，`deepseek-v4.1-flash-1017` 默认使用 Messages，`deepseek-v4.1-flash-1214` 默认使用 Chat Completions。切换协议后，扩展会重新判断。能否在重启后回传推理内容，还取决于所选模型和协议的回传设置。

从命令面板、模型树工具栏或模型行上下文菜单运行 **GenStudio: 配置 Agent 可用性**：

- **Automatic (Recommended)** 按当前协议自动判断。无法确认工具调用能力时，模型仍可用于普通聊天。
- **Enable for Agent** 为一个精确模型 ID 添加用户启用覆盖。它只能修改声明元数据，不能给上游模型增加
  工具能力。
- **Disable for Agent** 阻止该模型 ID 出现在 Agent 选择器中。

手动更改 Agent 可用性会影响所有分组和部署中相同 ID 的模型。命令不会静默改写通配符；如果通配符阻止所选
结果，它会引导用户打开设置。能力更改只在本地重建缓存元数据，不会重新请求模型目录。

打开 Agents 窗口前，可以在 **Manage Models** 中设置思考模式、推理强度和输出上限。VS Code 1.130 的 Agents 窗口不显示这些选项，还会用 `vendor/model` 标识模型。使用该版本时，请避免在多个 GenStudio 分组中添加同一模型。VS Code 1.151 可以在模型标识中保留已有的分组名，也能传递模型支持的推理强度选项。其他模型设置仍请在 **Manage Models** 中配置。

## 路由与协议切换

扩展通过 `/v1/models` 获取当前密钥可用的模型列表。在 **GenStudio** 的**模型**视图中，将鼠标指针移到模型上，可以查看所用协议、工具调用和图片输入能力，以及上下文长度和输出上限的来源。使用公有云时，扩展会根据内置的模型配置补充接口未提供的信息。工具调用成功，只能说明该模型能调用工具。重启后能否回传历史推理，需要单独验证。

`kimi-k3` 和 `kimi-k3.1-pro` 默认使用 Chat Completions。切换到 Anthropic Messages 后，扩展也能自动识别这两款模型的工具调用能力，无需手动启用。

在 GenStudio 公有云上，扩展会为部分 GPT 模型自动选择 Responses 并启用工具。使用 Agent 时，建议保留 Responses。切换到 Chat Completions 后，调用工具可能失败，也无法回传此前通过 Responses 收到的加密推理内容。您手动选择的协议和工具开关仍然优先生效。

| API 协议 | `transport` 值 | 网关根地址后的路径 |
| --- | --- | --- |
| OpenAI Chat Completions | `openai` | `/v1/chat/completions` |
| Anthropic Messages | `anthropic` | `/v1/messages` |
| OpenAI Responses | `responses` | `/v1/responses` |
| Gemini GenerateContent | `vertex` | `/v1beta/models/{model}:streamGenerateContent?alt=sse`（GenStudio 公有云） |

在 GenStudio 公有云上使用 Gemini 时，保留自动选择即可。扩展会自动补齐流式接口路径和查询参数。私有部署沿用已配置的基础地址。工具调用和图片输入是两项独立的能力。需要让模型看图时，请在**模型**视图中选择支持图片输入的模型。

扩展优先使用您指定的协议。未指定时，扩展根据该模型的优先协议、模型信息或模型系列选择，无法确定时使用 Chat Completions。如果部署通过 `supported_protocols` 声明了部分协议，且首选协议不在其中，扩展会优先选择列表中已确认支持工具调用的协议。未列出的协议仍可手动选择。所选协议的 `protocol_capabilities` 声明优先于模型通用的能力标记，包括明确返回 `false` 的情况。

### 为单个模型切换协议

例如，某个模型默认使用 Chat Completions，而您的部署也支持 Responses。您可以按以下步骤为该模型选择 **OpenAI Responses**。

1. 运行 **GenStudio: 切换模型协议**，根据部署名或分组名选中对应的模型。
2. 选择 **OpenAI Chat Completions**、**Anthropic Messages** 或 **OpenAI Responses**。使用 Gemini 模型时，还可以选择 **Gemini GenerateContent**。要撤销这次选择，请选择 **重置精确覆盖**，让其他匹配的规则或默认设置生效。
3. 在 GenStudio 的**模型**视图中，将鼠标指针移到模型名称上，核对协议后新建对话。

如果是通过**管理部署和账号**添加的模型，切换协议只影响当前部署下的这款模型。对于默认分组，命令会将模型 ID 写入用户设置 `genstudio.modelRoutes`，排在匹配的通配符规则之前。更换协议时，扩展会移除这条规则中原先指定的 `baseUrl`。

## 为思考模型避免 HTTP 400

模型在回答问题或请求调用工具时，可能会同时返回推理内容。扩展会单独保存这些内容。继续对话时，扩展会找出每条回复对应的推理内容，按模型要求的格式一并发回。使用 GenStudio 默认服务地址时，以下模型和协议组合有内置的回传设置。

| 模型 | API 协议 | 普通回复和工具调用可回传的内容 |
| --- | --- | --- |
| `kimi-k3`、`kimi-k3.1-pro`、`deepseek-v4.1-flash-1214`、`deepseek-v4.1-flash`、`deepseek-v4-pro-0813`、`deepseek-v4-pro`、`mimo-v2.6-pro`、`qwen4-max` | Chat Completions | `reasoning_content` 中的推理正文 |
| `deepseek-v4.1-flash-1017`、`glm-5.3`、`glm-5.4`、`kimi-k3`、`kimi-k3.1-pro`、`minimax-m4`、`minimax-m2.7`、`qwen4-max` | Anthropic Messages | 按原顺序排列的 `thinking` 内容块，以及模型返回的签名 |
| Claude Fable 5、5.1，Opus 4.6、4.7、4.8、5、5.5，Sonnet 4.6、5.5 | Anthropic Messages | 带签名的推理块（包括正文为空的块）和模型隐藏的推理块 |
| `qwen4-max` | OpenAI Responses | 模型返回的原始输出项，包括其中的 `reasoning_text`（如有） |
| 默认使用 Responses 的 GPT 模型 | OpenAI Responses | 模型返回的原始输出项，包括其中的加密推理内容（如有） |
| 支持原生协议的 Gemini 模型 | Gemini GenerateContent | 普通回复或工具调用中原位置上的推理签名 `thoughtSignature` |

`qwen4-max` 默认使用 Chat Completions，开启推理并保留推理历史。您也可以为它选择 Messages 或 Responses。

Copilot 通过 Chat Completions 生成或润色会话标题时，会将输出上限设为 32 个 token。扩展会为这类请求关闭 `qwen4-max` 的推理。`kimi-k3.1-pro` 始终开启推理，扩展会将推理强度设为 `Low`，并允许推理和标题合计使用最多 256 个 token。如果您或模型设置了更低的上限，扩展仍会遵守。普通对话不受影响。若标题生成不完整，Copilot 会保留原来的标题。您可以在请求诊断中分别查看标题生成和润色的结果。

例如，通过 Messages 使用上表中的 GLM 模型时，Agent 可能同时读取两个文件。扩展会把两份结果放在同一条消息中发回模型，并保留各自的调用 ID，方便模型区分每份内容来自哪个文件。

要更改已有的协议设置，请运行 **GenStudio: 切换模型协议**。切换协议后，请新建会话。原来通过 Chat Completions 保存的推理正文无法用来还原 Messages 所需的签名。

恢复工具调用的推理内容时，扩展会核对调用 ID、工具名称、参数和此前的对话。恢复普通回复的推理内容时，扩展会核对回复文字和此前的对话。无法确认对应关系时，扩展会跳过这条记录。允许缺少历史推理的模型可以继续对话。部分模型要求在提交工具结果时带回此前的推理内容，缺少时可能会报以下错误。

```
HTTP 400 — reasoning_content is required when the previous assistant message contains tool calls
```

如果缺少模型要求的工具调用推理记录，扩展也可能在发送请求前提示无法继续。请新建会话，重新积累推理历史。未保存的推理内容无法恢复。

### 保持默认安全策略

内置安全列表包括 `mimo-v2-pro`、`mimo-v2.5-pro`、`mimo-v2.5`、`mimo-v2-omni`、`mimo-v2-flash` 和 `deepseek-v4*`。如果模型在当前协议下没有可用的推理回传配置，扩展会关闭思考。

例如，按默认设置使用 `deepseek-v4.1-flash-1214` 时，Chat Completions 支持回传历史推理，思考模式默认开启。在 GenStudio 公有云上，通过 Anthropic Messages 使用 `deepseek-v4.1-flash-1017` 时，扩展也会默认开启思考，按原顺序回传模型返回的推理内容和签名。某次回复没有推理内容时，仍可继续对话。其他 DeepSeek V4 模型通过 Messages 接入时默认关闭思考。

在 GenStudio 公有云上，`deepseek-v4.1-flash`、`deepseek-v4-pro-0813`、`deepseek-v4-pro` 和 `mimo-v2.6-pro` 默认使用 Chat Completions，开启思考并回传普通回复和工具调用的推理内容。

手动设置的 `genstudio.disableThinkingForModels` 优先。例如，添加 `deepseek-v4*` 后，匹配的模型会关闭思考，模型选择器会隐藏无法生效的开关。要查看原因，请检查模型详情或最近请求的诊断信息。

升级后，如果旧版用户设置关闭了已支持模型的思考模式，扩展会列出受影响的模型。选择**恢复推荐设置**，仅对列表中的模型和已支持的接入方式恢复默认行为。选择**保留我的设置**或关闭窗口，继续使用原有规则。两种选择都不会改写设置文件。工作区的设置始终优先。

### 继续原来的对话

上表中的模型已列入[内置回传列表](#配置)，无需手动添加。

要在重载后恢复推理历史，请保留 `genstudio.thinkingReplayStore` 的默认值 `"localEncrypted"`，并使用相同的部署、API Key、服务地址、模型和协议继续原会话。扩展能识别 Copilot 会话时，即使 VS Code 改由同一配置文件下的另一个窗口处理请求，也能找回此前的推理历史。无法识别会话的请求不能从磁盘恢复推理历史。

要检查普通回复或工具调用的推理回传情况，请运行 **GenStudio: 查看诊断信息**。当前窗口的最近一次请求可能来自其他对话或后台任务。如果报告单独列出了最近一次包含助手历史消息的请求，请先查看这条记录，核对模型和协议。

例如，“工具调用 2/3 轮”表示本次请求需要带回 3 轮工具调用的推理内容，实际带回了 2 轮。使用 Messages 时，报告会分别统计同时包含正文和签名的推理块，以及带签名但正文为空的推理块。使用 Responses 时，报告统计的是带有 `encrypted_content` 的轮次。收到完整回复也可能只回传了部分推理内容。

Copilot 自动压缩对话后，请查看第一条包含压缩后历史的请求。对于摘要后保留的回复，扩展会核对原来的会话历史和工具结果，匹配成功后再回传推理内容。已经用摘要替代的对话不会重新发送。具体何时压缩由当前选择的 Copilot 或 Local 决定。

在 GenStudio 公有云上通过 Chat Completions 使用 `qwen4-max` 时，Local 应用后台生成的摘要后，扩展也会核对摘要后保留的回复和工具调用。只有工作区、会话和历史记录都匹配时，扩展才会回传对应的推理内容。

对话接近输入上限时，建议先输入 `/compact` 压缩对话，再让模型读取大文件，或直接指定需要读取的行。如果连生成摘要的请求也超出上限，请新建对话，只提供必要的信息。

### 各协议使用的推理字段

- 通过 Chat Completions 接入支持回传的 MiMo、DeepSeek、GLM、Kimi 和 Qwen 模型时，扩展会回传 `assistant.reasoning_content`。部分模型还需要单独设置保留推理历史的参数，例如 GLM 的 `thinking.clear_thinking: false`、Kimi K2.6 的 `thinking.keep: "all"` 和 Qwen 的 `preserve_thinking: true`。使用 `kimi-k3` 和 `kimi-k3.1-pro` 时，扩展会省略 `thinking.keep`。
- 使用 MiniMax 的分离推理模式时，扩展会发送 `reasoning_split: true`，并回传 `assistant.reasoning_details`。
- 通过 Anthropic Messages 接入时，扩展会回传原有的推理内容块和对应的签名。上表中使用 Messages 的模型支持回传普通回复和工具调用的推理内容。对 Claude，扩展需要先识别会话，再核对系统指令、工具定义、工具选择方式和此前的消息。例如，修改一条旧消息后，扩展会跳过这条消息之后的旧签名。Claude 5 系列自行决定是否返回推理块。其他支持回传的 Messages 模型按工具调用 ID 恢复推理内容。
- 通过 Responses 接入时，扩展设置 `store: false`，每次请求都带上会话历史，省略 `previous_response_id`。启用推理回传后，扩展会从 `response.completed` 保存普通回复和工具调用的原始输出项，包括并行工具调用。匹配成功时，扩展会原样发回这些输出项，保留其中的 ID、摘要和 `encrypted_content`。对于没有匹配记录的那一轮，扩展只发送可见的历史消息和工具数据。请求中带有 `encrypted_content` 只能证明扩展已回传该字段，服务端是否用它恢复推理仍需单独确认。
- 通过 Gemini GenerateContent 接入时，扩展会按原调用顺序一起提交并行工具的结果，保留每个工具的名称和模型返回的调用 ID（如有）。对于支持图片输入的模型，工具还可以返回 PNG、JPEG 和 WebP 图片。如果历史记录中缺少必要的工具签名，请先检查之前的工具执行结果，再新建对话。

  在 GenStudio 公有云上，如果服务端明确拒绝普通回复中带签名的空文本块，且已开启重试，扩展会暂时省略这类空文本块，重试一次。重试成功后，您在同一对话中继续提问时，扩展只跳过错误信息中明确指出的空文本块。扩展在内存中最多记录 256 个被拒绝的块的指纹，重新加载扩展后记录会清空。工具签名和本地原始历史都保留。

## 检查配置和测试模型连接

在命令面板中运行 **GenStudio: 查看诊断信息**，或在 GenStudio 的**模型**视图中展开**操作**，选择**查看诊断信息**。您可以查看分组数量、上次获取模型列表的结果和推理历史的保存方式。再次运行命令即可更新报告。

这份只读报告使用本机已有的数据，不会向模型发送请求。报告不包含 API Key、提示词或推理正文。分享前请检查模型 ID 是否可以公开。

要确认某个模型能否连接，请按以下步骤操作。

1. 运行 **GenStudio: 刷新模型列表**，重新获取各分组的模型。如果刷新失败，扩展会保留上次成功获取的列表。您可以从错误提示中打开模型管理窗口或查看日志。
2. 在**模型**视图中，将鼠标指针移到模型名称上，查看分组、协议、Agent 可用性、图片输入支持情况和输入输出长度限制。
3. 右键点击目标模型，选择**测试模型连接**。也可以在命令面板中运行 **GenStudio: 测试模型连接**，从列表中选择可见的模型。
4. 核对分组和协议后，选择**测试连接**，发送一条简短请求。已启用工具调用的模型还可以选择**测试工具调用**，检查模型能否请求调用模拟工具，并准确复述工具返回的随机值。工具测试最多发送两条请求。两种测试都可能产生费用，不会运行实际工具，也不会发送您的文件或对话历史。

VS Code 不会把您填写的分组名称传给扩展。模型视图和确认窗口可能显示“提供方配置 1”这样的编号。使用多个账号时，请从模型视图中右键点击相应分组的模型，避免选错账号。

**测试连接**通过表示接口接受了请求。使用 Gemini 原生协议时，扩展还会检查是否收到了完整的流式文本回复。**测试工具调用**通过表示模型完成了一次模拟调用，实际运行工具仍需相应权限。

测试超时时，通知会说明哪一轮请求超时，以及当时收到了哪些响应。每轮请求分别计时，上限为 30 秒（Gemini 原生协议的工具测试为 60 秒），扩展不会自动重试。选择**复制排障信息**可查看已收到的 HTTP 状态码、Trace ID 和流式事件的时间。若超时前未收到响应头，报告中就没有该次请求的服务端 Trace ID。

### 处理请求限流

服务端返回 HTTP 429 时，扩展会先检查错误码和错误类型。如果只提示用量已达上限，并说明稍后会重置，扩展可以在模型开始回复前自动重试。要停止等待，请在通知中选择**取消**。如果提示余额不足或账户额度已用尽，请先检查账户。要查看每次尝试的结果和 Trace ID，请运行 **GenStudio: 复制排障信息**。

默认最多请求 3 次（`genstudio.retry.max_attempts`），含首次请求。扩展优先采用服务端通过 `retry-after-ms` 或 `Retry-After` 指定的有效等待时间。要求等待超过 10 秒时，扩展会停止自动重试。服务端没有提供有效等待时间时，默认先等 1 秒（`interval_ms`），之后逐次翻倍，上下浮动 10%，默认最长等 10 秒。将 `genstudio.retry.enabled` 设为 `false` 可关闭这类重试。

请求失败后，Copilot 可能再次调用扩展。同一个扩展进程能识别会话时，会在 30 秒内跳过最多 5 次完全相同的重复请求。立即手动重试也可能被跳过，遇到这种情况请等 30 秒再试。已经看到部分回复时，请参见[排查回复中断](#排查回复中断)。

### 排查回复中断

在失败通知中点击**复制排障信息**，就能复制这一次请求的 JSON 报告。已关闭通知时，运行 **GenStudio: 复制排障信息**，按时间、模型和请求类型找到对应的记录。扩展不会自动上传报告。分享前，请确认模型和请求 ID 可以公开。

**查看诊断信息**列出当前窗口最近 50 次请求，包括后台对话、连接测试和工具调用测试。工具调用测试的两次请求归在同一条记录里，可以看出是请求模型调用工具时出错，还是回传工具结果时出错。

重启 VS Code 后，使用原来的 VS Code 配置文件运行 **GenStudio: 复制排障信息**，仍可找到近 7 天内最近 10 条失败或未完成的请求。扩展会在本机加密保存这些请求的摘要，在启动扩展、读取或写入记录时清理过期条目。安全存储不可用时，请在重载窗口前复制排障信息。

运行 **GenStudio: 清除排障记录** 可以清除当前窗口的最近请求和本机为当前配置文件保存的失败记录和提示词比对记录。其他已打开窗口中的临时记录、GenStudio 输出日志、对话和推理历史不受影响。

每条记录使用一个本地请求 ID，列出各次尝试的 HTTP 状态、服务端返回的 Trace ID（如有）、流结束原因、工具提交情况和重试原因。即使 HTTP 状态是 200，回复也可能中断。工具调用已提交只表示扩展已将调用交给 Copilot。重复操作前，请先在对话中检查执行结果。

要判断请求最终是否成功，请查看报告中的 `request.outcome`。例如，Gemini 请求先返回 HTTP 400，随后出现 `empty_text_retry`，说明扩展重试时省略了此前普通回复中带签名的空文本块，保留了工具调用的签名。如果最终结果是 `completed`，说明重试成功，这条请求不会进入本机保存的失败记录。

报告中的 `replay.omittedEmptySignatures` 表示本次重试省略了多少个空文本签名。`replay.skippedRejectedSignatures` 表示发送请求前，扩展跳过了多少个此前在同一对话中被拒绝的空文本签名。

Token 数量来自服务端返回的用量。缺失的数据会单独标记。一次失败的重试会同时出现在失败和重试两项中，查看合计请用 `usage.all`。这份统计可能包含已丢弃的输出，实际费用以账单为准。排障信息不含提示词、工具参数、工具结果或签名原文。

### 处理 Gemini 工具调用缺少签名的问题

每次 Gemini 请求调用工具时，扩展会在提交工具调用前检查首个调用的签名。如果缺少必要的签名，默认的 `safe` 策略仅在收到 `STOP` 且尚未向 Copilot 输出任何内容时自动重试一次。扩展会丢弃失败的回复，保留其他签名的原始位置。生成超长回复、取消请求、已经提交过工具调用或无法确认交付状态时，不会因缺少签名而重试。

自动重试受 `genstudio.retry.max_attempts` 限制，可能产生额外费用。要关闭签名重试，请在用户设置中将 `genstudio.gemini.signatureRetry` 设为 `off`。

重试失败时，请按通知中的提示处理最后一次错误。点击**复制排障信息**，可以查看触发重试的原因和重试失败的原因。

模型经常先说一段话再请求调用工具时，可以在用户设置中尝试以下实验功能。

- `genstudio.gemini.toolBufferMs` 默认为 `0`，立即显示回复。设为 `1000` 或 `2000` 时，扩展会暂存开头最多 4 KiB 的内容，最长等待 1 秒或 2 秒。正常回复也可能晚一点显示。
- 将 `genstudio.gemini.signatureRetry` 设为 `matchPrefix` 后，如果只显示了不超过 4 KiB 的纯文字，扩展也可以重试一次。重试的回复必须以完全相同的文字开头，扩展会跳过已显示的部分。如果开头不同、过早结束或超出比对上限，扩展会停止，不提交本轮工具调用。

## 管理本地推理历史

在命令面板中运行 **GenStudio: 管理推理历史**，或点击**模型**视图中的历史记录图标。

- 查看当前的保存方式、记录数、加密前的大小和保留期限。
- 选择**当前 VS Code 配置文件中的 Copilot 会话**，管理各窗口中可识别的 Copilot 会话。选择**当前工作区**，管理其他请求和旧版扩展保存的记录。未打开工作区的窗口共用另一份缓存。旧记录保留在原处，不会自动转入 Copilot 缓存。
- 清除所选范围内一个或全部模型的推理历史。确认前请核对清理范围，清理会影响该范围内的所有账号。VS Code 聊天记录和服务端数据不受影响。
- 切换为仅在内存中保存。此设置对所有工作区生效。扩展会清除当前配置文件的 Copilot 缓存和已打开工作区的缓存。其他工作区在此模式下打开时也会清理。推理历史只保存在处理请求的窗口中。重载该窗口或改由其他窗口处理请求后，扩展无法从内存中恢复之前的推理历史。切回本地加密保存后，扩展会从后续回复开始重新积累推理历史。

清除后，如果模型要求回传历史推理，请新建对话。

## 查看本地用量

状态栏的百分比表示本次输入占 VS Code 输入预算的比例。发送请求时显示**估算**，数值可能未计入随后恢复的历史推理内容。收到服务端返回的有效输入用量后，标记变为 **API**。如果没有可用的输入用量，状态栏会保留估算值。将鼠标悬停在百分比上可查看 Token 数量。

通过 GenStudio 公有云的 Chat Completions 使用 `qwen4-max` 时，扩展会针对较长的中文、代码和工具结果分别估算用量。Local 在判断何时压缩对话时会自行估算消息长度，因此压缩时机可能和状态栏显示的比例不一致。

在 **GenStudio** 的**用量**视图中，展开对应的模型和协议，可查看缓存读取量、写入量和首个 Token 的延迟。

**缓存读取比例**反映模型服务端复用了多少输入内容。扩展用缓存读取的 Token 总数除以输入 Token 总数。只有缓存数据完整的请求才计入这两项总数。Gemini 通过 `cachedContentTokenCount` 报告缓存读取量。破折号表示数据不可用。要查看本地推理历史是否已回传，请运行 **GenStudio: 查看诊断信息**。

通过 Anthropic Messages 使用 Claude 时，扩展会按名称排列工具。即使重载窗口后 VS Code 列出工具的顺序变了，扩展仍会按相同顺序发送这些工具的定义。扩展还会为工具定义、系统指令和最近两条符合条件的用户消息（包括工具结果）添加缓存标记，保留请求中已有的标记。

如果两轮对话经常相隔 5 分钟以上，可以在 VS Code 的**用户设置**中搜索 `genstudio.claudePromptCacheTtl`，选择 `1h`。写入 1 小时缓存的费用可能更高，GenStudio 的实际计费方式尚未确认。

选择 `1h` 后，扩展会为自动添加的缓存标记设置 `cache_control.ttl="1h"`，并发送请求头 `anthropic-beta: extended-cache-ttl-2025-04-11`。使用默认值 `5m` 时，扩展会省略 `ttl` 和这项 Beta 标记。

通过 Anthropic Messages 使用任意模型时，运行 **GenStudio: 查看诊断信息**，找到对应的请求。扩展会与同一会话中该模型上次完成的请求进行比对，列出工具定义、工具选择方式、系统指令、推理设置和历史消息的变化。问号表示服务端未提供可用的计数。

例如，刚开始新对话时，扩展提示本会话暂无可比较的上次请求，缓存读取量却大于 0。这两项数据可以同时出现。服务端可能复用了其他对话中相同的提示词前缀。仅凭读取量无法判断缓存来自哪次对话。

使用 Claude 时，您还可以查看请求的缓存时长和缓存读取量。如果服务端返回了写入明细，报告会分别显示写入 5 分钟和 1 小时缓存的 Token 数。请求缓存 1 小时并不保证在此期间一定能命中缓存。仅凭两次请求的间隔也无法判断未命中的原因。

例如，两次请求只隔了几秒，扩展仅追加了新消息，缓存读取量却降到 0。此时单凭客户端记录还无法确定原因。运行 **GenStudio: 复制排障信息**，可以将比对结果和服务端返回的 Trace ID（如有）一起提供给技术支持。

对于 Messages 对话，排障信息中的 `request.cacheRequest` 按顺序列出缓存标记的位置。例如，出现两次 `user` 表示有两个用户消息内容块带有缓存标记。排障信息还会显示请求是否包含 HTTP 请求头 `session-id` 和请求体字段 `metadata.user_id`，并省略两者的值。

为方便重载窗口后继续比对，扩展会在本机加密保存最多 50 个会话的请求指纹、时间和消息条数。比对记录不含提示词原文或签名。扩展在启动、读取或写入时清理满 24 小时的记录。选择仅在内存中保存推理历史后，扩展只在当前窗口内比对。

当 VS Code 提供会话 ID 时，扩展会生成匿名标识，随 Chat Completions、Messages、Responses 和 Gemini 请求发送给网关，包括自定义网关。请求头 `session-id` 使用这个标识。通过 Responses 调用 GenStudio 公有云中适用的 GPT 模型时，扩展还会发送独立的 `prompt_cache_key`。

即使选择仅在内存中保存推理历史，重启后继续原会话时，这两个标识也会保持不变。对于扩展能识别的 Copilot 会话，改由另一个窗口处理请求也不会改变标识。更换 API Key、部署、模型、协议或服务地址后，标识会随之改变。扩展不会发送原始会话 ID。能否命中缓存还取决于服务端和请求开头有多少内容保持一致。

## 命令参考

打开命令面板并输入 `GenStudio:` 可找到所有扩展命令：

| 命令 | ID | 作用 |
| --- | --- | --- |
| **GenStudio: 刷新模型列表** | `genstudio.refreshModels` | 取消当前模型发现，并以可取消进度显式重试所有已解析分组。 |
| **GenStudio: 查看诊断信息** | `genstudio.showDiagnostics` | 打开只读报告，查看本机配置、模型列表的获取情况和最近一次请求的摘要。 |
| **GenStudio: 复制排障信息** | `genstudio.copyDiagnosticReport` | 选择一条请求，将排障信息复制到剪贴板。 |
| **GenStudio: 清除排障记录** | `genstudio.clearDiagnosticHistory` | 清除当前窗口的最近请求，以及当前配置文件中保存的失败记录和提示词比对记录。 |
| **GenStudio: 测试模型连接** | `genstudio.testModelConnection` | 测试连接或模拟工具调用，两种测试都可能产生费用。 |
| **GenStudio: 从 GenStudio 提供方列表中排除模型** | `genstudio.hideModel` | 在扩展返回模型给 VS Code 前排除所选模型 ID。 |
| **GenStudio: 在 GenStudio 提供方列表中包含模型** | `genstudio.showModel` | 包含所选模型 ID，并覆盖匹配的隐藏模式。 |
| **GenStudio: 重置 GenStudio 提供方模型筛选** | `genstudio.showAllModels` | 清除显式包含、排除和隐藏模式，使所有已发现模型在提供方层可见。 |
| **GenStudio: 切换模型协议** | `genstudio.switchModelProtocol` | 为选定部署或默认分组中的单个模型指定协议或恢复默认选择。 |
| **GenStudio: 管理部署和账号** | `genstudio.manageDeployments` | 添加部署、更换该部署的 API Key 或删除部署。 |
| **GenStudio: 配置 Agent 可用性** | `genstudio.configureAgentEligibility` | 把精确模型 ID 设置为 Automatic、Enable for Agent 或 Disable for Agent。 |
| **GenStudio: 打开 GenStudio 设置** | `genstudio.openSettings` | 打开 `genstudio.*` 设置；不管理 API Key。 |
| **GenStudio: 添加提供方分组** | `genstudio.addProviderGroup` | 解释 Group Name 与安全命名，然后打开 Language Models。 |
| **GenStudio: 打开 VS Code 管理模型** | `genstudio.openManageModels` | 打开 VS Code Language Models，管理分组、秘密、可见性和逐模型控件。 |
| **GenStudio: 打开 GenStudio 日志** | `genstudio.openLogs` | 打开 `GenStudio` 输出通道。 |
| **GenStudio: 管理推理历史** | `genstudio.manageThinkingReplayCache` | 查看存储详情，更改保存方式，或清除一个或全部模型的推理历史。 |
| **GenStudio: 清除推理历史缓存** | `genstudio.clearThinkingReplayCache` | 确认后清除所示范围内全部模型的本地推理历史。 |

## 稳定 API 策略

Marketplace 清单不声明任何 `enabledApiProposals`，也不包含 proposed API 启动标志。

扩展使用 VS Code 稳定版的扩展接口。以下字段已在稳定版中核对，后续版本仍可能调整。

- `isUserSelectable` 让符合条件的 GenStudio 模型默认出现在模型选择器中。
- `configurationSchema` 提供最大输出 token、reasoning effort 和 thinking mode 等模型选择器控制项。
- 运行时请求选项 `configuration` / `modelConfiguration` 把用户选择的模型控制项传回 provider。
- `isBYOK` 把 Agent 可用的 GenStudio 模型导出到 Agents-window bridge。

这些字段集中在 `src/grayLanguageModelMetadata.ts`，并由 `npm run validate:stable-gray` 验证。

扩展不依赖以下命令、标识或提案阶段的 API。

- Copilot 私有命令或扩展 ID
- `languageModelProxy`
- `targetChatSessionType`
- `requiresAuthorization`
- `isDefault`
- `editTools`

扩展会检测开发环境或自定义宿主是否提供 `LanguageModelThinkingPart`。即使宿主没有提供此字段，也可以回传历史推理。

## 故障排查

### 从旧版本升级

更新后，请在每个已打开的 VS Code 窗口中运行 **Developer: Reload Window**。原有对话、分组和 API Key 都会保留。原来的 `InfiniAI` 分组无需改名。

- **从 0.7.2 升级后继续使用 Claude**。您可以保留原来的对话。扩展从升级后的新回复开始保存推理块，无法补回旧版未保存的签名。第一次完成请求后，扩展才有记录可供下次比对。
- **继续旧对话**。保留默认的[本机加密保存](#管理本地推理历史)设置后，即使 VS Code 改由同一配置文件下的另一个窗口处理请求，扩展也能为可识别的 Copilot 会话找回升级后保存的推理记录。0.7.0 保存的加密记录仍留在原工作区，不会自动迁入新缓存。如果模型提示缺少此前工具调用的推理内容，请新建对话。
- **检查连接**。0.7.1 已移除聊天参与者（Chat Participant）。请在命令面板中运行 **GenStudio: 查看诊断信息** 或 **GenStudio: 测试模型连接**。您也可以在**模型**视图中[刷新模型列表并测试连接](#检查配置和测试模型连接)。
- **从 0.7.0 之前的版本升级**。打开工作区时，扩展会清除该工作区中旧版的明文推理缓存。原有快捷键仍然有效，添加快捷键时请使用 [GenStudio 命令 ID](#命令参考)。
- **沿用原有设置**。扩展仍会读取 `infiniai.*` 设置。同一作用域内，您明确指定的 `genstudio.*` 值优先。`genstudio.gatewayUrl` 留空时，用户设置中的旧地址仍然有效。扩展会忽略工作区中的网关地址和路由设置。请先[核对配置](#配置)，再将可信的值移到用户设置中。要恢复默认值，请删除新旧名称下的对应设置，再重新加载窗口。

### 没有模型出现

按以下顺序检查：

1. 对于单独添加的部署，运行 **GenStudio: 管理部署和账号**，核对网关地址，必要时更换密钥。
2. 对于默认分组，打开 **VS Code 管理模型**，确认提供方分组和 API Key。检查 `genstudio.gatewayUrl`，该项留空时再检查旧版地址设置。
3. 运行 **GenStudio: 刷新模型列表**。如果刷新失败，请运行 **GenStudio: 查看诊断信息** 检查分组和模型列表的获取情况。要查看错误详情，请运行 **GenStudio: 打开 GenStudio 日志**。
4. 如果刷新成功但仍找不到模型，请检查扩展的模型筛选设置和 VS Code 中的模型可见性。

### 普通选择器中可见，但 Agents 中缺失

选择 **Copilot** 后，如果看不到任何 GenStudio 模型，请在 VS Code 设置中确认已启用 `chat.agentHost.byokModels.enabled`。更改此设置后，请重启 Agent Host。

如果只有部分模型未显示，请检查这些模型能否调用工具。

1. 在 GenStudio **模型** 树中查看该模型 tooltip 的 **Agent eligibility** 及来源。
2. 运行 **GenStudio: 配置 Agent 可用性**。优先使用 **Automatic**；只有确认 GenStudio 路由支持工具
   调用和工具结果回放时才选择 **Enable for Agent**。
3. 确认 `genstudio.disableToolCallingModels` 没有匹配该 ID，并检查是否存在阻止精确覆盖的通配符。

模型可被选择只说明 VS Code 接受了能力元数据；如果 GenStudio 上游渠道不可用或协议不兼容，请求仍可能失败。

### 切换协议后请求失败

在**模型**视图中核对部署和所选协议，确认网关支持[该协议对应的接口路径](#路由与协议切换)。运行 **GenStudio: 切换模型协议**，选择 **重置精确覆盖** 撤销手动选择。使用默认分组时，还需检查 `genstudio.modelRoutes` 是否有匹配的通配符规则。

### 需要共享日志

请使用 `GenStudio` 输出通道，但共享前仍应检查并脱敏。日志设计上会避免记录 API Key、提示词、工具结果、图片数据、认证头和完整响应体，但仍建议检查是否包含组织内部端点名或模型 ID。

## 贡献

欢迎提交 issue 和 pull request：

- [GitHub Issues](https://github.com/drewzhao/infini-ai-copilot/issues)

架构与发布约束请见 [CONTRIBUTE.md](https://github.com/drewzhao/infini-ai-copilot/blob/infini-ai-copilot/CONTRIBUTE.md)。

## 许可证

[MIT License](https://github.com/drewzhao/infini-ai-copilot/blob/infini-ai-copilot/LICENSE)
