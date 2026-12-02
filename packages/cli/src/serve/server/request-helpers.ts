/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  MAX_WORKSPACE_PATH_LENGTH,
  translateAndCheckAbsoluteWorkspacePath,
} from '@qwen-code/acp-bridge/workspacePaths';
import type { Request, Response } from 'express';
import type { AcpSessionBridge } from '@qwen-code/acp-bridge/bridgeTypes';
import { normalizeSessionIdForLookup } from '../../config/session-id.js';
import { writeStderrLine } from '../../utils/stdioHelpers.js';
import type { WorkspaceRequestContext } from '../workspace-service/index.js';

// 【補足】このファイルの役割: daemon（qwen serve）の Express ルート群が共通で使う
// リクエスト解析・検証ヘルパーの集まり。JSON ボディの安全化（プロトタイプ汚染対策）、
// セッション ID / クライアント ID / cwd / MCP サーバー名の検証、権限投票ボディの検証、
// SSE（Server-Sent Events）用クエリ・Last-Event-ID ヘッダーの解析、ログ注入対策などを提供する。
// 呼び出し元: packages/cli/src/serve/server.ts、run-qwen-serve.ts、routes/session.ts、
// routes/permission.ts、routes/sse-events.ts など多数。
// 共通の約束事: 多くの parse* 関数は検証失敗時に自分で 400 応答を送り、null や undefined を返す。
// 呼び出し側はその戻り値を見て即座に処理を打ち切る（short-circuit）。

// 【補足】sendJsonBodyParserError: express.json()（body-parser）が投げたエラーを適切な HTTP 応答に変換する。
// 戻り値 true なら応答済み、false なら呼び出し側（汎用エラーハンドラー）で 500 等を返す。
// - 不正な JSON → SyntaxError かつ status 400 → 400 "Invalid JSON"
// - ボディ上限超過 → status 413 → 413 "Request body too large"
// `'status' in err` は JavaScript のプロパティ存在チェックで、TypeScript では型の絞り込みにも使われる。
export function sendJsonBodyParserError(res: Response, err: unknown): boolean {
  if (
    err instanceof SyntaxError &&
    'status' in err &&
    (err as { status: number }).status === 400
  ) {
    res.status(400).json({ error: 'Invalid JSON in request body' });
    return true;
  }
  // body-parser raises a typed error with `status: 413` when a
  // request body exceeds the `express.json({ limit: '10mb' })`
  // ceiling. Without this branch it falls through to the 500 path
  // and clients see a misleading "Internal server error" instead
  // of a clear "payload too large" — which is the kind of error
  // they can actually act on (chunk the request, raise the limit).
  // body-parser は、リクエストボディが `express.json({ limit: '10mb' })` の上限を超えると
  // `status: 413` 付きの型付きエラーを投げる。この分岐が無いと 500 の経路に落ちて、
  // クライアントには紛らわしい "Internal server error" が見えてしまう。本来は
  // クライアントが対処可能な（リクエストを分割する、上限を上げる）"payload too large" を返すべきもの。
  if (
    err &&
    typeof err === 'object' &&
    'status' in err &&
    (err as { status: number }).status === 413
  ) {
    res.status(413).json({ error: 'Request body too large (max 10 MB)' });
    return true;
  }
  return false;
}

