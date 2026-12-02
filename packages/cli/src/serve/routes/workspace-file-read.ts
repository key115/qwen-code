/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen serve` デーモン（HTTP サーバー）が公開する
// ワークスペース内ファイルの「読み取り専用」ルート群を Express に登録する。
//   - GET /file（テキスト読み取り）、/file/bytes（バイト範囲読み取り）、/stat、/list、/glob
//   - 上記の `/workspaces/:workspace/...` 版（マルチワークスペース対応の修飾付きルート）
// 実際のファイルアクセス・パス解決・信頼境界チェックは `../fs/index.js` の
// WorkspaceFileSystem（factory.forRequest() で得る）に委譲し、このファイルは
// クエリ検証・レスポンス整形・エラー封筒（error envelope）の統一だけを担う。
// 登録は packages/cli/src/serve/server.ts の createServeApp() から行われる。
// `applyReadHeaders` / `sendFsError` / `workspaceRelative` は
// workspace-file-write.ts や workspace-git*.ts など他のルートからも再利用される。

import * as path from 'node:path';
import type { Application, Request, Response } from 'express';
import { writeStderrLine } from '../../utils/stdioHelpers.js';
import {
  FsError,
  MAX_READ_BYTES,
  MAX_TEXT_CURSOR_CHARS,
  canonicalizeWorkspace,
  isFsError,
  type WorkspaceFileSystemFactory,
} from '../fs/index.js';
import {
  getWorkspaceRouteContext,
  resolveWorkspaceRuntimeFromParam,
  sendGenerationClosedError,
  setWorkspaceRouteContext,
} from '../workspace-route-runtime.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';

/**
 * Hard cap on entries returned from `GET /list`. The boundary probes
 * with `MAX_LIST_ENTRIES + 1` and stops collecting once it knows the
 * response is truncated, avoiding full materialization of very large
 * directories. 2000 is generous for legitimate listings while staying
 * well under the 10MB request limit when each entry serializes to ~80
 * bytes.
 *
 * Ties into the response's `truncated: true` flag so SDK consumers
 * can ask the daemon to paginate (PR 19 emits the flag; pagination
 * itself is a future PR — this PR's job is to advertise the
 * truncation so the SDK doesn't quietly assume the full set).
 *
 * 日本語
 * `GET /list` が返すエントリ数の上限。境界層（fs boundary）には
 * `MAX_LIST_ENTRIES + 1` 件で問い合わせ、切り捨てが発生すると判明した時点で
 * 収集を止めるので、巨大なディレクトリを丸ごとメモリに展開せずに済む。
 * 2000 は正当な一覧表示には十分な値で、1 エントリが約 80 バイトに
 * シリアライズされても 10MB のリクエスト上限を大きく下回る。
 *
 * レスポンスの `truncated: true` フラグと連動しており、SDK 利用側は
 * デーモンにページングを要求できる（PR 19 ではフラグを出すだけで、
 * ページング自体は将来の PR。この PR の役割は切り捨てを明示し、SDK が
 * 全件取得できたと黙って思い込まないようにすること）。
 */
export const MAX_LIST_ENTRIES = 2000;

/**
 * Hard cap for `GET /file?limit=` line-window reads. Kept separate
 * from `MAX_LIST_ENTRIES` so directory listing pagination changes do
 * not accidentally alter file line slicing semantics.
 *
 * 日本語
 * `GET /file?limit=` による行範囲読み取りの上限。`MAX_LIST_ENTRIES` とは
 * 別の定数にしてあるので、ディレクトリ一覧のページング仕様を変えても
 * ファイルの行切り出しの意味が意図せず変わることはない。
 */
export const MAX_FILE_LINE_LIMIT = 2000;

/** Default byte window for `GET /file/bytes` when `maxBytes` is omitted. （`maxBytes` 省略時の `GET /file/bytes` の既定読み取りバイト幅。64KiB） */
export const DEFAULT_FILE_BYTES_MAX_BYTES = 64 * 1024;

/**
 * Default cap when the caller omits `?maxResults` on `GET /glob`.
 * Mirrors the orchestrator's default behavior (no cap) clipped to a
 * concrete number so route consumers see consistent ceilings without
 * needing to know the orchestrator's defaults.
 *
 * 日本語
 * `GET /glob` で呼び出し側が `?maxResults` を省略したときの既定上限。
 * オーケストレーター（glob 実行側）の既定動作（上限なし）を具体的な数値で
 * 打ち切ったもので、ルート利用者はオーケストレーターの既定値を知らなくても
 * 一貫した上限を前提にできる。
 */
export const DEFAULT_GLOB_MAX_RESULTS = 5000;

/**
 * Hard upper bound for caller-supplied `?maxResults` on `GET /glob`.
 * Anything above this rejects with `parse_error` rather than
 * silently capping; a caller asking for 1M results almost
 * certainly meant to stream.
 *
 * 日本語
 * `GET /glob` で呼び出し側が指定できる `?maxResults` の絶対上限。
 * これを超える値は黙って丸めるのではなく `parse_error` で拒否する。
 * 100 万件を要求するような呼び出しは、本来ストリーミングを意図していた
 * 可能性がほぼ確実だからである。
 */
export const MAX_GLOB_MAX_RESULTS = 50_000;

/**
 * Privacy + correctness headers shared by every read route. The
 * `no-store` directive blocks intermediaries (browser caches,
 * forwarding proxies in development) from snapshotting workspace
 * file contents — even on a localhost daemon, a misconfigured CDN
 * or a developer browser extension that mirrors XHR responses to
 * disk would otherwise persist source contents past the request
 * lifetime. `nosniff` blocks MIME-sniffing fallbacks that would let
 * a UTF-8 source file render as HTML in a browser that loaded it
 * directly. Both are harmless on the SDK / curl path and
 * mandatory for any browser-adjacent client.
 *
 * 日本語
 * すべての読み取りルートで共有する、プライバシーと正しさのためのヘッダー。
 * `no-store` 指定は中継者（ブラウザキャッシュや開発時のフォワードプロキシ）が
 * ワークスペースのファイル内容をスナップショットするのを防ぐ。localhost の
 * デーモンであっても、設定ミスの CDN や XHR 応答をディスクへ写す開発者向け
 * ブラウザ拡張があると、リクエスト終了後もソースの内容が残ってしまう。
 * `nosniff` は MIME スニッフィングによるフォールバックを防ぎ、UTF-8 の
 * ソースファイルを直接開いたブラウザがそれを HTML として描画することを防ぐ。
 * どちらも SDK / curl 経由では無害で、ブラウザに近いクライアントでは必須。
 */
export function applyReadHeaders(res: Response): void {
  res.set('Cache-Control', 'no-store');
  res.set('X-Content-Type-Options', 'nosniff');
}

/**
 * Common error envelope. Mirrors `sendBridgeError` in
 * `serve/server.ts` so SDK consumers see one shape across daemon
 * routes. `FsError` carries its own `status` from
 * `DEFAULT_STATUS_BY_KIND` (`fs/errors.ts`), so the route doesn't
 * re-derive it — that keeps the kind→status mapping authoritative
 * in a single place. Non-`FsError` paths log to stderr and 500;
 * the route's own try-catch should already have wrapped expected
 * boundary errors via `wrapAsFsError`.
 *
 * 日本語
 * 共通のエラー封筒（error envelope）を送る。`serve/server.ts` の
 * `sendBridgeError` と同じ形にそろえ、SDK 利用側がデーモンのどのルートでも
 * 同じ形を受け取れるようにしている。`FsError` は `DEFAULT_STATUS_BY_KIND`
 * （`fs/errors.ts`）由来の `status` を自身で持つので、ルート側では再計算しない。
 * これにより「種別→HTTP ステータス」の対応表を一か所に集約できる。
 * `FsError` 以外は stderr にログを出して 500 を返す。想定内の境界エラーは
 * ルート自身の try-catch で `wrapAsFsError` によって既にラップされているはず。
 *
 * 【補足】判定の順序:
 *   1. ワークスペースのランタイム世代（generation）が閉じられた後の
 *      エラーなら、sendGenerationClosedError() が「ランタイム利用不可」応答を返して終了。
 *   2. FsError なら、その kind / message / hint / status をそのまま JSON にする。
 *   3. それ以外は予期しない例外として 500 internal_error を返す。
 * workspace-file-write.ts など他のルートファイルからも import されている。
 */
export function sendFsError(res: Response, err: unknown, route: string): void {
  applyReadHeaders(res);
  if (sendGenerationClosedError(res, err)) return;
  // 【補足】isFsError は型ガード（戻り値型が `err is FsError`）。Java の
  // instanceof + キャストを 1 つにまとめたもので、真の分岐内では err が FsError 型として扱える。
  if (isFsError(err)) {
    const fs: FsError = err;
    res.status(fs.status).json({
      errorKind: fs.kind,
      error: fs.message,
      hint: fs.hint,
      status: fs.status,
    });
    return;
  }
  writeStderrLine(
    `qwen serve: ${route} unexpected error: ${
      err instanceof Error ? err.message : String(err)
    }`,
  );
  res.status(500).json({
    errorKind: 'internal_error',
    error: err instanceof Error ? err.message : String(err),
    status: 500,
  });
}

/**
 * Parse a positive-integer query value within `[min, max]`. Returns:
 *   - `undefined` when the param is absent (caller defaults).
 *   - `null` when the param is malformed/out-of-range — the route
 *     short-circuits with a 400 + `parse_error` envelope.
 *   - the parsed integer otherwise.
 *
 * Strict on `^\d+$` so `''`, `'abc'`, `'1.5'`, `'-3'` all reject —
 * the daemon's other range parsers (`parseMaxQueuedQuery`) use the
 * same regex shape, keeping query-validation behavior consistent.
 *
 * 日本語
 * クエリ値を `[min, max]` 範囲の正の整数として解析する。戻り値:
 *   - パラメータが無いときは `undefined`（呼び出し側が既定値を使う）。
 *   - 形式不正・範囲外なら `null`（ルートは 400 + `parse_error` で即終了する）。
 *   - それ以外は解析した整数。
 *
 * `^\d+$` で厳密に判定するので `''`、`'abc'`、`'1.5'`、`'-3'` はすべて拒否される。
 * デーモンの他の範囲パーサー（`parseMaxQueuedQuery`）も同じ正規表現の形を
 * 使っており、クエリ検証の挙動をそろえている。
 *
 * 【補足】戻り値型 `number | null | undefined` は TypeScript のユニオン型。
 * Java の Optional とは異なり「未指定（undefined）」と「不正（null）」を
 * 別の値として区別できるのがポイント。Express の req.query は配列や
 * オブジェクトにもなり得るので、引数は unknown で受けて typeof で絞り込む。
 */
function parseIntInRange(
  raw: unknown,
  min: number,
  max: number,
): number | null | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) return null;
  const n = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(n) || n < min || n > max) return null;
  return n;
}

/** Treat `'1'` and `'true'` as true; everything else (including absence) as false. （`'1'` と `'true'` だけを真とし、それ以外（未指定を含む）はすべて偽とする） */
function parseBoolFlag(raw: unknown): boolean {
  return raw === '1' || raw === 'true';
}

/**
 * Extract a required string query param. Returns the value or sends
 * a 400 envelope and returns `null`. Empty strings count as absent
 * — the daemon doesn't accept `?path=` as "the workspace root";
 * callers asking for the root pass `?path=.` explicitly.
 *
 * 日本語
 * 必須の文字列クエリパラメータを取り出す。値を返すか、400 の封筒を送って
 * `null` を返す。空文字列は「未指定」とみなす。デーモンは `?path=` を
 * 「ワークスペースのルート」とは解釈しないので、ルートが欲しい呼び出し側は
 * 明示的に `?path=.` を渡す。
 */
function requireStringQuery(
  res: Response,
  raw: unknown,
  name: string,
  route: string,
): string | null {
  if (typeof raw !== 'string' || raw.length === 0) {
    applyReadHeaders(res);
    res.status(400).json({
      errorKind: 'parse_error',
      error: `${name} query parameter is required`,
      status: 400,
    });
    writeStderrLine(
      `qwen serve: ${route} rejected request missing required ?${name}`,
    );
    return null;
  }
  return raw;
}

/**
 * Pull `WorkspaceFileSystemFactory` off `app.locals` (set by
 * `createServeApp`). Returns `null` and sends a 500 envelope when
 * the factory is missing — that means `createServeApp` was bypassed
 * by a custom embed without injecting `deps.fsFactory`, which is a
 * deployment misconfiguration the route can't recover from.
 *
 * 日本語
 * `app.locals` から `WorkspaceFileSystemFactory`（`createServeApp` が設定）を
 * 取り出す。ファクトリが無い場合は 500 の封筒を送って `null` を返す。
 * これは独自の組み込み（custom embed）が `createServeApp` を経由せず
 * `deps.fsFactory` を注入しなかったことを意味し、ルートでは回復できない
 * デプロイ設定ミスである。
 *
 * 【注意: 実装との差異】この JSDoc は内容上 getFsFactory() の説明だが、
 * 直後にある関数は routeName() になっている（後から routeName が間に挿入されたと【推測】）。
 * また getFsFactory() は、修飾付きルート（/workspaces/:workspace/...）の
 * 場合は app.locals ではなくルートコンテキストのランタイムからファクトリを取る。
 *
 * 【補足】routeName() はログ・監査用のルート名を作る。修飾付きルート経由なら
 * 'GET /file' を 'GET /workspaces/:workspace/file' のようにプレフィックス付きへ置き換え、
 * そうでなければ従来（legacy）のルート名をそのまま返す。
 */
function routeName(req: Request, legacyRoute: string): string {
  const context = getWorkspaceRouteContext(req);
  if (!context) return legacyRoute;
  return `${context.routePrefix}${legacyRoute.slice('GET '.length)}`;
}

function getFsFactory(
  req: Request,
  res: Response,
): WorkspaceFileSystemFactory | null {
  const context = getWorkspaceRouteContext(req);
  if (context) return context.runtime.routeFileSystemFactory;
  const factory = (req.app.locals as { fsFactory?: WorkspaceFileSystemFactory })
    .fsFactory;
  if (!factory) {
    applyReadHeaders(res);
    res.status(500).json({
      errorKind: 'internal_error',
      error: 'workspace filesystem factory is not configured',
      status: 500,
    });
    return null;
  }
  return factory;
}

interface RegisterDeps {
  /**
   * Pulls the daemon-stamped client identity off the request. Re-used
   * from `serve/server.ts` so the X-Qwen-Client-Id validation lives
   * in one place; PR 19 routes thread the trusted id into the audit
   * context. Returning `null` means the helper already sent a 400
   * — the route must short-circuit.
   *
   * 日本語
   * リクエストからデーモンが付与したクライアント ID を取り出す。
   * `serve/server.ts` の実装を再利用し、X-Qwen-Client-Id の検証を一か所に
   * まとめている。PR 19 のルートは信頼済みの ID を監査（audit）コンテキストに
   * 渡す。`null` が返ったらヘルパーが既に 400 を送信済みなので、ルートは
   * ただちに処理を打ち切らなければならない。
   * 【補足】`undefined` はヘッダーが無い（匿名）ケースで、処理は続行する。
   */
  parseClientId: (req: Request, res: Response) => string | undefined | null;
}

// 【補足】GET /file: テキストファイルを読み取って JSON で返す。
// 処理の流れ: ファクトリ取得 → クライアント ID 検証 → ?path / ?maxBytes / ?line /
// ?limit / ?cursor の検証 → fs.resolve(path, 'read') でワークスペース内の
// 安全な絶対パスへ解決（範囲外・信頼されていない場合は FsError）→ fs.readText()
// → エンコーディング・BOM・改行コード・ハッシュ・ページング用カーソルなどの
// メタ情報付きで 200 を返す。途中の例外はすべて sendFsError() で封筒化する。
async function handleGetFile(
  req: Request,
  res: Response,
  deps: RegisterDeps,
): Promise<void> {
  const ROUTE = routeName(req, 'GET /file');
  const factory = getFsFactory(req, res);
  if (!factory) return;
  const clientId = deps.parseClientId(req, res);
  if (clientId === null) return;
  const queryPath = requireStringQuery(res, req.query['path'], 'path', ROUTE);
  if (queryPath === null) return;
  const maxBytes = parseIntInRange(req.query['maxBytes'], 1, 256 * 1024);
  if (maxBytes === null) {
    applyReadHeaders(res);
    res.status(400).json({
      errorKind: 'parse_error',
      error: '`maxBytes` must be a positive integer in [1, 262144]',
      status: 400,
    });
    return;
  }
  const line = parseIntInRange(req.query['line'], 1, Number.MAX_SAFE_INTEGER);
  if (line === null) {
    applyReadHeaders(res);
    res.status(400).json({
      errorKind: 'parse_error',
      error: '`line` must be a positive integer',
      status: 400,
    });
    return;
  }
  const limit = parseIntInRange(req.query['limit'], 1, MAX_FILE_LINE_LIMIT);
  if (limit === null) {
    applyReadHeaders(res);
    res.status(400).json({
      errorKind: 'parse_error',
      error: `\`limit\` must be a positive integer in [1, ${MAX_FILE_LINE_LIMIT}]`,
      status: 400,
    });
    return;
  }
  const rawCursor = req.query['cursor'];
  if (
    rawCursor !== undefined &&
    (typeof rawCursor !== 'string' ||
      rawCursor.length === 0 ||
      rawCursor.length > MAX_TEXT_CURSOR_CHARS)
  ) {
    applyReadHeaders(res);
    res.status(400).json({
      errorKind: 'parse_error',
      error: `\`cursor\` must be a non-empty string of at most ${MAX_TEXT_CURSOR_CHARS} characters`,
      status: 400,
    });
    return;
  }
  const cursor = rawCursor as string | undefined;
  // 【補足】forRequest() はリクエスト単位の WorkspaceFileSystem を作る。
  // クライアント ID とルート名を渡すのは、監査ログ・権限判定にリクエストの出所を記録するため。
  // `clientId ?? undefined` は null 合体演算子で、ここでは null は既に除外済みなので型を合わせる意味合い。
  const fs = factory.forRequest({
    originatorClientId: clientId ?? undefined,
    route: ROUTE,
  });
  try {
    const resolved = await fs.resolve(queryPath, 'read');
    const out = await fs.readText(resolved, {
      maxBytes,
      line,
      limit,
      cursor,
    });
    const returnedBytes = Buffer.byteLength(out.content, 'utf-8');
    applyReadHeaders(res);
    res.status(200).json({
      kind: 'file',
      path: workspaceRelative(req, resolved),
      content: out.content,
      encoding: out.meta.encoding ?? 'utf-8',
      bom: out.meta.bom === true,
      lineEnding: out.meta.lineEnding,
      sizeBytes: out.meta.sizeBytes ?? returnedBytes,
      returnedBytes,
      truncated: out.meta.truncated === true,
      hash: out.meta.hash,
      matchedIgnore: out.meta.matchedIgnore ?? null,
      originalLineCount: out.meta.originalLineCount ?? null,
      nextCursor: out.meta.nextCursor ?? null,
      hasMore: out.meta.hasMore === true,
    });
  } catch (err) {
    sendFsError(res, err, ROUTE);
  }
}

