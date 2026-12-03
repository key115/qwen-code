// 【補足】このファイルの役割: daemon セッションの状態（接続・トランスクリプト・保留中の権限要求）を、
// バックエンド非依存のチャットコントローラー（SessionChatController, ../chat-core/contract.ts）へ
// 結び付ける React フック群。
// - useDaemonChatControllerFromState: 呼び出し側がすでに読み出した状態を渡す版。
//   App.tsx と components/ChatPane.tsx から呼ばれる（二重のコンテキスト購読を避けるため）。
// - useDaemonChatController: DaemonSessionProvider のフックから自前で状態を読む版。
// - 実体は ./chat-controller.ts の createDaemonChatController() で、セッションごとに 1 回だけ生成する。
// 「最新値は ref に置き、コントローラーは getter で毎回 ref を読む」構造により、
// コントローラーの参照を安定させつつ常に最新の事実を返せるようにしている。
import { useCallback, useEffect, useRef } from 'react';
import type {
  Admission,
  ChatCapabilities,
  ChatStatusFacts,
  PendingApproval,
  PendingQuestion,
  SessionChatController,
} from '../chat-core/contract.js';
import type {
  DaemonConnectionState,
  DaemonPromptSettledEvent,
  DaemonSessionActions,
} from './session/types.js';
import {
  regionsToCapabilities,
  type ChatRegion,
} from '../chat-core/capabilities.js';
import { useI18n } from '../i18n.js';
import { useMessagesFromBlocks } from '../hooks/useMessages.js';
import { getComposerDraftStorageKey } from '../hooks/useComposerCore.js';
import {
  extractPendingPermission,
  isAskUserPermissionBlock,
  pendingPermissionRevision,
} from '../adapters/transcriptAdapter.js';
import { isExitPlanApprovalRequest } from '../utils/todos.js';
import {
  useDaemonActions,
  useDaemonConnection,
  useDaemonPendingPermissions,
  useDaemonPromptSettled,
  useDaemonTranscriptBlocks,
  useDaemonTranscriptHistory,
  useOptionalDaemonPromptSettled,
} from './session/DaemonSessionProvider.js';
import {
  createDaemonChatController,
  type DaemonDecisionSettlement,
  type DaemonPromptSettlement,
} from './chat-controller.js';
import { DAEMON_CHAT_CAPABILITY_MAP } from './chat-capabilities.js';
import { derivePermissionSignals } from './permission-signals.js';

// 【補足】useDaemonChatControllerFromState / useDaemonChatControllerCore への入力。
// `Pick<T, 'a' | 'b'>` は型 T から指定プロパティだけを抜き出すユーティリティ型で、必要最小限の
// 依存だけを要求する（テストでのモックも容易になる）。`Partial<...>` は全プロパティを省略可能にする。
// cancelPrompt / submitPermission は、呼び出し元が独自の中断・承認処理を差し込むための上書き（override）。
// transcriptState / responding を省略すると connection から導出・既定値 false になる。
export interface DaemonChatControllerFromStateOptions {
  readonly connection: Pick<
    DaemonConnectionState,
    | 'sessionId'
    | 'workspaceCwd'
    | 'capabilities'
    | 'loadingTranscript'
    | 'missingSession'
    | 'planExecutionMode'
  >;
  readonly actions: Pick<
    DaemonSessionActions,
    'cancel' | 'submitPermission' | 'respondToPermission'
  > &
    Partial<Pick<DaemonSessionActions, 'submitPrompt'>>;
  readonly transcriptHistory: Pick<
    ReturnType<typeof useDaemonTranscriptHistory>,
    'hasMore' | 'loading' | 'capacityReached' | 'paginationError' | 'loadMore'
  >;
  readonly messages: SessionChatController['messages'];
  readonly pendingApprovals: readonly PendingApproval[];
  readonly pendingQuestions: readonly PendingQuestion[];
  readonly pendingSignature: string;
  readonly transcriptState?: SessionChatController['transcriptState'];
  readonly responding?: boolean;
  readonly cancelPrompt?: () => Promise<Admission>;
  readonly submitPermission?: (
    requestId: string,
    optionId: string,
  ) => Promise<Admission>;
}

