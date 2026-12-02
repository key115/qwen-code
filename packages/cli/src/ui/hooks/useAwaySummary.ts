/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef } from 'react';
import { generateSessionRecap, type Config } from '@qwen-code/qwen-code-core';
import type { HistoryItemAwayRecap, HistoryItemWithoutId } from '../types.js';
import { getInteractiveModSession } from '../../services/interactive-mod-session.js';

// 【補足】このファイルの役割: 端末からしばらく離れて（フォーカスが外れて）戻ってきたユーザーに、
// 「どこまで進んでいたか」の短い要約（recap）を自動で表示するフック。要約の生成は LLM を呼ぶ
// packages/core/src/services/sessionRecap.ts の generateSessionRecap()。手動版は `/recap` コマンド。
// 呼び出し元: packages/cli/src/ui/AppContainer.tsx、packages/cli/src/ui/opentui/start-opentui-ui.tsx。

// 【補足】フォーカスが外れていた時間がこの分数以上なら「離席していた」とみなす既定値。
const DEFAULT_AWAY_THRESHOLD_MINUTES = 5;

// Dedup thresholds, matching Claude Code's `Sc1`/`Rc1`:
// - need at least MIN_USER_MESSAGES_TO_FIRE user turns total
// - if a recap is already in history, need at least
//   MIN_USER_MESSAGES_SINCE_LAST_RECAP new user turns since then before
//   another can fire. Prevents back-to-back recaps when the user briefly
//   alt-tabs twice without doing any new work in between.
//
// 日本語
// 重複抑止の閾値（Claude Code の `Sc1`/`Rc1` に合わせている）:
// - ユーザーのターンが合計で最低 MIN_USER_MESSAGES_TO_FIRE 回必要
// - 履歴に既に要約がある場合、それ以降に新しいユーザーのターンが最低
//   MIN_USER_MESSAGES_SINCE_LAST_RECAP 回ないと次の要約を出さない。ユーザーが新しい作業をせずに
//   短時間に 2 回 alt-tab しただけで、要約が連続して出るのを防ぐ。
const MIN_USER_MESSAGES_TO_FIRE = 3;
const MIN_USER_MESSAGES_SINCE_LAST_RECAP = 2;

/**
 * The transcript rows the dedup gate reads. ink passes its own history items;
 * the OpenTUI leg maps its live transcript onto the same two fields.
 *
 * 日本語
 * 重複抑止の判定で読む会話履歴の行。ink 版は自身の履歴項目をそのまま渡し、
 * OpenTUI 版は表示中の会話履歴を同じ 2 つのフィールドに対応付けて渡す。
 */
export interface RecapGateItem {
  type: string;
  sentToModel?: boolean;
}

export interface UseAwaySummaryOptions {
  enabled: boolean;
  config: Config | null;
  isFocused: boolean;
  isIdle: boolean;
  addItem: (item: HistoryItemWithoutId, baseTimestamp: number) => number;
  /**
   * The current chat history. Read at fire time only (via a ref) to apply
   * the dedup gate; not added to the effect's deps so it doesn't re-fire
   * on every history change.
   *
   * 日本語
   * 現在のチャット履歴。重複抑止の判定のため、発火時にだけ（ref 経由で）読む。履歴が変わるたびに
   * 再発火しないよう、effect の依存配列には含めない。
   */
  history: readonly RecapGateItem[];
  /**
   * Minutes the terminal must be blurred before an auto-recap fires on
   * the next focus-in. Falsy / non-positive values fall back to the
   * 5-minute default (matching Claude Code).
   *
   * 日本語
   * 次にフォーカスが戻ったときに自動要約を出すために、端末のフォーカスが外れている必要がある分数。
   * 偽値や 0 以下の値は既定の 5 分にフォールバックする（Claude Code に合わせている）。
   */
  awayThresholdMinutes?: number;
}

