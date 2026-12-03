// 【補足】このファイルの役割: daemon バックエンド用のチャットコントローラー
// （SessionChatController）を組み立てる。UI は ../chat-core/contract.ts で定義された
// バックエンド非依存のインターフェースだけを見ており、このファイルが daemon 固有の
// 事実（transcript、保留中の承認など）と操作（送信・中断・承認回答）をそこへ橋渡しする。
// - 呼び出し元: ./useDaemonChatController.ts（React フック）が createDaemonChatController()
//   に依存オブジェクト（deps）を渡して生成する。
// - 意図のライフサイクル（受理と確立の分離）は ./chat-intents.ts のエンジンに委譲し、
//   このファイルは「daemon のイベント（promptId / requestId）」と「送信した試行
//   （operationId）」を正しく対応付ける部分を担う。
import type { Message } from '../adapters/types.js';
import type {
  Admission,
  ApprovalSelectionController,
  ChatCapabilities,
  ChatOperation,
  ChatPhase,
  ChatStatusFacts,
  ComposerSubmit,
  ContextUsageController,
  IntentKind,
  IntentResult,
  IntentTarget,
  ModelSelectionController,
  PendingApproval,
  PendingQuestion,
  QuestionAnswer,
  SessionChatController,
  SessionOpsController,
} from '../chat-core/contract.js';
import {
  isTerminalOperation,
  type OutcomeWitness,
} from '../chat-core/intent.js';
import {
  createDaemonChatIntents,
  type DaemonChatIntents,
} from './chat-intents.js';

/**
 * A terminal prompt event from the daemon, reduced to the prompt it settles
 * and whether that turn completed, was cancelled, or failed. The adapter binds
 * it to the dispatched attempt by `promptId`, never by the visible
 * session/turn target.
 *
 * 日本語
 * daemon から届いたプロンプトの終了イベントを、どのプロンプトが終わったかと、そのターンが
 * 完了・取り消し・失敗のどれだったかに縮約したもの。アダプターはこれを、画面上の
 * セッション/ターンではなく `promptId` によって送信済みの試行に結び付ける。
 */
export interface DaemonPromptSettlement {
  readonly promptId: string;
  readonly outcome: 'completed' | 'cancelled' | 'failed';
}

/**
 * Evidence that an approval/question decision was applied to the request it
 * names. `applied` is false when the decision could not be applied; the
 * adapter still terminalizes the attempt but never certifies it. The daemon
 * decision event names only the request (no attempt/option discriminator), so
 * correlation is request-level: the request's single active attempt.
 *
 * 日本語
 * 承認/質問への決定が、指定された要求に適用されたことの証拠。決定を適用できなかった場合
 * `applied` は false になる。その場合もアダプターは試行を終了させるが、確立扱いにはしない。
 * daemon の決定イベントは要求だけを示す（試行や選択肢の区別はない）ので、対応付けは
 * 要求単位、つまりその要求の唯一のアクティブな試行に対して行う。
 */
export interface DaemonDecisionSettlement {
  readonly requestId: string;
  readonly applied: boolean;
}

/**
 * The provider facts and actions the controller assembles. Everything is
 * injected so the assembly is testable without mounting the session provider;
 * the binding hook backs the fact fields with live provider state. Fact fields
 * are read on each access, so a deps object with getter-backed fields stays
 * current across renders.
 *
 * 日本語
 * コントローラーが組み立てに使う、プロバイダー由来の事実（facts）と操作（actions）。
 * すべて注入されるので、セッションプロバイダーをマウントせずにテストできる。実行時は
 * バインド用フックが事実フィールドを生きたプロバイダー状態で裏付ける。事実フィールドは
 * アクセスのたびに読まれるので、getter で実装された deps オブジェクトなら再レンダー間でも
 * 最新の値を返し続ける。
 */
export interface DaemonChatControllerDeps {
  readonly sessionId: string;
  readonly storageKey: string;

