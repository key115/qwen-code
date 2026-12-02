import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  ManagedAgentOperationObserver,
  ManagedAgentPendingAction,
  ManagedAgentActionResponse,
  ManagedAgentProvider,
  ManagedAgentSessionEvent,
} from './managed-agent-provider';
import { isNonRetryableClientError } from './managed-request-error';
import type { ManagedQuestionDraft } from './managed-question-response';
import {
  canonicalQuestionAnswers,
  questionResponseKey,
} from './managed-question-response';

// 【補足】このファイルの役割: Managed セッションで「保留中のアクション（ツール実行の承認要求や
// エージェントからの質問）」を読み込み、ユーザーの回答を送信する React フック useManagedActions を提供する。
// 主な呼び出し元: ManagedSessionsPage.tsx（承認カードの表示）、use-managed-chat-controller.ts。
// 主な責務:
// - provider.actions.listPending で一覧取得（失敗時は段階的な待ち時間でリトライ）
// - トランスクリプトの action_updated / stream_gap イベント、承認期限切れ、回答送信後に再読み込み
// - 回答送信（冪等キー付き）と、終了済み・権限なし（403）などのエラー状態の管理
// 【補足】「owner」は (provider, clientId, sessionId) の組を表すオブジェクトで、これが変わったら
// 状態をリセットし、古い非同期処理の結果が新しいセッションの状態に混入しないよう参照比較で弾く。

// Re-reads shortly after the earliest expiry so an unanswered approval leaves
// the page once the Harness has ended it.
// 最も早い有効期限の少し後に再読み込みし、未回答の承認がハーネス側で終了したらページから消えるようにする。
const EXPIRY_GRACE_MS = 1_000;
// A failed read of the pending approvals is retried a few times, so one
// transient failure does not hide an approval until it expires.
// 保留中承認の読み込み失敗は数回リトライする。一時的な失敗 1 回で承認が期限切れまで見えなくなるのを防ぐため。
const LOAD_RETRY_DELAYS_MS = [2_000, 5_000, 10_000];
// The contract's codes for an Action that already ended: it expired, was
// cancelled, or was answered elsewhere. Retrying the answer cannot succeed.
// `action_response_delivery_failed` is deliberately absent: the service
// re-admits a retried click whose Action is still requested, so a retry
// after a delivery failure can succeed and the card must stay retryable.
// `action_response_decision_expired` is absent too, although no retry of it
// succeeds: the service records it while the Action is still requested, so
// the list keeps returning the Action and a hidden card would come straight
// back on the next read, only without the reason. The rejection keeps that
// reason on screen until the Action's end projects (review round 1, R1-2;
// the missing terminal signal is #14351).
//
// 日本語
// すでに終了したアクションを表す契約上のエラーコード: 期限切れ、キャンセル済み、または他所で回答済み。
// これらは回答をリトライしても成功し得ない。
// `action_response_delivery_failed` は意図的に含めていない: サービスはアクションがまだ要求中なら
// 再試行されたクリックを再受理するので、配信失敗後のリトライは成功し得る。カードはリトライ可能なままにする。
// `action_response_decision_expired` も含めていない（そのリトライは成功しないにもかかわらず）:
// サービスはアクションがまだ要求中の状態でこれを記録するため、一覧は引き続きそのアクションを返し、
// 隠したカードは次の読み込みで理由表示なしに即座に戻ってきてしまう。拒否エラーをそのまま残すことで、
// アクションの終了が反映されるまで理由を画面に表示し続ける（レビュー第 1 ラウンド R1-2。
// 終了シグナルが無い問題は #14351）。
const ENDED_ACTION_CODES: ReadonlySet<string> = new Set([
  'action_expired',
  'action_cancelled',
  'action_already_resolved',
]);

// 【補足】アクションの「版」まで含めた一意キー。入力や承認ポリシーが改訂されると
// inputRevision / policyRevision が変わり、別の回答対象として扱われる。
// JSON.stringify で配列を文字列化しているのは、複数値を区切り文字の衝突なく 1 つのキーにまとめるため。
export function managedActionKey(action: ManagedAgentPendingAction): string {
  return JSON.stringify([
    action.sessionId,
    action.actionId,
    action.inputRevision,
    action.policyRevision,
  ]);
}

