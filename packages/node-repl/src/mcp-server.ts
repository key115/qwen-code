/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: MCP サーバー（@modelcontextprotocol/sdk の McpServer）を生成し、
// 2 つのツール `js`（永続 Node.js セッションでの JavaScript 実行）と `js_reset`（セッション破棄）を登録する。
// - 実行そのものは kernel-manager.ts の NodeReplKernelManager（カーネル子プロセス管理）に委譲。
// - 実行結果の MCP 形式への変換は output-adapter.ts の convertOutcomeToMcpResult()。
// - src/index.ts の main() から createNodeReplMcpServer(resolveContextFromEnv()) として呼ばれる。
import os from 'node:os';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { NodeReplKernelManager } from './kernel-manager.js';
import { NodeReplSecurityPolicy } from './security-policy.js';
import { convertOutcomeToMcpResult } from './output-adapter.js';
import { createDebugLogger } from './debug-log.js';

const debugLogger = createDebugLogger('NODE_REPL');

// 【補足】js ツールのタイムアウト既定 30 秒・上限 10 分、title の最大長 80 文字。
// `30_000` の `_` は数値の桁区切り（Java の 30_000 と同じ）。
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 10 * 60_000;
const MAX_TITLE_LENGTH = 80;

export interface NodeReplServerContext {
  /** Working directory for the kernel child (module resolution base). （カーネル子プロセスの作業ディレクトリ。モジュール解決の基準） */
  cwd: string;
  /** Home directory exposed to the cell as nodeRepl.homeDir. （セルに nodeRepl.homeDir として公開するホームディレクトリ） */
  homeDir: string;
  /** Root dir under which per-session temp dirs are created. （セッションごとの一時ディレクトリを作る親ディレクトリ） */
  tmpRootDir: string;
  /** Directories the cell may read via file: URLs / emitImage. （セルが file: URL や emitImage で読み取ってよいディレクトリ） */
  readableRoots: string[];
  // 【補足】bare import の解決に追加する node_modules ディレクトリ（QWEN_NODE_REPL_MODULE_DIRS 由来）。
  moduleRoots?: string[];
}

// 【補足】LLM に見せるツール説明文とサーバーの instructions（プロンプトの一部になる）。
const JS_DESCRIPTION =
  'Execute JavaScript in a persistent Node.js session with top-level await. ' +
  'The first call preloads global cua and displays runtime documentation. ' +
  'On the first invocation, call only cua.getState() or cua.getApp(name), then read the returned documentation before continuing. Use cua.rewriteDocumentation() ' +
  'after context compaction. Use nodeRepl.write(value) for explicit output.';

export const NODE_REPL_INSTRUCTIONS =
  'Use js for persistent JavaScript and follow the runtime documentation returned on the first call.';

/**
 * Read the package version at runtime so it cannot drift from package.json.
 * `../package.json` resolves correctly from both the built (dist/) and source
 * (src/) layouts, since both are one level below the package root.
 *
 * 日本語
 * package.json とずれないよう、パッケージのバージョンを実行時に読み取る。
 * `../package.json` はビルド後（dist/）でもソース（src/）でも正しく解決される。どちらも
 * パッケージルートの 1 階層下にあるため。
 */
function resolvePackageVersion(): string {
  try {
    const raw = readFileSync(
      new URL('../package.json', import.meta.url),
      'utf8',
    );
    const version = (JSON.parse(raw) as { version?: unknown }).version;
    if (typeof version === 'string') return version;
  } catch {
    // Fall through to the sentinel below.
    // 下の番兵値（'0.0.0'）にフォールスルーする。
  }
  return '0.0.0';
}

// 【補足】isError: true の CallToolResult。MCP では例外を投げずに「ツールのエラー結果」として返すと、
// LLM がエラー内容を読んで対処できる。
function cellError(message: string): CallToolResult {
  return { isError: true, content: [{ type: 'text', text: message }] };
}