/**
 * Keys stripped by `safeBody` to defend against prototype-pollution
 * Routes downstream of `safeBody` spread
 * the filtered result into objects passed to the bridge / ACP SDK;
 * without this scrub a client could set
 * `{"__proto__": {"polluted": true}}` and pollute
 * `Object.prototype` via downstream spreads.
 *
 * **Cross-reference for route maintainers:** the POST `/session`
 * route distinguishes "absent" from "present" via `'cwd' in body`
 * against `safeBody`'s output. The semantics rely on this set NOT
 * overlapping with user-payload keys. If you ever add a key here
 * that a route's presence-check cares about (highly unlikely — this
 * set is the JS prototype-attack triple, plus a route would have
 * to deliberately name a property after one of these), the
 * presence-check needs to move to the pre-`safeBody` `req.body`
 * (with its own pollution guard) or `safeBody` needs to return a
 * separate "raw-keys" set alongside the filtered object.
 *
 * 日本語
 * プロトタイプ汚染（prototype pollution）対策として `safeBody` が取り除くキー。
 * `safeBody` より下流のルートは、フィルタ後の結果をスプレッドしてブリッジ / ACP SDK に渡す
 * オブジェクトを作る。この除去が無いと、クライアントが `{"__proto__": {"polluted": true}}` を送り、
 * 下流のスプレッド経由で `Object.prototype` を汚染できてしまう。
 *
 * **ルート保守者向けの相互参照:** POST `/session` ルートは、`safeBody` の出力に対する
 * `'cwd' in body` で「キーが無い」と「キーがある」を区別している。この意味論は、ここの集合が
 * ユーザーペイロードのキーと重ならないことに依存する。もしルートの存在チェックが気にするキーを
 * ここに追加する場合（ほぼあり得ない — この集合は JS のプロトタイプ攻撃の 3 点セットであり、
 * ルートがわざわざこれらの名前のプロパティを使う必要がある）、存在チェックを `safeBody` 適用前の
 * `req.body`（独自の汚染ガード付き）に移すか、`safeBody` がフィルタ済みオブジェクトと並べて
 * 別の「生キー（raw-keys）」集合を返すようにする必要がある。
 *
 * 【補足】JavaScript のオブジェクトは `__proto__` 経由で親（プロトタイプ）を書き換えられるため、
 * 外部入力のキーをそのまま別オブジェクトへコピーすると全オブジェクトに影響しうる。Java には無い種類の脆弱性。
 */
const PROTOTYPE_POLLUTION_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

// 【補足】クライアント識別ヘッダー名と各種長さ上限。CLIENT_ID_RE は英数字と `._:-` のみ許可する。
// INVALID_PERMISSION_OUTCOME_ERROR は権限投票ボディが不正なときの 400 応答メッセージ。
export const CLIENT_ID_HEADER = 'x-qwen-client-id';
export const MAX_CLIENT_ID_LENGTH = 128;
export const MAX_TOOL_NAME_LENGTH = 256;
export const MAX_SKILL_NAME_LENGTH = 256;
export const MAX_SERVER_NAME_LENGTH = 256;
export const CLIENT_ID_RE = /^[A-Za-z0-9._:-]+$/;
const INVALID_PERMISSION_OUTCOME_ERROR =
  '`outcome` must be `{ outcome: "cancelled" }` or `{ outcome: "selected", optionId: string }`';

// 【補足】遅延起動（deferred）されるワークスペースランタイムについて、そのリクエストが
// ランタイム起動を開始したのか（started_on_request）、既に進行中の起動に合流したのか（joined）と、
// 待ち時間を記録する。run-qwen-serve.ts が setDeferredRuntimeRequestTiming() で書き込み、
// telemetry.ts が getDeferredRuntimeRequestTiming() で読み取ってテレメトリに載せる。
export interface DeferredRuntimeRequestTiming {
  startedAt: Date;
  path: 'started_on_request' | 'joined';
  waitMs?: number;
}

// 【補足】Express の Request オブジェクトに独自データを付けるためのキー。文字列ではなく Symbol を使うことで、
// 他のミドルウェアのプロパティと衝突しない（`unique symbol` 型はこの定数固有の Symbol 型を表す）。
const deferredRuntimeTimingKey: unique symbol = Symbol(
  'deferredRuntimeRequestTiming',
);

type DeferredRuntimeTimedRequest = Request & {
  [deferredRuntimeTimingKey]?: DeferredRuntimeRequestTiming;
};

export function setDeferredRuntimeRequestTiming(
  req: Request,
  timing: DeferredRuntimeRequestTiming,
): void {
  (req as DeferredRuntimeTimedRequest)[deferredRuntimeTimingKey] = timing;
}

export function getDeferredRuntimeRequestTiming(
  req: Request,
): DeferredRuntimeRequestTiming | undefined {
  return (req as DeferredRuntimeTimedRequest)[deferredRuntimeTimingKey];
}

// 【補足】AcpSessionBridge.respondToPermission の第 2 引数の型を取り出す。
// `Parameters<F>` は関数型 F の引数型をタプルで得るユーティリティ型、`[1]` で 2 番目を取る。
type PermissionVoteResponse = Parameters<
  AcpSessionBridge['respondToPermission']