// 【補足】選択状態用のキー。版（revision）を含めないので、改訂後も同じアクションの選択が維持される。
function actionSelectionKey(action: ManagedAgentPendingAction): string {
  return JSON.stringify([action.sessionId, action.actionId]);
}

const EMPTY_QUESTION_DRAFT: ManagedQuestionDraft = {};

// 【補足】エラーオブジェクトの code が「終了済み」コードかを判定する。
// catch した値は unknown 型なので、`'code' in failure` で存在確認してから型アサーションで取り出す。
function endedAction(failure: unknown): boolean {
  const code =
    typeof failure === 'object' && failure !== null && 'code' in failure
      ? (failure as { code?: unknown }).code
      : undefined;
  return typeof code === 'string' && ENDED_ACTION_CODES.has(code);
}

// 【補足】respond の結果: responded=送信成功 / ended=既に終了していた / skipped=送信しなかった
// （対象が見つからない、二重送信、セッション切り替え等）。
export type ManagedActionRespondOutcome = 'responded' | 'ended' | 'skipped';

export interface ManagedActionRespondOptions
  extends ManagedAgentOperationObserver {
  readonly signal?: AbortSignal;
}

// 【補足】フックが返す状態と操作。UI（ManagedSessionsPage.tsx の承認カード）はこれを見て描画する。
export interface ManagedActionsState {
  actions: readonly ManagedAgentPendingAction[];
  /** The selected pending request; answered ones stay hidden while they settle. （選択中の保留リクエスト。回答済みのものは確定するまで非表示のまま） */
  action?: ManagedAgentPendingAction;
  select(action: ManagedAgentPendingAction): void;
  questionDraft: ManagedQuestionDraft;
  setQuestionDraft(
    action: ManagedAgentPendingAction,
    draft: ManagedQuestionDraft,
  ): void;
  submitting: boolean;
  /** Reading the pending approvals failed; retries run in the background. （保留中承認の読み込みに失敗した。リトライはバックグラウンドで実行される） */
  loadError?: unknown;
  /**
   * The pending approvals have been read for this Session, so a failed read is
   * a failed refresh of what the page already shows rather than an empty list.
   *
   * 日本語
   * このセッションの保留中承認を一度は読み込めている。そのため読み込み失敗は「空の一覧」ではなく、
   * すでにページに表示している内容の更新失敗として扱う。
   */
  loaded: boolean;
  /** Sending an answer failed; the approval is shown again. （回答の送信に失敗した。承認カードは再表示される） */
  answerError?: unknown;
  /**
   * The service refused an answer under the owner-or-Workspace-operator
   * rule. That refusal is a fact about the viewer's Workspace role row,
   * which an operator can raise while the page stays open, so the latch
   * covers every later approval the same Session raises and survives
   * leaving that Session and coming back — but `retry()` drops it and
   * re-probes instead of treating one 403 as permanent for the mount.
   *
   * 日本語
   * 「セッション所有者またはワークスペース運用者（operator）のみ回答可」というルールの下で、
   * サービスが回答を拒否した。この拒否は閲覧者のワークスペース上のロール行に関する事実であり、
   * ページを開いたまま運用者が権限を引き上げることもあり得る。そのためこのラッチ（保持フラグ）は
   * 同じセッションが後から出すすべての承認に適用され、そのセッションを離れて戻ってきても維持される。
   * ただし `retry()` はこれを解除して再確認する（1 回の 403 をマウント中ずっと永続扱いにはしない）。
   */
  respondForbidden: boolean;
  respond(
    action: ManagedAgentPendingAction,
    response: ManagedAgentActionResponse,
    options?: ManagedActionRespondOptions,
  ): Promise<ManagedActionRespondOutcome>;
  /** Reads the pending approvals again now. （保留中承認を今すぐ再読み込みする） */
  retry(): void;
}

