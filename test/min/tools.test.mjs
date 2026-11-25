import test from "node:test"
import assert from "node:assert/strict"
import { createMinTools, DEFAULT_MODEL } from "../../src/min-tools.mjs"
import pluginFactory from "../../src/plugin.mjs"

const PROJECT_ID = "38437231171754242"
const CONVERSATION_ID = "38456129222187266"
const MESSAGE_ID = "6300000000000000001"
const TOOL_NAMES = [
  "conversation_list",
  "conversation_messages",
  "message_send",
  "message_status",
  "project_ensure",
]
const session = { uid: "42", name: "tester" }

function fakeProjects(handler = async (_session, args) => ({
  id: PROJECT_ID,
  name: args.name || "s2api",
  workspace: args.workspace,
})) {
  const calls = []
  return {
    calls,
    async ensureProject(sessionValue, args) {
      calls.push([sessionValue, args])
      return handler(sessionValue, args)
    },
  }
}

function fakeConversations(handlers = {}) {
  const calls = []
  return {
    calls,
    async listConversations(sessionValue, options) {
      calls.push(["listConversations", sessionValue, options])
      if (handlers.listConversations) return handlers.listConversations(sessionValue, options)
      return []
    },
    async readConversation(sessionValue, conversationId) {
      calls.push(["readConversation", sessionValue, conversationId])
      if (handlers.readConversation) return handlers.readConversation(sessionValue, conversationId)
      return { messages: [] }
    },
    async latestAssistantMessage(sessionValue, conversationId, options) {
      calls.push(["latestAssistantMessage", sessionValue, conversationId, options])
      if (handlers.latestAssistantMessage) {
        return handlers.latestAssistantMessage(sessionValue, conversationId, options)
      }
      return { status: "running", message: null }
    },
    async sendMessage(sessionValue, options) {
      calls.push(["sendMessage", sessionValue, options])
      if (handlers.sendMessage) return handlers.sendMessage(sessionValue, options)
      return {
        conversation_id: CONVERSATION_ID,
        message_id: MESSAGE_ID,
        status: "sent",
      }
    },
  }
}

function minimalTools(overrides = {}) {
  return createMinTools({
    session,
    conversations: fakeConversations(),
    projects: fakeProjects(),
    ...overrides,
  })
}

test("root entry and plugin expose only the five minimal tools", async () => {
  const root = await import("../../index.mjs")
  assert.deepEqual(Object.keys(root), ["default"])

  const conversations = fakeConversations()
  const projects = fakeProjects()
  const plugin = root.default({ session, conversations, projects })
  assert.deepEqual(Object.keys(plugin), ["tool"])
  assert.deepEqual(Object.keys(plugin.tool).sort(), TOOL_NAMES)

  const direct = pluginFactory({ session, conversations, projects })
  assert.deepEqual(Object.keys(direct), ["tool"])
  assert.deepEqual(Object.keys(direct.tool).sort(), TOOL_NAMES)
  for (const name of TOOL_NAMES) {
    assert.equal(typeof direct.tool[name].execute, "function")
    assert.equal(direct.tool[name].args.type, "object")
  }
  assert.equal(direct.tool.message_send.args.properties.model.default, DEFAULT_MODEL)
})

test("project_ensure returns only the minimal project fields", async () => {
  const projects = fakeProjects(async () => ({
    id: PROJECT_ID,
    name: "s2api",
    workspace: "E:\\repo",
    folders: [{ path: "E:\\repo", primary: true }],
    device_id: "4069772062631516",
    verified: true,
    dispatch: { remote: true },
  }))
  const tools = minimalTools({ projects })

  const result = await tools.project_ensure.execute({ workspace: "E:\\repo", name: "别名" })
  assert.deepEqual(result, {
    ok: true,
    project_id: PROJECT_ID,
    name: "s2api",
    workspace: "E:\\repo",
  })
  assert.equal(projects.calls.length, 1)
  assert.equal(projects.calls[0][0], session)
  assert.deepEqual(projects.calls[0][1], { workspace: "E:\\repo", name: "别名" })
})

