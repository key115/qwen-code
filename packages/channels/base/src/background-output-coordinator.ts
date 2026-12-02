import type {
  BackgroundResponseContext,
  ChannelWorkflowOrigin,
} from './ChannelAgentBridge.js';
import type { ChannelOutputMode, SessionTarget } from './types.js';
import { sanitizeLogText } from './sanitize.js';

// 【補足】このファイルの役割: エージェントのバックグラウンド処理（サブエージェント、モニター、シェル、
// ワークフロー、他セッションからのメッセージ）が出力したテキストを、チャットへ送る単位にまとめて配信する。
// 出力モードが 'per_turn' / 'per_task' のとき、同じ（セッション, 種類, taskId, turnId）の出力を 1 件に集約し、
// ターン完了時（または最大 10 分の待機後）にまとめて送る。送信失敗は 30 秒間隔で最大 3 回再試行する。
// 呼び出し元: packages/channels/dingtalk/src/DingtalkAdapter.ts が生成し、dispatchBackgroundResponse() から
// dispatch() を、停止時やセッション終了時に drain() を呼ぶ。送り先の解決・実際の送信方法は
// コンストラクタのオプション（コールバック）としてアダプターから注入される（Java の Strategy パターンに近い）。
//
// 【補足】内部状態は 2 段階:
//   1. pending（「駐車中」parked）: 送り先の解決（resolveDelivery、非同期）が終わるまで到着した
//      セグメントを held に溜めておく段階。resolvers は解決処理の同時実行数。
//   2. aggregation（集約）: 送り先が確定し、テキストを溜めて送信待ちの段階。
// 同じキーで新しいターンが始まったときに、まだ送信が終わっていない古い状態は detached* の Set に退避し、
// 新しい状態と混ざらないようにしつつ最後まで送り切る。
// 非同期の解決処理の途中で別セグメントやターン完了通知が届く競合（race）を扱うため、条件分岐が多い。

// 【補足】集約を送らずに待つ最大時間（10 分）、送信/解決の再試行間隔（30 秒）、最大試行回数（3 回）。
const BACKGROUND_OUTPUT_TIMEOUT_MS = 10 * 60 * 1000;
const BACKGROUND_OUTPUT_RETRY_MS = 30 * 1000;
const BACKGROUND_OUTPUT_MAX_RETRIES = 3;

// 【補足】配信先: チャットの送り先（SessionTarget）、表示用の出どころラベル、ワークフロー起動元情報。
export interface BackgroundOutputTarget {
  target: SessionTarget;
  sourceLabel?: string;
  workflowOrigin?: ChannelWorkflowOrigin;
}

// 【補足】アダプターの送信関数に渡す 1 回分の出力。partial は「ターンの出力全体ではない」ことを示し、
// turnComplete はターンが完了しているかどうか。
export interface BackgroundOutputPacket {
  status: string;
  kind: BackgroundResponseContext['kind'];
  label?: string;
  text: string;
  partial: boolean;
  turnComplete: boolean;
}

/**
 * The receipt describes the payload actually sent. A retry of chunks composed
 * before completion must return false so a later terminal result is not lost.
 *
 * 日本語
 * 戻り値の受領情報（receipt）は、実際に送ったペイロードを表す。完了前に組み立てたチャンクを再送した場合は
 * false を返さなければならない。そうしないと、後から来る最終結果が失われる。
 * 【補足】ここでの「false」は戻り値の `turnComplete` を指す。送信関数が「完了扱いで送った」と報告した
 * 場合にだけ completionDelivered が立つ（flushBackgroundResponseAggregationInner 参照）。
 */
export type BackgroundOutputDelivery = (
  output: BackgroundOutputPacket,
) => Promise<{ turnComplete: boolean }>;

// 【補足】アダプターが注入するコールバック群。
//   getTarget: セッションの現在の送り先（同期）。送り先が変わっていないかの確認にも使う。
//   resolveDelivery: 送り先とラベルを非同期に確定する（名前付きセッションの所有ロック待ちなどで待たされることがある）。
//   createDelivery: 確定した送り先へ送る関数を作る。isRetryableError: 再試行に意味がある失敗か。
export interface BackgroundOutputCoordinatorOptions {
  outputMode?: ChannelOutputMode;
  getTarget(
    sessionId: string,
    workflowOrigin?: ChannelWorkflowOrigin,
  ): SessionTarget | undefined;
  getSourceLabel?(
    sessionId: string,
    workflowOrigin?: ChannelWorkflowOrigin,
  ): string | undefined;
  resolveDelivery(
    sessionId: string,
    workflowOrigin?: ChannelWorkflowOrigin,
  ): Promise<BackgroundOutputTarget | undefined>;
  createDelivery(
    sessionId: string,
    target: BackgroundOutputTarget,
  ): BackgroundOutputDelivery;
  isRetryableError(error: unknown): boolean;
  log(message: string): void;
}

