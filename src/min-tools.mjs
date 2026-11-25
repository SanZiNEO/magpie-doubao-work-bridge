import { getDefaultSession } from "./session.mjs"
import * as conversationApi from "./conversations.mjs"
import * as projectApi from "./projects.mjs"

export const DEFAULT_MODEL = "deepseek-v4.1-flash"

const DEFAULT_LIMIT = 20
const MAX_LIMIT = 100
const MAX_MESSAGE_CHARS = 100_000
const MAX_WORKSPACE_CHARS = 4096
const MAX_NAME_CHARS = 80
const MAX_ID_CHARS = 31
const MAX_MODEL_CHARS = 100
const MAX_EFFORT_CHARS = 40
const MESSAGE_PREVIEW_CHARS = 500
const STEP_PREVIEW_CHARS = 200
const ID_PATTERN = /^[1-9]\d{0,30}$/
const STATUSES = new Set(["running", "completed", "failed", "cancelled", "unknown"])

const DESCRIPTIONS = Object.freeze({
  project_ensure: "确保工作区对应一个豆包项目；已存在则复用，不存在则创建并回读确认。",
  conversation_list: "列出豆包工作会话，可按项目过滤，按最近更新时间排序。",
  conversation_messages: "读取指定会话的消息，只返回最终正文和中间步骤。",
  message_send: "向指定会话发送消息；不传会话时新建，发送后立即返回。",
  message_status: "查询会话最新 assistant 回复的状态和内容。",
})

const SCHEMAS = Object.freeze({
  project_ensure: {
    type: "object",
    additionalProperties: false,
    required: ["workspace"],
    properties: {
      workspace: {
        type: "string",
        description: "工作区绝对路径。",
      },
      name: {
        type: "string",
        description: "可选的项目名；默认使用工作区目录名。",
      },
    },
  },
  conversation_list: {
    type: "object",
    additionalProperties: false,
    properties: {
      project_id: {
        type: "string",
        description: "可选的项目 ID。",
      },
      limit: {
        type: "integer",
        minimum: 1,
        maximum: MAX_LIMIT,
        default: DEFAULT_LIMIT,
        description: "最多返回的会话数。",
      },
    },
  },
  conversation_messages: {
    type: "object",
    additionalProperties: false,
    required: ["conversation_id"],
    properties: {
      conversation_id: {
        type: "string",
        description: "豆包会话 ID。",
      },
      limit: {
        type: "integer",
        minimum: 1,
        maximum: MAX_LIMIT,
        default: DEFAULT_LIMIT,
        description: "最多返回最近多少条消息。",
      },
    },
  },
  message_send: {
    type: "object",
    additionalProperties: false,
    required: ["message"],
    properties: {
      conversation_id: {
        type: "string",
        description: "可选；不传则新建会话。",
      },
      project_id: {
        type: "string",
        description: "可选的项目 ID。",
      },
      workspace: {
        type: "string",
        description: "可选的工作区路径；新建会话时可自动绑定项目。",
      },
      message: {
        type: "string",
        description: "要发送的完整消息。",
      },
      model: {
        type: "string",
        default: DEFAULT_MODEL,
        description: `可选，默认 ${DEFAULT_MODEL}。`,
      },
      effort: {
        type: "string",
        description: "可选的推理强度。",
      },
    },
  },
  message_status: {
    type: "object",
    additionalProperties: false,
    required: ["conversation_id"],
    properties: {
      conversation_id: {
        type: "string",
        description: "豆包会话 ID。",
      },
      after_message_id: {
        type: "string",
        description: "可选；避免重复返回同一条消息。",
      },
    },
  },
})

function invalidArgument(message) {
  return Object.assign(new Error(message), { code: "invalid_argument" })
}

function invalidResponse(message) {
  return Object.assign(new Error(message), { code: "invalid_response" })
}

