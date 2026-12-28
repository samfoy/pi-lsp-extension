import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { test, type TestContext } from "node:test";
import { FileSync } from "../src/file-sync.js";
import { LspClient } from "../src/lsp-client.js";
import type { LspManager } from "../src/lsp-manager.js";

type RecordedNotification =
  | { method: "didOpen"; uri: string; languageId: string; version: number; text: string }
  | { method: "didChange"; uri: string; version: number; text: string }
  | { method: "didSave"; uri: string; text?: string }
  | { method: "didClose"; uri: string }
  | { method: "workspace/didChangeWatchedFiles"; uri: string; type: 1 | 2 };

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

  sendNotification(method: string, params: any): void {
    if (method === "workspace/didChangeWatchedFiles") {
      this.notifications.push({ method, uri: params.changes[0].uri, type: params.changes[0].type });
    }
  }
}

function createFileSync(t: TestContext, maxTracked?: number): { rootDir: string; client: RecordingClient; fileSync: FileSync } {
  const rootDir = mkdtempSync(join(tmpdir(), "pi-lsp-file-sync-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));

  const client = new RecordingClient();
  const manager = {
    resolvePath: (filePath: string) => resolve(rootDir, filePath),
    getFileUri: (filePath: string) => pathToFileURL(filePath).href,
    getLanguageId: (filePath: string) => filePath.endsWith(".py") ? "python" : undefined,
    getRunningClient: () => client as unknown as LspClient,
    getClientForFile: async () => client as unknown as LspClient,
    getConfiguredLanguages: () => ["python"],
    isServerStarting: () => false,
  } as unknown as LspManager;

  return { rootDir, client, fileSync: new FileSync(manager, maxTracked) };
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => { resolve = resolvePromise; });
  return { promise, resolve };
}

function createProtocolClient(): {
  client: LspClient;
  notifications: { method: string; params: unknown }[];
} {
  const notifications: { method: string; params: unknown }[] = [];
  const client = new LspClient({
    command: "unused",
    args: [],
    rootDir: process.cwd(),
    languageId: "python",
  });
  (client as any).connection = {
    sendNotification: (method: string, params: unknown) => notifications.push({ method, params }),
  };
  return { client, notifications };
}

test("a tracked document sends didChange with an incremented version, then didSave", async (t) => {
  const { rootDir, client, fileSync } = createFileSync(t);
  const filePath = join(rootDir, "tracked.py");
  const uri = pathToFileURL(filePath).href;
  writeFileSync(filePath, "before = 1\n");
  await fileSync.handleFileRead(filePath);
  client.notifications.length = 0;

  writeFileSync(filePath, "after = 2\n");
  await fileSync.handleFileWrite(filePath);

  assert.deepEqual(client.notifications, [
    { method: "didChange", uri, version: 2, text: "after = 2\n" },
    { method: "didSave", uri, text: "after = 2\n" },
    { method: "workspace/didChangeWatchedFiles", uri, type: 2 },
  ]);
});

test("an untracked document sends didOpen at version 1, then didSave", async (t) => {
  const { rootDir, client, fileSync } = createFileSync(t);
  const filePath = join(rootDir, "untracked.py");
  const uri = pathToFileURL(filePath).href;
  writeFileSync(filePath, "value = 1\n");

  await fileSync.handleFileWrite(filePath);

  assert.deepEqual(client.notifications, [
    { method: "didOpen", uri, languageId: "python", version: 1, text: "value = 1\n" },
    { method: "didSave", uri, text: "value = 1\n" },
    { method: "workspace/didChangeWatchedFiles", uri, type: 2 },
  ]);
});

test("LspClient.didSave emits the LSP payload with and without text", () => {
  const { client, notifications } = createProtocolClient();
  (client as any)._initialized = true;
  const uri = "file:///workspace/example.py";

  client.didSave(uri);
  client.didSave(uri, "saved = true\n");

  assert.deepEqual(notifications, [
    {
      method: "textDocument/didSave",
      params: { textDocument: { uri } },
    },
    {
      method: "textDocument/didSave",
      params: { textDocument: { uri }, text: "saved = true\n" },
    },
  ]);
});

test("LspClient.didSave is a no-op before initialization", () => {
  const { client, notifications } = createProtocolClient();

  client.didSave("file:///workspace/example.py");
  client.didSave("file:///workspace/example.py", "saved = true\n");

  assert.deepEqual(notifications, []);
});

test("a synthetic-dot-active URI does not emit didSave during the deferred write", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { rootDir, client, fileSync } = createFileSync(t);
  const filePath = join(rootDir, "synthetic.py");
  writeFileSync(filePath, "value = 1\n");
  fileSync.setSyntheticDotChecker(() => true);

  await fileSync.handleFileWrite(filePath);
  t.mock.timers.tick(200);
  await Promise.resolve();

  assert.deepEqual(client.notifications, []);
});