// 【補足】GET /file/bytes: バイナリも扱えるよう、指定オフセットから最大
// maxBytes（上限 MAX_READ_BYTES）だけ読み、Base64 文字列として返す。
// `...(out.hash ? { hash: out.hash } : {})` はスプレッド構文で、hash がある時だけ
// プロパティを追加する TypeScript/JavaScript の定番イディオム。
async function handleGetFileBytes(
  req: Request,
  res: Response,
  deps: RegisterDeps,
): Promise<void> {
  const ROUTE = routeName(req, 'GET /file/bytes');
  const factory = getFsFactory(req, res);
  if (!factory) return;
  const clientId = deps.parseClientId(req, res);
  if (clientId === null) return;
  const queryPath = requireStringQuery(res, req.query['path'], 'path', ROUTE);
  if (queryPath === null) return;
  const offset = parseIntInRange(
    req.query['offset'],
    0,
    Number.MAX_SAFE_INTEGER,
  );
  if (offset === null) {
    applyReadHeaders(res);
    res.status(400).json({
      errorKind: 'parse_error',
      error: '`offset` must be a non-negative safe integer',
      status: 400,
    });
    return;
  }
  const maxBytes = parseIntInRange(req.query['maxBytes'], 1, MAX_READ_BYTES);
  if (maxBytes === null) {
    applyReadHeaders(res);
    res.status(400).json({
      errorKind: 'parse_error',
      error: `\`maxBytes\` must be a positive integer in [1, ${MAX_READ_BYTES}]`,
      status: 400,
    });
    return;
  }
  const fs = factory.forRequest({
    originatorClientId: clientId ?? undefined,
    route: ROUTE,
  });
  try {
    const resolved = await fs.resolve(queryPath, 'read');
    const out = await fs.readBytesWindow(resolved, {
      offset: offset ?? 0,
      maxBytes: maxBytes ?? DEFAULT_FILE_BYTES_MAX_BYTES,
    });
    applyReadHeaders(res);
    res.status(200).json({
      kind: 'file_bytes',
      path: workspaceRelative(req, resolved),
      offset: out.offset,
      sizeBytes: out.sizeBytes,
      returnedBytes: out.returnedBytes,
      truncated: out.truncated,
      contentBase64: out.buffer.toString('base64'),
      ...(out.hash ? { hash: out.hash } : {}),
    });
  } catch (err) {
    sendFsError(res, err, ROUTE);
  }
}

