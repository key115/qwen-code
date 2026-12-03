// 【補足】このファイルの役割: daemon アダプターにおける「意図（intent）」のライフサイクル
// エンジン。ユーザー操作（送信 submit / 中断 cancel / 承認 approval / 質問回答 question）を
// 1 回の「試行（operation）」として記録し、次の 2 つを厳密に分けて管理する。
//   - 受理（admission）: HTTP リクエスト（POST）がサーバーに受け付けられたか
//   - 確立（establishment）: 実際にその効果が起きたという証拠（イベント）が届いたか
// 「POST が 200 を返した」だけでは効果が起きたとはみなさない、というのが中心の不変条件。
// 利用元: ./chat-controller.ts の createDaemonChatController() がこのエンジンを生成し、
// daemon のイベント（ターン終了・承認適用）を settle() 系メソッドへ流し込む。
// 状態の導出・保持ルール自体は ../chat-core/intent.ts（resolveIntent, retainOperations,
// deriveChatPhase）にある。
// 操作行の状態遷移: pending（POST 送信中）→ running/unsettled（受理済み・証拠待ち）
//   → established（確立）または failed（失敗）。rejected の場合は行ごと削除される。

import type {
  Admission,
  ChatOperation,
  ChatPhase,
  IntentKind,
  IntentResult,
  IntentTarget,
  OperationState,
} from '../chat-core/contract.js';
import {
  acknowledgeOperation,
  deriveChatPhase,
  resolveIntent,
  retainOperations,
  type OutcomeWitness,
} from '../chat-core/intent.js';

/**
 * Transport dispatch for one intent. It resolves to an admission only; the
 * resolution of this promise is never evidence that the intended effect is
 * established. Outcome evidence arrives separately through {@link
 * DaemonChatIntents.settle}.
 *
 * 日本語
 * 1 つの意図に対するトランスポート送信関数。結果として「受理（admission）」だけを返す。
 * この Promise が解決しても、意図した効果が確立した証拠にはならない。結果の証拠は
 * {@link DaemonChatIntents.settle} を通じて別経路で届く。
 */
export type IntentTransport = () => Promise<Admission>;

/**
 * One dispatched attempt and the identity that binds its settlement evidence.
 * The adapter must record the operation id next to the backend identity of the
 * request it just made, so an incoming event can name the attempt it belongs
 * to. Binding the id after the event arrives cannot authenticate it.
 *
 * 日本語
 * 送信された 1 回の試行と、その決着の証拠を結び付けるための識別子。アダプターは、
 * 直前に行ったリクエストのバックエンド側識別子（promptId など）の横に operationId を
 * 記録しておく必要がある。そうすれば届いたイベントがどの試行に属するかを特定できる。
 * イベントが届いた後で id を結び付けても、それが本当にその試行のものだとは保証できない。
 */
export interface DaemonIntentDispatch {
  readonly operationId: string;
  readonly result: IntentResult;
}

// 【補足】エンジン内部で追跡する試行 1 件分の状態。operation は UI に公開される行、
// それ以外のフィールドは内部の判断用。
interface TrackedIntent {
  operation: ChatOperation;
  admission: Admission;
  // Evidence that arrived while the transport was still in flight; applied
  // once admission resolves so a settlement emitted before the POST response
  // is not discarded.
  // （訳）トランスポートがまだ送信中の間に届いた証拠。受理が確定した時点で適用し、
  // POST の応答より先に発行された決着イベントを捨てないようにする。
  witness?: OutcomeWitness;
  // Set when the attempt is abandoned; a late transport response must not
  // revive a terminalized attempt.
  // （訳）試行が放棄（abandon）されたときに立てる。遅れて届いた応答で、終了済みの試行を
  // 復活させてはならない。
  abandoned?: boolean;
  // Set when an approval's positive witness was forced to 'none' because its
  // request is not live; such a decision can never establish and is given a
  // terminal exit so it does not leak a permanent non-terminal row.
  // （訳）承認の肯定的な証拠が、その要求がもう有効（live）でないために 'none' へ
  // 置き換えられたときに立てる。こうした決定は決して確立しないので、終了状態へ移して
  // 永久に終わらない行が残る（リーク）のを防ぐ。
  superseded?: boolean;
}

