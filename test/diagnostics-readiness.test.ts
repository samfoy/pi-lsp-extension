import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { FileSync } from "../src/file-sync.js";
import { LspClient } from "../src/lsp-client.js";
import { LspManager, type ServerConfig } from "../src/lsp-manager.js";
import { createDiagnosticsTool } from "../src/tools/diagnostics.js";
import type { TreeSitterManager } from "../src/tree-sitter/parser-manager.js";

const FAKE_LSP = fileURLToPath(new URL("./fixtures/fake-lsp.mjs", import.meta.url));

interface TestTimeouts {
  firstPublishTimeoutMs?: number;
  freshPublishTimeoutMs?: number;
  pollIntervalMs?: number;
}

async function createLspHarness(
  t: TestContext,
  fakeEnv: Record<string, string>,
  timeouts: TestTimeouts = {},
) {
  const rootDir = mkdtempSync(join(tmpdir(), "pi-lsp-diagnostics-readiness-"));
  const server: ServerConfig = {
    command: process.execPath,
    args: [FAKE_LSP],
    env: fakeEnv,
  };
  const manager = new LspManager(rootDir, { python: server });
  const fileSync = new FileSync(manager);
  const tool: any = createDiagnosticsTool(manager, null, {
    ensureOpenForDiagnostics: (filePath: string) => fileSync.ensureOpenForDiagnostics(filePath),
    firstPublishTimeoutMs: 500,
    freshPublishTimeoutMs: 500,
    pollIntervalMs: 5,
    ...timeouts,
  });
  t.after(async () => {
    await manager.shutdownAll();
    rmSync(rootDir, { recursive: true, force: true });
  });

  let client: LspClient | null = null;
  for (let attempt = 0; attempt < 100 && !client; attempt++) {
    client = await manager.getClientForFile(join(rootDir, "startup.py"));
    if (!client) await sleep(10);
  }
  assert.ok(client, "fake LSP server did not start");
  return { rootDir, manager, fileSync, client, tool };
}

async function execute(tool: any, path: string): Promise<any> {
  return tool.execute("diagnostics-test", { path });
}

function resultText(result: any): string {
  return result.content.map((item: any) => item.type === "text" ? item.text : "").join("\n");
}

test("LspClient tracks internal publish generations and resets them on close/reopen", () => {
  const notifications = new Map<string, (params: any) => void>();
  const client = new LspClient({
    command: "unused",
    args: [],
    rootDir: process.cwd(),
    languageId: "python",
  });
  (client as any).connection = {
    sendNotification() {},
    onNotification(method: string, handler: (params: any) => void) { notifications.set(method, handler); },
    onRequest() {},
    onError() {},
    onClose() {},
  };
  (client as any)._initialized = true;
  (client as any).registerConnectionHandlers();
  const publish = notifications.get("textDocument/publishDiagnostics")!;
  const uri = "file:///workspace/generations.py";

  client.didOpen(uri, "python", 1, "before = 1\n");
  assert.equal(client.hasReceivedPublish(uri), false);
  assert.equal(client.hasFreshDiagnostics(uri), false);
  assert.equal(client.publishedFileCount, 0);

  // The optional server version is deliberately unrelated: internal generations drive freshness.
  publish({ uri, diagnostics: [], version: 999 });
  assert.equal(client.hasReceivedPublish(uri), true);
  assert.equal(client.hasFreshDiagnostics(uri), true);
  assert.equal(client.publishedFileCount, 1);

  client.didChange(uri, 2, "after = 2\n");
  assert.equal(client.hasReceivedPublish(uri), true);
  assert.equal(client.hasFreshDiagnostics(uri), false);
  publish({ uri, diagnostics: [], version: 1 });
  assert.equal(client.hasFreshDiagnostics(uri), true);

  client.didClose(uri);
  assert.equal(client.hasReceivedPublish(uri), false);
  assert.equal(client.hasFreshDiagnostics(uri), false);
  assert.equal(client.publishedFileCount, 0);

  client.didOpen(uri, "python", 1, "reopened = true\n");
  assert.equal(client.hasReceivedPublish(uri), false);
  assert.equal(client.hasFreshDiagnostics(uri), false);
  assert.equal(client.publishedFileCount, 0);
});