  // Pass-through transcript facts.
  // （訳）そのまま中継する transcript（会話履歴）の事実。
  readonly messages: readonly Message[];
  readonly transcriptState: 'loading' | 'ready' | 'error';
  readonly hasOlderHistory?: boolean;
  readonly loadingOlderHistory?: boolean;
  readonly historyCapacityReached?: boolean;
  readonly historyPaginationError?: boolean;
  loadOlder?(options?: { force?: boolean }): Promise<void>;

  // Pass-through status and capability facts.
  // （訳）そのまま中継するステータスと機能（capability）の事実。
  readonly statusFacts: ChatStatusFacts;
  readonly capabilities: ChatCapabilities;

  // Capability-gated sub-controllers assembled from the provider's existing
  // hooks; absent when the backend lacks support.
  // （訳）プロバイダーの既存フックから組み立てた、機能に応じて有無が決まるサブコントローラー。
  // バックエンドが未対応なら undefined。
  readonly modelSelection?: ModelSelectionController;
  readonly approvalSelection?: ApprovalSelectionController;
  readonly contextUsage?: ContextUsageController;
  readonly sessionOps?: SessionOpsController;

  // Normalized pending items.
  // （訳）正規化された保留中の項目（承認待ち・質問待ち）。
  readonly pendingApprovals: readonly PendingApproval[];
  readonly pendingQuestions: readonly PendingQuestion[];

  // Intent transports. Each resolves to an admission only; the resolution is
  // never evidence that the effect is established. `submitPrompt` reports the
  // daemon's prompt id at admission so settlement evidence can be bound to the
  // dispatched attempt.
  //
  // 日本語
  // 意図のトランスポート。いずれも「受理」だけを返し、その解決は効果が確立した証拠には
  // ならない。`submitPrompt` は受理時に daemon のプロンプト id を onAdmitted で報告するので、
  // 決着の証拠を送信済みの試行に結び付けられる。
  submitPrompt(
    input: ComposerSubmit,
    onAdmitted: (promptId: string) => void,
  ): Promise<Admission>;
  cancelPrompt(): Promise<Admission>;
  submitPermission(requestId: string, optionId: string): Promise<Admission>;
  submitQuestionAnswers(
    requestId: string,
    answers: readonly QuestionAnswer[],
  ): Promise<Admission>;

  // Authoritative outcome evidence.
  // （訳）権威ある結果の証拠（購読関数。戻り値は購読解除関数）。
  subscribePromptSettlement(
    listener: (event: DaemonPromptSettlement) => void,
  ): () => void;
  subscribeDecisionSettlement(
    listener: (event: DaemonDecisionSettlement) => void,
  ): () => void;
  // Currency of approval requests: live when a request arrives, not-live only
  // when it is superseded or cancelled — never merely because it was answered.
  // The subscription must replay the current live set to a new listener at
  // subscribe time; alternatively (or additionally) the binding hook seeds the
  // requests already live at construction via liveApprovalRequestIds, so a
  // request that arrived before the controller mounted is not read as
  // superseded. Seed ids are the live (not-superseded) requests, not merely the
  // members of pendingApprovals (superseded approvals stay listed until
  // confirmed).
  //
  // 日本語
  // 承認要求の有効性（currency）: 要求が届いたら live、置き換えまたは取り消しのときだけ
  // not-live になる（回答されただけでは not-live にならない）。購読は、新しいリスナーに
  // 購読時点の live 集合を再送しなければならない。代わりに（または併せて）バインド用フックが
  // 生成時点で live な要求を liveApprovalRequestIds で初期投入するので、コントローラーの
  // マウント前に届いた要求が置き換え済みと誤読されることはない。初期投入する id は live な
  // （置き換えられていない）要求であり、pendingApprovals の要素そのものではない
  // （置き換えられた承認も確認されるまでは一覧に残るため）。
  subscribeApprovalCurrency(
    listener: (requestId: string, live: boolean) => void,
  ): () => void;
  readonly liveApprovalRequestIds?: readonly string[];
  // Live prompt ids already admitted for this session before this controller
  // instance was constructed (for example across a durable A -> B -> A session
  // switch round-trip), in FIFO admission order. Deduped on seed so a settled
  // prompt can never latch as the queue head.
  //
  // 日本語
  // このコントローラーのインスタンス生成前に、このセッションで既に受理されている生きた
  // プロンプト id（例: セッション A → B → A と往復した場合）。受理順（FIFO）で並ぶ。
  // 初期投入時に重複除去するので、決着済みのプロンプトがキューの先頭に居座ることはない。
  readonly livePromptIds?: readonly string[];

