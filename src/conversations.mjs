import os from "node:os"
import { randomUUID } from "node:crypto"
import { DEFAULT_MODEL, buildTaskBody, resolveTaskModel } from "./body.mjs"
import { ensureProject } from "./projects.mjs"

const IM_CONTENT_TYPE = "application/json; encoding=utf-8"
const IM_TIMEOUT_MS = 15_000
const ACK_TIMEOUT_MS = 30_000
const READ_MESSAGE_LIMIT = 100
const DEFAULT_CONVERSATION_LIMIT = 20
const MAX_CONVERSATION_LIMIT = 100
const MAX_PAGES = 100
const LAST_MESSAGE_PREVIEW = 160

const BODY_BLOCK_KEYS = new Set(["text_block", "markdown_block", "code_block"])
const STEP_BLOCK_KINDS = new Map([
  ["complex_task_block", "task"],
  ["task_card_block", "task"],
  ["interaction_ask_block", "interaction"],
  ["quick_reply_block", "quick_reply"],
  ["file_operation_block", "file"],
  ["file_block", "file"],
  ["local_file_block", "file"],
  ["artifact_code_file_block", "file"],
  ["generic_tool_block", "tool"],
  ["mcp_tool_block", "tool"],
  ["tool_card_block", "tool"],
  ["tool_call_block", "tool"],
  ["tool_result_block", "tool"],
  ["link_reader_block", "link"],
  ["link_block", "link"],
  ["elapsed_block", "step"],
  ["step_block", "step"],
  ["progress_block", "step"],
  ["artifact_block", "artifact"],
  ["attachment_block", "artifact"],
  ["creation_block", "artifact"],
])

const STEP_TITLES = {
  file: "文件操作",
  tool: "工具调用",
  link: "链接",
  step: "步骤",
  task: "子任务",
  interaction: "等待输入",
  quick_reply: "等待选择",
  artifact: "产物",
  block: "中间步骤",
}

class ConversationError extends Error {
  constructor(code, message, extra = {}) {
    super(message)
    this.name = "ConversationError"
    this.code = String(code || "conversation_error")
    Object.assign(this, extra)
  }
}

function errorOf(code, message, extra = {}) {
  return new ConversationError(code, message, extra)
}

function sendUncertain(message, extra = {}) {
  return errorOf("send_uncertain", message, { retryable: false, ...extra })
}

function parseMaybeJson(value) {
  if (typeof value !== "string") return value
  const text = value.trim()
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function parseObject(value) {
  const parsed = parseMaybeJson(value)
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {}
}

function meaningful(value) {
  if (value === null || value === undefined || value === "") return false
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === "object") return Object.keys(value).length > 0
  return true
}

function trueValue(value) {
  if (value === true || value === 1) return true
  return typeof value === "string" && ["1", "true"].includes(value.trim().toLowerCase())
}

function numberOrNull(value) {
  if (value === null || value === undefined || value === "") return null
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

function hasErrorDetails(value) {
  if (!value) return false
  if (typeof value === "string") return Boolean(value.trim())
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === "object") return Object.keys(value).length > 0
  return true
}

function isoTime(value) {
  if (value === null || value === undefined || value === "") return ""
  if (typeof value === "number" || /^-?\d+(?:\.\d+)?$/.test(String(value))) {
    let number = Number(value)
    if (!Number.isFinite(number)) return ""
    if (Math.abs(number) < 100_000_000_000) number *= 1000
    const date = new Date(number)
    return Number.isNaN(date.getTime()) ? "" : date.toISOString()
  }
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString()
}

function contentOf(block) {
  const parsed = parseMaybeJson(block?.content)
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {}
}

function contentKeys(block) {
  const content = contentOf(block)
  return Object.entries(content)
    .filter(([, value]) => meaningful(value))
    .map(([key]) => key.toLowerCase())
}

function blockType(block) {
  return numberOrNull(block?.block_type ?? block?.type ?? block?.content_block_type)
}

function textBlock(text) {
  return {
    block_type: 10000,
    parent_id: "",
    content: { text_block: { text: String(text ?? "") } },
  }
}

