/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  checkExhaustive,
  parseThought,
  type ThoughtSummary,
} from '@qwen-code/core';
import type {
  AssistantStreamDelta,
  SessionMessageSource,
  SessionChange,
  SessionMessageInput,
  SessionSubmitOptions,
  SessionPort,
} from '../../session/sessionPort.js';
import type {
  HistoryItemWithoutId,
  IndividualToolCallDisplay,
  ModelQueueProps,
  StreamingState,
} from '../types.js';
import { getMessageHistoryPolicy } from './messageHistoryPolicy.js';
import { FRAME_INTERVAL_MS } from '../../ink/constants.js';
import { createStreamDeltaBatcher } from '../hooks/streamDeltaBatcher.js';
import { createPendingAssistantTextStore } from '../state/pendingAssistantTextStore.js';
import { createThinkingTextState } from '../state/thinkingTextState.js';
import { applyAssistantStreamDelta } from '../utils/assistantStreamProjection.js';
import { appendAssistantMessageToHistory } from '../utils/assistantMessageProjection.js';
import {
  appendUserMessageToHistory,
  extractUserMessageImages,
  type UserMessageDisplayContent,
} from '../utils/userMessageProjection.js';
import { appendToolResultsToHistory } from '../utils/toolResultProjection.js';
import type { ProjectToolDisplayInput } from '../utils/toolDisplayProjection.js';
import {
  applyDisplayHistoryChange,
  prepareMessageHistory,
  type DisplayHistoryChange,
} from '../utils/displayHistoryProjection.js';
import { buildPendingHistoryItems } from '../utils/historyProjection.js';
import {
  getActiveModelQueue,
  getSessionStreamingState,
} from '../utils/sessionStatusProjection.js';
import {
  appendMessageError,
  applyMessageError,
  applyMessageInterruption,
} from '../utils/messageNoticeProjection.js';

// 【補足】このファイルの役割: セッション（SessionPort）から届く出来事（SessionChange）を受け取り、
// TUI に表示する「今まさに進行中の表示状態」（ストリーミング中の応答テキスト、思考、承認待ちツール、
// 実行状態など）に変換・保持する橋渡し役。React には依存せず、getSnapshot/subscribe で状態を公開するので、
// React 側は useSyncExternalStore で読める（ui/session/useSession.ts など）。
// 確定した会話履歴は addHistoryItem（履歴の書き込み関数）経由で historyManager 側に渡し、ここでは持たない。
// 作成元: ./prepareSessionUi.ts の createSessionUiBinding()。
// データの流れ: port.observe → consumeSessionChange（セッションの出来事を分類）→ apply（表示用の変更を反映）→ publish（購読者へ通知）。

/** Inputs used by the terminal's response-state render cache. */
// 端末の応答状態の描画キャッシュで使う入力。
export interface CliSessionResponseState {
  readonly pendingAssistantText: string;
  readonly pendingApprovalCount: number;
  readonly workerStatus: string;
}

/** Current terminal display; formal history remains owned by historyManager. */
// 端末での現在の表示。
// 正式な履歴は引き続き historyManager が管理する。
export interface CliSessionDisplaySnapshot extends CliSessionResponseState {
  readonly thought: ThoughtSummary | null;
  readonly pendingHistoryItems: HistoryItemWithoutId[];
  readonly activeModelQueue: ModelQueueProps | null;
}

export interface CliSessionDisplayInitialState {
  pendingAssistantText: string;
  pendingApprovalTools: IndividualToolCallDisplay[];
  workerStatus: string;
  pendingDisplayHistory: HistoryItemWithoutId[] | null;
  historyAvailable: boolean;
}

type ApprovalToolsUpdate =
  | IndividualToolCallDisplay[]
  | ((previous: IndividualToolCallDisplay[]) => IndividualToolCallDisplay[]);

