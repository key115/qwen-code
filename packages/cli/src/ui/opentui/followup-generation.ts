/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * U-7/G-2: follow-up suggestion generation, ported from ink's effect in
 * AppContainer. The entry owns the streaming edges (the shell deliberately
 * holds no stream state), so this hook runs there and publishes the finished
 * suggestion through the shell to the composer as the ghost placeholder.
 *
 * 日本語
 * U-7/G-2: フォローアップ提案（次に入力しそうなプロンプトの候補）の生成。ink の
 * AppContainer にある effect からの移植。ストリーミングの開始・終了の境目（edge）は
 * エントリー側が持つ（シェルは意図的にストリーム状態を持たない）ので、このフックは
 * エントリー側で実行され、完成した提案をシェル経由で入力欄に渡し、ゴースト（薄字の
 * プレースホルダー）として表示させる。
 */

// 【補足】このファイルの役割: React フック useFollowupSuggestionGeneration() を提供する。
// 呼び出し元は start-opentui-ui.tsx。モデルの応答が終わった（streaming: true → false）瞬間に、
// core の generatePromptSuggestion() で LLM に「次の入力候補」を生成させ、結果を
// promptSuggestion として返す。生成は AbortController で中断可能で、新しいターンの開始や
// 利用者の入力で中断・破棄される。

import { useEffect, useRef, useState } from 'react';
import {
  ApprovalMode,
  PromptSuggestionEvent,
  generatePromptSuggestion,
  logPromptSuggestion,
  type Config,
} from '@qwen-code/qwen-code-core';
import type { LoadedSettings } from '../../config/settings.js';
import type { WaitingCallInfo } from './live-session.js';
import type { LiveHistoryItem } from './live-session-model.js';
import { getInteractiveModSession } from '../../services/interactive-mod-session.js';

// 【補足】フックへの入力: streaming は現在応答をストリーミング中か、items は表示中の履歴、
// waitingCalls は承認待ち等で止まっているツール呼び出し（あれば提案を出さない）。
export interface FollowupGenerationParams {
  config: Config;
  settings: LoadedSettings;
  streaming: boolean;
  items: readonly LiveHistoryItem[];
  waitingCalls: readonly WaitingCallInfo[];
}

