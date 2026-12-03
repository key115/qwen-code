/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: デーモン（qwen serve などの常駐 HTTP サーバー）が
// 2xx 以外を返したときに SDK が投げる例外クラス DaemonHttpError と、その例外を
// 判別するための型ガード（type guard）関数を定義する。
// - 主に DaemonClient.ts（jsonRequest など）や RestSseTransport.ts が throw する。
// - 呼び出し側（web-shell の UI など）は `instanceof DaemonHttpError` と `status` で
//   エラー種別を分岐する。Java でいえば HTTP ステータスを持つカスタム RuntimeException に相当。
// - ブラウザ向けバンドルのサイズ予算があるため、このファイルは他モジュールに依存しない「葉」にしている。
/**
 * Thrown for any non-2xx daemon response. `status` and `body` are surfaced
 * so callers can branch on the standard daemon HTTP semantics (404 missing
 * session, 401 bad token, 400 malformed body, 500 agent failure).
 *
 *
 * 日本語
 * デーモンから 2xx 以外のレスポンスが返ったときに投げられる。`status` と `body` を
 * 公開しているので、呼び出し側はデーモン標準の HTTP の意味（404 = セッションが無い、
 * 401 = トークン不正、400 = ボディ不正、500 = エージェント側の失敗）で分岐できる。
 *
 * トランスポート（例: `RestSseTransport`）が `DaemonClient` モジュール全体を
 * 読み込まずにこのクラスだけ import できるよう、独立したモジュールに切り出している。
 * これによりブラウザ向けバンドルを予算（サイズ上限）内に収めている。
 * Extracted to its own module so that transports (e.g. `RestSseTransport`)
 * can import it without pulling in the entire `DaemonClient` module,
 * keeping the browser bundle under budget.
 */
export class DaemonHttpError extends Error {
  readonly status: number;
  readonly body: unknown;
  /** Raw Retry-After header, in seconds or HTTP-date form when provided. （Retry-After ヘッダーの生の値。秒数または HTTP 日付形式。無ければ undefined） */
  readonly retryAfter?: string;
  constructor(
    status: number,
    body: unknown,
    message: string,
    retryAfter?: string,
  ) {
    super(message);
    // 【補足】Error.name を明示的に設定しておくと、ログやスタックトレース上で
    // 'Error' ではなく 'DaemonHttpError' と表示され、原因の切り分けがしやすくなる。
    this.name = 'DaemonHttpError';
    this.status = status;
    this.body = body;
    this.retryAfter = retryAfter;
  }
}

// Kept local (instead of reusing `isRecord` from `acpTransportUtils.ts` or
// `ui/utils.ts`) so this leaf module stays dependency-free: those modules
// pull the ACP route table / UI helpers into the budgeted browser bundles.
//
// 日本語
// `acpTransportUtils.ts` や `ui/utils.ts` の `isRecord` を再利用せず、あえてここに
// ローカル定義している。このモジュールを依存ゼロの「葉」に保つため。
// それらのモジュールを import すると ACP ルートテーブルや UI ヘルパーまで、
// サイズ予算のあるブラウザバンドルに引き込まれてしまう。
// 【補足】body が「配列ではないプレーンなオブジェクト」ならそのまま Record として返し、
// それ以外（文字列・null・配列など）は undefined を返す。
function getErrorBodyRecord(
  body: unknown,
): Record<string, unknown> | undefined {
  return typeof body === 'object' && body !== null && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : undefined;
}

/**
 * Type guard for the daemon's `GET /session/:id/subagents/:toolCallId` 404
 * contract: `{ code: 'session_not_found', sessionId, toolCallId? }`. Pass
 * `toolCallId` to require the body to identify that specific missing agent
 * (a session-level 404 carries no identifying `toolCallId`); omit it to
 * accept both.
 *
 * 日本語
 * デーモンの `GET /session/:id/subagents/:toolCallId` が返す 404 の契約
 * `{ code: 'session_not_found', sessionId, toolCallId? }` を判定する型ガード。
 * `toolCallId` を渡すと、「その特定のサブエージェントが見つからない」ことを
 * ボディが示している場合だけ true にする（セッション単位の 404 には `toolCallId` が無い）。
 * 省略すると両方（セッション単位・サブエージェント単位）を true とする。
 * 【補足】TypeScript の型ガードは通常 `x is T` という戻り値型を持つが、この関数は
 * boolean を返すだけで型の絞り込みはしない。「判定用の関数」という意味で読めばよい。
 */
export function isSubagentSessionNotFound(
  error: unknown,
  toolCallId?: string,
): boolean {
  if (!(error instanceof DaemonHttpError) || error.status !== 404) {
    return false;
  }
  const body = getErrorBodyRecord(error.body);
  if (body?.['code'] !== 'session_not_found') return false;
  return toolCallId === undefined || body['toolCallId'] === toolCallId;
}

/**
 * Type guard for the session-level variant of that same 404 contract: the
 * daemon could not find the parent session itself, so the body carries
 * `code: 'session_not_found'` with no identifying `toolCallId` (an
 * explicitly `null` id is treated the same as an absent one).
 *
 * A missing parent session is not the only producer: a multi-workspace
 * daemon answers this same shape while the owning workspace entry is
 * merely not active (for example draining before removal, or transitioning
 * to a replacement runtime), which the daemon treats as reversible. Treat
 * this error as recoverable, not as proof the session is permanently gone.
 *
 * 日本語
 * 同じ 404 契約のうち「セッション単位」の方を判定する。デーモンが親セッション自体を
 * 見つけられなかった場合で、ボディは `code: 'session_not_found'` を持ち、
 * 識別用の `toolCallId` を持たない（明示的に `null` の場合も「無い」と同じ扱い）。
 *
 * 親セッションが本当に存在しないケースだけがこの形になるわけではない。
 * マルチワークスペース構成のデーモンは、そのセッションを所有するワークスペースが
 * 一時的に非アクティブ（例: 削除前の draining 中、新しいランタイムへの切り替え中）な
 * 場合にも同じ形で応答し、デーモン側はそれを「元に戻り得る」状態として扱う。
 * したがってこのエラーは回復可能なものとして扱い、セッションが永久に消えた証拠とはみなさないこと。
 */
export function isSessionLevelNotFound(error: unknown): boolean {
  if (!(error instanceof DaemonHttpError) || error.status !== 404) {
    return false;
  }
  const body = getErrorBodyRecord(error.body);
  if (body?.['code'] !== 'session_not_found') return false;
  const toolCallId = body['toolCallId'];
  return toolCallId === undefined || toolCallId === null;
}
