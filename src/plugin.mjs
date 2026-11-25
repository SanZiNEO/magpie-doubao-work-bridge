import { createMinTools } from "./min-tools.mjs"

export default function DoubaoWorkBridge(input = {}) {
  return {
    tool: createMinTools(input ?? {}),
  }
}
