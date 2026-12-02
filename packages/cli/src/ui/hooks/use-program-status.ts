/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useState, type RefObject } from 'react';
import type { AgentResultDisplay } from '@qwen-code/qwen-code-core/tools/tools.js';
import {
  MessageType,
  StreamingState,
  type HistoryItem,
  type HistoryItemWithoutId,
} from '../types.js';
import type { TrackedToolCall } from './useReactToolScheduler.js';
import type { ProgramStatus } from '../../utils/osc.js';
import {
  finalizeProgramStatus,
  reportProgramStatus,
  resendProgramStatus,
} from '../../utils/program-status.js';

// 【補足】このファイルの役割: UI の状態（ストリーミング中か、承認待ちか、エラー終了か等）から
// 「プログラム状態」を導出し、OSC 7501 エスケープシーケンスで端末へ通知するフック群。
// 端末やエージェント受信箱（agent inbox）側がタブ表示などで「作業中／ユーザー待ち／完了／エラー」を
// 表示できるようにする。呼び出し元: packages/cli/src/ui/AppContainer.tsx の useProgramStatus({...})。
// 実際の書き込み・重複抑止・終了時処理は packages/cli/src/utils/program-status.ts が担当する。
// 構成: deriveProgramStatus（純粋関数で状態を決定）→ useTurnOutcome（直前ターンの結果を追跡）
//       → useProgramStatus（両者を組み合わせて変化時に通知）。

// 【補足】deriveProgramStatus への入力。AppContainer が持つ各種 UI 状態をまとめたもの。
export interface ProgramStatusInputs {
  streamingState: StreamingState;
  pendingToolCalls?: readonly TrackedToolCall[];
  /** How the last turn ended, or `idle` when no turn has ended yet. （直前のターンの終わり方。まだ終わったターンが無ければ `idle`） */
  turnOutcome: 'idle' | 'done' | 'error';
  /** Auth dialog open or an auth flow in progress. （認証ダイアログが開いている、または認証フローが進行中） */
  authPending: boolean;
  /** A slash command's shell confirmation is on screen. （スラッシュコマンドによるシェル実行の確認が表示中） */
  shellConfirmationPending: boolean;
  /** Folder trust, MCP server or project hook approval at startup. （起動時のフォルダ信頼・MCP サーバー・プロジェクトフック承認の待ち） */
  startupApprovalPending: boolean;
}

/**
 * Map UI state onto the single root OSC 7501 record.
 *
 * Only waits the agent started count as `blocked`; dialogs the user opened
 * (theme, settings, ...) do not, since the user is already at the keyboard.
 * `msg` names the tool at most — never its arguments or model text.
 *
 * 日本語
 * UI の状態を、ルートの OSC 7501 レコード 1 件に対応付ける。
 *
 * エージェント側が開始した待ちだけを `blocked` とみなす。ユーザー自身が開いたダイアログ
 * （テーマ、設定など）は、ユーザーが既にキーボードの前にいるので `blocked` にしない。
 * `msg` に含めるのはせいぜいツール名まで — 引数やモデルの出力テキストは決して含めない。
 *
 * 【補足】判定の優先順位（上ほど優先）:
 * 1. 認証待ち → blocked/auth
 * 2. ツール呼び出し（またはサブエージェント内のツール）の承認待ち・質問待ち → blocked/permission|question
 * 3. スラッシュコマンドのシェル確認 → blocked/permission
 * 4. 起動時の承認待ち → blocked/permission
 * 5. ストリーミング状態が確認待ち → blocked/permission、応答中 → working
 * 6. それ以外は直前ターンの結果（error / done / idle）
 * 【推測】msg を限定するのは、端末タイトル等に機密情報（コマンド引数や LLM 出力）が漏れないようにするため。
 */
export function deriveProgramStatus(input: ProgramStatusInputs): ProgramStatus {
  if (input.authPending) {
    return { state: 'blocked', kind: 'auth', msg: 'Authentication required' };
  }
  const awaiting = findAwaitingConfirmation(input.pendingToolCalls ?? []);
  if (awaiting) return awaiting;
  if (input.shellConfirmationPending) {
    return {
      state: 'blocked',
      kind: 'permission',
      msg: 'Permission needed: Shell',
    };
  }
  if (input.startupApprovalPending) {
    return { state: 'blocked', kind: 'permission', msg: 'Approval needed' };
  }
  if (input.streamingState === StreamingState.WaitingForConfirmation) {
    return { state: 'blocked', kind: 'permission', msg: 'Permission needed' };
  }
  if (input.streamingState === StreamingState.Responding) {
    return { state: 'working' };
  }
  if (input.turnOutcome === 'error') {
    return { state: 'error', msg: 'Request failed' };
  }
  return { state: input.turnOutcome };
}

