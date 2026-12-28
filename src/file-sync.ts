/**
 * File Sync — keeps LSP servers informed of file changes.
 *
 * Hooks into pi tool results for read/write/edit and sends
 * didOpen/didChange notifications to the appropriate LSP server.
 *
 * Maintains an LRU-bounded set of tracked documents. When the limit is
 * reached, the least-recently-used document is closed via didClose to
 * prevent unbounded memory growth in the LSP server during long sessions.
 */

import fsPromises from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { LspManager } from "./lsp-manager.js";
import type { LspClient } from "./lsp-client.js";
import type { TreeSitterManager } from "./tree-sitter/parser-manager.js";
import type { WorkspaceIndex } from "./tree-sitter/workspace-index.js";

/** Callback to check if a synthetic dot operation is in progress for a URI */
export type SyntheticDotChecker = (uri: string) => boolean;

/** Max open documents tracked simultaneously. Oldest are closed via didClose. */
const MAX_TRACKED_DOCUMENTS = 100;
const CLIENT_STARTUP_TIMEOUT_MS = 10_000;
const CLIENT_STARTUP_POLL_MS = 25;

interface TrackedDocument {
  uri: string;
  languageId: string;
  version: number;
  /** Identity of the client that received this document's didOpen. */
  client: LspClient;
}

export class FileSync {
  /** LRU map: most-recently-used documents are at the end (Map preserves insertion order) */
  private tracked: Map<string, TrackedDocument> = new Map();
  private treeSitter: TreeSitterManager | null = null;
  private workspaceIndex: WorkspaceIndex | null = null;
  private isSyntheticDotActive: SyntheticDotChecker = () => false;
  private maxTracked: number;
  private activeOperations = 0;
  private operationsDrained: (() => void) | null = null;
  private restartBarrier: Promise<void> | null = null;

  constructor(private manager: LspManager, maxTracked?: number) {
    this.maxTracked = maxTracked ?? MAX_TRACKED_DOCUMENTS;
    // Initial, lazy, and automatic replacement clients use the same resync
    // path as a manual restart. Test doubles may not expose this manager hook.
    this.manager.setClientResyncHandler?.(async (languageId) => {
      await this.handleServerRestart(languageId);
    });
  }

  /** Set the synthetic dot checker to coordinate with the completions tool */
  setSyntheticDotChecker(checker: SyntheticDotChecker): void {
    this.isSyntheticDotActive = checker;
  }

  /** Set the tree-sitter manager for cache invalidation */
  setTreeSitter(treeSitter: TreeSitterManager, workspaceIndex?: WorkspaceIndex): void {
    this.treeSitter = treeSitter;
    this.workspaceIndex = workspaceIndex ?? null;
  }