const DEFAULT_STATUS_FACTS: ChatStatusFacts = {
  queueLength: 0,
  goalActive: false,
};

// 【補足】コントローラーが getter 経由で参照する「最新の事実」のスナップショット。
// 毎レンダーで factsRef.current に上書きされる。
interface LiveFacts {
  messages: SessionChatController['messages'];
  transcriptState: SessionChatController['transcriptState'];
  hasOlderHistory: boolean;
  loadingOlderHistory: boolean;
  historyCapacityReached: boolean;
  historyPaginationError: boolean;
  pendingApprovals: readonly PendingApproval[];
  pendingQuestions: readonly PendingQuestion[];
  statusFacts: ChatStatusFacts;
  capabilities: ChatCapabilities;
  settledPhase: 'idle' | 'failed';
  responding: boolean;
}

// 【補足】daemon が接続時に申告する機能名（features）の一覧を、UI のどの領域（ChatRegion）を
// 表示してよいかという ChatCapabilities に変換する。対応表は ./chat-capabilities.ts。
function capabilitiesFromFeatures(
  features: readonly string[],
): ChatCapabilities {
  const regions = new Set<ChatRegion>();
  const map = DAEMON_CHAT_CAPABILITY_MAP as Record<
    string,
    readonly ChatRegion[]
  >;
  for (const feature of features) {
    // features are unvalidated wire strings; guard against Object.prototype
    // members (e.g. "toString") resolving to a non-iterable inherited value.
    // features は検証されていない通信上の文字列なので、Object.prototype のメンバー
    // （例: "toString"）が反復できない継承値として解決されてしまうのを防ぐ。
    if (!Object.hasOwn(map, feature)) continue;
    for (const region of map[feature]) regions.add(region);
  }
  return regionsToCapabilities(regions);
}