>[1];

/**
 * Coerce `req.body` into a safe `Record<string, unknown>` for route
 * handlers.
 *
 * Strips the `PROTOTYPE_POLLUTION_KEYS` set before returning. Uses an
 * `Object.create(null)` target so the returned object itself has no
 * prototype either, blocking second-order spread-into-default-
 * prototype attacks.
 *
 * 日本語
 * ルートハンドラー向けに、`req.body` を安全な `Record<string, unknown>` に変換する。
 *
 * 返す前に `PROTOTYPE_POLLUTION_KEYS` のキーを取り除く。コピー先には `Object.create(null)` を
 * 使うので、返すオブジェクト自体もプロトタイプを持たず、既定プロトタイプを持つオブジェクトへ
 * さらにスプレッドされる二次的な攻撃も防ぐ。
 * 【補足】ボディがオブジェクト以外（配列・null・プリミティブ）の場合は空オブジェクトを返す。
 */
export function safeBody(req: Request): Record<string, unknown> {
  const raw = req.body;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return Object.create(null) as Record<string, unknown>;
  }
  const out = Object.create(null) as Record<string, unknown>;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (PROTOTYPE_POLLUTION_KEYS.has(key)) continue;
    out[key] = value;
  }
  return out;
}

// 【補足】リフレッシュ系ルートのボディから任意の `sessionIds` 配列を取り出して検証する。
// 戻り値: {} = 指定なし（全体対象）、{ sessionIds } = 正規化・重複除去済みの ID 一覧、undefined = 400 送信済み。
// bridge.getSessionSummary() を各 ID で呼んでおり、存在しない ID ならそこで例外が投げられることを
// 期待していると思われる【推測】（呼び出し側の例外ハンドラーで 404 等に変換）。
// `(id): id is string =>` は型ガード（type guard）付きの述語で、every() 通過後は string[] に絞り込まれる。
export function parseRefreshSessionIds(
  body: unknown,
  res: Response,
  bridge: Pick<AcpSessionBridge, 'getSessionSummary'>,
): { sessionIds?: string[] } | undefined {
  if (body === undefined) return {};
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    res.status(400).json({
      error: 'request body must be a JSON object',
      code: 'invalid_request_body',
    });
    return undefined;
  }
  const sessionIds = (body as Record<string, unknown>)['sessionIds'];
  if (sessionIds === undefined) return {};
  if (
    !Array.isArray(sessionIds) ||
    !sessionIds.every(
      (id): id is string => typeof id === 'string' && id.trim().length > 0,
    )
  ) {
    res.status(400).json({
      error: '`sessionIds` must be an array of non-blank strings',
      code: 'invalid_session_ids',
    });
    return undefined;
  }
  const selected = [...new Set(sessionIds.map(normalizeSessionIdForLookup))];
  for (const sessionId of selected) bridge.getSessionSummary(sessionId);
  return { sessionIds: selected };
}

// 【補足】ボディの任意項目 `cwd`（作業ディレクトリ）を検証する。未指定なら boundWorkspace（daemon が
// 紐付いたワークスペース）を使う。文字列でない・長すぎる・絶対パスでない場合は 400 を返して undefined。
export function parseOptionalWorkspaceCwd(
  body: Record<string, unknown>,
  boundWorkspace: string,
  res: Response,
): string | undefined {
  const hasCwd = 'cwd' in body;
  if (hasCwd && typeof body['cwd'] !== 'string') {
    res
      .status(400)
      .json({ error: '`cwd` must be a string absolute path when provided' });
    return undefined;
  }
  if (hasCwd && (body['cwd'] as string).length > MAX_WORKSPACE_PATH_LENGTH) {
    res.status(400).json({
      error: `\`cwd\` exceeds the ${MAX_WORKSPACE_PATH_LENGTH}-character limit`,
    });
    return undefined;
  }
  // #7139: the shared helper maps a Windows-shaped cwd to its container
  // bind mount before the absolute-path check.
  // #7139: 共通ヘルパーは、絶対パス判定の前に Windows 形式の cwd をコンテナの
  // バインドマウント（bind mount）上のパスへ変換する。
  const cwd = translateAndCheckAbsoluteWorkspacePath(
    hasCwd ? (body['cwd'] as string) : boundWorkspace,
  );
  if (cwd === null) {
    res
      .status(400)
      .json({ error: '`cwd` must be an absolute path when provided' });
    return undefined;
  }
  return cwd;
}