// 【補足】GET /stat: パスの種別（ファイル/ディレクトリ等）・サイズ・更新時刻を返す。
// resolve の intent は 'stat'（存在確認のための読み取り系操作）。
async function handleGetStat(
  req: Request,
  res: Response,
  deps: RegisterDeps,
): Promise<void> {
  const ROUTE = routeName(req, 'GET /stat');
  const factory = getFsFactory(req, res);
  if (!factory) return;
  const clientId = deps.parseClientId(req, res);
  if (clientId === null) return;
  const queryPath = requireStringQuery(res, req.query['path'], 'path', ROUTE);
  if (queryPath === null) return;
  const fs = factory.forRequest({
    originatorClientId: clientId ?? undefined,
    route: ROUTE,
  });
  try {
    const resolved = await fs.resolve(queryPath, 'stat');
    const st = await fs.stat(resolved);
    applyReadHeaders(res);
    res.status(200).json({
      kind: 'stat',
      path: workspaceRelative(req, resolved),
      type: st.kind,
      sizeBytes: st.sizeBytes,
      modifiedMs: st.modifiedMs,
    });
  } catch (err) {
    sendFsError(res, err, ROUTE);
  }
}

// 【補足】GET /list: ディレクトリ直下のエントリ一覧を返す。
// MAX_LIST_ENTRIES + 1 件まで取得し、上限を超えていれば切り詰めて truncated=true にする
// （+1 件の「探り（probe）」で、ちょうど上限件数の場合と本当に溢れた場合を区別する）。
// includeIgnored=1 なら .gitignore 等で除外されたエントリも含める。
async function handleGetList(
  req: Request,
  res: Response,
  deps: RegisterDeps,
): Promise<void> {
  const ROUTE = routeName(req, 'GET /list');
  const factory = getFsFactory(req, res);
  if (!factory) return;
  const clientId = deps.parseClientId(req, res);
  if (clientId === null) return;
  const queryPath = requireStringQuery(res, req.query['path'], 'path', ROUTE);
  if (queryPath === null) return;
  const includeIgnored = parseBoolFlag(req.query['includeIgnored']);
  const fs = factory.forRequest({
    originatorClientId: clientId ?? undefined,
    route: ROUTE,
  });
  try {
    const resolved = await fs.resolve(queryPath, 'list');
    const entries = await fs.list(resolved, {
      includeIgnored,
      maxEntries: MAX_LIST_ENTRIES + 1,
    });
    let truncated = false;
    let returned = entries;
    if (returned.length > MAX_LIST_ENTRIES) {
      returned = returned.slice(0, MAX_LIST_ENTRIES);
      truncated = true;
    }
    applyReadHeaders(res);
    res.status(200).json({
      kind: 'list',
      path: workspaceRelative(req, resolved),
      entries: returned,
      truncated,
      matchedIgnore: null,
    });
  } catch (err) {
    sendFsError(res, err, ROUTE);
  }
}

