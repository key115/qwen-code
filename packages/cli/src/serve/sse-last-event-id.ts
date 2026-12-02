/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: SSE（Server-Sent Events）の再接続時にクライアントが送る
// `Last-Event-ID`（最後に受け取ったイベント番号）と `X-Qwen-Event-Epoch`（イベント番号の世代トークン）
// ヘッダーを検証・解析する。不正値は「指定なし」として扱い、運用者向けに stderr へログを出す。
// 呼び出し元: acp-http/index.ts（ACP の `GET /acp`）、routes/sse-events.ts（REST の
// `GET /session/:id/events`。こちらは Last-Event-ID だけ server/request-helpers.ts の別実装を使う）。

import { writeStderrLine } from '../utils/stdioHelpers.js';
import { logSafe } from './acp-http/json-rpc.js';

/** Truncate + sanitize an untrusted header value for a single log line. （信頼できないヘッダー値を、1 行のログに出せるよう切り詰めて無害化する。） */
// 【補足】64 文字を超える部分は `…` で省略する。
function safeLogValue(raw: unknown): string {
  const s = typeof raw === 'string' ? raw : String(raw);
  const clipped = s.length > 64 ? `${s.slice(0, 64)}…` : s;
  // Reuse the shared sanitizer so this surface can't drift: `logSafe` strips C0
  // controls + DEL AND the C1 controls (\x80-\x9f, incl. 8-bit CSI \x9b) and
  // Unicode bidi/format chars (U+202E RTL override, zero-width, BOM) a crafted
  // `Last-Event-ID` could use to spoof or split an operator's stderr log line.
  // 共通のサニタイザーを再利用して、この箇所だけ挙動がずれないようにする。`logSafe` は C0 制御文字と
  // DEL に加え、C1 制御文字（\x80-\x9f、8 ビット CSI の \x9b を含む）や Unicode の双方向/書式文字
  // （U+202E の右から左への上書き、ゼロ幅文字、BOM）を取り除く。細工された `Last-Event-ID` が
  // これらを使って運用者の stderr ログ行を偽装したり分割したりするのを防ぐ（ログインジェクション対策）。
  return logSafe(clipped);
}

/**
 * Parse a `Last-Event-ID` header into a bus event id for the ACP `GET /acp`
 * SSE surface.
 *
 * NOTE: the REST `GET /session/:id/events` surface still has its own copy in
 * `server/request-helpers.ts` (the two implement the same accept/reject rule).
 * Unifying them onto this util is a worthwhile cleanup but is deliberately
 * deferred: it would change the REST surface, and this PR keeps REST untouched
 * (no behavioural side effects). Tracked as a follow-up.
 *
 * 日本語
 * ACP の `GET /acp` SSE 用に、`Last-Event-ID` ヘッダーをイベントバスのイベント ID に変換する。
 *
 * 注意: REST の `GET /session/:id/events` 側は、まだ `server/request-helpers.ts` に独自のコピーを
 * 持っている（両者は同じ受理/拒否ルールを実装している）。このユーティリティへの統一は価値ある整理だが、
 * 意図的に先送りしている: REST 側の挙動を変えてしまうため、この PR では REST に手を付けない
 * （振る舞いの副作用なし）。後続作業として追跡中。
 *
 * `Number.parseInt` より厳格: 純粋な 10 進数字だけを受け付け（"1abc" や "1.5" が黙って 1 に
 * ならないように）、`Number.MAX_SAFE_INTEGER` を超える値は拒否する（EventBus の単調増加 ID は
 * この値で上限が決まる）。ヘッダーが無い/不正なら `undefined` を返す ⇒ ライブのみの購読
 * （過去イベントの再送なし）。拒否した場合は運用者向けに問題の値をログに出す。よくある
 * 「初回接続で再開なし」（ヘッダーなし/空）の場合はログを出さない。
 *
 * 【補足】MAX_SAFE_INTEGER（2^53 - 1）を超えると JavaScript の number（倍精度浮動小数点）では
 * 整数を正確に表せず、比較が狂うため拒否する。
 *
 * Stricter than `Number.parseInt`: accept ONLY pure decimal digits (so
 * "1abc" / "1.5" don't silently parse to 1) and reject values past
 * `Number.MAX_SAFE_INTEGER` (the EventBus's monotonic ids are bounded by it).
 * Returns `undefined` for missing/invalid headers ⇒ live-only subscription.
 * Rejections are logged with the offending value for operators; the common
 * "first connect, no resume" case (missing/empty header) is silent.
 *
 * @param logPrefix distinguishes the surface in logs, e.g. `'/acp '` vs `''`.
 *   （ログ上でどの API 面かを区別する接頭辞。例: `'/acp '` と `''`。）
 */