// 【補足】送り先確定後の集約状態。各フラグの意味:
//   turnComplete: ターン完了通知を受けた / completionPartial: ターンが途中で終わった（中断など）
//   retiring: drain 中で、これ以上待たずに送り切る / flushing: 送信処理中の Promise（多重送信防止）
//   delivered: 少なくとも 1 回送れた / delivery: 送信中または再試行待ちの 1 回分
interface BackgroundResponseAggregation extends BackgroundOutputTarget {
  key: string;
  sessionId: string;
  status: string;
  kind: BackgroundResponseContext['kind'];
  label?: string;
  text: string;
  timeoutTimer?: ReturnType<typeof setTimeout>;
  retryTimer?: ReturnType<typeof setTimeout>;
  turnComplete?: boolean;
  completionPartial?: boolean;
  retiring?: boolean;
  flushing?: Promise<void>;
  delivered?: boolean;
  /** Whether a result was already delivered after the turn completed. （ターン完了後の結果を既に配信したか） */
  completionDelivered?: boolean;
  /** Whether a give-up ever discarded buffered text for this turn. （このターンで、送信断念によりバッファ済みテキストを捨てたことがあるか） */
  dropped?: boolean;
  /** Whether target resolution discarded a segment before aggregation. （集約前に送り先の解決失敗でセグメントを捨てたか） */
  resolutionDropped?: boolean;
  delivery?: BackgroundResponseDelivery;
}

/** Background response segments waiting for target resolution. （送り先の解決を待っているバックグラウンド応答のセグメント） */
// 【補足】resolvers: 進行中の resolveDelivery 呼び出し数。held: 解決待ちの間に届いたセグメント。
// turnEnded: 解決を断念した後にターンも終わった（以後このオブジェクトは再利用しない）。
interface PendingBackgroundResponseTerminal extends BackgroundOutputTarget {
  sessionId: string;
  resolvers: number;
  held: Array<{
    text: string;
    context: BackgroundResponseContext;
  }>;
  turnComplete?: boolean;
  status?: string;
  label?: string;
  completionPartial?: boolean;
  resolutionDropped?: boolean;
  retryAttempts?: number;
  retryTimer?: ReturnType<typeof setTimeout>;
  retryInFlight?: boolean;
  retiring?: boolean;
  turnEnded?: boolean;
}

// 【補足】送信 1 回分（再試行中も同じ内容を保持する）。attempts は失敗回数、send は送信関数。
interface BackgroundResponseDelivery
  extends Omit<BackgroundOutputPacket, 'turnComplete'> {
  attempts: number;
  send: BackgroundOutputDelivery;
}

export class BackgroundOutputCoordinator {
  // 【補足】キー（JSON 化した [sessionId, kind, taskId, turnId]）→ 現役の集約 / 解決待ち。
  // detached* は同じキーの新しいターンに置き換えられたが、まだ送り切っていない古い状態。
  private readonly backgroundResponseAggregations = new Map<
    string,
    BackgroundResponseAggregation
  >();
  private readonly detachedBackgroundResponseAggregations =
    new Set<BackgroundResponseAggregation>();
  private readonly pendingBackgroundResponseTerminals = new Map<
    string,
    PendingBackgroundResponseTerminal
  >();
  private readonly detachedPendingBackgroundResponseTerminals =
    new Set<PendingBackgroundResponseTerminal>();

  constructor(private readonly options: BackgroundOutputCoordinatorOptions) {}

  /** False leaves delivery to the adapter's immediate response path. （false を返した場合、配信はアダプターの即時応答経路に任せる） */
  // 【補足】集約するのは出力モードが per_turn / per_task で、かつ turnComplete（boolean）を持つ
  // コンテキストの場合だけ。それ以外は false を返し、DingtalkAdapter は即座に送る従来経路を使う。
  async dispatch(
    sessionId: string,
    text: string,
    context?: BackgroundResponseContext,
  ): Promise<boolean> {
    if (
      (this.options.outputMode !== 'per_turn' &&
        this.options.outputMode !== 'per_task') ||
      !context ||
      typeof context.turnComplete !== 'boolean'
    ) {
      return false;
    }
    await this.collect(sessionId, text, context);
    return true;
  }