// 【補足】保留中のツール呼び出しから「ユーザーの応答待ち」を探す。
// 1 周目: 本体のツール呼び出しが awaiting_approval（承認待ち）か。ask_user_question なら質問待ち扱い。
// 2 周目: 実行中（executing）のサブエージェント（task_execution）が、内部で確認待ち
//         （pendingConfirmation）を抱えているか。liveOutput はツール実行中の途中経過表示。
// 該当が無ければ undefined を返し、呼び出し側は次の判定へ進む。
function findAwaitingConfirmation(
  toolCalls: readonly TrackedToolCall[],
): ProgramStatus | undefined {
  for (const tc of toolCalls) {
    if (tc.status === 'awaiting_approval') {
      if (tc.confirmationDetails.type === 'ask_user_question') {
        return {
          state: 'blocked',
          kind: 'question',
          msg: 'Waiting for your answer',
        };
      }
      const name = tc.tool?.displayName ?? tc.request.name;
      return {
        state: 'blocked',
        kind: 'permission',
        msg: `Permission needed: ${name}`,
      };
    }
  }
  for (const tc of toolCalls) {
    if (tc.status !== 'executing') continue;
    const liveOutput = tc.liveOutput as AgentResultDisplay | undefined;
    if (
      typeof liveOutput !== 'object' ||
      liveOutput === null ||
      liveOutput.type !== 'task_execution' ||
      !liveOutput.pendingConfirmation
    ) {
      continue;
    }
    if (liveOutput.pendingConfirmation.type === 'ask_user_question') {
      return {
        state: 'blocked',
        kind: 'question',
        msg: 'Waiting for your answer',
      };
    }
    const name =
      liveOutput.toolCalls?.find((call) => call.status === 'awaiting_approval')
        ?.name ?? liveOutput.subagentName;
    return {
      state: 'blocked',
      kind: 'permission',
      msg: name ? `Permission needed: ${name}` : 'Permission needed',
    };
  }
  return undefined;
}

type TurnOutcome = 'idle' | 'done' | 'error';

// 【補足】useTurnOutcome が state として保持する追跡情報。前回レンダー時のストリーミング状態と
// 比較することで「ターン開始」「ターン終了」の遷移を検知する。
interface TurnTracker {
  streamingState: StreamingState;
  /** Id of the last history item when the current or last turn started. （現在または直前のターン開始時点での、履歴の最後の項目の id） */
  startId: number;
  /**
   * Failure items already pending when the turn started. A terminal API
   * error stays pending across a Goal turn, so it is not that turn's.
   *
   * 日本語
   * ターン開始時点で既に保留領域にあった失敗項目。終端的な API エラーは Goal のターンを
   * またいで保留されたままになるので、それはそのターンの失敗としては数えない。
   */
  pendingFailuresAtStart: readonly HistoryItemWithoutId[];
  outcome: TurnOutcome;
}

/** Items that mean the turn did not produce the result the user asked for. （ターンがユーザーの求めた結果を出せなかったことを示す履歴項目か） */
function isTurnFailure(item: HistoryItemWithoutId): boolean {
  return (
    item.type === MessageType.ERROR ||
    item.type === 'user_prompt_submit_blocked' ||
    item.type === 'stop_hook_loop'
  );
}

/**
 * Work out how the last turn ended. A turn is a stretch where streaming
 * state is not idle; it ended in `error` if it added a failure item to
 * history or left an error pending (API errors wait in the pending area
 * with a Ctrl+Y retry hint until the next submit; one already pending when
 * the turn started is not counted), `idle` if the user
 * cancelled it, and `done` otherwise.
 *
 * The outcome is decided once, when the turn ends, and held until the next
 * turn starts or history is cleared. Errors added while idle and history
 * compaction must not rewrite it. The turn is
 * bounded by item id, not array index, because compaction drops items.
 *
 * 日本語
 * 直前のターンがどう終わったかを求める。ターンとはストリーミング状態が idle でない区間のこと。
 * 履歴に失敗項目を追加した、またはエラーを保留のまま残した場合は `error`（API エラーは次の送信まで
 * Ctrl+Y による再試行の案内付きで保留領域に留まる。ターン開始時に既に保留されていたものは数えない）、
 * ユーザーがキャンセルした場合は `idle`、それ以外は `done` とする。
 *
 * 結果はターン終了時に一度だけ決まり、次のターン開始または履歴クリアまで保持される。
 * idle 中に追加されたエラーや履歴の圧縮（compaction）で書き換えてはならない。
 * 圧縮で項目が削除されるため、ターンの範囲は配列のインデックスではなく項目の id で区切る。
 */