// 【補足】MCP サーバーと、その後始末関数 dispose（実行中セルの中断＋カーネル停止）を返す。
export function createNodeReplMcpServer(context: NodeReplServerContext): {
  server: McpServer;
  dispose: () => Promise<void>;
} {
  const manager = new NodeReplKernelManager({
    cwd: context.cwd,
    homeDir: context.homeDir,
    tmpRootDir: context.tmpRootDir,
    policy: NodeReplSecurityPolicy.default(),
    readableRoots: context.readableRoots,
    preloadCua: true,
  });
  // 【補足】モジュールルートの登録を即時実行の async 関数（IIFE）で開始し、その Promise を保持する。
  // 各ツール呼び出しは `await initialized` で登録完了を待つ。未処理の reject 警告を避けるため catch を付けておく。
  const initialized = (async () => {
    for (const root of context.moduleRoots ?? [])
      await manager.addModuleRoot(root);
  })();
  void initialized.catch(() => undefined);
  // 【補足】実行中の js 呼び出しの中断コントローラ。同時に 1 セルしか実行しない（カーネルは 1 つ）。
  let active: AbortController | undefined;

  const server = new McpServer(
    { name: 'node-repl', version: resolvePackageVersion() },
    { instructions: NODE_REPL_INSTRUCTIONS, maxToolInputElements: 100_000 },
  );

  server.registerTool(
    'js',
    {
      title: 'JavaScript',
      description: JS_DESCRIPTION,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
      inputSchema: {
        code: z.string().min(1).describe('JavaScript source to execute.'),
        timeout_ms: z
          .number()
          .int()
          .min(1)
          .max(MAX_TIMEOUT_MS)
          .default(DEFAULT_TIMEOUT_MS)
          .describe(`Execution timeout in ms (default ${DEFAULT_TIMEOUT_MS}).`),
        title: z
          .string()
          .min(1)
          .max(MAX_TITLE_LENGTH)
          .optional()
          .describe('Short user-facing description of this call.'),
      },
    },
    // 【補足】ハンドラ。引数は zod スキーマで検証済み（分割代入で受け取る）。extra.signal は
    // MCP クライアントからのキャンセル（notifications/cancelled）で中断される AbortSignal で、
    // それを自前の AbortController に橋渡ししてカーネルの exec に渡す。
    async ({ code, timeout_ms, title }, extra): Promise<CallToolResult> => {
      if (active)
        return cellError(
          'A js call is already running. Wait for its terminal result.',
        );
      if (title) debugLogger.debug(`exec cell: ${title}`);
      const controller = new AbortController();
      active = controller;
      const onAbort = () => controller.abort();
      extra.signal.addEventListener('abort', onAbort, { once: true });
      if (extra.signal.aborted) controller.abort();
      try {
        await initialized;
        const outcome = await manager.exec({
          code,
          timeoutMs: timeout_ms ?? DEFAULT_TIMEOUT_MS,
          signal: controller.signal,
        });
        return convertOutcomeToMcpResult(outcome);
      } catch (error) {
        return cellError(
          error instanceof Error ? error.message : String(error),
        );
      } finally {
        extra.signal.removeEventListener('abort', onAbort);
        if (active === controller) active = undefined;
      }
    },
  );

  server.registerTool(
    'js_reset',
    {
      title: 'Reset JavaScript session',
      description:
        'Discard all bindings and module state. The next js call starts a fresh session and displays documentation again.',
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {},
    },
    // 【補足】実行中のセルがあれば中断してから、カーネルをリセット（次の js 呼び出しで新しいカーネルが起動）。
    async (): Promise<CallToolResult> => {
      active?.abort();
      try {
        await initialized;
        await manager.reset();
        return {
          content: [
            {
              type: 'text',
              text: 'JavaScript session reset. All bindings were discarded; host module roots were retained.',
            },
          ],
        };
      } catch (error) {
        return cellError(
          error instanceof Error ? error.message : String(error),
        );
      }
    },
  );

  return {
    server,
    async dispose() {
      active?.abort();
      await manager.dispose();
    },
  };
}

/**
 * Resolves the kernel host context from the process environment, so the server
 * needs no qwen-code Config. `cwd` is the process cwd (set by the MCP host via
 * mcpServers.<name>.cwd); extra readable roots come from QWEN_NODE_REPL_ROOTS
 * (path-list, os-specific delimiter).
 *
 * 日本語
 * カーネルのホストコンテキストをプロセスの環境から決定する。これによりサーバーは qwen-code の
 * Config を必要としない。`cwd` はプロセスのカレントディレクトリ（MCP ホストが
 * mcpServers.<name>.cwd で設定する）。追加の読み取り可能ルートは QWEN_NODE_REPL_ROOTS から取得する
 * （パスリスト形式。区切り文字は OS 依存: POSIX は `:`、Windows は `;`）。
 * 【補足】QWEN_NODE_REPL_MODULE_DIRS も同じ形式で、moduleRoots になる。
 */
export function resolveContextFromEnv(): NodeReplServerContext {
  const cwd = process.cwd();
  const extraRoots = (process.env['QWEN_NODE_REPL_ROOTS'] ?? '')
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  return {
    cwd,
    homeDir: os.homedir(),
    tmpRootDir: path.join(os.tmpdir(), 'qwen-node-repl'),
    readableRoots: [cwd, ...extraRoots],
    moduleRoots: (process.env['QWEN_NODE_REPL_MODULE_DIRS'] ?? '')
      .split(path.delimiter)
      .map((entry) => entry.trim())
      .filter(Boolean),
  };
}
