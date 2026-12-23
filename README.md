# cc-alias

[![test](https://github.com/Vast-Stars/cc-alias/actions/workflows/test.yml/badge.svg)](https://github.com/Vast-Stars/cc-alias/actions/workflows/test.yml)

**让 Claude Code 的模型只看到替身，你的电脑照常使用原文。**

cc-alias 是一个本地双向代理：请求发出时把 A 换成 B，模型返回时把 B 换回 A，对话、文件名、域名、命令行和工具调用参数都会处理。

```
你输入      部署 api.acme.com，读取 acme_report.md
模型看到    部署 api.zorvex.com，读取 zorvex_report.md
模型调用    curl api.zorvex.com
本机执行    curl api.acme.com
```

两条规则可以单独或同时开启：

- **词表替换**：把少量英文词换成你指定的替身，保留大小写，可精确还原。
- **LLM 翻译**（默认关闭）：默认把简体中文翻译成美式英语，也可以换成其他语言。使用任意 OpenAI 兼容接口。

零依赖，不改 Claude Code 的设置，代理随会话启动和退出。

> 早期版本，只在 macOS（Apple 芯片）和 Node 26 上测试过。它能降低信息外泄的风险，但不能保证完全匿名，使用前请看[不覆盖的情况](#不覆盖的情况)。

## 快速开始

需要 Node 24+ 和已安装的 [Claude Code](https://code.claude.com/docs)。

```sh
git clone https://github.com/Vast-Stars/cc-alias.git
cd cc-alias && npm link

cc-alias add acme zorvex        # 模型看到 zorvex，本机始终是 acme
cc-alias try "api.acme.com AcmeClient acme_report.md"   # 预览，不发送
cc-alias claude                 # 代替 claude 启动，参数照常传
```

其他命令：`cc-alias list` 查看词表，`cc-alias rm acme` 删除一个词。

词表在 `~/.config/cc-alias/words.json`（明文，权限 0600），修改后重新启动会话生效。

## 和其他方案比较

根据 2026-12-23 各项目的文档和部分源码整理，没有做横向实测，请以各项目的最新说明为准。

| 项目 | 主要用途 | 自动识别敏感信息 | 替身形式 | 许可证 |
|---|---|---|---|---|
| **cc-alias** | 少量已知词，或整体换语言 | 无 | 你指定的词，如 `zorvex` | MIT |
| [Maskit](https://github.com/xiaYuTian11/maskit) | 通用脱敏网关，多协议，有界面 | 有，另有词库和正则 | 占位符，如 `{{PHONE_bcdfgh}}` | AGPL-3.0 |
| [PasteGuard](https://github.com/sgasser/pasteguard) | 浏览器聊天、API 和编程工具 | 有 | 占位符 | Apache-2.0 |
| [keepmum](https://github.com/blueandhack/keepmum) | Mac 上的多种编程工具，扫描失败即拦截 | 有，规则加本地模型 | 占位符 | Apache-2.0 |
| [PrivAiTe](https://github.com/crp4222/PrivAiTe) | 自建 PII 脱敏代理 | 有，另有自定义正则 | 占位符；密钥默认不还原 | BSD-3-Clause |
| [redactproxy](https://github.com/CSPF-Founder/redactproxy) | 渗透测试，按客户项目隔离 | 有，正则识别域名、IP、凭据等 | 自动生成的仿真值 | GPL-3.0 |
| [lmsk](https://github.com/HugoLopes45/lmsk) | 密钥、邮箱和客户名 | 有 | 仿真值，或 `Client 1` 这类标签 | MIT |

**cc-alias 的不同之处**

- **替身自己定**：`zorvex` 可以自然地放进域名、文件名和类名，模型读起来像普通名字。
- **匹配粘连写法**：`acme_report`、`AcmeClient`、`api.acme.com` 默认都会命中。lmsk 的字面词规则只匹配整词，这类写法要另写正则。
- **双向翻译**：路径和编辑操作可以精确还原。以上项目的 README 都没有提到这个功能。

**什么时候该选别的**

- 想自动发现手机号、邮箱、密钥：选 Maskit、keepmum 或 PasteGuard。cc-alias 只处理你列出的词。
- 要处理图片：Maskit 可以涂黑图片中的敏感内容。
- 不希望联网命令拿到原词：lmsk 会让 `curl` 等命令和 MCP 工具只拿到替身，cc-alias 会还原。
- 要用 Codex、Cursor 等工具：cc-alias 目前只支持 Claude Code。

**LiteLLM 自带的 Presidio 规则**：其 [Anthropic 流式还原修复](https://github.com/BerriAI/litellm/pull/30028)只处理正文，跳过了工具参数（`input_json_delta`），命令里可能留下没还原的占位符。

## 词表替换规则

按子串匹配，不分大小写，还原时大小写不变：

| 本机 | 模型看到 |
|---|---|
| `api.acme.com` | `api.zorvex.com` |
| `acme_report.md` | `zorvex_report.md` |
| `AcmeClient` | `ZorvexClient` |
| `ACME_KEY` | `ZORVEX_KEY` |
| `aCmE`（不规则大小写） | `zorvexqaq`（末尾编码了大小写） |

- **替身要生僻**：用不会自然出现的词，否则正常文本会被误还原。也不要和现实中的项目、公司或账号同名：模型只认识替身，联网搜索时查到的会是和替身同名的东西。至少 4 个字母或数字，以字母开头。
- **原词别太短**：至少 3 个字符，但 `cat` 这样的词会命中 `concatenate`。

## LLM 翻译

```sh
cc-alias translate set baseURL=https://host/v1 model=模型名
cc-alias translate key           # 输入 API key（不回显），或设置环境变量 CC_ALIAS_API_KEY
cc-alias translate test "读取 设计资料/api_v2.md"   # 试一次来回翻译
cc-alias translate on            # 开启；关闭用 off
```

默认是简体中文 → 美式英语。换语言：`cc-alias translate set source=Japanese target=Spanish`。

设置保存在 `~/.config/cc-alias/config.json`（权限 0600，API key 为明文）：

| 配置项 | 含义 |
|---|---|
| `translate.enabled` | 是否开启 |
| `translate.source` | 本机语言，默认 `Simplified Chinese`。必须有自己的文字：日、中、韩、俄、乌克兰、保加利亚、阿拉伯、波斯、乌尔都、希伯来、泰、印地、希腊 |
| `translate.target` | 模型看到的语言，任意，默认 `American English` |
| `translate.baseURL` / `model` / `apiKey` / `apiKeyEnv` | 翻译接口（`/chat/completions`） |
| `translate.translateFiles` | 模型新写的注释和文档是否译回本机语言，默认 `true` |
| `words.enabled` | 是否开启词表替换 |

源语言不能是英语、西班牙语等拉丁字母语言，因为无法把它们和代码、命令区分开。

### 工具调用怎么处理

LLM 翻译不可逆（`设计.md → design.md → 方案.md`），所以需要精确匹配的内容都查表还原，不重新翻译：

| 内容 | 处理方式 |
|---|---|
| 路径、文件名 | 只换源语言片段，换成“译文_校验码”：`设计资料/api_v2.md` → `design_documents_kqwrt/api_v2.md`。英文部分不动 |
| 文件内容、命令输出 | 只翻译源语言片段，记录对应关系 |
| Edit 的 `old_string` | 用磁盘上的文件反查，得到原文 |
| Edit 的 `new_string`、Write 的内容 | 没改的行用原文；代码只翻译注释和字符串，`.md`、`.txt` 等整行翻译 |
| Bash 命令 | 只查表，不请求 LLM。命令里新写的文字（如 commit message）保持目标语言 |
| 对话文字 | 请求 LLM 翻译，按段落显示 |

### 翻译的注意事项

- **内容会发给翻译接口**，包括对话和文件里的源语言片段。介意的话请用本地模型。词表规则先执行，所以翻译接口看不到词表里的原词。
- 第一次请求较慢，之后用缓存。中文和日文共用汉字，源语言设为日文时，中文内容（如中文 skills 描述）也会被翻译。
- 对应关系保存在 `~/.config/cc-alias/memory.jsonl`（明文，权限 0600）。删除后，旧会话里的代号无法还原。
- 翻译接口出错时，发往模型的请求会被拦截；模型的回复则保留未翻译的文字并在退出时提示。
- 模型只引用译文片段的一部分时，Edit 可能匹配失败，模型需要重新引用整段。

## 调试和自检

想确认替换是否真的生效，可以记录流量，并生成一份 HTML 报告。

```sh
cc-alias debug test --demo     # 用内置的虚构词跑一次 claude -p，检查流量并生成报告
cc-alias debug test            # 同上，但用你自己的词表和翻译设置
cc-alias debug on              # 之后每次 cc-alias claude 都记录流量；关闭用 off
cc-alias debug report          # 把最近一次记录渲染成 HTML
```

- **`debug test`** 在临时目录里生成含敏感词的文件，让模型读文件、写文件、执行命令，然后检查三件事：发往模型的请求里没有原词；返回本机的内容里没有残留替身；本机文件的名字和内容是原词。词表里的每个词都会单独检查（最多前 3 个）。默认用 Haiku，可以用 `--model` 换。它会发起一次很短的真实会话。
- **报告**逐个请求列出发出时替换了什么、返回时还原了什么，原词和替身分别高亮，并用箭头标出处理顺序（① 替换 → ② 模型处理 → ③ 还原）。页面不加载任何外部资源。
- **`--demo`** 只使用内置的虚构词，不加载你的词表，所以这次会话里你自己的词不会被替换。
- 只想记录一次会话：`CC_ALIAS_DEBUG=1 cc-alias claude`。

记录和报告保存在 `~/.config/cc-alias/debug/`（权限 0600）。**它们是明文**，包含完整的请求和响应正文，以及原词和替身的对应关系。HTTP 头不会被记录，所以里面没有 API key 和登录凭据。长会话的记录会很大，用完请关闭开关并删除这个目录。

## 原理

```
Claude Code ──A→B──▶ cc-alias（127.0.0.1）──B──▶ Anthropic
 执行真实命令 ◀──B→A──┘                    ◀── 正文和工具参数里都是 B
```

- `cc-alias claude` 启动一个只监听本机的代理，并只为这个会话设置 `ANTHROPIC_BASE_URL`。如果你已经设置了这个变量，它会作为上游。
- 流式回复中，替身可能被拆到两段里。代理会先扣住可能是替身开头的内容，等后文到了再决定是否还原。
- 消息 ID、模型名等协议字段和带签名的 thinking 保持原样。
- 规则顺序固定：发出时先替换词表再翻译，返回时先还原翻译再还原词表。
- 请求无法检查，或地址、HTTP 头里出现词表原词时，直接拦截，不会发出。
- 会话里还会设置 `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`，减少不经过代理的流量。

## 不覆盖的情况

- **不经过模型 API 的流量**：客户端直连其他地址的请求，以及 MCP、hooks 和命令自己联网。需要隔离客户端时，请配合虚拟机、容器或出站防火墙。
- **没用 `cc-alias claude` 启动的会话**：直接运行 `claude` 不会脱敏。之前已经发出去的内容也撤不回来，请从新会话开始。
- **看不懂的内容**：图片、PDF、base64 等编码后的内容，以及拆开写的词（`ac-me`）。
- **上下文推断**：模型仍可能从其他线索猜出原词。
- **本地记录**：Claude Code 的会话记录里是原文。
- 模型的 thinking 带签名，不能改，显示的是替身。Anthropic 服务端执行的网页搜索也只用替身。

## 验证情况

以下测试使用 Claude Code 2.1.354 和 Haiku，在代理和 Anthropic 之间记录实际发出的请求，均为 `-p` 非交互模式：

- **词表替换**（2026-12-22）：两轮对话共 8 个请求，原词 0 次，替身 231 次。读、写、编辑文件和 Bash 命令在本机都用原词，结果正确。
- **日文 ↔ 西班牙文翻译**（2026-12-23）：在日文和英文混合的目录里列目录、读文件、编辑文件，4 个请求（不含签名）里日文 0 处、词表原词 0 次，本机文件名和内容正确。翻译端是 Haiku 模拟的本地 OpenAI 兼容接口。
- **简体中文 ↔ 美式英语翻译**（2026-12-23）：同样的流程，4 个请求（不含签名）里汉字 0 处、词表原词 0 次，本机文件名和内容正确。翻译端同上。
- **自检命令**（2026-12-23）：`cc-alias debug test --demo` 的 13 项检查全部通过：4 个请求，发出时替换 86 处，返回时还原 19 处，请求里残留的原词和返回后残留的替身都是 0。

交互界面、其他语言组合、真实第三方翻译接口、Linux 和 Windows 尚未测试。

## 开发

```sh
npm test      # 不需要网络和 API key
```

| 文件 | 内容 |
|---|---|
| `src/alias.js` | 词表替换和流式还原 |
| `src/translate.js` | 翻译规则、路径代号、工具参数还原 |
| `src/llm.js` | OpenAI 兼容接口 |
| `src/messages.js` | Anthropic Messages 请求和事件流 |
| `src/proxy.js` | 本地代理 |
| `src/config.js` | 配置和规则组合 |
| `src/debug.js` | 流量记录 |
| `src/report.js` | 流量分析和 HTML 报告 |

欢迎提交 issue 和 PR。**请不要在 issue 里粘贴真实的敏感词、API key 或 `memory.jsonl`**，用虚构的词复现即可。

## 许可证

[MIT](LICENSE)。本项目与 Anthropic 无关。
