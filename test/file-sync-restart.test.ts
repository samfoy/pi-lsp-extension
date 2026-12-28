import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test, type TestContext } from "node:test";
import lspExtension from "../src/index.js";
import { FileSync } from "../src/file-sync.js";
import type { LspClient } from "../src/lsp-client.js";
import { LspManager, type ServerConfig } from "../src/lsp-manager.js";
import { createDiagnosticsTool } from "../src/tools/diagnostics.js";

const FAKE_LSP = fileURLToPath(new URL("./fixtures/fake-lsp.mjs", import.meta.url));

type RecordedNotification =
  | { method: "didOpen"; uri: string; languageId: string; version: number; text: string }
  | { method: "didChange"; uri: string; version: number; text: string }
  | { method: "didSave"; uri: string; text?: string }
  | { method: "didClose"; uri: string };

class RecordingClient {
  notifications: RecordedNotification[] = [];

  didOpen(uri: string, languageId: string, version: number, text: string): void {
    this.notifications.push({ method: "didOpen", uri, languageId, version, text });
  }

  didChange(uri: string, version: number, text: string): void {
    this.notifications.push({ method: "didChange", uri, version, text });
  }

  didSave(uri: string, text?: string): void {
    this.notifications.push({ method: "didSave", uri, text });
  }

  didClose(uri: string): void {
    this.notifications.push({ method: "didClose", uri });
  }
}

class FailingOpenClient extends RecordingClient {
  constructor(private readonly failingUri: string) {
    super();
  }

  override didOpen(uri: string, languageId: string, version: number, text: string): void {
    if (uri === this.failingUri) throw new Error("expected didOpen failure");
    super.didOpen(uri, languageId, version, text);
  }
}

function languageForPath(filePath: string): string | undefined {
  if (filePath.endsWith(".py")) return "python";
  if (filePath.endsWith(".ts")) return "typescript";
  return undefined;
}