// 【補足】ルートパラメーター `:id` からセッション ID を取り出し、検索用に正規化して返す。無ければ 400 で null。
export function requireSessionId(req: Request, res: Response): string | null {
  const sessionId = req.params['id'];
  if (!sessionId) {
    res.status(400).json({ error: '`sessionId` route parameter is required' });
    return null;
  }
  return normalizeSessionIdForLookup(sessionId);
}

// 【補足】`X-Qwen-Client-Id` ヘッダーを解析する。戻り値は 3 状態:
// undefined = ヘッダー無し/空、string = 妥当な ID、null = 不正で 400 送信済み。
export function parseClientIdHeader(
  req: Request,
  res: Response,
): string | undefined | null {
  const raw = req.get(CLIENT_ID_HEADER);
  if (raw === undefined || raw === '') return undefined;
  if (raw.length > MAX_CLIENT_ID_LENGTH || !CLIENT_ID_RE.test(raw)) {
    res.status(400).json({
      error:
        '`X-Qwen-Client-Id` must be a non-empty token of 128 characters or fewer',
      code: 'invalid_client_id',
    });
    return null;
  }
  return raw;
}

/**
 * Decide whether a permission vote arrived from a loopback peer.
 *
 * Per RFC 1122 the entire `127.0.0.0/8` block is loopback (and the
 * IPv4-mapped IPv6 form `::ffff:127.0.0.0/104` mirrors that). IPv6
 * loopback is `::1` (single literal).
 *
 * **Security**: reads `req.socket.remoteAddress` only — does NOT
 * consult `X-Forwarded-For` or any HTTP header (forgeable). Fail-
 * CLOSED: unrecognized shapes return `false`.
 *
 * 日本語
 * 権限投票（permission vote）がループバックのピアから届いたかどうかを判定する。
 *
 * RFC 1122 により `127.0.0.0/8` 全体がループバック（IPv4 射影 IPv6 形式 `::ffff:127.0.0.0/104` も同様）。
 * IPv6 のループバックは `::1`（単一のリテラル）。
 *
 * **セキュリティ**: `req.socket.remoteAddress` だけを読む — `X-Forwarded-For` などの
 * HTTP ヘッダー（偽装可能）は参照しない。フェイルクローズ（fail-closed）: 認識できない形式は `false` を返す。
 */
export function detectFromLoopback(req: {
  socket?: { remoteAddress?: string | undefined };
}): boolean {
  const addr = req.socket?.remoteAddress;
  if (typeof addr !== 'string') return false;
  // IPv6 loopback (single literal).
  // IPv6 ループバック（単一リテラル）。
  if (addr === '::1') return true;
  // IPv4 loopback: 127.0.0.0/8.
  // IPv4 ループバック: 127.0.0.0/8。
  if (addr.startsWith('127.')) return true;
  // IPv4-mapped IPv6 loopback: ::ffff:127.0.0.0/104.
  // IPv4 射影 IPv6 のループバック: ::ffff:127.0.0.0/104。
  if (addr.startsWith('::ffff:127.')) return true;
  return false;
}

/**
 * Validate that a server name from a route parameter is a non-empty
 * alphanumeric string within the length limit and not a reserved JS
 * property name. Emits a 400 JSON response and returns `false` on
 * validation failure.
 *
 * 日本語
 * ルートパラメーターのサーバー名が、空でない英数字（と `_` `-`）の文字列で、長さ制限内であり、
 * JS の予約プロパティ名でないことを検証する。検証に失敗したら 400 の JSON 応答を送り `false` を返す。
 * 【補足】戻り値型 `name is string` は型ガードで、true を返した後の呼び出し側では name が string 型に絞られる。
 * 予約名を弾くのは、サーバー名をオブジェクトのキーとして使う箇所でのプロトタイプ汚染を防ぐためと思われる【推測】。
 */
