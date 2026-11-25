import createPlugin from "./src/plugin.mjs"

export default function DoubaoWorkBridge(input = {}) {
  return createPlugin(input ?? {})
}