function createFileSync(t: TestContext, maxTracked?: number) {
  const rootDir = mkdtempSync(join(tmpdir(), "pi-lsp-file-sync-restart-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const clients = new Map<string, RecordingClient>();
  const manager = {
    resolvePath: (filePath: string) => resolve(rootDir, filePath),
    getFileUri: (filePath: string) => pathToFileURL(filePath).href,
    getLanguageId: languageForPath,
    getRunningClient: (languageId: string) => (clients.get(languageId) ?? null) as unknown as LspClient | null,
    getClientForFile: async (filePath: string) => {
      const languageId = languageForPath(filePath);
      return (languageId ? clients.get(languageId) : null) as unknown as LspClient | null;
    },
    getConfiguredLanguages: () => ["python", "typescript"],
    isServerStarting: () => false,
  } as unknown as LspManager;

  return {
    rootDir,
    clients,
    fileSync: new FileSync(manager, maxTracked),
    setClient(languageId: string, client: RecordingClient) {
      clients.set(languageId, client);
    },
  };
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolvePromise!: (value: T) => void;
  const promise = new Promise<T>((resolve) => { resolvePromise = resolve; });
  return { promise, resolve: resolvePromise };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

function stubRestartResynchronization(
  t: TestContext,
  implementation: (this: FileSync, languageId: string) => Promise<void>,
): void {
  const descriptor = Object.getOwnPropertyDescriptor(FileSync.prototype, "handleServerRestart");
  Object.defineProperty(FileSync.prototype, "handleServerRestart", {
    configurable: true,
    writable: true,
    value: implementation,
  });
  t.after(() => {
    if (descriptor) Object.defineProperty(FileSync.prototype, "handleServerRestart", descriptor);
    else delete (FileSync.prototype as any).handleServerRestart;
  });
}

function createCommandHarness(t: TestContext) {
  const commands = new Map<string, { handler: (args: string, ctx: any) => Promise<void> }>();
  const handlers = new Map<string, Function[]>();
  const notifications: { message: string; level: string }[] = [];
  const statuses: string[] = [];
  const ctx = {
    cwd: process.cwd(),
    ui: {
      notify(message: string, level: string) { notifications.push({ message, level }); },
      setStatus(_key: string, text: string) { statuses.push(text); },
      theme: { fg: (_color: string, text: string) => text },
    },
  };

  lspExtension({
    events: { on() {} },
    registerTool() {},
    registerCommand(name: string, command: { handler: (args: string, ctx: any) => Promise<void> }) {
      commands.set(name, command);
    },
    on(event: string, handler: Function) {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    },
  } as any);

  t.after(async () => {
    for (const handler of handlers.get("session_shutdown") ?? []) await handler();
  });

  return {
    commands,
    handlers,
    notifications,
    statuses,
    ctx,
    async initializeManager() {
      await commands.get("lsp-config")!.handler("python unused", ctx);
      notifications.length = 0;
      statuses.length = 0;
    },
  };
}

test("restart reopens only the selected language and resets only its versions", async (t) => {
  const { rootDir, fileSync, setClient } = createFileSync(t);
  const oldPython = new RecordingClient();
  const newPython = new RecordingClient();
  const typescript = new RecordingClient();
  setClient("python", oldPython);
  setClient("typescript", typescript);
  const pythonPath = join(rootDir, "mixed.py");
  const typescriptPath = join(rootDir, "mixed.ts");
  const pythonUri = pathToFileURL(pythonPath).href;
  const typescriptUri = pathToFileURL(typescriptPath).href;
  writeFileSync(pythonPath, "before = 1\n");
  writeFileSync(typescriptPath, "const before = 1;\n");
  await fileSync.handleFileRead(pythonPath);
  await fileSync.handleFileRead(typescriptPath);
  writeFileSync(pythonPath, "after = 2\n");
  writeFileSync(typescriptPath, "const after = 2;\n");
  await fileSync.handleFileWrite(pythonPath);
  await fileSync.handleFileWrite(typescriptPath);
  assert.equal(fileSync.getTrackedVersion(pythonUri), 2);
  assert.equal(fileSync.getTrackedVersion(typescriptUri), 2);
  oldPython.notifications.length = 0;
  typescript.notifications.length = 0;

  setClient("python", newPython);
  await fileSync.handleServerRestart("python");

  assert.deepEqual(newPython.notifications, [
    { method: "didOpen", uri: pythonUri, languageId: "python", version: 1, text: "after = 2\n" },
  ]);
  assert.deepEqual(oldPython.notifications, []);
  assert.deepEqual(typescript.notifications, []);
  assert.equal(fileSync.getTrackedVersion(pythonUri), 1);
  assert.equal(fileSync.getTrackedVersion(typescriptUri), 2);
  assert.equal(fileSync.trackedCount, 2);
});

test("restart opens five tracked files at version 1 without changes or duplicate LRU entries", async (t) => {
  const { rootDir, fileSync, setClient } = createFileSync(t, 5);
  const oldPython = new RecordingClient();
  const newPython = new RecordingClient();
  setClient("python", oldPython);
  const paths = Array.from({ length: 5 }, (_, index) => join(rootDir, `reopen-${index}.py`));
  for (const [index, filePath] of paths.entries()) {
    writeFileSync(filePath, `value = ${index}\n`);
    await fileSync.handleFileRead(filePath);
  }
  assert.equal(fileSync.trackedCount, 5);

  setClient("python", newPython);
  await fileSync.handleServerRestart("python");

  assert.deepEqual(newPython.notifications, paths.map((filePath, index) => ({
    method: "didOpen",
    uri: pathToFileURL(filePath).href,
    languageId: "python",
    version: 1,
    text: `value = ${index}\n`,
  })));
  assert.equal(newPython.notifications.filter((notification) => notification.method === "didChange").length, 0);
  assert.equal(fileSync.trackedCount, 5);
  for (const filePath of paths) {
    assert.equal(fileSync.getTrackedVersion(pathToFileURL(filePath).href), 1);
  }

  await fileSync.handleFileRead(paths[0]);
  assert.equal(newPython.notifications.length, 5, "an already reopened file was opened twice");
  assert.equal(fileSync.trackedCount, 5);
});

test("restart propagates a partial read failure and preserves failed and unprocessed documents", async (t) => {
  const { rootDir, fileSync, setClient } = createFileSync(t);
  const oldPython = new RecordingClient();
  const newPython = new RecordingClient();
  setClient("python", oldPython);
  const paths = Array.from({ length: 3 }, (_, index) => join(rootDir, `partial-read-${index}.py`));
  for (const [index, filePath] of paths.entries()) {
    writeFileSync(filePath, `value = ${index}\n`);
    await fileSync.handleFileRead(filePath);
  }
  const uris = paths.map((filePath) => pathToFileURL(filePath).href);
  fileSync.setTrackedVersion(uris[0], 4);
  fileSync.setTrackedVersion(uris[1], 5);
  fileSync.setTrackedVersion(uris[2], 6);
  oldPython.notifications.length = 0;
  rmSync(paths[1]);
  setClient("python", newPython);

  await assert.rejects(
    fileSync.handleServerRestart("python"),
    (error: NodeJS.ErrnoException) => {
      assert.equal(error.code, "ENOENT");
      return true;
    },
  );

  assert.equal(fileSync.trackedCount, 3);
  assert.equal(fileSync.getTrackedVersion(uris[0]), 1);
  assert.equal(fileSync.getTrackedVersion(uris[1]), 5);
  assert.equal(fileSync.getTrackedVersion(uris[2]), 6);
  assert.deepEqual(newPython.notifications, [
    { method: "didOpen", uri: uris[0], languageId: "python", version: 1, text: "value = 0\n" },
  ]);
  assert.deepEqual(oldPython.notifications, []);
});

test("restart propagates a partial open failure and preserves failed and unprocessed documents", async (t) => {
  const { rootDir, fileSync, setClient } = createFileSync(t);
  const oldPython = new RecordingClient();
  setClient("python", oldPython);
  const paths = Array.from({ length: 3 }, (_, index) => join(rootDir, `partial-open-${index}.py`));
  for (const [index, filePath] of paths.entries()) {
    writeFileSync(filePath, `value = ${index}\n`);
    await fileSync.handleFileRead(filePath);
  }
  const uris = paths.map((filePath) => pathToFileURL(filePath).href);
  fileSync.setTrackedVersion(uris[0], 4);
  fileSync.setTrackedVersion(uris[1], 5);
  fileSync.setTrackedVersion(uris[2], 6);
  oldPython.notifications.length = 0;
  const newPython = new FailingOpenClient(uris[1]);
  setClient("python", newPython);

  await assert.rejects(fileSync.handleServerRestart("python"), /expected didOpen failure/);

  assert.equal(fileSync.trackedCount, 3);
  assert.equal(fileSync.getTrackedVersion(uris[0]), 1);
  assert.equal(fileSync.getTrackedVersion(uris[1]), 5);
  assert.equal(fileSync.getTrackedVersion(uris[2]), 6);
  assert.deepEqual(newPython.notifications, [
    { method: "didOpen", uri: uris[0], languageId: "python", version: 1, text: "value = 0\n" },
  ]);
  assert.deepEqual(oldPython.notifications, []);
});

test("restart resynchronization without a fresh client rejects and preserves tracked state", async (t) => {
  const { rootDir, clients, fileSync, setClient } = createFileSync(t);
  const oldPython = new RecordingClient();
  setClient("python", oldPython);
  const filePath = join(rootDir, "preserve.py");
  const uri = pathToFileURL(filePath).href;
  writeFileSync(filePath, "value = 1\n");
  await fileSync.handleFileRead(filePath);
  fileSync.setTrackedVersion(uri, 4);
  oldPython.notifications.length = 0;

  clients.delete("python");
  await assert.rejects(fileSync.handleServerRestart("python"), /no running.*client/i);

  assert.equal(fileSync.trackedCount, 1);
  assert.equal(fileSync.getTrackedVersion(uri), 4);
  assert.deepEqual(oldPython.notifications, []);
});

test("the first diagnostics query after restart uses fresh state from the new client", { timeout: 10_000 }, async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), "pi-lsp-restart-readiness-"));
  const server: ServerConfig = {
    command: process.execPath,
    args: [FAKE_LSP],
    env: { FAKE_LSP_DIAGNOSTICS: "content", FAKE_LSP_DIAGNOSTICS_DELAY_MS: "30" },
  };
  const manager = new LspManager(rootDir, { python: server });
  const fileSync = new FileSync(manager);
  const tool: any = createDiagnosticsTool(manager, null, {
    ensureOpenForDiagnostics: (filePath: string) => fileSync.ensureOpenForDiagnostics(filePath),
    firstPublishTimeoutMs: 500,
    freshPublishTimeoutMs: 500,
    pollIntervalMs: 5,
  });
  t.after(async () => {
    await manager.shutdownAll();
    rmSync(rootDir, { recursive: true, force: true });
  });
  const filePath = join(rootDir, "restart.py");
  const uri = pathToFileURL(filePath).href;
  writeFileSync(filePath, "ERROR = 'new server'\n");

  await fileSync.ensureOpenForDiagnostics(filePath);
  const oldClient = manager.getRunningClient("python");
  assert.ok(oldClient);
  const initial = await tool.execute("restart-initial", { path: filePath });
  assert.match(initial.content[0].text, /fake error: ERROR = 'new server'/);
  assert.equal(oldClient.hasFreshDiagnostics(uri), true);

  await manager.restartServer("python");
  const newClient = manager.getRunningClient("python");
  assert.ok(newClient);
  assert.notEqual(newClient, oldClient);
  assert.equal(newClient.hasReceivedPublish(uri), false);
  assert.equal(newClient.hasFreshDiagnostics(uri), false);

  await fileSync.handleServerRestart("python");
  const result = await tool.execute("restart-immediate", { path: filePath });
  const text = result.content.map((item: any) => item.type === "text" ? item.text : "").join("\n");

  assert.match(text, /fake error: ERROR = 'new server'/);
  assert.doesNotMatch(text, /No diagnostics \(clean\)/);
  assert.equal(result.details.ready, true);
  assert.equal(newClient.hasFreshDiagnostics(uri), true);
  assert.equal(fileSync.getTrackedVersion(uri), 1);
});