// 【補足】2 つの公開フックの共通実装。戻り値は
// - controller: セッション ID が変わらない限り同一参照の SessionChatController
// - onPromptSettled: プロンプト終了（完了/失敗/中断）イベントを受け取るコールバック。
//   公開フック側で DaemonSessionProvider の購読フックに登録する。
// 引数は分割代入（destructuring）で受け取り、`cancelPrompt: cancelPromptOverride` のように
// 別名を付けたり `responding = false` のように既定値を与えたりしている。
function useDaemonChatControllerCore({
  connection,
  actions,
  transcriptHistory,
  messages,
  pendingApprovals,
  pendingQuestions,
  pendingSignature,
  transcriptState,
  responding = false,
  cancelPrompt: cancelPromptOverride,
  submitPermission: submitPermissionOverride,
}: DaemonChatControllerFromStateOptions): {
  readonly controller: SessionChatController;
  readonly onPromptSettled: (event: DaemonPromptSettledEvent) => void;
} {
  const sessionId = connection.sessionId;
  // 【補足】明示指定が無ければ、セッション欠落→'error'、読み込み中→'loading'、それ以外→'ready'。
  const resolvedTranscriptState: SessionChatController['transcriptState'] =
    transcriptState ??
    (connection.missingSession
      ? 'error'
      : connection.loadingTranscript
        ? 'loading'
        : 'ready');

  const factsRef = useRef<LiveFacts>({
    messages,
    transcriptState: 'loading',
    hasOlderHistory: false,
    loadingOlderHistory: false,
    historyCapacityReached: false,
    historyPaginationError: false,
    pendingApprovals,
    pendingQuestions,
    statusFacts: DEFAULT_STATUS_FACTS,
    capabilities: regionsToCapabilities([]),
    settledPhase: 'idle',
    responding: false,
  });
  // 【補足】レンダーのたびに最新の事実で上書きする。useState と違い ref の更新は再レンダーを
  // 起こさないので、コントローラーの getter が「次に読まれたとき」に最新値を返すだけになる。
  factsRef.current = {
    messages,
    // Only a missing session makes the transcript unavailable; a plain
    // connection error keeps the transcript readable (the surfaces render a
    // banner over it), so it must not collapse the transcript to an error view.
    // トランスクリプトを利用不可にするのはセッション欠落の場合だけ。単なる接続エラーでは
    // トランスクリプトは読めるまま（各画面はその上にバナーを表示する）なので、
    // エラー表示に切り替えてはならない。
    transcriptState: resolvedTranscriptState,
    hasOlderHistory: transcriptHistory.hasMore,
    loadingOlderHistory: transcriptHistory.loading,
    historyCapacityReached: transcriptHistory.capacityReached,
    historyPaginationError: transcriptHistory.paginationError,
    pendingApprovals,
    pendingQuestions,
    statusFacts: DEFAULT_STATUS_FACTS,
    capabilities: capabilitiesFromFeatures(
      connection.capabilities?.features ?? [],
    ),
    settledPhase: 'idle',
    responding,
  };

  // 【補足】以下の *Ref はいずれも「最新の props を ref に置いて、セッション単位で固定された
  // コントローラーのクロージャからでも最新値を読めるようにする」ためのもの。
  const actionsRef = useRef(actions);
  actionsRef.current = actions;

  const connectionRef = useRef(connection);
  connectionRef.current = connection;

  const transcriptHistoryRef = useRef(transcriptHistory);
  transcriptHistoryRef.current = transcriptHistory;

  const cancelPromptOverrideRef = useRef(cancelPromptOverride);
  cancelPromptOverrideRef.current = cancelPromptOverride;

  const submitPermissionOverrideRef = useRef(submitPermissionOverride);
  submitPermissionOverrideRef.current = submitPermissionOverride;

  // 【補足】コントローラーが subscribe* で登録するリスナー（各 1 つ）。
  // - promptListenerRef: プロンプトの終了通知
  // - decisionListenerRef: 権限要求が決着した（回答済み/取り下げ）通知
  // - currencyListenerRef: 権限要求がまだ有効（live）かどうかの通知
  // answeredRef はこのクライアントが回答した requestId、prevPendingRef は前回の保留集合で、
  // 両者の差分から derivePermissionSignals() が上記の通知を導出する。
  // pendingSubmitSettledRef は「submit の await 中に既に終了した promptId」を記録する集合の集合。
  const promptListenerRef = useRef<
    ((e: DaemonPromptSettlement) => void) | undefined
  >(undefined);
  const decisionListenerRef = useRef<
    ((e: DaemonDecisionSettlement) => void) | undefined
  >(undefined);
  const currencyListenerRef = useRef<
    ((id: string, live: boolean) => void) | undefined
  >(undefined);
  const answeredRef = useRef<Set<string>>(new Set());
  const prevPendingRef = useRef<Set<string>>(new Set());
  // Tracks admitted prompts per durable session across controller rebuilds
  // (e.g. s1 -> s2 -> s1) so a re-created controller for s1 still knows its
  // active FIFO turn id until a terminal settlement removes it.
  // 受理済みプロンプトを永続セッションごとに、コントローラーの再生成をまたいで追跡する
  // （例: s1 -> s2 -> s1）。これにより s1 用に作り直したコントローラーも、終了通知で削除される
  // までは自分のアクティブな FIFO ターン ID を把握できる。
  const livePromptsBySessionRef = useRef<Map<string, string[]>>(new Map());
  const pendingSubmitSettledRef = useRef<Set<Set<string>>>(new Set());

  const controllerRef = useRef<{
    sessionId: string | undefined;
    controller: SessionChatController;
  } | null>(null);

  // 【補足】コントローラーはセッション ID が変わったときだけ作り直す（初回含む）。
  // 作り直す際は回答済み・前回保留の追跡もリセットする。生成時に渡す deps オブジェクトの
  // `get xxx()` は getter（Java の getXxx() に相当するが、プロパティアクセス構文で呼ばれる）で、
  // 毎回 factsRef.current から最新値を読む。
  if (!controllerRef.current || controllerRef.current.sessionId !== sessionId) {
    answeredRef.current = new Set();
    prevPendingRef.current = new Set();
    const boundSessionId = sessionId ?? '';
    controllerRef.current = {
      sessionId,
      controller: createDaemonChatController({
        sessionId: boundSessionId,
        storageKey:
          getComposerDraftStorageKey(sessionId, connection.workspaceCwd) ?? '',
        get messages() {
          return factsRef.current.messages;
        },
        get transcriptState() {
          return factsRef.current.transcriptState;
        },
        get hasOlderHistory() {
          return factsRef.current.hasOlderHistory;
        },
        get loadingOlderHistory() {
          return factsRef.current.loadingOlderHistory;
        },
        get historyCapacityReached() {
          return factsRef.current.historyCapacityReached;
        },
        get historyPaginationError() {
          return factsRef.current.historyPaginationError;
        },
        get pendingApprovals() {
          return factsRef.current.pendingApprovals;
        },
        get pendingQuestions() {
          return factsRef.current.pendingQuestions;
        },
        get statusFacts() {
          return factsRef.current.statusFacts;
        },
        get capabilities() {
          return factsRef.current.capabilities;
        },
        get settledPhase() {
          return factsRef.current.settledPhase;
        },
        get responding() {
          return factsRef.current.responding;
        },
        // History pagination is a provider capability, not an intent: read the
        // latest loader per call and forward options (including { force: true }
        // for pagination-error retries) so a session-stable controller never
        // pins a stale history handle or silently drops a retry.
        // 履歴のページングはプロバイダーの能力であって「意図（intent）」ではない。呼び出しごとに
        // 最新のローダーを読み、オプション（ページングエラー時の再試行用 { force: true } を含む）を
        // そのまま渡す。これでセッション単位で固定されたコントローラーが古い履歴ハンドルを
        // 掴み続けたり、再試行を黙って捨てたりしない。
        loadOlder: (options) => transcriptHistoryRef.current.loadMore(options),
        liveApprovalRequestIds: pendingApprovals.map((approval) => approval.id),
        livePromptIds: boundSessionId
          ? livePromptsBySessionRef.current.get(boundSessionId)
          : undefined,
        // 【補足】プロンプト送信。戻り値（Admission）は 'accepted' | 'rejected' | 'unknown'。
        // 1. submitPrompt アクションが無ければ 'rejected'。
        // 2. await 中に終了通知が先に来た場合に備え、settledDuringSubmit を登録しておく
        //    （onPromptSettled がここへ promptId を記録する）。
        // 3. 受理されたらセッションの live キューに promptId を積む（既に終了していれば積まない）。
        // 4. 例外は受理されたか不明なので 'unknown'。finally で記録用集合を外す。
        async submitPrompt(input, onAdmitted) {
          const submit = actionsRef.current.submitPrompt;
          if (!submit) return 'rejected';
          const settledDuringSubmit = new Set<string>();
          pendingSubmitSettledRef.current.add(settledDuringSubmit);
          try {
            // submitPrompt is non-blocking and resolves the prompt id; it does
            // not invoke an onAdmitted option (only sendPrompt does), so bind
            // the id from the resolved result.
            // submitPrompt はノンブロッキングで、プロンプト ID を返して resolve する。
            // onAdmitted オプションは呼ばない（呼ぶのは sendPrompt だけ）ので、
            // resolve された結果から ID を取り出して紐付ける。
            const accepted = await submit(input.text, {
              images: input.images ? [...input.images] : undefined,
              files: input.files ? [...input.files] : undefined,
              // The composer's @-file references reach the daemon only through
              // inputAnnotations; dropping them loses the reference chips.
              // コンポーザーの @ファイル参照は inputAnnotations 経由でしか daemon に届かない。
              // 落とすと参照チップが失われる。
              // 【補足】`...(cond ? { k: v } : {})` は条件付きでプロパティを追加する慣用句。
              ...(input.metadata?.inputAnnotations?.length
                ? { inputAnnotations: [...input.metadata.inputAnnotations] }
                : {}),
            });
            if (
              boundSessionId !== '' &&
              accepted.promptId &&
              !settledDuringSubmit.has(accepted.promptId)
            ) {
              let queue = livePromptsBySessionRef.current.get(boundSessionId);
              if (!queue) {
                queue = [];
                livePromptsBySessionRef.current.set(boundSessionId, queue);
              }
              if (!queue.includes(accepted.promptId)) {
                queue.push(accepted.promptId);
              }
            }
            onAdmitted(accepted.promptId);
            return 'accepted';
          } catch {
            return 'unknown';
          } finally {
            pendingSubmitSettledRef.current.delete(settledDuringSubmit);
          }
        },
        // 【補足】実行中ターンの中断。上書きがあればそれを優先し、無ければ cancel アクションを呼ぶ。
        async cancelPrompt() {
          const override = cancelPromptOverrideRef.current;
          if (override) {
            return override();
          }
          try {
            await actionsRef.current.cancel();
            return 'accepted';
          } catch {
            return 'unknown';
          }
        },
        // 【補足】ツール実行承認などの権限要求に、選択肢 optionId で回答する。
        // 先に answeredRef へ登録しておき（保留集合から消えたとき「自分が回答した」と判定するため）、
        // 失敗・不明時には登録を外す。
        async submitPermission(requestId, optionId) {
          answeredRef.current.add(requestId);
          try {
            const override = submitPermissionOverrideRef.current;
            if (override) {
              const admission = await override(requestId, optionId);
              if (admission !== 'accepted') {
                answeredRef.current.delete(requestId);
              }
              return admission;
            }
            // A plan approval must carry the CURRENT expectedPlanExecutionMode;
            // the core denies an ExitPlanMode approve without it. submitPermission
            // cannot carry that field, so vote through respondToPermission with
            // the mode read per call, exactly like the existing surfaces.
            // プラン承認には「現在の」expectedPlanExecutionMode を付ける必要がある。付けないと
            // core は ExitPlanMode の承認を拒否する。submitPermission ではそのフィールドを
            // 運べないので、既存画面と同じく、呼び出し時点のモードを読んで
            // respondToPermission 経由で投票する。
            const permission =
              factsRef.current.pendingApprovals.find(
                (candidate) => candidate.id === requestId,
              )?.request ??
              factsRef.current.pendingQuestions.find(
                (candidate) => candidate.id === requestId,
              )?.request ??
              null;
            const option = permission?.options.find((o) => o.id === optionId);
            const planMode = connectionRef.current.planExecutionMode;
            const approvesPlan =
              isExitPlanApprovalRequest(permission) &&
              (option?.kind === 'allow_once' ||
                option?.kind === 'allow_always') &&
              planMode !== undefined;
            const applied = approvesPlan
              ? await actionsRef.current.respondToPermission(requestId, {
                  outcome: { outcome: 'selected', optionId },
                  expectedPlanExecutionMode: planMode,
                })
              : await actionsRef.current.submitPermission(requestId, optionId);
            if (!applied) answeredRef.current.delete(requestId);
            return applied ? 'accepted' : 'rejected';
          } catch {
            // Admission unknown: the controller abandons the attempt, so a
            // later permission-resolution signal could not settle it anyway;
            // drop the answer tracking instead of retaining a useless entry.
            // 受理されたか不明。コントローラーはこの試行を放棄するので、後で権限解決の
            // シグナルが来ても確定できない。無用なエントリを残さず回答追跡を外す。
            answeredRef.current.delete(requestId);
            return 'unknown';
          }
        },
        async submitQuestionAnswers(requestId, answers) {
          // A question is answered by voting its submit (allow_once) option with
          // the answers attached — the same wire shape AskUserQuestion uses.
          // Voting with no optionId sends a 'cancelled' outcome, which discards
          // the answers and cancels the question, so require the submit option.
          // 質問（AskUserQuestion）への回答は、回答内容を添えて送信用（allow_once）の選択肢に
          // 投票することで行う（AskUserQuestion と同じ通信形式）。optionId なしで投票すると
          // 'cancelled' 結果になり回答が捨てられて質問が取り消されるため、送信用選択肢を必須とする。
          const permission = factsRef.current.pendingQuestions.find(
            (candidate) => candidate.id === requestId,
          )?.request;
          const submitOptionId = permission?.options.find(
            (option) => option.kind === 'allow_once',
          )?.id;
          if (!submitOptionId) return 'rejected';
          // The daemon keys answers by the question's decimal index (the shape
          // AskUserQuestion.buildResult emits); an id-shaped key would be
          // silently discarded while the vote still succeeds, so validate each
          // questionId against the question count instead.
          // daemon は回答を質問の 10 進インデックスをキーとして扱う（AskUserQuestion.buildResult が
          // 出力する形）。ID 形式のキーだと投票自体は成功しても回答が黙って捨てられるので、
          // 各 questionId が質問数の範囲内の整数であることを検証する。
          const questions = permission?.rawInput?.questions;
          const questionCount = Array.isArray(questions) ? questions.length : 0;
          const record: Record<string, string> = {};
          for (const answer of answers) {
            const index = Number(answer.questionId);
            if (
              !Number.isInteger(index) ||
              index < 0 ||
              index >= questionCount
            ) {
              return 'rejected';
            }
            record[String(index)] = answer.value;
          }
          answeredRef.current.add(requestId);
          try {
            const applied = await actionsRef.current.submitPermission(
              requestId,
              submitOptionId,
              record,
            );
            if (!applied) answeredRef.current.delete(requestId);
            return applied ? 'accepted' : 'rejected';
          } catch {
            answeredRef.current.delete(requestId);
            return 'unknown';
          }
        },
        // 【補足】以下 3 つはコントローラーがリスナーを登録する口。戻り値は解除関数。
        subscribePromptSettlement(listener) {
          promptListenerRef.current = listener;
          return () => {
            promptListenerRef.current = undefined;
          };
        },
        subscribeDecisionSettlement(listener) {
          decisionListenerRef.current = listener;
          return () => {
            decisionListenerRef.current = undefined;
          };
        },
        subscribeApprovalCurrency(listener) {
          currencyListenerRef.current = listener;
          return () => {
            currencyListenerRef.current = undefined;
          };
        },
      }),
    };
  }

  // 【補足】プロンプト終了イベントの処理。
  // 1. 送信の await 中の集合すべてに promptId を記録（submitPrompt 側で live キュー投入を抑止）。
  // 2. 該当セッションの live キューから promptId を除去し、空になったらエントリごと削除。
  // 3. 現在のコントローラーのセッション宛て（または sessionId 無し）ならリスナーへ通知。
  // 依存配列が空なので参照は常に同一（ref 経由で最新状態を読む）。
  const onPromptSettled = useCallback((event: DaemonPromptSettledEvent) => {
    for (const settled of pendingSubmitSettledRef.current) {
      settled.add(event.promptId);
    }
    // Remove the settled prompt from its owning session's live queue
    // (matching event.sessionId when present, or scanning all queues when a
    // test fixture omits event.sessionId).
    // 終了したプロンプトを、それを所有するセッションの live キューから取り除く
    // （event.sessionId があればそれに一致するものを、テストの fixture で省略されている
    // 場合はすべてのキューを走査する）。
    const targetSessions = event.sessionId
      ? [event.sessionId]
      : [...livePromptsBySessionRef.current.keys()];
    for (const sid of targetSessions) {
      const queue = livePromptsBySessionRef.current.get(sid);
      if (!queue) continue;
      const index = queue.indexOf(event.promptId);
      if (index !== -1) queue.splice(index, 1);
      if (queue.length === 0) livePromptsBySessionRef.current.delete(sid);
    }
    if (
      !event.sessionId ||
      event.sessionId === controllerRef.current?.sessionId
    ) {
      promptListenerRef.current?.({
        promptId: event.promptId,
        outcome: event.outcome,
      });
    }
  }, []);

  // 【補足】保留中の権限要求（承認 + 質問）の集合が変わったら、前回との差分と回答済み集合から
  // 「有効性（currency）」と「決着（decision）」のシグナルを導出し、各リスナーへ通知する。
  useEffect(() => {
    const nextPending = new Set<string>([
      ...factsRef.current.pendingApprovals.map((approval) => approval.id),
      ...factsRef.current.pendingQuestions.map((question) => question.id),
    ]);
    const signals = derivePermissionSignals(
      prevPendingRef.current,
      nextPending,
      answeredRef.current,
    );
    prevPendingRef.current = nextPending;
    answeredRef.current = new Set(signals.answered);
    for (const [requestId, live] of signals.currency) {
      currencyListenerRef.current?.(requestId, live);
    }
    for (const decision of signals.decisions) {
      decisionListenerRef.current?.(decision);
    }
    // Keyed on both the content signature and sessionId: an unchanged pending
    // set within one session does not re-run the derivation, while a session
    // switch (which resets prevPendingRef) always seeds the new session's
    // pending set even if both sessions happen to share a signature.
    // 内容シグネチャと sessionId の両方をキーにする。同一セッション内で保留集合が
    // 変わらなければ導出を再実行しない一方、セッション切り替え（prevPendingRef をリセットする）
    // では、たまたま両セッションのシグネチャが同じでも必ず新セッションの保留集合を初期登録する。
  }, [pendingSignature, sessionId]);

  return {
    controller: controllerRef.current.controller,
    onPromptSettled,
  };
}