  // 【補足】セグメント 1 件を集約に取り込む中核処理。大まかな流れ:
  //   1. キーを作り、現役の集約（current）と解決待ち（parked）を取得する。前のターンが完了済みなら
  //      それを detached に退避して新しく始める。
  //   2. まだ集約が無く、テキストが空（＝ターン完了の目印だけ）の場合: 解決中なら完了フラグを parked に
  //      記録して終わる（集約が出来たときに反映される）。
  //   3. まだ集約が無い場合: セグメントを held に溜め、resolveDelivery() で送り先を確定する。
  //      失敗/送り先変更なら再試行を予約し、成功なら集約を作って held を反映する。
  //   4. 集約がある場合: テキストを最新のものに置き換え（追記ではない）、完了フラグを反映する。
  //   5. ターン未完了なら最大待機タイマーを仕掛け、完了なら即座に送信する。
  private async collect(
    sessionId: string,
    text: string,
    context: BackgroundResponseContext,
  ): Promise<void> {
    const workflowOrigin =
      context.kind === 'workflow' ? context.channelWorkflowOrigin : undefined;
    if (context.kind === 'workflow' && !workflowOrigin) return;
    const target = this.options.getTarget(sessionId, workflowOrigin);
    if (!target) return;
    const key = JSON.stringify([
      sessionId,
      context.kind,
      context.taskId,
      context.turnId,
    ]);
    let current = this.backgroundResponseAggregations.get(key);
    let parked = this.pendingBackgroundResponseTerminals.get(key);
    if (current?.turnComplete === true) {
      this.detachedBackgroundResponseAggregations.add(current);
      this.backgroundResponseAggregations.delete(key);
      current = undefined;
    }
    if (
      !current &&
      (parked?.turnEnded === true ||
        (parked?.turnComplete === true &&
          (parked.retryTimer || parked.retryInFlight || parked.resolvers > 0)))
    ) {
      if (!parked.turnEnded) {
        this.detachedPendingBackgroundResponseTerminals.add(parked);
      }
      parked = {
        sessionId,
        target,
        workflowOrigin,
        sourceLabel: this.options.getSourceLabel?.(sessionId, workflowOrigin),
        resolvers: 0,
        held: [],
      };
      this.pendingBackgroundResponseTerminals.set(key, parked);
    }
    if (!current && text.trim().length === 0) {
      // The first segment's target resolution can suspend (named-session owner
      // lock), so a turn's terminal marker may arrive before the aggregation
      // exists. Park it instead of routing it to the empty-text early return,
      // or the completed turn only surfaces via the bounded wait, mislabeled.
      //
      // 日本語
      // 最初のセグメントの送り先解決は（名前付きセッションの所有ロック待ちで）中断しうるので、ターンの
      // 終了マーカーが集約より先に届くことがある。それを空テキスト時の早期 return に回さず駐車（park）しておく。
      // そうしないと、完了したターンが最大待機時間経過後にしか表に出ず、しかも誤ったラベルになってしまう。
      if (
        !parked ||
        (parked.resolvers === 0 &&
          !parked.retryTimer &&
          !parked.retryInFlight &&
          !parked.resolutionDropped &&
          !parked.turnComplete)
      ) {
        if (parked) this.pendingBackgroundResponseTerminals.delete(key);
        return;
      }
      if (context.turnComplete) {
        parked.turnComplete = true;
        parked.status = context.status;
        parked.label = context.label ?? parked.label;
        parked.completionPartial = context.partial === true;
        if (
          parked.resolvers === 0 &&
          !parked.retryTimer &&
          !parked.retryInFlight &&
          (parked.retryAttempts ?? 0) >= BACKGROUND_OUTPUT_MAX_RETRIES
        ) {
          parked.turnEnded = true;
          this.pendingBackgroundResponseTerminals.delete(key);
        }
      }
      return;
    }
    // 【補足】`??=` は「左辺が null/undefined のときだけ代入」する演算子（Null 合体代入）。
    if (!current) {
      parked ??= {
        sessionId,
        target,
        workflowOrigin,
        sourceLabel: this.options.getSourceLabel?.(sessionId, workflowOrigin),
        resolvers: 0,
        held: [],
      };
      this.pendingBackgroundResponseTerminals.set(key, parked);
      this.holdPendingBackgroundResponse(parked, text, context);
      parked.resolvers++;
      // 【補足】try/finally で、どの経路で抜けても resolvers を必ず減らし、不要になった parked を片付ける。
      try {
        let delivery: BackgroundOutputTarget | undefined;
        try {
          delivery = await this.options.resolveDelivery(
            sessionId,
            parked.workflowOrigin,
          );
        } catch (error) {
          if (
            parked.resolvers === 1 &&
            !this.backgroundResponseAggregations.has(key)
          ) {
            this.scheduleBackgroundResponseResolutionRetry(
              key,
              sessionId,
              parked,
            );
          } else {
            const existing = this.backgroundResponseAggregations.get(key);
            if (existing) {
              if (parked.held.length > 0) {
                this.applyHeldBackgroundResponses(existing, parked);
              }
              this.applyPendingBackgroundResponseTerminal(existing, parked);
              if (parked.resolvers === 1) {
                if (existing.turnComplete) {
                  await this.completeBackgroundResponseAggregation(
                    key,
                    existing,
                  );
                } else {
                  this.scheduleBackgroundResponseAggregationFlush(
                    key,
                    existing,
                  );
                }
              }
            }
          }
          throw error;
        }
        if (
          !delivery ||
          this.options.getTarget(sessionId, parked.workflowOrigin) !==
            delivery.target
        ) {
          if (
            parked.resolvers === 1 &&
            !this.backgroundResponseAggregations.has(key)
          ) {
            this.scheduleBackgroundResponseResolutionRetry(
              key,
              sessionId,
              parked,
            );
          } else {
            const existing = this.backgroundResponseAggregations.get(key);
            if (existing) {
              if (parked.held.length > 0) {
                this.applyHeldBackgroundResponses(existing, parked);
              }
              this.applyPendingBackgroundResponseTerminal(existing, parked);
              if (parked.resolvers === 1) {
                if (existing.turnComplete) {
                  await this.completeBackgroundResponseAggregation(
                    key,
                    existing,
                  );
                } else {
                  this.scheduleBackgroundResponseAggregationFlush(
                    key,
                    existing,
                  );
                }
              }
            }
          }
          return;
        }
        // 【補足】解決を待っている間に drain されたか、同じキーで別の parked に置き換えられた場合は、
        // 現役の集約に混ぜず独立した（detached）集約として送り切る。
        if (
          parked.retiring ||
          parked.turnEnded === true ||
          this.pendingBackgroundResponseTerminals.get(key) !== parked
        ) {
          await this.flushDetachedBackgroundResponse(
            key,
            sessionId,
            parked,
            delivery,
          );
          return;
        }
        parked.sourceLabel = delivery.sourceLabel;
        if (parked.retryTimer) {
          clearTimeout(parked.retryTimer);
          parked.retryTimer = undefined;
        }
        current =
          this.backgroundResponseAggregations.get(key) ??
          this.createBackgroundResponseAggregation(
            key,
            sessionId,
            parked.held[0]?.context ?? context,
            delivery,
          );
        this.applyHeldBackgroundResponses(current, parked);
        this.applyPendingBackgroundResponseTerminal(current, parked);
        if (parked.resolutionDropped) {
          current.resolutionDropped = true;
          parked.resolutionDropped = undefined;
        }
      } finally {
        parked.resolvers--;
        if (
          this.pendingBackgroundResponseTerminals.get(key) === parked &&
          parked.resolvers === 0 &&
          !parked.retryTimer &&
          parked.held.length === 0 &&
          (!parked.resolutionDropped || parked.turnEnded)
        ) {
          this.pendingBackgroundResponseTerminals.delete(key);
        }
      }
      if (!current) return;
      if (current.turnComplete && parked.resolvers > 0) return;
      if (!current.turnComplete) {
        this.scheduleBackgroundResponseAggregationFlush(key, current);
      } else {
        await this.completeBackgroundResponseAggregation(key, current);
      }
      return;
    }

    // 【補足】既存の集約へ反映。テキストは追記ではなく置き換え（各セグメントがその時点の出力全体を
    // 持っている前提と思われる【推測】）。並行する解決処理がまだあれば、完了通知は parked 側に預けておく。
    current.status = context.status;
    current.label = context.label ?? current.label;
    if (text.trim()) current.text = text;

    if (context.turnComplete && parked && parked.resolvers > 0) {
      parked.turnComplete = true;
      parked.status = context.status;
      parked.label = context.label ?? parked.label;
      parked.completionPartial = context.partial === true;
    } else if (context.turnComplete) {
      current.turnComplete = true;
      current.completionPartial = context.partial === true;
    } else if (parked?.turnComplete && parked.resolvers === 0) {
      current.turnComplete = true;
      current.status = parked.status ?? current.status;
      current.label = parked.label ?? current.label;
      current.completionPartial = parked.completionPartial === true;
    }
    current.resolutionDropped ||= parked?.resolutionDropped;

    if (!current.turnComplete) {
      this.scheduleBackgroundResponseAggregationFlush(key, current);
      return;
    }

    await this.completeBackgroundResponseAggregation(key, current);
  }

