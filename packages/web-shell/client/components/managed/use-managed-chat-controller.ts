import { useCallback, useEffect, useMemo, useReducer, useRef } from 'react';
import type { Message } from '../../adapters/types';
import { useI18n } from '../../i18n';
import type {
  ComposerSubmit,
  SessionChatController,
} from '../../chat-core/contract';
import { getComposerDraftStorageKey } from '../../hooks/useComposerCore.js';
import { managedCapabilitiesFromSummary } from './chat-capabilities';
import { createManagedChatController } from './chat-controller';
import type {
  ManagedOperationSettlement,
  ManagedTransportAdmission,
  ManagedTurnSettlement,
} from './chat-controller';
import type {
  ManagedAgentActionResponse,
  ManagedAgentOperationObserver,
  ManagedAgentOperationSettlement,
  ManagedAgentPendingAction,
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
} from './managed-agent-provider';
import { managedRequestId } from './managed-session-storage';
import { createManagedMessageProjector } from './managed-session-messages';
import { encodeManagedInput } from './managed-input';
import {
  isAuthFailure,
  isNonRetryableClientError,
} from './managed-request-error';
import {
  canonicalQuestionAnswers,
  questionResponseKey,
} from './managed-question-response';
import { useManagedActions } from './use-managed-actions';
import { useManagedSession } from './use-managed-session';
import {
  useManagedTurnCancel,
  type ManagedTurnCancelObserver,
} from './use-managed-turn-cancel';

// 【補足】このファイルの役割: Managed セッション用の各種フック（セッション購読・承認・ターン取消）を、
// チャット画面共通のインターフェース SessionChatController（chat-core/contract.ts）に束ねる（バインドする）。
// これにより ChatSurface などの共通 UI は、ローカル（デーモン）セッションか Managed セッションかを
// 意識せずに「プロンプト送信」「取消」「承認回答」などを呼び出せる。
// 公開フックは 2 つ:
// - useManagedChatController: 自前で useManagedSession / useManagedActions / useManagedTurnCancel を
//   マウントする単独版（主に use-managed-chat-controller.test.tsx で利用）
// - useManagedChatControllerFromState: ManagedSessionsPage.tsx がすでにマウントしている各フックの状態を
//   受け取ってバインドする版（SSE 接続やポーリングを重複させないため）
// 送信結果は ManagedTransportAdmission（accepted / rejected / unknown）で返し、
// 後から届く「確定（settlement）」イベントを chat-controller.ts 側の購読者へ転送する。

// 【補足】単独版フックの引数。
interface ManagedChatControllerOptions {
  readonly provider: ManagedAgentProvider;
  readonly clientId: string;
  readonly sessionId: string | undefined;
}

// 【補足】FromState 版の引数。各フックの戻り値の型を `ReturnType<typeof フック>` で取り出して
// 受け取る（フックの戻り値型を別途定義しなくて済む TypeScript の書き方）。
// cancelObserverRef はページ側の useManagedTurnCancel に渡す取消監視オブジェクトを、
// このフックから差し込むための ref。
export interface ManagedChatControllerFromStateOptions {
  readonly provider: ManagedAgentProvider;
  readonly clientId: string;
  readonly sessionId: string | undefined;
  readonly detail: ReturnType<typeof useManagedSession>;
  readonly pending: ReturnType<typeof useManagedActions>;
  readonly turnCancel: ReturnType<typeof useManagedTurnCancel>;
  readonly cancelObserverRef: {
    current: ManagedTurnCancelObserver | undefined;
  };
  readonly messages: readonly Message[];
  /**
   * The single pending action currently selected by the host (root or child
   * session). Keeping this singular makes bare-`actionId` submission routing
   * unambiguous even when multiple child sessions share an `actionId`.
   *
   * 日本語
   * ホスト（ルートまたは子セッション）が現在選択している単一の保留アクション。これを単数に保つことで、
   * 複数の子セッションが同じ `actionId` を共有していても、`actionId` だけによる送信の振り分けが曖昧にならない。
   */
  readonly selectedAction: ManagedAgentPendingAction | undefined;
  readonly retainExpiredActions?: boolean;
  readonly canRespondAction?: () => boolean;
  readonly canCancel?: boolean;
}

