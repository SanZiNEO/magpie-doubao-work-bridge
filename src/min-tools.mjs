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
const MESSAGE_PREVIEW_CHARS = 200
const ID_PATTERN = /^[1-9]\d{0,30}$/
const STATUSES = new Set(["running", "completed", "failed", "cancelled", "unknown"])

const DESCRIPTIONS = Object.freeze({
  project_ensure: "确保工作区对应一个豆包项目；已存在则复用，不存在则创建并回读确认。",
  conversation_list: "列出豆包工作会话，可按项目或工作区过滤，按最近更新时间排序。",
  conversation_messages: "按轮概览会话消息，或读取指定轮的完整消息和回复。",
  message_send: "向指定会话发送消息；不传会话时新建，发送后立即返回。",
  message_status: "查询会话最新 assistant 回复的状态和内容。",
  model_list: "列出当前账号可用的豆包工作模型、推理强度和默认模型。",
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
      workspace: {
        type: "string",
        description: "可选的工作区绝对路径；只列出匹配该工作区的项目下的会话。",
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
      turn: {
        type: "integer",
        minimum: 1,
        description: "可选；指定轮号，返回该轮完整消息和回复。",
      },
      from_turn: {
        type: "integer",
        minimum: 1,
        description: "可选；概览起始轮号。",
      },
      to_turn: {
        type: "integer",
        minimum: 1,
        description: "可选；概览结束轮号。",
      },
      limit: {
        type: "integer",
        minimum: 1,
        maximum: MAX_LIMIT,
        description: "概览最多返回多少轮，默认 20。",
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
  model_list: {
    type: "object",
    additionalProperties: false,
    properties: {
      refresh: {
        type: "boolean",
        default: false,
        description: "可选；是否强制刷新模型目录。",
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

function turnArg(value, name) {
  if (value === undefined || value === null || value === "") return null
  if (typeof value !== "number" && typeof value !== "string") {
    throw invalidArgument(`${name} 必须是正整数`)
  }
  const turn = Number(value)
  if (!Number.isSafeInteger(turn) || turn < 1) {
    throw invalidArgument(`${name} 必须是正整数`)
  }
  return turn
}

function hasValue(value) {
  return value !== undefined && value !== null && value !== ""
}

function booleanArg(value, name) {
  if (!hasValue(value)) return false
  if (typeof value !== "boolean") throw invalidArgument(`${name} 必须是布尔值`)
  return value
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
  const chars = [...textValue(value)]
  return chars.length > limit ? `${chars.slice(0, Math.max(0, limit - 1)).join("")}…` : chars.join("")
}

function previewText(value) {
  const chars = [...textValue(value)]
  if (chars.length <= MESSAGE_PREVIEW_CHARS) return chars.join("")
  return `${chars.slice(0, MESSAGE_PREVIEW_CHARS).join("")}…`
}

function replyPreview(replies) {
  return previewText(
    replies
      .map((reply) => textValue(reply?.text))
      .filter((text) => text.trim())
      .join("\n\n"),
  )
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

function finiteNumber(value) {
  if (value === undefined || value === null || value === "") return null
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

function sanitizeModel(model) {
  const value = model && typeof model === "object" ? model : {}
  const result = {
    id: textValue(value.id),
    name: textValue(value.name),
    efforts: Array.isArray(value.efforts) ? value.efforts.map(textValue) : [],
    default_effort: textValue(value.default_effort),
    recommended: value.recommended === true,
  }
  const context = finiteNumber(value.context)
  if (context !== null) result.context = context
  const rate = finiteNumber(value.rate)
  if (rate !== null) result.rate = rate
  if (typeof value.free === "boolean") result.free = value.free
  if (value.rate_text !== undefined && value.rate_text !== null) {
    result.rate_text = textValue(value.rate_text)
  }
  return result
}

function sanitizeTurn(value, fallbackTurn) {
  const turn = value && typeof value === "object" ? value : {}
  const number = Number.isSafeInteger(turn.turn) && turn.turn > 0 ? turn.turn : fallbackTurn
  return {
    turn: number,
    message: sanitizeMessage(turn.message),
    replies: Array.isArray(turn.replies) ? turn.replies.map(sanitizeMessage).filter(Boolean) : [],
    status: statusValue(turn.status),
  }
}

function statusValue(value) {
  const status = textValue(value).trim()
  return STATUSES.has(status) ? status : "unknown"
}

function errorResult(error) {
  const code = textValue(error?.code).trim() || "bridge_error"
  const rawMessage = error?.message
    ? textValue(error.message).trim()
    : typeof error === "string" && error.trim()
      ? error.trim()
      : "未知错误"
  const message = rawMessage
    .split(/\r?\n/)
    .filter((line) => !/^\s*at\s/.test(line))
    .join("\n")
    .trim()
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
    [
      "listConversations",
      "readConversationTurns",
      "latestAssistantMessage",
      "sendMessage",
      "listModels",
    ],
    "conversations",
  )
  requireFunctions(projects, ["ensureProject", "findProjectsByWorkspace"], "projects")
  const getSession = sessionGetter({ session, sessionFactory })

  async function listConversations(activeSession, options) {
    const value = await conversations.listConversations(activeSession, options)
    if (!Array.isArray(value)) {
      throw invalidResponse("会话列表返回格式不正确")
    }
    return value.map(sanitizeConversation)
  }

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
      const workspace = textArg(args.workspace, "workspace", { max: MAX_WORKSPACE_CHARS })
      if (projectId && workspace) {
        throw invalidArgument("workspace 与 project_id 不能同时使用")
      }
      const limit = limitArg(args.limit)
      const activeSession = await getSession()

      if (workspace) {
        const found = await projects.findProjectsByWorkspace(activeSession, { workspace })
        if (!found || !Array.isArray(found.projects)) {
          throw invalidResponse("工作区项目返回格式不正确")
        }
        const projectIds = []
        for (const project of found.projects) {
          const id = textValue(project?.id ?? project?.project_id)
          if (id && !projectIds.includes(id)) projectIds.push(id)
        }
        if (projectIds.length === 0) {
          return { ok: true, conversations: [] }
        }
        return {
          ok: true,
          conversations: await listConversations(activeSession, { projectIds, limit }),
        }
      }

      return {
        ok: true,
        conversations: await listConversations(activeSession, { projectId, limit }),
      }
    }),

    conversation_messages: tool("conversation_messages", async (args) => {
      const conversationId = idArg(args.conversation_id, "conversation_id", { required: true })
      const turn = turnArg(args.turn, "turn")
      const fromTurn = turnArg(args.from_turn, "from_turn")
      const toTurn = turnArg(args.to_turn, "to_turn")
      if (turn !== null && (fromTurn !== null || toTurn !== null || hasValue(args.limit))) {
        throw invalidArgument("turn 不能与 from_turn、to_turn 或 limit 同时使用")
      }
      const limit = limitArg(args.limit)
      if (fromTurn !== null && toTurn !== null) {
        if (fromTurn > toTurn) throw invalidArgument("from_turn 不能大于 to_turn")
        if (toTurn - fromTurn + 1 > MAX_LIMIT) {
          throw invalidArgument(`单次最多读取 ${MAX_LIMIT} 轮`)
        }
      }

      const data = await conversations.readConversationTurns(await getSession(), conversationId)
      if (!data || !Array.isArray(data.turns)) {
        throw invalidResponse("会话轮次返回格式不正确")
      }
      const turns = data.turns
        .map((item, index) => sanitizeTurn(item, index + 1))
        .sort((left, right) => left.turn - right.turn)

      if (turn !== null) {
        const found = turns.find((item) => item.turn === turn)
        if (!found) {
          throw Object.assign(new Error(`第 ${turn} 轮不存在`), { code: "turn_not_found" })
        }
        return {
          ok: true,
          conversation_id: conversationId,
          turn,
          status: found.status,
          message: found.message,
          replies: found.replies,
        }
      }

      if (turns.length === 0) {
        return {
          ok: true,
          turns: [],
          total_turns: 0,
          from_turn: 0,
          to_turn: 0,
          has_more_before: false,
          has_more_after: false,
        }
      }

      const firstTurn = turns[0].turn
      const lastTurn = turns.at(-1).turn
      let windowFrom
      let windowTo
      if (fromTurn !== null && toTurn !== null) {
        windowFrom = fromTurn
        windowTo = toTurn
      } else if (fromTurn !== null) {
        windowFrom = fromTurn
        windowTo = Math.min(lastTurn, fromTurn + limit - 1)
      } else if (toTurn !== null) {
        windowTo = Math.min(toTurn, lastTurn)
        windowFrom = Math.max(firstTurn, windowTo - limit + 1)
      } else {
        windowTo = lastTurn
        windowFrom = Math.max(firstTurn, lastTurn - limit + 1)
      }

      const selected = turns.filter((item) => item.turn >= windowFrom && item.turn <= windowTo)
      const selectedFrom = selected.length > 0 ? selected[0].turn : 0
      const selectedTo = selected.length > 0 ? selected.at(-1).turn : 0
      return {
        ok: true,
        turns: selected.map((item) => ({
          turn: item.turn,
          message_preview: previewText(item.message?.text),
          reply_preview: replyPreview(item.replies),
          reply_count: item.replies.length,
          at: textValue(item.message?.at),
          status: item.status,
        })),
        total_turns: turns.length,
        from_turn: selectedFrom,
        to_turn: selectedTo,
        has_more_before: selected.length > 0 && selectedFrom > firstTurn,
        has_more_after: selected.length > 0 && selectedTo < lastTurn,
      }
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
      if (!conversationId && !projectId && !workspace) {
        throw Object.assign(
          new Error(
            "新建会话需要工作区：请先创建任务工作目录，再把该目录的绝对路径传给 workspace；也可以传入已有 project_id。",
          ),
          { code: "workspace_required" },
        )
      }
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
      if (!sentConversationId || !messageId) {
        throw invalidResponse("发送结果缺少会话或消息")
      }
      return {
        ok: true,
        conversation_id: sentConversationId,
        message_id: messageId,
        status: "sent",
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

    model_list: tool("model_list", async (args) => {
      const refresh = booleanArg(args.refresh, "refresh")
      const value = await conversations.listModels(await getSession(), { refresh })
      if (!Array.isArray(value)) {
        throw invalidResponse("模型列表返回格式不正确")
      }
      const models = value.map(sanitizeModel)
      const defaultModel = models.find(
        (model) => textValue(model.id).replace(/^doubao-/i, "") === DEFAULT_MODEL,
      )
      return {
        ok: true,
        default_model: DEFAULT_MODEL,
        default_effort: defaultModel?.default_effort || "",
        models,
      }
    }),
  }
}

export default createMinTools
