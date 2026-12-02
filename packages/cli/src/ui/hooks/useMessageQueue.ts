/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: モデルが応答中（ターン実行中）にユーザーが入力したメッセージを溜めておく
// 「送信待ちキュー」を管理するフック。キューには 3 種類のエントリがある:
//   - user: ユーザーが入力したプロンプトやコマンド（QueuedUserSubmission に集約して送信）
//   - peer: 別セッションから届いたメッセージ（peerMessaging/。ユーザー入力の前処理を通さず独立に送る）
//   - goal: /goal 機能のランタイムが要求する継続ターン（QueuedGoalTurn。専用キュー goalQueueRef に保持）
// 取り出し方は用途別に複数ある:
//   - popNextSubmission(): アイドルになったとき次に送る 1 バッチを取り出す（ui/AppContainer.tsx）
//   - drainQueue(): 実行中ターンのツール境界で「舵取り（steer）」として割り込ませる分を取り出す
//     （ui/AppContainer.tsx の midTurnDrainRef 経由で ui/hooks/use-llm-stream.ts から呼ばれる。
//     ui/opentui/live-turn.ts には同名の別実装がある）
//   - popAllMessages(): キー操作やキャンセル時にキュー内容を入力欄に戻して編集できるようにする
//     （AppContainer の popAllQueuedMessages、キャンセル処理）
// 状態は useState（表示用）と useRef（同期的に最新値を読む用）の二重管理。setState は非同期に反映されるため、
// 同じイベント内で連続して読み書きしても正しく動くよう ref を正とし、そのたびに state へコピーしている。
import { randomUUID } from 'node:crypto';
import { useCallback, useRef, useState } from 'react';
import type {
  GoalContinuationTurn,
  GoalTurnHost,
  GoalTurnPermit,
} from '@qwen-code/qwen-code-core';
import type { HumanPromptInput } from '@qwen-code/qwen-code-core/core/workflow-intent.js';
import type { UserPromptSubmitDecision } from '@qwen-code/qwen-code-core/hooks/user-prompt-submit.js';
import { restorePasteDraft } from '../utils/paste-placeholders.js';
import { isSlashCommand } from '../utils/commandUtils.js';
import type { PeerQueuedDelivery } from '../../peerMessaging/peer-messaging.js';

export interface QueuedGoalTurn extends GoalContinuationTurn {
  kind: 'goal';
  permit: GoalTurnPermit;
  turnKey: string;
}

export interface QueuedUserSubmission {
  kind: 'user';
  modelText: string;
  submittedPrompt?: string;
  /** Editable user text; merged pastes can rename its placeholder IDs while
   * submittedPrompt retains the original Hook declaration.
   *
   * 日本語
   * 編集可能なユーザーテキスト。複数の貼り付けをマージすると、こちらのプレースホルダー ID は振り直され得るが、
   * submittedPrompt は元の Hook 宣言を保持し続ける。
   * 【補足】modelText はモデルに送る本文、submittedPrompt はフック等に渡す「ユーザーが送ったプロンプト」、
   * displayText は画面表示・再編集用、と用途で使い分けている。 */
  displayText?: string;
  humanInput?: HumanPromptInput;
  hasUnknownInput?: boolean;
  pasteExpansions?: ReadonlyMap<string, string>;
  promptHook?: UserPromptSubmitDecision;
  turnKey: string;
  /**
   * Shell intent recorded when the message was submitted. The drain routes
   * on this record instead of the live shell-mode flag, which may have
   * flipped while the entry waited in the queue (#11626). Undefined means
   * the producer recorded no intent; the drain falls back to the live flag.
   *
   * 日本語
   * メッセージ送信時に記録したシェル意図（シェルモードで入力したか）。キューの取り出し処理は、
   * エントリがキューで待っている間に切り替わったかもしれない現在のシェルモードのフラグではなく、
   * この記録に基づいて振り分ける（#11626）。undefined は生成側が意図を記録しなかったことを意味し、
   * その場合は現在のフラグにフォールバックする。
   */
  shellMode?: boolean;
}

