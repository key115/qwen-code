/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Hosted（Managed Agent 用ホスト型ハーネス）セッションのイベントジャーナル
// （journal、追記専用の永続イベント列）から、「受理済み（input.accepted）だがまだどの Turn にも
// 消費されていない入力」を計算する純粋関数を提供する。
// 主な呼び出し元: hosted-harness-session/wake-scheduler.ts（起床ポンプが次に処理する入力の選択）、
// hosted-harness-session/wake-recovery.ts（再起動後の未処理入力の回復）、
// hosted-harness-session/session-suspension.ts（停止可否の判定）、hosted-loop-session.ts、
// hosted-monitor-wake.ts。状態をメモリに持たずジャーナルから毎回導出するのが設計の要点。
import type {
  ManagedSessionEvent,
  ManagedSessionJsonValue,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';

// H3 of #12827: which accepted inputs are still owed a consumer. An input
// is consumed exactly when some turn settles under its same turnId — the
// pending set is therefore derivable from the journal alone, any number of
// restarts later. See
// docs/design/2026-10-03-managed-shell-monitor-runtime.md.
//
// 日本語
// #12827 の H3: 受理済みの入力のうち、まだ消費者（consumer）を必要としているものはどれか。
// 入力が消費されたとみなされるのは、同じ turnId の Turn が確定（settle）したときに限る。
// したがって未処理（pending）集合はジャーナルだけから導出でき、何度再起動した後でも再計算できる。
// 詳細は docs/design/2026-10-03-managed-shell-monitor-runtime.md を参照。

// 【補足】未処理入力 1 件の情報。readonly は Java の final フィールドに近い（再代入不可）。
export interface PendingSessionInput {
  readonly inputId: string;
  readonly turnId: string;
  readonly source: string;
  readonly sequence: number;
  readonly contentRef: ManagedSessionJsonValue | undefined;
  /**
   * The earliest instant this input may start a turn (epoch ms), or null /
   * undefined for immediate delivery. The wake pump defers a not-yet-due
   * input rather than polling; see the self-paced loop wakeup design.
   *
   * 日本語
   * この入力が Turn を開始してよい最も早い時刻（エポックミリ秒）。即時配信なら null /
   * undefined。起床ポンプ（wake pump）は期限前の入力をポーリングせず後回し（defer）にする。
   * 自己ペースのループ起床（self-paced loop wakeup）設計を参照。
   */
  readonly notBefore: number | null;
}

/**
 * The inputs the Session still owes a consumer, oldest first. A turn
 * settled under an accepted input's turnId consumes exactly that id;
 * nothing else does.
 *
 * 日本語
 * セッションがまだ消費者を必要としている入力を古い順に返す。受理済み入力の turnId で
 * 確定した Turn が、ちょうどその ID だけを消費する。それ以外では消費されない。
 *
 * 【補足】処理は 2 パス:
 *   1. 全イベントを走査し、turn.settled の turnId を集合に集める。
 *   2. 再度走査し、input.accepted のうち turnId が確定集合に無いものを列挙する。
 * events はジャーナル順（sequence 昇順）である前提なので、結果も古い順になる。
 * payload は JSON 値なので typeof で型を確かめてから使う（型ガード）。
 */
export function pendingSessionInputs(
  events: readonly ManagedSessionEvent[],
): PendingSessionInput[] {
  const settled = new Set<string>();
  for (const event of events) {
    if (event.kind === 'turn.settled') {
      const turnId = event.payload['turnId'];
      if (typeof turnId === 'string') settled.add(turnId);
    }
  }
  const pending: PendingSessionInput[] = [];
  for (const event of events) {
    if (event.kind !== 'input.accepted') continue;
    const inputId = event.payload['inputId'];
    const turnId = event.payload['turnId'];
    if (typeof inputId !== 'string' || typeof turnId !== 'string') continue;
    if (settled.has(turnId)) continue;
    const notBefore = event.payload['notBefore'];
    pending.push({
      inputId,
      turnId,
      source:
        typeof event.payload['source'] === 'string'
          ? (event.payload['source'] as string)
          : 'unknown',
      sequence: event.sequence,
      contentRef: event.payload['contentRef'],
      notBefore: typeof notBefore === 'number' ? notBefore : null,
    });
  }
  return pending;
}