// 【補足】GET /glob: glob パターン（例: `src/**/*.ts`）に一致するパスを返す。
// ?cwd で検索起点ディレクトリを指定でき、?maxResults で件数上限を変えられる。
// 所要時間 durationMs を計測してレスポンスに含める。
async function handleGetGlob(
  req: Request,
  res: Response,
  deps: RegisterDeps,
): Promise<void> {
  const ROUTE = routeName(req, 'GET /glob');
  const factory = getFsFactory(req, res);
  if (!factory) return;
  const clientId = deps.parseClientId(req, res);
  if (clientId === null) return;
  const pattern = requireStringQuery(
    res,
    req.query['pattern'],
    'pattern',
    ROUTE,
  );
  if (pattern === null) return;
  const includeIgnored = parseBoolFlag(req.query['includeIgnored']);
  const maxResults = parseIntInRange(
    req.query['maxResults'],
    1,
    MAX_GLOB_MAX_RESULTS,
  );
  if (maxResults === null) {
    applyReadHeaders(res);
    res.status(400).json({
      errorKind: 'parse_error',
      error: `\`maxResults\` must be a positive integer in [1, ${MAX_GLOB_MAX_RESULTS}]`,
      status: 400,
    });
    return;
  }
  const cwdRaw = req.query['cwd'];
  const cwdString =
    typeof cwdRaw === 'string' && cwdRaw.length > 0 ? cwdRaw : undefined;
  const fs = factory.forRequest({
    originatorClientId: clientId ?? undefined,
    route: ROUTE,
  });
  const start = performance.now();
  try {
    // Resolve `cwd` with `intent: 'list'` rather than `'glob'`. The
    // request-level `pattern` query and the directory-level `cwd`
    // are independent inputs; tagging the cwd resolve as a "glob
    // intent" caused `recordAndWrap` (which auto-derives
    // `data.pattern` from `intent === 'glob'`) to record the cwd
    // string as the glob pattern on resolution failure — corrupting
    // audit data for cases like `?cwd=../outside&pattern=*.ts`.
    // `'list'` is the right semantic shape (cwd is a directory we
    // intend to walk) and the trust + path-resolution behavior is
    // identical (both are read-shaped intents under `policy.ts`).
    //
    // 日本語
    // `cwd` は `intent: 'glob'` ではなく `intent: 'list'` で解決する。
    // リクエスト単位の `pattern` クエリとディレクトリ単位の `cwd` は独立した入力である。
    // cwd の解決を「glob の意図」としてタグ付けすると、`recordAndWrap`
    // （`intent === 'glob'` のとき `data.pattern` を自動で導出する）が、
    // 解決失敗時に cwd の文字列を glob パターンとして記録してしまい、
    // `?cwd=../outside&pattern=*.ts` のようなケースで監査データが壊れていた。
    // `'list'` が意味的に正しく（cwd はこれから走査するディレクトリ）、
    // 信頼判定とパス解決の挙動は同一である（`policy.ts` ではどちらも読み取り系の意図）。
    const cwdResolved = cwdString
      ? await fs.resolve(cwdString, 'list')
      : undefined;
    // Probe with `cap + 1` so `truncated` reflects whether the
    // boundary actually had more results to give. Inferring
    // truncation purely from `length === cap` false-positives when
    // the workspace happens to contain exactly `cap` matches.
    //
    // 日本語
    // `cap + 1` 件で問い合わせ、境界層に本当にそれ以上の結果があったかどうかを
    // `truncated` に反映させる。`length === cap` だけで切り捨てを推定すると、
    // ワークスペースにちょうど `cap` 件の一致があった場合に誤検知してしまう。
    const cap = maxResults ?? DEFAULT_GLOB_MAX_RESULTS;
    const probe = await fs.glob(pattern, {
      cwd: cwdResolved,
      includeIgnored,
      maxResults: cap + 1,
    });
    const truncated = probe.truncated === true || probe.length > cap;
    const trimmed = truncated ? probe.slice(0, cap) : probe;
    // Use the shared `workspaceRelative` helper so a root match
    // (e.g. `pattern=.` resolving to the workspace itself) renders
    // as `'.'` rather than the empty string `path.relative` returns
    // — keeps the response shape consistent with `/file`, `/list`,
    // `/stat`.
    //
    // 日本語
    // 共通の `workspaceRelative` ヘルパーを使い、ルート自体への一致
    // （例: `pattern=.` がワークスペースそのものに解決される）を、`path.relative` が
    // 返す空文字列ではなく `'.'` として表現する。`/file`、`/list`、`/stat` と
    // レスポンスの形をそろえるため。
    const relMatches = trimmed.map((m) => workspaceRelative(req, m as string));
    applyReadHeaders(res);
    res.status(200).json({
      kind: 'glob',
      pattern,
      cwd: cwdString ?? '',
      matches: relMatches,
      count: relMatches.length,
      truncated,
      durationMs: Math.round(performance.now() - start),
    });
  } catch (err) {
    sendFsError(res, err, ROUTE);
  }
}