// 【補足】キューを経由せずにユーザー入力を直接受け付ける際の受付情報。
// 待機中のゴールターンがあれば一緒に引き取る（claimDirectUserAdmission 参照）。
export interface DirectUserAdmission {
  turnKey: string;
  goal?: QueuedGoalTurn;
}

export interface QueuedPeerSubmission {
  kind: 'peer';
  modelText: string;
  displayText: string;
  /**
   * The drain already rendered this entry's notification; set when a
   * failed admission restores it so the retry does not re-render it.
   *
   * 日本語
   * 取り出し処理が既にこのエントリの通知を描画済みであることを示す。受付に失敗してキューに戻すときに設定し、
   * 再試行時に二重描画しないようにする。
   */
  displayed?: boolean;
  delivery?: PeerQueuedDelivery;
}

// 【補足】popNextSubmission() が返す 1 回分の送信単位。kind フィールドで種類を判別するユニオン型。
export type QueuedSubmission =
  | QueuedUserSubmission
  | QueuedPeerSubmission
  | QueuedGoalTurn;
// 【補足】ゴール関連の取り出し方:
//   'normal'   通常どおり（先頭から順に）
//   'priority' キュー内の /goal コマンドを最優先し、なければゴールターンだけを取り出す（なければ null）
//   'only'     /goal コマンドだけを取り出し、他は取り出さない
export type GoalQueueControlMode = 'normal' | 'priority' | 'only';

export interface UseMessageQueueReturn {
  messageQueue: string[];
  pendingSubmissionCount: number;
  addMessage: (
    message: string,
    deferUntilIdle?: boolean,
    submittedPrompt?: string,
    shellMode?: boolean,
    metadata?: {
      displayText?: string;
      humanInput?: HumanPromptInput;
      hasUnknownInput?: boolean;
      pasteExpansions?: ReadonlyMap<string, string>;
    },
  ) => void;
  addPeerMessage: (
    message: string,
    displayText: string,
    delivery?: PeerQueuedDelivery,
  ) => void;
  enqueueGoalTurn: (
    input: Parameters<GoalTurnHost['startGoalTurn']>[0],
  ) => void;
  peekNextUserBatchKey: (goalTurnActive?: boolean) => string | undefined;
  hasQueuedUserMessages: () => boolean;
  getPendingSubmissionCount: () => number;
  getQueuedPeerCount: () => number;
  claimGoalTurn: () => QueuedGoalTurn | undefined;
  claimDirectUserAdmission: () => DirectUserAdmission;
  removeGoalTurns: () => string[];
  popNextSubmission: (
    goalControlMode?: GoalQueueControlMode,
  ) => QueuedSubmission | null;
  clearQueue: () => void;
  getQueuedMessagesText: () => string;
  popAllMessages: (
    onRemoved?: (turnKeys: string[]) => void,
  ) => QueuedUserSubmission | null;
  restoreMessages: (
    messages: Array<string | QueuedMessage>,
    submittedPrompt?: string,
    deferUntilIdle?: boolean,
    shellMode?: boolean,
    metadata?: {
      displayText?: string;
      humanInput?: HumanPromptInput;
      hasUnknownInput?: boolean;
      pasteExpansions?: ReadonlyMap<string, string>;
      promptHook?: UserPromptSubmitDecision;
    },
  ) => void;
  restorePeerMessage: (
    message: string,
    displayText: string,
    displayed?: boolean,
    delivery?: PeerQueuedDelivery,
  ) => void;
  drainQueue: (
    includeDeferred?: boolean,
    goalTurnActive?: boolean,
  ) => QueuedMessage[];
}