/**
 * Loads a Session's pending Hosted approvals and answers them. It re-reads
 * when the transcript reports an approval change or a reconciled gap, when an
 * approval expires, and after an answer. `enabled` is undefined while the
 * Session summary is unknown, for example during a reload: the shown approval
 * stays and can be answered, and reads resume once the capability is known.
 *
 * 日本語
 * セッションの保留中ホスト型（Hosted）承認を読み込み、回答する。トランスクリプトが承認の変化や
 * 補正済みの欠落（gap）を報告したとき、承認が期限切れになったとき、回答後に再読み込みする。
 * `enabled` はセッション概要が不明な間（例: リロード中）は undefined: 表示中の承認はそのまま残って
 * 回答も可能で、機能の可否が判明すると読み込みが再開される。
 *
 * 【補足】引数:
 * - provider: Managed エージェント API のクライアント（provider.actions が承認 API）
 * - sessionId: 対象セッション（undefined なら何も読まない）
 * - clientId: managed-session-storage.ts の getManagedClientId で得たブラウザ単位の ID
 * - enabled: セッションが承認機能を持つか（false なら読まない、undefined なら現状維持）
 * - events: セッションのイベント列（承認変化の検知に使う）
 * - includeChildren: 子エージェントのセッションの承認もまとめて取得するか
 *   （true の場合はタブ表示中のみ 3 秒間隔でポーリングする）
 */