/**
 * Compute the workspace-relative form of a `ResolvedPath` for the
 * response payload. Missing `boundWorkspace` means the app was
 * misconfigured; never fall back to returning absolute filesystem
 * paths to clients.
 *
 * Always emits POSIX-style separators so SDK consumers see the same
 * shape regardless of the daemon's platform — `path.relative` on
 * Windows yields backslashes, which would otherwise leak into
 * `/file`, `/stat`, `/list`, and `/glob` response paths.
 *
 * 日本語
 * レスポンスに載せるため、解決済みパス（`ResolvedPath`）をワークスペース相対の
 * 形に変換する。`boundWorkspace` が無いのはアプリの設定ミスであり、その場合でも
 * 絶対ファイルシステムパスをクライアントに返すフォールバックは決して行わない。
 *
 * デーモンのプラットフォームに関係なく SDK 利用側が同じ形を受け取れるよう、
 * 区切り文字は常に POSIX 形式（`/`）で出力する。Windows の `path.relative` は
 * バックスラッシュを返すので、そのままでは `/file`、`/stat`、`/list`、`/glob` の
 * レスポンスパスに漏れ出してしまう。
 *
 * 【補足】処理手順:
 *   1. 修飾付きルートならランタイムの workspaceCwd、そうでなければ app.locals.boundWorkspace を基準にする。
 *   2. 相対パスを計算し、`..` で始まる/絶対パスならワークスペース外とみなす。
 *   3. 外に見えた場合は、シンボリックリンク等を解決した正規化パス
 *      （canonicalizeWorkspace）を基準に再計算する（例: macOS の /tmp → /private/tmp）。
 *   4. それでも外なら path_outside_workspace の FsError を投げる（情報漏えい防止）。
 *   5. 空文字は '.' に、Windows の区切りは '/' に変換して返す。
 */
