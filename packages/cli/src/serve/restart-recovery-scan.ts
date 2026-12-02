/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: デーモン再起動（クラッシュ・シャットダウン）で中断されたセッションを検出する。
// - 各セッションの「プロンプト台帳（prompt ledger）」ファイル（受付時と終了時に追記される JSONL）の末尾だけを
//   読み、プロンプトごとの最新レコードから「実行中のまま（in_flight）」「中断」「正常終了」を判定する。
// - 呼び出し元: packages/cli/src/serve/routes/session.ts（scanRestartRecoveries で再開候補一覧を返す API、
//   readRestartRecoveryState で単一セッションの状態判定）。
// - UI はこの一覧を使って「再起動で中断された作業を再開しますか？」のような案内を出す【推測】。
import { statSync } from 'node:fs';
import {
  isPromptLedgerTerminalRecord,
  readPromptLedgerRecords,
  type PromptLedgerRecord,
  type PromptLedgerTerminalRecord,
} from '@qwen-code/acp-bridge/promptLedger';
import type { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';

// 【補足】定数の意味:
// - LEDGER_TAIL_BYTES: 台帳の末尾 64 KiB だけを読む（巨大な台帳でも走査コストを一定に保つ）。
// - TERMINAL_CODE_PATTERN: 終了コードとして外部に返してよい安全な文字列の形式。
// - LIFECYCLE_INTERRUPTION_CODES: エラー終了のうち、デーモンのライフサイクル起因（停止・喪失・チャネル切断）で
//   「中断」とみなすコード。
const LEDGER_TAIL_BYTES = 64 * 1024;
const TERMINAL_CODE_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;
const LIFECYCLE_INTERRUPTION_CODES = new Set([
  'daemon_shutdown',
  'daemon_lost',
  'channel_closed',
]);

// 【補足】走査対象期間の既定値（24 時間）と上限（30 日）、返却件数の上限（200 件）。
export const DEFAULT_RESTART_RECOVERY_WINDOW_MS = 24 * 60 * 60 * 1000;
export const MAX_RESTART_RECOVERY_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
export const MAX_RESTART_RECOVERY_ITEMS = 200;

export interface RestartRecoveryItem {
  sessionId: string;
  /** ISO timestamp of the newest ledger record in the scan tail. （走査した末尾範囲で最も新しい台帳レコードの ISO 形式タイムスタンプ。） */
  lastActivityAt: string;
  /**
   * `in_flight` for a crash before the terminal was persisted, otherwise the
   * terminal's `code` (`daemon_shutdown`, `daemon_lost`, ...), or
   * `interrupted` when the terminal carries no code.
   *
   * 日本語
   * 終了レコードが永続化される前にクラッシュした場合は `in_flight`。それ以外は終了レコードの `code`
   * （`daemon_shutdown`, `daemon_lost` など）、終了レコードにコードが無い場合は `interrupted`。
   */
  interruption: string;
}

export interface RestartRecoveryScanResult {
  items: RestartRecoveryItem[];
  truncated: boolean;
}

// 【補足】単一セッションの判定結果を表す判別共用体（discriminated union）。kind の値で型が絞り込まれる
// （Java の sealed interface + record に近い）。interrupted＝中断あり、settled＝決着済み、missing＝判断材料なし。
export type RestartRecoveryState =
  | {
      kind: 'interrupted';
      interruption: string;
      lastActivityAt: string;
    }
  | { kind: 'settled' }
  | { kind: 'missing' };

export interface ScanRestartRecoveriesInput {
  sessionService: Pick<SessionService, 'getPromptLedgerPath'>;
  sessionIds: readonly string[];
  /** Only entries at or after this timestamp are returned. （このタイムスタンプ以降のエントリだけを返す。） */
  sinceMs: number;
  /** Maximum returned items; callers may enumerate before their own filtering. （返却件数の上限。呼び出し元は自前のフィルタリング前に列挙してよい。） */
  limit?: number;
  /**
   * Optional memory-only live check. A session with an active or queued prompt
   * is running now, not interrupted by a restart, so it is omitted.
   *
   * 日本語
   * 任意指定の、メモリ上だけで行う稼働中チェック。実行中または待機中のプロンプトを持つセッションは
   * 再起動で中断されたのではなく今まさに実行中なので、結果から除外する。
   */
  isSessionLiveActive?: (sessionId: string) => boolean;
}

/**
 * Classifies one session from the latest record of each prompt in its ledger.
 *
 * A session with any prompt still `in_flight` is interrupted even when another
 * prompt's terminal was appended later. Otherwise the newest terminal decides.
 * `settled` covers a completed, cancelled, or unrelated errored turn and any
 * record older than `sinceMs`. `missing` means there is no readable evidence;
 * the caller must not guess an outcome from it.
 *
 * 日本語
 * 台帳内の各プロンプトの最新レコードから、1 つのセッションを分類する。
 *
 * いずれかのプロンプトがまだ `in_flight` なら、別のプロンプトの終了レコードが後から追記されていても
 * 中断とみなす。そうでなければ最新の終了レコードで決める。`settled` は完了・キャンセル・無関係なエラーで
 * 終わったターン、および `sinceMs` より古いレコードを含む。`missing` は読み取れる証拠が無いことを意味し、
 * 呼び出し元はそこから結果を推測してはならない。
 * 【補足】処理手順: 末尾から逆順に走査し、各 promptId について最初に見つかった（＝最新の）レコードだけを使う。
 */
export function readRestartRecoveryState(
  ledgerPath: string,
  sinceMs?: number,
): RestartRecoveryState {
  let records: PromptLedgerRecord[];
  try {
    records = readPromptLedgerRecords(ledgerPath, {
      tailBytes: LEDGER_TAIL_BYTES,
    });
  } catch {
    return { kind: 'missing' };
  }
  let newestInFlight: PromptLedgerRecord | undefined;
  let newestTerminal: PromptLedgerTerminalRecord | undefined;
  let newestAt = -Infinity;
  const seenPromptIds = new Set<string>();
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = records[index]!;
    if (seenPromptIds.has(record.promptId)) continue;
    seenPromptIds.add(record.promptId);
    // `at` is only checked for finiteness by the ledger reader; a value
    // outside the Date range cannot produce an ISO timestamp.
    //
    // 日本語
    // 台帳リーダーは `at` が有限値かどうかしか確認しない。Date の範囲外の値からは
    // ISO タイムスタンプを作れないので除外する。
    if (!Number.isFinite(record.at) || Math.abs(record.at) > 8.64e15) {
      continue;
    }
    newestAt = Math.max(newestAt, record.at);
    if (!isPromptLedgerTerminalRecord(record)) {
      newestInFlight ??= record;
      // 【補足】`??=` は左辺が null/undefined のときだけ代入する演算子。逆順走査なので最初の 1 件＝最新になる。
    } else {
      newestTerminal ??= record;
    }
  }

  if (newestAt === -Infinity) return { kind: 'missing' };
  if (sinceMs !== undefined && newestAt < sinceMs) return { kind: 'settled' };

  if (newestInFlight !== undefined) {
    return {
      kind: 'interrupted',
      interruption: 'in_flight',
      lastActivityAt: new Date(newestAt).toISOString(),
    };
  }
  if (newestTerminal === undefined) return { kind: 'missing' };

  const code = newestTerminal.code;
  const interruptedByLifecycle =
    newestTerminal.terminal === 'error' &&
    typeof code === 'string' &&
    LIFECYCLE_INTERRUPTION_CODES.has(code);
  if (newestTerminal.terminal !== 'interrupted' && !interruptedByLifecycle) {
    return { kind: 'settled' };
  }
  return {
    kind: 'interrupted',
    interruption:
      typeof code === 'string' && TERMINAL_CODE_PATTERN.test(code)
        ? code
        : 'interrupted',
    lastActivityAt: new Date(newestAt).toISOString(),
  };
}