  /**
   * Normal opens may overlap each other, but restart resynchronization is
   * exclusive. The barrier is installed synchronously before restart awaits
   * active operations, so no new open can slip into its restoration window.
   */
  private async beginOperation(): Promise<() => void> {
    while (this.restartBarrier) await this.restartBarrier;
    this.activeOperations++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.activeOperations--;
      if (this.activeOperations === 0 && this.operationsDrained) {
        const drained = this.operationsDrained;
        this.operationsDrained = null;
        drained();
      }
    };
  }

  private async beginRestart(): Promise<() => void> {
    while (this.restartBarrier) await this.restartBarrier;
    let releaseBarrier!: () => void;
    this.restartBarrier = new Promise<void>((resolve) => { releaseBarrier = resolve; });
    if (this.activeOperations > 0) {
      await new Promise<void>((resolve) => { this.operationsDrained = resolve; });
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.restartBarrier = null;
      releaseBarrier();
    };
  }

  private isCurrentClient(languageId: string, client: LspClient): boolean {
    return !client.disposed && this.manager.getRunningClient(languageId) === client;
  }

  /** Wait for a lazy start instead of dropping writes issued during startup. */
  private async waitForClient(absPath: string, languageId: string): Promise<LspClient> {
    let client = await this.manager.getClientForFile(absPath).catch(() => null);
    const startupDeadline = Date.now() + CLIENT_STARTUP_TIMEOUT_MS;
    while (!client) {
      client = this.manager.getRunningClient(languageId);
      if (client) break;
      if (!this.manager.isServerStarting(languageId)) {
        throw new Error(`LSP server for ${languageId} failed to initialize`);
      }
      if (Date.now() >= startupDeadline) {
        throw new Error(`Timed out waiting for the ${languageId} LSP server to start`);
      }
      await new Promise((resolve) => setTimeout(resolve, CLIENT_STARTUP_POLL_MS));
    }
    return client;
  }

  /**
   * Touch a URI in the LRU — moves it to the end (most-recently-used position).
   * If the map exceeds maxTracked, evicts the oldest entry and sends didClose.
   */
  private touchAndEvict(uri: string): void {
    const doc = this.tracked.get(uri);
    if (doc) {
      // Move to end by deleting and re-inserting
      this.tracked.delete(uri);
      this.tracked.set(uri, doc);
    }

    // Evict oldest if over capacity
    while (this.tracked.size > this.maxTracked) {
      const oldest = this.tracked.entries().next();
      if (oldest.done) break;
      const [evictUri, evictDoc] = oldest.value;
      this.tracked.delete(evictUri);

      // Close on the client that actually received the matching didOpen.
      evictDoc.client.didClose(evictUri);
    }
  }

  /**
   * Open from disk only if the captured client is still current. A false
   * result asks the caller to retry; concurrent opens on that client win.
   */
  private async openFromDisk(
    client: LspClient,
    absPath: string,
    uri: string,
    languageId: string,
  ): Promise<boolean> {
    const alreadyOpen = this.tracked.get(uri);
    if (alreadyOpen?.client === client) {
      this.touchAndEvict(uri);
      return true;
    }

    const content = await fsPromises.readFile(absPath, "utf-8");
    if (!this.isCurrentClient(languageId, client)) return false;

    const concurrentlyOpened = this.tracked.get(uri);
    if (concurrentlyOpened?.client === client) {
      this.touchAndEvict(uri);
      return true;
    }

    const doc: TrackedDocument = { uri, languageId, version: 1, client };
    client.didOpen(uri, languageId, doc.version, content);
    this.tracked.set(uri, doc);
    this.touchAndEvict(uri);
    return true;
  }

  /**
   * Handle a file being read — sends didOpen if not yet tracked.
   * Called from tool_result handler for the `read` tool.
   */
  async handleFileRead(filePath: string): Promise<void> {
    const absPath = this.manager.resolvePath(filePath);
    const uri = this.manager.getFileUri(absPath);
    const languageId = this.manager.getLanguageId(absPath);
    if (!languageId) return;

    // Reads do not start a server. If a tracked entry belongs to an old client,
    // leave it recoverable until a replacement client is available.
    for (;;) {
      const client = this.manager.getRunningClient(languageId);
      if (!client) return;
      const existing = this.tracked.get(uri);
      if (existing?.client === client) {
        this.touchAndEvict(uri);
        return;
      }

      const release = await this.beginOperation();
      try {
        if (!this.isCurrentClient(languageId, client)) continue;
        if (await this.openFromDisk(client, absPath, uri, languageId)) return;
      } catch {
        // File might not exist or be unreadable — ignore
        return;
      } finally {
        release();
      }
    }
  }

  /**
   * Ensure a document is open before requesting diagnostics. Unlike read-event
   * synchronization, diagnostics may start the language server. An already-open
   * document is left untouched so its live buffer is not overwritten from disk.
   */
  async ensureOpenForDiagnostics(filePath: string): Promise<void> {
    const absPath = this.manager.resolvePath(filePath);
    const uri = this.manager.getFileUri(absPath);
    const languageId = this.manager.getLanguageId(absPath);
    if (!languageId) return;
    if (!this.manager.getConfiguredLanguages().includes(languageId)) return;

    for (;;) {
      const client = await this.waitForClient(absPath, languageId);
      const existing = this.tracked.get(uri);
      if (existing?.client === client) {
        this.touchAndEvict(uri);
        return;
      }

      const release = await this.beginOperation();
      try {
        if (!this.isCurrentClient(languageId, client)) continue;
        if (await this.openFromDisk(client, absPath, uri, languageId)) return;
      } catch {
        // File might not exist or be unreadable — preserve existing no-throw behavior.
        return;
      } finally {
        release();
      }
    }
  }

  /** Reopen one document while restart holds the exclusive operation barrier. */
  private async reopenAfterRestart(client: LspClient, doc: TrackedDocument): Promise<void> {
    const content = await fsPromises.readFile(fileURLToPath(doc.uri), "utf-8");
    if (!this.isCurrentClient(doc.languageId, client)) {
      throw new Error(`LSP client for ${doc.languageId} was replaced during restart resynchronization`);
    }
    const existing = this.tracked.get(doc.uri);
    if (existing?.client === client) {
      this.touchAndEvict(doc.uri);
      return;
    }
    const reopened: TrackedDocument = { uri: doc.uri, languageId: doc.languageId, version: 1, client };
    client.didOpen(doc.uri, doc.languageId, reopened.version, content);
    this.tracked.set(doc.uri, reopened);
    this.touchAndEvict(doc.uri);
  }

  /**
   * Reopen this language's stale tracked documents on an already-restarted
   * client. Entries already opened on that client and other languages remain.
   */
  async handleServerRestart(languageId: string): Promise<void> {
    const release = await this.beginRestart();
    try {
      const client = this.manager.getRunningClient(languageId);
      if (!client) {
        throw new Error(`No running LSP client for ${languageId}; cannot resynchronize tracked documents`);
      }

      const documents = [...this.tracked.values()].filter((doc) =>
        doc.languageId === languageId && doc.client !== client
      );
      for (const doc of documents) this.tracked.delete(doc.uri);

      for (let index = 0; index < documents.length; index++) {
        try {
          await this.reopenAfterRestart(client, documents[index]);
        } catch (error) {
          // Out-of-band deletion is the documented bash-rm recovery case:
          // forget only that URI and keep reopening all surviving documents.
          if ((error as NodeJS.ErrnoException)?.code === "ENOENT") continue;

          // Every other failure remains fail-closed and recoverable. Restart is
          // exclusive, so restoration cannot evict or exceed concurrent opens.
          for (const pending of documents.slice(index)) {
            if (!this.tracked.has(pending.uri)) this.tracked.set(pending.uri, pending);
          }
          throw error;
        }
      }
    } finally {
      release();
    }
  }

  /**
   * Handle a file being written/edited — sends didOpen or didChange.
   * Called from tool_result handler for `write` and `edit` tools.
   */
  async handleFileWrite(filePath: string, fileChangeType: 1 | 2 = 2): Promise<void> {
    const absPath = this.manager.resolvePath(filePath);
    const uri = this.manager.getFileUri(absPath);
    const languageId = this.manager.getLanguageId(absPath);

    // Invalidate tree-sitter cache and re-index
    if (this.treeSitter) {
      this.treeSitter.invalidate(absPath);
      if (this.workspaceIndex) {
        // Re-index in the background (don't block the write)
        this.workspaceIndex.indexFile(absPath).catch(() => {});
      }
    }

    if (!languageId) return;

    // If a synthetic dot operation is in progress for this URI, defer the
    // didChange to avoid version conflicts. The completions tool will revert
    // the document to the correct content when it's done.
    if (this.isSyntheticDotActive(uri)) {
      setTimeout(() => {
        // Re-check: if still active, skip — another retry would be needed
        if (!this.isSyntheticDotActive(uri)) {
          this.handleFileWrite(filePath, fileChangeType).catch(() => {});
        }
      }, 200);
      return;
    }

    for (;;) {
      // Preserve no-throw tool behavior on startup and disk synchronization
      // failures, but do not silently return during a pending initialization.
      const client = await this.waitForClient(absPath, languageId).catch(() => null);
      if (!client) return;
      const release = await this.beginOperation();
      try {
        if (!this.isCurrentClient(languageId, client)) continue;
        const content = await fsPromises.readFile(absPath, "utf-8");
        if (!this.isCurrentClient(languageId, client)) continue;
        const existing = this.tracked.get(uri);

        if (existing?.client === client) {
          const nextVersion = existing.version + 1;
          client.didChange(uri, nextVersion, content);
          existing.version = nextVersion;
        } else {
          const doc: TrackedDocument = { uri, languageId, version: 1, client };
          client.didOpen(uri, languageId, doc.version, content);
          this.tracked.set(uri, doc);
        }
        client.didSave(uri, content);
        client.sendNotification("workspace/didChangeWatchedFiles", {
          changes: [{ uri, type: fileChangeType }],
        });
        this.touchAndEvict(uri);
        return;
      } catch {
        // File might not exist or be unreadable — ignore
        return;
      } finally {
        release();
      }
    }
  }

  /** Whether this exact path is open on the given language's current client. */
  isPathTrackedForLanguage(filePath: string, languageId: string): boolean {
    const absPath = this.manager.resolvePath(filePath);
    const uri = this.manager.getFileUri(absPath);
    const doc = this.tracked.get(uri);
    return doc?.languageId === languageId && doc.client === this.manager.getRunningClient(languageId);
  }

  /**
   * Get the current tracked version for a URI, or null if not tracked.
   * Used by tools that need to send temporary didChange notifications
   * while keeping versions in sync.
   */
  getTrackedVersion(uri: string): number | null {
    const doc = this.tracked.get(uri);
    return doc ? doc.version : null;
  }

  /**
   * Update the tracked version for a URI after external didChange calls.
   * This keeps FileSync in sync when other code (e.g., completions tool)
   * sends didChange notifications directly to the LSP client.
   */
  setTrackedVersion(uri: string, version: number): void {
    const doc = this.tracked.get(uri);
    if (doc) doc.version = version;
  }

  /** Get the number of tracked documents */
  get trackedCount(): number {
    return this.tracked.size;
  }
}