function textArg(value, name, { required = false, max = MAX_WORKSPACE_CHARS, trim = true } = {}) {
  const raw = value === undefined || value === null ? "" : value
  if (typeof raw !== "string") throw invalidArgument(`${name} 必须是字符串`)
  const text = trim ? raw.trim() : raw
  if (required && !text.trim()) throw invalidArgument(`${name} 不能为空`)
  if ([...text].length > max) throw invalidArgument(`${name} 不能超过 ${max} 个字符`)
  return text
}

function idArg(value, name, { required = false } = {}) {
  const text = textArg(value, name, { required, max: MAX_ID_CHARS })
  if (text && !ID_PATTERN.test(text)) throw invalidArgument(`${name} 格式无效`)
  return text
}

function limitArg(value) {
  if (value === undefined || value === null || value === "") return DEFAULT_LIMIT
  const limit = Number(value)
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    throw invalidArgument(`limit 必须是 1 到 ${MAX_LIMIT} 的整数`)
  }
  return limit
}

function textValue(value) {
  return value === undefined || value === null ? "" : String(value)
}

function sanitizeStep(step) {
  const value = step && typeof step === "object" ? step : {}
  return {
    kind: textValue(value.kind),
    title: textValue(value.title),
    text: textValue(value.text),
  }
}

function sanitizeMessage(message) {
  if (!message || typeof message !== "object") return null
  return {
    message_id: textValue(message.message_id),
    role: textValue(message.role),
    text: textValue(message.text),
    steps: Array.isArray(message.steps) ? message.steps.map(sanitizeStep) : [],
    at: textValue(message.at),
  }
}

function clipText(value, limit) {
  const text = textValue(value)
  return text.length > limit ? `${text.slice(0, Math.max(0, limit - 1))}…` : text
}

function sanitizeMessageSummary(message) {
  if (!message || typeof message !== "object") return null
  return {
    message_id: textValue(message.message_id),
    role: textValue(message.role),
    text: clipText(message.text, MESSAGE_PREVIEW_CHARS),
    steps: Array.isArray(message.steps)
      ? message.steps.map((step) => {
          const value = sanitizeStep(step)
          return value ? { ...value, text: clipText(value.text, STEP_PREVIEW_CHARS) } : null
        }).filter(Boolean)
      : [],
    at: textValue(message.at),
  }
}

function sanitizeLastMessage(message) {
  if (!message || typeof message !== "object") return null
  return {
    role: textValue(message.role),
    text: clipText(message.text, 160),
    at: textValue(message.at),
  }
}

function sanitizeConversation(conversation) {
  const value = conversation && typeof conversation === "object" ? conversation : {}
  return {
    conversation_id: textValue(value.conversation_id),
    title: textValue(value.title),
    project_id: textValue(value.project_id),
    updated_at: textValue(value.updated_at),
    last_message: sanitizeLastMessage(value.last_message),
  }
}

function statusValue(value) {
  const status = textValue(value).trim()
  return STATUSES.has(status) ? status : "unknown"
}

function errorResult(error) {
  const code = textValue(error?.code).trim() || "bridge_error"
  const message = error?.message
    ? textValue(error.message).trim()
    : typeof error === "string" && error.trim()
      ? error.trim()
      : "未知错误"
  return { ok: false, error: { code, message: message || "未知错误" } }
}

function tool(name, run) {
  return {
    description: DESCRIPTIONS[name],
    args: JSON.parse(JSON.stringify(SCHEMAS[name])),
    async execute(args = {}) {
      try {
        return await run(args && typeof args === "object" ? args : {})
      } catch (error) {
        return errorResult(error)
      }
    },
  }
}

function requireFunctions(service, names, label) {
  if (!service || typeof service !== "object") {
    throw new TypeError(`${label} service is required`)
  }
  for (const name of names) {
    if (typeof service[name] !== "function") {
      throw new TypeError(`${label}.${name} must be a function`)
    }
  }
}

function sessionGetter({ session, sessionFactory }) {
  if (session) return async () => session
  if (typeof sessionFactory !== "function") {
    throw new TypeError("sessionFactory must be a function")
  }
  return async () => {
    const value = await sessionFactory()
    if (!value) {
      throw Object.assign(new Error("没有可用的豆包工作会话"), {
        code: "session_unavailable",
      })
    }
    return value
  }
}