  // 【補足】送信処理の多重実行を防ぐラッパー。送信中（flushing あり）なら何もせず、そうでなければ
  // 内部処理の Promise を flushing に保存し、完了時に（自分のものなら）クリアする。
  private flushBackgroundResponseAggregation(
    key: string,
    aggregation: BackgroundResponseAggregation,
  ): Promise<void> {
    if (aggregation.flushing) return Promise.resolve();
    const flushing = this.flushBackgroundResponseAggregationInner(
      key,
      aggregation,
    ).finally(() => {
      if (aggregation.flushing === flushing) aggregation.flushing = undefined;
    });
    aggregation.flushing = flushing;
    return flushing;
  }

  // 【補足】実際の送信処理。手順:
  //   1. 既に破棄された集約なら何もしない。ワークフロー出力で起動元の送り先が消えていれば破棄する。
  //   2. 送信中の delivery が無ければ、溜まったテキストを取り出して新しい delivery を作る
  //      （テキストが空でも、完了通知を未送信なら空の完了通知を送る）。
  //   3. 送信し、成功ならターン完了済み/drain 中は残りを送るために再帰的に自分を呼び、未完了なら待機を再開する。
  //   4. 失敗なら attempts を増やし、上限到達・drain 中・再試行不能なら断念（dropped）し、
  //      それ以外は 30 秒後に再試行する。
  private async flushBackgroundResponseAggregationInner(
    key: string,
    aggregation: BackgroundResponseAggregation,
  ): Promise<void> {
    if (
      this.backgroundResponseAggregations.get(key) !== aggregation &&
      !this.detachedBackgroundResponseAggregations.has(aggregation)
    ) {
      return;
    }
    if (aggregation.retryTimer) clearTimeout(aggregation.retryTimer);
    aggregation.retryTimer = undefined;
    if (
      aggregation.workflowOrigin &&
      this.options.getTarget(
        aggregation.sessionId,
        aggregation.workflowOrigin,
      ) !== aggregation.target
    ) {
      if (aggregation.timeoutTimer) clearTimeout(aggregation.timeoutTimer);
      this.options.log(
        `background workflow response discarded: its launch target is no longer available (${aggregation.text.length} buffered char(s))\n`,
      );
      this.removeBackgroundResponseAggregation(key, aggregation);
      return;
    }

    let delivery = aggregation.delivery;
    if (!delivery) {
      if (!aggregation.text) {
        // A turn whose text was already drained by the bounded wait still owes
        // the user its completion: the last delivery was marked partial.
        // 最大待機でテキストが既に送り出されたターンでも、ユーザーにはまだ完了を知らせる必要がある:
        // 最後の配信は partial（途中）として送られているからだ。
        if (!this.owesTerminalBackgroundResponse(aggregation)) {
          if (aggregation.retiring || aggregation.turnComplete) {
            this.removeBackgroundResponseAggregation(key, aggregation);
          } else {
            this.scheduleBackgroundResponseAggregationFlush(key, aggregation);
          }
          return;
        }
      }
      if (aggregation.timeoutTimer) clearTimeout(aggregation.timeoutTimer);
      aggregation.timeoutTimer = undefined;
      const text = aggregation.text;
      aggregation.text = '';
      delivery = {
        status: aggregation.status,
        kind: aggregation.kind,
        label: aggregation.label,
        text,
        partial: this.isPartialBackgroundResponseDelivery(
          aggregation,
          text.length > 0,
        ),
        attempts: 0,
        send: this.options.createDelivery(aggregation.sessionId, {
          target: aggregation.target,
          sourceLabel: aggregation.sourceLabel,
          ...(aggregation.workflowOrigin
            ? { workflowOrigin: aggregation.workflowOrigin }
            : {}),
        }),
      };
      aggregation.delivery = delivery;
    }

    let error: unknown;
    let composedTurnComplete = false;
    try {
      const result = await delivery.send({
        status: delivery.status,
        kind: delivery.kind,
        label: delivery.label,
        text: delivery.text,
        partial: delivery.partial,
        turnComplete: aggregation.turnComplete === true,
      });
      composedTurnComplete = result.turnComplete;
    } catch (caught) {
      error = caught;
    }

    if (error === undefined) {
      aggregation.delivery = undefined;
      aggregation.delivered = true;
      if (
        composedTurnComplete &&
        aggregation.turnComplete &&
        delivery.partial !== true &&
        !aggregation.retiring
      ) {
        aggregation.completionDelivered = true;
      }
      if (aggregation.retiring || aggregation.turnComplete) {
        await this.flushBackgroundResponseAggregationInner(key, aggregation);
      } else {
        // The turn is still open: keep the entry so its later segments re-join
        // this one (and stay partial), and re-arm the bounded wait
        // so a silent turn is still reaped.
        // ターンはまだ続いている: エントリを残して後続のセグメントがここに合流する（そして partial のまま）
        // ようにし、最大待機タイマーを仕掛け直して、黙ったままのターンも最終的に回収されるようにする。
        this.scheduleBackgroundResponseAggregationFlush(key, aggregation);
      }
      return;
    }

    delivery.attempts++;
    this.options.log(
      `background response delivery failed (attempt ${delivery.attempts}): ${sanitizeLogText(error instanceof Error ? error.message : String(error), 300)}\n`,
    );
    if (
      aggregation.retiring ||
      delivery.attempts >= BACKGROUND_OUTPUT_MAX_RETRIES ||
      // A permanently rejected send cannot
      // succeed later; retrying it only spends the chat's send quota.
      // 恒久的に拒否された送信は後で成功することはない。再試行してもチャットの送信枠を消費するだけ。
      !this.options.isRetryableError(error)
    ) {
      aggregation.delivery = undefined;
      aggregation.dropped = true;
      if (!aggregation.text) {
        if (aggregation.retiring || aggregation.turnComplete) {
          this.removeBackgroundResponseAggregation(key, aggregation);
        } else {
          this.scheduleBackgroundResponseAggregationFlush(key, aggregation);
        }
      } else if (aggregation.retiring || aggregation.turnComplete) {
        await this.flushBackgroundResponseAggregationInner(key, aggregation);
      } else {
        this.scheduleBackgroundResponseAggregationFlush(key, aggregation);
      }
      return;
    }

    // 【補足】`unref()` はこのタイマーだけが残っていてもプロセスの終了を妨げないようにする Node.js の機能。
    // `void` は Promise を意図的に待たない（fire-and-forget）ことを示す。
    aggregation.retryTimer = setTimeout(() => {
      aggregation.retryTimer = undefined;
      void this.flushBackgroundResponseAggregation(key, aggregation);
    }, BACKGROUND_OUTPUT_RETRY_MS);
    aggregation.retryTimer.unref?.();
  }