export function useManagedActions(
  provider: ManagedAgentProvider,
  sessionId: string | undefined,
  clientId: string,
  enabled: boolean | undefined,
  events: readonly ManagedAgentSessionEvent[],
  includeChildren = false,
): ManagedActionsState {
  const reader = enabled === false ? undefined : provider.actions;
  const credentials = useMemo(
    () => ({ provider, clientId }),
    [provider, clientId],
  );
  const owner = useMemo(
    () => ({ credentials, sessionId }),
    [credentials, sessionId],
  );
  // 【補足】useRef は再描画をまたいで値を保持する入れ物（変更しても再描画は起きない）。
  // 非同期処理の完了時に「今の owner」と比較するため、毎回最新値を書き込んでいる。
  const ownerRef = useRef(owner);
  ownerRef.current = owner;
  // 【補足】ブラウザタブの表示/非表示を追跡する（非表示中は子セッションのポーリングを止める）。
  const [visible, setVisible] = useState(() => !document.hidden);
  useEffect(() => {
    const changed = () => setVisible(!document.hidden);
    document.addEventListener('visibilitychange', changed);
    return () => document.removeEventListener('visibilitychange', changed);
  }, []);
  const [pending, setPending] = useState<{
    owner?: typeof owner;
    actions: ManagedAgentPendingAction[];
  }>({ actions: [] });
  // 【補足】answered: 回答済み（または終了済み）として一覧から隠すアクションのキー集合。
  // React の state はイミュータブルに扱うため、更新時は毎回 new Set(current) でコピーしてから変更する。
  const [answered, setAnswered] = useState<ReadonlySet<string>>(new Set());
  const [loadError, setLoadError] = useState<unknown>();
  const [answerErrors, setAnswerErrors] = useState<
    ReadonlyMap<string, unknown>
  >(new Map());
  const [drafts, setDrafts] = useState<
    ReadonlyMap<string, ManagedQuestionDraft>
  >(new Map());
  const [selection, setSelection] = useState<{
    owner: typeof owner;
    key: string;
  }>();
  const [submitting, setSubmitting] = useState<ReadonlySet<string>>(new Set());
  // The Sessions that refused this viewer under the owner-or-operator
  // rule, keyed by Session so that leaving a refused one and coming back
  // does not re-admit the 403 without an explicit retry.
  // 所有者/運用者ルールでこの閲覧者を拒否したセッションの集合。セッション単位で保持するので、
  // 拒否されたセッションを離れて戻ってきても、明示的なリトライ無しに 403 の状態が解除されることはない。
  const [forbiddenSessions, setForbiddenSessions] = useState<
    ReadonlySet<string>
  >(new Set());
  // 【補足】revision を +1 すると読み込み用 useEffect の依存配列が変わり、再読み込みが走る
  // （タイマーやリトライから再取得を起動するための仕掛け）。
  const [revision, setRevision] = useState(0);
  const loadFailures = useRef(0);
  // Actions hidden because the service reported them ended when answered. A
  // read that still lists one shows it again, so a wrong report cannot hide
  // an approvable Action.
  // 回答時にサービスが「終了済み」と報告したため隠したアクション。その後の読み込みでまだ一覧に
  // 含まれていれば再表示する。誤った報告によって承認可能なアクションが隠れたままにならないようにするため。
  const endedAnswers = useRef(new Set<string>());
  // 【補足】inFlight: 送信中のアクションキー → owner。同じアクションへの二重送信を防ぐ。
  const inFlight = useRef(new Map<string, typeof owner>());
  // 【補足】trigger: 承認の変化（action_updated）または欠落（stream_gap）イベントの最新 id。
  // この値が変わると読み込み用 useEffect が再実行される。
  const trigger = useMemo(() => {
    let last = 0;
    for (const event of events) {
      if (event.type === 'action_updated' || event.type === 'stream_gap') {
        last = event.id;
      }
    }
    return last;
  }, [events]);

  // 【補足】owner（セッションや接続先）が変わったら、セッション固有の状態をすべて初期化する。
  useEffect(() => {
    setAnswered(new Set());
    setLoadError(undefined);
    setAnswerErrors(new Map());
    setDrafts(new Map());
    setSelection(undefined);
    setSubmitting(new Set());
    loadFailures.current = 0;
    endedAnswers.current.clear();
  }, [owner]);

  useEffect(() => {
    setForbiddenSessions(new Set());
  }, [credentials]);

  // 【補足】保留中承認を読み込むメインの副作用。依存値（trigger, revision, owner など）が変わるたびに実行される。
  // AbortController で前回のリクエストを中断し、クリーンアップ関数（return () => ...）で
  // 中断とタイマー解除を行う。これによりアンマウント後やセッション切り替え後の古い結果を無視できる。
  useEffect(() => {
    if (!reader || !sessionId) {
      setPending({ actions: [] });
      // A withdrawn reader is not a failed read: a restored reader gets the
      // whole retry budget back instead of a single attempt with no ladder.
      // reader が取り下げられたのは読み込み失敗ではない: reader が復活したら、段階的リトライ無しの
      // 1 回きりの試行ではなく、リトライ回数の枠をすべて取り戻す。
      loadFailures.current = 0;
      return undefined;
    }
    if (includeChildren && !visible) return undefined;
    if (enabled === undefined) {
      // So is a reload, which is how a user retries from the page: the
      // reader comes back with the same Session and a fresh retry budget.
      // リロードも同様（ユーザーがページからリトライする手段がリロードである）:
      // reader は同じセッションとまっさらなリトライ枠で戻ってくる。
      loadFailures.current = 0;
      return undefined;
    }
    const abort = new AbortController();
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    reader
      .listPending(sessionId, {
        clientId,
        signal: abort.signal,
        ...(includeChildren ? { includeChildren: true } : {}),
      })
      .then((actions) => {
        // 【補足】中断済み、または owner が変わった後に届いた応答は捨てる（競合状態の防止）。
        if (abort.signal.aborted || ownerRef.current !== owner) return;
        loadFailures.current = 0;
        setPending({ owner, actions });
        setLoadError(undefined);
        const stillListed = actions
          .map(managedActionKey)
          .filter((id) => endedAnswers.current.has(id));
        endedAnswers.current.clear();
        if (stillListed.length > 0) {
          setAnswered((current) => {
            const next = new Set(current);
            for (const id of stillListed) next.delete(id);
            return next;
          });
        }
        // 【補足】一覧から消えたアクションのエラーや下書きは不要なので掃除する。
        const listed = new Set(actions.map(managedActionKey));
        setAnswerErrors(
          (current) => new Map([...current].filter(([key]) => listed.has(key))),
        );
        setDrafts(
          (current) => new Map([...current].filter(([key]) => listed.has(key))),
        );
        if (includeChildren) {
          retryTimer = setTimeout(
            () => setRevision((value) => value + 1),
            3_000,
          );
        }
      })
      .catch((failure: unknown) => {
        if (abort.signal.aborted || ownerRef.current !== owner) return;
        setLoadError(failure);
        // A 4xx the service will answer the same way every time is not a
        // hiccup: retrying it only burns requests, and the Retry button would
        // keep offering an attempt that cannot succeed. Timeouts and rate
        // limits still back off as before.
        // サービスが毎回同じ応答を返す 4xx は一時的な不調ではない: リトライはリクエストを浪費するだけで、
        // リトライボタンも成功し得ない試行を提示し続けることになる。タイムアウトやレート制限は
        // 従来どおりバックオフして再試行する。
        // 【補足】待ち時間は 2 秒 → 5 秒 → 10 秒。それを使い切ったら通常は止めるが、
        // includeChildren（ポーリング）時は 10 秒間隔で続ける。
        if (isNonRetryableClientError(failure)) return;
        const delay =
          LOAD_RETRY_DELAYS_MS[loadFailures.current] ??
          (includeChildren ? 10_000 : undefined);
        loadFailures.current += 1;
        if (delay !== undefined) {
          retryTimer = setTimeout(
            () => setRevision((value) => value + 1),
            delay,
          );
        }
      });
    return () => {
      abort.abort();
      clearTimeout(retryTimer);
    };
  }, [
    reader,
    enabled,
    sessionId,
    clientId,
    trigger,
    revision,
    owner,
    includeChildren,
    visible,
  ]);

  // 【補足】最も早く期限切れになる承認の時刻に合わせてタイマーを仕掛け、期限 + 猶予後に再読み込みする。
  const earliestExpiry = pending.actions.length
    ? Math.min(...pending.actions.map((action) => action.expiresAt))
    : undefined;
  useEffect(() => {
    if (earliestExpiry === undefined) return undefined;
    const timer = setTimeout(
      () => setRevision((value) => value + 1),
      Math.max(0, earliestExpiry - Date.now()) + EXPIRY_GRACE_MS,
    );
    return () => clearTimeout(timer);
  }, [earliestExpiry]);

  const actions = useMemo(
    () => (pending.owner === owner ? pending.actions : []),
    [pending.owner, pending.actions, owner],
  );
  // `pending.owner` is set by the success branch of a read only.
  // `pending.owner` は読み込みの成功時にのみ設定される（＝一度でも成功したかの判定に使える）。
  // 【補足】available: 回答済みを除き、作成時刻 → セッション ID → アクション ID の順で安定ソートした一覧。
  // `||` で比較結果をつないでいるのは、前の比較が 0（同順位）のときだけ次の比較を使うため。
  const loaded = pending.owner === owner;
  const available = useMemo(
    () =>
      actions
        .filter((entry) => !answered.has(managedActionKey(entry)))
        .sort(
          (left, right) =>
            (left.createdAt ?? Number.MAX_SAFE_INTEGER) -
              (right.createdAt ?? Number.MAX_SAFE_INTEGER) ||
            left.sessionId.localeCompare(right.sessionId) ||
            left.actionId.localeCompare(right.actionId),
        ),
    [actions, answered],
  );
  // 【補足】ユーザーが選択したアクションを優先し、無ければ先頭を表示対象にする。
  const action =
    available.find(
      (entry) =>
        selection?.owner === owner &&
        actionSelectionKey(entry) === selection.key,
    ) ?? available[0];
  const selectedKey = action && managedActionKey(action);
  const selectedIdentity = action && actionSelectionKey(action);
  useEffect(() => {
    if (
      selectedIdentity &&
      (selection?.owner !== owner || selection.key !== selectedIdentity)
    )
      setSelection({ owner, key: selectedIdentity });
  }, [owner, selectedIdentity, selection]);
  // 【補足】useCallback 内のコールバックから常に最新の値を参照するための ref
  // （コールバックを作り直さずに済むので、依存配列を小さく保てる）。
  const current = useRef({ owner, actions, answered, reader });
  current.current = { owner, actions, answered, reader };

  const select = useCallback(
    (target: ManagedAgentPendingAction) => {
      const key = managedActionKey(target);
      if (
        current.current.owner === owner &&
        !current.current.answered.has(key) &&
        current.current.actions.some((entry) => managedActionKey(entry) === key)
      )
        setSelection({ owner, key: actionSelectionKey(target) });
    },
    [owner],
  );

  const setQuestionDraft = useCallback(
    (target: ManagedAgentPendingAction, draft: ManagedQuestionDraft) => {
      const key = managedActionKey(target);
      if (
        current.current.owner === owner &&
        !current.current.answered.has(key) &&
        current.current.actions.some(
          (entry) =>
            entry.kind === 'question' && managedActionKey(entry) === key,
        )
      )
        setDrafts((current) => new Map(current).set(key, draft));
    },
    [owner],
  );

  // 【補足】アクションへの回答を送信する。処理の流れ:
  // 1) owner 不一致・対象なし・送信中なら 'skipped'
  // 2) 質問以外（承認）は楽観的に回答済みとして先に隠す
  // 3) 質問なら回答を正規化し、内容から冪等キーを計算（同じ回答の再送をサーバーで重複排除できる）
  // 4) actionReader.respond で送信し、成功なら回答済みにして再読み込み
  // 5) 失敗時: 403(action_forbidden) はセッション単位で記録、終了済みコードなら 'ended'、
  //    それ以外は回答済みを取り消してエラーを表示し、例外を再送出
  // 6) finally で送信中フラグを解除
  const respond = useCallback(
    async (
      requested: ManagedAgentPendingAction,
      response: ManagedAgentActionResponse,
      options?: ManagedActionRespondOptions,
    ): Promise<ManagedActionRespondOutcome> => {
      if (current.current.owner !== owner) return 'skipped';
      const key = managedActionKey(requested);
      const target = current.current.actions.find(
        (entry) =>
          managedActionKey(entry) === key && !current.current.answered.has(key),
      );
      const actionReader = current.current.reader;
      if (!target || !actionReader) return 'skipped';
      if (inFlight.current.get(key) === owner) return 'skipped';
      inFlight.current.set(key, owner);
      setSubmitting((current) => new Set(current).add(key));
      const isPending = () =>
        current.current.owner === owner &&
        current.current.actions.some(
          (entry) => managedActionKey(entry) === key,
        );
      if (target.kind !== 'question')
        setAnswered((current) => new Set(current).add(key));
      try {
        if ((target.kind === 'question') !== (typeof response !== 'string')) {
          throw new Error('Action response kind does not match the request');
        }
        const submitted =
          target.kind === 'question' && typeof response !== 'string'
            ? {
                kind: 'question' as const,
                answers: canonicalQuestionAnswers(target, response.answers),
              }
            : response;
        const idempotencyKey =
          target.kind === 'question' && typeof submitted !== 'string'
            ? await questionResponseKey(target, submitted.answers)
            : `${target.actionId}:${submitted}`;
        if (!isPending()) return 'skipped';
        await actionReader.respond(target, submitted, {
          clientId,
          idempotencyKey,
          ...options,
        });
        // The send already completed; even if a concurrent re-list dropped the
        // action before the response settled, report `'responded'` rather than
        // `'skipped'` so callers do not treat a delivered answer as refused.
        // 送信はすでに完了している。応答が確定する前に並行した再一覧取得でアクションが消えていたとしても、
        // `'skipped'` ではなく `'responded'` を返す。呼び出し側が届いた回答を拒否扱いしないようにするため。
        if (!isPending()) return 'responded';
        setAnswered((current) => new Set(current).add(key));
        setAnswerErrors((current) => {
          const next = new Map(current);
          next.delete(key);
          return next;
        });
        setDrafts((current) => {
          const next = new Map(current);
          next.delete(key);
          return next;
        });
        setRevision((value) => value + 1);
        return 'responded';
      } catch (failure) {
        if (
          typeof failure === 'object' &&
          failure !== null &&
          'code' in failure &&
          (failure as { code?: unknown }).code === 'action_forbidden' &&
          ownerRef.current.credentials === credentials
        ) {
          // Responding requires the Session's owner or a Workspace operator,
          // which the service decides from the viewer's Workspace role row
          // rather than the Action, and it checks that row before it checks
          // that the Action still exists. So the refusal is recorded even
          // when a re-read has already dropped the refused Action, and it
          // covers every later approval of the Session the answer was aimed
          // at — not the one now selected.
          // 回答にはセッションの所有者またはワークスペース運用者である必要があり、サービスはそれを
          // アクションではなく閲覧者のワークスペースのロール行から判断する。しかも、アクションがまだ存在するかを
          // 確認するより先にロール行を確認する。そのため、再読み込みで拒否されたアクションがすでに消えていても
          // 拒否は記録され、その記録は（今選択中のセッションではなく）回答の宛先だったセッションの
          // 以降のすべての承認に適用される。
          setForbiddenSessions((current) =>
            new Set(current).add(target.sessionId),
          );
        }
        if (!isPending()) throw failure;
        if (endedAction(failure)) {
          // No retry can succeed, so keep the card hidden and read the list
          // again instead of offering an answer the service will refuse.
          // どのリトライも成功し得ないので、カードは隠したままにし、サービスが拒否する回答を提示する代わりに
          // 一覧を読み直す。
          endedAnswers.current.add(key);
          setAnswered((current) => new Set(current).add(key));
          setAnswerErrors((current) => {
            const next = new Map(current);
            next.delete(key);
            return next;
          });
          setDrafts((current) => {
            const next = new Map(current);
            next.delete(key);
            return next;
          });
          setRevision((value) => value + 1);
          return 'ended';
        }
        setAnswered((current) => {
          const next = new Set(current);
          next.delete(key);
          return next;
        });
        setAnswerErrors((current) => new Map(current).set(key, failure));
        throw failure;
      } finally {
        if (inFlight.current.get(key) === owner) inFlight.current.delete(key);
        if (ownerRef.current === owner)
          setSubmitting((current) => {
            const next = new Set(current);
            next.delete(key);
            return next;
          });
      }
    },
    [clientId, owner, credentials],
  );

  const retry = useCallback(() => {
    loadFailures.current = 0;
    // One explicit retry re-probes every refusal latched this mount: the
    // role row each of them was decided from can be raised while the page
    // stays open, and the refused Session is not necessarily the selected
    // one.
    // 明示的なリトライ 1 回で、このマウント中にラッチされたすべての拒否を再確認する: それぞれの判断根拠となった
    // ロール行はページを開いたまま引き上げられ得るし、拒否されたセッションが選択中のものとは限らないため。
    setForbiddenSessions((current) =>
      current.size === 0 ? current : new Set(),
    );
    setRevision((value) => value + 1);
  }, []);

  // 【補足】respondForbidden は、子セッションも含める場合は選択中アクションのセッション、
  // そうでなければ現在のセッションが拒否済みかどうかで判定する。
  return {
    actions: available,
    action,
    select,
    questionDraft: selectedKey
      ? (drafts.get(selectedKey) ?? EMPTY_QUESTION_DRAFT)
      : EMPTY_QUESTION_DRAFT,
    setQuestionDraft,
    submitting: selectedKey !== undefined && submitting.has(selectedKey),
    loadError,
    loaded,
    answerError: selectedKey ? answerErrors.get(selectedKey) : undefined,
    respondForbidden: includeChildren
      ? action !== undefined && forbiddenSessions.has(action.sessionId)
      : sessionId !== undefined && forbiddenSessions.has(sessionId),
    respond,
    retry,
  };
}
