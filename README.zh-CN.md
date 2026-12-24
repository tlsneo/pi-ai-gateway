# pi-ai-gateway

> **[English](README.md)**

把任意 OpenAI 兼容网关（newapi、one-api、自建代理等）注册为 [Pi](https://pi.dev) 的 provider。

- **交互式 TUI 菜单**：运行 `/ai-gateway`，不用记子命令也能管理网关
- **手动刷新模型**：Pi、Subagent 启动和 `/reload` 时只读本地缓存，不联网拉取模型或价格，也不轮询。运行 `/ai-gateway fetch` 可立即更新。
- **按模型协议路由**：模型 API 覆盖优先于网关设置；新建网关默认让官方目录中的 OpenAI Responses 模型走 `/v1/responses`，其他模型走 `/v1/chat/completions`
- **自动借元数据**：从 Pi 内置模型目录（`pi update --models` 刷新的那份）借用思考强度 / 思考档位 / 上下文 / compat
- **网关实际价格优先**：网关支持时自动读取 `{网关根地址}/api/pricing`，包括按上下文长度分档的价格，也会补上只出现在价格表里的模型
- **可选价格预设**：网关缺少某模型价格时，可按网关显式选择 Models.dev 或 BaseLLM；手动价格始终最高优先级
- **按模型请求 Speed**：独立菜单设置 Off / Fast / Ultrafast，默认关闭；只请求服务档位，不确认后端加速
- **零噪音**：自动剔除 image / embedding / tts 等不可聊天的模型
- **离线启动**：手动拉取模型列表失败时保留上次的缓存
- **零依赖**：纯扩展，无第三方 npm 依赖

## 安装

```bash
pi install git:github.com/tlsneo/pi-ai-gateway
```

本地开发也可以用路径安装（改代码后重启 Pi 即生效）：

```bash
pi install ./pi-ai-gateway
```

升级包之后重启 Pi，让新的扩展代码生效。

## 快速开始

打开 TUI 菜单：

```text
/ai-gateway
```

首次使用先选 `Add gateway` 保存网关。只用分类模型可直接进入 `Classifier`；使用聊天模型再选 `Fetch models/prices` 拉取模型和价格。之后在 `/model` 中选择模型，无需重启。旧版缓存中的模型 ID 仍可用，升级后请手动刷新一次以缓存价格。

- `Add gateway` — 仅保存网关配置
- `Fetch models/prices` — 手动刷新并缓存模型和价格
- `Prices` — 选择价格回退预设或设置手动价格
- `Overrides` — 按模型设置 API 路由、上下文、最大输出、思考支持和图片输入（Vision）
- `Speed` — 按模型请求 Off / Fast / Ultrafast，与 Overrides 独立
- `Classifier` — 添加、编辑、列出、测试和删除 System One 或 OpenAI Decisions 分类模型（Pi 1.11+）

大多数情况下直接用菜单即可。下面的子命令保留给脚本或快速操作。

## 配置

菜单会自动写入 `~/.pi/agent/ai-gateway.json`。也可以手动创建（模板见 `ai-gateway.example.json`）：

```json
{
  "gateways": [
    {
      "name": "newapi",
      "baseUrl": "https://your-gateway.example.com/v1",
      "apiKey": "sk-你的密钥",
      "apiRouting": "auto",
      "pricePreset": "models-dev"
    }
  ]
}
```

`apiRouting: "auto"` 是 `/ai-gateway add` 创建新网关时的默认值：未显式设置模型或网关 `api` 时，Pi 官方 `openai.json` 中声明为 `openai-responses` 的模型使用 `/v1/responses`，其余模型使用 `/v1/chat/completions`。`pricePreset` 是可选项；如果只希望使用网关自己公布的价格，可以省略。

| 字段 | 必填 | 说明 |
|---|---|---|
| `name` | ✅ | provider 名，模型显示为 `newapi/gpt-5.6-sol`；不能与 Pi 内置 provider 重名 |
| `baseUrl` | ✅ | 网关地址；缺 `/v1` 会自动补 |
| `apiKey` | ✅ | 直接写密钥（也支持 `$ENV` 引用语法） |
| `api` | ❌ | 未设置 `overrides[modelId].api` 的模型使用此网关级 Pi API 类型；优先于 `apiRouting` |
| `apiRouting` | ❌ | `"auto"`：模型和网关均未显式设置 `api` 时，官方目录中的 OpenAI Responses 模型走 `openai-responses`，其他模型走 `openai-completions`；通过 `/ai-gateway add` 新建时默认写入 |
| `headers` | ❌ | 附加请求头 |
| `pricePreset` | ❌ | 缺失价格回退：`"models-dev"` 或 `"basellm"`；省略时只采用网关价格 |
| `overrides` | ❌ | 按模型覆盖 API 路由、元数据及手动价格（见下） |
| `speed` | ❌ | 按模型请求 `"off"`、`"fast"` 或 `"ultrafast"`，与 `overrides` 分开存储（见下） |
| `classifiers` | ❌ | 按模型 ID 配置 Pi 原生分类协议、上下文和输入类型 |

聊天协议选择优先级：

```text
overrides[modelId].api > 网关 api > apiRouting: "auto"（canonical 目录）> openai-completions
```

自动路由依据是 Pi 自带的 `openai.json`，不是 `gpt-` 前缀，因此 `gpt-oss-*` 和未登记的网关别名在未显式指定协议时仍走 Chat Completions。普通 API Key 网关使用的是 `openai-responses`，不是 `openai-codex-responses`。网关如果不支持 `/v1/responses`，可在模型上显式设置 `"api": "openai-completions"`，或在网关上设置以影响未设模型 API 覆盖的模型。路由不会探测后端支持情况，也不会自动回退到另一协议；配置某种 API 不代表真实网关支持它。

聊天模型：手动添加网关、更换地址或密钥、清空缓存后，请运行 `/ai-gateway fetch <网关名>`。仅修改已有模型的覆盖设置时，`/reload` 即可。

> 密钥安全：配置文件在仓库外，权限自动设为 600。仓库里只有 `ai-gateway.example.json`（占位符，零密钥），请勿提交真实配置文件。

### classifiers：原生分类模型（可选，Pi 1.11+）

打开 `/ai-gateway` → `Classifier` → `Add classifier`，从网关缓存选择模型或手动输入 ID。以 `gpt-6-luna` 为例，选择 `OpenAI Decisions (/v1/decisions)`，确认上下文窗口和输入类型即可。也可在网关对象内手写以下字段，再执行 `/reload`：

```json
{
  "classifiers": {
    "jev-latest": { "api": "typesafe-system-one", "contextWindow": 64000 },
    "gpt-6-luna": { "api": "openai-decisions", "contextWindow": 922000, "input": ["text"] }
  }
}
```

- `typesafe-system-one` 调用 `POST /v1/systemone`，`openai-decisions` 调用 `POST /v1/decisions`。两者复用网关地址、密钥和请求头。网关须支持对应协议，模型出现在 `/v1/models` 不代表支持分类。
- 默认仅文本；网关支持时可选 `Text + image (Vision)`（`["text", "image"]`）。菜单优先使用已有值或 Pi 对应分类模型的上下文窗口；手写 JSON 省略 `contextWindow` 时为 128000。
- 无需拉取聊天模型。启动和修改配置都不发请求，刷新不会覆盖分类设置。同名聊天模型可以共存；分类模型不继承聊天的 Overrides、Speed 或价格，也不作为聊天选项出现在 `/model` 中。
- `Test classifier` 确认后会发送一次固定的 HTTP 502 示例工单，不发送会话内容。显示分类、置信度、各选项概率、耗时和上游返回的 token 用量（若有）。本地分类价格按零注册，不代表请求免费。`Test gateway` 仅检查模型列表，不能验证分类协议。

其他扩展可用 `ctx.modelRegistry.findOfType("classifier", "newapi", "gpt-6-luna")` 查找模型，再调用 `ctx.modelRegistry.classify(model, { state, questions })`。请使用实际网关名，并在读取 `answers` 前检查 `stopReason === "stop"`。

### overrides：按模型覆盖 API 路由和元数据（可选）

默认情况下，能力信息来自 Pi 内置目录；价格则优先来自网关自身的 `/api/pricing`。个别模型仍可手动调整：

```json
{
  "gateways": [
    {
      "name": "newapi",
      "baseUrl": "https://your-gateway.example.com/v1",
      "apiKey": "sk-xxx",
      "overrides": {
        "gpt-5.6-sol": { "api": "openai-responses", "contextWindow": 272000, "input": ["text", "image"] },
        "gpt-5.6-terra": { "contextWindow": 272000, "maxTokens": 64000 },
        "hy3-preview": { "reasoning": true }
      }
    }
  ]
}
```

支持覆盖的字段：`api` / `input` / `contextWindow` / `maxTokens` / `reasoning` / `thinkingLevelMap` / `cost` / `compat` / `name`。

`input` 设置模型可接收的输入：`["text"]` 仅允许文本，`["text", "image"]` 允许文本和图片（Vision）。省略时沿用 Pi 内置目录的声明，目录未声明时默认仅文本。请仅在网关和模型都支持图片输入时开启 Vision。

`GatewayConfig.overrides[modelId].api` 可选，以精确模型 ID 为键，仅允许 `"openai-completions"`（`/v1/chat/completions`）或 `"openai-responses"`（`/v1/responses`）。省略时跟随网关路由，设置时优先于网关 `api`。显式 API 选择始终保留，即使与目录默认值相同也不去重删除。手动 `cost` 覆盖拥有最高优先级。只覆盖列出的模型，其余模型沿用网关路由和默认元数据。设置 `contextWindow` 后 Pi 会在接近上限时自动压缩，请求不会超限。

### speed：按模型请求服务档位（可选）

每个网关支持 `speed?: Record<modelId, "off" | "fast" | "ultrafast">`，以精确模型 ID 为键，与 `overrides` 分开存储。默认关闭；`ai-gateway.example.json` 包含一个显式启用的占位示例。

| 档位 | 模型/API 兼容时的注册效果 |
|---|---|
| `off` | 保留显式记录，但不附加速度请求参数 |
| `fast` | 设置 `samplingParams.service_tier` 为 `"priority"` |
| `ultrafast` | 设置 `samplingParams.service_tier` 为 `"ultrafast"`，并附加模型请求头 `OpenAI-Service-Tier: ultrafast` |

Fast 和 Ultrafast 接受 `gpt-` 聊天模型 ID，排除 `gpt-oss` 及 image 等非聊天模型，不硬编码型号白名单。兼容性按路由优先级解析后的逐模型最终 API 校验：Fast 支持 `openai-completions` 和 `openai-responses`；Ultrafast 仅支持 `openai-responses`。之后修改 API 导致已存档位不兼容时，保留 speed 记录，但不发送速度 tier 或 header；切回兼容 API（Ultrafast 为 Responses）后可重新启用。Speed 不改变路由、不探测后端能力，也不自动 fallback。

当前模型已注册的请求档位会在 footer 显示为 `⚡ Fast` 或 `⚡⚡ Ultrafast`；Off / 无档位时隐藏。保存、删除、切换模型、启动或重载会同步更新。更新后的 [pi-cometix-footer](https://github.com/tlsneo/pi-cometix-footer) 会把它放在思考强度旁；Pi 默认 footer 则显示为普通扩展状态。更新两个包后运行 `/reload` 即可启用该位置。状态键为 `ai-gateway-speed`，依据已注册的请求参数显示，不会把仅保存但应用失败的设置误报成已应用。

**这些是请求档位，不代表已确认加速。** 网关可能丢弃或拒绝参数，也可能额外收费。价格解析逻辑不变：Pi 显示的是估算，不提供按 tier 精确计费。其他扩展或 `models.json` 中更高优先级的配置可以覆盖这些原生参数；Off 不保证关闭外部设置。

### 价格优先级与预设

每个聊天模型独立按以下顺序决定价格：

```text
手动模型价格 > 网关 /api/pricing > 已选择的回退预设 > $0
```

默认不使用公共预设。选择或更换预设后，运行 `/ai-gateway fetch` 下载价格。手动价格立即生效，不触发联网。

```text
/ai-gateway set-price show
/ai-gateway set-price preset models-dev
/ai-gateway set-price preset basellm
/ai-gateway set-price preset none
```

- `models-dev`：网关没有价格时，从 <https://models.dev/api.json> 读取按服务商区分的参考价格。
- `basellm`：将 <https://basellm.github.io/llm-metadata/api/newapi/ratio_config-v1-base.json> 的 NewAPI 倍率预设换算成每百万 token 美元价格。
- `none`：恢复默认，只采用网关价格；缺少价格时为 `$0`。

手动设置单模型价格，单位为每百万 token 美元：

```text
/ai-gateway set-price manual gpt-5.6-sol 5 30 0.5 6.25
/ai-gateway set-price remove gpt-5.6-sol
```

`manual` 后不带参数时会交互询问模型和四项价格。手动价格保存在现有的 `overrides.cost` 字段中。

## 子命令

默认入口是交互式 `/ai-gateway` 菜单。下面这些直达命令是可选的：

```
/ai-gateway              打开交互式 TUI 菜单
/ai-gateway add          交互向导添加网关（name → baseUrl → apiKey）
/ai-gateway list         列出已配置网关
/ai-gateway fetch [name]  重新拉取全部网关或单个网关的模型列表和价格
/ai-gateway remove <name> 移除网关
/ai-gateway test <name>   测试连通性 + 报告模型数
/ai-gateway overrides     打开模型覆盖菜单（非交互模式下列出覆盖）
/ai-gateway overrides list
                          查看当前网关的模型覆盖
/ai-gateway overrides add [模型ID] [contextWindow] [maxTokens]
                          交互设置单模型覆盖（自动带出当前档案值作默认）
/ai-gateway overrides remove <模型ID>
                          移除某个模型的覆盖
/ai-gateway classifier    打开分类模型菜单（非 UI 模式下列出已保存设置）
/ai-gateway speed         打开 Speed 菜单（非 UI 模式下列出已保存设置）
/ai-gateway speed list    列出已保存的速度请求，不代表后端已确认档位
/ai-gateway speed add [模型ID] [off|fast|ultrafast]
                          添加或更新单模型速度请求
/ai-gateway speed remove [模型ID]
                          删除已保存的速度条目
/ai-gateway set-price show
                          查看该网关的价格回退预设和手动价格
/ai-gateway set-price preset <none|models-dev|basellm>
                          为该网关选择缺失价格回退
/ai-gateway set-price manual <模型ID> <输入> <输出> [缓存读取] [缓存写入]
                          设置每百万 token 美元价格
/ai-gateway set-price remove <模型ID>
                          删除手动模型价格
/ai-gateway help          查看命令帮助（含 speed）
```

### 交互设置模型覆盖（不用手改 JSON）

```
/ai-gateway → Overrides → Add override（或 /ai-gateway overrides add）
  → 从当前网关的缓存列表选择模型，或选 Enter model ID manually 手动输入
    （列表为空时直接输入模型 ID）
  → API routing？Keep / Auto (follow gateway) /
      Chat Completions (/v1/chat/completions) / Responses (/v1/responses)
  → 上下文窗口？回车保留当前档案值，输入 272000 则改为 27.2 万
  → 最大输出？回车保留
  → 思考支持？保留 / true / false
  → 开启思考时，扩展档位？保留 / 禁用 xhigh、max / 仅 xhigh / 仅 max / 两者都启用
  → 模型输入？Keep（保留）/ Text only（仅文本）/ Text + image (Vision)（文本和图片）
  → 保存并自动重新注册，下一次请求使用新设置
```

API routing 选项含义：

- `Keep`：保留模型原有的 `api` 字段；原本未设置则继续不设置。
- `Auto (follow gateway)`：仅删除模型的 `api` 字段，回退到网关路由；**不是强制自动检测**，网关显式 `api` 仍优先于 `apiRouting: "auto"`。
- `Chat Completions (/v1/chat/completions)`：为模型保存 `"api": "openai-completions"`。
- `Responses (/v1/responses)`：为模型保存 `"api": "openai-responses"`。

后三项中，模型已存的选项标注 `(current)`；未设置模型 `api` 时标在 Auto，即使网关显式设置了 API。显式选择即使与目录默认值相同也保留。数值和思考等后续流程不变；任何一步按 Esc 或取消均不保存。

保存或删除覆盖会重新注册网关，当前选中模型无需重选，下一次请求即采用更新后的 API，同时保留会话 thinking 等状态；不影响正在执行的请求。若重新注册失败，配置仍已保存，可重试 `/ai-gateway fetch`。

扩展档位选择会写入 `thinkingLevelMap`，保留原有低档位限制和已有的 API 映射值。只启用网关和模型确实支持的档位，插件不会检测后端能力。保存后若需改变本次会话的强度，可用 Pi 的 `/thinking` 或 Shift+Tab 切换。

也可以一次性给参数，跳过对应的数值提问。无 UI 时可按上述 JSON 示例设置模型的 `api` 和 `input`，再运行 `/ai-gateway fetch` 或重启 Pi：

```
/ai-gateway overrides add gpt-5.6-sol 272000
/ai-gateway overrides add gpt-5.6-sol 272000 64000
```

### 交互设置 Speed

`Speed` 是与 `Overrides` 并列的主菜单项，不是覆盖字段：

```text
/ai-gateway → Speed（或 /ai-gateway speed）
  → List speeds / Add / update speed / Remove speed
  → 选择网关（只有一个时跳过）
```

- `Add / update speed`：手动输入模型 ID，再选择 Off / Fast / Ultrafast；当前值标注 `(current)`，未设置时为 Off。
- `Remove speed`：从已配置条目中选择。与 Off 不同，移除会删除记录；删除最后一条时也会清理空的 `speed` 字段。
- 允许预设尚未发现的模型 ID，并显示提示；只有发现模型且 API 兼容后才应用。

例如 `/ai-gateway speed add gpt-5.6-sol fast` 保存 Fast，`/ai-gateway speed remove gpt-5.6-sol` 删除设置。非 UI 模式下，`add` 需提供模型 ID 和档位，`remove` 需提供模型 ID。存在多个网关时，非 UI 命令会提示使用交互菜单，不会任意选择网关。没有独立的 `/fast` 命令。

设置会在刷新和重启后保留。保存或删除后会在当前 Pi 进程重新注册网关，下一次请求生效，不追溯正在执行的请求。若重新注册失败，配置仍已保存，可重试 `/ai-gateway fetch`。

## 工作原理

```
仅在手动执行 /ai-gateway fetch 时：
  1. GET {baseUrl}/v1/models            → 模型名单
  2. GET {网关根地址}/api/pricing       → 网关价格 + /v1/models 缺失的模型（尽力获取）
     获取所选预设价格，缓存模型 ID 和价格（不含密钥及手动覆盖）

启动、重载、修改设置或刷新后，使用本地数据注册模型：
  3. 索引 Pi 内置目录 providers/data/*.json → 能力档案库
  4. 从 Pi 官方 openai.json 建立 Responses 模型集合
  5. 每个模型 id 借能力元数据：
     reasoning / thinkingLevelMap / contextWindow / maxTokens / compat
     找不到 → 安全默认值（无思考、128K）
  6. 解析价格：手动 > 网关 > 已选预设 > $0
  7. 合并其他用户覆盖
  8. 选择协议：模型 overrides.api > 网关 api > apiRouting: auto（canonical 目录）> openai-completions
  9. 自动过滤 image/embedding/audio/tts/rerank 类模型
  10. 按逐模型最终 API 校验 speed，兼容时生成原生 samplingParams 和模型请求头
      不兼容的设置仍保留，但不附加速度 tier/header
  11. 将缓存的聊天模型与配置的分类模型一起注册为一个 provider
```

### 配置文件 vs 缓存文件

| | `~/.pi/agent/ai-gateway.json` | `~/.pi/agent/ai-gateway-cache.json` |
|---|---|---|
| 内容 | 网关地址、密钥、覆盖设置、速度设置、分类模型 | 上次手动拉取的模型 ID 和价格 |
| 谁写的 | 你（或 `/ai-gateway` 命令） | 手动刷新时写入，删除或替换网关时清除对应缓存 |
| 生命周期 | 永久（这是配置） | 不自动过期，删除后须手动拉取 |
| 用途 | 启动和修改设置时读取 | 启动和重载时注册聊天模型；无缓存时仍注册配置的分类模型 |

覆盖和速度设置**必须**在配置文件里——缓存每次拉模型都会被重写，放那里会被冲掉。

### contextWindow 覆盖到底影响什么

`contextWindow` 不是发给网关的请求参数，而是 **Pi 本地管理上下文的标尺**：接近上限时 Pi 自动压缩（compact），请求实际长度不会超过该值。例如给 gpt-5.6-sol 设 `272000`，请求就进不了长上下文计费档。设置后可在 `/model` 里看到数值变化。

## 开发

```bash
npm test        # 单元测试和模拟菜单测试；默认跳过可选的 Pi 集成测试
```

如需同时验证向本地模拟网关发送的真实 HTTP 请求（不调用付费 API）：

```bash
PI_TEST_PACKAGE_DIR=/path/to/node_modules/@earendil-works/pi-coding-agent npm test
```

集成测试使用 Pi 1.11+ SDK 和本地模拟网关，检查两种分类协议、档位参数、请求头清理、请求钩子、图片发送，以及当前模型设置的即时更新。

## 故障排查

| 现象 | 处理 |
|---|---|
| `/model` 中看不到网关模型 | 运行 `/ai-gateway list`，确认已配置网关，再选择 `Fetch models/prices` |
| `与 Pi 内置 provider 重名` | 换一个 `name`（如 `my-openai`） |
| 手动刷新失败 | 检查地址、密钥及网络。`Test gateway` 只测试连通性，不更新缓存。 |
| 模型能力与预期不符 | 运行 `/ai-gateway list` 检查是否缺少 Pi 内置模型目录。找不到目录时使用默认值和手动覆盖，不在启动时提示。 |
| 模型/价格看起来还是旧的 | 运行 `/ai-gateway` 选择 `Fetch models/prices`，或运行 `/ai-gateway fetch <name>` |
| 某模型没有思考档位或缺少 xhigh/max | `/ai-gateway overrides` → `Add override`，开启思考并选择后端支持的扩展档位；保存后用 `/thinking` 切换 |
