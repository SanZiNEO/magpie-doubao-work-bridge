# 最小工具契约

日期：2026-11-25

只保留 5 个工具。工具返回只包含豆包会话和消息，不返回桥接内部状态。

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
{ "project_id": "可选", "limit": 20 }
```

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

输入：

```json
{ "conversation_id": "384...", "limit": 20 }
```

返回：

```json
{
  "ok": true,
  "messages": [
    { "message_id": "630...", "role": "user", "text": "请只输出：FINAL_OK", "at": "..." },
    {
      "message_id": "630...",
      "role": "assistant",
      "text": "FINAL_OK",
      "steps": [
        { "kind": "tool", "title": "输出指定内容", "text": "FINAL_OK" }
      ],
      "at": "..."
    }
  ]
}
```

- `text` 只放最终正文；思考链不返回。
- `steps` 放工具调用、文件操作、链接、任务卡、等待输入等中间步骤。
- 没有 `raw`、`ext`、`content_hash`、`event_key`。

## 4. message_send

输入：

```json
{
  "conversation_id": "可选；不传就新建会话",
  "project_id": "可选",
  "workspace": "可选",
  "message": "要发送的完整任务书",
  "model": "可选，默认 deepseek-v4.1-flash",
  "effort": "可选"
}
```

返回：

```json
{ "ok": true, "conversation_id": "384...", "message_id": "630...", "status": "sent" }
```

发送后立即返回，不等回复。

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