function blocksOf(message) {
  for (const value of [message?.content_blocks_v2, message?.content_block, message?.content_blocks]) {
    if (Array.isArray(value) && value.length) return value
  }

  const parsed = parseMaybeJson(message?.content)
  if (Array.isArray(parsed)) return parsed
  if (typeof parsed === "string" && parsed.trim()) return [textBlock(parsed)]
  if (parsed && typeof parsed === "object") {
    if (Array.isArray(parsed.blocks)) return parsed.blocks
    if (typeof parsed.text === "string") return [textBlock(parsed.text)]
    if (parsed.block_type !== undefined || parsed.content !== undefined) return [parsed]
  }
  if (typeof message?.content === "string" && message.content.trim()) {
    return [textBlock(message.content)]
  }
  if (typeof message?.text === "string" && message.text.trim()) {
    return [textBlock(message.text)]
  }
  return []
}

function blockText(block) {
  const content = contentOf(block)
  const candidates = [
    block?.text,
    content.text,
    content.text_block?.text,
    content.markdown_block?.text,
    content.code_block?.text,
    content.thinking_block?.text,
    content.thinking_block?.content,
    content.reasoning_block?.text,
    block?.thinking,
    block?.reasoning,
    block?.content_block?.text,
    block?.content_block?.content,
  ]
  for (const value of candidates) {
    if (typeof value === "string" && value.length) return value
  }
  return ""
}

function isTopLevel(block) {
  const parent = block?.parent_id
  return parent === undefined || parent === null || parent === "" || String(parent) === "0"
}

function directThinking(block) {
  if (blockType(block) === 10040) return true
  const keys = contentKeys(block)
  const thinking = keys.some((key) => key === "thinking_block" || key === "reasoning_block")
  const body = keys.some((key) => BODY_BLOCK_KEYS.has(key))
  if (thinking && !body) return true
  return (
    (typeof block?.thinking === "string" && Boolean(block.thinking.trim())) ||
    (typeof block?.reasoning === "string" && Boolean(block.reasoning.trim()))
  )
}

function thinkingIds(blocks) {
  const ids = new Set()
  for (const block of blocks) {
    if (!directThinking(block)) continue
    const id = String(block?.block_id || block?.id || "")
    if (id) ids.add(id)
  }
  for (let pass = 0; pass < blocks.length; pass++) {
    let changed = false
    for (const block of blocks) {
      const id = String(block?.block_id || block?.id || "")
      const parent = String(block?.parent_id || "")
      if (id && parent && ids.has(parent) && !ids.has(id)) {
        ids.add(id)
        changed = true
      }
    }
    if (!changed) break
  }
  return ids
}

function isThinkingBlock(block, ids, byId) {
  const id = String(block?.block_id || block?.id || "")
  if (id && ids.has(id)) return true
  if (directThinking(block)) return true
  let parent = String(block?.parent_id || "")
  const seen = new Set()
  while (parent && !seen.has(parent)) {
    if (ids.has(parent)) return true
    seen.add(parent)
    parent = String(byId.get(parent)?.parent_id || "")
  }
  return false
}

function stepKind(block) {
  const keys = contentKeys(block)
  for (const [key, kind] of STEP_BLOCK_KINDS) {
    if (keys.includes(key)) return kind
  }
  const type = blockType(block)
  if (type === 10019) return "file"
  if (type === 10024) return "tool"
  if (type === 10006) return "link"
  if (type === 10091) return "step"
  return "block"
}

function isBodyTextBlock(block) {
  const type = blockType(block)
  const keys = contentKeys(block)
  if ([10019, 10024, 10006, 10091].includes(type)) return false
  if (keys.some((key) => STEP_BLOCK_KINDS.has(key))) return false
  if (keys.some((key) => BODY_BLOCK_KEYS.has(key))) return true
  if (keys.length) return false
  return type === 10000 || Boolean(blockText(block))
}

function stepPayload(block) {
  const content = contentOf(block)
  const key = contentKeys(block).find((item) => STEP_BLOCK_KINDS.has(item))
  if (key) {
    const match = Object.entries(content).find(([name]) => name.toLowerCase() === key)
    if (match) return match[1]
  }
  return meaningful(content) ? content : block
}

function firstString(value, keys, depth = 0, seen = new Set()) {
  if (depth > 5) return ""
  if (typeof value === "string") return value.trim()
  if (typeof value === "number" || typeof value === "boolean") return String(value)
  if (!value || typeof value !== "object" || seen.has(value)) return ""
  seen.add(value)

  if (Array.isArray(value)) {
    for (const item of value) {
      const found = firstString(item, keys, depth + 1, seen)
      if (found) return found
    }
    return ""
  }

  const entries = Object.entries(value)
  for (const key of keys) {
    const found = entries.find(([name]) => name.toLowerCase() === key.toLowerCase())
    if (!found) continue
    const text = firstString(found[1], keys, depth + 1, seen)
    if (text) return text
  }
  for (const [name, item] of entries) {
    if (/icon|image|avatar|token|secret|fingerprint/i.test(name)) continue
    const text = firstString(item, keys, depth + 1, seen)
    if (text) return text
  }
  return ""
}