// 【補足】バインドの「所有者」。provider / clientId / sessionId の組ごとに 1 つ作られ、
// 組が変わると新しいオブジェクトになる。非同期処理は開始時の owner を覚えておき、完了時に
// isCurrent(owner) で「まだ現在の所有者か」を確認して古い結果を捨てる。
// - abort: この所有者の生存期間を表す AbortController（切り替え・アンマウントで中断）
// - highWaterId: すでに処理済みのイベント id の最大値（ターン確定の重複通知防止）
// - onOperation / onTurn: chat-controller.ts 側の確定イベント購読者
interface BindingOwner {
  readonly provider: ManagedAgentProvider;
  readonly clientId: string;
  readonly sessionId: string | undefined;
  readonly projectMessages: ReturnType<typeof createManagedMessageProjector>;
  abort: AbortController;
  highWaterId: number;
  onOperation?: (event: ManagedOperationSettlement) => void;
  onTurn?: (event: ManagedTurnSettlement) => void;
}

// 【補足】描画ごとに更新される「最新の事実」。getter（get activeTurnId() など）から参照するため、
// owner をキーにした WeakMap に毎回格納する。コントローラー自体は作り直さずに最新値を返せる。
interface BindingFacts {
  readonly summary: ManagedAgentSessionSummary | undefined;
  readonly detail: ReturnType<typeof useManagedSession>;
  readonly pendingActions: readonly ManagedAgentPendingAction[];
  readonly retryPending: () => void;
  readonly messages: readonly Message[];
}

// 【補足】送信エラーを受理状態に変換する。再試行しても結果が変わらないクライアントエラー（4xx、
// ただし認証失敗は除く）なら確実に 'rejected'、それ以外（ネットワーク断・タイムアウト・認証切れ等）は
// サーバーに届いたか分からないので 'unknown' とする。
function admissionFromError(error: unknown): ManagedTransportAdmission {
  return {
    admission:
      isNonRetryableClientError(error) && !isAuthFailure(error)
        ? 'rejected'
        : 'unknown',
  };
}

interface BoundControllerHandles {
  readonly controller: SessionChatController;
  readonly onOperation:
    | ((event: ManagedOperationSettlement) => void)
    | undefined;
  readonly onTurn: ((event: ManagedTurnSettlement) => void) | undefined;
}

// 【補足】BindingOwner を生成・管理する内部フック。
// useReducer を「強制再描画（render()）」用に使っている（値そのものは使わない）。
function useBindingOwner(
  provider: ManagedAgentProvider,
  clientId: string,
  sessionId: string | undefined,
) {
  const [, render] = useReducer((value: number) => value + 1, 0);
  const owner = useMemo<BindingOwner>(
    () => ({
      provider,
      clientId,
      sessionId,
      projectMessages: createManagedMessageProjector(),
      abort: new AbortController(),
      highWaterId: 0,
    }),
    [provider, clientId, sessionId],
  );
  const ownerRef = useRef(owner);
  ownerRef.current = owner;
  const isCurrent = useCallback(
    (candidate: BindingOwner) =>
      ownerRef.current === candidate && !candidate.abort.signal.aborted,
    [],
  );

  // StrictMode runs effect setup -> cleanup -> setup against the same memoized
  // owner. Re-arm the AbortController on setup so StrictMode remounts remain
  // live while real owner changes and unmounts still abort in-flight work.
  // React の StrictMode（開発時）は、同じメモ化済み owner に対して effect の setup → cleanup → setup を実行する。
  // setup 時に AbortController を張り直すことで、StrictMode の再マウントでも生きたままにしつつ、
  // 本当の owner 変更やアンマウントでは実行中の処理を中断できるようにする。
  useEffect(() => {
    if (owner.abort.signal.aborted) {
      owner.abort = new AbortController();
    }
    const abort = owner.abort;
    return () => {
      abort.abort();
    };
  }, [owner]);

  return { owner, isCurrent, render };
}

// 【補足】操作（operation）の確定通知を受け取り、終端状態（completed / failed / cancelled /
// recovery_blocked）なら owner.onOperation 購読者へ転送するコールバックを返す。
// 現在の owner でない、またはセッションが違う通知は無視する。completed のときは onCompleted も呼ぶ。
function useObserveManagedOperation(
  isCurrent: (candidate: BindingOwner) => boolean,
  render: () => void,
) {
  return useCallback(
    (
      candidate: BindingOwner,
      observation: ManagedAgentOperationSettlement,
      expectedSessionId: string | undefined,
      onCompleted?: () => void,
    ) => {
      if (
        !isCurrent(candidate) ||
        observation.sessionId !== expectedSessionId
      ) {
        return;
      }
      if (
        observation.status !== 'completed' &&
        observation.status !== 'failed' &&
        observation.status !== 'cancelled' &&
        observation.status !== 'recovery_blocked'
      ) {
        return;
      }
      if (observation.status === 'completed') {
        onCompleted?.();
      }
      const listener = candidate.onOperation;
      if (!listener) return;
      listener({
        operationId: observation.operationId,
        status: observation.status,
      });
      render();
    },
    [isCurrent, render],
  );
}