/** CLI display input, not the SessionPort or remote wire protocol. */
// CLI の表示用入力。
// SessionPort やリモート通信のプロトコルとは区別する。
// 【補足】type フィールドで種類を見分ける判別共用体（discriminated union）。Java なら sealed interface と
// record の組み合わせに近い。switch (change.type) で分岐すると、各 case 内では対応する型に自動で絞り込まれる。
export type CliSessionDisplayChange =
  | {
      type: 'assistant_stream_delta';
      delta: AssistantStreamDelta;
    }
  | { type: 'user_message'; content: UserMessageDisplayContent }
  | { type: 'tool_results'; results: readonly ProjectToolDisplayInput[] }
  | {
      type: 'assistant_message';
      thinkingTexts: readonly string[];
      text: string;
    }
  | { type: 'user_received' }
  | { type: 'assistant_received'; terminal: boolean }
  | { type: 'submission_started' }
  | { type: 'submission_finished' }
  | { type: 'worker_status'; status: string }
  | { type: 'worker_idle' }
  | { type: 'approval_tools'; update: ApprovalToolsUpdate }
  | { type: 'display_history'; change: DisplayHistoryChange }
  | { type: 'error'; text: string }
  | { type: 'request_error'; text: string }
  | { type: 'interruption'; message: string; permissionOnly: boolean }
  | { type: 'disconnected' };

type HistoryWriter = (item: HistoryItemWithoutId) => void;

// 【補足】ブリッジの公開 API:
// - getSnapshot/subscribe: React から表示状態を読むためのペア（useSyncExternalStore 用）
// - observeSession: セッションの出来事の購読を開始し、解除関数を返す
// - submitMessage/interrupt: ユーザーのメッセージ送信と実行の中断をセッションへ依頼する
// - apply: 表示用の変更を直接反映する（外部からも呼べる）
// - initialize: セッションの切り替え・復元時に表示状態を初期化する
// - getStreamingState/getIsResponding: 「応答中か」などの状態判定
export interface CliSessionBridge {
  getSnapshot: () => CliSessionDisplaySnapshot;
  observeSession: () => () => void;
  submitMessage: (
    message: SessionMessageInput,
    options?: SessionSubmitOptions,
    writer?: HistoryWriter,
  ) => Promise<void>;
  interrupt: (writer?: HistoryWriter) => void;
  subscribe: (listener: () => void) => () => void;
  apply: (
    change: CliSessionDisplayChange,
    addHistoryItem?: HistoryWriter,
  ) => void;
  initialize: (state: CliSessionDisplayInitialState) => void;
  prepareHistory: (options: {
    preferDisplayEvents?: boolean;
    allowDurableDisplayFallback?: boolean;
  }) => boolean;
  // The caller caches this calculation using the input fields from its render.
  // 呼び出し元が、その描画時の入力フィールドを使って計算結果をキャッシュする。
  getStreamingState: (response: CliSessionResponseState) => StreamingState;
  getIsResponding: () => boolean;
  dispose: () => void;
}

interface DisplayState
  extends Omit<CliSessionDisplayInitialState, 'pendingAssistantText'> {
  thought: ThoughtSummary | null;
}