function stepTitle(block, kind) {
  const title = firstString(
    stepPayload(block),
    ["title", "name", "tool_name", "label", "operation", "command", "path", "file_path", "url", "query", "description", "summary"],
  )
  return title || STEP_TITLES[kind] || STEP_TITLES.block
}

function stepText(block, kind) {
  const text = firstString(
    stepPayload(block),
    ["text", "output", "result", "content", "message", "detail", "description", "summary", "question", "prompt", "url", "path", "command", "query", "title", "name", "label"],
  )
  return text || blockText(block) || STEP_TITLES[kind] || ""
}

function messageContent(message) {
  const blocks = blocksOf(message)
  const ids = thinkingIds(blocks)
  const byId = new Map(blocks.map((block) => [String(block?.block_id || block?.id || ""), block]))
  const texts = []
  const steps = []
  const seenSteps = new Set()

  for (const block of blocks) {
    if (!block || typeof block !== "object") continue
    if (isThinkingBlock(block, ids, byId)) continue
    if (isBodyTextBlock(block)) {
      if (!isTopLevel(block)) continue
      const text = blockText(block)
      if (text.trim()) texts.push(text)
      continue
    }
    if (!meaningful(contentOf(block)) && !blockText(block)) continue

    const kind = stepKind(block)
    const title = stepTitle(block, kind)
    const text = stepText(block, kind)
    const key = `${String(block?.block_id || block?.id || "")}|${kind}|${title}|${text}`
    if (seenSteps.has(key)) continue
    seenSteps.add(key)
    steps.push({ kind, title, text })
  }

  return { text: texts.at(-1) || "", steps }
}

function roleOf(message) {
  const role = String(message?.role || "").trim().toLowerCase()
  if (["user", "assistant", "system"].includes(role)) return role
  if (String(message?.user_type) === "1") return "user"
  if (String(message?.user_type) === "2") return "assistant"
  return "assistant"
}

function normalizeMessage(message) {
  const content = messageContent(message)
  const ext = parseObject(message?.ext)
  return {
    message_id: String(message?.message_id || message?.unique_id || ""),
    role: roleOf(message),
    text: content.text,
    steps: content.steps,
    at: isoTime(message?.update_time ?? message?.create_time ?? ext.update_time ?? ext.create_time),
  }
}

function messageOrder(message) {
  const value = message?.index_in_conv ?? message?.index_in_thread ?? 0
  try {
    return BigInt(String(value || 0))
  } catch {
    return 0n
  }
}

function sortMessages(messages) {
  return [...(Array.isArray(messages) ? messages : [])].sort((left, right) => {
    const a = messageOrder(left)
    const b = messageOrder(right)
    return a < b ? -1 : a > b ? 1 : 0
  })
}

function projectIdOf(conversation) {
  return String(
    conversation?.project_reference?.project_id ??
    conversation?.project_reference?.projectId ??
    conversation?.project_id ??
    parseObject(conversation?.conv_extra).project_id ??
    "",
  )
}

function clip(value, limit) {
  const text = String(value ?? "")
  return text.length > limit ? `${text.slice(0, Math.max(0, limit - 1))}…` : text
}

function titleOf(conversation) {
  return String(
    conversation?.name ??
    conversation?.title ??
    parseObject(conversation?.conv_extra).title ??
    "",
  )
}

function conversationMessages(conversation, cell) {
  if (Array.isArray(conversation?.messages)) return sortMessages(conversation.messages)
  if (Array.isArray(cell?.messages)) return sortMessages(cell.messages)
  if (cell?.message && typeof cell.message === "object") return [cell.message]
  if (cell?.last_message && typeof cell.last_message === "object") return [cell.last_message]
  if (conversation?.last_message && typeof conversation.last_message === "object") {
    return [conversation.last_message]
  }
  return []
}

function normalizeLimit(value) {
  const number = Math.floor(Number(value))
  if (!Number.isFinite(number) || number <= 0) return DEFAULT_CONVERSATION_LIMIT
  return Math.min(number, MAX_CONVERSATION_LIMIT)
}

