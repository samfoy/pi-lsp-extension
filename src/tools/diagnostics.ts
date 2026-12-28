/**
 * lsp_diagnostics — Get compilation errors and warnings for a file or the whole workspace.
 *
 * When `path` is provided: returns diagnostics for that single file.
 * When `path` is omitted: returns all cached diagnostics across all running LSP servers.
 */

import { Type } from "typebox";
import { DiagnosticSeverity, type Diagnostic } from "vscode-languageserver-protocol";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { truncateHead, DEFAULT_MAX_LINES, DEFAULT_MAX_BYTES } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import type { LspManager } from "../lsp-manager.js";
import type { TreeSitterManager } from "../tree-sitter/parser-manager.js";
import { resolveProvider } from "../resolve-provider.js";
import { getSyntaxErrors } from "../tree-sitter/symbol-extractor.js";
import { readFile } from "node:fs/promises";
import { relative } from "node:path";
import { fileURLToPath } from "node:url";

function severityToString(severity: number | undefined): string {
  switch (severity) {
    case DiagnosticSeverity.Error: return "error";
    case DiagnosticSeverity.Warning: return "warning";
    case DiagnosticSeverity.Information: return "info";
    case DiagnosticSeverity.Hint: return "hint";
    default: return "unknown";
  }
}

function formatDiagnostic(diag: Diagnostic, filePath: string): string {
  const line = diag.range.start.line + 1;
  const col = diag.range.start.character + 1;
  const sev = severityToString(diag.severity);
  const source = diag.source ? ` [${diag.source}]` : "";
  const code = diag.code !== undefined ? ` (${diag.code})` : "";
  return `${filePath}:${line}:${col} ${sev}: ${diag.message}${code}${source}`;
}

const DiagnosticsParams = Type.Object({
  path: Type.String({ description: "File path to get diagnostics for. Pass \"*\" to get all workspace diagnostics from all running LSP servers." }),
});

interface DiagnosticsDetails {
  count: number;
  errors?: number;
  warnings?: number;
  files?: number;
  ready?: boolean;
  pending?: boolean;
  freshness_pending?: boolean;
  tree_sitter_only?: boolean;
  files_published?: number;
}

export interface DiagnosticsToolOptions {
  ensureOpenForDiagnostics?: (filePath: string) => Promise<void>;
  firstPublishTimeoutMs?: number;
  freshPublishTimeoutMs?: number;
  pollIntervalMs?: number;
}

const DEFAULT_FIRST_PUBLISH_TIMEOUT_MS = 3000;
const DEFAULT_FRESH_PUBLISH_TIMEOUT_MS = 1000;
const DEFAULT_POLL_INTERVAL_MS = 25;

async function waitForDiagnostics(
  predicate: () => boolean,
  timeoutMs: number,
  pollIntervalMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) return false;
    await new Promise((resolve) => setTimeout(resolve, Math.min(pollIntervalMs, remainingMs)));
  }
  return true;
}

function diagnosticsReadinessError(text: string, details: DiagnosticsDetails) {
  return {
    content: [{ type: "text" as const, text }],
    details,
    isError: true,
  };
}

