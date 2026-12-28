import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import lspExtension from "../src/index.js";
import { FileSync } from "../src/file-sync.js";
import type { LspClient } from "../src/lsp-client.js";
import type { LspManager } from "../src/lsp-manager.js";
import { syntheticDotLocks } from "../src/tools/completions.js";

const FAKE_LSP = fileURLToPath(new URL("./fixtures/fake-lsp.mjs", import.meta.url));

interface NotificationRecord {
  method: string;
  params: any;
}

type ExtensionHandler = (event: any, ctx: any) => any;

function readNotifications(logPath: string): NotificationRecord[] {
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, "utf-8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

async function waitFor(condition: () => boolean, description: string): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${description}`);
    await sleep(5);
  }
}

async function createExtensionHarness(
  t: TestContext,
  options: { waitForInitialization?: boolean; initializeDelayMs?: number } = {},
) {
  const rootDir = mkdtempSync(join(tmpdir(), "pi-lsp-file-events-"));
  const logPath = join(rootDir, "fake-lsp-notifications.jsonl");
  writeFileSync(join(rootDir, ".pi-lsp.json"), JSON.stringify({
    autoStart: ["python"],
    autoInjectDiagnostics: false,
    servers: {
      python: {
        command: process.execPath,
        args: [FAKE_LSP],
        env: {
          FAKE_LSP_DIAGNOSTICS: "none",
          FAKE_LSP_NOTIFICATION_LOG: logPath,
          ...(options.initializeDelayMs !== undefined
            ? { FAKE_LSP_INITIALIZE_DELAY_MS: String(options.initializeDelayMs) }
            : {}),
        },
      },
    },
  }));

  const handlers = new Map<string, ExtensionHandler[]>();
  const ctx = {
    cwd: rootDir,
    ui: {
      notify() {},
      setStatus() {},
      theme: { fg: (_color: string, text: string) => text },
    },
  };
  lspExtension({
    events: { on() {} },
    registerTool() {},
    registerCommand() {},
    on(event: string, handler: ExtensionHandler) {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    },
  } as any);

  t.after(async () => {
    for (const handler of handlers.get("session_shutdown") ?? []) await handler({}, ctx);
    rmSync(rootDir, { recursive: true, force: true });
  });

  for (const handler of handlers.get("session_start") ?? []) await handler({}, ctx);
  if (options.waitForInitialization !== false) {
    await waitFor(
      () => readNotifications(logPath).some(({ method }) => method === "initialized"),
      "fake LSP initialization",
    );
  }

  const emit = async (eventName: string, event: Record<string, unknown>) => {
    for (const handler of handlers.get(eventName) ?? []) await handler(event, ctx);
  };

  return {
    rootDir,
    logPath,
    clear() {
      writeFileSync(logPath, "");
    },
    notifications() {
      return readNotifications(logPath);
    },
    async toolCall(toolCallId: string, path: string) {
      await emit("tool_call", {
        type: "tool_call",
        toolName: "write",
        toolCallId,
        input: { path, content: "unused by observer" },
      });
    },
    async toolResult(toolName: string, toolCallId: string, input: Record<string, unknown>, isError = false) {
      await emit("tool_result", {
        type: "tool_result",
        toolName,
        toolCallId,
        input,
        content: [],
        details: undefined,
        isError,
      });
    },
    async notificationsAfterSave() {
      await waitFor(
        () => readNotifications(logPath).some(({ method }) => method === "textDocument/didSave"),
        "didSave notification",
      );
      // didSave and watched-file notifications share one ordered stream. Allow the
      // fake server to consume the following frame before taking the assertion snapshot.
      await sleep(25);
      return readNotifications(logPath);
    },
  };
}

function expectedOpen(uri: string, text: string, type: 1 | 2): NotificationRecord[] {
  return [
    {
      method: "textDocument/didOpen",
      params: { textDocument: { uri, languageId: "python", version: 1, text } },
    },
    {
      method: "textDocument/didSave",
      params: { textDocument: { uri }, text },
    },
    {
      method: "workspace/didChangeWatchedFiles",
      params: { changes: [{ uri, type }] },
    },
  ];
}

test("Pi write/edit events emit standard watched-file notifications", { timeout: 15_000 }, async (t) => {
  const harness = await createExtensionHarness(t);

  await t.test("first write of a positively new Python file emits open, save, then one Created", async () => {
    const filePath = join(harness.rootDir, "new-module.py");
    const uri = pathToFileURL(filePath).href;
    const text = "value = 1\n";
    harness.clear();

    await harness.toolCall("write-new", filePath);
    writeFileSync(filePath, text);
    await harness.toolResult("write", "write-new", { path: filePath, content: text });

    assert.deepEqual(await harness.notificationsAfterSave(), expectedOpen(uri, text, 1));
  });

  await t.test("overwriting an existing but untracked Python file emits Changed, never Created", async () => {
    const filePath = join(harness.rootDir, "existing-untracked.py");
    const uri = pathToFileURL(filePath).href;
    writeFileSync(filePath, "before = 1\n");
    const text = "after = 2\n";
    harness.clear();

    await harness.toolCall("write-existing", filePath);
    writeFileSync(filePath, text);
    await harness.toolResult("write", "write-existing", { path: filePath, content: text });

    assert.deepEqual(await harness.notificationsAfterSave(), expectedOpen(uri, text, 2));
  });

  await t.test("a missing pre-write record conservatively emits Changed", async () => {
    const filePath = join(harness.rootDir, "unknown-precondition.py");
    const uri = pathToFileURL(filePath).href;
    const text = "unknown = true\n";
    writeFileSync(filePath, text);
    harness.clear();

    await harness.toolResult("write", "write-without-call", { path: filePath, content: text });

    assert.deepEqual(await harness.notificationsAfterSave(), expectedOpen(uri, text, 2));
  });

  await t.test("editing a tracked Python file emits change, save, then one Changed", async () => {
    const filePath = join(harness.rootDir, "new-module.py");
    const uri = pathToFileURL(filePath).href;
    const text = "value = 2\n";
    writeFileSync(filePath, text);
    harness.clear();

    await harness.toolResult("edit", "edit-existing", { path: filePath, oldText: "value = 1", newText: "value = 2" });

    assert.deepEqual(await harness.notificationsAfterSave(), [
      {
        method: "textDocument/didChange",
        params: { textDocument: { uri, version: 2 }, contentChanges: [{ text }] },
      },
      {
        method: "textDocument/didSave",
        params: { textDocument: { uri }, text },
      },
      {
        method: "workspace/didChangeWatchedFiles",
        params: { changes: [{ uri, type: 2 }] },
      },
    ]);
  });

  await t.test("non-Python files do not emit Python watched-file events", async () => {
    const filePath = join(harness.rootDir, "notes.txt");
    const text = "not Python\n";
    harness.clear();

    await harness.toolCall("write-text", filePath);
    writeFileSync(filePath, text);
    await harness.toolResult("write", "write-text", { path: filePath, content: text });
    await sleep(25);

    assert.deepEqual(harness.notifications(), []);
  });

  await t.test("synthetic-dot deferral emits no premature event and preserves Created on retry", async () => {
    const filePath = join(harness.rootDir, "synthetic.py");
    const uri = pathToFileURL(filePath).href;
    const text = "synthetic = true\n";
    syntheticDotLocks.add(uri);
    t.after(() => syntheticDotLocks.delete(uri));
    harness.clear();

    await harness.toolCall("write-synthetic", filePath);
    writeFileSync(filePath, text);
    await harness.toolResult("write", "write-synthetic", { path: filePath, content: text });
    await sleep(25);
    assert.deepEqual(harness.notifications(), []);

    syntheticDotLocks.delete(uri);
    assert.deepEqual(await harness.notificationsAfterSave(), expectedOpen(uri, text, 1));
  });

  await t.test("failed writes emit nothing and consume their pre-write record", async () => {
    const filePath = join(harness.rootDir, "failed-write.py");
    const uri = pathToFileURL(filePath).href;
    const text = "recovered = true\n";
    harness.clear();

    await harness.toolCall("write-failed", filePath);
    await harness.toolResult("write", "write-failed", { path: filePath, content: text }, true);
    await sleep(25);
    assert.deepEqual(harness.notifications(), []);

    writeFileSync(filePath, text);
    await harness.toolResult("write", "write-failed", { path: filePath, content: text });
    assert.deepEqual(await harness.notificationsAfterSave(), expectedOpen(uri, text, 2));
  });

  await t.test("bash rm does not invent a Deleted event", async () => {
    const filePath = join(harness.rootDir, "failed-write.py");
    rmSync(filePath);
    harness.clear();

    await harness.toolResult("bash", "bash-rm", { command: `rm ${filePath}` });
    await sleep(25);

    assert.deepEqual(harness.notifications(), []);
  });
});

test("a write during delayed cold startup eventually emits exactly one open, save, and Created", { timeout: 10_000 }, async (t) => {
  const harness = await createExtensionHarness(t, { waitForInitialization: false, initializeDelayMs: 100 });
  const filePath = join(harness.rootDir, "cold-new-module.py");
  const uri = pathToFileURL(filePath).href;
  const text = "cold = true\n";
  harness.clear();

  await harness.toolCall("write-cold-new", filePath);
  writeFileSync(filePath, text);
  await harness.toolResult("write", "write-cold-new", { path: filePath, content: text });

  await harness.notificationsAfterSave();
  await sleep(150);
  const documentNotifications = harness.notifications().filter(({ method }) =>
    method === "textDocument/didOpen"
    || method === "textDocument/didSave"
    || method === "workspace/didChangeWatchedFiles"
  );
  assert.deepEqual(documentNotifications, expectedOpen(uri, text, 1));
});

test("FileSync reports tracked state by resolved path and language", async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), "pi-lsp-file-events-tracked-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const client = { didOpen() {} } as unknown as LspClient;
  const manager = {
    resolvePath: (filePath: string) => resolve(rootDir, filePath),
    getFileUri: (filePath: string) => pathToFileURL(filePath).href,
    getLanguageId: (filePath: string) => filePath.endsWith(".py") ? "python" : undefined,
    getRunningClient: () => client,
  } as unknown as LspManager;
  const fileSync = new FileSync(manager);
  const filePath = join(rootDir, "tracked.py");
  writeFileSync(filePath, "tracked = true\n");

  assert.equal(fileSync.isPathTrackedForLanguage(filePath, "python"), false);
  await fileSync.handleFileRead(filePath);
  assert.equal(fileSync.isPathTrackedForLanguage(filePath, "python"), true);
  assert.equal(fileSync.isPathTrackedForLanguage(filePath, "typescript"), false);
  assert.equal(fileSync.isPathTrackedForLanguage(join(rootDir, "other.py"), "python"), false);
});