async function ready(session, signal) {
  if (!session) {
    throw errorOf("session_not_ready", "没有可用的豆包会话。", { retryable: false })
  }
  if (typeof session.ready === "function") await session.ready(signal)
}

function combineSignal(signal, timeoutMs) {
  if (!timeoutMs) return signal
  const timeout = AbortSignal.timeout(timeoutMs)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

function shortMessage(value) {
  const text = String(value?.message ?? value ?? "unknown error")
  return text.length > 300 ? `${text.slice(0, 300)}...` : text
}

function imFailure(error, pathname) {
  if (error instanceof ConversationError) return error
  if (error?.name === "AbortError") return error
  if (error?.status === 401 || error?.status === 403 || error?.signIn) {
    return errorOf("login_required", `读取豆包 ${pathname} 需要重新登录。`, {
      retryable: false,
      http_status: error?.status ?? null,
      cause: error,
    })
  }
  return errorOf(
    error?.code || "im_request_failed",
    `读取豆包 ${pathname} 失败：${shortMessage(error)}`,
    { retryable: true, path: pathname, cause: error },
  )
}

async function imRequest(session, pathname, cmd, key, body, { signal, timeoutMs = IM_TIMEOUT_MS } = {}) {
  let response
  try {
    response = await session.request(
      pathname,
      {
        cmd,
        sequence_id: randomUUID(),
        channel: 2,
        version: "1",
        uplink_body: { [key]: body },
      },
      combineSignal(signal, timeoutMs),
      {},
      { "Content-Type": IM_CONTENT_TYPE },
    )
  } catch (error) {
    throw imFailure(error, pathname)
  }

  if (response?.ok === false) {
    const status = Number(response.status || 0)
    if (status === 401 || status === 403) {
      throw errorOf("login_required", `读取豆包 ${pathname} 需要重新登录（HTTP ${status}）。`, {
        retryable: false,
        path: pathname,
        http_status: status,
      })
    }
    throw errorOf("im_request_failed", `读取豆包 ${pathname} 失败（HTTP ${status}）。`, {
      retryable: true,
      path: pathname,
      http_status: status,
    })
  }

  let result
  try {
    result = typeof response?.json === "function" ? await response.json() : response
  } catch (error) {
    throw errorOf("im_invalid_response", `豆包 ${pathname} 返回的不是 JSON。`, {
      retryable: true,
      path: pathname,
      cause: error,
    })
  }

  const statusCode = result?.status_code ?? result?.data?.status_code
  if (statusCode !== undefined && statusCode !== null && Number(statusCode) !== 0) {
    const numeric = Number(statusCode)
    if (numeric === 401 || numeric === 403) {
      throw errorOf("login_required", `豆包 ${pathname} 需要重新登录。`, {
        retryable: false,
        path: pathname,
        status_code: statusCode,
      })
    }
    throw errorOf(
      "im_rejected",
      `豆包 ${pathname} 拒绝了请求：${String(result?.status_desc ?? "").slice(0, 300)}`,
      { retryable: false, path: pathname, status_code: statusCode },
    )
  }
  if (!result?.downlink_body) {
    throw errorOf("im_invalid_response", `豆包 ${pathname} 响应缺少 downlink_body。`, {
      retryable: true,
      path: pathname,
    })
  }
  return result.downlink_body
}

function nextEventEnd(buffer) {
  const lf = buffer.indexOf("\n\n")
  const crlf = buffer.indexOf("\r\n\r\n")
  const cr = buffer.indexOf("\r\r")
  let start = -1
  let end = -1
  if (crlf >= 0) {
    start = crlf
    end = crlf + 4
  }
  if (cr >= 0 && (start < 0 || cr < start)) {
    start = cr
    end = cr + 2
  }
  if (lf >= 0 && (start < 0 || lf < start)) {
    start = lf
    end = lf + 2
  }
  return start < 0 ? null : { start, end }
}

function parseSseEvent(raw) {
  if (!raw.trim()) return null
  let event = "message"
  const data = []
  for (const line of raw.split(/\r\n|\r|\n/)) {
    if (line.startsWith("event:")) event = line.slice(6).trim()
    else if (line.startsWith("data:")) data.push(line.slice(5).trim())
  }
  return { event, data: data.join("\n") }
}

function streamError(payload, event) {
  const data = payload && typeof payload === "object" ? payload : {}
  const code = data.error?.code ?? data.error_code ?? data.code
  const numeric = Number(code)
  const status = Number(data.status ?? data.http_status ?? data.error?.status ?? 0)
  const text = String(
    data.error?.message ??
    data.error_msg ??
    data.message ??
    data.error_details?.error_message ??
    event,
  )
  if (
    status === 401 ||
    status === 403 ||
    numeric === 401 ||
    numeric === 403 ||
    numeric === 710012000 ||
    numeric === 710012001
  ) {
    return errorOf("login_required", `豆包登录态已失效：${shortMessage(text)}`, {
      retryable: false,
      upstream_code: code ?? null,
    })
  }
  return errorOf("send_failed", `豆包拒绝了发送请求：${shortMessage(text)}`, {
    retryable: false,
    upstream_code: code ?? null,
    http_status: status || null,
  })
}

function ackFromData(data, expectedLocalConversationId) {
  const root = data?.ack_client_meta === undefined && data?.data?.ack_client_meta !== undefined
    ? data.data
    : data
  const meta = root?.ack_client_meta || {}
  const localConversationId = String(meta.local_conversation_id ?? "")
  if (
    expectedLocalConversationId !== undefined &&
    expectedLocalConversationId !== null &&
    localConversationId !== String(expectedLocalConversationId)
  ) {
    throw errorOf(
      "conversation_ownership_error",
      "豆包确认的 local_conversation_id 与本次请求不匹配。",
      {
        retryable: false,
        expected_local_conversation_id: String(expectedLocalConversationId),
        actual_local_conversation_id: localConversationId,
      },
    )
  }

  const conversationId = String(meta.conversation_id ?? root?.conversation_id ?? "")
  if (!/^[1-9]\d*$/.test(conversationId)) {
    throw sendUncertain("SSE_ACK 没有有效的 conversation_id。")
  }
  const messageId = String(
    root?.query_list?.[0]?.question_id ??
    root?.question_id ??
    root?.user_message_id ??
    meta.question_id ??
    meta.message_id ??
    "",
  )
  if (!messageId) throw sendUncertain("SSE_ACK 没有有效的 message_id。")
  return { conversation_id: conversationId, message_id: messageId }
}

function readAck(response, { expectedLocalConversationId, signal, timeoutMs = ACK_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false
    let acked = false
    let reader = null
    let timer = null

    const cleanup = () => {
      if (timer) clearTimeout(timer)
      timer = null
      signal?.removeEventListener?.("abort", onAbort)
    }

    const fail = (error) => {
      if (settled) return
      settled = true
      cleanup()
      try { reader?.cancel?.() } catch {}
      reject(error)
    }

    const succeed = (ack) => {
      if (settled) return
      settled = true
      cleanup()
      resolve(ack)
    }

    const onAbort = () => fail(sendUncertain("等待 SSE_ACK 被取消。"))
    if (signal?.aborted) {
      fail(sendUncertain("等待 SSE_ACK 被取消。"))
      return
    }
    signal?.addEventListener?.("abort", onAbort, { once: true })
    timer = setTimeout(() => fail(sendUncertain("等待 SSE_ACK 超时。")), Math.max(1, timeoutMs))

    ;(async () => {
      try {
        if (!response?.body?.getReader) {
          throw sendUncertain("豆包响应没有可读的事件流。")
        }
        reader = response.body.getReader()
        const decoder = new TextDecoder()
        let buffer = ""

        const handle = (raw) => {
          const event = parseSseEvent(raw)
          if (!event) return
          if (event.event === "SSE_ACK") {
            if (acked) return
            const ack = ackFromData(parseObject(event.data), expectedLocalConversationId)
            acked = true
            succeed(ack)
            return
          }
          if (event.event === "STREAM_ERROR" || event.event === "gateway-error") {
            if (acked) return
            throw streamError(parseObject(event.data), event.event)
          }
        }

        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          let cut
          while ((cut = nextEventEnd(buffer)) !== null) {
            const raw = buffer.slice(0, cut.start)
            buffer = buffer.slice(cut.end)
            handle(raw)
          }
        }
        buffer += decoder.decode()
        if (buffer.trim()) handle(buffer)
        if (!acked) fail(sendUncertain("豆包没有返回 SSE_ACK。"))
      } catch (error) {
        if (!acked) fail(error)
      }
    })().catch(() => {})
  })
}