/**
 * Binds caller-owned daemon session state (already read from
 * `DaemonSessionProvider` / `daemon-react-sdk` and frame-throttled transcript
 * hooks) to {@link SessionChatController} without re-projecting messages or
 * requiring a second context subscription stack.
 *
 * 日本語
 * 呼び出し側が所有する daemon セッション状態（すでに `DaemonSessionProvider` /
 * `daemon-react-sdk` やフレーム単位で間引かれたトランスクリプトフックから読み出したもの）を、
 * メッセージを再変換したり 2 つ目のコンテキスト購読スタックを必要としたりせずに
 * {@link SessionChatController} へ結び付ける。
 * 【補足】App.tsx（メイン画面）と components/ChatPane.tsx（分割ペイン）から呼ばれる。
 * プロバイダーが無い環境でも動くよう、Optional 版の購読フックを使う。
 */
export function useDaemonChatControllerFromState(
  options: DaemonChatControllerFromStateOptions,
): SessionChatController {
  const { controller, onPromptSettled } = useDaemonChatControllerCore(options);
  useOptionalDaemonPromptSettled(onPromptSettled);
  return controller;
}

/**
 * Binds the daemon session provider to the backend-neutral chat controller
 * (slice 2d). It constructs {@link createDaemonChatController} once per session
 * and feeds it live provider facts, wiring the intent transports to the session
 * actions and deriving the two evidence channels the provider does not expose
 * explicitly: prompt settlement comes from the terminal-event subscription, and
 * approval currency / decision settlement are derived from the pending-permission
 * set (see {@link derivePermissionSignals}).
 *
 * The optional capability-gated sub-controllers (model / approval-mode / context
 * usage / session ops) are not bound yet; their regions stay hidden until a later
 * increment wires them, so this binding is additive and renders nothing on its own.
 *
 * 日本語
 * daemon セッションプロバイダーを、バックエンド非依存のチャットコントローラーに結び付ける
 * （slice 2d）。{@link createDaemonChatController} をセッションごとに 1 回生成し、プロバイダーの
 * 最新の事実を供給する。意図（intent）の送出経路をセッションのアクションへ接続し、プロバイダーが
 * 明示的には公開していない 2 つの根拠チャネルを導出する。プロンプトの終了は終端イベントの購読から
 * 得て、承認の有効性（currency）と決着（decision settlement）は保留中の権限集合から導出する
 * （{@link derivePermissionSignals} 参照）。
 *
 * 機能ゲート付きの任意サブコントローラー（モデル / 承認モード / コンテキスト使用量 /
 * セッション操作）はまだ結び付けていない。それらの領域は後続の段階で接続されるまで非表示のままなので、
 * この結び付けは追加的で、単独では何も描画しない。
 * 【補足】現時点でこのフックを直接呼ぶ本番コードは見当たらない（テストから利用）【推測】。
 */