test("/lsp-restart awaits manager restart then resynchronization before announcing ready", async (t) => {
  const events: string[] = [];
  const restartGate = deferred<void>();
  const resyncGate = deferred<void>();
  t.after(() => {
    restartGate.resolve();
    resyncGate.resolve();
  });
  t.mock.method(LspManager.prototype, "restartServer", async (languageId: string) => {
    events.push(`restart:start:${languageId}`);
    await restartGate.promise;
    events.push("restart:end");
  });
  stubRestartResynchronization(t, async (languageId: string) => {
    events.push(`resync:start:${languageId}`);
    await resyncGate.promise;
    events.push("resync:end");
  });
  const harness = createCommandHarness(t);
  await harness.initializeManager();

  const command = harness.commands.get("lsp-restart")!.handler("python", harness.ctx);
  await flushMicrotasks();
  assert.deepEqual(events, ["restart:start:python"]);
  assert.equal(harness.notifications.some(({ message }) => message.includes("successfully")), false);

  restartGate.resolve();
  await flushMicrotasks();
  assert.deepEqual(events, ["restart:start:python", "restart:end", "resync:start:python"]);
  assert.equal(harness.notifications.some(({ message }) => message.includes("successfully")), false);
  assert.equal(harness.statuses.includes("LSP: python ready"), false);

  resyncGate.resolve();
  await command;
  assert.deepEqual(events, ["restart:start:python", "restart:end", "resync:start:python", "resync:end"]);
  assert.equal(harness.notifications.at(-1)?.message, "python server restarted successfully.");
  assert.equal(harness.statuses.at(-1), "LSP: python ready");
});