function projectWorkspace(project, fallback = "") {
  const primary =
    project?.primary_folder ||
    (Array.isArray(project?.folders) ? project.folders.find((folder) => folder.primary) : null)
  return String(project?.workspace || primary?.path || primary?.workspace || fallback || "")
}

function deviceFor(session, project) {
  const primary =
    project?.primary_folder ||
    (Array.isArray(project?.folders) ? project.folders.find((folder) => folder.primary) : null)
  return {
    id: String(
      project?.device_id ||
      project?.device?.id ||
      primary?.deviceId ||
      primary?.device_id ||
      session?.clientInfo?.deviceId ||
      "",
    ),
    name: String(
      project?.device_name ||
      project?.device?.name ||
      primary?.deviceName ||
      primary?.device_name ||
      session?.launch?.config?.device_name ||
      session?.launch?.device_name ||
      session?.launch?.device?.name ||
      os.hostname(),
    ),
  }
}

async function resolveModel(session, model, effort, signal) {
  if (model && typeof model === "object" && model.key) return model
  let catalog = null
  if (typeof session?.models === "function") {
    try {
      catalog = await session.models(signal)
    } catch {
      catalog = null
    }
  }
  return resolveTaskModel(catalog, model || DEFAULT_MODEL, effort)
}

async function readConversationData(session, conversationId, { signal } = {}) {
  await ready(session, signal)
  const id = String(conversationId || "").trim()
  if (!id) throw errorOf("invalid_conversation_id", "conversation_id 不能为空。", { retryable: false })

  const downlink = await imRequest(
    session,
    "/im/conversation/batch_get",
    1111,
    "batch_get_conv_info_uplink_body",
    {
      conversation_id: [id],
      option: { recent_message_count_per_conv: READ_MESSAGE_LIMIT },
      ext: {},
    },
    { signal },
  )
  const list = downlink?.batch_get_conv_info_downlink_body?.conversation_info_list
  if (!Array.isArray(list)) {
    throw errorOf("im_invalid_response", "豆包会话响应缺少 conversation_info_list。", {
      retryable: true,
    })
  }
  const conversation = list.find((item) => String(item?.conversation_id) === id)
  if (!conversation) {
    throw errorOf("conversation_not_found", `豆包会话 ${id} 不存在。`, {
      retryable: true,
      conversation_id: id,
    })
  }

  const rawMessages = sortMessages(conversation.messages)
  return {
    rawMessages,
    messages: rawMessages.map(normalizeMessage),
  }
}