// 【補足】ターン取消（cancel）を SessionChatController の cancelTurn に結びつける内部フック。
// useManagedTurnCancel の「受理された / 確定した / エラー」コールバック（cancelObserver）と、
// 取消要求を Promise<ManagedTransportAdmission> に変換する runCancelTurn を返す。
// cancelResponseRef は「現在応答待ちの取消要求（スロット）」を 1 つだけ保持する。
function useManagedCancelBinding(
  owner: BindingOwner,
  isCurrent: (candidate: BindingOwner) => boolean,
  observeOperation: (
    candidate: BindingOwner,
    observation: ManagedAgentOperationSettlement,
    expectedSessionId: string | undefined,
  ) => void,
) {
  const cancelResponseRef = useRef<
    | {
        owner: BindingOwner;
        turnId: string;
        resolve: (admission: ManagedTransportAdmission) => void;
        waiters: Array<(admission: ManagedTransportAdmission) => void>;
      }
    | undefined
  >(undefined);
  const cancelObserver = useMemo<ManagedTurnCancelObserver>(
    () => ({
      onAccepted: (admission) => {
        const pendingCancel = cancelResponseRef.current;
        if (
          !pendingCancel ||
          pendingCancel.owner !== owner ||
          !isCurrent(owner)
        ) {
          return;
        }
        if (
          admission.sessionId !== owner.sessionId ||
          admission.turnId !== pendingCancel.turnId ||
          !admission.operationId
        ) {
          pendingCancel.resolve({ admission: 'unknown' });
          return;
        }
        pendingCancel.resolve({
          admission: 'accepted',
          operationId: admission.operationId,
        });
      },
      // Operation poll settlements lack turnId, so they only settle already
      // admitted operations via operationId and never forge admission for an
      // unrelated turn's cancel() call.
      // 操作のポーリングによる確定通知には turnId が無い。そのため operationId を通じて受理済みの操作を
      // 確定させるだけで、無関係なターンの cancel() 呼び出しに対して受理を偽造することは決してない。
      onSettlement: (settlement) => {
        observeOperation(owner, settlement, owner.sessionId);
      },
      onError: (error) => {
        const pendingCancel = cancelResponseRef.current;
        if (pendingCancel?.owner === owner) {
          pendingCancel.resolve(admissionFromError(error));
        }
      },
    }),
    [isCurrent, observeOperation, owner],
  );

  // 【補足】取消要求の実行。分岐:
  // - 現在の owner でない → unknown / 取消不可 → rejected
  // - 同じターンの取消が応答待ち → その結果を待つ waiter として相乗りする（多重送信しない）
  // - 別ターンの取消が応答待ち → unknown / ページ側で処理中（busy）→ rejected
  // - それ以外 → スロットを登録して requestCancel() を実行。onAccepted が届けば accepted、
  //   届かずに完了したら unknown、エラーなら admissionFromError、owner 中断なら unknown で確定する
  // settled フラグで「一度だけ resolve する」ことを保証している。
  const runCancelTurn = useCallback(
    (
      source: BindingOwner,
      turnId: string,
      canCancel: boolean,
      busy: boolean,
      requestCancel: () => Promise<void>,
    ): Promise<ManagedTransportAdmission> => {
      if (!isCurrent(source)) {
        return Promise.resolve({ admission: 'unknown' });
      }
      if (!canCancel) {
        return Promise.resolve({ admission: 'rejected' });
      }
      const live = cancelResponseRef.current;
      if (live && live.owner === source) {
        if (live.turnId === turnId) {
          return new Promise((resolve) => {
            live.waiters.push(resolve);
          });
        }
        return Promise.resolve({ admission: 'unknown' });
      }
      if (busy) {
        return Promise.resolve({ admission: 'rejected' });
      }
      return new Promise((resolve) => {
        const signal = source.abort.signal;
        let settled = false;
        const slot = {
          owner: source,
          turnId,
          resolve: (admission: ManagedTransportAdmission) => {
            settle(admission);
          },
          waiters: [] as Array<(admission: ManagedTransportAdmission) => void>,
        };
        const settle = (admission: ManagedTransportAdmission) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          if (cancelResponseRef.current === slot) {
            cancelResponseRef.current = undefined;
          }
          const resolved: ManagedTransportAdmission = isCurrent(source)
            ? admission
            : { admission: 'unknown' };
          resolve(resolved);
          for (const waiter of slot.waiters) {
            waiter(resolved);
          }
          slot.waiters.length = 0;
        };
        const onAbort = () => settle({ admission: 'unknown' });
        signal.addEventListener('abort', onAbort, { once: true });
        cancelResponseRef.current = slot;
        void requestCancel().then(
          () => settle({ admission: 'unknown' }),
          (error) => settle(admissionFromError(error)),
        );
      });
    },
    [isCurrent],
  );

  return { cancelObserver, runCancelTurn };
}