/**
 * Whether enough new user activity has happened since the last recap to
 * justify another one. Mirrors Claude Code's `Ic1` gate.
 *
 * 日本語
 * 前回の要約以降に、もう一度要約を出すに値するだけの新しいユーザー操作があったか。
 * Claude Code の `Ic1` の判定と同じ。
 * 【補足】sentToModel === false のユーザー行（モデルに送られなかった入力）は数えない。
 */
function shouldFireRecap(history: readonly RecapGateItem[]): boolean {
  let userMessageCount = 0;
  let lastRecapIndex = -1;
  for (let i = 0; i < history.length; i++) {
    const item = history[i];
    if (item.type === 'user' && item.sentToModel !== false) userMessageCount++;
    if (item.type === 'away_recap') lastRecapIndex = i;
  }
  if (userMessageCount < MIN_USER_MESSAGES_TO_FIRE) return false;
  if (lastRecapIndex === -1) return true;
  let userSinceLast = 0;
  for (let i = lastRecapIndex + 1; i < history.length; i++) {
    const item = history[i];
    if (item.type === 'user' && item.sentToModel !== false) userSinceLast++;
  }
  return userSinceLast >= MIN_USER_MESSAGES_SINCE_LAST_RECAP;
}

/**
 * Generates and displays a 1-3 sentence "where you left off" recap when the
 * user returns to a terminal that has been blurred for ≥ AWAY_THRESHOLD_MS.
 *
 * Best-effort: silently no-ops on disabled, unavailable config, in-flight
 * turn, or any generation failure. The recap is debounced per blur cycle —
 * a single back-and-forth produces at most one recap.
 *
 * 日本語
 * AWAY_THRESHOLD_MS 以上フォーカスが外れていた端末にユーザーが戻ってきたとき、1〜3 文の
 * 「前回の続き」要約を生成して表示する。
 *
 * ベストエフォート: 無効化されている、config が無い、ターンが進行中、生成に失敗した、のいずれかなら
 * 黙って何もしない。要約はフォーカスが外れる 1 サイクルごとにデバウンスされる —
 * 1 回の離席と復帰で出る要約は最大 1 つ。
 *
 * 【補足】処理の流れ:
 * 1. フォーカスが外れたら時刻を blurredAtRef に記録する
 * 2. フォーカスが戻ったら経過時間を閾値と比較し、短ければ記録をリセットして終了
 * 3. 応答中なら idle になるまで待つ（isIdle が依存配列にあるので idle 化で effect が再実行される）
 * 4. shouldFireRecap で重複抑止を確認し、AbortController 付きで要約を生成する
 * 5. 生成完了時にまだ idle なら履歴に away_recap を追加し、/resume 用にチャット記録にも残す
 * 【注意: 実装との差異】AWAY_THRESHOLD_MS という定数は存在せず、実際の閾値は awayThresholdMinutes
 * （既定 DEFAULT_AWAY_THRESHOLD_MINUTES=5 分）から計算した thresholdMs。
 */