export function workspaceRelative(req: Request, resolved: string): string {
  const boundWorkspace =
    getWorkspaceRouteContext(req)?.runtime.workspaceCwd ??
    (req.app.locals as { boundWorkspace?: string }).boundWorkspace;
  if (!boundWorkspace) {
    throw new Error('bound workspace is not configured');
  }
  let rel = path.relative(boundWorkspace, resolved);
  if (isOutsideWorkspaceRelative(rel)) {
    try {
      rel = path.relative(canonicalizeWorkspace(boundWorkspace), resolved);
    } catch {
      throw new FsError(
        'path_outside_workspace',
        'path resolved outside workspace',
      );
    }
  }
  if (isOutsideWorkspaceRelative(rel)) {
    throw new FsError(
      'path_outside_workspace',
      'path resolved outside workspace',
    );
  }
  if (rel === '') return '.';
  return path.sep === '/' ? rel : rel.split(path.sep).join('/');
}

function isOutsideWorkspaceRelative(rel: string): boolean {
  return (
    rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)
  );
}

// 【補足】従来（legacy）の非修飾ルートを登録する。対象はデーモン起動時の
// プライマリワークスペース（app.locals.fsFactory / boundWorkspace）。
// server.ts の createServeApp() から呼ばれる。
export function registerWorkspaceFileReadRoutes(
  app: Application,
  deps: RegisterDeps,
): void {
  app.get('/file', (req, res) => handleGetFile(req, res, deps));
  app.get('/file/bytes', (req, res) => handleGetFileBytes(req, res, deps));
  app.get('/stat', (req, res) => handleGetStat(req, res, deps));
  app.get('/list', (req, res) => handleGetList(req, res, deps));
  app.get('/glob', (req, res) => handleGetGlob(req, res, deps));
}