function useBindControllerSettlements(
  owner: BindingOwner,
  bound: BoundControllerHandles | undefined,
  detail: ReturnType<typeof useManagedSession>,
  ready: boolean,
  isCurrent: (candidate: BindingOwner) => boolean,
  render: () => void,
) {
  // Attach listeners only on commit so StrictMode double-invoked useMemo calls
  // never overwrite the committed controller's callbacks with a discarded one.
  // リスナーはコミット時（useEffect）にのみ取り付ける。StrictMode が useMemo を二重に呼んでも、
  // 破棄される側のコントローラーのコールバックで、確定したコントローラーのものを上書きしないようにするため。
  useEffect(() => {
    if (!bound) return;
    owner.onOperation = bound.onOperation;
    owner.onTurn = bound.onTurn;
    return () => {
      if (owner.onOperation === bound.onOperation)
        owner.onOperation = undefined;
      if (owner.onTurn === bound.onTurn) owner.onTurn = undefined;
    };
  }, [bound, owner]);

  // Advance the monotonic event high-water mark so already-seen snapshot events
  // and later loadOlder() pages (event.id <= highWaterId) never replay as fresh
  // turn settlements.
  // 単調増加するイベントの最高到達点（high-water mark）を進める。これにより、既に見たスナップショットの
  // イベントや後から loadOlder() で読んだ過去ページ（event.id <= highWaterId）が、新しいターン確定として
  // 再通知されることはない。
  // 【補足】completed / failed / cancelled イベントを見つけたら owner.onTurn に転送する。
  useEffect(() => {
    if (!ready || detail.loading) return;
    let forwarded = false;
    for (const event of detail.events) {
      if (event.id <= owner.highWaterId) continue;
      owner.highWaterId = event.id;
      if (
        event.sessionId !== owner.sessionId ||
        !event.turnId ||
        (event.type !== 'completed' &&
          event.type !== 'failed' &&
          event.type !== 'cancelled')
      ) {
        continue;
      }
      if (!isCurrent(owner)) return;
      const listener = owner.onTurn;
      if (!listener) continue;
      listener({ turnId: event.turnId, outcome: event.type });
      forwarded = true;
    }
    if (forwarded) render();
  }, [detail.events, detail.loading, isCurrent, owner, ready, render]);
}

