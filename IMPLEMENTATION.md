# 豆包工作外包插件实现指引

## 目标

- Agent 查询豆包工作的模型和推理强度，选定会话或新建会话后派发任务。
- 用户在 Magpie 的 **用量 → 概览** 查看发任务所用账号的额度。插件按单个豆包工作账号设计。
- 插件在 Magpie 注册空的模型目录。任务模型由外包工具选择。

## 1. 选择工作区和会话

### 新建任务

- 把 agent 本次任务使用的工作区绝对路径传给 `message_send.workspace`。使用独立 Git worktree 时，传该 worktree 的实际路径。
- 如果拿不到可用的工作区，派发工具应返回提示，让 agent 先创建任务工作区，再带上已存在的目录路径发送。
- 插件按工作区路径和设备查找豆包项目。匹配到就复用，否则创建并回读确认。 [当前发送实现](src/conversations.mjs#L920)

### 查找会话和续聊

- 一个工作区可以有多个豆包工作会话。给 `conversation_list` 增加按 `workspace` 查询的能力，沿用现有的 `project_id` 查询。按工作区查询时，只读匹配对应项目，再列出候选会话。 [项目匹配](src/projects.mjs#L474) · [会话列表](src/conversations.mjs#L808)
- 需要判断任务是否接续时，先查会话列表。通过会话标题、最近活动和必要的轮次预览，判断任务应新建会话还是继续其中一条。
- 新建时省略 `conversation_id`。只有明确选中某条已有会话时，才把该会话的 `conversation_id` 传给 `message_send`。

### Magpie Library 指令

> 外包给豆包工作前，先查看可用模型及其推理强度。用户未指定模型时，优先选可用的 DeepSeek V4.1 Flash。选用该模型且用户未指定强度时，目录支持 `max` 就显式传入 `effort: "max"`。新建任务时，把本次任务工作区的绝对路径填入 `message_send.workspace`。如果没有可用工作区，先创建。使用独立 Git worktree 时填该 worktree 的路径。需要查找已有会话时，按工作区查询并确认接续对象，再传入选中的会话 ID。

Magpie 通用工具插件的 `ctx.directory` 和 `ctx.worktree` 来自宿主初始化。插件侧自动获取工作区需要 Magpie 传入每次工具调用对应的路径。当前由 agent 填写 `workspace`。 [Magpie 插件工具文档](https://github.com/yetone/magpie/blob/main/docs/subsystems/plugin-tools.md)

## 2. 接入原生用量卡

1. 复用参考项目的登录方法、账号会话和 `auth.usage` 查询逻辑。 [参考项目的登录与额度查询](https://github.com/miaocell/magpie-doubao-work-auth/blob/main/index.mjs)
2. Magpie 刷新卡片时调用 `auth.usage(getAuth)`。通过 `getAuth()` 取得该卡片绑定的账号，再查询它的豆包工作额度。 [Magpie 用量卡实现](https://github.com/yetone/magpie/blob/v0.1.4264/internal/provider/plugin_usage.go#L72-L106)
3. 确保模型查询、任务派发和额度卡共用同一个豆包工作账号。现有会话工厂从本地保管库或桌面客户端读取登录数据，接入时需要和 Magpie 登录所用的账号对齐。 [当前会话工厂](src/session.mjs#L82)
4. 登录后在 **用量 → 概览** 查看额度。Magpie 负责渲染卡片和管理刷新。

### 额度返回字段

按参考项目的格式返回 `plan`、`user` 和 `windows`。每个窗口使用豆包工作返回的额度数据。 [额度转换](https://github.com/miaocell/magpie-doubao-work-auth/blob/main/lib/quota.mjs)

| `windows` 字段 | 含义 |
| --- | --- |
| `used` | 已用百分比 |
| `amount` | 已用量 |
| `limit` | 总量 |
| `unit` | 额度单位 |
| `resetsAt` 或 `runsOutAt` | 重置时间或到期时间 |

## 3. 留空 Magpie 模型目录，提供派发模型查询

### Magpie 模型目录

- 为登录与额度卡配置独立的 Magpie 供应商 ID。示例使用 `doubao-work-bridge`，`auth.provider` 与 `config.provider` 的键保持一致。
- 将 `models` 设为 `{}`，并省略 `provider.models` 钩子。 [Magpie 模型目录实现](https://github.com/yetone/magpie/blob/v0.1.4264/internal/provider/plugins.go#L363-L373)

### 插件入口示例

`loginMethods` 和 `readQuota` 分别对应参考项目的登录方法和 `auth.usage` 实现。

```js
export default function DoubaoWorkBridge(input = {}) {
  const providerId = "doubao-work-bridge"
  return {
    tool: createMinTools(input ?? {}),
    config(cfg) {
      cfg.provider ??= {}
      cfg.provider[providerId] = { name: "豆包工作外包", models: {} }
    },
    auth: {
      provider: providerId,
      methods: loginMethods,
      usage: readQuota,
    },
  }
}
```

### 豆包工作模型查询

- 新增只读工具，暂名 `model_list`。从派发账号的豆包工作模型目录获取可用模型，返回 `message_send` 可用的模型 ID、显示名、支持的推理强度和各模型的默认强度。目录提供倍率或免费标记时一并展示。 [账号模型目录](src/vendor/auth/lib/session.mjs#L359)
- Agent 派发前先查看模型列表及各模型的强度。用户指定模型时优先使用指定模型。用户未指定且列表中可用时，优先选 `deepseek-v4.1-flash`。当前参考倍率为 `0.01x`，是否免费以账号模型目录为准。 [模型配置](src/body.mjs#L63)
- 选用 `deepseek-v4.1-flash` 时，如果用户未指定推理强度且目录支持 `max`，Agent 默认用 `max` 并显式传入 `effort: "max"`。用户指定的可用强度优先。
- 选定的模型和推理强度通过 `message_send.model` 和 `message_send.effort` 传入。模型查询工具与发送时的参数校验使用同一套模型数据。 [发送工具参数](src/min-tools.mjs#L79) · [模型解析](src/body.mjs#L296)

## 4. 确认任务送达

- 收到豆包工作与本次请求匹配的 `SSE_ACK` 后，`message_send` 返回 `conversation_id` 和 `message_id`，发送流程到此结束。 [现有回执校验](src/conversations.mjs#L604)
- 确认超时时返回 `send_uncertain`，表示送达结果待确认。
- 保留 `message_status`，供需要时单独查询会话的最新回复状态和内容。

## 5. 按轮预览和读取全文

- 每发出一条消息就开始一轮。右侧是该条发出的消息，左侧是豆包工作归属于这条消息的全部回复。
- 从会话的第一条发出消息开始编号。按会话顺序展示，追加消息时已有轮次沿用原编号。

### 概览

- `conversation_messages({ conversation_id })` 按轮返回 `turn`、`message_preview` 和 `reply_preview`。
- 发出内容和回复各取前 200 个字符作为预览，长度暂定，超出时在末尾加 `…`。同一轮有多条回复时，按会话顺序合成一份回复预览。尚未收到回复时，回复预览为空。

| 轮次 | 发出消息预览 | 回复预览 |
| --- | --- | --- |
| 1 | 整理训练需求 | 已整理硬件、输入和输出规格… |
| 2 | 说明参考链接 | 链接来自上传的对话记录 |
| 3 | 补充训练数据要求 | 需要准备原图和像素画配对… |

### 指定一轮

- `conversation_messages({ conversation_id, turn: 2 })` 返回第 2 轮。`message` 包含发出的完整原文，`replies` 按顺序包含该轮收到的每条完整回复。
- 详情保留正文的段落和换行。根据豆包工作的正文块还原完整回复，并随回复返回可见的中间步骤全文。预览的长度上限只用于概览。 [历史消息截断](src/min-tools.mjs#L189) · [正文块解析](src/conversations.mjs#L324)

### 长会话

- 概览可以按轮分批查询，每批使用会话里的原轮号。也可以在一份概览里给首尾轮更长的双方预览，给中间轮较短的预览。
- 任一轮都能按同一个轮号回查。当前代码只请求最近 100 条消息，实现时需验证怎样取到更早的历史，再确定概览的批次和范围参数。 [历史读取](src/conversations.mjs#L770)

## 6. 现有工具调整

| 工具 | 用途和调整 |
| --- | --- |
| `project_ensure` | 根据工作区确认或创建豆包项目 |
| `conversation_list` | 列出候选会话，补充按工作区查询 |
| `conversation_messages` | 按轮返回双方预览，指定轮号读取该轮双方全文 |
| `message_send` | 新建或续聊，按选定的模型和强度发送，收到回执即返回 |
| `message_status` | 按需查询会话最新回复的状态和内容 |

在这五个工具的基础上新增模型查询工具。

## 实现前待定

- Agent 需要新建工作区时，目录建在哪个根路径下，如何命名。
- 明确选中已有会话后，如果会话关联的工作区和本次任务目录不同，要如何处理。
- 模型目录读不到、默认模型不可用或指定参数不可用时，工具应返回哪些信息供重新选择。
- 长会话的默认概览方式、每批轮数和首尾与中间的预览长度。

## 验收条件

- [ ] 登录后，Magpie 的 **用量 → 概览** 出现豆包工作原生额度卡，手动刷新能读到发任务所用账号的额度。
- [ ] Magpie 模型选择器中该插件的可选模型数为零。
- [ ] 模型查询能列出派发账号可用的模型及各自的推理强度。
- [ ] 用户未指定模型和强度，且目录提供 `deepseek-v4.1-flash` 的 `max` 档时，派发参数包含 `model: "deepseek-v4.1-flash"` 和 `effort: "max"`。用户指定的可用模型和强度按指定值发送。
- [ ] 新任务缺少工作区时，工具提示 agent 创建目录。传入已存在的 worktree 绝对路径、`model` 和 `effort` 后，任务出现在对应项目中，收到回执后返回会话 ID 和消息 ID。
- [ ] 同一工作区有多个会话时，能按工作区查出候选。新建任务会开新会话，指定已有会话时消息进入选中的会话。
- [ ] 在同一会话发出三条消息后，概览依次显示第 1 至第 3 轮。核对每轮的发出和回复预览，以及长内容的省略号。
- [ ] 指定第 2 轮后，返回该轮发出的完整消息和收到的全部完整回复。用一条超过 500 字符的报告验证全文读取。
- [ ] 在超过当前历史窗口的长会话中验证早期轮次可查，且翻批或追加消息后同一轮仍能按原编号读取。
- [ ] 五个现有工具都可调用，`message_status` 可在发送流程之外按需查询。