export async function listConversations(session, { projectId = "", limit = DEFAULT_CONVERSATION_LIMIT, signal } = {}) {
  await ready(session, signal)
  const wantedProject = String(projectId || "").trim()
  const wantedLimit = normalizeLimit(limit)
  const conversations = []
  const seen = new Set()
  const cursors = new Set()
  let cursor = "0"

  for (let page = 0; page < MAX_PAGES; page++) {
    const downlink = await imRequest(
      session,
      "/im/chain/recent_conv",
      3200,
      "pull_recent_conv_chain_uplink_body",
      {
        api_version: 1,
        conv_version: Number(cursor),
        direction: cursor === "0" ? 3 : 1,
        limit: Math.min(wantedLimit, 50),
        message_count_per_conv: 1,
        option: {
          not_need_message: false,
          need_complete_conversation: true,
          need_coco_conversation: true,
          need_coco_bot: true,
        },
      },
      { signal },
    )
    const chain = downlink?.pull_recent_conv_chain_downlink_body
    if (!chain || !Array.isArray(chain.cells) || typeof chain.has_more !== "boolean") {
      throw errorOf("im_invalid_response", "豆包最近会话响应格式异常。", { retryable: true })
    }

    for (const cell of chain.cells) {
      const conversation = cell?.conversation
      const id = String(conversation?.conversation_id || "")
      if (!id || seen.has(id)) continue
      seen.add(id)
      const project = projectIdOf(conversation)
      if (wantedProject && project !== wantedProject) continue

      const messages = conversationMessages(conversation, cell)
      const last = messages.at(-1) ? normalizeMessage(messages.at(-1)) : null
      conversations.push({
        conversation_id: id,
        title: titleOf(conversation),
        project_id: project,
        updated_at: isoTime(conversation.update_time ?? conversation.create_time) || last?.at || "",
        last_message: last
          ? { role: last.role, text: clip(last.text, LAST_MESSAGE_PREVIEW), at: last.at }
          : null,
      })
      if (conversations.length >= wantedLimit) return conversations
    }

    if (!chain.has_more) return conversations
    const next = String(chain.next_conv_version ?? "")
    if (!next || next === cursor || cursors.has(next)) {
      throw errorOf("im_invalid_response", "豆包最近会话分页游标未前进。", { retryable: true })
    }
    cursors.add(next)
    cursor = next
  }

  throw errorOf("im_incomplete", "豆包最近会话超过 100 页仍未结束。", { retryable: false })
}