test("/lsp-restart fails when manager restart leaves no fresh client", async (t) => {
  t.mock.method(LspManager.prototype, "restartServer", async () => {});
  t.mock.method(LspManager.prototype, "getRunningClient", () => null);
  const harness = createCommandHarness(t);
  await harness.initializeManager();

  await harness.commands.get("lsp-restart")!.handler("python", harness.ctx);

  assert.match(harness.notifications.at(-1)?.message ?? "", /Failed to restart python:.*no running.*client/i);
  assert.equal(harness.notifications.some(({ message }) => message.includes("successfully")), false);
  assert.equal(harness.statuses.at(-1), "LSP: python restart failed");
});

test("/lsp-restart defers the real manager-ready callback until resynchronization finishes", { timeout: 10_000 }, async (t) => {
  const resyncGate = deferred<void>();
  const resyncStarted = deferred<void>();
  t.after(() => resyncGate.resolve());
  stubRestartResynchronization(t, async () => {
    resyncStarted.resolve();
    await resyncGate.promise;
  });
  const harness = createCommandHarness(t);
  await harness.initializeManager();
  for (const handler of harness.handlers.get("tool_execution_end") ?? []) {
    await handler({}, harness.ctx);
  }
  await harness.commands.get("lsp-config")!.handler(`python ${process.execPath} ${FAKE_LSP}`, harness.ctx);
  harness.notifications.length = 0;
  harness.statuses.length = 0;

  const command = harness.commands.get("lsp-restart")!.handler("python", harness.ctx);
  await resyncStarted.promise;
  const readyBeforeResync = harness.statuses.includes("LSP: python ready");
  const successBeforeResync = harness.notifications.some(({ message }) => message.includes("successfully"));
  resyncGate.resolve();
  await command;

  assert.equal(readyBeforeResync, false, "real onServerReady published ready before resynchronization");
  assert.equal(successBeforeResync, false);
  assert.equal(harness.notifications.at(-1)?.message, "python server restarted successfully.");
  assert.equal(harness.statuses.filter((status) => status === "LSP: python ready").length, 1);
  assert.equal(harness.statuses.at(-1), "LSP: python ready");
});