  // The phase to report when no operation holds it open. The binding hook
  // populates it from the session's settled state (e.g. a failed session).
  // （訳）どの操作もフェーズを保持していないときに報告するフェーズ。バインド用フックが
  // セッションの決着状態（例: 失敗したセッション）から設定する。
  readonly settledPhase?: 'idle' | 'failed';

  // True while the host observes an active streaming/responding turn (for
  // example when reopening onto an already-admitted turn or submitting via a
  // host-owned slash/queue pipeline). Prioritized below an active cancel.
  //
  // 日本語
  // ホストがストリーミング/応答中のターンを観測している間 true（例: 既に受理済みのターンへ
  // 再接続したとき、ホスト側のスラッシュコマンド/キュー経由で送信したとき）。
  // 優先度はアクティブな cancel より下。
  readonly responding?: boolean;

  // When aborted, the evidence subscriptions are released. The binding hook
  // ties this to the controller's mounted lifetime.
  // （訳）中断されると証拠の購読が解除される。バインド用フックはこれをコントローラーの
  // マウント期間に結び付ける。
  readonly signal?: AbortSignal;
}

// A turn's terminal outcome projects differently per bound operation kind: a
// cancel is established only by a 'cancelled' turn (a turn that completed on
// its own proves the cancel did not take effect), while a submit is settled by
// any terminal outcome and failed only by a failed turn.
//
// 日本語
// ターンの終了結果は、結び付いた操作の種類によって解釈が異なる: cancel は 'cancelled' で
// 終わったターンによってのみ確立する（自然に完了したターンは中断が効かなかった証拠）。
// 一方 submit はどんな終了結果でも決着し、失敗するのはターンが失敗した場合だけ。
function witnessForKind(
  kind: IntentKind,
  outcome: DaemonPromptSettlement['outcome'],
): OutcomeWitness {
  if (kind === 'cancel') return outcome === 'cancelled' ? 'settled' : 'failed';
  return outcome === 'failed' ? 'failed' : 'settled';
}

/**
 * The daemon adapter's controller assembly (slice 2c). It wraps the injected
 * provider facts and actions into the backend-neutral {@link
 * SessionChatController}, wiring the slice-2b intent engine so admission stays
 * separate from establishment. Its new logic is the correlation between a
 * dispatched attempt and the backend identity its evidence names: settlement
 * elevates only the attempt bound to the event's `promptId`/`requestId`, so a
 * late event for a finished attempt cannot establish a retry on the same
 * visible target. Transcript and sub-controller facts are passed through from
 * the provider, not re-derived here.
 *
 * 日本語
 * daemon アダプターのコントローラー組み立て（slice 2c）。注入されたプロバイダーの事実と操作を
 * バックエンド非依存の {@link SessionChatController} に包み、slice 2b の意図エンジンを配線して
 * 受理と確立を分離したまま保つ。新しいロジックは、送信した試行と、その証拠が示す
 * バックエンド識別子との対応付けである: 決着はイベントの `promptId`/`requestId` に結び付いた
 * 試行だけを格上げするので、終わった試行への遅延イベントが、同じ表示対象への再試行を
 * 確立させることはない。transcript とサブコントローラーの事実はプロバイダーから中継するだけで、
 * ここで導出し直すことはない。
 */