export async function readConversation(session, conversationId, { signal } = {}) {
  const data = await readConversationData(session, conversationId, { signal })
  return { messages: data.messages }
}

function statusOf(message) {
  const ext = parseObject(message?.ext)
  const job = parseObject(message?.async_job ?? ext.async_job)
  const contentStatus = numberOrNull(message?.content_status ?? ext.content_status)
  const jobStatus = numberOrNull(job?.status)
  const interrupted = message?.is_interrupted ?? ext.is_interrupted
  const finish = message?.is_finish ?? ext.is_finish
  const errors = message?.error_details ?? ext.error_details

  if (trueValue(interrupted) || contentStatus === 120 || jobStatus === 4) return "cancelled"
  if (contentStatus === 500 || jobStatus === 3 || hasErrorDetails(errors)) return "failed"
  if (jobStatus === 1 || [100, 101, 110].includes(contentStatus)) return "running"
  if (jobStatus === 2 || trueValue(finish)) return "completed"
  return "unknown"
}

export async function latestAssistantMessage(
  session,
  conversationId,
  { afterMessageId = "", after_message_id = "", signal } = {},
) {
  const data = await readConversationData(session, conversationId, { signal })
  const pairs = data.rawMessages
    .map((raw, index) => ({ raw, message: data.messages[index] }))
    .filter(({ message }) => message.role === "assistant")
  const latest = pairs.at(-1)
  if (!latest) return { status: "unknown", message: null }

  const status = statusOf(latest.raw)
  const after = String(afterMessageId || after_message_id || "")
  if (after && latest.message.message_id === after) return { status, message: null }
  const empty =
    !String(latest.message.text || "").trim() &&
    (!Array.isArray(latest.message.steps) || latest.message.steps.length === 0)
  if (empty) return { status, message: null }
  return { status, message: latest.message }
}

export async function sendMessage(
  session,
  {
    conversationId = "",
    projectId = "",
    workspace = "",
    message,
    model = DEFAULT_MODEL,
    effort = "",
    signal,
  } = {},
) {
  await ready(session, signal)
  const conversation = String(conversationId || "").trim()
  const wantedProject = String(projectId || "").trim()
  let workspacePath = String(workspace || "").trim()
  let project = null

  if (!conversation && (wantedProject || workspacePath)) {
    project = await ensureProject(session, {
      projectId: wantedProject,
      workspace: workspacePath,
      signal,
    })
    workspacePath = projectWorkspace(project, workspacePath)
  } else if (conversation && wantedProject) {
    project = {
      id: wantedProject,
      project_id: wantedProject,
      name: "",
      folders: [],
      primary_folder: null,
      workspace: workspacePath,
    }
  }

  const selected = await resolveModel(session, model, effort, signal)
  const device = deviceFor(session, project)
  const localMessageId = randomUUID()
  const localConversationId = `local_${randomUUID().replaceAll("-", "")}`
  const built = buildTaskBody({
    prompt: message,
    model: selected,
    project,
    workspace: workspacePath,
    deviceId: device.id,
    deviceName: device.name,
    runtime: workspacePath ? "local" : "cloud",
    botId: session.bot,
    conversationId: conversation,
    localMessageId,
    localConversationId,
  })

  let response
  try {
    response = await session.request(
      "/chat/completion",
      built.body,
      signal,
      {},
      { Accept: "text/event-stream" },
    )
  } catch (error) {
    if (error instanceof ConversationError) throw error
    throw sendUncertain(`发送豆包消息失败：${shortMessage(error)}`, { cause: error })
  }

  const ack = await readAck(response, {
    expectedLocalConversationId: localConversationId,
    signal,
  })
  return {
    conversation_id: ack.conversation_id,
    message_id: ack.message_id,
    status: "sent",
  }
}

export default {
  latestAssistantMessage,
  listConversations,
  readConversation,
  sendMessage,
}