export function parseLastEventId(
  raw: unknown,
  logPrefix = '',
): number | undefined {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
    if (typeof raw === 'string' && raw.length > 0) {
      writeStderrLine(
        `qwen serve: ${logPrefix}rejected Last-Event-ID ${safeLogValue(raw)} ` +
          `(not a decimal integer)`,
      );
    }
    return undefined;
  }
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n > Number.MAX_SAFE_INTEGER) {
    writeStderrLine(
      `qwen serve: ${logPrefix}rejected Last-Event-ID ${safeLogValue(raw)} ` +
        `(exceeds Number.MAX_SAFE_INTEGER)`,
    );
    return undefined;
  }
  return n;
}

/**
 * Parse an `X-Qwen-Event-Epoch` request header into an epoch token for the
 * EventBus stale-cursor detection (DAEMON-001). Shared by the REST
 * `GET /session/:id/events` surface and the ACP `GET /acp` surface — a
 * single implementation on purpose, to avoid re-growing the
 * `parseLastEventId` dual-copy problem noted above.
 *
 * Accepts only non-empty `[A-Za-z0-9_-]` strings of length ≤ 64 (the daemon
 * emits `randomUUID()` tokens; the bound guards against log/header abuse).
 * Invalid values are treated as "not provided" (the bus falls back to the
 * numeric heuristic) and logged for operators; a missing header is silent.
 *
 * 日本語
 * `X-Qwen-Event-Epoch` リクエストヘッダーを、EventBus の古いカーソル検出（DAEMON-001）用の
 * エポックトークンに変換する。REST の `GET /session/:id/events` と ACP の `GET /acp` の両方で
 * 共有する — 上で述べた `parseLastEventId` の二重コピー問題を再発させないよう、意図的に
 * 実装を 1 つにしている。
 *
 * 長さ 64 以下の空でない `[A-Za-z0-9_-]` 文字列だけを受け付ける（デーモンは `randomUUID()` の
 * トークンを発行する。上限はログ/ヘッダーの悪用を防ぐため）。不正値は「指定なし」として扱い
 * （バスは数値ベースのヒューリスティックにフォールバックする）、運用者向けにログを出す。
 * ヘッダーが無い場合はログを出さない。
 *
 * 【補足】エポックは「イベント番号の世代」。デーモン再起動などでイベント ID が振り直されたとき、
 * 古い世代の Last-Event-ID を新しい世代の番号と取り違えないために使う。
 *
 * @param logPrefix distinguishes the surface in logs, e.g. `'/acp '` vs `''`.
 *   （ログ上でどの API 面かを区別する接頭辞。例: `'/acp '` と `''`。）
 */
export function parseEventEpochHeader(
  raw: unknown,
  logPrefix = '',
): string | undefined {
  if (typeof raw !== 'string' || raw.length === 0) return undefined;
  if (raw.length > 64 || !/^[\w-]+$/.test(raw)) {
    writeStderrLine(
      `qwen serve: ${logPrefix}rejected X-Qwen-Event-Epoch ` +
        `${safeLogValue(raw)} (expected [A-Za-z0-9_-]{1,64})`,
    );
    return undefined;
  }
  return raw;
}