export function createDaemonChatController(
  deps: DaemonChatControllerDeps,
): SessionChatController {
  const intents: DaemonChatIntents = createDaemonChatIntents();
  // 【補足】ホスト起点のターン（このコントローラー外で送信されたもの）に対する cancel が
  // 送信中の件数。0 より大きい間は phase を 'cancelling' として報告する。
  let hostCancelInFlight = 0;

  // promptId -> the attempts it settles. A turn's terminal event closes both
  // the submit that started it and any cancel that targeted it.
  // （訳）promptId → それが決着させる試行（operationId）の集合。ターンの終了イベントは、
  // そのターンを開始した submit と、そのターンを狙った cancel の両方を閉じる。
  const operationsByPromptId = new Map<string, Set<string>>();
  // A prompt has exactly one terminal event; retain its raw outcome so an
  // attempt bound after the event arrived still settles, projected per kind.
  // （訳）プロンプトの終了イベントはちょうど 1 回。生の結果を保持しておき、イベント到着後に
  // 結び付いた試行でも、種類ごとに解釈して決着できるようにする。
  const terminalPromptOutcome = new Map<
    string,
    DaemonPromptSettlement['outcome']
  >();
  // The live turns in admission order (the daemon's FIFO). A cancel targets the
  // head — the active prompt — never the newest admitted id. A prompt leaves
  // the queue when its terminal event arrives or its submit is rejected.
  //
  // 日本語
  // 受理順（daemon の FIFO）に並んだ生きたターン。cancel は先頭（実行中のプロンプト）を狙い、
  // 最も新しく受理された id は狙わない。プロンプトは終了イベントが届くか、submit が
  // 拒否されたときにキューから外れる。
  const livePromptQueue: string[] = [];
  if (deps.livePromptIds) {
    for (const id of deps.livePromptIds) {
      if (id && !livePromptQueue.includes(id)) {
        livePromptQueue.push(id);
      }
    }
  }
  // Submit dispatches that have not bound or resolved yet; while any is
  // outstanding a terminal event may belong to it even though onAdmitted has
  // not run, so prompt witnesses are not pruned as orphans. Prompt ids are
  // daemon-unique per turn, so a retained orphan cannot match a later attempt.
  //
  // 日本語
  // まだ結び付けも解決もされていない submit 送信の件数。1 件でも残っている間は、onAdmitted が
  // 呼ばれていなくても終了イベントがその送信のものである可能性があるため、プロンプトの証拠を
  // 孤児として刈り取らない。プロンプト id は daemon がターンごとに一意に振るので、
  // 保持された孤児が後の試行と一致することはない。
  let pendingSubmitBinds = 0;
  // Refcount of cancels dispatched but not yet bound per prompt; the terminal
  // witness (and a rejected-prompt tombstone) must survive until the last one
  // binds. A Set would let the first resolver release it while another waits.
  //
  // 日本語
  // プロンプトごとの「送信済みだがまだ結び付いていない cancel」の参照カウント。終了の証拠
  // （および拒否されたプロンプトの墓標 tombstone）は最後の cancel が結び付くまで残す必要がある。
  // Set だと、別の cancel が待っている間に最初に解決したものが解放してしまう。
  const pendingCancelBinds = new Map<string, number>();
  // Prompts whose submit was rejected: no turn ran, so a cancel targeting one
  // takes the failed terminal exit instead of binding a never-settling row.
  // （訳）submit が拒否されたプロンプト: ターンは実行されていないので、それを狙う cancel は
  // 決着しない行を結び付ける代わりに、failed として終了させる。
  const rejectedPromptIds = new Set<string>();
  // Decision requests dispatched but not yet resolved; a second dispatch while
  // one is live (bound or in flight) is refused.
  // （訳）送信済みだが未解決の決定要求。ある要求が生きている（結び付き済みまたは送信中）間に
  // 同じ要求へ 2 回目を送信しようとすると拒否する（二重回答の防止）。
  const inFlightRequestIds = new Set<string>();

  const cancelBindsPending = (promptId: string): boolean =>
    (pendingCancelBinds.get(promptId) ?? 0) > 0;

  const removeFromQueue = (promptId: string): void => {
    const index = livePromptQueue.indexOf(promptId);
    if (index !== -1) livePromptQueue.splice(index, 1);
  };

  const kindOfOperation = (operationId: string): IntentKind | undefined =>
    intents.operations.find((op) => op.id === operationId)?.kind;

  const hasLiveDecision = (requestId: string): boolean =>
    intents.operations.some(
      (op) =>
        (op.kind === 'approval' || op.kind === 'question') &&
        op.target.requestId === requestId &&
        !isTerminalOperation(op.state),
    );

  // A prompt's witness is still needed while a dispatch that will apply it is
  // outstanding, independent of whether its rows survive presentation retention.
  // （訳）プロンプトの証拠は、それを適用する送信がまだ残っている間は必要。表示用の保持ルールで
  // 行が残っているかどうかとは無関係。
  const promptWitnessNeeded = (promptId: string): boolean =>
    cancelBindsPending(promptId) || pendingSubmitBinds > 0;

  // 【補足】対応付けテーブルの掃除。意図エンジン側で保持されなくなった操作の id を外し、
  // 誰も参照しなくなった終了結果や拒否記録を削除して、メモリが際限なく増えるのを防ぐ。
  const pruneCorrelation = (): void => {
    const retained = new Set(intents.operations.map((op) => op.id));
    for (const [promptId, ids] of operationsByPromptId) {
      for (const id of ids) if (!retained.has(id)) ids.delete(id);
      if (ids.size === 0) operationsByPromptId.delete(promptId);
    }
    for (const promptId of terminalPromptOutcome.keys()) {
      if (
        !operationsByPromptId.has(promptId) &&
        !promptWitnessNeeded(promptId)
      ) {
        terminalPromptOutcome.delete(promptId);
      }
    }
    for (const promptId of rejectedPromptIds) {
      if (!cancelBindsPending(promptId)) rejectedPromptIds.delete(promptId);
    }
  };

  // 【補足】promptId と operationId を結び付ける。既に終了結果が届いていれば即座に決着させる。
  const bindPromptOperation = (
    promptId: string,
    operationId: string,
    kind: IntentKind,
  ): IntentResult | undefined => {
    let ids = operationsByPromptId.get(promptId);
    if (!ids) {
      ids = new Set();
      operationsByPromptId.set(promptId, ids);
    }
    ids.add(operationId);
    const outcome = terminalPromptOutcome.get(promptId);
    // Evidence that arrived while the POST was in flight is applied here, once
    // the attempt can be named; return its result so the intent reports the
    // outcome it actually reached, not the pre-evidence dispatch snapshot.
    //
    // 日本語
    // POST 送信中に届いた証拠は、試行を名指しできるようになったここで適用する。その結果を返す
    // ことで、意図は証拠適用前の送信時スナップショットではなく、実際に到達した結果を報告する。
    const settled =
      outcome !== undefined
        ? intents.settle(operationId, witnessForKind(kind, outcome))
        : undefined;
    pruneCorrelation();
    return settled;
  };

  // 【補足】ターン終了イベントの購読。結果を記録し、キューから外し、結び付いた全試行を決着させる。
  const unsubscribePromptSettlement = deps.subscribePromptSettlement(
    (event) => {
      terminalPromptOutcome.set(event.promptId, event.outcome);
      // The turn ended; it is no longer a live cancel target.
      // （訳）ターンが終わったので、もう cancel の対象ではない。
      removeFromQueue(event.promptId);
      const ids = operationsByPromptId.get(event.promptId);
      if (ids) {
        for (const operationId of ids) {
          const kind = kindOfOperation(operationId);
          if (kind) {
            intents.settle(operationId, witnessForKind(kind, event.outcome));
          }
        }
      }
      pruneCorrelation();
    },
  );

  const unsubscribeDecisionSettlement = deps.subscribeDecisionSettlement(
    (event) => {
      const witness: OutcomeWitness = event.applied ? 'settled' : 'failed';
      // The engine routes to the request's active attempt and freezes currency
      // now, even while that attempt's POST is in flight; no raw witness is
      // buffered here, so a rejected or retried dispatch cannot inherit it.
      //
      // 日本語
      // エンジンが要求のアクティブな試行へ振り分け、その試行の POST が送信中でも今この時点で
      // 有効性を確定させる。ここでは生の証拠をバッファしないので、拒否された送信や再試行が
      // それを引き継ぐことはない。
      intents.settleDecisionRequest(event.requestId, witness);
      pruneCorrelation();
    },
  );

  const unsubscribeApprovalCurrency = deps.subscribeApprovalCurrency(
    (requestId, live) => intents.setApprovalRequestLive(requestId, live),
  );

  // Seed requests already live at construction (e.g. a permission outstanding
  // across a reload), so they are not read as superseded before any currency
  // event is delivered.
  // （訳）生成時点で既に live な要求（例: リロードをまたいで残っている権限要求）を初期投入し、
  // 有効性イベントが届く前に置き換え済みと誤読されないようにする。
  for (const requestId of deps.liveApprovalRequestIds ?? []) {
    intents.setApprovalRequestLive(requestId, true);
  }

  const releaseSubscriptions = (): void => {
    unsubscribePromptSettlement();
    unsubscribeDecisionSettlement();
    unsubscribeApprovalCurrency();
  };
  if (deps.signal?.aborted) {
    // An already-aborted signal never fires its abort listener (e.g. a
    // StrictMode mount after a memoised controller's cleanup ran), so release
    // synchronously instead of leaking the listeners for the provider's life.
    //
    // 日本語
    // 既に中断済みのシグナルは abort リスナーを発火しない（例: メモ化されたコントローラーの
    // クリーンアップが走った後の StrictMode の再マウント）。そのため、プロバイダーの寿命の間
    // リスナーをリークさせないよう、同期的に解除する。
    releaseSubscriptions();
  } else {
    deps.signal?.addEventListener('abort', releaseSubscriptions, {
      once: true,
    });
  }

  const target = (extra?: Partial<IntentTarget>): IntentTarget => ({
    sessionId: deps.sessionId,
    ...extra,
  });

  // 【補足】返すオブジェクトの多くは getter で、アクセスのたびに deps から最新値を読む。
  // activeTurnId はキュー先頭（実行中のターン）。
  return {
    kind: 'daemon',
    get sessionId() {
      return deps.sessionId;
    },
    get storageKey() {
      return deps.storageKey;
    },
    get activeTurnId(): string | undefined {
      return livePromptQueue[0];
    },
    get operations(): readonly ChatOperation[] {
      return intents.operations;
    },
    get messages() {
      return deps.messages;
    },
    get transcriptState() {
      return deps.transcriptState;
    },
    get hasOlderHistory() {
      return deps.hasOlderHistory;
    },
    get loadingOlderHistory() {
      return deps.loadingOlderHistory;
    },
    get historyCapacityReached() {
      return deps.historyCapacityReached;
    },
    get historyPaginationError() {
      return deps.historyPaginationError;
    },
    loadOlder: deps.loadOlder?.bind(deps),
    // 【補足】フェーズの優先順位: ホスト cancel 送信中 > エンジン由来の cancelling >
    // ホストが応答中（running）> エンジンが導出したフェーズ（submitting/running/idle/failed）。
    get phase(): ChatPhase {
      if (hostCancelInFlight > 0) return 'cancelling';
      const derived = intents.phase(deps.settledPhase ?? 'idle');
      if (derived === 'cancelling') return 'cancelling';
      if (deps.responding) return 'running';
      return derived;
    },
    get pendingApprovals() {
      return deps.pendingApprovals;
    },
    get pendingQuestions() {
      return deps.pendingQuestions;
    },
    get modelSelection() {
      return deps.modelSelection;
    },
    get approvalSelection() {
      return deps.approvalSelection;
    },
    get contextUsage() {
      return deps.contextUsage;
    },
    get sessionOps() {
      return deps.sessionOps;
    },
    get statusFacts() {
      return deps.statusFacts;
    },
    get capabilities() {
      return deps.capabilities;
    },
    // 【補足】プロンプト送信。手順:
    //   1. pendingSubmitBinds を増やし、送信中は証拠を刈り取らないようにする
    //   2. エンジンの dispatch で POST。受理時の onAdmitted で promptId をキューへ追加
    //   3. rejected なら、キューから外し拒否記録を付け、既に結び付いた cancel を failed にする
    //   4. accepted 以外（unknown）なら submit 行を放棄（abandon）する
    //   5. accepted なら promptId と operationId を結び付け、届き済みの結果があれば反映する
    async submit(input: ComposerSubmit): Promise<IntentResult> {
      pendingSubmitBinds++;
      let promptId: string | undefined;
      const { operationId, result } = await intents.dispatch(
        'submit',
        target(),
        () =>
          deps.submitPrompt(input, (id) => {
            promptId = id;
            // A terminal event already arrived: the turn is over, so it is not
            // a live cancel target. Dedupe against seeded ids so one terminal
            // settlement always clears the queue entry.
            //
            // 日本語
            // 既に終了イベントが届いていれば、ターンは終わっているので cancel の対象にしない。
            // 初期投入された id とも重複除去するので、1 回の終了イベントで必ずキューから消える。
            if (!terminalPromptOutcome.has(id) && !livePromptQueue.includes(id))
              livePromptQueue.push(id);
          }),
      );
      pendingSubmitBinds--;
      if (result.admission === 'rejected') {
        if (promptId !== undefined) {
          removeFromQueue(promptId);
          rejectedPromptIds.add(promptId);
          // A cancel already bound to this prompt can never settle: no turn
          // ran. Terminalize it so the phase does not latch.
          // （訳）このプロンプトに結び付いた cancel は決して決着しない（ターンが実行されていない）。
          // フェーズが固まらないよう終了させる。
          const ids = operationsByPromptId.get(promptId);
          if (ids) for (const id of ids) intents.settle(id, 'failed');
        }
        pruneCorrelation();
        return result;
      }
      if (result.admission !== 'accepted') {
        // A thrown transport leaves the client's admission unknown. If
        // onAdmitted already reported a prompt id the daemon confirmed the
        // turn, so keep it as a live cancel target and let its terminal event
        // settle any bound cancel; only the submit row (whose admission the
        // client cannot confirm) takes the abandon exit. A prompt never
        // admitted has nothing to keep.
        //
        // 日本語
        // トランスポートが例外を投げると、クライアント側からは受理が不明になる。onAdmitted が
        // 既にプロンプト id を報告していれば daemon はターンを確認済みなので、それは cancel の
        // 対象として残し、結び付いた cancel はその終了イベントで決着させる。放棄の出口を取るのは
        // （受理をクライアントが確認できない）submit 行だけ。一度も受理されなかったプロンプトなら
        // 残すものはない。
        intents.abandon(operationId);
        pruneCorrelation();
        return result;
      }
      let settled: IntentResult | undefined;
      if (promptId !== undefined) {
        settled = bindPromptOperation(promptId, operationId, 'submit');
      }
      return settled ?? result;
    },
    async cancel(): Promise<IntentResult> {
      // Resolve the target at dispatch time: the active (FIFO-head) live turn.
      // （訳）対象は送信時点で決める: 実行中（FIFO の先頭）の生きたターン。
      const cancelTarget = livePromptQueue[0];
      if (cancelTarget === undefined && deps.responding) {
        // Host-driven responding turn (submitted outside this controller):
        // surface `'cancelling'` while in flight without fabricating a failed
        // cancel operation row in `controller.operations`.
        //
        // 日本語
        // ホスト主導の応答中ターン（このコントローラー外で送信されたもの）: 送信中は
        // `'cancelling'` を表示するが、`controller.operations` に失敗した cancel 行を
        // でっち上げることはしない。
        hostCancelInFlight += 1;
        let admission: Admission;
        try {
          admission = await deps.cancelPrompt();
        } catch {
          admission = 'unknown';
        } finally {
          hostCancelInFlight -= 1;
        }
        return {
          admission,
          outcome: admission === 'accepted' ? 'unsettled' : 'failed',
          target: target(),
        };
      }
      if (cancelTarget !== undefined) {
        pendingCancelBinds.set(
          cancelTarget,
          (pendingCancelBinds.get(cancelTarget) ?? 0) + 1,
        );
      }
      const { operationId, result } = await intents.dispatch(
        'cancel',
        target(),
        () => deps.cancelPrompt(),
      );
      let out: IntentResult;
      if (result.admission === 'rejected') {
        out = result;
      } else if (result.admission !== 'accepted') {
        intents.abandon(operationId);
        out = result;
      } else if (
        cancelTarget === undefined ||
        rejectedPromptIds.has(cancelTarget)
      ) {
        // No live turn to cancel (empty queue, or the target's submit was
        // rejected): terminalize so the phase does not latch.
        // （訳）中断すべき生きたターンがない（キューが空、または対象の submit が拒否された）:
        // フェーズが固まらないよう終了させる。
        out = intents.settle(operationId, 'failed') ?? result;
      } else {
        out =
          bindPromptOperation(cancelTarget, operationId, 'cancel') ?? result;
      }
      if (cancelTarget !== undefined) {
        const remaining = (pendingCancelBinds.get(cancelTarget) ?? 1) - 1;
        if (remaining > 0) pendingCancelBinds.set(cancelTarget, remaining);
        else pendingCancelBinds.delete(cancelTarget);
      }
      pruneCorrelation();
      // Attach the dispatch-time cancel subject to the returned IntentResult so
      // callers can attribute a delayed stop failure to the turn it targeted
      // without expanding the per-session operation retention key.
      //
      // 日本語
      // 送信時点の cancel 対象を返り値の IntentResult に付け加え、呼び出し側が遅れて届いた
      // 停止失敗を、狙ったターンに帰属させられるようにする。セッションごとの操作保持キーは
      // 広げずに済む（記録済みの operation.target 自体には turnId を入れていない）。
      return cancelTarget !== undefined
        ? { ...out, target: { ...out.target, turnId: cancelTarget } }
        : out;
    },
    // 【補足】承認要求への回答。同じ要求への二重送信を拒否し、受理されなければ試行を放棄する。
    // 確立は subscribeDecisionSettlement 経由のイベントで行われる。
    async respondApproval(id: string, optionId: string): Promise<IntentResult> {
      if (hasLiveDecision(id) || inFlightRequestIds.has(id)) {
        return { admission: 'rejected', target: target({ requestId: id }) };
      }
      inFlightRequestIds.add(id);
      const { operationId, result } = await intents.dispatch(
        'approval',
        target({ requestId: id }),
        () => deps.submitPermission(id, optionId),
      );
      inFlightRequestIds.delete(id);
      if (result.admission !== 'accepted') {
        intents.abandon(operationId);
        return result;
      }
      return result;
    },
    // 【補足】質問への回答。流れは respondApproval と同じ。
    async respondQuestion(
      id: string,
      answers: readonly QuestionAnswer[],
    ): Promise<IntentResult> {
      if (hasLiveDecision(id) || inFlightRequestIds.has(id)) {
        return { admission: 'rejected', target: target({ requestId: id }) };
      }
      inFlightRequestIds.add(id);
      const { operationId, result } = await intents.dispatch(
        'question',
        target({ requestId: id }),
        () => deps.submitQuestionAnswers(id, answers),
      );
      inFlightRequestIds.delete(id);
      if (result.admission !== 'accepted') {
        intents.abandon(operationId);
        return result;
      }
      return result;
    },
  };
}