/** Owns one session's display state without React, transport or execution. */
// 一つのセッションの表示状態を管理する。
// React、通信、実行処理には依存しない。
export function createCliSessionBridge({
  initialState,
  addHistoryItem,
  port,
  formatRequestError = (operation, message) =>
    `Failed to ${operation === 'submit' ? 'send message' : 'interrupt session'}: ${message}`,
}: {
  initialState: CliSessionDisplayInitialState;
  addHistoryItem: HistoryWriter;
  port?: SessionPort;
  formatRequestError?: (
    operation: 'submit' | 'interrupt',
    message: string,
  ) => string;
}): CliSessionBridge {
  // 【補足】内部状態:
  // - assistantText: ストリーミング中のモデル応答テキスト（確定前）
  // - thinkingText: モデルの思考（thinking）テキスト
  // - submissions: 送信中のメッセージ ID → 表示有無と履歴の書き込み先（送信完了で削除）
  // - state: 承認待ちツール・実行状態・保留中の表示履歴など。update() で常に新しいオブジェクトに置き換える（不変更新）
  // - snapshot: React に渡す読み取り用のまとめ。内容が変わったときだけ新しいオブジェクトになる
  const assistantText = createPendingAssistantTextStore(
    initialState.pendingAssistantText,
  );
  const thinkingText = createThinkingTextState();
  const listeners = new Set<() => void>();
  const submissions = new Map<
    string,
    { hideFromDisplay?: boolean; writer: HistoryWriter }
  >();
  let stopSessionObservation: (() => void) | undefined;
  let state: DisplayState = {
    pendingApprovalTools: initialState.pendingApprovalTools,
    workerStatus: initialState.workerStatus,
    pendingDisplayHistory: initialState.pendingDisplayHistory,
    historyAvailable: initialState.historyAvailable,
    thought: null,
  };
  // Like the original ref, submission alone does not invalidate display caches.
  // 従来の参照と同様、送信だけでは表示キャッシュを無効化しない。
  let isSubmitting = false;
  let snapshot: CliSessionDisplaySnapshot;
  let previousState: DisplayState | undefined;
  let applyingStream = false;
  let streamSource: SessionMessageSource | undefined;

  const update = (patch: Partial<DisplayState>) => {
    state = { ...state, ...patch };
  };
  const clearActiveDisplay = () => {
    assistantText.replace('');
    thinkingText.clearPending();
    update({ thought: null });
  };

  // 【補足】state から新しいスナップショットを作り、変化があれば true を返す。
  // 計算の重い activeModelQueue と pendingHistoryItems は、入力（参照）が前回と同じなら前回の結果を再利用する
  // （メモ化）。全項目が前回と同じなら snapshot を差し替えず false を返し、無駄な再描画を防ぐ。
  const refreshSnapshot = (): boolean => {
    const text = assistantText.getSnapshot();
    const previous = previousState;
    const activeModelQueue =
      previous && previous.pendingDisplayHistory === state.pendingDisplayHistory
        ? snapshot.activeModelQueue
        : getActiveModelQueue(state.pendingDisplayHistory);
    const pendingHistoryItems =
      previous &&
      snapshot.pendingAssistantText === text &&
      previous.pendingApprovalTools === state.pendingApprovalTools &&
      previous.pendingDisplayHistory === state.pendingDisplayHistory &&
      previous.thought === state.thought
        ? snapshot.pendingHistoryItems
        : buildPendingHistoryItems({
            pendingDisplayHistory: state.pendingDisplayHistory,
            pendingAssistantText: text,
            pendingApprovalTools: state.pendingApprovalTools,
            thought: state.thought,
          });
    previousState = state;
    if (
      snapshot &&
      snapshot.pendingAssistantText === text &&
      snapshot.thought === state.thought &&
      snapshot.pendingHistoryItems === pendingHistoryItems &&
      snapshot.pendingApprovalCount === state.pendingApprovalTools.length &&
      snapshot.workerStatus === state.workerStatus &&
      snapshot.activeModelQueue === activeModelQueue
    ) {
      return false;
    }
    snapshot = {
      pendingAssistantText: text,
      thought: state.thought,
      pendingHistoryItems,
      pendingApprovalCount: state.pendingApprovalTools.length,
      workerStatus: state.workerStatus,
      activeModelQueue,
    };
    return true;
  };

  // 【補足】購読者への通知。ストリームのまとめ適用中（applyingStream）は途中で何度も通知しないよう抑止し、
  // まとめ適用の最後（onApply の finally）で 1 回だけ通知する。
  const publish = () => {
    if (applyingStream) return;
    if (refreshSnapshot()) {
      for (const listener of listeners) listener();
    }
  };
  refreshSnapshot();

  // Coalesce display work before parsing thinking or building React snapshots.
  // Session facts and Core/SDK events remain lossless and unthrottled.
  // 思考の解析や React 用スナップショットの構築に先立ち、表示用の作業をまとめる。
  // セッションの事実や Core/SDK のイベントは取りこぼさず、頻度にも制限を設けない。
  // 【補足】モデルの応答はトークン単位の細かい差分（delta）で大量に届く。1 件ごとに画面を再描画すると重いので、
  // 描画間隔（FRAME_INTERVAL_MS）の半分の時間窓で差分をまとめ、onApply で一括反映する。
  // 他の種類の出来事が来たときは flush()（溜まった分を即反映）で順序を保ち、
  // スナップショットで状態を丸ごと置き換えるときは discard()（溜まった分を捨てる）する。
  // `streamSource!` の `!` は「ここでは undefined ではない」とコンパイラーに伝える非 null アサーション。
  const streamBatcher = createStreamDeltaBatcher({
    windowMs: FRAME_INTERVAL_MS / 2,
    now: () => Date.now(),
    onApply: (kind, text) => {
      applyingStream = true;
      try {
        prepareHistoryForMessage(streamSource!);
        apply({ type: 'worker_status', status: 'running' });
        apply(
          {
            type: 'assistant_stream_delta',
            delta: {
              type: kind === 'text' ? 'text_delta' : 'thinking_delta',
              text,
            },
          },
          streamSource!.hasDisplayHistory ? () => {} : undefined,
        );
      } finally {
        applyingStream = false;
        publish();
      }
    },
  });

  // 【補足】表示用の変更 1 件を内部状態に反映する中心の関数。writeHistory を省略すると既定の addHistoryItem に書く。
  // 例外が起きても finally で必ず publish() し、画面の状態が更新されないまま残ることを防ぐ。
  // 最後の default の checkExhaustive(change) は、新しい type を追加して case を書き忘れたときにコンパイルエラーにする仕掛け。
  const apply: CliSessionBridge['apply'] = (
    change,
    writeHistory = addHistoryItem,
  ) => {
    if (!applyingStream) streamBatcher.flush();
    const noticeTarget = {
      addHistoryItem: writeHistory,
      setIdle: () => update({ workerStatus: 'idle' }),
      clearAssistantText: () => assistantText.replace(''),
      clearThinkingText: thinkingText.clearPending,
      clearThought: () => update({ thought: null }),
      clearApprovals: () => update({ pendingApprovalTools: [] }),
      clearPendingHistory: () => update({ pendingDisplayHistory: null }),
    };
    try {
      switch (change.type) {
        case 'assistant_stream_delta':
          applyAssistantStreamDelta(change.delta, {
            thinkingTextState: thinkingText,
            appendAssistantText: assistantText.append,
            setThought: (thought) => update({ thought }),
            addHistoryItem: writeHistory,
          });
          break;
        case 'user_message':
          appendUserMessageToHistory(change.content, writeHistory);
          break;
        case 'tool_results':
          appendToolResultsToHistory(change.results, writeHistory);
          break;
        case 'assistant_message':
          appendAssistantMessageToHistory(change, {
            thinkingTextState: thinkingText,
            addHistoryItem: writeHistory,
          });
          break;
        case 'user_received':
          assistantText.replace('');
          thinkingText.reset();
          update({ thought: null });
          break;
        case 'assistant_received':
          clearActiveDisplay();
          if (change.terminal) {
            update({ workerStatus: 'idle', pendingDisplayHistory: null });
          }
          break;
        case 'submission_started':
          isSubmitting = true;
          update({ workerStatus: 'running' });
          thinkingText.reset();
          update({ thought: null });
          break;
        case 'submission_finished':
          isSubmitting = false;
          break;
        case 'worker_status':
          update({ workerStatus: change.status });
          break;
        case 'worker_idle':
          // Status was applied by the caller; this entry only clears display.
          // 状態は呼び出し側が適用済みなので、この項目は表示だけを消す。
          clearActiveDisplay();
          update({ pendingDisplayHistory: null });
          break;
        case 'approval_tools':
          update({
            pendingApprovalTools:
              typeof change.update === 'function'
                ? change.update(state.pendingApprovalTools)
                : change.update,
          });
          break;
        case 'display_history':
          applyDisplayHistoryChange(change.change, {
            isHistoryAvailable: () => state.historyAvailable,
            markHistoryAvailable: () => update({ historyAvailable: true }),
            addHistoryItem: writeHistory,
            setPendingHistory: (items) =>
              update({ pendingDisplayHistory: items }),
          });
          break;
        case 'error':
          applyMessageError(change.text, noticeTarget);
          break;
        case 'request_error':
          appendMessageError(change.text, writeHistory);
          break;
        case 'interruption':
          applyMessageInterruption(
            { ...change, historyAvailable: state.historyAvailable },
            noticeTarget,
          );
          break;
        case 'disconnected':
          assistantText.replace('');
          update({ pendingApprovalTools: [] });
          break;
        default:
          checkExhaustive(change);
      }
    } finally {
      publish();
    }
  };

  // 【補足】セッションから届く出来事（SessionChange）を、上の apply が扱う表示用の変更（CliSessionDisplayChange）に翻訳する。
  // 主な対応:
  // - snapshot: セッション状態の丸ごと再同期（応答テキスト・思考・送信中フラグ・実行状態を置き換え）
  // - input_prepared: ユーザー入力の準備完了。表示を隠す指定がなければ、ユーザーメッセージとして履歴に出す
  // - send_started/send_failed/send_finished: 送信の開始・失敗・完了
  // - user_message/assistant_message: 確定したメッセージを履歴へ（セッション側の表示履歴がある場合は抑止）
  // - assistant_stream: ストリーミング中の差分。streamBatcher に溜める（送り元が変わったら先に flush）
  // - status/interrupted/error/connection_closed: 実行状態の変化、中断、エラー、切断
  const consumeSessionChange = (change: SessionChange) => {
    if (change.type === 'snapshot') streamBatcher.discard();
    else if (change.type !== 'assistant_stream') streamBatcher.flush();
    switch (change.type) {
      case 'snapshot':
        assistantText.replace(change.state.pendingAssistantText);
        thinkingText.clearPending();
        if (change.state.pendingThinkingText) {
          thinkingText.append(change.state.pendingThinkingText);
          update({ thought: parseThought(change.state.pendingThinkingText) });
        } else if (change.reason === 'observe') {
          // Observation reads current facts; restore retains the old thought display.
          // 観測時は現在の事実を読み、復元時はそれまでの思考の表示を維持する。
          update({ thought: null });
        }
        isSubmitting = change.state.isSending;
        update({ workerStatus: change.state.activityStatus });
        publish();
        break;
      case 'input_prepared': {
        const submission = submissions.get(change.message.id);
        if (!change.source?.hasDisplayHistory && !submission?.hideFromDisplay) {
          apply(
            {
              type: 'user_message',
              content: {
                text: change.message.text,
                images: extractUserMessageImages(change.message.content),
              },
            },
            submission?.writer,
          );
        }
        break;
      }
      case 'send_started':
        apply({ type: 'submission_started' });
        break;
      case 'send_failed':
        apply(
          {
            type: 'request_error',
            text: formatRequestError('submit', change.errorMessage),
          },
          submissions.get(change.messageId)?.writer,
        );
        break;
      case 'send_finished':
        apply({ type: 'submission_finished' });
        break;
      case 'user_message': {
        const suppress = prepareHistoryForMessage(change.source);
        if (!suppress) {
          if (change.toolResults?.length)
            apply({ type: 'tool_results', results: change.toolResults });
          else if (
            change.content &&
            !change.synthetic &&
            (change.content.text || change.content.images.length > 0)
          ) {
            apply({ type: 'user_message', content: change.content });
          }
        }
        apply({ type: 'user_received' });
        break;
      }
      case 'assistant_message':
        if (!prepareHistoryForMessage(change.source) && change.content) {
          apply({ type: 'assistant_message', ...change.content });
        }
        apply({ type: 'assistant_received', terminal: change.endsTurn });
        break;
      case 'assistant_stream':
        if (change.delta) {
          if (
            streamSource?.delivery !== change.source.delivery ||
            streamSource?.hasDisplayHistory !== change.source.hasDisplayHistory
          ) {
            streamBatcher.flush();
          }
          streamSource = change.source;
          streamBatcher.push(
            change.delta.type === 'text_delta' ? 'text' : 'thinking',
            change.delta.text,
          );
          break;
        }
        prepareHistoryForMessage(change.source);
        apply({ type: 'worker_status', status: 'running' });
        break;
      case 'status':
        apply({ type: 'worker_status', status: change.activityStatus });
        if (change.transition && change.activityStatus === 'idle')
          apply({ type: 'worker_idle' });
        break;
      case 'interrupted':
        apply({
          type: 'interruption',
          message: change.message,
          permissionOnly: change.scope === 'permission',
        });
        break;
      case 'error':
        apply({ type: 'error', text: change.message });
        break;
      case 'connection_closed':
        apply({ type: 'disconnected' });
        break;
      default:
        checkExhaustive(change);
    }
  };
  // 【補足】メッセージの送り元（source）に応じた履歴方針（messageHistoryPolicy.ts）で表示履歴を準備する。
  // 戻り値 suppress が true なら、そのメッセージを個別に履歴へ追加しない（すでに表示履歴として反映済みのため【推測】）。
  const prepareHistoryForMessage = (source: SessionMessageSource) => {
    const suppress = prepareMessageHistory(
      {
        historyAvailable: state.historyAvailable,
        ...getMessageHistoryPolicy(source),
      },
      (items) => update({ pendingDisplayHistory: items }),
    );
    publish();
    return suppress;
  };
  const observeSession = () => {
    if (port && !stopSessionObservation)
      stopSessionObservation = port.observe(consumeSessionChange);
    return () => {
      streamBatcher.discard();
      stopSessionObservation?.();
      stopSessionObservation = undefined;
    };
  };
  // 【補足】セッション操作の前に port（セッションへの接続口）があることを確かめ、まだなら購読も開始する。
  const requirePort = () => {
    if (!port) throw new Error('Session operations are not connected');
    observeSession();
    return port;
  };

  return {
    getSnapshot: () => snapshot,
    observeSession,
    // 【補足】送信中はメッセージ ID ごとに「表示を隠すか」「どの書き込み先を使うか」を覚えておき、
    // consumeSessionChange の input_prepared / send_failed で参照する。送信完了（成功・失敗とも）で finally により削除する。
    submitMessage: async (message, options, writer = addHistoryItem) => {
      const session = requirePort();
      submissions.set(message.id, {
        hideFromDisplay: options?.hideFromDisplay,
        writer,
      });
      try {
        await session.submitMessage(message, options);
      } finally {
        submissions.delete(message.id);
      }
    },
    // 【補足】中断は投げっぱなし（void）で送り、失敗したときだけエラーメッセージを履歴に出す。
    interrupt: (writer = addHistoryItem) => {
      void requirePort()
        .interrupt()
        .catch((error: unknown) => {
          apply(
            {
              type: 'request_error',
              text: formatRequestError(
                'interrupt',
                error instanceof Error ? error.message : String(error),
              ),
            },
            writer,
          );
        });
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    apply,
    initialize: (initial) => {
      streamBatcher.discard();
      assistantText.replace(initial.pendingAssistantText);
      update({
        workerStatus: initial.workerStatus,
        pendingDisplayHistory: initial.pendingDisplayHistory,
        historyAvailable: initial.historyAvailable,
        pendingApprovalTools: initial.pendingApprovalTools,
      });
      thinkingText.reset();
      // The original restore effect does not clear the current thought or submission ref.
      // 元の復元エフェクトは、現在の思考や送信の参照を消去しない。
      publish();
    },
    prepareHistory: (options) => {
      streamBatcher.flush();
      const suppress = prepareMessageHistory(
        { ...options, historyAvailable: state.historyAvailable },
        (items) => update({ pendingDisplayHistory: items }),
      );
      publish();
      return suppress;
    },
    getStreamingState: (response) =>
      getSessionStreamingState({ ...response, isSubmitting }),
    // 【補足】承認待ちがある・応答テキストが残っている・実行中・送信中のどれかなら「応答中」とみなす。
    getIsResponding: () =>
      state.pendingApprovalTools.length > 0 ||
      !!assistantText.getSnapshot() ||
      state.workerStatus === 'running' ||
      isSubmitting,
    // Cleanup must also tolerate React's setup/cleanup/setup subscription cycle.
    // No connection or execution resource is owned by this display bridge.
    // 後片付けは React の購読の設定、解除、再設定という順序にも対応する。
    // この表示用ブリッジは接続や実行用の資源を所有しない。
    dispose: () => {
      streamBatcher.discard();
      stopSessionObservation?.();
      stopSessionObservation = undefined;
      listeners.clear();
    },
  };
}