export function createMinTools({
  session = null,
  sessionFactory = getDefaultSession,
  conversations = conversationApi,
  projects = projectApi,
} = {}) {
  requireFunctions(
    conversations,
    ["listConversations", "readConversation", "latestAssistantMessage", "sendMessage"],
    "conversations",
  )
  requireFunctions(projects, ["ensureProject"], "projects")
  const getSession = sessionGetter({ session, sessionFactory })

  return {
    project_ensure: tool("project_ensure", async (args) => {
      const workspace = textArg(args.workspace, "workspace", {
        required: true,
        max: MAX_WORKSPACE_CHARS,
      })
      const name = textArg(args.name, "name", { max: MAX_NAME_CHARS })
      const project = await projects.ensureProject(await getSession(), { workspace, name })
      const projectId = textValue(project?.id ?? project?.project_id)
      if (!projectId) throw invalidResponse("项目结果缺少 project_id")
      return {
        ok: true,
        project_id: projectId,
        name: textValue(project?.name),
        workspace: textValue(project?.workspace) || workspace,
      }
    }),

    conversation_list: tool("conversation_list", async (args) => {
      const projectId = idArg(args.project_id, "project_id")
      const limit = limitArg(args.limit)
      const conversationsValue = await conversations.listConversations(await getSession(), {
        projectId,
        limit,
      })
      if (!Array.isArray(conversationsValue)) {
        throw invalidResponse("会话列表返回格式不正确")
      }
      return { ok: true, conversations: conversationsValue.map(sanitizeConversation) }
    }),

    conversation_messages: tool("conversation_messages", async (args) => {
      const conversationId = idArg(args.conversation_id, "conversation_id", { required: true })
      const limit = limitArg(args.limit)
      const read = await conversations.readConversation(await getSession(), conversationId)
      if (!read || !Array.isArray(read.messages)) {
        throw invalidResponse("会话消息返回格式不正确")
      }
      const messages = read.messages
        .slice(-limit)
        .map(sanitizeMessageSummary)
        .filter(Boolean)
      return { ok: true, messages }
    }),

    message_send: tool("message_send", async (args) => {
      const conversationId = idArg(args.conversation_id, "conversation_id")
      const projectId = idArg(args.project_id, "project_id")
      const workspace = textArg(args.workspace, "workspace", { max: MAX_WORKSPACE_CHARS })
      const message = textArg(args.message, "message", {
        required: true,
        max: MAX_MESSAGE_CHARS,
        trim: false,
      })
      const model =
        textArg(args.model, "model", { max: MAX_MODEL_CHARS }) || DEFAULT_MODEL
      const effort = textArg(args.effort, "effort", { max: MAX_EFFORT_CHARS })
      const sent = await conversations.sendMessage(await getSession(), {
        conversationId,
        projectId,
        workspace,
        message,
        model,
        effort,
      })
      const sentConversationId = textValue(sent?.conversation_id)
      const messageId = textValue(sent?.message_id)
      const status = textValue(sent?.status)
      if (!sentConversationId || !messageId || !status) {
        throw invalidResponse("发送结果缺少会话、消息或状态")
      }
      return {
        ok: true,
        conversation_id: sentConversationId,
        message_id: messageId,
        status,
      }
    }),

    message_status: tool("message_status", async (args) => {
      const conversationId = idArg(args.conversation_id, "conversation_id", { required: true })
      const afterMessageId = idArg(args.after_message_id, "after_message_id")
      const latest = await conversations.latestAssistantMessage(await getSession(), conversationId, {
        afterMessageId,
      })
      if (!latest || typeof latest !== "object") {
        throw invalidResponse("消息状态返回格式不正确")
      }
      return {
        ok: true,
        status: statusValue(latest.status),
        message: sanitizeMessage(latest.message),
      }
    }),
  }
}

export default createMinTools