export function useTurnOutcome(
  streamingState: StreamingState,
  history: readonly HistoryItem[],
  pendingItems: readonly HistoryItemWithoutId[],
  turnCancelledRef: RefObject<boolean> | undefined,
): TurnOutcome {
  const [tracker, setTracker] = useState<TurnTracker>({
    streamingState,
    startId: 0,
    pendingFailuresAtStart: [],
    outcome: 'idle',
  });

  // Update during render rather than in an effect, so the render where the
  // turn ends already carries its outcome and no stale record is written.
  // useEffect ではなくレンダー中に更新する。そうすればターンが終わったレンダーの時点で
  // 結果が反映されており、古いレコードが書き込まれることがない。
  // 【補足】レンダー中の setState は React が許容する「前回 props からの state 導出」パターン。
  // current（ローカル変数）で即座に新しい値を使い、setTracker で次回レンダーに持ち越す。
  // 遷移は 3 通り: idle→非idle（ターン開始: 開始 id と既存の失敗を記録）、
  // 非idle→idle（ターン終了: キャンセル／失敗／成功を判定）、非idle→別の非idle（状態だけ更新）。
  let current = tracker;
  if (streamingState !== tracker.streamingState) {
    const wasIdle = tracker.streamingState === StreamingState.Idle;
    const isIdle = streamingState === StreamingState.Idle;
    if (wasIdle) {
      current = {
        streamingState,
        startId: history[history.length - 1]?.id ?? 0,
        pendingFailuresAtStart: pendingItems.filter(isTurnFailure),
        outcome: 'idle',
      };
    } else if (isIdle) {
      const failed =
        pendingItems.some(
          (item) =>
            isTurnFailure(item) &&
            !tracker.pendingFailuresAtStart.includes(item),
        ) ||
        history.some(
          (item) => item.id > tracker.startId && isTurnFailure(item),
        );
      current = {
        ...tracker,
        streamingState,
        outcome: turnCancelledRef?.current ? 'idle' : failed ? 'error' : 'done',
      };
    } else {
      current = { ...tracker, streamingState };
    }
    setTracker(current);
  }

  // History cleared (/clear): the turn is gone, so is its result. Reset the
  // tracker too, or the next item added while idle would bring it back.
  // 履歴がクリアされた（/clear）: ターンは消え、その結果も消える。tracker もリセットしないと、
  // idle 中に次の項目が追加されたときに古い結果が復活してしまう。
  if (history.length === 0 && current.outcome !== 'idle') {
    current = { ...current, outcome: 'idle' };
    setTracker(current);
  }
  return current.outcome;
}

/**
 * Report interactive status to the terminal with OSC 7501 so tabs and
 * agent inboxes can show whether Qwen Code is working, waiting on the user,
 * or finished. Writes only to a TTY and only when the record changes.
 *
 * 日本語
 * 対話中の状態を OSC 7501 で端末に通知し、タブやエージェント受信箱が「Qwen Code が作業中か、
 * ユーザー待ちか、完了したか」を表示できるようにする。書き込むのは TTY の場合のみで、
 * レコードが変化したときだけ。
 *
 * 【補足】`Omit<ProgramStatusInputs, 'turnOutcome'> & {...}` は「turnOutcome を除いた入力型」に
 * 履歴関連のフィールドを足した交差型（intersection type）。turnOutcome はこのフック内で算出する。
 */
export function useProgramStatus(
  inputs: Omit<ProgramStatusInputs, 'turnOutcome'> & {
    history: readonly HistoryItem[];
    pendingHistoryItems: readonly HistoryItemWithoutId[];
    turnCancelledRef?: RefObject<boolean>;
  },
): void {
  const turnOutcome = useTurnOutcome(
    inputs.streamingState,
    inputs.history,
    inputs.pendingHistoryItems,
    inputs.turnCancelledRef,
  );
  const status = deriveProgramStatus({ ...inputs, turnOutcome });
  const { state, kind, msg } = status;

  useEffect(() => {
    reportProgramStatus({ state, kind, msg });
  }, [state, kind, msg]);

  useEffect(() => {
    // After `fg` the terminal may have dropped working/blocked records
    // (the shell prompt in between clears them), so write ours again.
    // `fg` で復帰した後は、端末が working/blocked のレコードを捨てている可能性がある
    // （間に表示されたシェルプロンプトがそれらを消す）ので、こちらのレコードを書き直す。
    const onSigcont = () => resendProgramStatus();
    process.on('SIGCONT', onSigcont);
    // Only 'exit', like useTerminalProgress: signal handling belongs to the
    // shutdown path, which ends in process.exit().
    // useTerminalProgress と同様に 'exit' だけを扱う。シグナル処理は終了処理経路の責務であり、
    // その経路は最終的に process.exit() に至る。
    const onExit = () => finalizeProgramStatus();
    process.on('exit', onExit);
    return () => {
      process.removeListener('SIGCONT', onSigcont);
      process.removeListener('exit', onExit);
      // /quit unmounts the UI before process.exit(), which would otherwise
      // drop the 'exit' listener above before it runs.
      // /quit は process.exit() より前に UI をアンマウントするため、ここで呼ばないと
      // 上の 'exit' リスナーが実行前に外されてしまう。
      finalizeProgramStatus();
    };
  }, []);
}
