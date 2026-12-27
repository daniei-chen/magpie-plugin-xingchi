// Incremental, lossless SSE splitter.
// Spec: SSE line endings can be LF (\n), CRLF (\r\n), or CR (\r); events end with a blank line.
// To never corrupt a split \r\n across TCP chunk boundaries, only flush a trailing \r once the next byte arrives.
export class SseSplitter {
  #pending = "" // holds at most trailing "\r"
  #decoder = new TextDecoder("utf-8", { fatal: false })

  push(chunk) {
    let text = typeof chunk === "string" ? chunk : this.#decoder.decode(chunk, { stream: true })
    if (this.#pending) {
      text = this.#pending + text
      this.#pending = ""
    }
    if (text.endsWith("\r")) {
      this.#pending = "\r"
      text = text.slice(0, -1)
    }
    // Normalize CRLF / bare CR to LF in the processing stream only (original chunks remain untouched for forwarding).
    const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n")
    const combined = (this.#rest || "") + normalized
    const blocks = combined.split("\n\n")
    this.#rest = blocks.pop() || ""
    const out = []
    for (const block of blocks) {
      if (!block) continue
      const parsed = parseSseBlock(block)
      if (parsed) out.push(parsed)
    }
    return out
  }

  flush() {
    const tailDecoded = this.#decoder.decode()
    if (tailDecoded) this.#rest = (this.#rest || "") + tailDecoded
    let tail = (this.#rest || "") + this.#pending
    this.#rest = ""
    this.#pending = ""
    tail = tail.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim()
    if (!tail) return []
    const parsed = parseSseBlock(tail)
    return parsed ? [parsed] : []
  }

  #rest = ""
}

function parseSseBlock(text) {
  const lines = text.split("\n")
  let event = ""
  const dataLines = []
  let hasField = false
  for (const line of lines) {
    if (!line || line.startsWith(":")) continue
    const colon = line.indexOf(":")
    const field = colon === -1 ? line : line.slice(0, colon)
    let value = colon === -1 ? "" : line.slice(colon + 1)
    if (value.startsWith(" ")) value = value.slice(1)
    if (field === "event") { event = value; hasField = true }
    else if (field === "data") { dataLines.push(value); hasField = true }
  }
  if (!hasField) return null
  const data = dataLines.join("\n")
  let json
  if (data && data !== "[DONE]") {
    try { json = JSON.parse(data) } catch { json = undefined }
  }
  const type = (json && typeof json.type === "string" ? json.type : "") || event || ""
  return { event, data, json, type }
}