test("first diagnostics call opens a never-read dirty file and returns its real error", { timeout: 10_000 }, async (t) => {
  const { rootDir, fileSync, client, tool } = await createLspHarness(t, {
    FAKE_LSP_DIAGNOSTICS: "content",
    FAKE_LSP_DIAGNOSTICS_DELAY_MS: "30",
  });
  const filePath = join(rootDir, "dirty.py");
  const uri = pathToFileURL(filePath).href;
  writeFileSync(filePath, "ERROR = 'dirty'\n");

  const result = await execute(tool, filePath);
  const text = resultText(result);

  assert.match(text, /fake error: ERROR = 'dirty'/);
  assert.doesNotMatch(text, /No diagnostics \(clean\)/);
  assert.equal(fileSync.trackedCount, 1, "diagnostics did not open the untracked file");
  assert.equal(fileSync.getTrackedVersion(uri), 1);
  assert.equal(client.hasReceivedPublish(uri), true);
  assert.equal(client.hasFreshDiagnostics(uri), true);
  assert.equal(result.details.ready, true);
});

test("a clean file is clean only after an actual empty publish", { timeout: 10_000 }, async (t) => {
  const { rootDir, client, tool } = await createLspHarness(t, {
    FAKE_LSP_DIAGNOSTICS: "empty",
    FAKE_LSP_DIAGNOSTICS_DELAY_MS: "40",
  });
  const filePath = join(rootDir, "clean.py");
  const uri = pathToFileURL(filePath).href;
  writeFileSync(filePath, "value = 1\n");

  const result = await execute(tool, filePath);

  assert.match(resultText(result), /No diagnostics \(clean\)/);
  assert.equal(client.hasReceivedPublish(uri), true, "clean was returned before publishDiagnostics");
  assert.equal(client.hasFreshDiagnostics(uri), true);
  assert.deepEqual(result.details, { count: 0, ready: true });
});

test("no publish before the first-publish deadline is an explicit pending error, not clean", { timeout: 10_000 }, async (t) => {
  const { rootDir, tool } = await createLspHarness(t, {
    FAKE_LSP_DIAGNOSTICS: "content",
    FAKE_LSP_DIAGNOSTICS_DELAY_MS: "1000",
  }, { firstPublishTimeoutMs: 40 });
  const filePath = join(rootDir, "pending.py");
  writeFileSync(filePath, "ERROR = 'pending'\n");

  const started = Date.now();
  const result = await execute(tool, filePath);
  const elapsed = Date.now() - started;
  const text = resultText(result);

  assert.ok(elapsed < 500, `first-publish wait was not bounded: ${elapsed}ms`);
  assert.equal(result.isError, true);
  assert.equal(result.details.pending, true);
  assert.equal(result.details.ready, false);
  assert.match(text, /not (?:a )?clean/i);
  assert.doesNotMatch(text, /No diagnostics \(clean\)/);
});

test("an empty publish during the first-publish wait wakes diagnostics promptly", { timeout: 10_000 }, async (t) => {
  const { rootDir, tool } = await createLspHarness(t, {
    FAKE_LSP_DIAGNOSTICS: "empty",
    FAKE_LSP_DIAGNOSTICS_DELAY_MS: "75",
  }, { firstPublishTimeoutMs: 1200 });
  const filePath = join(rootDir, "wake.py");
  writeFileSync(filePath, "value = 1\n");

  const started = Date.now();
  const result = await execute(tool, filePath);
  const elapsed = Date.now() - started;

  assert.ok(elapsed < 750, `empty publish did not wake the wait promptly: ${elapsed}ms`);
  assert.match(resultText(result), /No diagnostics \(clean\)/);
  assert.equal(result.details.ready, true);
  assert.equal(result.details.pending, undefined);
});

test("after didChange, diagnostics wait for the new generation instead of returning stale errors", { timeout: 10_000 }, async (t) => {
  const { rootDir, fileSync, client, tool } = await createLspHarness(t, {
    FAKE_LSP_DIAGNOSTICS: "content",
    FAKE_LSP_DIAGNOSTICS_DELAY_MS: "60",
  }, { freshPublishTimeoutMs: 1000 });
  const filePath = join(rootDir, "fresh.py");
  const uri = pathToFileURL(filePath).href;
  writeFileSync(filePath, "ERROR = 'old'\n");
  const initial = await execute(tool, filePath);
  assert.match(resultText(initial), /ERROR = 'old'/);

  writeFileSync(filePath, "value = 1\n");
  await fileSync.handleFileWrite(filePath);
  const result = await execute(tool, filePath);

  assert.match(resultText(result), /No diagnostics \(clean\)/);
  assert.doesNotMatch(resultText(result), /ERROR = 'old'/);
  assert.equal(client.hasFreshDiagnostics(uri), true);
  assert.equal(result.details.ready, true);
  assert.equal(result.details.freshness_pending, undefined);
});