export interface QueuedMessage {
  key: string;
  text: string;
  submittedPrompt?: string;
  displayText?: string;
  humanInput?: HumanPromptInput;
  hasUnknownInput?: boolean;
  pasteExpansions?: ReadonlyMap<string, string>;
  promptHook?: UserPromptSubmitDecision;
  deferUntilIdle: boolean;
  /**
   * Shell intent recorded at submit time (see QueuedUserSubmission).
   * Batches are kept intent-homogeneous so one routing decision never
   * misroutes another entry's command or prompt.
   *
   * 日本語
   * 送信時に記録したシェル意図（QueuedUserSubmission を参照）。
   * バッチは意図が揃ったものだけでまとめるので、1 回の振り分け判断で他のエントリのコマンドやプロンプトを
   * 誤った経路に送ることはない。
   */
  shellMode?: boolean;
  /**
   * A delivered cross-session envelope. Drained alone and submitted on a
   * path that skips user-input preprocessing — the text is peer-authored,
   * so it must not run through `@path`/slash/shell handling.
   *
   * 日本語
   * 配信された、セッションをまたぐメッセージ封筒（envelope）。単独で取り出され、ユーザー入力の前処理を
   * 飛ばす経路で送信される。本文は相手（peer）が書いたものなので、`@path`／スラッシュコマンド／シェルの
   * 処理を通してはならない（【補足】他者の文章でローカルのコマンドやファイル読み込みが起きるのを防ぐセキュリティ上の理由）。
   */
  peer?: boolean;
  /** Peer-only: its notification was already rendered before a restore. （peer 専用: キューに戻される前に通知が描画済み。） */
  displayed?: boolean;
  /** Peer-only: frame identity used to re-check its recipient at drain. （peer 専用: 取り出し時に宛先を再確認するためのフレーム識別情報。） */
  delivery?: PeerQueuedDelivery;
}

// 【補足】"/goal" または "/goal ..." で始まる入力にマッチする正規表現（/goals などにはマッチしない）。
export const GOAL_COMMAND_RE = /^\/goal(?:\s|$)/;

// 【補足】複数のキュー済みメッセージを 1 つの送信（QueuedUserSubmission）に集約する。
// 各テキストは空行（"\n\n"）区切りで連結し、貼り付け展開情報（pasteExpansions）はマージする。
// オプション項目は該当するものがあるときだけスプレッド構文で追加する（`...(cond ? {x} : {})`）。
// turnKey は先頭メッセージのキーを代表として使う。
function aggregateUserMessages(
  messages: readonly QueuedMessage[],
): QueuedUserSubmission {
  const text = messages.map((message) => message.text).join('\n\n');
  // Every member contributes a projection — its own when it has one, its
  // model text otherwise — so a single projection-less member cannot drop
  // a peer message's one-liner and surface the raw envelope as the
  // user's prompt instead.
  //
  // 日本語
  // すべてのメンバーが投影（表示用の要約）を提供する — 自分の投影があればそれを、なければモデル用テキストを使う。
  // こうすることで、投影を持たないメンバーが 1 つ混ざっただけで peer メッセージの 1 行要約が失われ、
  // 代わりに生の封筒がユーザーのプロンプトとして表に出てしまう、ということが起きない。
  const submittedPrompt = messages
    .map((message) => message.submittedPrompt ?? message.text)
    .join('\n\n');
  let pasteExpansions = new Map<string, string>();
  const displayTexts = messages.map((message) => {
    const display =
      message.displayText ?? message.submittedPrompt ?? message.text;
    if (!message.pasteExpansions?.size) return display;
    const restored = restorePasteDraft(
      display,
      message.pasteExpansions,
      pasteExpansions,
    );
    pasteExpansions = restored.pasteExpansions;
    return restored.text;
  });
  const humanTexts = messages.flatMap(({ humanInput }) =>
    humanInput === undefined ? [] : [humanInput.text],
  );
  return {
    kind: 'user',
    modelText: text,
    turnKey: messages[0].key,
    submittedPrompt,
    ...(messages.length === 1 && messages[0].promptHook
      ? { promptHook: messages[0].promptHook }
      : {}),
    ...(messages.some(({ displayText }) => displayText !== undefined)
      ? { displayText: displayTexts.join('\n\n') }
      : {}),
    ...(pasteExpansions.size > 0 ? { pasteExpansions } : {}),
    ...(humanTexts.length > 0
      ? {
          humanInput: { text: humanTexts.join('\n\n') },
          ...(messages.some(
            (message) =>
              message.hasUnknownInput || message.humanInput === undefined,
          )
            ? { hasUnknownInput: true }
            : {}),
        }
      : {}),
    // Callers keep batches intent-homogeneous, so every member carries the
    // same value; the first represents the batch.
    //
    // 日本語
    // 呼び出し側はバッチの意図を揃えているので、全メンバーが同じ値を持つ。先頭の値をバッチの代表とする。
    ...(messages[0].shellMode === undefined
      ? {}
      : { shellMode: messages[0].shellMode }),
  };
}

