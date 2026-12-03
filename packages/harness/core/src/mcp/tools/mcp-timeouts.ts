/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: MCP 通信に関するタイムアウト値の決定ロジックと、ツール呼び出し用の
// 無応答監視タイマー（McpToolIdleWatchdog）を提供する。タイムアウトには 3 種類ある:
//   1. リクエストタイムアウト: 接続初期化や一覧取得（discovery）用。環境変数 MCP_TIMEOUT、既定 30 秒
//   2. ハードタイムアウト: ツール呼び出し 1 回の絶対的な上限時間。サーバー設定 timeout → 環境変数 MCP_TOOL_TIMEOUT → 既定値の順
//   3. アイドルタイムアウト: 応答も進捗通知も無い状態が続いたら打ち切る監視時間。進捗が来るたびにリセットされる
// 主な利用元: mcp-tool.ts（ツール呼び出し）、mcp-prompt.ts / mcp-resource.ts（一覧取得）、client/progress.ts（監視の操作）。
import type { MCPServerConfig } from '../../config/config.js';
import { BRAND_FIXED_ENV_PREFIX } from '../../config/brand.js';

// 【補足】アイドルタイムアウトを上書きする環境変数名（ブランド接頭辞付き）。0 を指定すると監視を無効化できる。
export const ENV_MCP_TOOL_IDLE_TIMEOUT = `${BRAND_FIXED_ENV_PREFIX}MCP_TOOL_IDLE_TIMEOUT`;

// 【補足】数値リテラルの `_` は桁区切りで、Java と同じく値には影響しない。30_000 ミリ秒 = 30 秒。
// ハードタイムアウトの既定値 100_000_000 ミリ秒（約 27.8 時間）は実質「無制限」に近い値で、通常はアイドルタイムアウトが先に働く。
export const MCP_REQUEST_TIMEOUT_DEFAULT_MSEC = 30_000;
export const MCP_TOOL_HARD_TIMEOUT_DEFAULT_MSEC = 100_000_000;

/**
 * Connect/discovery request timeout. Per-server `timeout` is intentionally
 * reserved for tool calls and never overrides this value.
 *
 * 日本語
 * 接続・検出（discovery）リクエストのタイムアウト。サーバーごとの `timeout` 設定は
 * 意図的にツール呼び出し専用とし、この値を上書きすることはない。
 */
export const MCP_CONNECT_TIMEOUT_MSEC = MCP_REQUEST_TIMEOUT_DEFAULT_MSEC;

/**
 * Default hard wall-clock limit for a tool call when neither the server nor
 * MCP_TOOL_TIMEOUT provides a value.
 *
 * 日本語
 * サーバー設定と MCP_TOOL_TIMEOUT のどちらも値を与えない場合の、ツール呼び出しの既定の
 * ハード上限（実時間 wall-clock）。
 */
export const MCP_CALL_TIMEOUT_MSEC = MCP_TOOL_HARD_TIMEOUT_DEFAULT_MSEC;
export const MCP_TOOL_TIMEOUT_MIN_MSEC = 1_000;
// 【補足】上限 2_147_483_647 は 32 ビット符号付き整数の最大値。Node.js の setTimeout はこれを超える遅延を
// 扱えない（超えると即時実行扱いになる）ため、ここでクランプする。
// アイドルタイムアウトの既定値: stdio（ローカルプロセス）は 30 分、リモート（HTTP/SSE/WS）は 5 分。
export const MCP_TOOL_TIMEOUT_MAX_MSEC = 2_147_483_647;
export const MCP_STDIO_TOOL_IDLE_TIMEOUT_DEFAULT_MSEC = 1_800_000;
export const MCP_REMOTE_TOOL_IDLE_TIMEOUT_DEFAULT_MSEC = 300_000;
export const MCP_TOOL_IDLE_TIMEOUT_MESSAGE = 'MCP tool idle timeout';

// 【補足】`Pick<T, K>` は型 T から指定したプロパティだけを取り出した型を作るユーティリティ型。
// タイムアウト計算に必要な項目だけに依存することを型で表している。
type McpTimeoutConfig = Pick<
  MCPServerConfig,
  'command' | 'httpUrl' | 'timeout' | 'type' | 'url'