// 【補足】単独版: 必要なフックを自分でマウントし、SessionChatController を返す。
// セッション概要（summary）がまだ無い間は undefined を返す。
export function useManagedChatController({
  provider,
  clientId,
  sessionId,
}: ManagedChatControllerOptions): SessionChatController | undefined {
  const detail = useManagedSession(provider, clientId, sessionId);
  const { t } = useI18n();
  const { owner, isCurrent, render } = useBindingOwner(
    provider,
    clientId,
    sessionId,
  );
  const summary =
    detail.summary?.sessionId === sessionId ? detail.summary : undefined;
  const hasSummary = summary !== undefined;
  const pending = useManagedActions(
    provider,
    sessionId,
    clientId,
    summary?.capabilities.actions,
    detail.events,
  );
  const truncatedLabel = t('managed.truncated');
  const messages = useMemo(
    () => owner.projectMessages(detail.events, truncatedLabel),
    [owner, detail.events, truncatedLabel],
  );
  // 【補足】描画のたびに最新の事実を owner に紐づけて保存する。facts(owner) で取り出す。
  // 末尾の `!` は非 null アサーション（必ず set 済みの owner でしか呼ばれない前提）。
  const factsRef = useRef(new WeakMap<BindingOwner, BindingFacts>());
  factsRef.current.set(owner, {
    summary,
    detail,
    pendingActions: pending.actions,
    retryPending: pending.retry,
    messages,
  });
  const facts = useCallback(
    (candidate: BindingOwner) => factsRef.current.get(candidate)!,
    [],
  );

  const observeOperation = useObserveManagedOperation(isCurrent, render);

  // 【補足】承認/質問への回答を provider.actions.respond で直接送信し、受理状態を Promise で返す。
  // onAccepted（サーバーが受理し operationId が採番された）で accepted、送信完了のみなら unknown、
  // エラーなら admissionFromError、owner 中断なら unknown。確定時に completed なら保留一覧を再読込する。
  const sendResponse = useCallback(
    (
      source: BindingOwner,
      action: ManagedAgentPendingAction,
      response: ManagedAgentActionResponse,
      idempotencyKey: string,
    ): Promise<ManagedTransportAdmission> =>
      new Promise((resolve) => {
        const signal = source.abort.signal;
        let settled = false;
        const settle = (admission: ManagedTransportAdmission) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          resolve(isCurrent(source) ? admission : { admission: 'unknown' });
        };
        const onAbort = () => settle({ admission: 'unknown' });
        const onAccepted: ManagedAgentOperationObserver['onAccepted'] = (
          admission,
        ) => {
          if (
            !isCurrent(source) ||
            admission.sessionId !== source.sessionId ||
            !admission.operationId
          ) {
            settle({ admission: 'unknown' });
            return;
          }
          settle({
            admission: 'accepted',
            operationId: admission.operationId,
          });
        };
        const onSettlement: ManagedAgentOperationObserver['onSettlement'] = (
          settlement,
        ) => {
          observeOperation(source, settlement, source.sessionId, () =>
            facts(source).retryPending(),
          );
        };
        signal.addEventListener('abort', onAbort, { once: true });
        if (!isCurrent(source)) {
          settle({ admission: 'unknown' });
          return;
        }
        const reader = source.provider.actions;
        if (!reader) {
          settle({ admission: 'unknown' });
          return;
        }
        let submission: Promise<void>;
        try {
          submission = reader.respond(action, response, {
            clientId: source.clientId,
            idempotencyKey,
            signal,
            onAccepted,
            onSettlement,
          });
        } catch (error) {
          settle(admissionFromError(error));
          return;
        }
        void submission.then(
          () => settle({ admission: 'unknown' }),
          (error) => settle(admissionFromError(error)),
        );
      }),
    [facts, isCurrent, observeOperation],
  );

  const findAction = useCallback(
    (candidate: BindingOwner, actionId: string) =>
      facts(candidate).pendingActions.find(
        (action) =>
          action.sessionId === candidate.sessionId &&
          action.actionId === actionId,
      ),
    [facts],
  );
  const { cancelObserver, runCancelTurn } = useManagedCancelBinding(
    owner,
    isCurrent,
    observeOperation,
  );
  const turnCancel = useManagedTurnCancel(
    provider,
    clientId,
    sessionId,
    summary,
    true,
    detail.refreshSummary,
    cancelObserver,
  );
  const turnCancelRef = useRef(turnCancel);
  turnCancelRef.current = turnCancel;
  const cancelTurn = useCallback(
    (
      source: BindingOwner,
      turnId: string,
    ): Promise<ManagedTransportAdmission> =>
      runCancelTurn(
        source,
        turnId,
        facts(source).summary?.capabilities.canCancel === true,
        false,
        () => turnCancelRef.current.request(),
      ),
    [facts, runCancelTurn],
  );

  // 【補足】SessionChatController の本体を作る。値は getter で facts(owner) から都度読むので、
  // owner や関数が変わらない限りコントローラーは作り直されない（UI 側の参照が安定する）。
  // submitPrompt の流れ: 送信可能か確認 → 入力（テキスト・画像・ファイル）をエンコード →
  // provider.submitPrompt（冪等キー付き）→ 応答が同じセッション・turnId・operationId を持てば accepted。
  const bound = useMemo(() => {
    const boundSessionId = owner.sessionId;
    if (!hasSummary || !boundSessionId) return undefined;
    let onOperation: ((event: ManagedOperationSettlement) => void) | undefined;
    let onTurn: ((event: ManagedTurnSettlement) => void) | undefined;
    const controller = createManagedChatController({
      sessionId: boundSessionId,
      storageKey:
        getComposerDraftStorageKey(
          undefined,
          `managed:${owner.provider.storageKey}:${boundSessionId}`,
        ) ?? '',
      get activeTurnId() {
        return facts(owner).summary?.activeTurnId;
      },
      get sessionPhase() {
        return facts(owner).summary?.phase ?? 'created';
      },
      get messages() {
        return facts(owner).messages;
      },
      get transcriptState() {
        const current = facts(owner);
        if (current.detail.stoppedLeg) return 'error';
        if (current.detail.loading) return 'loading';
        return 'ready';
      },
      get hasOlderHistory() {
        return facts(owner).detail.olderCursor !== undefined;
      },
      get loadingOlderHistory() {
        return facts(owner).detail.loadingOlder;
      },
      get historyCapacityReached() {
        return undefined;
      },
      get historyPaginationError() {
        return undefined;
      },
      loadOlder: () => facts(owner).detail.loadOlder(),
      get pendingActions() {
        return facts(owner).pendingActions;
      },
      get statusFacts() {
        return { queueLength: 0, goalActive: false };
      },
      get capabilities() {
        return managedCapabilitiesFromSummary(
          facts(owner).summary?.capabilities,
        );
      },
      async submitPrompt(input: ComposerSubmit) {
        const current = facts(owner).summary;
        if (!isCurrent(owner) || current?.capabilities.canSend !== true) {
          return { admission: 'rejected' };
        }
        let encoded;
        try {
          encoded = await encodeManagedInput(
            input.text,
            input.images,
            input.files,
          );
        } catch {
          return { admission: 'rejected' };
        }
        if (!isCurrent(owner)) {
          return { admission: 'rejected' };
        }
        try {
          const admission = await owner.provider.submitPrompt(
            boundSessionId,
            {
              text: input.text,
              ...(encoded.some(
                (block) =>
                  block.type !== 'input_text' || block.text !== input.text,
              )
                ? { input: encoded }
                : {}),
            },
            {
              clientId: owner.clientId,
              idempotencyKey: managedRequestId(),
              signal: owner.abort.signal,
            },
          );
          if (
            !isCurrent(owner) ||
            admission.sessionId !== boundSessionId ||
            !admission.turnId ||
            !admission.operationId
          ) {
            return { admission: 'unknown' };
          }
          // Advisory refresh: the session poll loop owns recovery, and a
          // failed or aborted read must not escape as an unhandled rejection.
          // 補助的な再取得: 回復処理はセッションのポーリングループが担うので、失敗・中断した読み込みが
          // 未処理の Promise 拒否（unhandled rejection）として漏れ出さないよう catch で握りつぶす。
          void facts(owner)
            .detail.refreshSummary()
            .catch(() => undefined);
          return {
            admission: 'accepted',
            turnId: admission.turnId,
            operationId: admission.operationId,
          };
        } catch (error) {
          return admissionFromError(error);
        }
      },
      cancelTurn: (turnId) => cancelTurn(owner, turnId),
      submitApproval: (actionId, optionId) => {
        const action = findAction(owner, actionId);
        if (!action || action.kind === 'question')
          return Promise.resolve({ admission: 'rejected' });
        return sendResponse(owner, action, optionId, `${actionId}:${optionId}`);
      },
      submitQuestion: (actionId, answers) => {
        const action = findAction(owner, actionId);
        if (!action || action.kind !== 'question')
          return Promise.resolve({ admission: 'rejected' });
        let canonical;
        try {
          canonical = canonicalQuestionAnswers(action, answers);
        } catch {
          return Promise.resolve({ admission: 'rejected' });
        }
        return sendResponse(
          owner,
          action,
          { kind: 'question', answers: canonical },
          questionResponseKey(action, canonical),
        );
      },
      subscribeOperationSettlement(listener) {
        onOperation = listener;
        return () => {
          if (onOperation === listener) onOperation = undefined;
        };
      },
      subscribeTurnSettlement(listener) {
        onTurn = listener;
        return () => {
          if (onTurn === listener) onTurn = undefined;
        };
      },
    });
    return { controller, onOperation, onTurn };
  }, [
    cancelTurn,
    facts,
    findAction,
    hasSummary,
    isCurrent,
    owner,
    sendResponse,
  ]);

  useBindControllerSettlements(
    owner,
    bound,
    detail,
    hasSummary,
    isCurrent,
    render,
  );

  return bound?.controller;
}

