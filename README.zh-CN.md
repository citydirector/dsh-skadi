# dsh-skadi

[English](README.md) · **简体中文**

[![Release](https://img.shields.io/github/v/tag/citydirector/dsh-skadi?label=release)](https://github.com/citydirector/dsh-skadi/tags) [![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)

为 DeepSeek Harness 的长任务准备的七项功能，合成**一个插件**。添加 bundle 只插入一个 Loader entry，七个功能在其中挂载，各自保留独立的模块、`Config` 分组和 `inject`。人设预设在 [dsh-skadi-presets](https://github.com/citydirector/dsh-skadi-presets)。

## 为什么只用一个入口

`@deepseek-ai/dsh-client-modules` 按包名组织浏览器端模块图；同一个包的入口如果来自不止一个活动的 Loader 来源，会被拒绝（`reconcilePackage`）。一个包插入七行自己的子路径，就会丢掉浏览器端，包括设置页。只用一个入口能保证包名唯一，`dsh.client` 才能加载。

代价是粒度：禁用这一行会禁用整个套组，插件列表里也只显示一项而不是七项。

## 功能

| 模块 | 作用 |
| --- | --- |
| `plugin/env` | 把检测到的系统与工具链、用户写的本机说明放进运行时上下文，带设置页。提供 `skadiEnv` 服务。 |
| `plugin/track` | 任务框架、台账、inbox 和欠账提醒。注册 `frame_update`、`ledger_update`，提供 `skadiTrack` 服务。 |
| `plugin/context` | 每条用户消息选一张工作类型卡，作为运行时上下文发送。 |
| `plugin/discover` | 不常用的工具不随请求发送，注册 `tool_load` 按需加载。按每个代理自己的工具视图计算，预设在自己作用域里注册的工具（`skadi`、`skadi-ptc`）也能隐藏；PTC 根下同样作用于程序可调用的绑定。 |
| `plugin/council` | 长的子代理回报落盘，向下传递已拍板的决定，限制同时派发的数量。 |
| `plugin/guard` | 拒绝写入内容里的本机私有信息和对话经过。 |
| `plugin/voice` | 用口癖词表检查最终回复，硬命中时要求重说一次。 |

### 预设范围

套组只作用于用匹配的代理预设组合出来的代理，默认是 `skadi*`，即 [dsh-skadi-presets](https://github.com/citydirector/dsh-skadi-presets) 里的 `skadi` 和 `skadi-ptc`。在其他会话里（包括官方的 `chat`、`standard`、`ptc` 预设），套组的工具（`frame_update`、`ledger_update`、`tool_load`）会被隐藏，调用也会被拒绝；提示词片段和运行时上下文不输出内容；各个监听器（提醒、guard、voice 重写、discover 的工具遮罩）原样放行；也不会创建 `.skadi/` 目录。子代理沿用派生它的代理的预设。实现见 `plugin/scope.mjs`。

模块按依赖顺序挂载：先 `env` 和 `track`，后面模块通过 `ctx.get()` 读取的服务就已存在。注入的服务缺失时，模块会等待而不是报错；profile 里没有工具或系统提示词时，套组仍能加载。

`tool_load`、`frame_update`、`ledger_update` 声明了 `environment: 'independent'`：它们只改 DSH 主机上本插件的状态，所以 `dsh-tool-environment` 选中远程主机时仍可调用，不会以 `ENVIRONMENT_UNSUPPORTED` 失败。

## 安装

从本仓库安装到你使用的 profile（`desktop`、`web` 等）：

```sh
dsh plugin --profile desktop add github:citydirector/dsh-skadi#v0.4.0
```

然后重载 DSH。bundle 补丁只插入 `skadi` 这一行；包本身不是插件，所以没有直接叫 `dsh-skadi` 的行。

安装后**用 `skadi` 或 `skadi-ptc` 预设**新建会话，确认：

- `frame_update`、`ledger_update`、`tool_load` 可用；
- 运行时上下文里有本机环境和工作类型卡；
- 设置 → 本机环境显示检测结果，并能编辑说明。

## 配置

Loader entry 的 id 是 `skadi`。`env` 的字段放在顶层，因为它的设置页按名字读取这些字段；其余模块各占一组：

```yaml
- id: skadi
  config:
    notes: '模型放在 D:\models'      # env
    cooldownMs: 600000              # env
    track:
      minTodos: 2
    voice:
      rewriteOnHard: false
```

顶层还有两个字段决定套组在哪里生效：

| 字段 | 默认值 | 含义 |
| --- | --- | --- |
| `presets` | `["skadi*"]` | 套组生效的代理预设：写完整 id，或以 `*` 结尾的前缀。`["*"]` 表示所有预设。 |
| `presetless` | `false` | 没有代理预设的代理（例如没有预设名单的 headless 运行）也生效。 |

```yaml
- id: skadi
  config:
    presets: ['skadi*', 'my-preset']   # 加上你自己的预设
    presetless: true                   # 没有预设的 headless 运行
```

`track.quietReminders`（默认 `true`）让 skadi-track 默认安静：提醒拆成带 key 的条目（`owed:<类型>`、`inbox:<id>`），只有新增或内容变了的条目才再次推送，条目消失不打扰。锚点块只在字段变化时重推，压缩后必推一次。结束前的拉回仍只一次，并列出全部欠账。设为 `false` 则每次变化整组重推。

> **0.4.0 的行为变化：** 之前的版本对 profile 里的所有会话生效。套组的工具和提醒会进入官方 `chat`、`standard`、`ptc` 会话，在 `standard` 里 discover 遮罩还会藏掉 10 个官方工具（`workflow`、`subagent_fork`、`schedule_*` 等）。想恢复旧行为，设置 `presets: ['*']` 和 `presetless: true`。

每个模块只保留一份自己的 schema：套组展开 `Env.Config`，嵌套其余六个，模块新增字段时这里不用再改。套组只校验一次完整配置；`env` 直接接收解析后的配置，不再经过自己的 `Config`，因为它的 volatile `notes` 字段是一个引用对象，不是普通字符串。

## 测试

```sh
pnpm install
pnpm test
```

测试覆盖各模块的纯逻辑部分：选卡、口癖匹配、产出卫生检测、台账渲染，以及服务的读取和追加路径。需要启动 shell 或 git 的测试要求环境允许创建子进程，否则会以 `EPERM` 失败。

测试脚本使用 `--test-isolation=none`。Node 22 不认这个参数（只有 `--experimental-test-isolation`），请在 Node 24 上运行，这也是 DSH 要求的版本。

## 目录

- `plugin/index.mjs`：组合入口，定义 `Config` 和挂载顺序。
- `plugin/scope.mjs`：预设范围，决定每个模块能看到哪些代理。
- `plugin/<名称>/index.mjs`：每个功能一个目录，从原来的独立包迁入。`track` 之后新增了压缩闸门的 gateway 放行和 fail-open 计数。0.3.5 起还：
  - 锚点显示博士最近一条消息（历史保留在框架里）；每条新消息只欠一次插话分类，重复投递或已分类的消息不再追问；恢复会话后的第一条新消息和平时一样登记，不会重新扫描恢复出来的历史；
  - 压缩线按路由模型的真实上下文窗口（`tokenMeter.contextPressure().contextWindow`，没有时回退到 `windowTokens`）计算，没有真正欠账时不提醒；
  - 结束时只在明确的整体完成或交付声明、或“完成”和未完成里程碑的编号或名称同时出现时拉回；
  - inbox 只收真实问题：计数为 0 的摘要（`FAIL 0`）、git 换行符提示、测试名里的 FAIL、解释性文字里的“绕过”“顺带”都不再进入；测试失败只从测试框架的状态和摘要行判断（TAP `not ok`、`# fail N`、`FAIL <文件>`、`N failed` 等）。
- `plugin/env/client.js`：`env` 的浏览器端；工厂 id 等于包名，注册在 `skadi` 配置命名空间下。
- `locale/<语言>.json`：包的标题和描述。
- `icon.svg`：套组图标。

## 相关项目

[DSH-build](https://github.com/citydirector/DSH-build) · [Skadi 预设](https://github.com/citydirector/dsh-skadi-presets) · [PowerShell 插件](https://github.com/citydirector/dsh-pwsh-plugin) · [远程访问](https://github.com/citydirector/dsh-remote-access-proxy) · [DeepInfra 代理](https://github.com/citydirector/deepinfra-fusion-proxy) · [循环救援](https://github.com/citydirector/dsh-loop-rescue) · [UI Locate](https://github.com/citydirector/ui-locate-mcp) · [会话管理](https://github.com/citydirector/dsh-session-manager)

## 许可证

[Apache License 2.0](LICENSE)，另见 [NOTICE](NOTICE)。改用 Apache 之前的版本和提交仍可按 MIT 协议使用。`plugin/voice/wordlist.json` 的口癖词表来自 [dsh-yubagu](https://github.com/ericenyan/dsh-yubagu)（MIT），其许可证保留在 `plugin/voice/LICENSE-dsh-yubagu`。