test("a read completing after diagnostics cannot overwrite the live open or exceed the LRU bound", { timeout: 1000 }, async (t) => {
  const { rootDir, client, fileSync } = createFileSync(t, 1);
  const otherPath = join(rootDir, "other.py");
  const otherUri = pathToFileURL(otherPath).href;
  writeFileSync(otherPath, "other = 1\n");
  await fileSync.handleFileRead(otherPath);
  const filePath = join(rootDir, "read-then-diagnostics.py");
  const uri = pathToFileURL(filePath).href;
  writeFileSync(filePath, "live = 'diagnostics'\n");
  client.notifications.length = 0;

  const readStarted = deferred<void>();
  const releaseRead = deferred<string>();
  const originalReadFile = fsPromises.readFile;
  let firstRead = true;
  t.mock.method(fsPromises, "readFile", ((path: string, encoding: string) => {
    if (firstRead) {
      firstRead = false;
      readStarted.resolve();
      return releaseRead.promise;
    }
    return (originalReadFile as any)(path, encoding);
  }) as typeof fsPromises.readFile);
  t.after(() => releaseRead.resolve("stale = 'read'\n"));

  const readOperation = fileSync.handleFileRead(filePath);
  await readStarted.promise;
  await fileSync.ensureOpenForDiagnostics(filePath);
  releaseRead.resolve("stale = 'read'\n");
  await readOperation;

  assert.deepEqual(client.notifications.filter((n) => n.method === "didOpen"), [
    { method: "didOpen", uri, languageId: "python", version: 1, text: "live = 'diagnostics'\n" },
  ]);
  assert.equal(client.notifications.filter((n) => n.method === "didClose" && n.uri === otherUri).length, 1);
  assert.equal(fileSync.trackedCount, 1);
  assert.equal(fileSync.getTrackedVersion(uri), 1);
});

test("diagnostics completing after a read cannot duplicate the open or exceed the LRU bound", { timeout: 1000 }, async (t) => {
  const { rootDir, client, fileSync } = createFileSync(t, 1);
  const otherPath = join(rootDir, "other.py");
  const otherUri = pathToFileURL(otherPath).href;
  writeFileSync(otherPath, "other = 1\n");
  await fileSync.handleFileRead(otherPath);
  const filePath = join(rootDir, "diagnostics-then-read.py");
  const uri = pathToFileURL(filePath).href;
  writeFileSync(filePath, "live = 'read'\n");
  client.notifications.length = 0;

  const readStarted = deferred<void>();
  const releaseRead = deferred<string>();
  const originalReadFile = fsPromises.readFile;
  let firstRead = true;
  t.mock.method(fsPromises, "readFile", ((path: string, encoding: string) => {
    if (firstRead) {
      firstRead = false;
      readStarted.resolve();
      return releaseRead.promise;
    }
    return (originalReadFile as any)(path, encoding);
  }) as typeof fsPromises.readFile);
  t.after(() => releaseRead.resolve("stale = 'diagnostics'\n"));

  const diagnosticsOperation = fileSync.ensureOpenForDiagnostics(filePath);
  await readStarted.promise;
  await fileSync.handleFileRead(filePath);
  releaseRead.resolve("stale = 'diagnostics'\n");
  await diagnosticsOperation;

  assert.deepEqual(client.notifications.filter((n) => n.method === "didOpen"), [
    { method: "didOpen", uri, languageId: "python", version: 1, text: "live = 'read'\n" },
  ]);
  assert.equal(client.notifications.filter((n) => n.method === "didClose" && n.uri === otherUri).length, 1);
  assert.equal(fileSync.trackedCount, 1);
  assert.equal(fileSync.getTrackedVersion(uri), 1);
});

test("direct writes complete the final LRU touch and eviction", async (t) => {
  const { rootDir, client, fileSync } = createFileSync(t, 1);
  const firstPath = join(rootDir, "first.py");
  const secondPath = join(rootDir, "second.py");
  const firstUri = pathToFileURL(firstPath).href;
  const secondUri = pathToFileURL(secondPath).href;
  writeFileSync(firstPath, "first = 1\n");
  writeFileSync(secondPath, "second = 2\n");

  await fileSync.handleFileWrite(firstPath);
  await fileSync.handleFileWrite(secondPath);

  assert.equal(fileSync.trackedCount, 1);
  assert.equal(fileSync.getTrackedVersion(firstUri), null);
  assert.equal(fileSync.getTrackedVersion(secondUri), 1);
  assert.equal(client.notifications.filter((notification) =>
    notification.method === "didClose" && notification.uri === firstUri
  ).length, 1);
});

test("a missing file preserves the no-throw behavior", async (t) => {
  const { rootDir, client, fileSync } = createFileSync(t);

  await assert.doesNotReject(fileSync.handleFileWrite(join(rootDir, "missing.py")));

  assert.deepEqual(client.notifications, []);
});