test("a failed manager restart preserves tracked state and skips resynchronization", async (t) => {
  const client = new RecordingClient();
  let trackedSync: FileSync | undefined;
  let resyncCalls = 0;
  const originalHandleFileRead = FileSync.prototype.handleFileRead;
  t.mock.method(FileSync.prototype, "handleFileRead", async function (this: FileSync, filePath: string) {
    trackedSync = this;
    await originalHandleFileRead.call(this, filePath);
  });
  t.mock.method(LspManager.prototype, "getRunningClient", (languageId: string) => (
    languageId === "python" ? client as unknown as LspClient : null
  ));
  t.mock.method(LspManager.prototype, "restartServer", async () => {
    throw new Error("expected restart failure");
  });
  stubRestartResynchronization(t, async () => { resyncCalls++; });
  const harness = createCommandHarness(t);
  await harness.initializeManager();
  const rootDir = mkdtempSync(join(tmpdir(), "pi-lsp-restart-failure-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const filePath = join(rootDir, "tracked.py");
  const uri = pathToFileURL(filePath).href;
  writeFileSync(filePath, "value = 1\n");
  for (const handler of harness.handlers.get("tool_result") ?? []) {
    await handler({ toolName: "read", input: { path: filePath }, isError: false, content: [] }, harness.ctx);
  }
  assert.ok(trackedSync);
  assert.equal(trackedSync.trackedCount, 1);
  trackedSync.setTrackedVersion(uri, 7);
  client.notifications.length = 0;

  await harness.commands.get("lsp-restart")!.handler("python", harness.ctx);

  assert.equal(resyncCalls, 0);
  assert.equal(trackedSync.trackedCount, 1);
  assert.equal(trackedSync.getTrackedVersion(uri), 7);
  assert.deepEqual(client.notifications, []);
  assert.equal(harness.notifications.at(-1)?.message, "Failed to restart python: expected restart failure");
  assert.equal(harness.statuses.at(-1), "LSP: python restart failed");
});
