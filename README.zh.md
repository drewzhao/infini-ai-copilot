# GenStudio Provider for Copilot

安装扩展后，您可以在 VS Code Chat 中使用 GenStudio 模型，运行 `@genstudio /doctor` 检查配置。扩展使用稳定的 VS Code API，无需单独安装 `github.copilot-chat` 扩展，也不依赖 Copilot 私有 API。Marketplace 清单未声明 proposed API 依赖。即使运行时未检测到 `LanguageModelThinkingPart`，扩展也能正常回传 `reasoning_content`。

**从 InfiniAI 升级**后，原有分组和已保存的 API Key 仍可使用，无需重命名显示为 `InfiniAI` 的分组。扩展会自动读取原有的 `infiniai.*` 设置。同一作用域内新旧设置同时存在时，优先使用您指定的 `genstudio.*` 值。在 Chat 中请使用 `@genstudio`。原有快捷键仍然有效，添加快捷键时请使用 [GenStudio 命令 ID](#命令参考)。

## 文档导航

- [快速开始](#快速开始)
- [提供方分组与 Group Name](#提供方分组与-group-name)
- [API Key 管理](#api-key-管理)
- [配置](#配置)
- [模型控制项与 Agents](#模型选择器控制项)
- [路由与协议切换](#路由与协议切换)
- [思考与回放](#为思考模型避免-http-400)
- [管理本地推理历史](#管理本地推理历史)
- [查看本地用量](#查看本地用量)
- [命令参考](#命令参考)
- [故障排查](#故障排查)

## 快速开始

1. 从 [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=drewzhao.infiniai-copilot) 安装扩展。
2. 打开命令面板，在 macOS 上按 `Cmd+Shift+P`，在 Windows/Linux 上按 `Ctrl+Shift+P`，运行 **GenStudio: 添加提供方分组**。阅读 Group Name 说明后选择 **打开语言模型**。
3. 在 Language Models 窗口中选择 **Add Models** > **GenStudio**。
4. 只使用一个 API Key 时保留默认 **Group Name** `GenStudio`；使用多个 Key 时输入 `Work`、`Personal` 等用途名称。随后在单独的提示框中输入 GenStudio API Key。
5. 返回 Chat，从模型选择器中选择 GenStudio 模型。

使用[已验证的 GenStudio 模型](#为思考模型避免-http-400)时，保留默认设置即可。扩展会自动选择协议和推理参数。重启 VS Code 稳定版后，您可以继续原来的对话，无需额外设置系统环境变量。

GenStudio 凭据只来自 VS Code 提供方分组。提供方会立即返回缓存模型，并在后台执行模型发现，因此上游
超时或失败不会阻塞 VS Code 的共享提供方队列。需要显式重试时，运行可取消的 **GenStudio: 刷新模型列表**。

### 提供方分组与 Group Name

**Group Name** 是 VS Code 内置的本地标签，用来区分同一个语言模型提供方的多个配置。它不是 GenStudio
API 字段，不会发送给 GenStudio，也不会影响请求或 API Key 是否有效。

- 只有一个 API Key 时，保留默认名称 `GenStudio`。
- 使用多个 Key 时，使用 `Work`、`Personal`、`Team A` 等简短用途名称。名称在 GenStudio 分组之间必须唯一。
- 不要把 API Key 或其他秘密写入 Group Name；这个标签会显示在 VS Code UI 和非秘密配置中。
- 可通过提供方分组菜单中的 **Rename Group** 修改标签。重命名不会修改 API Key 或上游账户。

VS Code 自己绘制 Group Name 提示框，扩展无法为该弹窗添加说明文字。因此建议先运行 **GenStudio: 添加提供方分组**；该命令会在打开 Language Models 前解释输入内容和安全注意事项。标准模型选择器会保留
分组与凭据绑定，但 Agents 窗口无法可靠区分两个分组中相同的模型 ID，因此 Agent 场景中同一模型只应
使用一个 GenStudio 分组。

### API Key 管理

| 目标 | 操作 |
| --- | --- |
| 添加 API Key | 运行 **GenStudio: 添加提供方分组**，然后选择 **Add Models** > **GenStudio**，输入 Group Name 和 API Key。 |
| 替换 API Key | 打开 GenStudio 提供方分组菜单，选择 **Update API Key**。 |
| 重命名分组 | 打开分组菜单，选择 **Rename Group**。 |
| 查看非秘密配置 | 选择 **Open in Language Models (JSON)**；API Key 不会显示在该 JSON 中。 |
| 删除 API Key 和分组 | 在分组菜单中选择 **Delete** 并确认。 |
| 完全重置 | 删除分组，再通过 **Add Models** > **GenStudio** 重新创建。 |

扩展没有单独的设置、删除、退出或重置 API Key 命令。**GenStudio: 打开 GenStudio 设置** 只打开
普通 `genstudio.*` 设置，不能读取或修改提供方分组中的秘密。

### GenStudio 入口

- **GenStudio** 活动栏的 **模型** 树用于查看分组状态、刷新模型、控制提供方可见性、配置逐模型 Agent
  可用性和切换协议。
- **本地用量** 面板根据流式响应在本地记录请求用量，支持导出 CSV，并通过 VS Code 原生确认框清空记录。
- `@genstudio /doctor`、`@genstudio /models`、`@genstudio /models refresh` 和 `@genstudio /test` 用于诊断、
  模型清单和最小连通性测试，不会替代通用聊天助手。

## 使用前提

- VS Code `^1.130.0`
- 有效的 GenStudio API Key，可从 [GenStudio 控制台](https://cloud.infini-ai.com) 获取
- 本地开发需要 Node.js 和 npm

扩展使用 VS Code 内置的 Chat 与语言模型提供方 API。不需要独立安装 Copilot Chat 扩展。

## 开发

本仓库只使用 npm 作为包管理器。

```bash
npm ci
npm run lint
npx prettier --check .
npm run compile
npm test
npm run catalog:normalize
npm run build
```

`npm run catalog:normalize` 调用 `scripts/normalize-genstudio-catalog.mjs` 解析静态快照 `reports/list-models.json`，重新生成 `src/generated/genstudioCatalogMetadata.generated.ts` 和 `reports/genstudio-model-metadata.generated.json`。扩展运行时使用内置模型元数据，无需拉取快照。

本地运行扩展：

1. 使用 VS Code `1.130+` 打开本仓库。
2. 按 `F5` 启动 Extension Development Host。
3. 在开发主机中通过模型选择器添加 GenStudio 模型，或运行 `@genstudio /doctor`。

## 激活与日志

扩展保持懒加载。VS Code 会在稳定语言模型提供方、聊天参与者贡献点被使用时，或打开 GenStudio
视图和命令时自动激活扩展。

日志写入名为 `GenStudio` 的 VS Code `LogOutputChannel`。扩展会脱敏 API Key、认证头、提示词、工具结果、图片数据和完整响应体。

常见日志字段包括 request id、model id、提供方传输类型、端点 host/path、HTTP 状态码、重试次数、耗时、流式字节数和结束原因。

## 配置

常用设置：

- `genstudio.baseUrl`: OpenAI 兼容 API 基础 URL。默认值为 `https://cloud.infini-ai.com/maas/v1`。
- `genstudio.anthropic.baseUrl`: Anthropic 兼容 API 基础 URL。默认值为 `https://cloud.infini-ai.com/maas`。
- `genstudio.modelDiscoveryUrl`: 可选的模型发现绝对 URL。为空时使用 `https://cloud.infini-ai.com/maas/v1/models`。
- `genstudio.modelDiscoveryTimeoutMs`: 完整模型发现超时，包括响应体下载与解析。默认 15 秒。
- `genstudio.modelCacheTtlMs`: 模型发现缓存 TTL，单位毫秒。设为 `0` 表示每次请求都刷新。
- `genstudio.modelRoutes`: 可选模型路由覆盖。每项支持 `pattern`、`transport`（`"openai"`、`"anthropic"` 或 `"vertex"`）以及可选 `baseUrl`。**GenStudio: 切换模型协议** 命令是编辑精确 OpenAI/Anthropic 单模型覆盖的更安全入口。
- `genstudio.imageInputModels`: 为匹配的模型 ID 强制启用图片输入能力。支持 `*` 通配符。
- `genstudio.disableImageInputModels`: 为匹配的模型 ID 强制禁用图片输入能力。支持 `*` 通配符。
- `genstudio.toolCallingModels`: 为匹配的模型 ID 强制启用工具调用和 VS Code Agent 可用性。扩展已为通过
  工具调用与工具结果回放探测的精确模型 ID 提供基于证据的默认值，并在 API 未声明能力时默认把所有
  `claude-*` 模型标记为 Agent 可用。精确覆盖建议使用 **GenStudio: 配置 Agent 可用性**；高级
  通配符可直接编辑此设置。Claude 系列默认值只控制选择器资格，不保证每条 GenStudio 上游路由当前可用。
- `genstudio.disableToolCallingModels`: 为匹配的模型 ID 强制禁用工具调用和 Agent 可用性，优先级高于
  `genstudio.toolCallingModels`。没有 API、扩展或用户确认的未知模型默认不会被标记为 Agent 可用。
- `genstudio.disableThinkingForModels` 用于关闭指定模型的思考模式。模型需支持关闭思考。手动添加的规则优先于内置的回传设置，详见[为思考模型避免 HTTP 400](#为思考模型避免-http-400)。
- `genstudio.enableThinkingRoundTripForModels` 用于指定需要回传历史推理的模型。扩展需支持该模型和协议的回传方式。以上两项设置都支持通配符 `*`，不区分大小写。默认回传列表包括
  `kimi-k2-thinking`、`kimi-k2.5`、`kimi-k2.6`、`kimi-k2.7-code`、`kimi-k2.7-code-highspeed`、`kimi-k3`、
  `kimi-k3.1-pro`、`deepseek-v4-pro`、`deepseek-v4-flash`、`deepseek-v4.1-flash-1214`、`deepseek-r1`、
  `deepseek-v3.2-thinking`、`mimo-v2*`、`glm-5*`、`glm-4.7*` 和 `minimax*`。
- `genstudio.thinkingReplayStore` 控制推理历史的保存方式。默认值为 `"localEncrypted"`。扩展使用 VS Code SecretStorage 中的密钥派生加密密钥，按条目使用 AES-256-GCM 加密后写入 `thinking-replay-v3.jsonl`。密钥存储不可用时，扩展仅在内存中保存推理历史。缓存最多保留 7 天，上限为 2,000 条或 16 MB。升级后，扩展会删除当前存储目录中旧版未加密的缓存。原来选择了 `"localPlaintext"` 的用户会改用加密存储。
- `genstudio.retry`: 可重试网络错误和 HTTP 错误的重试策略。
- `genstudio.delay`: 请求之间的固定延迟，单位毫秒。

## 模型选择器控制项

扩展会在 VS Code 模型选择器中提供稳定安全的模型控制项：

- **Max output tokens** 在 **Manage Models** 中限制回复长度。选择模型默认值时不会发送上限；超过模型当前
  最大值的旧设置会被忽略。
- **Prompt budget** 与提供方标称的绝对最大补全窗口分开公告。长上下文模型会为交互式聊天保留 16K 的
  实际输出预留，避免仅因提供方允许超大补全而导致 Copilot Chat 过早压缩。公告的以及默认请求的输出上限
  还会进一步封顶在实际值 32768 token，即使提供方发布的输出上限等于整个上下文窗口；显式的逐模型配置
  仍可选择提供方的完整输出上限。
- **Reasoning effort** 用于设置推理强度。通过 Chat Completions 使用 `kimi-k3.1-pro` 或 `deepseek-v4.1-flash-1214` 时，可选择 `Low`、`Medium`、`High` 或 `Max`。保留 **Automatic** 时，扩展会省略 `reasoning_effort`，由服务端决定推理强度。
  使用同一协议时，`kimi-k3`、GLM-5.3 和 GLM-5.3-flash 提供 `Low`、`High` 和 `Max`，默认值为 `Max`。
  `deepseek-v4.1-flash`、`deepseek-v4-flash-0731` 和 `deepseek-v4-pro-0813` 提供 `Low`、`High` 和 `Max`，开启思考后默认使用 `High`。
  `deepseek-v4-pro`、`deepseek-v4-flash` 与 GLM-5.2 提供 `High` 和 `Max`。
  通过 Messages 使用 DeepSeek V3.2 时，可选择 `Low`、`Medium` 或 `High`。
- **Thinking mode** 用于开启或关闭思考模式。通过 Chat Completions 使用 `kimi-k3.1-pro` 或 `deepseek-v4.1-flash-1214` 时，默认开启思考。这两款模型和 Kimi K2.5、K2.6、`deepseek-v4.1-flash` 一样，可以在 **Manage Models** 中选择 `Enabled` 或 `Disabled`。使用同一协议时，Kimi K2.7 Code、`kimi-k3`、GLM-5.3 和 GLM-5.3-flash 不提供此开关。Claude Opus 4.6、4.7 和
  Sonnet 4.6 使用 adaptive thinking。`claude-sonnet-4-5-20250929` 使用 budgeted extended thinking。

VS Code 在模型发现返回配置 schema 后渲染这些控制项。修改后的值从下一次请求开始生效，不会追溯到
已经发送的请求。Agents 窗口当前不会渲染该 schema；需要非自动值时，请先在普通 **Manage Models**
中保存。

Vertex 路由会把最大输出 token 映射到 `generationConfig.maxOutputTokens`。

这些控制项使用 VS Code Stable 当前运行时接受的模型配置表面，不需要在扩展清单中声明 proposed API。

### Agents 窗口

模型只有在 API 元数据、扩展默认值或用户覆盖确认工具调用能力后，才会被导出到 VS Code Agents 窗口。
API 未声明能力时，扩展默认允许所有 `claude-*` 模型，以及通过工具调用与工具结果回放探测的精确模型
ID。未知模型保持不可用。

从命令面板、模型树工具栏或模型行上下文菜单运行 **GenStudio: 配置 Agent 可用性**：

- **Automatic (Recommended)** 使用 API 与扩展元数据，包括 `claude-*` 系列策略。
- **Enable for Agent** 为一个精确模型 ID 添加用户启用覆盖。它只能修改声明元数据，不能给上游模型增加
  工具能力。
- **Disable for Agent** 阻止该模型 ID 出现在 Agent 选择器中。

模型树 tooltip 会显示有效来源：API metadata、extension metadata、user enabled、user disabled 或
unknown。覆盖对所有 GenStudio 分组中的同一模型 ID 生效。命令不会静默改写通配符；如果通配符阻止所选
结果，它会引导用户打开设置。能力更改只在本地重建缓存元数据，不会重新请求模型目录。

打开 Agents 窗口前，可以在 **Manage Models** 中设置思考模式、推理强度和输出上限。VS Code 1.130 的 Agents 窗口不显示这些选项，还会用 `vendor/model` 标识模型。使用该版本时，请避免在多个 GenStudio 分组中添加同一模型。VS Code 1.151 可以在模型标识中保留已有的分组名，也能传递模型支持的推理强度选项。其他模型设置仍请在 **Manage Models** 中配置。

## 路由与协议切换

路由优先级：

1. 用户配置的 `genstudio.modelRoutes` 模式匹配。
2. 扩展为模型指定的默认协议。例如，Kimi K2 系列、`kimi-k3`、`kimi-k3.1-pro` 和 DeepSeek V4 系列默认使用 Chat Completions。
3. GenStudio 模型元数据中的显式信息。
4. 提供方维护的模型目录元数据。
5. 保守回退到 OpenAI 兼容路由。

传输行为：

- OpenAI 兼容路由调用 `/chat/completions`。
- Anthropic 路由调用 `/v1/messages`，并使用 `x-api-key` 和 `anthropic-version`。
- Vertex 路由通过 Vertex 适配器调用 `:streamGenerateContent`。

未实现的 endpoint family 会明确失败，不会静默回退。

对于 Claude 兼容的 GenStudio 模型，可以从命令面板或 GenStudio 模型树行中运行 **GenStudio: 切换模型协议**。该命令会：

- 只暴露 **OpenAI Chat Completions** 和 **Anthropic Messages** 两种选择。
- 向全局 `genstudio.modelRoutes` 写入精确 `{ pattern: modelId, transport }` 覆盖。
- 把精确覆盖放在更宽泛的通配符规则之前，并移除重复的精确规则。
- 对 UI 创建的精确覆盖移除旧 `baseUrl`，避免协议切换后仍使用不匹配的端点。
- 当已有精确覆盖时提供 **Reset exact override**。重置只删除该精确项；之后会在确认信息中展示匹配的通配符或目录/默认路由。

在**模型**视图中，将鼠标指针移到模型上，可查看当前协议、路由来源（`user`、`metadata`、`catalog` 或 `heuristic`）、端点类型、可见性和模型能力。提示中还会显示该模型与协议组合是否已验证、默认会回传哪些推理内容，以及上下文长度和输出上限的来源。

运行 `@genstudio /models` 可对比各模型的路由来源，运行 `@genstudio /doctor` 可查看已设置的路由规则总数，以及其中针对单个模型的规则数。

## 为思考模型避免 HTTP 400

模型在回答问题或请求调用工具时，可能会同时返回推理内容。扩展会单独保存这些内容。继续对话时，扩展会找出每条回复对应的推理内容，按模型要求的格式一并发回。以下组合已在 VS Code 1.151.0 稳定版和 GenStudio 默认服务地址下验证。

| 模型 | API 协议 | 普通回复和工具调用可回传的内容 |
| --- | --- | --- |
| `kimi-k3`、`kimi-k3.1-pro`、`deepseek-v4.1-flash-1214` | Chat Completions | `reasoning_content` 中的推理正文 |
| `glm-5.3`、`glm-5.4` | Anthropic Messages | 按原顺序排列的 `thinking` 内容块，以及模型返回的签名 |

使用默认 GenStudio 地址时，上表中的两款 GLM 模型默认使用 Anthropic Messages。您或模型目录指定的协议优先。要更改已有的协议设置，请运行 **GenStudio: 切换模型协议**。切换协议后，请新建会话。原来通过 Chat Completions 保存的推理正文无法用来还原 Messages 所需的签名。

恢复工具调用的推理内容时，扩展会核对调用 ID、工具名称、参数和此前的对话。恢复普通回复的推理内容时，扩展会核对回复文字和此前的对话。无法确认对应关系时，扩展会跳过这条记录。允许缺少历史推理的模型可以继续对话。部分模型要求在提交工具结果时带回此前的推理内容，缺少时可能会报以下错误。

```
HTTP 400 — reasoning_content is required when the previous assistant message contains tool calls
```

如果缺少模型要求的工具调用推理记录，扩展也可能在发送请求前提示无法继续。请新建会话，重新积累推理历史。未保存的推理内容无法恢复。

### 保持默认安全策略

内置安全列表包括 `mimo-v2-pro`、`mimo-v2.5-pro`、`mimo-v2.5`、`mimo-v2-omni`、`mimo-v2-flash` 和 `deepseek-v4*`。如果模型在当前协议下没有可用的推理回传配置，扩展会关闭思考。

例如，按默认设置使用 `deepseek-v4.1-flash-1214` 时，Chat Completions 支持回传历史推理，思考模式默认开启。通过 Anthropic Messages 接入 DeepSeek V4 系列模型时，思考模式仍然默认关闭。

通常无需修改 `genstudio.disableThinkingForModels`。如果手动添加 `deepseek-v4*`，扩展也会关闭 `deepseek-v4.1-flash-1214` 的思考模式。

### 继续原来的对话

上表中的模型已列入[默认回传列表](#配置)。手动将其他模型添加到 `genstudio.enableThinkingRoundTripForModels` 前，请确认扩展已支持该模型在所选协议下的推理回传。

要在重载后恢复推理历史，请保留 `genstudio.thinkingReplayStore` 的默认值 `"localEncrypted"`，并在同一工作区使用相同的 API Key、服务地址、模型和协议继续原会话。无法识别会话的请求不能从磁盘恢复推理历史。

运行 `@genstudio /doctor` 可查看推理历史的保存方式，以及最近一次请求中普通回复和工具调用的推理回传情况。请先核对模型，最近一次请求也可能来自后台任务。诊断摘要不显示消息正文，也无法判断模型是否使用了回传的推理内容。

### 各协议使用的推理字段

- 通过 Chat Completions 接入支持回传的 MiMo、DeepSeek、GLM、Kimi 和 Qwen 模型时，扩展会回传 `assistant.reasoning_content`。部分模型还需要单独设置保留推理历史的参数，例如 GLM 的 `thinking.clear_thinking: false`、Kimi K2.6 的 `thinking.keep: "all"` 和 Qwen 的 `preserve_thinking: true`。使用 `kimi-k3` 和 `kimi-k3.1-pro` 时，扩展会省略 `thinking.keep`。
- 使用 MiniMax 的分离推理模式时，扩展会发送 `reasoning_split: true`，并回传 `assistant.reasoning_details`。
- 通过 Anthropic Messages 接入时，扩展会回传原有的推理内容块和对应的签名。上表中的两款 GLM 模型还支持回传普通回复的推理内容。其他支持回传的 Messages 模型按工具调用 ID 恢复推理内容。

## 管理本地推理历史

在命令面板中运行 **GenStudio: 管理推理历史**，或点击**模型**视图中的历史记录图标。

- 查看当前的保存方式、记录数、加密前的大小和保留期限。
- 清除当前工作区中一个或全部模型的推理历史。未打开工作区的窗口共用另一份缓存。确认前请核对清理范围，清理会影响该范围内的所有账号。VS Code 聊天记录和服务端数据不受影响。
- 切换为仅在内存中保存。此设置对所有工作区生效。扩展会删除已打开工作区的本地推理缓存。其他工作区在此模式下打开时也会清理。重载窗口后，内存中的推理历史会丢失。切回本地加密保存后，扩展会从后续回复开始重新积累推理历史。

清除后，如果模型要求回传历史推理，请新建对话。

## 查看本地用量

在 **GenStudio** 的**用量**视图中，展开对应的模型和协议，可查看缓存读取量、写入量和首个 Token 的延迟。

**缓存读取比例**反映模型服务端复用了多少输入内容。扩展用缓存读取的 Token 总数除以输入 Token 总数。只有缓存数据完整的请求才计入这两项总数。破折号表示数据不可用。要查看本地推理历史是否已回传，请运行 `@genstudio /doctor`。

## 命令参考

打开命令面板并输入 `GenStudio:` 可找到所有扩展命令：

| 命令 | ID | 作用 |
| --- | --- | --- |
| **GenStudio: 刷新模型列表** | `genstudio.refreshModels` | 取消当前模型发现，并以可取消进度显式重试所有已解析分组。 |
| **GenStudio: 从 GenStudio 提供方列表中排除模型** | `genstudio.hideModel` | 在扩展返回模型给 VS Code 前排除所选模型 ID。 |
| **GenStudio: 在 GenStudio 提供方列表中包含模型** | `genstudio.showModel` | 包含所选模型 ID，并覆盖匹配的隐藏模式。 |
| **GenStudio: 重置 GenStudio 提供方模型筛选** | `genstudio.showAllModels` | 清除显式包含、排除和隐藏模式，使所有已发现模型在提供方层可见。 |
| **GenStudio: 切换模型协议** | `genstudio.switchModelProtocol` | 创建、修改或重置精确模型的 OpenAI/Anthropic 路由覆盖。 |
| **GenStudio: 配置 Agent 可用性** | `genstudio.configureAgentEligibility` | 把精确模型 ID 设置为 Automatic、Enable for Agent 或 Disable for Agent。 |
| **GenStudio: 打开 GenStudio 设置** | `genstudio.openSettings` | 打开 `genstudio.*` 设置；不管理 API Key。 |
| **GenStudio: 添加提供方分组** | `genstudio.addProviderGroup` | 解释 Group Name 与安全命名，然后打开 Language Models。 |
| **GenStudio: 打开 VS Code 管理模型** | `genstudio.openManageModels` | 打开 VS Code Language Models，管理分组、秘密、可见性和逐模型控件。 |
| **GenStudio: 打开 GenStudio 日志** | `genstudio.openLogs` | 打开 `GenStudio` 输出通道。 |
| **GenStudio: 管理推理历史** | `genstudio.manageThinkingReplayCache` | 查看存储详情，更改保存方式，或清除一个或全部模型的推理历史。 |
| **GenStudio: 清除推理历史缓存** | `genstudio.clearThinkingReplayCache` | 确认后清除所示范围内全部模型的本地推理历史。 |

聊天参与者命令：

- `@genstudio /doctor`
- `@genstudio /models`
- `@genstudio /models refresh`
- `@genstudio /test`

## 稳定 API 策略

Marketplace 清单不声明任何 `enabledApiProposals`，也不包含 proposed API 启动标志。

提供方使用稳定的 VS Code contribution point，同时使用一小组经过审计、当前 VS Code Stable 运行时接受的稳定灰色表面：

- `isUserSelectable` 让符合条件的 GenStudio 模型默认出现在模型选择器中。
- `configurationSchema` 提供最大输出 token、reasoning effort 和 thinking mode 等模型选择器控制项。
- 运行时请求选项 `configuration` / `modelConfiguration` 把用户选择的模型控制项传回 provider。
- `isBYOK` 把 Agent 可用的 GenStudio 模型导出到 Agents-window bridge。

这些字段集中在 `src/grayLanguageModelMetadata.ts`，并由 `npm run validate:stable-gray` 验证。

本扩展刻意避免硬性 proposed API 表面：

- Copilot 私有命令或扩展 ID
- `chatParticipantAdditions`
- `defaultChatParticipant`
- `languageModelProxy`
- `targetChatSessionType`
- `requiresAuthorization`
- `isDefault`
- `editTools`

源码保留了面向开发/自定义宿主的 `LanguageModelThinkingPart` 运行时探测，但 replay 正确性和 HTTP 400 缓解不依赖 proposed API。

## 调试

如果 GenStudio 模型没有出现：

1. 运行 `@genstudio /doctor`。
2. 查看 `GenStudio` 输出通道。
3. 打开 **VS Code 管理模型**，确认 GenStudio 提供方分组存在；必要时使用 **Update API Key**。
4. 检查 `genstudio.modelDiscoveryUrl` 和路由覆盖配置。
5. 运行 **GenStudio: 刷新模型列表**。只有提供方分组本身未重新解析时才需要重载窗口。

## 故障排查

### 从旧版本升级

VS Code 可能会在磁盘上保留旧扩展版本目录，但它会按扩展标识扫描已安装扩展，并加载最新的有效版本。旧的 proposed API 文件或旧源码文件不会影响此版本，因为 VSIX 只打包 `out/` 中的编译后运行时代码。

升级后仍会保留的 VS Code 状态可能影响行为：

- GenStudio 凭据只从 VS Code 提供方分组读取。从使用扩展自管凭据的旧版本升级后，如果没有提供方
  分组，请通过 **管理模型** 添加 GenStudio。
- 当前基础 URL、`genstudio.modelDiscoveryUrl` 和 `genstudio.modelRoutes` 仍会生效。扩展不会改写用户提供的路由或模型发现覆盖。
- 已打开窗口可能继续运行旧的扩展主机，直到重新加载窗口。

升级后建议运行：

```text
@genstudio /doctor
@genstudio /models refresh
```

如果诊断结果中的端点或路由与预期不符，请检查用户设置和工作区设置中的 `genstudio.*` 和 `infiniai.*`。要恢复默认值，请删除新旧名称下的对应配置并重新加载窗口。

### 没有模型出现

按以下顺序检查：

1. 打开 **VS Code 管理模型**，按需添加 GenStudio，并确认提供方分组的 API Key。
2. 运行 `@genstudio /doctor`，检查提供方分组状态、模型发现端点、思考回放缓存（模式、条目数、大小）和最近错误。
3. 清空 `genstudio.modelDiscoveryUrl`，除非您明确需要自定义模型发现端点。
4. 临时清空 `genstudio.modelRoutes`，排除错误路由覆盖的影响。
5. 运行 **GenStudio: 刷新模型列表**。该操作可取消；失败提示会直接提供 **管理模型** 和 **打开日志**
   补救入口。

### 普通选择器中可见，但 Agents 中缺失

1. 在 GenStudio **模型** 树中查看该模型 tooltip 的 **Agent eligibility** 及来源。
2. 运行 **GenStudio: 配置 Agent 可用性**。优先使用 **Automatic**；只有确认 GenStudio 路由支持工具
   调用和工具结果回放时才选择 **Enable for Agent**。
3. 确认 `genstudio.disableToolCallingModels` 没有匹配该 ID，并检查是否存在阻止精确覆盖的通配符。
4. 确认 VS Code 的 `chat.agentHost.byokModels.enabled` 已启用。修改 agent-host 设置后需要重启 agent host。

模型可被选择只说明 VS Code 接受了能力元数据；如果 GenStudio 上游渠道不可用或协议不兼容，请求仍可能失败。

### Anthropic 或 Vertex 路由请求失败

路由覆盖会直接决定实际请求形态。如果路由被强制为 `anthropic`，扩展会发送 `/v1/messages`；如果路由被强制为 `vertex`，扩展会发送 `:streamGenerateContent`。请确认配置的 `baseUrl` 与选择的 transport 匹配。

快速隔离问题时，可以删除 `genstudio.modelRoutes` 中匹配的项目，让扩展回退到模型元数据或 OpenAI 兼容路由。

### 需要共享日志

请使用 `GenStudio` 输出通道，但共享前仍应检查并脱敏。日志设计上会避免记录 API Key、提示词、工具结果、图片数据、认证头和完整响应体，但仍建议检查是否包含组织内部端点名或模型 ID。

## 贡献

欢迎提交 issue 和 pull request：

- [GitHub Issues](https://github.com/drewzhao/infini-ai-copilot/issues)

架构与发布约束请见 [CONTRIBUTE.md](CONTRIBUTE.md)。

## 许可证

[MIT License](LICENSE)