export function useFollowupSuggestionGeneration({
  config,
  settings,
  streaming,
  items,
  waitingCalls,
}: FollowupGenerationParams): {
  promptSuggestion: string | null;
  abortPromptSuggestion: () => void;
  dismissPromptSuggestion: () => void;
} {
  const [promptSuggestion, setPromptSuggestion] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const streamingRef = useRef(streaming);

  // LoadedSettings.setValue mutates `merged` in place, so the settings
  // object identity is not a reliable change signal — depend on the
  // flattened feature values instead.
  // LoadedSettings.setValue は `merged` をその場で書き換えるので、settings オブジェクトの
  // 同一性は変更検知の信号として当てにならない。代わりに平坦化した機能フラグの値に依存させる。
  // 【補足】React の依存配列は参照の同一性（Object.is）で比較されるため、中身だけ変わった
  // オブジェクトでは effect が再実行されない。boolean に落としておけば値の変化を検知できる。
  const followupEnabled =
    settings.merged.ui?.enableFollowupSuggestions !== false;
  const cacheSharingEnabled = settings.merged.ui?.enableCacheSharing !== false;

  useEffect(() => {
    const wasStreaming = streamingRef.current;

    // ink clears on a disabled feature and on every turn boundary: a new
    // turn invalidates the previous suggestion.
    // ink は機能が無効なときと、ターンの境目ごとに提案を消す: 新しいターンが始まると
    // 以前の提案は無効になる。
    // 【補足】streamingRef には前回 effect 実行時の streaming 値が入っており、
    // wasStreaming !== streaming で「ストリーミング状態が切り替わった瞬間」を検出する。
    if (!followupEnabled || wasStreaming !== streaming) {
      abortRef.current?.abort();
      setPromptSuggestion(null);
    }

    // Responding→Idle edge with ink's gate set. Slash dialogs the shell
    // opened mid-turn are invisible here (shell state); while one is open
    // the composer is unmounted, and the next turn boundary clears anyway.
    // 応答中 → 待機（Idle）への境目で、ink と同じ条件がそろった場合に生成する。シェルが
    // ターン途中で開いたスラッシュコマンドのダイアログはここからは見えない（シェルの状態のため）が、
    // ダイアログが開いている間は入力欄がアンマウントされており、次のターンの境目でどのみち消える。
    // 【補足】条件: 機能有効・対話モード・SDK モードでない・直前まで応答中で今は停止・
    // 最後の履歴項目がエラーでない・待機中のツール呼び出しが無い・承認モードが PLAN でない。
    if (
      followupEnabled &&
      config.isInteractive() &&
      !config.getSdkMode() &&
      wasStreaming &&
      !streaming &&
      items[items.length - 1]?.kind !== 'error' &&
      waitingCalls.length === 0 &&
      config.getApprovalMode() !== ApprovalMode.PLAN
    ) {
      const ac = new AbortController();
      abortRef.current = ac;
      // 【補足】非同期の生成処理:
      //   1. 対話用の mod セッションがあれば、その準備完了（mods.ready）を待つ。ただし
      //      Promise.race で中断シグナル（AbortSignal）の abort とも競争させ、中断されたら即座に抜ける。
      //   2. finally で abort リスナーを外す（リーク防止）。
      //   3. 中断済みなら throwIfAborted() で例外にする。
      //   4. 履歴の末尾 40 件だけを取り出し、generatePromptSuggestion() に LLM 呼び出しを依頼する。
      const generate = async () => {
        const mods = getInteractiveModSession(config);
        if (mods) {
          let onAbort: (() => void) | undefined;
          try {
            await Promise.race([
              mods.ready,
              new Promise<never>((_, reject) => {
                onAbort = () => reject(ac.signal.reason);
                ac.signal.addEventListener('abort', onAbort, { once: true });
              }),
            ]);
          } finally {
            if (onAbort) ac.signal.removeEventListener('abort', onAbort);
          }
        }
        ac.signal.throwIfAborted();
        // Only clone the tail — a full structuredClone of a large resumed
        // session causes transient heap peaks that trigger OOM (#4624).
        // 末尾だけを複製する。再開した大きなセッション全体を structuredClone すると
        // 一時的にヒープ使用量が跳ね上がり、メモリ不足（OOM）を引き起こす（#4624）。
        const conversationHistory = config
          .getLlmClient()
          .getHistoryTail(40, true);
        return generatePromptSuggestion(
          config,
          conversationHistory,
          ac.signal,
          { enableCacheSharing: cacheSharingEnabled },
        );
      };
      // 【補足】`void` は Promise を意図的に待たない（fire-and-forget）ことを示す。結果が届いた時点で
      // 中断済みなら破棄し、提案があれば state に入れる。提案がフィルターで除外された場合は
      // テレメトリ（logPromptSuggestion）に「suppressed」として記録する。
      void generate()
        .then((result) => {
          if (ac.signal.aborted) return;
          if (result.suggestion) {
            setPromptSuggestion(result.suggestion);
          } else if (result.filterReason) {
            logPromptSuggestion(
              config,
              new PromptSuggestionEvent({
                outcome: 'suppressed',
                reason: result.filterReason,
              }),
            );
          }
        })
        .catch(() => {
          // Silently degrade — don't disrupt the user experience.
          // 黙って機能を落とす。利用者の体験を妨げないため（中断による例外もここで吸収される）。
        });
    }

    streamingRef.current = streaming;
  }, [
    config,
    followupEnabled,
    cacheSharingEnabled,
    streaming,
    items,
    waitingCalls,
  ]);

  // 【補足】依存配列が空なので、このクリーンアップはアンマウント時に 1 回だけ実行され、
  // 生成中の LLM 呼び出しを中断する。
  useEffect(
    () => () => {
      abortRef.current?.abort();
    },
    [],
  );

  return {
    promptSuggestion,
    // Abort-only (ink AppContainer names this "abort", not "dismiss"):
    // typing over the ghost kills the in-flight publish but leaves the
    // suggestion set, so type-then-delete restores it.
    // 中断のみ（ink の AppContainer もこれを "dismiss" ではなく "abort" と名付けている）:
    // ゴースト表示の上に入力すると進行中の生成は止めるが、提案自体は残すので、
    // 入力して消すと提案が復活する。
    abortPromptSuggestion: () => {
      abortRef.current?.abort();
    },
    // Accept/submit path: the persisted suggestion is cleared too, or it
    // would survive as the ghost after the buffer moved on.
    // 採用/送信の経路: 保持している提案も消す。消さないと、入力内容が先へ進んだ後も
    // ゴーストとして残ってしまう。
    dismissPromptSuggestion: () => {
      abortRef.current?.abort();
      setPromptSuggestion(null);
    },
  };
}