export function validateMcpRuntimeServerName(
  name: unknown,
  res: Response,
): name is string {
  if (typeof name !== 'string' || name.length === 0) {
    res.status(400).json({
      error: 'Server name is required and must be a non-empty string',
      code: 'invalid_server_name',
    });
    return false;
  }
  if (name.length > MAX_SERVER_NAME_LENGTH) {
    res.status(400).json({
      error: `Server name exceeds ${MAX_SERVER_NAME_LENGTH}-character limit`,
      code: 'invalid_server_name',
    });
    return false;
  }
  if (!/^[A-Za-z0-9_-]+$/.test(name)) {
    res.status(400).json({
      error:
        'Server name must contain only alphanumeric characters, underscores, and hyphens',
      code: 'invalid_server_name',
    });
    return false;
  }
  if (name === '__proto__' || name === 'constructor' || name === 'prototype') {
    res.status(400).json({
      error: 'Server name must not be a reserved JS property name',
      code: 'invalid_server_name',
    });
    return false;
  }
  return true;
}

/**
 * Workspace-level mutation routes validate the parsed `X-Qwen-Client-Id`
 * against the supplied bridge set so the `originatorClientId` stamped
 * onto fan-out events is grounded in a known identity. Returns the
 * validated client id (or `undefined` when no header was supplied),
 * `null` when a 400 has already been emitted.
 *
 * 日本語
 * ワークスペース単位の変更系ルートは、解析済みの `X-Qwen-Client-Id` を渡されたブリッジ集合と
 * 突き合わせて検証し、ファンアウト（fan-out: 全購読者への配信）イベントに刻む `originatorClientId` が
 * 既知の識別子に基づくようにする。検証済みのクライアント ID（ヘッダーが無ければ `undefined`）を返し、
 * 既に 400 を送った場合は `null` を返す。
 */
export function parseAndValidateWorkspaceClientId(
  req: Request,
  res: Response,
  bridge: AcpSessionBridge | readonly AcpSessionBridge[],
): string | undefined | null {
  const raw = parseClientIdHeader(req, res);
  if (raw === null || raw === undefined) return raw;
  const bridges = Array.isArray(bridge) ? bridge : [bridge];
  if (!bridges.some((candidate) => candidate.knownClientIds().has(raw))) {
    res.status(400).json({
      error: `Client id "${raw}" is not registered for this workspace`,
      code: 'invalid_client_id',
      clientId: raw,
    });
    return null;
  }
  return raw;
}

// 【補足】ワークスペースサービス呼び出し用のリクエストコンテキストを作るファクトリー関数を返す（カリー化）。
// boundWorkspace を閉じ込めておき、ルート名とクライアント ID だけ渡せば WorkspaceRequestContext を得られる。
export function createBuildWorkspaceCtx(boundWorkspace: string) {
  return (route: string, clientId?: string): WorkspaceRequestContext => ({
    originatorClientId: clientId,
    route,
    workspaceCwd: boundWorkspace,
  });
}

// 【補足】権限投票ボディを検証し、ブリッジの respondToPermission() に渡せる形にして返す。
// outcome は { outcome: 'cancelled' } か { outcome: 'selected', optionId } のどちらかでなければ 400。
// 検証済みの outcome でボディの同名キーを上書きしてから返す。
export function parsePermissionVoteBody(
  req: Request,
  res: Response,
): PermissionVoteResponse | undefined {
  const body = safeBody(req);
  const outcome = body['outcome'];
  if (!isValidOutcome(outcome)) {
    res.status(400).json({ error: INVALID_PERMISSION_OUTCOME_ERROR });
    return undefined;
  }
  return {
    ...(body as object),
    outcome,
  } as PermissionVoteResponse;
}

function isValidOutcome(
  raw: unknown,
): raw is { outcome: 'cancelled' } | { outcome: 'selected'; optionId: string } {
  if (typeof raw !== 'object' || raw === null) return false;
  const obj = raw as Record<string, unknown>;
  if (obj['outcome'] === 'cancelled') return true;
  // `optionId` must be a non-empty string. An empty string is technically a
  // string but isn't a meaningful selection — letting it through would
  // forward malformed votes to the bridge and the agent would reject the
  // unknown option opaquely.
  // `optionId` は空でない文字列でなければならない。空文字列も一応文字列だが意味のある選択ではなく、
  // 通してしまうと不正な投票がブリッジに転送され、エージェントが未知の選択肢として
  // 理由の分からない形で拒否することになる。
  return (
    obj['outcome'] === 'selected' &&
    typeof obj['optionId'] === 'string' &&
    (obj['optionId'] as string).length > 0
  );
}