export function useDaemonChatController(): SessionChatController {
  const { t } = useI18n();
  const connection = useDaemonConnection();
  const actions = useDaemonActions();
  const blocks = useDaemonTranscriptBlocks();
  const pendingPermissions = useDaemonPendingPermissions();
  const transcriptHistory = useDaemonTranscriptHistory();
  const messages = useMessagesFromBlocks(t, blocks);

  const pendingSplitRef = useRef<{
    signature: string;
    pendingApprovals: readonly PendingApproval[];
    pendingQuestions: readonly PendingQuestion[];
  } | null>(null);
  // Questions are permission blocks too; split them from tool approvals the same
  // way the existing UI does, so a question is answered with answers rather than
  // routed through the approval lane as a bare vote. The provider re-runs its
  // uncached pending selector on every streaming delta, so `pendingPermissions`
  // arrives as a fresh array even when the pending content is unchanged. Key the
  // split on a content signature (request id + question/approval classification
  // + a cheap payload revision) cached in a ref, so the array identities — and
  // the derivation effect below — stay stable across those deltas. The signature
  // is content-derived, not id-derived: a re-emitted request under the same id
  // can change its classification or its title/options, and the revision term
  // (updatedAt + title + option ids) forces a re-extraction so the cached
  // render-ready request never goes stale. Classification and the revision use
  // cheap block-level reads rather than the full payload extraction, so a delta
  // does not re-serialize each payload.
  //
  // 日本語
  // 質問も権限ブロックの一種である。既存 UI と同じ方法でツール承認と分離し、質問が単なる投票として
  // 承認レーンに流れず、回答付きで答えられるようにする。プロバイダーはストリーミングの差分ごとに
  // キャッシュなしの保留セレクタを再実行するため、`pendingPermissions` は内容が同じでも毎回新しい
  // 配列として届く。そこで、分割結果を内容シグネチャ（リクエスト ID + 質問/承認の分類 + 安価な
  // ペイロードのリビジョン）をキーとして ref にキャッシュし、配列の同一性と下の導出 effect を
  // 差分間で安定させる。シグネチャは ID ではなく内容から導出する。同じ ID で再送されたリクエストは
  // 分類やタイトル/選択肢が変わり得るため、リビジョン項（updatedAt + タイトル + 選択肢 ID）で
  // 再抽出を強制し、キャッシュ済みの描画用リクエストが古くならないようにする。分類とリビジョンは
  // ペイロード全体の抽出ではなくブロック単位の安価な読み取りなので、差分ごとに各ペイロードを
  // 再シリアライズすることはない。
  const classifiedPending = pendingPermissions.map((permission) => ({
    block: permission,
    id: permission.requestId,
    isQuestion: isAskUserPermissionBlock(permission),
  }));
  const pendingSignature = classifiedPending
    .map(
      ({ block, id, isQuestion }) =>
        `${id}:${isQuestion ? 'q' : 'a'}:${pendingPermissionRevision(block)}`,
    )
    .join('|');
  let pendingSplit = pendingSplitRef.current;
  if (!pendingSplit || pendingSplit.signature !== pendingSignature) {
    const approvals: PendingApproval[] = [];
    const questions: PendingQuestion[] = [];
    for (const { block, id, isQuestion } of classifiedPending) {
      // The render-ready request is extracted only on a content change (the
      // signature cache), not per streaming delta. Pending blocks are unresolved
      // by the selector, so the extraction yields a request.
      // 描画用リクエストの抽出は内容が変わったとき（シグネチャのキャッシュ）だけ行い、
      // ストリーミング差分ごとには行わない。保留ブロックはセレクタにより未解決なので、
      // 抽出は必ずリクエストを返す。
      const request = extractPendingPermission([block]);
      if (!request) continue;
      if (isQuestion) questions.push({ id, request });
      else approvals.push({ id, status: 'pending', request });
    }
    pendingSplit = {
      signature: pendingSignature,
      pendingApprovals: approvals,
      pendingQuestions: questions,
    };
    pendingSplitRef.current = pendingSplit;
  }
  const { pendingApprovals, pendingQuestions } = pendingSplit;

  const { controller, onPromptSettled } = useDaemonChatControllerCore({
    connection,
    actions,
    transcriptHistory,
    messages,
    pendingApprovals,
    pendingQuestions,
    pendingSignature,
  });
  useDaemonPromptSettled(onPromptSettled);
  return controller;
}
