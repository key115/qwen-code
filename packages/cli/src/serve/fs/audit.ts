/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen serve` のワークスペース・ファイルシステム境界（serve/fs/）における
// 監査ログ（audit trail）イベントの生成。ファイルの読み書き・一覧・glob 等が成功したら `fs.access`、
// ポリシー違反などで FsError になったら `fs.denied` を BridgeEvent としてイベントバスへ発行する。
// - 主な利用元: packages/cli/src/serve/fs/workspace-file-system.ts（ファクトリーが
//   createAuditPublisher() で生成し、各操作の成功/失敗時に recordAccess/recordDenied を呼ぶ）。
// - HTTP 側は packages/cli/src/serve/acp-http/dispatch.ts が fsFactory.forRequest({...}) で
//   リクエスト単位の監査コンテキスト（route、clientId、sessionId）を結び付ける。
// - プライバシー: パスは常に SHA-256 の短縮ハッシュで記録し、生のパスやエラーメッセージ、glob
//   パターンは環境変数 QWEN_AUDIT_RAW_PATHS=1 のときだけ記録する。

import { createHash } from 'node:crypto';
import * as path from 'node:path';
import {
  EVENT_SCHEMA_VERSION,
  type BridgeEvent,
} from '@qwen-code/acp-bridge/eventBus';
import type { FsErrorKind } from './errors.js';
import type { Intent, ResolvedPath } from './paths.js';

/**
 * Frame type for successful filesystem operations on the boundary.
 * Emitted from the orchestrator on the success path of `readText`,
 * `readBytes`, `list`, `glob`, `stat`, `writeText`, `edit`. PR 19/20
 * SSE consumers can fan it out to subscribed clients; PR 18 itself
 * has no consumer beyond unit tests, since no HTTP routes use the
 * boundary yet.
 *
 * 日本語
 * 境界上でのファイルシステム操作が成功したことを表すフレーム種別。オーケストレーター
 * （workspace-file-system.ts）が `readText`、`readBytes`、`list`、`glob`、`stat`、`writeText`、
 * `edit` の成功時に発行する。PR 19/20 の SSE 購読側はこれを購読中のクライアントへ配信できる。
 * PR 18 自体には単体テスト以外の消費者はない（まだどの HTTP ルートも境界を使っていないため）。
 * 【注意: 実装との差異】「まだどの HTTP ルートも使っていない」は PR 18 時点の記述で、現在は
 * acp-http/dispatch.ts などが fsFactory.forRequest() 経由でこの境界を使っている。
 */
export const FS_ACCESS_EVENT_TYPE = 'fs.access' as const;

/**
 * Frame type for boundary policy denials. Emitted whenever an
 * `FsError` propagates from the orchestrator. Always emitted, even
 * for transient ones that the route handler will surface to the
 * caller — the audit trail is the operator's tool, separate from
 * the client-visible response.
 *
 * 日本語
 * 境界のポリシーによる拒否を表すフレーム種別。オーケストレーターから `FsError` が伝播するたびに
 * 発行される。ルートハンドラーが呼び出し元に返すような一時的なエラーであっても常に発行する。
 * 監査記録は運用者のための道具であり、クライアントに見えるレスポンスとは別物だからである。
 */
export const FS_DENIED_EVENT_TYPE = 'fs.denied' as const;

/**
 * Request-scoped audit context. Bound to a `WorkspaceFileSystem`
 * instance by the factory's `forRequest(ctx)` call so individual
 * orchestrator methods don't need to thread these fields by hand.
 *
 * 日本語
 * リクエスト単位の監査コンテキスト。ファクトリーの `forRequest(ctx)` 呼び出しで
 * `WorkspaceFileSystem` インスタンスに結び付けられるため、オーケストレーターの各メソッドが
 * これらのフィールドを手作業で引き回す必要がない。
 */
export interface AuditContext {
  /** Daemon-stamped client identity from PR 7 (#4231). （PR 7 (#4231) でデーモンが付与するクライアント識別子） */
  originatorClientId?: string;
  /** Optional ACP session id for cross-correlating audit + session events. （監査イベントとセッションイベントを突き合わせるための任意の ACP セッション ID） */
  sessionId?: string;
  /** Route name like 'GET /file' — populated by PR 19/20 handlers. （'GET /file' のようなルート名。PR 19/20 のハンドラーが設定する） */
  route: string;
}

/**
 * Successful-access record. The hot path computes this lazily so a
 * disabled publisher (no subscribers, no flag) doesn't pay the
 * SHA-256 cost. Sized fields (`sizeBytes`) and outcome fields
 * (`truncated`) are present only when meaningful for the intent.
 *
 * The literal `kind` field discriminates this against
 * `FsDeniedAuditPayload` so SDK consumers can `switch` over a
 * `FsAccessAuditPayload | FsDeniedAuditPayload` union and have
 * the type narrow inside each branch — the `BridgeEvent.type`
 * envelope alone doesn't propagate type information into
 * `event.data: unknown`.
 *
 * 日本語
 * アクセス成功の記録。ホットパスではこれを遅延計算し、無効なパブリッシャー（購読者なし・
 * フラグなし）が SHA-256 の計算コストを払わずに済むようにしている。サイズ系のフィールド
 * （`sizeBytes`）や結果系のフィールド（`truncated`）は、その intent にとって意味があるときだけ存在する。
 *
 * リテラル型の `kind` フィールドにより `FsDeniedAuditPayload` と判別できる。SDK の利用者は
 * `FsAccessAuditPayload | FsDeniedAuditPayload` のユニオンに対して `switch` し、各分岐内で型を
 * 絞り込める。`BridgeEvent.type` の外側の封筒（envelope）だけでは、`event.data: unknown` に
 * 型情報が伝わらないためである。
 * 【注意: 実装との差異】下の createAuditPublisher().recordAccess() は呼ばれるたびに無条件で
 * hashPath()（SHA-256）を計算しており、このファイル内に「無効なら計算しない」分岐はない。
 */
export interface FsAccessAuditPayload {
  kind: typeof FS_ACCESS_EVENT_TYPE;
  intent: Intent;
  route: string;
  pathHash: string;
  /**
   * ACP session id from `AuditContext.sessionId`, when known.
   * Multi-session daemons need this to correlate audit events
   * back to the session that triggered them — `originatorClientId`
   * alone identifies the *client*, not the *session*. Always
   * present when the calling route is session-scoped (PR 19/20
   * routes that take `:sessionId`); absent on workspace-scoped
   * routes that have no session context.
   *
   * 日本語
   * `AuditContext.sessionId` 由来の ACP セッション ID（分かる場合）。複数セッションを扱う
   * デーモンでは、監査イベントをそれを引き起こしたセッションに結び付けるために必要である。
   * `originatorClientId` だけでは *クライアント* は特定できても *セッション* は特定できない。
   * 呼び出し元のルートがセッション単位（`:sessionId` を取る PR 19/20 のルート）なら常に存在し、
   * セッション文脈を持たないワークスペース単位のルートでは存在しない。
   */
  sessionId?: string;
  /** Workspace-relative path; only populated when QWEN_AUDIT_RAW_PATHS=1. （ワークスペース相対パス。QWEN_AUDIT_RAW_PATHS=1 のときだけ設定される） */
  relPath?: string;
  sizeBytes?: number;
  truncated?: boolean;
  matchedIgnore?: 'file' | 'directory';
  /**
   * Distinguishes operations that share an `intent` but are not
   * interchangeable in the audit trail — e.g. `mkdir` records
   * `intent: 'write'` with `sizeBytes: 0`, exactly like a
   * zero-byte file upload; the operation name tells them apart.
   *
   * 日本語
   * 同じ `intent` を共有するが監査記録上は同一視できない操作を区別する。例えば `mkdir` は
   * 0 バイトのファイルアップロードとまったく同じく `intent: 'write'`・`sizeBytes: 0` で
   * 記録されるが、操作名によって両者を区別できる。
   */
  operation?: string;
  durationMs: number;
  /**
   * Literal glob pattern. Populated only for `intent === 'glob'`,
   * where `pathHash` would otherwise hash the bound workspace and
   * provide no per-call information. The pattern is recorded
   * verbatim (not hashed) because it does not carry path content
   * — the per-hit canonical paths are NOT logged here. Audit
   * consumers correlate the workspace via `pathHash` and the
   * specific call via `pattern`.
   *
   * 日本語
   * glob パターンの文字列そのもの。`intent === 'glob'` のときだけ設定される。glob の場合
   * `pathHash` は結び付けられたワークスペース自体のハッシュになり、呼び出しごとの情報を持たない
   * ためである。パターンはパスの中身を含まないので、ハッシュ化せずそのまま記録する。個々の
   * ヒットの正規パスはここには記録しない。監査の利用者は `pathHash` でワークスペースを、
   * `pattern` で個別の呼び出しを突き合わせる。
   * 【注意: 実装との差異】createAuditPublisher() の実装では、pattern も relPath と同じく
   * includeRawPaths（QWEN_AUDIT_RAW_PATHS=1）のときだけ記録される。実装側のコメントでは
   * 「glob パターンはパス断片を含みうる」として、ここでの「パスの中身を含まない」とは逆の理由が
   * 述べられている。
   */
  pattern?: string;
}

// 【補足】拒否（denied）の記録。errorKind（errors.ts の FsErrorKind）と、任意で hint・message を持つ。
export interface FsDeniedAuditPayload {
  kind: typeof FS_DENIED_EVENT_TYPE;
  intent: Intent;
  route: string;
  pathHash: string;
  /** See `FsAccessAuditPayload.sessionId` — same semantics. （`FsAccessAuditPayload.sessionId` と同じ意味） */
  sessionId?: string;
  relPath?: string;
  errorKind: FsErrorKind;
  hint?: string;
  /**
   * Human-readable error message from the underlying `FsError`.
   * Audit consumers debugging a production incident need to see
   * the actual OS error (e.g. errno detail, byte counts) rather
   * than only `errorKind` + `hint`. Optional so privacy-sensitive
   * deployments can suppress it; populated by default by
   * `recordDenied` since the orchestrator already wraps every body
   * error into an `FsError` whose message we can quote.
   *
   * 日本語
   * 元になった `FsError` の人間向けエラーメッセージ。本番障害を調査する監査の利用者は、
   * `errorKind` と `hint` だけでなく実際の OS エラー（errno の詳細やバイト数など）を見る必要がある。
   * プライバシーを重視する環境で抑止できるよう任意項目にしている。オーケストレーターが本体の
   * すべてのエラーを引用可能なメッセージを持つ `FsError` に包むため、既定では `recordDenied` が設定する。
   * 【注意: 実装との差異】「既定で設定される」とあるが、実装では includeRawPaths
   * （QWEN_AUDIT_RAW_PATHS=1）のときだけ設定され、既定（オフ）では設定されない。
   */
  message?: string;
  /** See `FsAccessAuditPayload.pattern` — same semantics. （`FsAccessAuditPayload.pattern` と同じ意味） */
  pattern?: string;
}

/**
 * Boundary-side audit publisher. The orchestrator (commit 6) will
 * call `recordAccess` on success and `recordDenied` on `FsError`,
 * passing the resolved path so this module can normalize, hash,
 * and (optionally) attach the relative form.
 *
 * 日本語
 * 境界側の監査パブリッシャー。オーケストレーター（commit 6）は成功時に `recordAccess`、
 * `FsError` 時に `recordDenied` を呼び、解決済みのパスを渡す。本モジュールはそれを正規化・
 * ハッシュ化し、（任意で）相対パス形式も添付する。
 * 【補足】`Omit<T, K>` は型 T から K のキーを取り除く型。`& { absolute: ... }` は交差型
 * （intersection type）で、さらにフィールドを足している。
 */
export interface AuditPublisher {
  recordAccess(
    ctx: AuditContext,
    record: Omit<
      FsAccessAuditPayload,
      'kind' | 'pathHash' | 'relPath' | 'route'
    > & {
      absolute: ResolvedPath | string;
    },
  ): void;
  recordDenied(
    ctx: AuditContext,
    record: Omit<
      FsDeniedAuditPayload,
      'kind' | 'pathHash' | 'relPath' | 'route'
    > & {
      /** Raw user input; the canonical form may not exist on disk. （ユーザー入力そのもの。正規化後のパスはディスク上に存在しないこともある） */
      input: string;
    },
  ): void;
}

// Why the request types `Omit` four fields and pass `pattern`
// through:
//
// `recordAccess` / `recordDenied` callers describe the event in
// domain terms (intent, durationMs, errorKind, ...); the publisher
// synthesizes the wire-shaped fields the schema needs: `kind`,
// `pathHash`, `relPath`, and `route`. Hiding those fields behind
// `Omit` prevents callers from fabricating values that do not match
// what the publisher serializes.
//
// `pattern` is the one optional field that survives the Omit: only
// the orchestrator's glob path knows the literal pattern, and the
// publisher cannot synthesize it from anything else.
//
// 日本語
// リクエスト型が 4 つのフィールドを `Omit` し、`pattern` は通す理由:
//
// `recordAccess` / `recordDenied` の呼び出し側は、イベントをドメインの用語（intent、durationMs、
// errorKind など）で記述する。スキーマが必要とする通信路向けのフィールド `kind`、`pathHash`、
// `relPath`、`route` はパブリッシャーが合成する。これらを `Omit` で隠すことで、呼び出し側が
// パブリッシャーの直列化内容と食い違う値をでっち上げるのを防ぐ。
//
// `pattern` は Omit を通り抜ける唯一の任意フィールドである。リテラルのパターンを知っているのは
// オーケストレーターの glob 経路だけで、パブリッシャーは他の何からもそれを合成できないからである。

/**
 * SHA-256 over the canonical absolute path, truncated to 16 hex
 * chars. The truncation matches claude-code's privacy model: long
 * enough to be unique within a workspace, short enough that an
 * audit log is human-scannable. Full hex (64 chars) buys nothing
 * here because the audit consumer never reverses the hash.
 *
 * 日本語
 * 正規化済み絶対パスの SHA-256 を 16 桁の 16 進文字に切り詰めたもの。この切り詰めは claude-code の
 * プライバシーモデルに合わせている: ワークスペース内で一意になるには十分長く、監査ログを人間が
 * 目で追えるほどには短い。監査の利用者がハッシュを逆算することはないので、完全な 16 進
 * （64 文字）にしても得るものはない。
 */
function hashPath(absolute: string): string {
  return createHash('sha256').update(absolute).digest('hex').slice(0, 16);
}

/**
 * Sentinel returned when `path.relative` produces an absolute
 * path — happens on Windows when the input is on a different
 * drive than `boundWorkspace`. Without this guard, audit
 * consumers (even in raw-paths mode) would see something that
 * looks like a valid relative path but is actually a fully
 * qualified `D:\evil\...` leaking the attacker's drive letter +
 * directory structure. The sentinel lets a UI render
 * cross-drive denials distinctly without ambiguity over what's
 * relative vs absolute.
 *
 * 日本語
 * `path.relative` が絶対パスを返してしまったときに代わりに返す番兵値（sentinel）。Windows で
 * 入力が `boundWorkspace` と別ドライブにある場合に起きる。このガードが無いと、監査の利用者は
 * （生パスモードであっても）一見正しい相対パスに見えて実は完全修飾の `D:\evil\...` である値を
 * 目にし、攻撃者のドライブ文字とディレクトリ構造が漏れることになる。番兵値により、UI は
 * 「相対か絶対か」の曖昧さなく、別ドライブへの拒否を区別して表示できる。
 */
const CROSS_DRIVE_RELPATH = '<cross-drive>' as const;

/**
 * Compute the workspace-relative form of a path for the optional
 * `relPath` audit field. Returns the trailing path even when the
 * input lies outside `boundWorkspace` (the `denied` case): the
 * audit consumer wants to see what the caller asked for, not be
 * silently dropped.
 *
 * On Windows, `path.relative` between paths on different drives
 * (`C:\\ws` vs `D:\\evil`) can't produce a relative form and
 * returns the absolute target — leaking the off-drive path into
 * the audit row. We detect that with `path.isAbsolute` on the
 * *result* and substitute `CROSS_DRIVE_RELPATH` so the field
 * stays a true relative-or-sentinel and the cross-drive case is
 * still visible (just not the absolute path content).
 *
 * 日本語
 * 任意の `relPath` 監査フィールド用に、パスのワークスペース相対形式を計算する。入力が
 * `boundWorkspace` の外にある場合（`denied` のケース）でも、末尾のパスを返す。監査の利用者は
 * 呼び出し側が何を要求したかを見たいのであって、黙って捨てられたくはないからである。
 *
 * Windows では、異なるドライブ間（`C:\\ws` と `D:\\evil`）の `path.relative` は相対形式を作れず
 * 対象の絶対パスを返すため、ドライブ外のパスが監査行に漏れてしまう。*結果* に対して
 * `path.isAbsolute` を使ってこれを検出し、`CROSS_DRIVE_RELPATH` に置き換える。これにより
 * フィールドは「真の相対パスか番兵値」のどちらかに保たれ、別ドライブのケースも（絶対パスの
 * 中身は出さずに）見える状態のまま残る。
 */
function relForAudit(raw: string, boundWorkspace: string): string {
  // For absolute inputs, compute relative; for relative, pass through.
  // Either way the operator gets a workspace-anchored view.
  // 絶対パスの入力なら相対パスを計算し、相対パスならそのまま通す。
  // いずれにせよ運用者にはワークスペースを起点とした見え方が得られる。
  const rel = path.isAbsolute(raw) ? path.relative(boundWorkspace, raw) : raw;
  return path.isAbsolute(rel) ? CROSS_DRIVE_RELPATH : rel;
}

/**
 * Whether the env opt-in for raw paths is active. Read once per
 * factory invocation rather than per emit, so flipping the env
 * mid-process needs a daemon restart — predictable behavior for
 * operators tailing logs.
 *
 * 日本語
 * 生パス記録を有効にする環境変数のオプトインが有効かどうか。発行のたびではなくファクトリーの
 * 呼び出しごとに一度だけ読むので、プロセス実行中に環境変数を切り替えてもデーモンの再起動が必要に
 * なる。ログを追いかけている運用者にとって予測しやすい挙動である。
 */
function rawPathsEnabled(): boolean {
  return process.env['QWEN_AUDIT_RAW_PATHS'] === '1';
}

// 【補足】createAuditPublisher() の依存（Java でいうコンストラクタ注入の引数オブジェクト）。
export interface CreateAuditPublisherDeps {
  /** Bridge-bound publisher into `EventBus.publish`. （ブリッジに結び付いた `EventBus.publish` への発行関数） */
  emit: (event: BridgeEvent) => void;
  /** Canonical workspace root, for relPath computation. （relPath 計算に使う正規化済みワークスペースルート） */
  boundWorkspace: string;
  /** Optional override for tests / privacy modes. （テストやプライバシーモード用の任意の上書き） */
  includeRawPaths?: boolean;
}

/**
 * Build an `AuditPublisher` whose emit method publishes typed
 * `BridgeEvent`s onto the daemon's per-session NDJSON stream. The
 * publisher takes care of:
 *
 * - hashing the path (always)
 * - computing relative path (only when `includeRawPaths` is on)
 * - synthesizing the `BridgeEvent.type` discriminator
 * - forwarding `originatorClientId` so the SSE fan-out can suppress
 *   self-echoes
 *
 * Publishers are cheap to construct and intended to live on a
 * `WorkspaceFileSystemFactory` for the daemon's process lifetime.
 *
 * 日本語
 * 型付きの `BridgeEvent` をデーモンのセッション単位 NDJSON ストリームに発行する `AuditPublisher` を
 * 構築する。パブリッシャーは次のことを引き受ける:
 *
 * - パスのハッシュ化（常に）
 * - 相対パスの計算（`includeRawPaths` が有効なときのみ）
 * - `BridgeEvent.type` の判別子の合成
 * - `originatorClientId` の転送（SSE の配信側が自分自身へのエコーを抑止できるように）
 *
 * パブリッシャーは安価に構築でき、デーモンのプロセス寿命の間 `WorkspaceFileSystemFactory` 上に
 * 保持される想定である。
 * 【補足】呼び出し元: workspace-file-system.ts のファクトリー生成処理。戻り値はクラスではなく
 * メソッドを持つオブジェクトリテラルで、クロージャーが includeRawPaths 等を保持する。
 */
export function createAuditPublisher(
  deps: CreateAuditPublisherDeps,
): AuditPublisher {
  const includeRawPaths = deps.includeRawPaths ?? rawPathsEnabled();
  const { emit, boundWorkspace } = deps;
  return {
    recordAccess(ctx, record) {
      const absolute = String(record.absolute);
      const payload: FsAccessAuditPayload = {
        kind: FS_ACCESS_EVENT_TYPE,
        intent: record.intent,
        route: ctx.route,
        pathHash: hashPath(absolute),
        durationMs: record.durationMs,
      };
      if (ctx.sessionId) payload.sessionId = ctx.sessionId;
      if (record.sizeBytes !== undefined) payload.sizeBytes = record.sizeBytes;
      if (record.truncated) payload.truncated = true;
      if (record.matchedIgnore) payload.matchedIgnore = record.matchedIgnore;
      if (record.operation !== undefined) payload.operation = record.operation;
      // `pattern` shares the same privacy gate as `relPath` and
      // `message`. Glob patterns commonly embed workspace-relative
      // or absolute path fragments (`src/secrets/*.env`,
      // `/Users/alice/ws/**`), so emitting the literal pattern in
      // privacy mode would bypass the same redaction the other
      // path-bearing fields honor. Operators wanting full forensic
      // context opt in via `QWEN_AUDIT_RAW_PATHS=1`.
      // `pattern` は `relPath` や `message` と同じプライバシーのゲートを共有する。glob パターンは
      // ワークスペース相対や絶対のパス断片（`src/secrets/*.env`、`/Users/alice/ws/**`）を含むことが
      // 多いため、プライバシーモードでパターンをそのまま出すと、パスを含む他のフィールドが守っている
      // 伏せ字化を迂回してしまう。完全な調査用の文脈が欲しい運用者は `QWEN_AUDIT_RAW_PATHS=1` で
      // オプトインする。
      if (record.pattern !== undefined && includeRawPaths) {
        payload.pattern = record.pattern;
      }
      if (includeRawPaths) {
        payload.relPath = relForAudit(absolute, boundWorkspace);
      }
      emit({
        v: EVENT_SCHEMA_VERSION,
        type: FS_ACCESS_EVENT_TYPE,
        data: payload,
        originatorClientId: ctx.originatorClientId,
      });
    },
    recordDenied(ctx, record) {
      // 【補足】拒否時は正規化に失敗している可能性があるため、生の入力を（相対ならワークスペース
      // 基準で）絶対化しただけのパスをハッシュする。
      const probe = path.isAbsolute(record.input)
        ? record.input
        : path.resolve(boundWorkspace, record.input);
      const payload: FsDeniedAuditPayload = {
        kind: FS_DENIED_EVENT_TYPE,
        intent: record.intent,
        route: ctx.route,
        pathHash: hashPath(probe),
        errorKind: record.errorKind,
      };
      if (ctx.sessionId) payload.sessionId = ctx.sessionId;
      if (record.hint) payload.hint = record.hint;
      // `message` carries the underlying `FsError.message`, which
      // many throw-sites embed `${p}` (absolute workspace path) or
      // user-supplied `oldText` snippets into. Privacy-mode
      // deployments that intentionally disabled raw-path logging
      // would otherwise see those paths leak through the message.
      // Gate the field on `includeRawPaths` so privacy mode means
      // privacy mode for ALL path-bearing audit content (relPath
      // AND message). Operators who want full forensic context
      // opt in via `QWEN_AUDIT_RAW_PATHS=1`.
      //
      // 日本語
      // `message` は元の `FsError.message` を運ぶが、多くの throw 箇所はそこに `${p}`（ワークスペースの
      // 絶対パス）やユーザーが渡した `oldText` の断片を埋め込んでいる。意図的に生パスの記録を無効に
      // したプライバシーモードの環境では、そうしたパスがメッセージ経由で漏れてしまう。そこでこの
      // フィールドを `includeRawPaths` でゲートし、プライバシーモードがパスを含むすべての監査内容
      // （relPath と message の両方）に対してプライバシーモードとして働くようにする。完全な調査用の
      // 文脈が欲しい運用者は `QWEN_AUDIT_RAW_PATHS=1` でオプトインする。
      if (record.message && includeRawPaths) {
        payload.message = record.message;
      }
      // Same privacy gate as the success-path `pattern` above
      // (and as `relPath` / `message` here). Reject-pattern denials
      // (`../**`, `/etc/**`) are themselves path content; emitting
      // them in privacy mode would let the audit log echo exactly
      // what the operator opted out of seeing.
      // 成功経路の `pattern`（およびここでの `relPath` / `message`）と同じプライバシーのゲート。
      // パターンを理由とした拒否（`../**`、`/etc/**`）はそれ自体がパスの内容であり、プライバシー
      // モードで出力すると、運用者が見ないことを選んだものを監査ログがそのまま反響してしまう。
      if (record.pattern !== undefined && includeRawPaths) {
        payload.pattern = record.pattern;
      }
      if (includeRawPaths) {
        payload.relPath = relForAudit(record.input, boundWorkspace);
      }
      emit({
        v: EVENT_SCHEMA_VERSION,
        type: FS_DENIED_EVENT_TYPE,
        data: payload,
        originatorClientId: ctx.originatorClientId,
      });
    },
  };
}