// 【補足】FromState 版で描画ごとに保存する最新の事実（ページ側から受け取ったフック状態一式）。
interface SharedBindingFacts {
  readonly summary: ManagedAgentSessionSummary | undefined;
  readonly detail: ReturnType<typeof useManagedSession>;
  readonly pending: ReturnType<typeof useManagedActions>;
  readonly turnCancel: ReturnType<typeof useManagedTurnCancel>;
  readonly selectedAction: ManagedAgentPendingAction | undefined;
  readonly selectedActions: readonly ManagedAgentPendingAction[];
  readonly messages: readonly Message[];
  readonly retainExpiredActions: boolean;
  readonly canRespondAction?: () => boolean;
  readonly canCancel: boolean;
}

/**
 * Binds an already-mounted set of Managed session hooks (`useManagedSession`,
 * `useManagedActions`, `useManagedTurnCancel`) to {@link SessionChatController}
 * without opening duplicate SSE streams or polling loops.
 *
 * 日本語
 * すでにマウント済みの Managed セッション用フック群（`useManagedSession`、`useManagedActions`、
 * `useManagedTurnCancel`）を、SSE ストリームやポーリングループを重複して開くことなく
 * {@link SessionChatController} にバインドする。
 *
 * 【補足】単独版との主な違い:
 * - submitPrompt は常に rejected（送信はページ側の ChatSurface.onComposerSubmit が担う）
 * - 承認・質問の回答はページで選択中のアクション（selectedAction）に対してのみ受け付け、
 *   pending.respond（useManagedActions）経由で送る
 * - canCancel / canRespondAction で、ページ側の条件による操作可否を追加できる
 */