  /**
   * A delivery is partial whenever it is not the turn's whole output: the
   * turn is still open, earlier text already went out (or was given up on),
   * or the turn itself ended early.
   *
   * 日本語
   * 配信がターンの出力全体でない場合は常に partial とする: ターンがまだ続いている、前のテキストが既に送られた
   * （または送信を断念した）、あるいはターン自体が途中で終わった場合。
   */
  private isPartialBackgroundResponseDelivery(
    aggregation: BackgroundResponseAggregation,
    hasText: boolean,
  ): boolean {
    return (
      hasText &&
      (aggregation.delivered === true ||
        aggregation.dropped === true ||
        aggregation.resolutionDropped === true ||
        aggregation.retiring === true ||
        aggregation.completionPartial === true ||
        aggregation.turnComplete !== true)
    );
  }

  /**
   * If a turn outlives the bounded wait, its final empty marker still needs
   * a terminal delivery so recipients learn that the partial output finished.
   *
   * 日本語
   * ターンが最大待機時間より長く続いた場合でも、最後の空の終了マーカーには終了の配信が必要で、
   * これにより受信者は途中出力が終わったことを知ることができる。
   */
  private owesTerminalBackgroundResponse(
    aggregation: BackgroundResponseAggregation,
  ): boolean {
    return (
      aggregation.turnComplete === true &&
      aggregation.delivered === true &&
      aggregation.completionDelivered !== true &&
      aggregation.retiring !== true &&
      aggregation.completionPartial !== true &&
      aggregation.dropped !== true &&
      aggregation.resolutionDropped !== true
    );
  }