export function createDiagnosticsTool(
  manager: LspManager,
  treeSitter?: TreeSitterManager | null,
  options: DiagnosticsToolOptions = {},
): ToolDefinition<typeof DiagnosticsParams, DiagnosticsDetails> {
  return {
    name: "lsp_diagnostics",
    label: "LSP Diagnostics",
    description: "Get compilation errors and warnings from the LSP server. Pass a file path to check a single file, or pass \"*\" to get all cached diagnostics across the workspace.",
    promptSnippet: "Get compiler errors, warnings, and hints for a source file via LSP. Pass path=\"*\" to get all workspace diagnostics.",
    promptGuidelines: [
      "After making code changes with edit or write, use lsp_diagnostics to check for compilation errors before moving on.",
      "To review all workspace diagnostics at once, call lsp_diagnostics with path=\"*\" — this returns all cached diagnostics from running LSP servers without needing to check files individually.",
      "Pending, freshness-pending, and tree-sitter-only results are not confirmation that code is type-clean. Retry until the LSP returns a ready, fresh result.",
    ],
    parameters: DiagnosticsParams,

    async execute(_toolCallId, params) {
      const filePath = params.path.replace(/^@/, "");

      // Workspace-wide mode
      if (filePath === "*" || filePath === "") {
        return executeWorkspaceDiagnostics(manager);
      }
      if (options.ensureOpenForDiagnostics) {
        try {
          await options.ensureOpenForDiagnostics(filePath);
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          return diagnosticsReadinessError(
            `Diagnostics could not open ${filePath}: ${reason}. This is not a clean result; retry after the LSP server starts successfully.`,
            { count: 0, ready: false, pending: true },
          );
        }
      }
      const client = await manager.getClientForFile(filePath).catch(() => null);

      if (client) {
        // LSP path: opening/changing a document invalidates the previous publish.
        const uri = manager.getFileUri(filePath);
        const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
        if (!client.hasReceivedPublish(uri)) {
          await waitForDiagnostics(
            () => client.hasReceivedPublish(uri),
            options.firstPublishTimeoutMs ?? DEFAULT_FIRST_PUBLISH_TIMEOUT_MS,
            pollIntervalMs,
          );
        }
        if (client.hasReceivedPublish(uri) && !client.hasFreshDiagnostics(uri)) {
          await waitForDiagnostics(
            () => client.hasFreshDiagnostics(uri),
            options.freshPublishTimeoutMs ?? DEFAULT_FRESH_PUBLISH_TIMEOUT_MS,
            pollIntervalMs,
          );
        }

        const received = client.hasReceivedPublish(uri);
        const fresh = received && client.hasFreshDiagnostics(uri);
        const diagnostics = client.getDiagnostics(uri);
        const relPath = relative(manager.resolvePath("."), manager.resolvePath(filePath));

        if (!received) {
          return diagnosticsReadinessError(
            `Diagnostics are still pending for ${relPath}: no publish arrived before the timeout. This is not a clean result; retry the diagnostic check.`,
            { count: 0, ready: false, pending: true },
          );
        }
        if (!fresh && diagnostics.length === 0) {
          return diagnosticsReadinessError(
            `Diagnostics for ${relPath} are stale after the latest edit. The cached empty result is not a clean result; retry until a fresh publish arrives.`,
            { count: 0, ready: false, freshness_pending: true },
          );
        }

        if (fresh && diagnostics.length === 0) {
          return { content: [{ type: "text", text: "No diagnostics (clean)." }], details: { count: 0, ready: true } };
        }

        const sorted = [...diagnostics].sort((a, b) => (a.severity ?? 99) - (b.severity ?? 99));
        const lines = sorted.map((d) => formatDiagnostic(d, relPath));
        const output = lines.join("\n");

        const errors = sorted.filter((d) => d.severity === DiagnosticSeverity.Error).length;
        const warnings = sorted.filter((d) => d.severity === DiagnosticSeverity.Warning).length;
        const other = sorted.length - errors - warnings;

        const summary = [
          errors > 0 ? `${errors} error(s)` : null,
          warnings > 0 ? `${warnings} warning(s)` : null,
          other > 0 ? `${other} other` : null,
        ].filter(Boolean).join(", ");

        const truncation = truncateHead(output, { maxLines: DEFAULT_MAX_LINES, maxBytes: DEFAULT_MAX_BYTES });
        let resultText = `${summary}\n\n${truncation.content}`;
        if (truncation.truncated) {
          resultText += `\n\n[Output truncated: showing ${truncation.outputLines} of ${truncation.totalLines} diagnostics]`;
        }

        const details: DiagnosticsDetails = {
          count: sorted.length,
          errors,
          warnings,
          ready: fresh,
          ...(!fresh ? { freshness_pending: true } : {}),
        };
        if (!fresh) {
          resultText = `Diagnostics may be stale: no publish for the latest edit arrived before the timeout. These cached diagnostics are not fresh.\n\n${resultText}`;
          return {
            content: [{ type: "text", text: resultText }],
            details,
            isError: true,
          };
        }
        return {
          content: [{ type: "text", text: resultText }],
          details,
        };
      }

      // Tree-sitter fallback: report syntax errors
      if (treeSitter) {
        const provider = resolveProvider(filePath, manager, treeSitter);
        if (provider.type === "tree-sitter") {
          try {
            const absPath = manager.resolvePath(filePath);
            const content = await readFile(absPath, "utf-8");
            const tree = await treeSitter.parse(absPath, content);
            if (tree) {
              const syntaxErrors = getSyntaxErrors(tree);
              if (syntaxErrors.length === 0) {
                return { content: [{ type: "text", text: "No syntax errors detected. [tree-sitter — syntax only, no type checking]" }], details: { count: 0, tree_sitter_only: true } };
              }
              const relPath = relative(manager.resolvePath("."), absPath);
              const lines = syntaxErrors.map((e) =>
                `${relPath}:${e.line + 1}:${e.character + 1} error: ${e.message}`
              );
              const output = lines.join("\n");
              const truncation = truncateHead(output, { maxLines: DEFAULT_MAX_LINES, maxBytes: DEFAULT_MAX_BYTES });
              let resultText = `${syntaxErrors.length} syntax error(s) [tree-sitter — syntax only, no type checking]\n\n${truncation.content}`;
              if (truncation.truncated) {
                resultText += `\n\n[Output truncated: showing ${truncation.outputLines} of ${truncation.totalLines} diagnostics]`;
              }
              return {
                content: [{ type: "text", text: resultText }],
                details: { count: syntaxErrors.length, errors: syntaxErrors.length, tree_sitter_only: true },
              };
            }
          } catch { /* fall through */ }
        }
      }

      return {
        content: [{ type: "text", text: manager.getUnavailableReason(filePath) }],
        details: { count: 0 },
      };
    },

    renderCall(args, theme) {
      let text = theme.fg("toolTitle", theme.bold("lsp_diagnostics "));
      if (args.path && args.path !== "*") {
        text += theme.fg("accent", args.path);
      } else {
        text += theme.fg("dim", "(workspace)");
      }
      return new Text(text, 0, 0);
    },

    renderResult(result, { expanded, isPartial }, theme) {
      if (isPartial) return new Text(theme.fg("warning", "Checking..."), 0, 0);
      const details = result.details;
      if (details?.pending) {
        return new Text(theme.fg("warning", "… Diagnostics pending (not clean)"), 0, 0);
      }
      if (details?.freshness_pending && details.count === 0) {
        return new Text(theme.fg("warning", "… Diagnostics not fresh (not clean)"), 0, 0);
      }
      if (details?.files_published === 0) {
        return new Text(theme.fg("warning", "… No published diagnostics (workspace not checked)"), 0, 0);
      }
      if (details?.tree_sitter_only && details.count === 0) {
        return new Text(theme.fg("warning", "✓ No syntax errors (tree-sitter only)"), 0, 0);
      }
      if (!details || details.count === 0) {
        return new Text(theme.fg("success", "✓ No diagnostics"), 0, 0);
      }
      let text = details.freshness_pending ? theme.fg("warning", "Stale diagnostics: ") : "";
      if (details.errors && details.errors > 0) text += theme.fg("error", `${details.errors} error(s)`);
      if (details.warnings && details.warnings > 0) {
        if (text) text += " ";
        text += theme.fg("warning", `${details.warnings} warning(s)`);
      }
      if (details.files && details.files > 0) {
        text += theme.fg("dim", ` in ${details.files} file(s)`);
      }
      if (expanded) {
        const content = result.content[0];
        if (content?.type === "text") {
          const lines = content.text.split("\n").slice(0, 30);
          for (const line of lines) text += `\n${theme.fg("dim", line)}`;
        }
      }
      return new Text(text, 0, 0);
    },
  };
}