>;

// 【補足】環境変数の文字列を整数に変換する。未設定・空文字・数値でない場合は undefined（=未指定扱い）。
function parseEnvInteger(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === '') return undefined;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : undefined;
}

// 【補足】サーバー設定の timeout が有効（有限かつ最小値 1 秒以上）ならその値、そうでなければ undefined。
function validServerTimeout(timeout: number | undefined): number | undefined {
  return timeout !== undefined &&
    Number.isFinite(timeout) &&
    timeout >= MCP_TOOL_TIMEOUT_MIN_MSEC
    ? timeout
    : undefined;
}

function clampToolTimeout(timeout: number): number {
  return Math.min(
    Math.max(timeout, MCP_TOOL_TIMEOUT_MIN_MSEC),
    MCP_TOOL_TIMEOUT_MAX_MSEC,
  );
}

/**
 * Resolves the timeout for MCP initialize and discovery requests.
 * Per-server tool timeout configuration intentionally does not participate.
 *
 * 日本語
 * MCP の initialize（接続初期化）と検出リクエストのタイムアウトを決定する。
 * サーバーごとのツールタイムアウト設定は意図的に関与させない。
 */
export function resolveMcpRequestTimeoutMs(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const configured = parseEnvInteger(env['MCP_TIMEOUT']);
  return configured !== undefined && configured > 0
    ? configured
    : MCP_REQUEST_TIMEOUT_DEFAULT_MSEC;
}

/**
 * Resolves the hard wall-clock limit for one MCP tool call.
 * Progress notifications never extend this deadline.
 *
 * 日本語
 * MCP ツール呼び出し 1 回分のハード上限（実時間）を決定する。
 * 進捗通知（progress notification）が来てもこの期限は延長されない。
 */
export function resolveMcpToolHardTimeoutMs(
  config: Pick<MCPServerConfig, 'timeout'> | undefined,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const serverTimeout = validServerTimeout(config?.timeout);
  const envTimeout = parseEnvInteger(env['MCP_TOOL_TIMEOUT']);
  // 【補足】`??` は左辺が null/undefined のときだけ右辺を使う演算子。優先順位は
  // サーバー設定 → 環境変数 MCP_TOOL_TIMEOUT（正の値のみ）→ 既定値。最後に 1 秒〜setTimeout の上限に収める。
  const candidate =
    serverTimeout ??
    (envTimeout !== undefined && envTimeout > 0 ? envTimeout : undefined) ??
    MCP_TOOL_HARD_TIMEOUT_DEFAULT_MSEC;

  return clampToolTimeout(candidate);
}

// 【補足】トランスポート種別からアイドルタイムアウトの既定値を推定する。
// - sdk / IDE 連携（sse-ide, ws-ide）は 0 = 監視しない（同一プロセスや IDE 内で動くため）【推測】
// - type が http/sse/ws、または httpUrl/url があればリモートとみなし 5 分
// - それ以外（command で起動する stdio サーバー）は 30 分
function inferIdleTimeoutDefault(config: McpTimeoutConfig | undefined): number {
  const type = config?.type as string | undefined;
  if (type === 'sdk' || type === 'sse-ide' || type === 'ws-ide') return 0;
  if (
    type === 'http' ||
    type === 'sse' ||
    type === 'ws' ||
    config?.httpUrl !== undefined ||
    config?.url !== undefined
  ) {
    return MCP_REMOTE_TOOL_IDLE_TIMEOUT_DEFAULT_MSEC;
  }
  return MCP_STDIO_TOOL_IDLE_TIMEOUT_DEFAULT_MSEC;
}

/**
 * Resolves the no-response/no-progress watchdog for one MCP tool call.
 * A configured server timeout can extend the transport default, but the idle
 * deadline never exceeds the hard tool-call deadline.
 *
 * 日本語
 * MCP ツール呼び出し 1 回分の「無応答・無進捗」監視時間を決定する。
 * サーバー設定の timeout はトランスポートの既定値を延長できるが、アイドル期限が
 * ハードな呼び出し期限を超えることはない。
 * 【補足】0 を返したら監視なし。計算は min(max(基準アイドル値, サーバー timeout, 1 秒), ハード上限)。
 */