export interface DaemonChatIntents {
  /**
   * In-flight and recently settled intents, bounded by the contract retention.
   * The snapshot identity is stable between state changes so it can back a
   * `useSyncExternalStore` cache.
   *
   * 日本語
   * 送信中および最近決着した意図の一覧。件数は契約上の保持ルールで制限される。
   * 状態が変わらない限りスナップショット配列の同一性（参照）は変わらないので、
   * React の `useSyncExternalStore` のキャッシュとして使える。
   */
  readonly operations: readonly ChatOperation[];
  /** `cancelling` is derived from an unestablished cancel operation. （`cancelling` フェーズは、まだ確立していない cancel 操作から導出される。） */
  phase(settled: 'idle' | 'failed'): ChatPhase;
  /**
   * Dispatch an intent's transport and report admission. The attempt is
   * recorded as `pending` before the transport runs, so the row exists (and
   * evidence can bind to it) while the request is in flight, and rows stay in
   * dispatch order. The outcome is `unsettled` until authoritative evidence
   * arrives via {@link settle}; a resolved transport alone never produces
   * `established`.
   *
   * 日本語
   * 意図のトランスポートを送信し、受理結果を報告する。試行はトランスポート実行前に
   * `pending` として記録されるので、リクエスト送信中でも行が存在し（証拠を結び付けられる）、
   * 行は送信順に並ぶ。権威ある証拠が {@link settle} 経由で届くまで結果は `unsettled`。
   * トランスポートが解決しただけでは決して `established` にならない。
   */
  dispatch(
    kind: IntentKind,
    target: IntentTarget,
    transport: IntentTransport,
  ): Promise<DaemonIntentDispatch>;
  /**
   * Apply authoritative outcome evidence to the attempt it belongs to. The
   * witness is bound to one dispatched operation, so a late witness for a
   * finished attempt cannot establish a later attempt that shares the same
   * visible target. Unknown or already-terminal operations are a no-op.
   * For approvals a *settled* decision establishes only while its request is
   * still live; a superseded or unidentified request never establishes, while
   * negative evidence still terminalizes the attempt.
   *
   * 日本語
   * 権威ある結果の証拠を、それが属する試行に適用する。証拠は送信済みの 1 つの操作に
   * 結び付くので、終わった試行への遅延証拠が、同じ表示対象を共有する後続の試行を
   * 確立させることはない。未知または終了済みの操作に対しては何もしない。
   * 承認の場合、*settled* の決定はその要求がまだ有効な間だけ確立する。置き換えられた
   * （superseded）要求や識別できない要求は確立しないが、否定的な証拠なら試行を終了させる。
   */
  settle(
    operationId: string,
    witness: OutcomeWitness,
  ): IntentResult | undefined;
  /**
   * Apply decision evidence to the request's active (non-terminal) approval or
   * question attempt, freezing currency when the evidence arrives even though
   * the attempt's operation id is not yet bound (its POST is still in flight).
   * The daemon decision event names only the request, so the correlation is
   * request-level. No active matching attempt is a no-op, so a late event for a
   * finished attempt is not retained.
   *
   * 日本語
   * 決定の証拠を、その要求に対応するアクティブな（未終了の）承認/質問の試行に適用する。
   * 試行の operationId がまだ結び付いていなくても（POST 送信中でも）、証拠が届いた時点で
   * 要求の有効性（currency）判定を確定させる。daemon の決定イベントは要求しか示さないため、
   * 対応付けは要求単位になる。該当するアクティブな試行がなければ何もしないので、
   * 終わった試行への遅延イベントは保持されない。
   */
  settleDecisionRequest(
    requestId: string,
    witness: OutcomeWitness,
  ): IntentResult | undefined;
  /**
   * Give an attempt whose admission can never be confirmed (a thrown transport
   * leaves it `unknown`) an exit: terminalize it as `failed`, never
   * `established`, so it stops holding the phase open. Unknown ids,
   * already-terminal attempts, and attempts with a confirmed admission are a
   * no-op — a live accepted turn must keep its chance to settle. While the POST
   * is in flight, held `settled` evidence also blocks abandon (it may yet land
   * on an accepted admission); once admission resolves `unknown` the held
   * witness can never certify, so the attempt stays abandonable.
   *
   * 日本語
   * 受理を確認できない試行（トランスポートが例外を投げて `unknown` のまま）に出口を与える:
   * `established` ではなく `failed` として終了させ、フェーズを開いたままにしないようにする。
   * 未知の id、終了済みの試行、受理が確定している試行に対しては何もしない
   * （受理済みの生きたターンには決着の機会を残す必要がある）。POST 送信中に `settled` の
   * 証拠を保持している場合も放棄を拒否する（受理済みになって確立する可能性があるため）。
   * 受理が `unknown` で確定した後は、保持中の証拠が確立に至ることはないので放棄可能のままとなる。
   */
  abandon(operationId: string): IntentResult | undefined;
  /**
   * Release a terminal row once the surface has consumed it. Non-terminal rows
   * are kept; terminal rows stay readable until acknowledged.
   *
   * 日本語
   * UI が終了済みの行を消費した後に、その行を解放する。未終了の行は残す。
   * 終了済みの行は確認（acknowledge）されるまで読み取り可能なまま残る。
   */
  acknowledge(operationId: string): void;
  /**
   * Track whether an approval request is still valid (not superseded). The
   * daemon keeps several permission requests pending at once, so currency is a
   * set, not a single "newest" id. Mark a request live when it arrives and
   * not-live only when it is superseded or cancelled — not when it is answered;
   * the engine releases the identity itself once the decision settles, so a
   * decision establishes while its request has not been superseded.
   *
   * 日本語
   * 承認要求がまだ有効か（置き換えられていないか）を追跡する。daemon は複数の権限要求を
   * 同時に保留できるので、有効性は単一の「最新 id」ではなく集合で管理する。要求が届いたら
   * live にし、置き換え・取り消しのときだけ not-live にする（回答されたときではない）。
   * 決定が決着した時点でエンジン自身が識別子を解放するので、要求が置き換えられていない
   * 間に届いた決定は確立できる。
   */
  setApprovalRequestLive(requestId: string, live: boolean): void;
}