  private removeBackgroundResponseAggregation(
    key: string,
    aggregation: BackgroundResponseAggregation,
  ): void {
    if (this.backgroundResponseAggregations.get(key) === aggregation) {
      this.backgroundResponseAggregations.delete(key);
    }
    this.detachedBackgroundResponseAggregations.delete(aggregation);
  }

  // 【補足】未送信の出力をすべて（sessionId 指定時はそのセッション分だけ）送り切る。チャネル停止時や
  // セッション終了時に DingtalkAdapter から呼ばれる。全状態を retiring（これ以上待たない）＋
  // ターン完了（partial 扱い）に切り替えて送信し、Promise.allSettled で全送信の終了を待つ
  // （1 件の失敗で他の送信を止めないため all ではなく allSettled）。送り先が消えているものは破棄してログに残す。
  drain(sessionId?: string): Promise<void> {
    const flushes: Array<Promise<void>> = [];
    for (const [key, pending] of this.pendingBackgroundResponseTerminals) {
      if (sessionId !== undefined && pending.sessionId !== sessionId) continue;
      if (pending.retryTimer) clearTimeout(pending.retryTimer);
      pending.retryTimer = undefined;
      pending.retiring = true;
      pending.turnComplete = true;
      pending.completionPartial = true;
      this.pendingBackgroundResponseTerminals.delete(key);
      this.detachedPendingBackgroundResponseTerminals.add(pending);
    }
    for (const pending of this.detachedPendingBackgroundResponseTerminals) {
      if (sessionId !== undefined && pending.sessionId !== sessionId) continue;
      if (pending.retryTimer) clearTimeout(pending.retryTimer);
      pending.retryTimer = undefined;
      pending.retiring = true;
      pending.turnComplete = true;
      pending.completionPartial = true;
      if (
        pending.held.length > 0 &&
        this.options.getTarget(pending.sessionId, pending.workflowOrigin) ===
          pending.target
      ) {
        flushes.push(
          this.flushDetachedBackgroundResponse('', pending.sessionId, pending, {
            target: pending.target,
            sourceLabel: pending.sourceLabel,
            workflowOrigin: pending.workflowOrigin,
          }),
        );
      } else if (pending.held.length > 0) {
        this.options.log(
          `background response target unavailable during drain; ${pending.held.length} buffered segment(s) discarded\n`,
        );
        pending.held.length = 0;
        this.detachedPendingBackgroundResponseTerminals.delete(pending);
      } else if (pending.held.length === 0) {
        this.detachedPendingBackgroundResponseTerminals.delete(pending);
      }
    }
    const aggregations = new Set([
      ...this.backgroundResponseAggregations.values(),
      ...this.detachedBackgroundResponseAggregations,
    ]);
    for (const aggregation of aggregations) {
      if (sessionId !== undefined && aggregation.sessionId !== sessionId) {
        continue;
      }
      if (aggregation.timeoutTimer) clearTimeout(aggregation.timeoutTimer);
      if (aggregation.retryTimer) clearTimeout(aggregation.retryTimer);
      aggregation.timeoutTimer = undefined;
      aggregation.retryTimer = undefined;
      aggregation.retiring = true;
      aggregation.turnComplete = true;
      aggregation.completionPartial = true;
      flushes.push(
        aggregation.flushing ??
          this.flushBackgroundResponseAggregation(aggregation.key, aggregation),
      );
    }
    return Promise.allSettled(flushes).then((results) => {
      for (const result of results) {
        if (result.status === 'rejected') {
          const error = result.reason;
          this.options.log(
            `background response delivery failed during drain: ${sanitizeLogText(error instanceof Error ? error.message : String(error), 300)}\n`,
          );
        }
      }
    });
  }