/**
 * Lists sessions with a prompt whose latest ledger record did not settle.
 *
 * Reads only the bounded tail of each prompt ledger. The ledger is written at
 * admission and at every terminal, so reducing it by prompt id tells a crash
 * (`in_flight`), an interrupted turn, or a settled turn apart. Sessions with
 * no readable evidence are skipped rather than guessed.
 *
 * 日本語
 * 最新の台帳レコードが決着していないプロンプトを持つセッションを列挙する。
 *
 * 各プロンプト台帳の末尾の限られた範囲だけを読む。台帳は受付時と各終了時に書き込まれるので、
 * プロンプト ID ごとに集約すれば、クラッシュ（`in_flight`）・中断されたターン・決着したターンを区別できる。
 * 読み取れる証拠が無いセッションは推測せずスキップする。
 * 【補足】結果は最終アクティビティの新しい順にソートし、limit を超えた分は切り捨てて truncated=true にする。
 */
export function scanRestartRecoveries({
  sessionService,
  sessionIds,
  sinceMs,
  limit = MAX_RESTART_RECOVERY_ITEMS,
  isSessionLiveActive,
}: ScanRestartRecoveriesInput): RestartRecoveryScanResult {
  const items: RestartRecoveryItem[] = [];
  for (const sessionId of sessionIds) {
    const ledgerPath = sessionService.getPromptLedgerPath(sessionId);
    let mtimeMs: number;
    try {
      mtimeMs = statSync(ledgerPath).mtimeMs;
    } catch {
      continue;
    }
    // The ledger is append-only, so its mtime bounds every record in it.
    // 台帳は追記専用（append-only）なので、ファイルの mtime は中の全レコードの時刻の上限になる。
    // 【補足】そのため mtime が sinceMs より古ければ、台帳を開かずに安価にスキップできる。
    if (mtimeMs < sinceMs) continue;

    const state = readRestartRecoveryState(ledgerPath, sinceMs);
    if (state.kind !== 'interrupted') continue;
    if (isSessionLiveActive?.(sessionId)) continue;

    items.push({
      sessionId,
      lastActivityAt: state.lastActivityAt,
      interruption: state.interruption,
    });
  }

  items.sort(
    (left, right) =>
      Date.parse(right.lastActivityAt) - Date.parse(left.lastActivityAt),
  );
  const truncated = items.length > limit;
  return {
    items: truncated ? items.slice(0, limit) : items,
    truncated,
  };
}
