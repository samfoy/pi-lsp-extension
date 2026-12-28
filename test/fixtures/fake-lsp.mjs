// Minimal LSP server over stdio for tests: answers initialize and hover, null for anything else.
// Set FAKE_LSP_DIAGNOSTICS=empty or content to publish on didOpen/didChange.
// FAKE_LSP_DIAGNOSTICS_DELAY_MS delays those publications; content mode reports lines containing ERROR.
// FAKE_LSP_NOTIFICATION_LOG records each incoming notification as JSON-lines method/params.
import { appendFileSync } from "node:fs";

let buf = Buffer.alloc(0);
const documents = new Map();
const diagnosticsMode = process.env.FAKE_LSP_DIAGNOSTICS ?? "none";
const configuredDelay = Number(process.env.FAKE_LSP_DIAGNOSTICS_DELAY_MS ?? 0);
const diagnosticsDelayMs = Number.isFinite(configuredDelay) ? Math.max(0, configuredDelay) : 0;
const configuredInitializeDelay = Number(process.env.FAKE_LSP_INITIALIZE_DELAY_MS ?? 0);
const initializeDelayMs = Number.isFinite(configuredInitializeDelay) ? Math.max(0, configuredInitializeDelay) : 0;
const configuredOpenDelay = Number(process.env.FAKE_LSP_DIAGNOSTICS_OPEN_DELAY_MS ?? diagnosticsDelayMs);
const openDiagnosticsDelayMs = Number.isFinite(configuredOpenDelay) ? Math.max(0, configuredOpenDelay) : diagnosticsDelayMs;
const configuredChangeDelay = Number(process.env.FAKE_LSP_DIAGNOSTICS_CHANGE_DELAY_MS ?? diagnosticsDelayMs);
const changeDiagnosticsDelayMs = Number.isFinite(configuredChangeDelay) ? Math.max(0, configuredChangeDelay) : diagnosticsDelayMs;
const send = (msg) => {
  const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...msg }));
  process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
  process.stdout.write(body);
};
const publishDiagnostics = (uri, text, delayMs) => {
  if (diagnosticsMode === "none") return;
  const diagnostics = diagnosticsMode === "content" && text.includes("ERROR")
    ? [{
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
        severity: 1,
        source: "fake-lsp",
        message: `fake error: ${text.trim()}`,
      }]
    : [];
  setTimeout(() => {
    send({ method: "textDocument/publishDiagnostics", params: { uri, diagnostics } });
  }, delayMs);
};
const handle = ({ id, method, params }) => {
  if (method === "exit") process.exit(0);
  if (id === undefined && method && process.env.FAKE_LSP_NOTIFICATION_LOG) {
    appendFileSync(process.env.FAKE_LSP_NOTIFICATION_LOG, `${JSON.stringify({ method, params })}\n`);
  }
  if (method === "textDocument/didOpen") {
    const { uri, text } = params.textDocument;
    documents.set(uri, text);
    publishDiagnostics(uri, text, openDiagnosticsDelayMs);
    return;
  }
  if (method === "textDocument/didChange") {
    const uri = params.textDocument.uri;
    const text = params.contentChanges.at(-1)?.text ?? documents.get(uri) ?? "";
    documents.set(uri, text);
    publishDiagnostics(uri, text, changeDiagnosticsDelayMs);
    return;
  }
  if (method === "textDocument/didClose") {
    documents.delete(params.textDocument.uri);
    return;
  }
  if (id === undefined || !method) return;
  if (method === "initialize") {
    const respond = () => send({ id, result: { capabilities: { hoverProvider: true } } });
    if (initializeDelayMs > 0) setTimeout(respond, initializeDelayMs);
    else respond();
  }
  else if (method === "textDocument/hover") {
    const { line, character } = params.position;
    send({ id, result: { contents: { kind: "plaintext", value: `fake hover ${line}:${character}` } } });
  } else send({ id, result: null });
};
process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    const end = buf.indexOf("\r\n\r\n");
    if (end < 0) return;
    const len = Number(/Content-Length: (\d+)/i.exec(buf.subarray(0, end).toString())[1]);
    if (buf.length < end + 4 + len) return;
    handle(JSON.parse(buf.subarray(end + 4, end + 4 + len).toString()));
    buf = buf.subarray(end + 4 + len);
  }
});
process.stdin.on("end", () => process.exit(0));
// LspClient.shutdown() queues `exit` and SIGTERMs at once; like a real server, live on to read it.
process.on("SIGTERM", () => {});