// 【補足】解決結果（outcome）から操作行の状態（OperationState）を求める。
function stateFor(
  kind: IntentKind,
  outcome: IntentResult['outcome'],
): OperationState {
  if (outcome === 'established') return 'established';
  if (outcome === 'failed') return 'failed';
  // Admitted but no witness yet: a submit is a turn in flight, everything
  // else is awaiting settlement.
  // （訳）受理済みだが証拠がまだない: submit なら進行中のターン（running）、
  // それ以外は決着待ち（unsettled）。
  return kind === 'submit' ? 'running' : 'unsettled';
}

function isTerminal(state: OperationState): boolean {
  return state === 'established' || state === 'failed';
}

/**
 * The daemon adapter's intent lifecycle core. It keeps admission (transport)
 * and outcome (evidence) separate so the shared contract's
 * admission-is-not-establishment invariant holds for daemon chat intents.
 *
 * 日本語
 * daemon アダプターの意図ライフサイクルの中核。受理（トランスポート）と結果（証拠）を
 * 分けて保持し、共有契約の「受理は確立ではない」という不変条件を daemon チャットの意図でも
 * 満たす。
 * 【補足】クラスではなくクロージャ（関数内のローカル変数）で状態を隠蔽するファクトリー関数。
 * Java でいえば private フィールドを持つ匿名クラスのインスタンスを返すのに近い。
 */