test("conversation_list forwards filters and strips internal fields", async () => {
  const conversations = fakeConversations({
    listConversations: async () => [
      {
        conversation_id: CONVERSATION_ID,
        title: "会话标题",
        project_id: PROJECT_ID,
        updated_at: "2026-11-25T15:06:34Z",
        last_message: {
          role: "assistant",
          text: "APPEND_OK",
          at: "2026-11-25T15:06:34Z",
          raw: { secret: true },
        },
        raw: { secret: true },
        dispatch: { remote: true },
      },
    ],
  })
  const tools = minimalTools({ conversations })

  const first = await tools.conversation_list.execute()
  assert.deepEqual(first, {
    ok: true,
    conversations: [
      {
        conversation_id: CONVERSATION_ID,
        title: "会话标题",
        project_id: PROJECT_ID,
        updated_at: "2026-11-25T15:06:34Z",
        last_message: {
          role: "assistant",
          text: "APPEND_OK",
          at: "2026-11-25T15:06:34Z",
        },
      },
    ],
  })
  assert.deepEqual(conversations.calls[0], [
    "listConversations",
    session,
    { projectId: "", limit: 20 },
  ])

  await tools.conversation_list.execute({ project_id: PROJECT_ID, limit: 5 })
  assert.deepEqual(conversations.calls[1], [
    "listConversations",
    session,
    { projectId: PROJECT_ID, limit: 5 },
  ])
})

test("conversation_messages returns the latest limited messages only", async () => {
  const conversations = fakeConversations({
    readConversation: async () => ({
      raw: { secret: true },
      messages: [
        { message_id: "1", role: "user", text: "first", at: "t1", raw: { secret: true } },
        {
          message_id: "2",
          role: "assistant",
          text: "second",
          steps: [{ kind: "tool", title: "读取", text: "OK", raw: { secret: true } }],
          at: "t2",
          ext: { secret: true },
        },
        {
          message_id: "3",
          role: "assistant",
          text: "third",
          steps: [],
          at: "t3",
          content_hash: "secret",
        },
      ],
    }),
  })
  const tools = minimalTools({ conversations })

  const result = await tools.conversation_messages.execute({
    conversation_id: CONVERSATION_ID,
    limit: 2,
  })
  assert.deepEqual(result, {
    ok: true,
    messages: [
      {
        message_id: "2",
        role: "assistant",
        text: "second",
        steps: [{ kind: "tool", title: "读取", text: "OK" }],
        at: "t2",
      },
      {
        message_id: "3",
        role: "assistant",
        text: "third",
        steps: [],
        at: "t3",
      },
    ],
  })
  assert.deepEqual(conversations.calls[0], ["readConversation", session, CONVERSATION_ID])
})

test("message_send applies the default model and returns the send receipt", async () => {
  const conversations = fakeConversations({
    sendMessage: async () => ({
      conversation_id: CONVERSATION_ID,
      message_id: MESSAGE_ID,
      status: "sent",
      dispatch: { remote: true },
    }),
  })
  const tools = minimalTools({ conversations })

  const result = await tools.message_send.execute({
    workspace: "E:\\repo",
    message: "请只输出：FINAL_OK",
  })
  assert.deepEqual(result, {
    ok: true,
    conversation_id: CONVERSATION_ID,
    message_id: MESSAGE_ID,
    status: "sent",
  })
  assert.deepEqual(conversations.calls[0], [
    "sendMessage",
    session,
    {
      conversationId: "",
      projectId: "",
      workspace: "E:\\repo",
      message: "请只输出：FINAL_OK",
      model: DEFAULT_MODEL,
      effort: "",
    },
  ])

  await tools.message_send.execute({
    conversation_id: CONVERSATION_ID,
    project_id: PROJECT_ID,
    message: "继续",
    model: "kimi-k3",
    effort: "high",
  })
  assert.deepEqual(conversations.calls[1][2], {
    conversationId: CONVERSATION_ID,
    projectId: PROJECT_ID,
    workspace: "",
    message: "继续",
    model: "kimi-k3",
    effort: "high",
  })
})

