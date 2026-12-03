/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Dynamic MCP headers helper.
 *
 * Allows users to specify an external script (headersHelper) that generates
 * authentication headers at connection time. This matters for deployments
 * MCP servers that require short-lived tokens (JWT, OIDC, STS credentials).
 *
 * The script is executed with a 10 s timeout and receives server context via
 * environment variables. Its stdout must be a JSON object of string key-value
 * pairs which are merged on top of any static headers.
 *
 * 日本語
 * MCP の動的ヘッダー生成ヘルパー。
 *
 * ユーザーが外部スクリプト（headersHelper）を指定し、接続時に認証ヘッダーを生成させられる。
 * 短命なトークン（JWT、OIDC、STS 認証情報など）を必要とする MCP サーバーを運用する環境で重要になる。
 *
 * スクリプトは 10 秒のタイムアウト付きで実行され、サーバー情報を環境変数で受け取る。
 * 標準出力は「文字列キー・文字列値」の JSON オブジェクトでなければならず、
 * 静的ヘッダーの上にマージ（上書き）される。
 *
 * 【補足】このファイルの役割と呼び出し元:
 * - getMcpHeadersFromHelper() は ../httpPreparation.ts（HTTP 接続の準備）と
 *   ../oauth/transport.ts（OAuth 付きトランスポート作成）から呼ばれる。
 * - 設定例: `"headersHelper": "/path/to/get-token.sh"` → スクリプトが
 *   `{"Authorization":"Bearer xxx"}` を出力すると、そのヘッダーで接続する。
 * - 失敗しても例外は投げず null を返し、接続処理自体は止めない設計。
 */

import { execFile } from 'node:child_process';
import type { MCPServerConfig } from '../../../config/config.js';
import { runLogger } from '../../../utils/runLogger.js';
import type { McpClientContext } from '../../mcpClientContext.js';

/** Result of a child-process execution (mirrors execFileNoThrow shape). （子プロセス実行結果。execFileNoThrow と同じ形） */
interface ExecResult {
  stdout: string;
  stderr: string;
  code: number;
}

// 【補足】シェル経由（shell: true）でコマンドを実行し、結果を Promise で返す。
// 失敗時も reject せず、終了コード付きで resolve する（呼び出し側で code を見て判定するため）。
// コールバック形式の Node.js API（execFile）を `new Promise` で包んで async/await で使えるようにしている。
// maxBuffer は出力上限 1MB、timeout 超過や signal による中断時もエラー扱いで code が入る。
function execFileWithShell(
  command: string,
  env: Record<string, string | undefined>,
  timeout: number,
  signal?: AbortSignal,
): Promise<ExecResult> {
  return new Promise((resolve) => {
    execFile(
      command,
      [],
      {
        shell: true,
        signal,
        timeout,
        encoding: 'utf8',
        maxBuffer: 1_000_000,
        env,
      },
      (error, stdout, stderr) => {
        if (error) {
          const code =
            error.code && typeof error.code === 'number' ? error.code : 1;
          resolve({ stdout: stdout || '', stderr: stderr || '', code });
        } else {
          resolve({ stdout: stdout || '', stderr: stderr || '', code: 0 });
        }
      },
    );
  });
}

/**
 * Execute the headersHelper script and return dynamic headers.
 *
 * 日本語
 * headersHelper スクリプトを実行し、動的ヘッダーを返す。
 *
 * 【補足】処理の流れ:
 *   1. 中断済みなら即例外（signal?.throwIfAborted()）。headersHelper 未設定なら null
 *   2. ワークスペースが信頼されていなければ実行しない（任意コマンド実行になるため）
 *   3. 環境変数 QODEER_MCP_SERVER_NAME / QODEER_MCP_SERVER_URL を付けてスクリプトを実行
 *   4. 終了コード 0 かつ出力あり → JSON としてパースし、オブジェクトかつ全値が文字列か検証
 *   5. どこかで失敗したらエラーログを出して null を返す（冒頭の中断チェック以外は、例外を外へ出さない）
 *
 * @returns Parsed headers object, or `null` when not configured / on failure.
 *   （パース済みのヘッダーオブジェクト。未設定または失敗時は `null`）
 */
export async function getMcpHeadersFromHelper(
  serverName: string,
  config: MCPServerConfig,
  cliConfig?: McpClientContext,
  signal?: AbortSignal,
): Promise<Record<string, string> | null> {
  signal?.throwIfAborted();
  if (!config.headersHelper) {
    return null;
  }

  // Security: require workspace trust for project/local-scoped configs.
  // 日本語: セキュリティ対策。プロジェクト／ローカルスコープの設定ではワークスペースの信頼を必須とする。
  if (cliConfig && !cliConfig.isTrustedFolder()) {
    runLogger.error(
      `Security: headersHelper for MCP server '${serverName}' skipped – workspace is not trusted.`,
    );
    return null;
  }

  try {
    runLogger.log(
      `[MCP:${serverName}] Executing headersHelper to get dynamic headers`,
    );

    const serverUrl = config.url || config.httpUrl || '';

    const result = await execFileWithShell(
      config.headersHelper,
      {
        ...process.env,
        QODEER_MCP_SERVER_NAME: serverName,
        QODEER_MCP_SERVER_URL: serverUrl,
      },
      10_000,
      signal,
    );
    signal?.throwIfAborted();

    if (result.code !== 0 || !result.stdout) {
      throw new Error(
        `headersHelper for MCP server '${serverName}' exited with code ${result.code}` +
          (result.stderr ? `: ${result.stderr.trim()}` : ''),
      );
    }

    const parsed: unknown = JSON.parse(result.stdout.trim());

    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      throw new Error(
        `headersHelper for MCP server '${serverName}' must return a JSON object with string key-value pairs`,
      );
    }

    // Validate all values are strings.
    // 日本語: すべての値が文字列であることを検証する（HTTP ヘッダー値は文字列でなければならない）。
    for (const [key, value] of Object.entries(
      parsed as Record<string, unknown>,
    )) {
      if (typeof value !== 'string') {
        throw new Error(
          `headersHelper for MCP server '${serverName}' returned non-string value for key "${key}": ${typeof value}`,
        );
      }
    }

    runLogger.log(
      `[MCP:${serverName}] Successfully retrieved ${Object.keys(parsed).length} headers from headersHelper`,
    );
    return parsed as Record<string, string>;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    runLogger.error(
      `[MCP:${serverName}] Error getting headers from headersHelper: ${msg}`,
    );
    // Return null instead of throwing to avoid blocking the connection.
    // 日本語: 接続自体を妨げないよう、例外を投げずに null を返す。
    // 【補足】catch 内なので、throwIfAborted() による中断の例外もここで握りつぶされ null になる点に注意。
    return null;
  }
}

/**
 * Get combined headers for an MCP server (static expanded + dynamic).
 * Dynamic headers override static headers when both are present.
 *
 * 日本語
 * MCP サーバー用の結合済みヘッダー（展開済みの静的ヘッダー + 動的ヘッダー）を取得する。
 * 両方に同じキーがあれば動的ヘッダーが優先される。
 * 【補足】スプレッド構文の後勝ちでマージしている。
 */
export async function getMcpServerHeaders(
  serverName: string,
  config: MCPServerConfig,
  cliConfig?: McpClientContext,
): Promise<Record<string, string>> {
  const staticHeaders: Record<string, string> = { ...(config.headers || {}) };
  const dynamicHeaders =
    (await getMcpHeadersFromHelper(serverName, config, cliConfig)) || {};

  return {
    ...staticHeaders,
    ...dynamicHeaders,
  };
}
