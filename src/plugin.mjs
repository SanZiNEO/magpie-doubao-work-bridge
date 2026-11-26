import { createMinTools } from "./min-tools.mjs"
import { createAuth, PROVIDER_ID } from "./auth.mjs"

export default function DoubaoWorkBridge(input = {}) {
  return {
    tool: createMinTools(input ?? {}),
    config(cfg) {
      cfg.provider ??= {}
      cfg.provider[PROVIDER_ID] = {
        ...(cfg.provider[PROVIDER_ID] ?? {}),
        name: "豆包工作外包",
        models: {},
      }
    },
    auth: createAuth(input ?? {}),
  }
}