test("message_status returns running or the latest assistant message", async () => {
  const conversations = fakeConversations({
    latestAssistantMessage: async (_session, _conversationId, options) => {
      if (options.afterMessageId) {
        return {
          status: "completed",
          message: {
            message_id: "6300000000000000002",
            role: "assistant",
            text: "FINAL_OK",
            steps: [{ kind: "tool", title: "输出指定内容", text: "FINAL_OK", raw: {} }],
            at: "2026-11-25T15:06:34Z",
            raw: {},
            event_key: "secret",
          },
          raw: {},
          dispatch: { remote: true },
        }
      }
      return { status: "running", message: null, raw: {} }
    },
  })
  const tools = minimalTools({ conversations })

  assert.deepEqual(
    await tools.message_status.execute({ conversation_id: CONVERSATION_ID }),
    { ok: true, status: "running", message: null },
  )
  assert.deepEqual(
    await tools.message_status.execute({
      conversation_id: CONVERSATION_ID,
      after_message_id: MESSAGE_ID,
    }),
    {
      ok: true,
      status: "completed",
      message: {
        message_id: "6300000000000000002",
        role: "assistant",
        text: "FINAL_OK",
        steps: [{ kind: "tool", title: "输出指定内容", text: "FINAL_OK" }],
        at: "2026-11-25T15:06:34Z",
      },
    },
  )
  assert.deepEqual(conversations.calls[1], [
    "latestAssistantMessage",
    session,
    CONVERSATION_ID,
    { afterMessageId: MESSAGE_ID },
  ])
})

test("all tool errors are reduced to code and message", async () => {
  const noisyError = () =>
    Object.assign(new Error("豆包接口失败"), {
      code: "upstream_failed",
      retryable: true,
      dispatch: { remote: true },
      stack: "SECRET STACK",
    })
  const conversations = fakeConversations({
    listConversations: async () => {
      throw noisyError()
    },
    readConversation: async () => {
      throw noisyError()
    },
    latestAssistantMessage: async () => {
      throw noisyError()
    },
    sendMessage: async () => {
      throw noisyError()
    },
  })
  const projects = fakeProjects(async () => {
    throw noisyError()
  })
  const tools = minimalTools({ conversations, projects })

  const results = [
    await tools.project_ensure.execute({ workspace: "E:\\repo" }),
    await tools.conversation_list.execute({}),
    await tools.conversation_messages.execute({ conversation_id: CONVERSATION_ID }),
    await tools.message_send.execute({ message: "hello" }),
    await tools.message_status.execute({ conversation_id: CONVERSATION_ID }),
  ]
  for (const result of results) {
    assert.deepEqual(result, {
      ok: false,
      error: { code: "upstream_failed", message: "豆包接口失败" },
    })
    assert.deepEqual(Object.keys(result), ["ok", "error"])
    assert.deepEqual(Object.keys(result.error), ["code", "message"])
  }
  assert.doesNotMatch(JSON.stringify(results), /SECRET STACK/)
})

test("generic errors use a stable fallback code", async () => {
  const conversations = fakeConversations({
    listConversations: async () => {
      throw new Error("offline")
    },
  })
  const tools = minimalTools({ conversations })

  assert.deepEqual(await tools.conversation_list.execute({}), {
    ok: false,
    error: { code: "bridge_error", message: "offline" },
  })
})

test("invalid inputs fail before touching services", async () => {
  const conversations = fakeConversations()
  const projects = fakeProjects()
  const tools = minimalTools({ conversations, projects })

  const results = [
    await tools.project_ensure.execute({}),
    await tools.conversation_list.execute({ limit: 0 }),
    await tools.conversation_messages.execute({}),
    await tools.message_send.execute({ message: "   " }),
    await tools.message_status.execute({ conversation_id: "not-an-id" }),
  ]
  for (const result of results) {
    assert.equal(result.ok, false)
    assert.equal(result.error.code, "invalid_argument")
    assert.deepEqual(Object.keys(result.error), ["code", "message"])
  }
  assert.equal(conversations.calls.length, 0)
  assert.equal(projects.calls.length, 0)
})