export function useManagedChatControllerFromState({
  provider,
  clientId,
  sessionId,
  detail,
  pending,
  turnCancel,
  cancelObserverRef,
  messages,
  selectedAction,
  retainExpiredActions = false,
  canRespondAction,
  canCancel = true,
}: ManagedChatControllerFromStateOptions): SessionChatController {
  const { owner, isCurrent, render } = useBindingOwner(
    provider,
    clientId,
    sessionId,
  );
  const summary =
    detail.summary?.sessionId === sessionId ? detail.summary : undefined;
  const selectedActions = useMemo(
    () => (selectedAction ? [selectedAction] : []),
    [selectedAction],
  );
  const factsRef = useRef(new WeakMap<BindingOwner, SharedBindingFacts>());
  factsRef.current.set(owner, {
    summary,
    detail,
    pending,
    turnCancel,
    selectedAction,
    selectedActions,
    messages,
    retainExpiredActions,
    canRespondAction,
    canCancel,
  });
  const facts = useCallback(
    (candidate: BindingOwner) => factsRef.current.get(candidate)!,
    [],
  );

  const observeOperation = useObserveManagedOperation(isCurrent, render);

  // 【補足】useManagedActions の respond を経由して回答を送信し、受理状態に変換する。
  const sendManagedActionResponse = useCallback(
    (
      source: BindingOwner,
      action: ManagedAgentPendingAction,
      response: ManagedAgentActionResponse,
    ): Promise<ManagedTransportAdmission> =>
      new Promise((resolve) => {
        const currentFacts = facts(source);
        if (
          !isCurrent(source) ||
          (currentFacts.canRespondAction && !currentFacts.canRespondAction())
        ) {
          resolve({ admission: 'rejected' });
          return;
        }
        const signal = source.abort.signal;
        let settled = false;
        const settle = (admission: ManagedTransportAdmission) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          resolve(isCurrent(source) ? admission : { admission: 'unknown' });
        };
        const onAbort = () => settle({ admission: 'unknown' });
        const onAccepted: ManagedAgentOperationObserver['onAccepted'] = (
          admission,
        ) => {
          if (
            !isCurrent(source) ||
            admission.sessionId !== action.sessionId ||
            !admission.operationId
          ) {
            settle({ admission: 'unknown' });
            return;
          }
          settle({
            admission: 'accepted',
            operationId: admission.operationId,
          });
        };
        const onSettlement: ManagedAgentOperationObserver['onSettlement'] = (
          settlement,
        ) => {
          observeOperation(source, settlement, action.sessionId);
        };
        signal.addEventListener('abort', onAbort, { once: true });
        void currentFacts.pending
          .respond(action, response, { onAccepted, onSettlement, signal })
          .then(
            (outcome) =>
              // Without `onAccepted`, a completed send carries no backend
              // `operationId` and could never settle if recorded as accepted,
              // so match the standalone rule (`unknown`) while keeping
              // pre-send skips and terminal `ended` refusals `rejected`.
              // `onAccepted` が呼ばれないまま完了した送信にはバックエンドの `operationId` が無く、
              // accepted として記録すると決して確定できない。そのため単独版の規則（`unknown`）に合わせる。
              // 一方、送信前のスキップ（skipped）や終了済みによる拒否（ended）は `rejected` のままにする。
              settle({
                admission: outcome === 'responded' ? 'unknown' : 'rejected',
              }),
            (error) => settle(admissionFromError(error)),
          );
      }),
    [facts, isCurrent, observeOperation],
  );

  const { cancelObserver, runCancelTurn } = useManagedCancelBinding(
    owner,
    isCurrent,
    observeOperation,
  );

  // 【補足】取消監視オブジェクトをページ側の ref に差し込み、ページの useManagedTurnCancel から
  // 呼ばれるようにする。アンマウント時は自分が差し込んだものだけを外す。
  useEffect(() => {
    cancelObserverRef.current = cancelObserver;
    return () => {
      if (cancelObserverRef.current === cancelObserver) {
        cancelObserverRef.current = undefined;
      }
    };
  }, [cancelObserver, cancelObserverRef]);

  const cancelTurn = useCallback(
    (
      source: BindingOwner,
      turnId: string,
    ): Promise<ManagedTransportAdmission> => {
      const currentFacts = facts(source);
      return runCancelTurn(
        source,
        turnId,
        currentFacts.canCancel &&
          currentFacts.summary?.capabilities.canCancel === true,
        currentFacts.turnCancel.busy,
        () => currentFacts.turnCancel.request(),
      );
    },
    [facts, runCancelTurn],
  );

  const bound = useMemo(() => {
    const boundSessionId = owner.sessionId ?? '';
    let onOperation: ((event: ManagedOperationSettlement) => void) | undefined;
    let onTurn: ((event: ManagedTurnSettlement) => void) | undefined;
    const controller = createManagedChatController({
      sessionId: boundSessionId,
      storageKey:
        getComposerDraftStorageKey(
          undefined,
          `managed:${owner.provider.storageKey}:${owner.sessionId ?? 'new'}`,
        ) ?? '',
      get activeTurnId() {
        return facts(owner).summary?.activeTurnId;
      },
      get sessionPhase() {
        return facts(owner).summary?.phase ?? 'created';
      },
      get messages() {
        return facts(owner).messages;
      },
      get transcriptState() {
        return facts(owner).detail.loading ? 'loading' : 'ready';
      },
      get hasOlderHistory() {
        return facts(owner).detail.olderCursor !== undefined;
      },
      get loadingOlderHistory() {
        return facts(owner).detail.loadingOlder;
      },
      get historyCapacityReached() {
        return undefined;
      },
      get historyPaginationError() {
        return undefined;
      },
      loadOlder: () => facts(owner).detail.loadOlder(),
      get pendingActions() {
        return facts(owner).selectedActions;
      },
      get retainExpiredActions() {
        return facts(owner).retainExpiredActions;
      },
      get statusFacts() {
        return { queueLength: 0, goalActive: false };
      },
      get capabilities() {
        return managedCapabilitiesFromSummary(
          facts(owner).summary?.capabilities,
        );
      },
      // Host submission owns durable outbox/slash/queue orchestration via
      // ChatSurface.onComposerSubmit until outbox convergence lands.
      // 送信の永続的なアウトボックス（送信待ち箱）・スラッシュコマンド・キューの調整は、アウトボックスの
      // 統合が完了するまで、ホスト側の ChatSurface.onComposerSubmit が担う。
      submitPrompt: () => Promise.resolve({ admission: 'rejected' }),
      cancelTurn: (turnId) => cancelTurn(owner, turnId),
      submitApproval: (actionId, optionId) => {
        const action = facts(owner).selectedAction;
        if (
          !action ||
          action.actionId !== actionId ||
          action.kind === 'question'
        )
          return Promise.resolve({ admission: 'rejected' });
        return sendManagedActionResponse(owner, action, optionId);
      },
      submitQuestion: (actionId, answers) => {
        const action = facts(owner).selectedAction;
        if (
          !action ||
          action.actionId !== actionId ||
          action.kind !== 'question'
        ) {
          return Promise.resolve({ admission: 'rejected' });
        }
        return sendManagedActionResponse(owner, action, {
          kind: 'question',
          answers: [...answers],
        });
      },
      subscribeOperationSettlement(listener) {
        onOperation = listener;
        return () => {
          if (onOperation === listener) onOperation = undefined;
        };
      },
      subscribeTurnSettlement(listener) {
        onTurn = listener;
        return () => {
          if (onTurn === listener) onTurn = undefined;
        };
      },
    });
    return { controller, onOperation, onTurn };
  }, [cancelTurn, facts, owner, sendManagedActionResponse]);

  useBindControllerSettlements(
    owner,
    bound,
    detail,
    summary !== undefined,
    isCurrent,
    render,
  );

  return bound.controller;
}