  private createBackgroundResponseAggregation(
    key: string,
    sessionId: string,
    context: BackgroundResponseContext,
    delivery: BackgroundOutputTarget,
  ): BackgroundResponseAggregation {
    const aggregation: BackgroundResponseAggregation = {
      key,
      sessionId,
      ...delivery,
      status: context.status,
      kind: context.kind,
      label: context.label,
      text: '',
    };
    this.backgroundResponseAggregations.set(key, aggregation);
    return aggregation;
  }

  // 【補足】送り先の解決に失敗したときの再試行を予約する。上限回数に達したら held を捨てて
  // resolutionDropped を立てる（後で送る出力は「一部欠落」として partial 扱いになる）。
  // 30 秒後に retryBackgroundResponseResolution() を実行し、終了後に不要になった状態を片付ける。
  private scheduleBackgroundResponseResolutionRetry(
    key: string,
    sessionId: string,
    pending: PendingBackgroundResponseTerminal,
  ): void {
    if (pending.retiring) return;
    if (pending.retryTimer) return;
    pending.retryAttempts = (pending.retryAttempts ?? 0) + 1;
    if (pending.retryAttempts >= BACKGROUND_OUTPUT_MAX_RETRIES) {
      this.options.log(
        `background response target unresolved after ${pending.retryAttempts} attempts; ${pending.held.length} buffered segment(s) discarded\n`,
      );
      pending.resolutionDropped = true;
      pending.turnEnded = pending.turnComplete === true;
      pending.held.length = 0;
      pending.turnComplete = undefined;
      pending.status = undefined;
      pending.label = undefined;
      pending.completionPartial = undefined;
      if (pending.turnEnded) {
        this.detachedPendingBackgroundResponseTerminals.delete(pending);
      }
      return;
    }
    pending.retryTimer = setTimeout(() => {
      pending.retryTimer = undefined;
      pending.retryInFlight = true;
      void this.retryBackgroundResponseResolution(key, sessionId, pending)
        .catch((error: unknown) => {
          this.options.log(
            `background response target resolution failed: ${sanitizeLogText(error instanceof Error ? error.message : String(error), 300)}\n`,
          );
        })
        .finally(() => {
          pending.retryInFlight = false;
          if (
            pending.retiring ||
            (!pending.retryTimer && !pending.resolutionDropped)
          ) {
            this.detachedPendingBackgroundResponseTerminals.delete(pending);
          }
          if (
            this.pendingBackgroundResponseTerminals.get(key) === pending &&
            pending.resolvers === 0 &&
            !pending.retryTimer &&
            pending.held.length === 0 &&
            (!pending.resolutionDropped || pending.turnEnded)
          ) {
            this.pendingBackgroundResponseTerminals.delete(key);
          }
        });
    }, BACKGROUND_OUTPUT_RETRY_MS);
    pending.retryTimer.unref?.();
    const active = this.pendingBackgroundResponseTerminals.get(key);
    if (!active || active === pending) {
      this.pendingBackgroundResponseTerminals.set(key, pending);
    }
  }

  // 【補足】送り先の解決をやり直す。成功すれば held から集約を作って送信待ちにし、drain 中や置き換え済みなら
  // detached として即送信する。失敗や送り先の変化なら再度再試行を予約する。
  private async retryBackgroundResponseResolution(
    key: string,
    sessionId: string,
    pending: PendingBackgroundResponseTerminal,
  ): Promise<void> {
    let delivery: BackgroundOutputTarget | undefined;
    try {
      delivery = await this.options.resolveDelivery(
        sessionId,
        pending.workflowOrigin,
      );
    } catch (error) {
      if (
        (this.pendingBackgroundResponseTerminals.get(key) === pending &&
          !this.backgroundResponseAggregations.has(key)) ||
        this.detachedPendingBackgroundResponseTerminals.has(pending)
      ) {
        this.scheduleBackgroundResponseResolutionRetry(key, sessionId, pending);
      }
      throw error;
    }
    if (
      !delivery ||
      this.options.getTarget(sessionId, pending.workflowOrigin) !==
        delivery.target
    ) {
      if (pending.retiring) {
        if (pending.held.length > 0) {
          this.options.log(
            `background response target unavailable during drain; ${pending.held.length} buffered segment(s) discarded\n`,
          );
        }
        pending.held.length = 0;
        this.detachedPendingBackgroundResponseTerminals.delete(pending);
        return;
      }
      if (
        (this.pendingBackgroundResponseTerminals.get(key) === pending &&
          !this.backgroundResponseAggregations.has(key)) ||
        this.detachedPendingBackgroundResponseTerminals.has(pending)
      ) {
        this.scheduleBackgroundResponseResolutionRetry(key, sessionId, pending);
      }
      return;
    }
    if (
      pending.retiring ||
      this.pendingBackgroundResponseTerminals.get(key) !== pending ||
      pending.turnComplete
    ) {
      await this.flushDetachedBackgroundResponse(
        key,
        sessionId,
        pending,
        delivery,
      );
      return;
    }

    const first = pending.held[0];
    if (!first) return;
    const aggregation = this.createBackgroundResponseAggregation(
      key,
      sessionId,
      first.context,
      delivery,
    );
    this.applyHeldBackgroundResponses(aggregation, pending);
    if (pending.resolutionDropped) {
      aggregation.resolutionDropped = true;
      pending.resolutionDropped = undefined;
    }
    if (this.pendingBackgroundResponseTerminals.get(key) === pending) {
      this.pendingBackgroundResponseTerminals.delete(key);
    }
    this.scheduleBackgroundResponseAggregationFlush(key, aggregation);
  }