/** Collect all diagnostics from all running LSP servers */
function executeWorkspaceDiagnostics(manager: LspManager) {
  const statuses = manager.getStatus();
  const running = statuses.filter((s) => s.running);

  if (running.length === 0) {
    return {
      content: [{ type: "text" as const, text: "No LSP servers are running. Use lsp_diagnostics with a file path to start a server and check that file." }],
      details: { count: 0, files_published: 0 },
    };
  }

  const rootDir = manager.resolvePath(".");
  const allDiagnostics: { relPath: string; diag: Diagnostic }[] = [];
  let filesPublished = 0;

  for (const status of running) {
    const client = manager.getRunningClient(status.languageId);
    if (!client) continue;

    filesPublished += client.publishedFileCount;
    const diagMap = client.getAllDiagnostics();
    for (const [uri, diagnostics] of diagMap) {
      if (diagnostics.length === 0) continue;
      let absPath: string;
      try {
        absPath = fileURLToPath(uri);
      } catch {
        absPath = uri;
      }
      const relPath = relative(rootDir, absPath);
      for (const diag of diagnostics) {
        allDiagnostics.push({ relPath, diag });
      }
    }
  }

  if (allDiagnostics.length === 0) {
    const langs = running.map((s) => s.languageId).join(", ");
    const text = filesPublished === 0
      ? `No diagnostics published yet (0 files published) across ${running.length} running server(s) (${langs}). The workspace has not been checked; this is not a clean result.`
      : `No diagnostics reported for ${filesPublished} file(s) with published diagnostics across ${running.length} running server(s) (${langs}). This covers published files only, not the whole workspace.`;
    return {
      content: [{ type: "text" as const, text }],
      details: { count: 0, files_published: filesPublished },
    };
  }

  // Sort: errors first, then by file path
  allDiagnostics.sort((a, b) => {
    const sevDiff = (a.diag.severity ?? 99) - (b.diag.severity ?? 99);
    if (sevDiff !== 0) return sevDiff;
    return a.relPath.localeCompare(b.relPath);
  });

  const errors = allDiagnostics.filter((d) => d.diag.severity === DiagnosticSeverity.Error).length;
  const warnings = allDiagnostics.filter((d) => d.diag.severity === DiagnosticSeverity.Warning).length;
  const other = allDiagnostics.length - errors - warnings;
  const fileCount = new Set(allDiagnostics.map((d) => d.relPath)).size;

  const summary = [
    `${allDiagnostics.length} diagnostic(s) in ${fileCount} file(s)`,
    errors > 0 ? `${errors} error(s)` : null,
    warnings > 0 ? `${warnings} warning(s)` : null,
    other > 0 ? `${other} other` : null,
  ].filter(Boolean).join(", ");

  const lines = allDiagnostics.map((d) => formatDiagnostic(d.diag, d.relPath));
  const output = lines.join("\n");

  const truncation = truncateHead(output, { maxLines: DEFAULT_MAX_LINES, maxBytes: DEFAULT_MAX_BYTES });
  let resultText = `${summary}\n\n${truncation.content}`;
  if (truncation.truncated) {
    resultText += `\n\n[Output truncated: showing ${truncation.outputLines} of ${truncation.totalLines} diagnostics]`;
  }

  return {
    content: [{ type: "text" as const, text: resultText }],
    details: { count: allDiagnostics.length, errors, warnings, files: fileCount, files_published: filesPublished },
  };
}