/** Range bounds for the `?maxQueued=N` query param on `/session/:id/events`. （`/session/:id/events` のクエリ `?maxQueued=N` の許容範囲） */
const MIN_QUERY_MAX_QUEUED = 16;
const MAX_QUERY_MAX_QUEUED = 2048;

/**
 * Parse the optional `?maxQueued=N` query param on
 * `GET /session/:id/events`. Returns:
 *   - `undefined` — param absent, EventBus uses its default cap (256).
 *   - a positive integer in `[16, 2048]` — caller wants a custom cap.
 *   - `null` — malformed value; the function ALREADY sent a 400 JSON
 *     response and the route must short-circuit. (Pre-handshake 400
 *     is safer than half-opening an SSE stream and emitting a
 *     `stream_error` frame the client has to parse — `EventSource`
 *     auto-reconnects on the latter.)
 *
 * Cap range rationale: lower bound 16 (smaller is useless for any
 * replay backlog); upper bound 2048 (so a single subscriber can't
 * pin ~1 MB of queue memory just by asking).
 *
 * 日本語
 * `GET /session/:id/events` の任意クエリ `?maxQueued=N` を解析する。戻り値:
 *   - `undefined` — パラメーター無し。EventBus は既定の上限（256）を使う。
 *   - `[16, 2048]` の正の整数 — 呼び出し側が独自の上限を望んでいる。
 *   - `null` — 不正な値。この関数が「既に」400 の JSON 応答を送っているので、ルートは即座に
 *     処理を打ち切ること。（ハンドシェイク前に 400 を返す方が、SSE ストリームを半分開いてから
 *     クライアントが解析しなければならない `stream_error` フレームを送るより安全 —
 *     後者だと `EventSource` が自動再接続してしまう。）
 *
 * 上限範囲の根拠: 下限 16（それより小さいとリプレイ用の未送信分（backlog）に役立たない）、
 * 上限 2048（1 つの購読者が要求するだけで約 1 MB のキューメモリを占有できないようにする）。
 */
export function parseMaxQueuedQuery(
  raw: unknown,
  res: Response,
): number | undefined | null {
  // Absent param → undefined (use bus default). Present-but-empty
  // (`?maxQueued=` typed explicitly) → fail-CLOSED 400 — the API
  // documents fail-closed for any malformed value before opening
  // SSE, and an empty string is unambiguously malformed (real values
  // are positive integers in [16, 2048]).
  // パラメーター無し → undefined（バスの既定値を使う）。値が空（明示的に `?maxQueued=` と書いた）
  // → フェイルクローズで 400 — API は SSE を開く前の不正値をすべてフェイルクローズすると定めており、
  // 空文字列は明らかに不正（正しい値は [16, 2048] の正の整数）。
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
    // Sanitize via JSON.stringify so an attacker-controlled value
    // containing `\n` / `\r` / other control chars can't inject extra
    // log lines into stderr (line-based shipper like
    // journald/Loki/Splunk would otherwise treat the injected line as
    // a fresh entry). Matches the `workspace_mismatch` log style in
    // `sendBridgeError`.
    // JSON.stringify でサニタイズし、攻撃者が制御する値に含まれる `\n` / `\r` などの制御文字で
    // stderr に余分なログ行を注入できないようにする（journald/Loki/Splunk のような行単位の
    // ログ収集器は、注入された行を新しいエントリとして扱ってしまう）。`sendBridgeError` の
    // `workspace_mismatch` ログの書式に合わせている。
    writeStderrLine(
      `qwen serve: rejected ?maxQueued ${safeLogValue(raw)} ` +
        `(not a decimal integer)`,
    );
    res.status(400).json({
      error: '`maxQueued` must be a decimal integer',
      code: 'invalid_max_queued',
    });
    return null;
  }
  const n = Number.parseInt(raw, 10);
  if (
    !Number.isFinite(n) ||
    n < MIN_QUERY_MAX_QUEUED ||
    n > MAX_QUERY_MAX_QUEUED
  ) {
    writeStderrLine(
      `qwen serve: rejected ?maxQueued ${safeLogValue(raw)} ` +
        `(outside [${MIN_QUERY_MAX_QUEUED}, ${MAX_QUERY_MAX_QUEUED}])`,
    );
    res.status(400).json({
      error: `\`maxQueued\` must be in [${MIN_QUERY_MAX_QUEUED}, ${MAX_QUERY_MAX_QUEUED}]`,
      code: 'invalid_max_queued',
    });
    return null;
  }
  return n;
}

