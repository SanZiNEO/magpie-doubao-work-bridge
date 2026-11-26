# 最小工具契约

日期：2026-11-25

只暴露 6 个工具。工具返回只包含豆包会话、消息和模型，不返回桥接内部状态。

## 1. project_ensure

输入：

```json
{ "workspace": "E:\\repo", "name": "可选" }
```

返回：

```json
{ "ok": true, "project_id": "384...", "name": "s2api", "workspace": "E:\\repo" }
```

## 2. conversation_list

输入：

```json
{ "project_id": "可选", "workspace": "可选", "limit": 20 }
```

`workspace` 与 `project_id` 不能同时传。按工作区查询只读匹配项目，不创建项目；没有匹配时返回空列表。

返回：

```json
{
  "ok": true,
  "conversations": [
    {
      "conversation_id": "384...",
      "title": "会话标题",
      "project_id": "384...",
      "updated_at": "2026-11-25T15:06:34Z",
      "last_message": { "role": "assistant", "text": "APPEND_OK", "at": "..." }
    }
  ]
}
```

## 3. conversation_messages

### 概览

输入：

```json
{
  "conversation_id": "384...",
  "from_turn": "可选",
  "to_turn": "可选",
  "limit": 20
}
```

返回：

```json
{
  "ok": true,
  "turns": [
    {
      "turn": 1,
      "message_preview": "整理训练需求",
      "reply_preview": "已整理硬件、输入和输出规格…",
      "reply_count": 1,
      "at": "...",
      "status": "completed"
    }
  ],
  "total_turns": 3,
  "from_turn": 1,
  "to_turn": 3,
  "has_more_before": false,
  "has_more_after": false
}
```

- `message_preview` / `reply_preview` 各取前 200 个字符，超出在末尾加 `…`。
- 同一轮多条回复按顺序用空行合并成一份预览；没有回复时为空字符串。

### 指定一轮

输入：

```json
{ "conversation_id": "384...", "turn": 2 }
```

返回：

```json
{
  "ok": true,
  "conversation_id": "384...",
  "turn": 2,
  "status": "completed",
  "message": { "message_id": "630...", "role": "user", "text": "完整原文", "steps": [], "at": "..." },
  "replies": [
    {
      "message_id": "630...",
      "role": "assistant",
      "text": "完整回复",
      "steps": [{ "kind": "tool", "title": "输出指定内容", "text": "FINAL_OK" }],
      "at": "..."
    }
  ]
}
```

- 详情不裁剪正文，保留段落、换行和可见中间步骤。
- 轮号不存在时返回 `turn_not_found`。

## 4. message_send

输入：

```json
{
  "conversation_id": "可选；不传就新建会话",
  "project_id": "可选",
  "workspace": "新建任务时必填；已存在的工作区绝对路径",
  "message": "要发送的完整任务书",
  "model": "可选，默认 deepseek-v4.1-flash",
  "effort": "可选"
}
```

返回：

```json
{ "ok": true, "conversation_id": "384...", "message_id": "630...", "status": "sent" }
```

- 新建会话缺少工作区时返回 `workspace_required`。
- 发送后立即返回，不等回复；确认超时返回 `send_uncertain`。

## 5. message_status

输入：

```json
{ "conversation_id": "384...", "after_message_id": "可选" }
```

返回：

```json
{ "ok": true, "status": "running", "message": null }
```

或：

```json
{
  "ok": true,
  "status": "completed",
  "message": {
    "message_id": "630...",
    "role": "assistant",
    "text": "FINAL_OK",
    "steps": [],
    "at": "..."
  }
}
```

`message` 最多一条，就是最新 assistant message。`after_message_id` 用来避免重复返回同一条。

## 6. model_list

输入：

```json
{ "refresh": false }
```

返回：

```json
{
  "ok": true,
  "default_model": "deepseek-v4.1-flash",
  "default_effort": "max",
  "models": [
    {
      "id": "deepseek-v4.1-flash",
      "name": "DeepSeek V4.1 Flash",
      "efforts": ["low", "medium", "high", "xhigh", "max"],
      "default_effort": "max",
      "context": 300000,
      "recommended": true,
      "rate": 0.01,
      "free": false,
      "rate_text": "限时优惠 0.01x"
    }
  ]
}
```

- 不返回 `key`、`extraParams` 等发送内部字段。
- 默认模型的 `default_effort` 与 `message_send` 省略强度时的实际值一致。

## 明确不返回

- `dispatch`
- `remote`
- `observation`
- `local`
- `last_evidence`
- `raw`
- `ext`
- `event_key`
- `content_hash`
- `revision`
- `supersedes_seq`
- `collector`
- `queue_position`
- `send_state`
- `turn_index`
- `pending_append`
