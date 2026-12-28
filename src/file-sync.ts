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
const DIAGNOSTICS_STARTUP_TIMEOUT_MS = 10_000;
const DIAGNOSTICS_STARTUP_POLL_MS = 25;

interface TrackedDocument {
  uri: string;
  languageId: string;
  version: number;
}

export class FileSync {
  /** LRU map: most-recently-used documents are at the end (Map preserves insertion order) */
  private tracked: Map<string, TrackedDocument> = new Map();
  private treeSitter: TreeSitterManager | null = null;
  private workspaceIndex: WorkspaceIndex | null = null;
  private isSyntheticDotActive: SyntheticDotChecker = () => false;
  private maxTracked: number;

  constructor(private manager: LspManager, maxTracked?: number) {
    this.maxTracked = maxTracked ?? MAX_TRACKED_DOCUMENTS;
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

      // Send didClose to the appropriate LSP server
      const client = this.manager.getRunningClient(evictDoc.languageId);
      if (client) {
        client.didClose(evictUri);
      }
    }
  }

  /**
   * Handle a file being read — sends didOpen if not yet tracked.
   * Called from tool_result handler for the `read` tool.
   */
  async handleFileRead(filePath: string): Promise<void> {
    const absPath = this.manager.resolvePath(filePath);
    const uri = this.manager.getFileUri(absPath);

    // Already tracked? Just touch it for LRU freshness.
    if (this.tracked.has(uri)) {
      this.touchAndEvict(uri);
      return;
    }

    const languageId = this.manager.getLanguageId(absPath);
    if (!languageId) return;

    // Only sync if we have a client already running for this language (don't start one just for a read)
    const client = this.manager.getRunningClient(languageId);
    if (!client) return;

    try {
      const content = await fsPromises.readFile(absPath, "utf-8");
      // Diagnostics may have opened the document while this read was pending.
      // Preserve that live buffer instead of issuing a duplicate didOpen.
      if (this.tracked.has(uri)) {
        this.touchAndEvict(uri);
        return;
      }
      const doc: TrackedDocument = { uri, languageId, version: 1 };
      this.tracked.set(uri, doc);
      client.didOpen(uri, languageId, doc.version, content);
      this.touchAndEvict(uri);
    } catch {
      // File might not exist or be unreadable — ignore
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

    if (this.tracked.has(uri)) {
      this.touchAndEvict(uri);
      return;
    }

    const languageId = this.manager.getLanguageId(absPath);
    if (!languageId) return;
    if (!this.manager.getConfiguredLanguages().includes(languageId)) return;

    let client = await this.manager.getClientForFile(absPath).catch(() => null);
    const startupDeadline = Date.now() + DIAGNOSTICS_STARTUP_TIMEOUT_MS;
    while (!client) {
      client = this.manager.getRunningClient(languageId);
      if (client) break;
      if (!this.manager.isServerStarting(languageId)) {
        throw new Error(`LSP server for ${languageId} failed to initialize; diagnostics cannot open ${absPath}`);
      }
      if (Date.now() >= startupDeadline) {
        throw new Error(`Timed out waiting for the ${languageId} LSP server to start; diagnostics cannot open ${absPath}`);
      }
      await new Promise((resolve) => setTimeout(resolve, DIAGNOSTICS_STARTUP_POLL_MS));
    }

    try {
      const content = await fsPromises.readFile(absPath, "utf-8");
      // Another diagnostics/read/write call may have opened the document while
      // the client or file read was pending. Never replace that live buffer.
      if (this.tracked.has(uri)) {
        this.touchAndEvict(uri);
        return;
      }
      const doc: TrackedDocument = { uri, languageId, version: 1 };
      this.tracked.set(uri, doc);
      client.didOpen(uri, languageId, doc.version, content);
      this.touchAndEvict(uri);
    } catch {
      // File might not exist or be unreadable — preserve existing no-throw behavior.
    }
  }

  /**
   * Strictly reopen one document after restart, leaving any concurrently
   * installed live entry untouched and tracking only a successful didOpen.
   */
  private async reopenAfterRestart(client: LspClient, doc: TrackedDocument): Promise<void> {
    const content = await fsPromises.readFile(fileURLToPath(doc.uri), "utf-8");
    if (this.tracked.has(doc.uri)) {
      this.touchAndEvict(doc.uri);
      return;
    }
    const reopened: TrackedDocument = { uri: doc.uri, languageId: doc.languageId, version: 1 };
    client.didOpen(doc.uri, doc.languageId, reopened.version, content);
    this.tracked.set(doc.uri, reopened);
    this.touchAndEvict(doc.uri);
  }

  /**
   * Reopen this language's tracked documents on an already-restarted client.
   * Other languages keep their live versions and LRU positions.
   */
  async handleServerRestart(languageId: string): Promise<void> {
    const client = this.manager.getRunningClient(languageId);
    if (!client) {
      throw new Error(`No running LSP client for ${languageId}; cannot resynchronize tracked documents`);
    }

    const documents = [...this.tracked.values()].filter((doc) => doc.languageId === languageId);
    for (const doc of documents) {
      this.tracked.delete(doc.uri);
    }
    for (let index = 0; index < documents.length; index++) {
      try {
        await this.reopenAfterRestart(client, documents[index]);
      } catch (error) {
        // Keep failed and unprocessed documents recoverable, but never replace
        // an entry concurrently installed by diagnostics, read, or write sync.
        for (const pending of documents.slice(index)) {
          if (!this.tracked.has(pending.uri)) this.tracked.set(pending.uri, pending);
        }
        throw error;
      }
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
      // Schedule a retry after the synthetic dot window (200ms should be enough
      // for the 100ms settle delay + completion request + revert)
      setTimeout(() => {
        // Re-check: if still active, skip — another retry would be needed
        if (!this.isSyntheticDotActive(uri)) {
          this.handleFileWrite(filePath, fileChangeType).catch(() => {});
        }
      }, 200);
      return;
    }

    // Get client (start server lazily if configured)
    const client = await this.manager.getClientForFile(absPath).catch(() => null);
    if (!client) return;

    try {
      const content = await fsPromises.readFile(absPath, "utf-8");
      const existing = this.tracked.get(uri);

      if (existing) {
        // Already open — send didChange with incremented version
        existing.version++;
        client.didChange(uri, existing.version, content);
      } else {
        // First time — send didOpen
        const doc: TrackedDocument = { uri, languageId, version: 1 };
        this.tracked.set(uri, doc);
        client.didOpen(uri, languageId, doc.version, content);
      }
      client.didSave(uri, content);
      client.sendNotification("workspace/didChangeWatchedFiles", {
        changes: [{ uri, type: fileChangeType }],
      });
      this.touchAndEvict(uri);
    } catch {
      // File might not exist or be unreadable — ignore
    }
  }

  /** Whether this exact path is currently open on the given language's client. */
  isPathTrackedForLanguage(filePath: string, languageId: string): boolean {
    const absPath = this.manager.resolvePath(filePath);
    const uri = this.manager.getFileUri(absPath);
    return this.tracked.get(uri)?.languageId === languageId;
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
    if (doc) {
      doc.version = version;
    }
  }

  /** Get the number of tracked documents */
  get trackedCount(): number {
    return this.tracked.size;
  }
}
