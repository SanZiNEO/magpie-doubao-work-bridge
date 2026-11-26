import test from "node:test"
import assert from "node:assert/strict"
import path from "node:path"
import { randomUUID } from "node:crypto"
import { findProjectsByWorkspace } from "../../src/projects.mjs"
import { ProviderError } from "../../src/vendor/auth/lib/errors.mjs"

const DEVICE_ID = "4069772062631516"
const DEVICE_NAME = "TEST-PC"
const PROJECT_ID = "38437231171754242"
const WORKSPACE = process.cwd()

function jsonResponse(payload) {
  return {
    ok: true,
    async json() {
      return payload
    },
  }
}

function projectEntry({
  id,
  name,
  workspace = WORKSPACE,
  deviceId = DEVICE_ID,
  deviceName = DEVICE_NAME,
}) {
  return {
    id,
    name,
    status: 1,
    folders: [{
      folder_name: path.basename(workspace),
      workspace,
      is_primary: true,
      folder_device_id: deviceId,
      folder_device_name: deviceName,
    }],
  }
}

function fakeSession(projects = []) {
  const calls = { paths: [], requests: [] }
  return {
    uid: "test-user",
    bot: "7338286299411103781",
    clientInfo: { deviceId: DEVICE_ID },
    launch: { config: { device_name: DEVICE_NAME } },
    calls,
    async ready() {},
    async request(pathname, body, signal) {
      calls.paths.push(pathname)
      calls.requests.push({ pathname, body, signal })
      if (pathname !== "/im/project/list") throw new Error(`unexpected request ${pathname}`)
      return jsonResponse({
        status_code: 0,
        downlink_body: {
          list_projects_downlink_body: { has_more: false, projects },
        },
      })
    },
  }
}

test("findProjectsByWorkspace returns the normalized workspace, device and single match", async () => {
  const controller = new AbortController()
  const session = fakeSession([
    projectEntry({ id: PROJECT_ID, name: "repo" }),
    projectEntry({ id: "38437231171754243", name: "other", workspace: path.join(WORKSPACE, "other") }),
  ])

  const result = await findProjectsByWorkspace(session, {
    workspace: WORKSPACE + path.sep,
    signal: controller.signal,
  })

  assert.deepEqual(Object.keys(result).sort(), ["device", "projects", "workspace"])
  assert.equal(result.workspace, path.resolve(WORKSPACE))
  assert.deepEqual(result.device, { id: DEVICE_ID, name: DEVICE_NAME })
  assert.deepEqual(result.projects.map((project) => project.id), [PROJECT_ID])
  assert.equal(result.projects[0].workspace, WORKSPACE)
  assert.equal(result.projects[0].device_id, DEVICE_ID)
  assert.equal(result.projects[0].verified, true)
  assert.equal(session.calls.requests[0].signal, controller.signal)
})

test("findProjectsByWorkspace returns every matching project sorted by name", async () => {
  const session = fakeSession([
    projectEntry({ id: "38437231171754245", name: "Charlie" }),
    projectEntry({ id: "38437231171754243", name: "Alpha" }),
    projectEntry({ id: "38437231171754244", name: "Bravo" }),
    projectEntry({
      id: "38437231171754246",
      name: "Delta",
      workspace: path.join(WORKSPACE, "elsewhere"),
    }),
    projectEntry({
      id: "38437231171754247",
      name: "Echo",
      deviceId: "4069772062631517",
      deviceName: "OTHER-PC",
    }),
  ])

  const result = await findProjectsByWorkspace(session, { workspace: WORKSPACE })

  assert.deepEqual(
    result.projects.map((project) => project.name),
    ["Alpha", "Bravo", "Charlie"],
  )
  assert.deepEqual(
    result.projects.map((project) => project.id),
    ["38437231171754243", "38437231171754244", "38437231171754245"],
  )
})

test("findProjectsByWorkspace returns an empty array and never creates a project", async () => {
  const session = fakeSession([
    projectEntry({
      id: "38437231171754243",
      name: "other",
      workspace: path.join(WORKSPACE, "other"),
    }),
  ])

  const result = await findProjectsByWorkspace(session, { workspace: WORKSPACE })

  assert.deepEqual(result, {
    workspace: path.resolve(WORKSPACE),
    device: { id: DEVICE_ID, name: DEVICE_NAME },
    projects: [],
  })
  assert.deepEqual(session.calls.paths, ["/im/project/list"])
  assert.equal(session.calls.paths.includes("/im/project/create"), false)
})

test("findProjectsByWorkspace rejects invalid workspaces with invalid_workspace", async () => {
  const cases = [
    "",
    "relative/workspace",
    path.join(WORKSPACE, `.missing-${randomUUID()}`),
  ]

  for (const workspace of cases) {
    const session = fakeSession()
    await assert.rejects(
      () => findProjectsByWorkspace(session, { workspace }),
      (error) => {
        assert.ok(error instanceof ProviderError)
        assert.equal(error.code, "invalid_workspace")
        assert.equal(error.status, 400)
        return true
      },
    )
    assert.deepEqual(session.calls.paths, [])
  }
})