export function useAwaySummary(options: UseAwaySummaryOptions): void {
  const {
    enabled,
    config,
    isFocused,
    isIdle,
    addItem,
    history,
    awayThresholdMinutes,
  } = options;

  // 【補足】blurredAtRef=フォーカスが外れた時刻、recapPendingRef=要約の生成中か、
  // inFlightRef=生成中リクエストを中断するための AbortController、isIdleRef=最新の idle 状態（非同期処理内で参照）。
  const blurredAtRef = useRef<number | null>(null);
  const recapPendingRef = useRef(false);
  const inFlightRef = useRef<AbortController | null>(null);

  const isIdleRef = useRef(isIdle);
  isIdleRef.current = isIdle;

  // Latest history snapshot, read at fire time only — keeps history out
  // of the effect's deps so we don't re-evaluate on every message.
  // 最新の履歴スナップショット。発火時にだけ読む — 履歴を effect の依存から外し、
  // メッセージのたびに再評価しないようにする。
  const historyRef = useRef(history);
  historyRef.current = history;

  const thresholdMs =
    (awayThresholdMinutes && awayThresholdMinutes > 0
      ? awayThresholdMinutes
      : DEFAULT_AWAY_THRESHOLD_MINUTES) *
    60 *
    1000;

  useEffect(() => {
    if (!enabled || !config) {
      inFlightRef.current?.abort();
      inFlightRef.current = null;
      blurredAtRef.current = null;
      return;
    }

    if (!isFocused) {
      if (blurredAtRef.current === null) {
        blurredAtRef.current = Date.now();
      }
      return;
    }

    const blurredAt = blurredAtRef.current;
    if (blurredAt === null) return;

    if (Date.now() - blurredAt < thresholdMs) {
      // Brief blur; reset and wait for the next away cycle.
      // 短時間フォーカスが外れただけ。リセットして次の離席サイクルを待つ。
      blurredAtRef.current = null;
      return;
    }

    if (recapPendingRef.current) return;
    // Wait for idle; do NOT clear blurredAtRef so this effect re-fires
    // (with isIdle in the deps) when the streaming turn finishes.
    // idle を待つ。blurredAtRef はクリアしない — そうすればストリーミング中のターンが終わったとき、
    // （isIdle が依存配列にあるので）この effect が再発火する。
    if (!isIdleRef.current) return;

    // Skip if the conversation hasn't moved enough since the last recap —
    // a brief alt-tab cycle right after a recap shouldn't produce a near-
    // duplicate one.
    // 前回の要約から会話があまり進んでいなければスキップする — 要約の直後に短く alt-tab しただけで、
    // ほぼ重複した要約が出るべきではない。
    if (!shouldFireRecap(historyRef.current)) {
      blurredAtRef.current = null;
      return;
    }

    blurredAtRef.current = null;
    recapPendingRef.current = true;
    const controller = new AbortController();
    inFlightRef.current = controller;

    // 【補足】Mods（ユーザー拡張）が有効なら、その読み込み完了（mods.ready）を待ってから生成する。
    // 待っている間に中断された、または idle でなくなった場合は生成しない（null）。
    const mods = getInteractiveModSession(config);
    const recap = mods
      ? mods.ready
          .then(() =>
            controller.signal.aborted || !isIdleRef.current
              ? null
              : generateSessionRecap(config, controller.signal),
          )
          .catch(() => null)
      : generateSessionRecap(config, controller.signal);
    void recap
      .then((recap) => {
        if (controller.signal.aborted || !recap) return;
        if (!isIdleRef.current) return;
        const item: HistoryItemAwayRecap = {
          type: 'away_recap',
          text: recap,
        };
        addItem(item, Date.now());

        // Mirror the recording the slash-command processor does for
        // manual `/recap`, so the auto-fired recap also survives `/resume`.
        // Only record the `result` phase — recording an `invocation`
        // would replay a fake `> /recap` user line on resume.
        //
        // 日本語
        // 手動の `/recap` でスラッシュコマンド処理が行う記録と同じことをして、自動で出た要約も
        // `/resume` 後に残るようにする。記録するのは `result` フェーズだけ — `invocation` を記録すると、
        // 再開時に偽の `> /recap` というユーザー行が再生されてしまう。
        try {
          config.getChatRecordingService?.()?.recordSlashCommand({
            phase: 'result',
            rawCommand: '/recap',
            outputHistoryItems: [{ ...item } as Record<string, unknown>],
          });
        } catch {
          // Recap is best-effort — never let a recording failure surface.
          // 要約はベストエフォート — 記録の失敗を決して表に出さない。
        }
      })
      .finally(() => {
        if (inFlightRef.current === controller) {
          inFlightRef.current = null;
        }
        recapPendingRef.current = false;
      });
  }, [enabled, config, isFocused, isIdle, addItem, thresholdMs]);

  // 【補足】アンマウント時に生成中の要約リクエストを中断する（LLM 呼び出しの無駄を防ぐ）。
  useEffect(
    () => () => {
      inFlightRef.current?.abort();
    },
    [],
  );
}