export function createDaemonChatIntents(): DaemonChatIntents {
  let tracked: TrackedIntent[] = [];
  const liveApprovalRequests = new Set<string>();
  let snapshot: readonly ChatOperation[] = [];
  let nextId = 0;
  // 【補足】tracked: 内部ログ（全追跡中の試行）、liveApprovalRequests: 有効な承認要求 id の集合、
  // snapshot: UI に公開する保持済み操作行の配列（rebuild() のときだけ作り直す）、
  // nextId: operationId 採番用カウンター。

  const rebuild = (): void => {
    const retained = retainOperations(
      tracked.map((intent) => intent.operation),
    );
    // Drop superseded terminal rows from the internal log too, so acknowledging
    // the latest terminal row cannot resurrect an older one on the next rebuild.
    // （訳）置き換えられた終了済みの行は内部ログからも削除する。そうしないと、最新の終了行を
    // acknowledge した後の次の rebuild で、古い終了行が復活してしまう。
    const keptIds = new Set(retained.map((operation) => operation.id));
    tracked = tracked.filter((intent) => keptIds.has(intent.operation.id));
    snapshot = retained;
  };
  const find = (operationId: string): TrackedIntent | undefined =>
    tracked.find((intent) => intent.operation.id === operationId);
  // A superseded approval never establishes on positive evidence: the decision
  // must apply to a request that is still live. Negative evidence is not
  // rewritten, so a decision that genuinely failed terminalizes. Currency is
  // judged when the evidence settles, not when the transport later resolves.
  //
  // 日本語
  // 置き換えられた承認は肯定的な証拠があっても確立しない: 決定は有効な要求に対して
  // 適用されなければならない。否定的な証拠は書き換えないので、本当に失敗した決定は終了する。
  // 有効性は、後でトランスポートが解決した時点ではなく、証拠が決着した時点で判断する。
  // 【補足】approval かつ 'settled' で、要求が live 集合にない場合だけ 'none' に弱める。
  const narrowWitness = (
    intent: TrackedIntent,
    witness: OutcomeWitness,
  ): OutcomeWitness => {
    const { kind, target } = intent.operation;
    return kind === 'approval' &&
      witness === 'settled' &&
      (target.requestId === undefined ||
        !liveApprovalRequests.has(target.requestId))
      ? 'none'
      : witness;
  };
  // Applies an already-narrowed witness; the caller freezes the currency
  // judgment at settle time so the in-flight path cannot re-judge it later.
  // （訳）すでに絞り込み済みの証拠を適用する。有効性の判断は呼び出し側が settle 時点で
  // 確定させるので、送信中経路が後で判断し直すことはない。
  const applyEvidence = (
    intent: TrackedIntent,
    witness: OutcomeWitness,
  ): IntentResult => {
    const { kind, target } = intent.operation;
    const result = resolveIntent(intent.admission, witness, target);
    // A superseded decision can never establish; give it a terminal exit so it
    // does not leak a permanent non-terminal row. The returned outcome stays
    // unsettled, so the decision still never certifies.
    // （訳）置き換えられた決定は確立しえないので、終了状態（failed）を与えて永久に未終了の行が
    // 残らないようにする。返す outcome は unsettled のままなので、決定が確立扱いになることはない。
    const state = intent.superseded ? 'failed' : stateFor(kind, result.outcome);
    intent.operation = { ...intent.operation, state };
    // An established decision is no longer pending: release its request
    // identity here so both the settle and the in-flight evidence paths do it.
    // A failed decision does not supersede its request, so it keeps the
    // identity live and a retry can still establish.
    //
    // 日本語
    // 確立した決定はもう保留中ではないので、ここで要求の識別子を解放する（settle 経路と
    // 送信中の証拠経路の両方がここを通る）。失敗した決定は要求を置き換えないので、
    // 識別子は live のまま残り、再試行で確立できる。
    if (
      kind === 'approval' &&
      target.requestId !== undefined &&
      intent.operation.state === 'established'
    ) {
      liveApprovalRequests.delete(target.requestId);
    }
    return result;
  };

  // The shared settlement core: freeze currency now, retain the narrowed
  // witness while the POST is in flight, and apply it once admission resolves.
  // Both the operation-id entry point and the request-id entry point use it so
  // an in-flight decision is judged when its evidence arrives, not later.
  //
  // 日本語
  // 決着処理の共通中核: 有効性を今この時点で確定させ、POST 送信中なら絞り込んだ証拠を
  // 保持し、受理が確定したら適用する。operationId 起点（settle）と requestId 起点
  // （settleDecisionRequest）の両方がこれを使うので、送信中の決定は後ではなく証拠到着時に判断される。
  const settleIntent = (
    intent: TrackedIntent,
    witness: OutcomeWitness,
  ): IntentResult | undefined => {
    if (isTerminal(intent.operation.state)) return undefined;
    const narrowed = narrowWitness(intent, witness);
    // Monotonic freeze: a row already validly settled (settled witness, not
    // superseded) must not be weakened by a later duplicate delivery that
    // judges the request superseded. Upgrades (superseded -> live) still apply
    // below, so a re-delivery that judges the request live again recovers it.
    //
    // 日本語
    // 単調な確定（monotonic freeze）: すでに正しく決着した行（settled の証拠で、置き換えなし）を、
    // 要求が置き換えられたと判断する後続の重複配信で弱めてはならない。逆方向の格上げ
    // （superseded → live）は下で適用されるので、要求を再び live と判断する再配信で回復できる。
    if (
      intent.witness === 'settled' &&
      !intent.superseded &&
      narrowed === 'none'
    ) {
      return resolveIntent(
        intent.admission,
        intent.witness,
        intent.operation.target,
      );
    }
    intent.witness = narrowed;
    // Recompute on every settle that applies: a re-delivered decision may
    // judge the request live again, and a stale flag would publish a state
    // that disagrees with the returned outcome and skip the identity release.
    //
    // 日本語
    // 適用される settle のたびに再計算する: 再配信された決定が要求を再び live と判断する
    // ことがあり、古いフラグのままだと、返す outcome と食い違う状態を公開したり、
    // 識別子の解放を飛ばしたりしてしまう。
    intent.superseded =
      intent.operation.kind === 'approval' &&
      witness === 'settled' &&
      narrowed === 'none';
    // While the POST is in flight the row stays pending: the evidence is
    // retained and applied by dispatch once admission resolves, so a submit
    // does not leave 'submitting' before it was admitted.
    //
    // 日本語
    // POST 送信中は行を pending のまま保つ: 証拠は保持しておき、受理が確定した時点で
    // dispatch が適用する。これにより submit が受理前に 'submitting' 状態を抜けることはない。
    if (intent.operation.state === 'pending') {
      return resolveIntent(intent.admission, narrowed, intent.operation.target);
    }
    const result = applyEvidence(intent, narrowed);
    rebuild();
    return result;
  };

  return {
    get operations() {
      return snapshot;
    },
    phase(settled) {
      return deriveChatPhase(snapshot, settled);
    },
    setApprovalRequestLive(requestId, live) {
      if (live) liveApprovalRequests.add(requestId);
      else liveApprovalRequests.delete(requestId);
    },
    async dispatch(kind, target, transport) {
      const operationId = `daemon-intent-${++nextId}`;
      // Snapshot the target so a caller that keeps and mutates its object
      // cannot retarget the recorded attempt after dispatch.
      // （訳）対象オブジェクトのコピーを凍結して保存する。呼び出し側が元のオブジェクトを保持して
      // 書き換えても、送信後に記録済みの試行の対象が変わらないようにするため。
      const recordedTarget = Object.freeze({ ...target });
      // Record the attempt before the transport runs so the row exists while
      // the request is in flight and rows stay in dispatch order (retention
      // keeps the latest terminal row by position).
      //
      // 日本語
      // トランスポート実行前に試行を記録する。これにより送信中も行が存在し、行は送信順に並ぶ
      // （保持ルールは位置に基づいて最新の終了行を残すため、順序が重要）。
      // 【補足】transport() が例外を投げた場合は受理不明（'unknown'）として扱う。
      const intent: TrackedIntent = {
        operation: {
          id: operationId,
          kind,
          state: 'pending',
          target: recordedTarget,
        },
        admission: 'unknown',
      };
      tracked = [...tracked, intent];
      rebuild();
      let admission: Admission;
      try {
        admission = await transport();
      } catch {
        admission = 'unknown';
      }
      if (intent.abandoned) {
        // A late transport response must not revive an attempt that was
        // abandoned while the POST was in flight. A rejected response still
        // drops the row: rejected requests are never tracked as operations.
        //
        // 日本語
        // POST 送信中に放棄された試行を、遅れて届いた応答で復活させてはならない。ただし
        // rejected の応答なら行を削除する: 拒否されたリクエストは操作として追跡しない。
        if (admission === 'rejected') {
          tracked = tracked.filter(
            (entry) => entry.operation.id !== operationId,
          );
          rebuild();
          return {
            operationId,
            result: resolveIntent('rejected', 'none', recordedTarget),
          };
        }
        rebuild();
        return {
          operationId,
          result: resolveIntent(admission, 'failed', recordedTarget),
        };
      }
      if (admission === 'rejected') {
        // Rejected requests carry no outcome and are not tracked, so settling
        // this id is a no-op.
        // （訳）拒否されたリクエストは結果を持たず追跡もしないので、この id に対する settle は何もしない。
        tracked = tracked.filter((entry) => entry.operation.id !== operationId);
        rebuild();
        return {
          operationId,
          result: resolveIntent('rejected', 'none', recordedTarget),
        };
      }
      // Transport acceptance is admission only. Apply any evidence that
      // arrived while the POST was in flight; otherwise the witness is 'none'
      // and the outcome stays unsettled until evidence arrives.
      //
      // 日本語
      // トランスポートの受け付けは「受理」にすぎない。POST 送信中に届いた証拠があればここで
      // 適用する。なければ証拠は 'none' で、証拠が届くまで結果は unsettled のまま。
      intent.admission = admission;
      const result = applyEvidence(intent, intent.witness ?? 'none');
      rebuild();
      return { operationId, result };
    },
    settle(operationId, witness) {
      const intent = find(operationId);
      if (!intent) return undefined;
      return settleIntent(intent, witness);
    },
    settleDecisionRequest(requestId, witness) {
      // Route decision evidence to the request's active (non-terminal) attempt
      // rather than a stale bound id, so an in-flight retry's evidence is not
      // applied to the previous terminal attempt. The daemon decision event
      // names only the request, so the correlation is request-level.
      //
      // 日本語
      // 決定の証拠は、古い結び付け済み id ではなく、その要求のアクティブな（未終了の）試行へ
      // 振り分ける。これにより送信中の再試行の証拠が、前の終了済み試行に適用されることはない。
      // daemon の決定イベントは要求しか示さないので、対応付けは要求単位。
      // 【補足】ループは最後まで回るので、該当が複数あれば最も新しい（後ろの）試行が選ばれる。
      let active: TrackedIntent | undefined;
      for (const intent of tracked) {
        if (
          intent.operation.kind !== 'approval' &&
          intent.operation.kind !== 'question'
        ) {
          continue;
        }
        if (intent.operation.target.requestId !== requestId) continue;
        if (isTerminal(intent.operation.state)) continue;
        active = intent;
      }
      if (!active) return undefined;
      return settleIntent(active, witness);
    },
    abandon(operationId) {
      const intent = find(operationId);
      if (!intent) return undefined;
      if (isTerminal(intent.operation.state)) return undefined;
      // While the POST is still in flight, held settled evidence may yet land
      // on an accepted admission, so refuse to abandon. Once admission resolves
      // unknown (the transport threw) the held witness can never certify, so the
      // row must stay abandonable or the phase latches forever.
      //
      // 日本語
      // POST がまだ送信中なら、保持中の settled 証拠が受理済みの応答に乗って確立する可能性が
      // あるので放棄を拒否する。受理が unknown で確定した（トランスポートが例外を投げた）後は
      // 保持中の証拠で確立することはないので、放棄可能でなければフェーズが永久に固まってしまう。
      if (
        intent.operation.state === 'pending' &&
        intent.witness === 'settled'
      ) {
        return undefined;
      }
      // Only an unconfirmable admission may be abandoned; an attempt with a
      // confirmed admission is a live turn whose evidence must still land. An
      // in-flight attempt without settled evidence may be abandoned, and a late
      // accepted response is then discarded.
      //
      // 日本語
      // 放棄できるのは受理を確認できない試行だけ。受理が確定した試行は生きたターンであり、
      // その証拠はまだ届く必要がある。settled の証拠を持たない送信中の試行は放棄でき、
      // その後に遅れて届いた accepted 応答は破棄される。
      if (intent.admission !== 'unknown') return undefined;
      intent.abandoned = true;
      intent.operation = { ...intent.operation, state: 'failed' };
      rebuild();
      return resolveIntent(intent.admission, 'failed', intent.operation.target);
    },
    acknowledge(operationId) {
      const operations = tracked.map((intent) => intent.operation);
      const kept = acknowledgeOperation(operations, operationId);
      if (kept.length === operations.length) return;
      const keptIds = new Set(kept.map((operation) => operation.id));
      tracked = tracked.filter((intent) => keptIds.has(intent.operation.id));
      rebuild();
    },
  };
}