export function registerWorkspaceQualifiedFileReadRoutes(
  app: Application,
  deps: RegisterDeps & { workspaceRegistry: WorkspaceRegistry },
): void {
  // 【補足】ワークスペース修飾付きルート `/workspaces/:workspace/...` を登録する。
  // `RegisterDeps & {...}` は交差型（intersection type）で、Java でいえば
  // 両方のインターフェースを実装した型に相当する。
  // resolve() は URL の :workspace をレジストリで引き、稼働中（active）のランタイムが
  // 無ければ resolveWorkspaceRuntimeFromParam() がエラー応答を送って false を返す
  // （プライマリランタイムへのフォールバックはしない）。見つかればリクエストに
  // ルートコンテキストを付与し、各ハンドラーは getFsFactory()/routeName()/
  // workspaceRelative() でそのランタイムを使う。
  // ハンドラーの Promise は `void` 演算子で明示的に捨てている（エラーは各ハンドラー内で処理済み）。
  const resolve = (req: Request, res: Response): boolean => {
    const runtime = resolveWorkspaceRuntimeFromParam(
      deps.workspaceRegistry,
      req,
      res,
    );
    if (!runtime) return false;
    setWorkspaceRouteContext(req, {
      runtime,
      routePrefix: 'GET /workspaces/:workspace',
    });
    return true;
  };
  app.get('/workspaces/:workspace/file', (req, res) => {
    if (!resolve(req, res)) return;
    void handleGetFile(req, res, deps);
  });
  app.get('/workspaces/:workspace/file/bytes', (req, res) => {
    if (!resolve(req, res)) return;
    void handleGetFileBytes(req, res, deps);
  });
  app.get('/workspaces/:workspace/stat', (req, res) => {
    if (!resolve(req, res)) return;
    void handleGetStat(req, res, deps);
  });
  app.get('/workspaces/:workspace/list', (req, res) => {
    if (!resolve(req, res)) return;
    void handleGetList(req, res, deps);
  });
  app.get('/workspaces/:workspace/glob', (req, res) => {
    if (!resolve(req, res)) return;
    void handleGetGlob(req, res, deps);
  });
}