  // 【補足】解決待ちの間に届いたセグメントを held に溜め、完了通知なら完了情報を記録する。
  private holdPendingBackgroundResponse(
    pending: PendingBackgroundResponseTerminal,
    text: string,
    context: BackgroundResponseContext,
  ): void {
    if (text.trim().length > 0) pending.held.push({ text, context });
    if (context.turnComplete) {
      pending.turnComplete = true;
      pending.status = context.status;
      pending.label = context.label ?? pending.label;
      pending.completionPartial = context.partial === true;
    }
  }

  // 【補足】held のセグメントを到着順に集約へ反映し、held を空にする（`splice(0)` は全要素を取り出して配列を空にする）。
  private applyHeldBackgroundResponses(
    aggregation: BackgroundResponseAggregation,
    pending: PendingBackgroundResponseTerminal,
  ): void {
    for (const { text, context } of pending.held.splice(0)) {
      aggregation.status = context.status;
      aggregation.label = context.label ?? aggregation.label;
      if (text.trim()) aggregation.text = text;
      if (context.turnComplete) {
        aggregation.turnComplete = true;
        aggregation.completionPartial = context.partial === true;
      }
    }
  }

  // 【補足】parked 側に預けておいた完了通知を集約に移し、parked 側の情報はクリアする。
  private applyPendingBackgroundResponseTerminal(
    aggregation: BackgroundResponseAggregation,
    pending: PendingBackgroundResponseTerminal,
  ): void {
    if (!pending.turnComplete) return;
    aggregation.turnComplete = true;
    aggregation.status = pending.status ?? aggregation.status;
    aggregation.label = pending.label ?? aggregation.label;
    aggregation.completionPartial = pending.completionPartial === true;
    pending.turnComplete = undefined;
    pending.status = undefined;
    pending.label = undefined;
    pending.completionPartial = undefined;
  }

  // 【補足】ターン完了時の処理。再試行待ちの delivery があれば最新の状態/ラベル/partial 判定で更新し、
  // 待機タイマーを止めて即座に送信する。
  private async completeBackgroundResponseAggregation(
    key: string,
    aggregation: BackgroundResponseAggregation,
  ): Promise<void> {
    if (aggregation.delivery) {
      aggregation.delivery.status = aggregation.status;
      aggregation.delivery.label =
        aggregation.label ?? aggregation.delivery.label;
      aggregation.delivery.partial =
        this.isPartialBackgroundResponseDelivery(
          aggregation,
          aggregation.delivery.text.length > 0,
        ) || aggregation.text.length > 0;
    }
    if (aggregation.timeoutTimer) clearTimeout(aggregation.timeoutTimer);
    aggregation.timeoutTimer = undefined;
    await this.flushBackgroundResponseAggregation(key, aggregation);
  }

  // 【補足】解決待ち（pending）の held から使い捨ての集約を作り、現役のマップには登録せず detached として送信する。
  private async flushDetachedBackgroundResponse(
    key: string,
    sessionId: string,
    pending: PendingBackgroundResponseTerminal,
    delivery: BackgroundOutputTarget,
  ): Promise<void> {
    const first = pending.held[0];
    if (!first) {
      this.detachedPendingBackgroundResponseTerminals.delete(pending);
      return;
    }
    const aggregation: BackgroundResponseAggregation = {
      key,
      sessionId,
      ...delivery,
      status: first.context.status,
      kind: first.context.kind,
      label: first.context.label,
      text: '',
      turnComplete: pending.turnComplete,
      completionPartial: pending.completionPartial,
      resolutionDropped: pending.resolutionDropped,
    };
    this.applyHeldBackgroundResponses(aggregation, pending);
    aggregation.status = pending.status ?? aggregation.status;
    aggregation.label = pending.label ?? aggregation.label;
    if (this.pendingBackgroundResponseTerminals.get(key) === pending) {
      this.pendingBackgroundResponseTerminals.delete(key);
    }
    this.detachedPendingBackgroundResponseTerminals.delete(pending);
    this.detachedBackgroundResponseAggregations.add(aggregation);
    await this.flushBackgroundResponseAggregation(key, aggregation);
  }

  // 【補足】最大待機（10 分）後に送信するタイマーを仕掛ける。既にタイマーがあるか送信中なら何もしない。
  private scheduleBackgroundResponseAggregationFlush(
    key: string,
    aggregation: BackgroundResponseAggregation,
  ): void {
    if (aggregation.timeoutTimer || aggregation.delivery) return;
    aggregation.timeoutTimer = setTimeout(() => {
      aggregation.timeoutTimer = undefined;
      void this.flushBackgroundResponseAggregation(key, aggregation);
    }, BACKGROUND_OUTPUT_TIMEOUT_MS);
    aggregation.timeoutTimer.unref?.();
  }
}