export function useMessageQueue(): UseMessageQueueReturn {
  const [queuedMessages, setQueuedMessages] = useState<QueuedMessage[]>([]);
  const [queuedGoalTurns, setQueuedGoalTurns] = useState<QueuedGoalTurn[]>([]);
  const queueRef = useRef<QueuedMessage[]>([]);
  const goalQueueRef = useRef<QueuedGoalTurn[]>([]);
  // 【補足】キューの各エントリを識別する一意キー（ターンキーとしても使われる）。
  const nextMessageKey = useCallback(() => `message-queue:${randomUUID()}`, []);

  // 【補足】ユーザー入力をキュー末尾に追加する。空白のみの入力は無視する。
  // deferUntilIdle=true のものは実行中ターンへの割り込み（drainQueue）対象にならず、アイドルになるまで待つ。
  const addMessage = useCallback(
    (
      message: string,
      deferUntilIdle = false,
      submittedPrompt?: string,
      shellMode?: boolean,
      metadata?: {
        displayText?: string;
        humanInput?: HumanPromptInput;
        hasUnknownInput?: boolean;
        pasteExpansions?: ReadonlyMap<string, string>;
      },
    ) => {
      const text = message.trim();
      if (!text) return;
      queueRef.current = [
        ...queueRef.current,
        {
          key: nextMessageKey(),
          text,
          deferUntilIdle,
          submittedPrompt,
          ...metadata,
          ...(shellMode === undefined ? {} : { shellMode }),
        },
      ];
      setQueuedMessages(queueRef.current);
    },
    [nextMessageKey],
  );

  const addPeerMessage = useCallback(
    (message: string, displayText: string, delivery?: PeerQueuedDelivery) => {
      const text = message.trim();
      if (!text) return;
      queueRef.current = [
        ...queueRef.current,
        {
          key: nextMessageKey(),
          text,
          // Deferred exactly like the typed-input-deferred path: the
          // mid-turn steer drain would send a peer envelope as user input.
          //
          // 日本語
          // 入力時に遅延指定されたユーザー入力と全く同じように遅延させる。そうしないと、ターン途中の舵取り（steer）の
          // 取り出し処理が peer の封筒をユーザー入力として送ってしまう。
          deferUntilIdle: true,
          submittedPrompt: displayText,
          peer: true,
          ...(delivery !== undefined ? { delivery } : {}),
        },
      ];
      setQueuedMessages(queueRef.current);
    },
    [nextMessageKey],
  );

  // 【補足】ゴールランタイムからの継続ターン要求をゴール専用キューに追加する。
  // 同じ turnId の許可（permit）が既にあれば重複追加しない（冪等）。
  // `Parameters<F>[0]` は関数型 F の第 1 引数の型を取り出すユーティリティ型。
  const enqueueGoalTurn = useCallback(
    (input: Parameters<GoalTurnHost['startGoalTurn']>[0]) => {
      if (
        goalQueueRef.current.some(
          ({ permit }) => permit.turnId === input.permit.turnId,
        )
      ) {
        return;
      }
      const { permit, ...continuation } = input;
      const entry: QueuedGoalTurn = {
        kind: 'goal',
        permit: { ...permit },
        turnKey: `goal-runtime:${permit.turnId}`,
        ...continuation,
      };
      goalQueueRef.current = [...goalQueueRef.current, entry];
      setQueuedGoalTurns(goalQueueRef.current);
    },
    [],
  );

  // 【補足】次に送られるユーザーバッチ（スラッシュコマンド以外の最初のエントリ）のキーを、取り出さずに覗き見る。
  // ゴールターン実行中は undefined を返す。
  const peekNextUserBatchKey = useCallback(
    (goalTurnActive = false) =>
      goalTurnActive
        ? undefined
        : queueRef.current.find(({ text }) => !isSlashCommand(text))?.key,
    [],
  );
  const hasQueuedUserMessages = useCallback(
    () => queueRef.current.length > 0,
    [],
  );
  const getPendingSubmissionCount = useCallback(
    () => queueRef.current.length + goalQueueRef.current.length,
    [],
  );

  const getQueuedPeerCount = useCallback(
    () => queueRef.current.filter(({ peer }) => Boolean(peer)).length,
    [],
  );

  // 【補足】ゴールキューの先頭を取り出す（配列の分割代入で先頭と残りに分ける）。
  const claimGoalTurn = useCallback((): QueuedGoalTurn | undefined => {
    const [goal, ...remainingGoals] = goalQueueRef.current;
    if (goal) {
      goalQueueRef.current = remainingGoals;
      setQueuedGoalTurns(remainingGoals);
    }
    return goal;
  }, []);

  const claimDirectUserAdmission = useCallback((): DirectUserAdmission => {
    const goal = claimGoalTurn();
    return {
      turnKey: nextMessageKey(),
      ...(goal ? { goal } : {}),
    };
  }, [claimGoalTurn, nextMessageKey]);

  const removeGoalTurns = useCallback((): string[] => {
    const keys = goalQueueRef.current.map(({ turnKey }) => turnKey);
    if (keys.length === 0) return [];
    goalQueueRef.current = [];
    setQueuedGoalTurns([]);
    return keys;
  }, []);

  const popNextSubmission = useCallback(
    (
      goalControlMode: GoalQueueControlMode = 'normal',
    ): QueuedSubmission | null => {
      // Goal controls bypass ordinary input so queued text cannot prevent
      // clearing or replacing the Goal that is holding that input.
      //
      // 日本語
      // ゴールの制御コマンドは通常の入力より先に処理する。そうしないと、キューに溜まったテキストが、
      // その入力を保留している当のゴールのクリアや置き換えを妨げてしまう。
      // 【補足】取り出しの優先順位:
      //   1. （normal 以外のモード）キュー内の /goal コマンド → priority ならゴールターン → only なら null
      //   2. 先頭が peer メッセージならそれ単独
      //   3. スラッシュコマンド・peer 以外の通常メッセージを、シェル意図が同じ連続部分だけバッチにまとめる
      //   4. 残り（スラッシュコマンド）を先頭から 1 件
      //   5. ゴールターン
      if (goalControlMode !== 'normal') {
        const goalCommandIndex = queueRef.current.findIndex(({ text }) =>
          GOAL_COMMAND_RE.test(text),
        );
        if (goalCommandIndex >= 0) {
          const goalCommand = queueRef.current[goalCommandIndex];
          queueRef.current = [
            ...queueRef.current.slice(0, goalCommandIndex),
            ...queueRef.current.slice(goalCommandIndex + 1),
          ];
          setQueuedMessages(queueRef.current);
          return aggregateUserMessages([goalCommand]);
        }
        if (goalControlMode === 'priority') {
          return claimGoalTurn() ?? null;
        }
        if (goalControlMode === 'only') return null;
      }

      const head = queueRef.current[0];
      if (head?.peer) {
        queueRef.current = queueRef.current.slice(1);
        setQueuedMessages(queueRef.current);
        return {
          kind: 'peer',
          modelText: head.text,
          displayText: head.submittedPrompt ?? head.text,
          ...(head.displayed ? { displayed: true } : {}),
          ...(head.delivery !== undefined ? { delivery: head.delivery } : {}),
        };
      }

      const plainMessages = queueRef.current.filter(
        ({ text, peer }) => !isSlashCommand(text) && !peer,
      );
      if (plainMessages.length > 0) {
        // One routing decision per batch: the batch is the contiguous run of
        // entries from the head that share the first plain entry's recorded
        // shell intent, so a shell command and a model prompt never merge
        // into a blob the drain can only route one way (#11626). Stopping at
        // the first difference keeps submission order too — a later entry
        // with the head's intent never overtakes an earlier entry queued
        // with a different one.
        //
        // 日本語
        // バッチごとに振り分けの判断は 1 回だけ: バッチとは、先頭から連続するエントリのうち、最初の通常エントリに
        // 記録されたシェル意図と同じものの並びである。こうすれば、シェルコマンドとモデル向けプロンプトが混ざって
        // 片方の経路にしか送れない塊になることがない（#11626）。最初に意図が異なるところで止めることで送信順も守られる —
        // 先頭と同じ意図を持つ後続エントリが、異なる意図でそれより前にキューに入ったエントリを追い越すことはない。
        // 【補足】promptHook（UserPromptSubmit フックの判定結果）を持つメッセージは単独のバッチにする
        // （フックの判定が別メッセージに混ざらないようにするため）。
        const headIntent = plainMessages[0].shellMode;
        const batch: QueuedMessage[] = [];
        for (const message of plainMessages) {
          if (message.shellMode !== headIntent) break;
          if (batch.length > 0 && message.promptHook) break;
          batch.push(message);
          if (message.promptHook) break;
        }
        const batchKeys = new Set(batch.map(({ key }) => key));
        queueRef.current = queueRef.current.filter(
          ({ key }) => !batchKeys.has(key),
        );
        setQueuedMessages(queueRef.current);
        return aggregateUserMessages(batch);
      }

      const [userHead, ...userRest] = queueRef.current;
      if (userHead) {
        queueRef.current = userRest;
        setQueuedMessages(userRest);
        return aggregateUserMessages([userHead]);
      }

      return claimGoalTurn() ?? null;
    },
    [claimGoalTurn],
  );

  const clearQueue = useCallback(() => {
    queueRef.current = [];
    setQueuedMessages([]);
  }, []);

  const getQueuedMessagesText = useCallback(() => {
    if (queuedMessages.length === 0) return '';
    return queuedMessages
      .map(({ text, displayText }) => displayText ?? text)
      .join('\n\n');
  }, [queuedMessages]);

  const popAllMessages = useCallback(
    (onRemoved?: (turnKeys: string[]) => void): QueuedUserSubmission | null => {
      const current = queueRef.current;
      if (current.length === 0) return null;
      // Peer entries stay queued: this pop restores user text into the
      // editable buffer, and a peer-authored envelope re-submitted from
      // there would run through UserQuery preprocessing (`@path`/slash/
      // shell) with its attribution lost. They drain on their own path
      // once the session is idle again.
      //
      // 日本語
      // peer のエントリはキューに残す: この取り出しはユーザーのテキストを編集可能な入力バッファに戻すためのもので、
      // peer が書いた封筒がそこから再送信されると、UserQuery の前処理（`@path`／スラッシュ／シェル）を通ってしまい、
      // 発信者の情報も失われる。peer のエントリはセッションが再びアイドルになったら独自の経路で取り出される。
      const popped = current.filter(({ peer }) => !peer);
      if (popped.length === 0) return null;
      queueRef.current = current.filter(({ peer }) => Boolean(peer));
      setQueuedMessages(queueRef.current);
      onRemoved?.(popped.map(({ key }) => key));
      return aggregateUserMessages(popped);
    },
    [],
  );

  // 【補足】取り出したが送信できなかったメッセージをキューの「先頭」に戻す（送信順を保つため）。
  // 文字列なら新しいエントリを作り、QueuedMessage ならそのまま戻す。submittedPrompt や metadata は
  // 戻すメッセージが 1 件のときだけ付与する（複数件だとどれに対応するか決められないため）。
  const restoreMessages = useCallback(
    (
      messages: Array<string | QueuedMessage>,
      submittedPrompt?: string,
      deferUntilIdle = false,
      shellMode?: boolean,
      metadata?: {
        displayText?: string;
        humanInput?: HumanPromptInput;
        hasUnknownInput?: boolean;
        pasteExpansions?: ReadonlyMap<string, string>;
        promptHook?: UserPromptSubmitDecision;
      },
    ) => {
      const restored = messages.flatMap((message): QueuedMessage[] => {
        if (typeof message !== 'string') return [message];
        const text = message.trim();
        if (!text) return [];
        return [
          {
            key: nextMessageKey(),
            text,
            ...(messages.length === 1 && submittedPrompt !== undefined
              ? { submittedPrompt }
              : {}),
            deferUntilIdle,
            ...(messages.length === 1 ? metadata : {}),
            ...(shellMode === undefined ? {} : { shellMode }),
          },
        ];
      });
      if (restored.length === 0) return;
      queueRef.current = [...restored, ...queueRef.current];
      setQueuedMessages(queueRef.current);
    },
    [nextMessageKey],
  );

  const restorePeerMessage = useCallback(
    (
      message: string,
      displayText: string,
      displayed = false,
      delivery?: PeerQueuedDelivery,
    ) => {
      const text = message.trim();
      if (!text) return;
      queueRef.current = [
        {
          key: nextMessageKey(),
          text,
          deferUntilIdle: true,
          submittedPrompt: displayText,
          peer: true,
          ...(displayed ? { displayed: true } : {}),
          ...(delivery !== undefined ? { delivery } : {}),
        },
        ...queueRef.current,
      ];
      setQueuedMessages(queueRef.current);
    },
    [nextMessageKey],
  );

  // 【補足】実行中ターンへの割り込み（steer）用に、条件に合うメッセージをまとめて取り出す。
  // 通常はスラッシュコマンド以外、ゴールターン実行中は /goal コマンドだけが対象。
  // includeDeferred=false なら deferUntilIdle のメッセージ（peer 等）は除外して残す。
  const drainQueue = useCallback(
    (includeDeferred = false, goalTurnActive = false): QueuedMessage[] => {
      const current = queueRef.current;
      if (current.length === 0) return [];
      const shouldDrain = (message: QueuedMessage) =>
        (goalTurnActive
          ? GOAL_COMMAND_RE.test(message.text)
          : !isSlashCommand(message.text)) &&
        (includeDeferred || !message.deferUntilIdle);
      const drained = current.filter(shouldDrain);
      if (drained.length === 0) return [];
      const rest = current.filter((message) => !shouldDrain(message));
      queueRef.current = rest;
      setQueuedMessages(rest);
      return drained;
    },
    [],
  );

  return {
    messageQueue: queuedMessages.map(
      ({ text, displayText }) => displayText ?? text,
    ),
    pendingSubmissionCount: queuedMessages.length + queuedGoalTurns.length,
    addMessage,
    addPeerMessage,
    enqueueGoalTurn,
    peekNextUserBatchKey,
    hasQueuedUserMessages,
    getPendingSubmissionCount,
    getQueuedPeerCount,
    claimGoalTurn,
    claimDirectUserAdmission,
    removeGoalTurns,
    popNextSubmission,
    clearQueue,
    getQueuedMessagesText,
    popAllMessages,
    restoreMessages,
    restorePeerMessage,
    drainQueue,
  };
}