export function resolveMcpToolIdleTimeoutMs(
  config: McpTimeoutConfig | undefined,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const defaultIdle = inferIdleTimeoutDefault(config);
  if (defaultIdle === 0) return 0;

  const envIdle = parseEnvInteger(env[ENV_MCP_TOOL_IDLE_TIMEOUT]);
  if (envIdle === 0) return 0;

  const baseIdle = envIdle !== undefined && envIdle > 0 ? envIdle : defaultIdle;
  const serverTimeout = validServerTimeout(config?.timeout) ?? 0;
  const hardTimeout = resolveMcpToolHardTimeoutMs(config, env);

  return Math.min(
    Math.max(baseIdle, serverTimeout, MCP_TOOL_TIMEOUT_MIN_MSEC),
    hardTimeout,
  );
}

/**
 * Resettable idle watchdog for one MCP tool call. The hard wall-clock timeout
 * remains owned by the MCP SDK and is deliberately unaffected by activity.
 *
 * 日本語
 * MCP ツール呼び出し 1 回分の、リセット可能な無応答監視タイマー（idle watchdog）。
 * ハードな実時間タイムアウトは MCP SDK 側が管理しており、活動（進捗など）の影響を意図的に受けない。
 * 【補足】使い方（mcp-tool.ts）:
 *   1. 呼び出しごとに生成し、signal を外部の AbortSignal と AbortSignal.any() で合成して SDK へ渡す
 *   2. 進捗通知が来るたびに client/progress.ts から touch() が呼ばれ、タイマーを最初からやり直す
 *   3. ユーザー入力待ち（elicitation）の間は pause()/resume() で監視を止める（ネスト可能なのでカウンタで管理）
 *   4. 期限内に何も来なければ abort() され、signal 経由で呼び出しが中断される。終了時は dispose() でタイマーを解除する
 */
export class McpToolIdleWatchdog {
  private readonly abortController = new AbortController();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private pauseDepth = 0;

  // 【補足】`private readonly timeoutMs` のようにコンストラクタ引数に修飾子を付けると、同名のフィールドが自動で宣言・代入される
  // （TypeScript の「パラメータプロパティ」。Java でフィールド宣言と this.x = x を書くのを省略したもの）。生成と同時に監視を開始する。
  constructor(private readonly timeoutMs: number) {
    this.arm();
  }

  // 【補足】タイムアウト時に abort される中断シグナル。ツール呼び出しにこれを渡しておくと期限切れで中断される。
  get signal(): AbortSignal {
    return this.abortController.signal;
  }

  // 【補足】活動があったことを知らせ、タイマーをリセットする。一時停止中や既に中断済みなら何もしない。
  touch(): void {
    if (this.pauseDepth > 0 || this.abortController.signal.aborted) return;
    this.arm();
  }

  // 【補足】監視を一時停止する。pause が複数回呼ばれても、同じ回数 resume されるまで再開しない。
  pause(): void {
    this.pauseDepth += 1;
    this.clearTimer();
  }

  resume(): void {
    if (this.pauseDepth === 0) return;
    this.pauseDepth -= 1;
    if (this.pauseDepth === 0) this.arm();
  }

  dispose(): void {
    this.clearTimer();
  }

  // 【補足】タイマーを（再）設定する。timeoutMs が 0 以下なら監視無効。期限が来たら理由付きの Error で abort する。
  private arm(): void {
    this.clearTimer();
    if (this.timeoutMs <= 0 || this.abortController.signal.aborted) return;
    this.timer = setTimeout(() => {
      this.abortController.abort(
        new Error(`${MCP_TOOL_IDLE_TIMEOUT_MESSAGE} after ${this.timeoutMs}ms`),
      );
    }, this.timeoutMs);
  }

  private clearTimer(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }
}
