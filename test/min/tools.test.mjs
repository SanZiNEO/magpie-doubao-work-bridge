import test from "node:test"
import assert from "node:assert/strict"
import { createMinTools, DEFAULT_MODEL } from "../../src/min-tools.mjs"
import pluginFactory from "../../src/plugin.mjs"

const PROJECT_ID = "38437231171754242"
const PROJECT_ID_2 = "38437231171754243"
const CONVERSATION_ID = "38456129222187266"
const MESSAGE_ID = "6300000000000000001"
const TOOL_NAMES = [
  "conversation_list",
  "conversation_messages",
  "message_send",
  "message_status",
  "model_list",
  "project_ensure",
]
const session = { uid: "42", name: "tester" }

function emptyTurns() {
  return {
    turns: [],
    complete: true,
    messageCount: 0,
    oldestIndex: "",
    newestIndex: "",
  }
}

function fakeProjects({ ensure, find } = {}) {
  const calls = []
  return {
    calls,
    async ensureProject(sessionValue, args) {
      calls.push(["ensureProject", sessionValue, args])
      if (ensure) return ensure(sessionValue, args)
      return {
        id: PROJECT_ID,
        name: args.name || "s2api",
        workspace: args.workspace,
      }
    },
    async findProjectsByWorkspace(sessionValue, options) {
      calls.push(["findProjectsByWorkspace", sessionValue, options])
      if (find) return find(sessionValue, options)
      return {
        workspace: options.workspace,
        device: { id: "4069772062631516", name: "tester-pc" },
        projects: [],
      }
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
    async readConversationTurns(sessionValue, conversationId) {
      calls.push(["readConversationTurns", sessionValue, conversationId])
      if (handlers.readConversationTurns) {
        return handlers.readConversationTurns(sessionValue, conversationId)
      }
      return emptyTurns()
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
    async listModels(sessionValue, options) {
      calls.push(["listModels", sessionValue, options])
      if (handlers.listModels) return handlers.listModels(sessionValue, options)
      return []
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

test("root entry and plugin expose exactly the six minimal tools", async () => {
  const root = await import("../../index.mjs")
  assert.deepEqual(Object.keys(root), ["default"])

  const conversations = fakeConversations()
  const projects = fakeProjects()
  const plugin = root.default({ session, conversations, projects })
  assert.deepEqual(Object.keys(plugin.tool).sort(), TOOL_NAMES)

  const direct = pluginFactory({ session, conversations, projects })
  assert.deepEqual(Object.keys(direct.tool).sort(), TOOL_NAMES)
  for (const name of TOOL_NAMES) {
    assert.equal(typeof direct.tool[name].execute, "function")
    assert.equal(direct.tool[name].args.type, "object")
  }
  assert.equal(direct.tool.message_send.args.properties.model.default, DEFAULT_MODEL)
  assert.equal(direct.tool.conversation_list.args.properties.workspace.type, "string")
  assert.equal(direct.tool.conversation_messages.args.properties.turn.type, "integer")
})

test("project_ensure returns only the minimal project fields", async () => {
  const projects = fakeProjects({
    ensure: async () => ({
      id: PROJECT_ID,
      name: "s2api",
      workspace: "E:\\repo",
      folders: [{ path: "E:\\repo", primary: true }],
      device_id: "4069772062631516",
      verified: true,
      dispatch: { remote: true },
    }),
  })
  const tools = minimalTools({ projects })

  const result = await tools.project_ensure.execute({ workspace: "E:\\repo", name: "别名" })
  assert.deepEqual(result, {
    ok: true,
    project_id: PROJECT_ID,
    name: "s2api",
    workspace: "E:\\repo",
  })
  assert.equal(projects.calls.length, 1)
  assert.deepEqual(projects.calls[0], [
    "ensureProject",
    session,
    { workspace: "E:\\repo", name: "别名" },
  ])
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

test("conversation_list resolves a workspace to project ids", async () => {
  const conversations = fakeConversations({
    listConversations: async () => [
      {
        conversation_id: CONVERSATION_ID,
        title: "工作区会话",
        project_id: PROJECT_ID,
        updated_at: "2026-11-25T15:06:34Z",
        last_message: null,
      },
    ],
  })
  const projects = fakeProjects({
    find: async (_session, options) => ({
      workspace: options.workspace,
      device: { id: "4069772062631516", name: "tester-pc" },
      projects: [
        { id: PROJECT_ID, workspace: "E:\\repo" },
        { project_id: PROJECT_ID_2, workspace: "E:\\repo" },
        { id: PROJECT_ID, workspace: "E:\\repo" },
      ],
    }),
  })
  const tools = minimalTools({ conversations, projects })

  const result = await tools.conversation_list.execute({
    workspace: "E:\\repo",
    limit: 5,
  })
  assert.deepEqual(result, {
    ok: true,
    conversations: [
      {
        conversation_id: CONVERSATION_ID,
        title: "工作区会话",
        project_id: PROJECT_ID,
        updated_at: "2026-11-25T15:06:34Z",
        last_message: null,
      },
    ],
  })
  assert.deepEqual(projects.calls[0], [
    "findProjectsByWorkspace",
    session,
    { workspace: "E:\\repo" },
  ])
  assert.deepEqual(conversations.calls[0], [
    "listConversations",
    session,
    { projectIds: [PROJECT_ID, PROJECT_ID_2], limit: 5 },
  ])
})

test("conversation_list returns an empty list when no project matches the workspace", async () => {
  const conversations = fakeConversations()
  const projects = fakeProjects({
    find: async (_session, options) => ({
      workspace: options.workspace,
      device: { id: "4069772062631516", name: "tester-pc" },
      projects: [],
    }),
  })
  const tools = minimalTools({ conversations, projects })

  assert.deepEqual(await tools.conversation_list.execute({ workspace: "E:\\repo" }), {
    ok: true,
    conversations: [],
  })
  assert.equal(projects.calls.length, 1)
  assert.equal(conversations.calls.length, 0)
})

test("conversation_list rejects workspace and project_id together", async () => {
  const conversations = fakeConversations()
  const projects = fakeProjects()
  const tools = minimalTools({ conversations, projects })

  const result = await tools.conversation_list.execute({
    project_id: PROJECT_ID,
    workspace: "E:\\repo",
  })
  assert.equal(result.ok, false)
  assert.equal(result.error.code, "invalid_argument")
  assert.equal(conversations.calls.length, 0)
  assert.equal(projects.calls.length, 0)
})

test("conversation_messages overviews turns with 200-code-point previews", async () => {
  const longMessage = `${"😀".repeat(200)}尾`
  const conversations = fakeConversations({
    readConversationTurns: async () => ({
      turns: [
        {
          turn: 1,
          message: {
            message_id: "1",
            role: "user",
            text: longMessage,
            steps: [],
            at: "t1",
          },
          replies: [
            { message_id: "2", role: "assistant", text: "第一段", steps: [], at: "t2" },
            { message_id: "3", role: "assistant", text: "第二段", steps: [], at: "t3" },
          ],
          status: "completed",
          raw: { secret: true },
        },
        {
          turn: 2,
          message: {
            message_id: "4",
            role: "user",
            text: "第二轮",
            steps: [],
            at: "t4",
          },
          replies: [
            {
              message_id: "5",
              role: "assistant",
              text: "完整回复",
              steps: [{ kind: "tool", title: "读取", text: "OK" }],
              at: "t5",
            },
          ],
          status: "running",
        },
      ],
      complete: true,
      messageCount: 5,
      oldestIndex: "1",
      newestIndex: "5",
    }),
  })
  const tools = minimalTools({ conversations })

  assert.deepEqual(
    await tools.conversation_messages.execute({ conversation_id: CONVERSATION_ID }),
    {
      ok: true,
      turns: [
        {
          turn: 1,
          message_preview: `${"😀".repeat(200)}…`,
          reply_preview: "第一段\n\n第二段",
          reply_count: 2,
          at: "t1",
          status: "completed",
        },
        {
          turn: 2,
          message_preview: "第二轮",
          reply_preview: "完整回复",
          reply_count: 1,
          at: "t4",
          status: "running",
        },
      ],
      total_turns: 2,
      from_turn: 1,
      to_turn: 2,
      has_more_before: false,
      has_more_after: false,
    },
  )
  assert.deepEqual(conversations.calls[0], [
    "readConversationTurns",
    session,
    CONVERSATION_ID,
  ])
})

test("conversation_messages reads one turn in full", async () => {
  const fullMessage = `第一段\n\n${"A".repeat(600)}`
  const fullReply = `回复一\n\n${"B".repeat(700)}`
  const conversations = fakeConversations({
    readConversationTurns: async () => ({
      turns: [
        {
          turn: 1,
          message: { message_id: "1", role: "user", text: "第一轮", steps: [], at: "t1" },
          replies: [],
          status: "unknown",
        },
        {
          turn: 2,
          message: {
            message_id: "2",
            role: "user",
            text: fullMessage,
            steps: [],
            at: "t2",
          },
          replies: [
            {
              message_id: "3",
              role: "assistant",
              text: fullReply,
              steps: [{ kind: "tool", title: "读取", text: "OK", raw: { secret: true } }],
              at: "t3",
              raw: { secret: true },
            },
            {
              message_id: "4",
              role: "assistant",
              text: "第二条回复",
              steps: [],
              at: "t4",
            },
          ],
          status: "completed",
        },
      ],
      complete: true,
      messageCount: 4,
      oldestIndex: "1",
      newestIndex: "4",
    }),
  })
  const tools = minimalTools({ conversations })

  const result = await tools.conversation_messages.execute({
    conversation_id: CONVERSATION_ID,
    turn: 2,
  })
  assert.deepEqual(result, {
    ok: true,
    conversation_id: CONVERSATION_ID,
    turn: 2,
    status: "completed",
    message: {
      message_id: "2",
      role: "user",
      text: fullMessage,
      steps: [],
      at: "t2",
    },
    replies: [
      {
        message_id: "3",
        role: "assistant",
        text: fullReply,
        steps: [{ kind: "tool", title: "读取", text: "OK" }],
        at: "t3",
      },
      {
        message_id: "4",
        role: "assistant",
        text: "第二条回复",
        steps: [],
        at: "t4",
      },
    ],
  })
  assert.equal(result.message.text.length > 500, true)
  assert.equal(JSON.stringify(result).includes("secret"), false)
})

test("conversation_messages supports turn ranges and reports window bounds", async () => {
  const turns = Array.from({ length: 25 }, (_value, index) => ({
    turn: index + 1,
    message: {
      message_id: String(index + 1),
      role: "user",
      text: `第 ${index + 1} 轮`,
      steps: [],
      at: `t${index + 1}`,
    },
    replies: [],
    status: "unknown",
  }))
  const conversations = fakeConversations({
    readConversationTurns: async () => ({
      turns,
      complete: true,
      messageCount: 25,
      oldestIndex: "1",
      newestIndex: "25",
    }),
  })
  const tools = minimalTools({ conversations })

  const recent = await tools.conversation_messages.execute({
    conversation_id: CONVERSATION_ID,
  })
  assert.equal(recent.total_turns, 25)
  assert.equal(recent.from_turn, 6)
  assert.equal(recent.to_turn, 25)
  assert.equal(recent.turns.length, 20)
  assert.equal(recent.has_more_before, true)
  assert.equal(recent.has_more_after, false)

  const range = await tools.conversation_messages.execute({
    conversation_id: CONVERSATION_ID,
    from_turn: 2,
    to_turn: 4,
  })
  assert.deepEqual(range.turns.map((item) => item.turn), [2, 3, 4])
  assert.equal(range.from_turn, 2)
  assert.equal(range.to_turn, 4)
  assert.equal(range.has_more_before, true)
  assert.equal(range.has_more_after, true)
})

test("conversation_messages reports turn_not_found and rejects mixed ranges", async () => {
  const conversations = fakeConversations({
    readConversationTurns: async () => ({
      turns: [
        {
          turn: 1,
          message: { message_id: "1", role: "user", text: "第一轮", steps: [], at: "t1" },
          replies: [],
          status: "unknown",
        },
      ],
      complete: true,
      messageCount: 1,
      oldestIndex: "1",
      newestIndex: "1",
    }),
  })
  const tools = minimalTools({ conversations })

  const missing = await tools.conversation_messages.execute({
    conversation_id: CONVERSATION_ID,
    turn: 9,
  })
  assert.deepEqual(missing, {
    ok: false,
    error: { code: "turn_not_found", message: "第 9 轮不存在" },
  })

  const before = conversations.calls.length
  const mixed = await tools.conversation_messages.execute({
    conversation_id: CONVERSATION_ID,
    turn: 1,
    limit: 5,
  })
  assert.equal(mixed.ok, false)
  assert.equal(mixed.error.code, "invalid_argument")
  assert.equal(conversations.calls.length, before)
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

test("message_send requires a workspace when creating a conversation", async () => {
  const conversations = fakeConversations()
  const projects = fakeProjects()
  const tools = minimalTools({ conversations, projects })

  const result = await tools.message_send.execute({ message: "hello" })
  assert.equal(result.ok, false)
  assert.equal(result.error.code, "workspace_required")
  assert.match(result.error.message, /workspace/)
  assert.match(result.error.message, /绝对路径/)
  assert.deepEqual(Object.keys(result.error), ["code", "message"])
  assert.equal(conversations.calls.length, 0)
  assert.equal(projects.calls.length, 0)
})

test("message_send preserves send_uncertain without leaking internals", async () => {
  const conversations = fakeConversations({
    sendMessage: async () => {
      throw Object.assign(new Error("送达结果待确认"), {
        code: "send_uncertain",
        raw: { secret: true },
        dispatch: { remote: true },
      })
    },
  })
  const tools = minimalTools({ conversations })

  const result = await tools.message_send.execute({
    workspace: "E:\\repo",
    message: "hello",
  })
  assert.deepEqual(result, {
    ok: false,
    error: { code: "send_uncertain", message: "送达结果待确认" },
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

test("model_list returns the default model and whitelisted fields", async () => {
  const conversations = fakeConversations({
    listModels: async (_session, options) => {
      assert.deepEqual(options, { refresh: true })
      return [
        {
          id: DEFAULT_MODEL,
          name: "DeepSeek V4.1 Flash",
          efforts: ["low", "medium", "high", "xhigh", "max"],
          default_effort: "max",
          context: 300000,
          recommended: true,
          rate: 0.01,
          free: false,
          rate_text: "限时优惠 0.01x",
          key: "secret-key",
          extraParams: { secret: true },
        },
        {
          id: "kimi-k3",
          name: "Kimi K3",
          efforts: ["high", "max"],
          default_effort: "high",
          context: 262144,
          recommended: false,
          free: true,
          key: "secret-key-2",
        },
      ]
    },
  })
  const tools = minimalTools({ conversations })

  const result = await tools.model_list.execute({ refresh: true })
  assert.deepEqual(result, {
    ok: true,
    default_model: DEFAULT_MODEL,
    default_effort: "max",
    models: [
      {
        id: DEFAULT_MODEL,
        name: "DeepSeek V4.1 Flash",
        efforts: ["low", "medium", "high", "xhigh", "max"],
        default_effort: "max",
        recommended: true,
        context: 300000,
        rate: 0.01,
        free: false,
        rate_text: "限时优惠 0.01x",
      },
      {
        id: "kimi-k3",
        name: "Kimi K3",
        efforts: ["high", "max"],
        default_effort: "high",
        recommended: false,
        context: 262144,
        free: true,
      },
    ],
  })
  assert.doesNotMatch(JSON.stringify(result), /secret-key|extraParams|"key"/)
  assert.deepEqual(conversations.calls[0], ["listModels", session, { refresh: true }])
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
    readConversationTurns: async () => {
      throw noisyError()
    },
    latestAssistantMessage: async () => {
      throw noisyError()
    },
    sendMessage: async () => {
      throw noisyError()
    },
    listModels: async () => {
      throw noisyError()
    },
  })
  const projects = fakeProjects({
    ensure: async () => {
      throw noisyError()
    },
  })
  const tools = minimalTools({ conversations, projects })

  const results = [
    await tools.project_ensure.execute({ workspace: "E:\\repo" }),
    await tools.conversation_list.execute({}),
    await tools.conversation_messages.execute({ conversation_id: CONVERSATION_ID }),
    await tools.message_send.execute({ workspace: "E:\\repo", message: "hello" }),
    await tools.message_status.execute({ conversation_id: CONVERSATION_ID }),
    await tools.model_list.execute({}),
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
    await tools.conversation_list.execute({
      project_id: PROJECT_ID,
      workspace: "E:\\repo",
    }),
    await tools.conversation_messages.execute({}),
    await tools.conversation_messages.execute({
      conversation_id: CONVERSATION_ID,
      turn: 2,
      from_turn: 1,
    }),
    await tools.conversation_messages.execute({
      conversation_id: CONVERSATION_ID,
      from_turn: 3,
      to_turn: 2,
    }),
    await tools.message_send.execute({ message: "   " }),
    await tools.message_status.execute({ conversation_id: "not-an-id" }),
    await tools.model_list.execute({ refresh: "yes" }),
  ]
  for (const result of results) {
    assert.equal(result.ok, false)
    assert.equal(result.error.code, "invalid_argument")
    assert.deepEqual(Object.keys(result.error), ["code", "message"])
  }
  assert.equal(conversations.calls.length, 0)
  assert.equal(projects.calls.length, 0)
})