/**
 * Wrap an attacker-controllable string for safe interpolation into a
 * stderr log line. `JSON.stringify` escapes control characters
 * (`\n`, `\r`, etc.) and wraps the result in quotes — any injection
 * attempt surfaces as visible-as-quoted-noise rather than a
 * forged log line. Truncated AFTER stringify to keep the budget
 * predictable even for control-heavy inputs.
 *
 * 日本語
 * 攻撃者が制御しうる文字列を、stderr のログ行に安全に埋め込めるよう包む。`JSON.stringify` は
 * 制御文字（`\n`、`\r` など）をエスケープし、結果を引用符で囲む — 注入の試みは偽のログ行ではなく、
 * 引用符付きの目に見えるノイズとして現れる。制御文字が多い入力でも長さの予算が予測可能になるよう、
 * stringify の「後」に切り詰める（最大 82 文字）。
 */
export function safeLogValue(raw: unknown): string {
  return JSON.stringify(String(raw)).slice(0, 82);
}

export function parseLastEventId(raw: unknown): number | undefined {
  // Stricter than Number.parseInt: only accept pure decimal digits to avoid
  // values like "1abc" or "1.5e10z" silently parsing to 1.
  // Number.parseInt より厳格に: 純粋な 10 進数字のみを受け付け、"1abc" や "1.5e10z" が
  // 黙って 1 と解釈されるのを防ぐ。
  // 【補足】Last-Event-ID は SSE 再接続時にブラウザが送るヘッダーで、最後に受け取ったイベント番号を示す。
  // これを使って切断中のイベントを再送（リプレイ）する。不正値なら undefined（＝先頭から）を返す。
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
    // BX9_I: log a breadcrumb for the operator when a non-empty
    // header is rejected. The client resumed from event 0 instead
    // of where they meant to — without this line, the loss of
    // every event buffered during their disconnect was invisible.
    // Skip the log for missing / empty headers (the common case of
    // "first connect, no resume").
    // BX9_I: 空でないヘッダーが拒否されたときは、オペレーター向けに手がかりのログを残す。
    // クライアントは本来の位置ではなくイベント 0 から再開することになる — この行が無いと、
    // 切断中にバッファされたイベントがすべて失われたことに気付けない。
    // ヘッダー無し / 空の場合（「初回接続で再開なし」という一般的なケース）はログを省く。
    if (typeof raw === 'string' && raw.length > 0) {
      writeStderrLine(
        `qwen serve: rejected Last-Event-ID ${safeLogValue(raw)} ` +
          `(not a decimal integer)`,
      );
    }
    return undefined;
  }
  const n = Number.parseInt(raw, 10);
  // Reject values that lose precision as a JS `number`. The bus's monotonic
  // ids are bounded by `Number.MAX_SAFE_INTEGER` (2^53 - 1); a client that
  // tries to resume from beyond that is either malicious or broken.
  // JS の `number` で精度が失われる値は拒否する。バスの単調増加 ID は `Number.MAX_SAFE_INTEGER`
  // （2^53 - 1）以下に収まるので、それを超えた位置から再開しようとするクライアントは悪意があるか壊れている。
  if (!Number.isFinite(n) || n > Number.MAX_SAFE_INTEGER) {
    writeStderrLine(
      `qwen serve: rejected Last-Event-ID ${safeLogValue(raw)} ` +
        `(exceeds Number.MAX_SAFE_INTEGER)`,
    );
    return undefined;
  }
  return n;
}