test("a post-edit freshness timeout can return stale errors only with freshness metadata", { timeout: 10_000 }, async (t) => {
  const { rootDir, fileSync, tool } = await createLspHarness(t, {
    FAKE_LSP_DIAGNOSTICS: "content",
    FAKE_LSP_DIAGNOSTICS_DELAY_MS: "150",
  }, { freshPublishTimeoutMs: 25 });
  const filePath = join(rootDir, "stale-errors.py");
  writeFileSync(filePath, "ERROR = 'old'\n");
  await execute(tool, filePath);

  writeFileSync(filePath, "ERROR = 'new'\n");
  await fileSync.handleFileWrite(filePath);
  const result = await execute(tool, filePath);
  const text = resultText(result);

  assert.match(text, /ERROR = 'old'/);
  assert.doesNotMatch(text, /fake error: ERROR = 'new'/);
  assert.match(text, /stale|not fresh/i);
  assert.equal(result.details.freshness_pending, true);
  assert.equal(result.details.ready, false);
});

test("a post-edit freshness timeout never turns a stale empty publish into clean", { timeout: 10_000 }, async (t) => {
  const { rootDir, fileSync, tool } = await createLspHarness(t, {
    FAKE_LSP_DIAGNOSTICS: "content",
    FAKE_LSP_DIAGNOSTICS_DELAY_MS: "150",
  }, { freshPublishTimeoutMs: 25 });
  const filePath = join(rootDir, "stale-empty.py");
  writeFileSync(filePath, "value = 1\n");
  await execute(tool, filePath);

  writeFileSync(filePath, "ERROR = 'new'\n");
  await fileSync.handleFileWrite(filePath);
  const result = await execute(tool, filePath);
  const text = resultText(result);

  assert.equal(result.isError, true);
  assert.equal(result.details.freshness_pending, true);
  assert.equal(result.details.ready, false);
  assert.match(text, /not (?:a )?clean/i);
  assert.doesNotMatch(text, /No diagnostics \(clean\)/);
});

test("tree-sitter-only output is explicitly not type checking", async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), "pi-lsp-diagnostics-tree-sitter-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const filePath = join(rootDir, "syntax.py");
  writeFileSync(filePath, "value = 1\n");
  const manager = {
    getClientForFile: async () => null,
    getLanguageId: () => undefined,
    resolvePath: (path: string) => resolve(rootDir, path),
    getUnavailableReason: () => "unavailable",
  } as unknown as LspManager;
  const treeSitter = {
    getLanguageId: () => "python",
    hasGrammar: () => true,
    parse: async () => ({ rootNode: { isError: false, isMissing: false, hasError: false } }),
  } as unknown as TreeSitterManager;
  const tool: any = createDiagnosticsTool(manager, treeSitter);

  const result = await execute(tool, filePath);

  assert.match(resultText(result), /syntax only, no type checking/);
  assert.equal(result.details.tree_sitter_only, true);
});

test("workspace diagnostics report zero published files without claiming workspace coverage", { timeout: 10_000 }, async (t) => {
  const { tool } = await createLspHarness(t, { FAKE_LSP_DIAGNOSTICS: "none" });

  const result = await execute(tool, "*");
  const text = resultText(result);

  assert.equal(result.details.files_published, 0);
  assert.match(text, /0 files|no files/i);
  assert.match(text, /not (?:been )?checked/i);
  assert.doesNotMatch(text, /No diagnostics across/);
});

test("workspace diagnostics include the published-file count", { timeout: 10_000 }, async (t) => {
  const { rootDir, tool } = await createLspHarness(t, { FAKE_LSP_DIAGNOSTICS: "empty" });
  const filePath = join(rootDir, "published.py");
  writeFileSync(filePath, "value = 1\n");
  await execute(tool, filePath);

  const result = await execute(tool, "*");

  assert.equal(result.details.files_published, 1);
  assert.match(resultText(result), /1 file.*published|published.*1 file/i);
});
