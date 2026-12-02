/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 1 つの常駐サービスプロセス内で Managed アクティベーション
// （「ユーザーメッセージが来たのでセッションを 1 ターン動かす」という作業単位）を
// 並行数・キュー長・メモリ余裕の上限付きで実行するスケジューラー（EmbeddedHarnessScheduler）。
// - 作業キューの永続化とリース（lease: 一定時間だけの実行権）の管理は
//   ./managed-activation-store.ts の FileManagedActivationStore が担い、本クラスはその上で
//   「取り出す（claim）→ ハンドラ実行 → 定期的にリース延長（renew）→ 結果を記録（release）」を回す。
// - 子プロセスや Worker スレッドは使わず、Node.js のイベントループ上で async 関数として並行実行する。
// - 現時点のリポジトリ内では embedded-harness-scheduler.test.ts からのみ生成されている
//   （本番の組み込み先は【推測】今後の managed-runtime サービス側）。
// 障害方針の要点:
// - ストアの「一時的（transient）」失敗はリトライ/再キューで吸収し、連続しすぎたら停止（halt）する。
// - ストア自体が停止（haltedError）した場合や想定外の例外はスケジューラーを即停止させ、黙って回り続けない。
import {
  ManagedActivationStaleLeaseError,
  type FileManagedActivationStore,
  type ManagedActivationDescriptor,
  type ManagedActivationEnqueueResult,
  type ManagedActivationFence,
  type ManagedActivationLease,
  type ManagedActivationSnapshot,
} from './managed-activation-store.js';
import { createDebugLogger } from '../utils/debugLogger.js';

const debugLogger = createDebugLogger('EMBEDDED_HARNESS_SCHEDULER');

// 【補足】ハンドラに渡される実行コンテキスト。
// - fence: このリース（テナント/セッション/アクティベーション/ワーカー/世代 epoch）の識別子。
//   【推測】ハンドラが下流のストアに書き込む際に「自分がまだ正当な実行者か」を示すフェンストークンとして使う想定。
// - signal: 中断シグナル（AbortSignal）。リース喪失・dispose・halt 時に abort され、
//   ハンドラは協調的に処理を打ち切ることが期待される。
export interface ManagedActivationHandlerContext {
  readonly fence: ManagedActivationFence;
  readonly signal: AbortSignal;
}

// 【補足】アクティベーション 1 件を実際に処理する関数の型。resolve すれば 'completed'、
// reject すれば 'failed' として記録される（execute() 参照）。TS の型エイリアスで関数型を表しており、
// Java の関数型インターフェース（@FunctionalInterface）に相当する。
export type ManagedActivationHandler = (
  activation: ManagedActivationDescriptor,
  context: ManagedActivationHandlerContext,
) => Promise<void>;

// 【補足】スケジューラーの構成オプション。
// - store: 永続キューとリースを管理するストア
// - workerId: このワーカーの識別子（リースの所有者名として記録される）
// - maxActiveSlots: 同時実行数の上限
// - maxQueued / maxQueuedPerTenant: キュー全体・テナント単位の受付上限（enqueue 時にストアへ渡す）
// - leaseDurationMs: リース 1 回の有効期間。その 1/3 ごとに延長を試みる
// - hasMemoryHeadroom: 新しい実行を始めてよいだけのメモリ余裕があるかを返す関数
// - handler: アクティベーションの処理本体
// - onActivationError: ハンドラが投げたエラーを外部へ通知するフック（任意）
export interface EmbeddedHarnessSchedulerOptions {
  readonly store: FileManagedActivationStore;
  readonly workerId: string;
  readonly maxActiveSlots: number;
  readonly maxQueued: number;
  readonly maxQueuedPerTenant: number;
  readonly leaseDurationMs: number;
  readonly hasMemoryHeadroom: () => boolean;
  readonly handler: ManagedActivationHandler;
  readonly onActivationError?: (
    activation: ManagedActivationDescriptor,
    error: unknown,
  ) => void;
}

// 【補足】実行中のアクティベーション 1 件分の状態（スロット 1 つに相当）。
// - lease: 現在保持しているリース。renew() が成功するたびに新しいリースへ差し替わる
// - renewalTimer / renewal: 次回の延長タイマーと、実行中の延長処理の Promise
// - finishing: ハンドラが終了し、結果記録フェーズに入った
// - abandoned: このワーカーはもう結果を書かない（リース喪失・停止など）。再キューに任せる
// - abortedInFlight: ハンドラ実行中にスケジューラー側から中断した（ハンドラの成功を信用できない）
// - transientFailures: この実行中に吸収した一時的なストア失敗の回数
interface ActiveRun {
  readonly activation: ManagedActivationDescriptor;
  readonly controller: AbortController;
  lease: ManagedActivationLease;
  renewalTimer?: NodeJS.Timeout;
  renewal?: Promise<void>;
  finishing: boolean;
  abandoned: boolean;
  abortedInFlight: boolean;
  transientFailures: number;
}

// 【補足】コンストラクタでの設定値検証用。1 以上の安全な整数（2^53-1 以下）でなければ例外。
function requirePositiveInteger(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive safe integer.`);
  }
}

// 【補足】Map のキーにするための文字列化。JSON 配列にすることで、ID に区切り文字が含まれていても
// 別の組み合わせと衝突しない（単純な文字列連結より安全）。
// activationKey はアクティベーション単位、sessionKey はセッション単位（同一セッションは直列実行）。
function activationKey(activation: {
  tenantId: string;
  sessionId: string;
  activationId: string;
}): string {
  return JSON.stringify([
    activation.tenantId,
    activation.sessionId,
    activation.activationId,
  ]);
}

function sessionKey(activation: {
  tenantId: string;
  sessionId: string;
}): string {
  return JSON.stringify([activation.tenantId, activation.sessionId]);
}

// 【補足】catch した値（JS では Error 以外も throw できるため型は unknown）を Error に正規化する。
function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

/**
 * How often a pump re-checks after a transient claim failure: the candidate
 * carries no lease whose expiry could wake the scheduler, so without this
 * poll a transient store blip would starve the queue. Memory-headroom
 * blocked episodes poll on the {@link MEMORY_BLOCKED_POLL_MS} backoff
 * instead.
 *
 * 日本語
 * claim（取り出し）が一時的に失敗したあと、pump が再確認するまでの間隔。
 * 候補にはリースが無いので「リース期限切れ」で起こされることもなく、このポーリングが無いと
 * ストアの一瞬の不調でキューが止まったままになる（枯渇する）。メモリ余裕不足でブロックされている間は
 * 代わりに {@link MEMORY_BLOCKED_POLL_MS} から始まるバックオフでポーリングする。
 */
const RECHECK_INTERVAL_MS = 1_000;

/**
 * First headroom poll of a memory-blocked episode; it doubles per blocked
 * tick up to {@link MEMORY_BLOCKED_POLL_MAX_MS} and resets when a pump clears
 * the blocked flag, so a minutes-long memory-pressure episode does not poll
 * the store at a fixed 1 Hz.
 *
 * 日本語
 * メモリ不足でブロックされた期間の最初のポーリング間隔。ブロックが続くたびに倍になり
 * {@link MEMORY_BLOCKED_POLL_MAX_MS}（30 秒）で頭打ちになる。pump がブロック状態を解除すると元に戻る。
 * これにより数分続くメモリ逼迫中にストアを 1 秒ごと（1 Hz）に叩き続けずに済む（指数バックオフ）。
 */
const MEMORY_BLOCKED_POLL_MS = 1_000;
const MEMORY_BLOCKED_POLL_MAX_MS = 30_000;

/**
 * Consecutive transient store failures per active slot that halt the
 * worker. A store that keeps failing across every path is a persistent
 * outage, not a transient one — the worker fails loudly instead of spinning
 * silently. The bound scales with the worker's own concurrency: one shared
 * journal blip lands on every in-flight run at once, charging the streak
 * once per concurrent run, and that blip must not exhaust the budget.
 *
 * 日本語
 * ワーカーを停止させる「連続した一時的ストア失敗」の回数（同時実行スロット 1 つあたり）。
 * あらゆる経路で失敗し続けるストアは一時障害ではなく恒久的な障害なので、黙って回り続けず
 * 目に見える形で失敗させる。上限はワーカーの並行数に比例させる。共有ジャーナルの一瞬の不調は
 * 実行中の全 run に同時に当たり、run の数だけカウントが進むため、その 1 回の不調で予算を
 * 使い切らないようにするため。
 */
const MAX_TRANSIENT_STORE_FAILURES_PER_SLOT = 10;

/**
 * Transient failures one activation absorbs across re-runs before the
 * scheduler records the handler's own outcome as terminal instead of
 * re-queuing the activation once more.
 *
 * 日本語
 * 1 つのアクティベーションが再実行をまたいで吸収できる一時的失敗の回数。これに達すると、
 * スケジューラーはもう一度再キューする代わりに、ハンドラ自身の結果を最終結果（terminal）として記録する。
 */
const MAX_ACTIVATION_TRANSIENT_FAILURES = 3;

/**
 * Delay between bounded release retries. A transient store failure provably
 * never wrote (the journal tail repair succeeded), so a short spaced retry
 * within the lease window is safe and avoids re-executing the handler.
 *
 * 日本語
 * 回数制限付きの release（結果記録）再試行の間隔。一時的なストア失敗は書き込みが
 * 行われなかったことが保証されている（ジャーナル末尾の修復に成功している）ので、
 * リースの有効期間内に少し間隔を空けて再試行しても安全で、ハンドラを再実行せずに済む。
 */
const RELEASE_RETRY_DELAY_MS = 250;
const MAX_RELEASE_ATTEMPTS = 3;

/**
 * Bounded asynchronous Harness scheduler for one long-lived service process.
 * It intentionally creates neither child processes nor Worker threads.
 *
 * 日本語
 * 長時間動作する 1 つのサービスプロセス向けの、上限付き非同期 Harness スケジューラー。
 * 意図的に子プロセスも Worker スレッドも作らない。
 *
 * 【補足】全体の流れ:
 * 1. submit() でストアにアクティベーションを enqueue し、pump を要求する。
 * 2. pump() は空きスロットがある限り、実行可能な候補をテナント間で公平に選んで claim し、launch() する。
 * 3. launch() はリース延長タイマーを仕掛け、execute() を非同期で開始する（await しない）。
 * 4. execute() はハンドラを実行し、その結果を release で記録してスロットを空け、再び pump を要求する。
 * 5. 実行可能な候補が無いときは、最も早く期限切れになるリースの時刻に「回復ウェイク」タイマーを仕掛け、
 *    他ワーカー（またはクラッシュした自分）のリースが切れたら回収できるようにする。
 * Java でいう ExecutorService + 永続キューの組み合わせに近いが、スレッドではなく Promise で並行性を表す。
 */
export class EmbeddedHarnessScheduler {
  private readonly store: FileManagedActivationStore;
  private readonly options: EmbeddedHarnessSchedulerOptions;
  // 【補足】実行中の run（activationKey → ActiveRun）。サイズがそのまま使用中スロット数になる。
  private readonly active = new Map<string, ActiveRun>();
  // 【補足】pump を直列化するための Promise チェーンの末尾。requestPump() が次の pump を then でつなぐことで、
  // pump が常に 1 つずつ走るようにする（非同期版のミューテックス）。【推測】同時に走ると active.size の確認と
  // claim の間に別の pump が割り込み、スロット上限の超過や同じ候補の二重 claim が起き得るため。
  private pumpTail: Promise<void> = Promise.resolve();
  // 【補足】次回 pump を起こすタイマー（リース期限切れ回収・一時失敗後の再確認・メモリ待ちポーリング共用）。
  private recoveryTimer: NodeJS.Timeout | undefined;
  // 【補足】直前に選んだテナント。selectTenantFair() のラウンドロビンに使う。
  private lastTenantId: string | undefined;
  private started = false;
  private disposed = false;
  private memoryBlocked = false;
  private memoryBlockedPollMs = MEMORY_BLOCKED_POLL_MS;
  // 【補足】停止（halt）理由。一度設定されると以後すべての操作はこのエラーで失敗する。
  private fatalError: Error | undefined;
  // 【補足】ワーカー全体での連続一時失敗回数（成功で 0 に戻る）。noteStoreOutcome() で管理。
  private transientStoreFailures = 0;
  // 【補足】アクティベーションごとの累積一時失敗回数（再実行をまたいで持ち越す予算）。
  private readonly activationTransientFailures = new Map<string, number>();

  // 【補足】設定値を検証し、オプションを凍結（Object.freeze）して保持する。
  // スプレッド `{ ...options }` で浅いコピーを取ってから凍結するので、呼び出し元のオブジェクトは変更されない。
  constructor(options: EmbeddedHarnessSchedulerOptions) {
    if (options.workerId.trim().length === 0) {
      throw new Error('workerId must be a non-empty string.');
    }
    requirePositiveInteger('maxActiveSlots', options.maxActiveSlots);
    requirePositiveInteger('maxQueued', options.maxQueued);
    requirePositiveInteger('maxQueuedPerTenant', options.maxQueuedPerTenant);
    if (options.maxQueuedPerTenant > options.maxQueued) {
      throw new Error('maxQueuedPerTenant cannot exceed maxQueued.');
    }
    requirePositiveInteger('leaseDurationMs', options.leaseDurationMs);
    this.options = Object.freeze({ ...options });
    this.store = options.store;
  }

  // 【補足】監視・テスト用の読み取り専用プロパティ（TS の get アクセサ。Java の getter メソッドに相当するが
  // 呼び出し側は `scheduler.activeSlotCount` とフィールドのように書ける）。
  get activeSlotCount(): number {
    return this.active.size;
  }

  get isMemoryBlocked(): boolean {
    return this.memoryBlocked;
  }

  get haltedError(): Error | undefined {
    return this.fatalError;
  }

  // 【補足】スケジューリングを開始する（冪等）。最初の pump を await するので、
  // 起動時点で実行可能なアクティベーションの claim/launch が終わってから resolve する。
  async start(): Promise<void> {
    this.assertUsable();
    if (this.started) return;
    this.started = true;
    await this.requestPump();
  }

  // 【補足】アクティベーションを永続キューへ投入する。キュー上限超過などはストアの enqueue が例外を投げる
  // （ManagedActivationAdmissionError）。同じアクティベーションの再投入は冪等で、
  // result.created が false になる。開始済みなら pump を起こすが、その完了は待たない（fire-and-forget）。
  async submit(
    activation: ManagedActivationDescriptor,
  ): Promise<ManagedActivationEnqueueResult> {
    this.assertUsable();
    let result: ManagedActivationEnqueueResult;
    try {
      result = await this.store.enqueue(activation, {
        maxQueued: this.options.maxQueued,
        maxQueuedPerTenant: this.options.maxQueuedPerTenant,
      });
    } catch (error) {
      // 【補足】ストア自体が停止した失敗ならスケジューラーも停止させる。受付拒否などはそのまま呼び出し元へ。
      if (this.store.haltedError) this.halt(this.store.haltedError);
      throw error;
    }
    // Only a new journal write resets its transient-failure streak; a
    // terminal duplicate can succeed through the separate derived index.
    // 新しいジャーナル書き込みが成功したときだけ一時失敗の連続カウントをリセットする。
    // 完了済みアクティベーションの重複投入は、別の派生インデックス経由で（書き込みなしに）成功し得るため数えない。
    if (result.created) this.noteStoreOutcome();
    if (this.started) {
      // A genuinely new queued activation restarts the blocked poll cadence;
      // an idempotent re-submit must not spend the backoff it did not cause.
      // 本当に新しくキューに入ったときだけ、メモリ待ちポーリングの間隔を初期値に戻す。
      // 冪等な再投入は、自分が原因でないバックオフをリセットしてはならない。
      // 【補足】`void promise.catch(() => undefined)` は「結果を待たないが、未処理の reject
      // （unhandled rejection）も出さない」ための定型句。失敗は requestPump 内で halt に変換済み。
      void this.requestPump({ restartBlockedCadence: result.created }).catch(
        () => undefined,
      );
    }
    return result;
  }

  // 【補足】外部（例: メモリ使用量が下がった、など）から「空き容量が変わったかもしれない」と通知するための入口。
  // 停止済み・未開始なら何もしない。
  notifyCapacityChanged(): void {
    if (!this.started || this.disposed || this.fatalError) return;
    // External triggers restart the blocked poll cadence: the backoff belongs
    // to timer-driven polls, and a burst of submissions must not spend it.
    // 外部からのきっかけはブロック中ポーリングの間隔をリセットする。バックオフはタイマー駆動の
    // ポーリングのためのもので、投入が連続したからといってそれを消費してはならない。
    void this.requestPump({ restartBlockedCadence: true }).catch(
      () => undefined,
    );
  }

  // 【補足】スケジューラーを停止する（冪等・同期）。実行中の run はすべて abandoned にして中断シグナルを送るが、
  // release は行わない。リースは期限切れまで放置され、後継ワーカーがそれを回収して再実行する設計
  // （停止時に「失敗」を確定記録してしまうと再試行可能な処理が恒久失敗になるため）。
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.recoveryTimer) clearTimeout(this.recoveryTimer);
    this.recoveryTimer = undefined;
    const error = new Error(
      `Harness Worker '${this.options.workerId}' stopped.`,
    );
    for (const run of this.active.values()) {
      run.abandoned = true;
      if (run.renewalTimer) clearTimeout(run.renewalTimer);
      run.controller.abort(error);
    }
  }

  // 【補足】pump の実行を予約する。pumpTail の後ろに then でつなぐので、pump は常に 1 つずつ順番に走る。
  // 戻り値（result）は呼び出し元が待てるように元の成否を保つ一方、チェーン側（pumpTail）は catch で
  // 例外を halt に変換して常に resolve させ、後続の pump が詰まらないようにしている。
  // 停止済みなら assertUsable() が投げ、その例外は halt() に回る。halt 済みなら halt() は何もしない（最初の理由を保持）が、
  // dispose 済み（未 halt）だと 'is disposed' エラーが fatalError として記録されてしまう。そのため他の箇所では
  // ウェイクやタイマーを仕掛ける前に disposed/fatalError を確認している。
  private requestPump(options?: {
    restartBlockedCadence?: boolean;
  }): Promise<void> {
    const result = this.pumpTail.then(async () => {
      this.assertUsable();
      await this.pump(options);
    });
    this.pumpTail = result.catch((error: unknown) => {
      this.halt(toError(error));
    });
    return result;
  }

  // 【補足】空きスロットがある限り、実行可能な候補を claim して起動するループ。
  // 終了条件:
  // - スロットが埋まった（ループ条件）
  // - 候補が無い → 次のリース期限切れに合わせて回復ウェイクを仕掛けて終了
  // - メモリ余裕が無い → ブロック状態にしてポーリング用ウェイクを仕掛けて終了
  // - claim が一時失敗 → RECHECK_INTERVAL_MS 後に再確認するタイマーを仕掛けて終了
  // - dispose/halt と競合した → 何もせず終了
  // claim がリースを返さなかった（他者に取られた等）場合は continue で次の候補を探す。
  private async pump(options?: {
    restartBlockedCadence?: boolean;
  }): Promise<void> {
    if (this.recoveryTimer) clearTimeout(this.recoveryTimer);
    this.recoveryTimer = undefined;

    while (this.active.size < this.options.maxActiveSlots) {
      // 【補足】listRunnable() は「各セッションの先頭で、未割当またはリース期限切れ」のものだけを返す
      // （同一セッション内は直列実行）。自分が既に実行中のものは除外する。
      const candidates = this.store
        .listRunnable()
        .filter(
          (candidate) => !this.active.has(activationKey(candidate.descriptor)),
        );
      if (candidates.length === 0) {
        this.clearMemoryBlocked();
        this.scheduleRecoveryWake();
        return;
      }
      if (!this.options.hasMemoryHeadroom()) {
        this.memoryBlocked = true;
        // The restart is consumed here, inside the pump it was carried into:
        // written ahead of the queue it would be spent by a pump that was
        // already waiting.
        // 間隔リセットの指示は、それを運んできたこの pump の中で消費する。
        // キューに入る前に書き換えると、既に待っていた別の pump がそれを使ってしまうため。
        if (options?.restartBlockedCadence === true) {
          this.memoryBlockedPollMs = MEMORY_BLOCKED_POLL_MS;
        }
        // Entries of the pump cleared the armed recovery wake above, and no
        // execute() completion is coming to re-arm it (zero or idle active
        // runs) — queued work and reclaimable leases would otherwise wait
        // forever.
        // pump の冒頭で仕掛け済みの回復ウェイクを解除しており、それを再設定してくれる
        // execute() の完了も来ない（実行中の run が無い、または停滞中）ので、ここで仕掛けないと
        // キュー内の作業や回収可能なリースが永久に待たされる。
        this.armBlockedWake();
        return;
      }
      this.clearMemoryBlocked();
      // 【補足】candidates は空でないことを確認済みなので、非 null アサーション `!` で undefined を除外している。
      const candidate = this.selectTenantFair(candidates)!;
      let lease: ManagedActivationLease | undefined;
      try {
        lease = await this.store.claim(
          candidate.descriptor,
          this.options.workerId,
          this.options.leaseDurationMs,
        );
      } catch (error) {
        // The same policy as renewal and release: a transient store failure
        // leaves the candidate queued (with no lease, so no expiry wake), and
        // the worker halts only when the store itself has halted or when the
        // transient failures keep stacking (a persistent outage in disguise).
        // 延長（renew）・解放（release）と同じ方針: 一時的なストア失敗なら候補はキューに残し
        // （リースが無いので期限切れウェイクも無い）、ワーカーを止めるのはストア自体が停止した場合か、
        // 一時失敗が積み重なり続けた場合（実質的な恒久障害）だけとする。
        // 【補足】ここで throw すると requestPump のチェーンで halt に変換される。
        if (this.store.haltedError) throw error;
        // A dispose or halt raced the in-flight claim: arming a wake on a
        // dead scheduler would surface a bogus 'is disposed' halt.
        // 実行中の claim と dispose/halt が競合した場合: 停止済みスケジューラーにウェイクを仕掛けると、
        // 偽の「is disposed」停止エラーが表面化してしまう。
        if (this.disposed || this.fatalError) return;
        this.noteStoreOutcome(error);
        if (this.fatalError) return;
        debugLogger.warn(
          `Managed activation '${candidate.descriptor.activationId}'` +
            ` claim failed transiently: ${toError(error).message}`,
        );
        this.armRecoveryTimer(RECHECK_INTERVAL_MS);
        return;
      }
      this.noteStoreOutcome();
      if (!lease) continue;
      // 【補足】claim 中に停止された場合、取得したリースは使わずに期限切れに任せる。
      if (this.disposed || this.fatalError) return;
      this.launch(candidate.descriptor, lease);
    }
  }

  // 【補足】テナント間で公平に候補を選ぶ（ラウンドロビン）。候補に現れるテナントを出現順に並べ、
  // 前回選んだテナントの次のテナントを選び、そのテナントの最初の候補（キュー順で最古）を返す。
  // 例: テナント [A, B, C] で前回 B なら今回 C、前回が候補に居なければ先頭の A。
  // 特定テナントの大量投入で他テナントが待たされ続ける（starvation）のを防ぐ。
  private selectTenantFair(
    candidates: ManagedActivationSnapshot[],
  ): ManagedActivationSnapshot | undefined {
    if (candidates.length === 0) return undefined;
    const tenantIds = [
      ...new Set(candidates.map((candidate) => candidate.descriptor.tenantId)),
    ];
    const previousIndex = this.lastTenantId
      ? tenantIds.indexOf(this.lastTenantId)
      : -1;
    const tenantId = tenantIds[(previousIndex + 1) % tenantIds.length];
    this.lastTenantId = tenantId;
    return candidates.find(
      (candidate) => candidate.descriptor.tenantId === tenantId,
    );
  }

  // 【補足】claim 済みのアクティベーションを実行スロットに登録し、延長タイマーを仕掛けて execute() を開始する。
  // execute() は await しない（並行実行させる）。structuredClone で記述子を深いコピーにし、
  // 呼び出し元やハンドラによる書き換えの影響を受けないようにしている。
  private launch(
    activation: ManagedActivationDescriptor,
    lease: ManagedActivationLease,
  ): void {
    const run: ActiveRun = {
      activation: structuredClone(activation),
      lease,
      controller: new AbortController(),
      finishing: false,
      abandoned: false,
      abortedInFlight: false,
      transientFailures: 0,
    };
    this.active.set(activationKey(activation), run);
    this.scheduleRenewal(run);
    // No scheduler promise may reject unhandled: an escape becomes a loud
    // halt instead of a silent process-level unhandled rejection.
    // スケジューラーの Promise は 1 つも未処理のまま reject させてはならない。漏れた例外は、
    // プロセスレベルの目立たない unhandled rejection ではなく、明示的な停止（halt）にする。
    void this.execute(run).catch((error: unknown) => {
      this.halt(toError(error));
    });
  }

  // 【補足】1 件の run のライフサイクル全体:
  // 1. ハンドラを実行（中断シグナルとフェンスを渡す）。例外なら outcome='failed'。
  // 2. finishing を立てて延長タイマーを止め、実行中の延長処理の完了を待つ。
  // 3. 放棄されていなければ release で結果を記録。失敗の種類に応じて
  //    - リース喪失（StaleLease）→ 放棄
  //    - ストア停止 → halt
  //    - 一時失敗 → retryReleaseWithinLease() でリース期間内に再試行し、だめなら放棄
  // 4. 放棄された run で、アクティベーションの一時失敗予算が尽きていれば最終結果を記録（settleTerminalOutcome）
  // 5. ハンドラのエラーを onActivationError フックへ通知（再キューされるだけの run では通知しない）
  // 6. finally でスロットを解放し、次の pump を要求する
  private async execute(run: ActiveRun): Promise<void> {
    // 【補足】`'completed' | 'failed'` は文字列リテラルのユニオン型（列挙型の代わり）。
    let outcome: 'completed' | 'failed' = 'completed';
    let handlerError: unknown;
    try {
      await this.options.handler(structuredClone(run.activation), {
        fence: Object.freeze({
          tenantId: run.lease.tenantId,
          sessionId: run.lease.sessionId,
          activationId: run.lease.activationId,
          workerId: run.lease.workerId,
          epoch: run.lease.epoch,
        }),
        signal: run.controller.signal,
      });
    } catch (error) {
      outcome = 'failed';
      handlerError = error;
    }

    try {
      run.finishing = true;
      if (run.renewalTimer) clearTimeout(run.renewalTimer);
      // 【補足】進行中の延長があればその完了を待つ（undefined を await しても即座に進むだけ）。
      // 延長結果で run.lease が更新され得るため、release より前に確定させる必要がある。
      await run.renewal;

      if (!run.abandoned && !this.disposed && !this.fatalError) {
        try {
          await this.store.release(run.lease, outcome);
          this.noteStoreOutcome();
          this.activationTransientFailures.delete(
            activationKey(run.activation),
          );
        } catch (error) {
          if (error instanceof ManagedActivationStaleLeaseError) {
            this.noteAbandonedFailures(run, 1);
            run.abandoned = true;
            run.controller.abort(error);
          } else {
            const storeHalted = this.store.haltedError;
            if (storeHalted) {
              this.halt(storeHalted);
            } else {
              // A transient store failure provably never wrote the outcome
              // (the journal tail repair succeeded), so retrying within the
              // lease's remaining window is safe and avoids re-executing an
              // already-finished handler over one repaired write failure.
              // 一時的なストア失敗では結果が書き込まれていないことが保証されている（ジャーナル末尾の修復に成功）。
              // そのためリースの残り期間内で再試行しても安全で、修復済みの書き込み失敗 1 回のために
              // 終了済みのハンドラを再実行せずに済む。
              run.transientFailures++;
              this.noteStoreOutcome(error);
              if (!this.fatalError) {
                const settled = await this.retryReleaseWithinLease(
                  run,
                  outcome,
                );
                if (settled === 'stale') {
                  this.noteAbandonedFailures(run, 1);
                  run.abandoned = true;
                  run.controller.abort(error);
                } else if (
                  settled === 'exhausted' &&
                  !this.disposed &&
                  !this.fatalError
                ) {
                  debugLogger.warn(
                    `Managed activation '${run.lease.activationId}'` +
                      ` abandoned after a release failure:` +
                      ` ${toError(error).message}`,
                  );
                  this.abandonAfterTransientFailures(run, error);
                }
              }
            }
          }
        }
      }

      // Every abandon path converges here, after the handler settled: with
      // the activation's transient-failure budget spent, the scheduler
      // records the terminal outcome instead of re-queuing the activation
      // forever. A run the scheduler itself aborted mid-handler cannot
      // certify the handler's success — the handler may have returned only
      // because the abort landed — so its record is a failure; a run that
      // settled before the abandon keeps the handler's own outcome. The
      // write happens only here so it never certifies a still-running
      // handler, and settleTerminalOutcome re-checks liveness so a stopped
      // worker never records one either.
      //
      // 日本語
      // すべての放棄経路はハンドラが終わった後のここに集約される。アクティベーションの一時失敗予算を
      // 使い切っていれば、永久に再キューし続ける代わりに最終結果を記録する。ハンドラ実行中に
      // スケジューラー自身が中断した run は、ハンドラの成功を保証できない（中断が届いたから return した
      // だけかもしれない）ので「失敗」として記録する。放棄より前に終わっていた run はハンドラ自身の結果を保つ。
      // 書き込みはここでのみ行うので、まだ実行中のハンドラの結果を確定させてしまうことはない。
      // また settleTerminalOutcome が生存状態を再確認するので、停止したワーカーが記録することもない。
      let terminalRecorded = false;
      if (run.abandoned && !this.disposed && !this.fatalError) {
        const key = activationKey(run.activation);
        if (
          (this.activationTransientFailures.get(key) ?? 0) >=
          MAX_ACTIVATION_TRANSIENT_FAILURES
        ) {
          terminalRecorded = await this.settleTerminalOutcome(
            run,
            run.abortedInFlight ? 'failed' : outcome,
          );
        }
      }

      // The hook is the only channel that carries the handler's error
      // object, so a terminally recorded activation must still report it;
      // an abandoned run that only re-queues must not.
      // このフックはハンドラのエラーオブジェクトを外へ伝える唯一の経路なので、
      // 最終結果が記録されたアクティベーションは（放棄後でも）報告しなければならない。
      // 一方、再キューされるだけの放棄 run は報告してはならない（再実行で結果が変わり得るため）。
      // 【補足】フック自体が例外を投げた場合はスケジューラーを停止する。`?.()` はフック未設定なら呼ばない構文。
      if (
        handlerError !== undefined &&
        (!run.abandoned || terminalRecorded) &&
        !this.disposed
      ) {
        try {
          this.options.onActivationError?.(run.activation, handlerError);
        } catch (error) {
          this.halt(toError(error));
        }
      }
    } finally {
      // Whatever escaped above, the slot must be released and the pump
      // re-run: a leaked active entry would exclude this activation from
      // every future claim (pump skips keys in active) and inflate
      // activeSlotCount until the worker stops claiming at all.
      // 上で何が漏れ出しても、スロットは必ず解放して pump を再実行しなければならない。
      // active にエントリが残ると、このアクティベーションは以後一切 claim されず（pump は active のキーを
      // 除外する）、activeSlotCount も膨らみ続け、最終的にワーカーが何も claim しなくなる。
      this.active.delete(activationKey(run.activation));
      if (!this.disposed && !this.fatalError) {
        void this.requestPump().catch(() => undefined);
      }
    }
  }

  // 【補足】リース期間の 1/3 後にリース延長を行うタイマーを仕掛ける（期限前に最大 2 回は延長の機会がある）。
  // 延長処理の Promise は run.renewal に保持し、execute() がハンドラ終了後にその完了を待てるようにする。
  // unref() により、このタイマーだけが残っていても Node.js プロセスの終了を妨げない。
  private scheduleRenewal(run: ActiveRun): void {
    const delay = Math.max(1, Math.floor(this.options.leaseDurationMs / 3));
    run.renewalTimer = setTimeout(() => {
      // The catch keeps a renew failure from sitting unhandled between the
      // tick and execute()'s `await run.renewal`; halt() makes it loud and
      // marks the run abandoned, so execute() then skips its release.
      // catch は、タイマー発火から execute() の `await run.renewal` までの間に延長失敗が
      // 未処理のまま残るのを防ぐ。halt() で目立つ形にし、run を放棄済みにするので、execute() は release を省略する。
      run.renewal = this.renew(run)
        .catch((error: unknown) => {
          this.halt(toError(error));
        })
        .finally(() => {
          run.renewal = undefined;
        });
    }, delay);
    run.renewalTimer.unref();
  }

  // 【補足】リースを 1 回延長する。成功したら新しいリースに差し替え、次の延長を予約する。
  // 失敗時の分岐:
  // - StaleLease（リースが既に自分のものでない）→ 放棄してハンドラを中断
  // - ストア停止 → halt
  // - 一時失敗 → リースに余裕があれば次の周期で再試行、余裕が無ければ放棄（期限切れ後に再キューされる）
  private async renew(run: ActiveRun): Promise<void> {
    if (run.finishing || run.abandoned || this.disposed) return;
    try {
      run.lease = await this.store.renew(
        run.lease,
        this.options.leaseDurationMs,
      );
      this.noteStoreOutcome();
      run.transientFailures = 0;
      if (!run.finishing && !run.abandoned && !this.disposed) {
        this.scheduleRenewal(run);
      }
    } catch (error) {
      if (error instanceof ManagedActivationStaleLeaseError) {
        // The lease is provably no longer ours; another worker owns the
        // activation's outcome now. The dropped run itself is an absorbed
        // failure even when it recorded no transient one — without counting
        // it, a store call that resolves past the lease edge on every run
        // would re-queue and re-execute the activation without bound.
        // リースはもう確実に自分のものではなく、アクティベーションの結果は別のワーカーが持つ。
        // 一時失敗を 1 つも記録していなくても、打ち切られた run 自体を吸収した失敗として数える。
        // 数えないと、毎回リース期限を過ぎてから応答するストア呼び出しがあった場合に、
        // アクティベーションが際限なく再キュー・再実行されてしまう。
        this.noteAbandonedFailures(run, 1);
        run.abandoned = true;
        // The handler may have settled while this renewal was in flight:
        // only a genuinely preempted handler forfeits its own outcome.
        // この延長の実行中にハンドラが終わっていた可能性がある。
        // 本当に途中で横取りされたハンドラだけが、自分の結果を失う（失敗扱いになる）。
        run.abortedInFlight = !run.finishing;
        run.controller.abort(error);
        return;
      }
      const storeHalted = this.store.haltedError;
      if (storeHalted) {
        this.halt(storeHalted);
        return;
      }
      // Transient: the write provably never happened, so the lease is still
      // current. While it has headroom for another renewal tick, retry on
      // the cadence instead of aborting the run over one IO failure.
      // 一時失敗: 書き込みは確実に行われていないので、リースはまだ有効。次の延長周期まで
      // 期限に余裕がある間は、IO 失敗 1 回で run を中断せず、通常の周期で再試行する。
      run.transientFailures++;
      this.noteStoreOutcome(error);
      if (this.fatalError || this.disposed) return;
      // A run whose handler already finished belongs to execute()'s release
      // path, which owns the outcome's retry and terminal record; abandoning
      // here would drop a completed outcome and re-run the handler.
      // ハンドラが既に終わった run は execute() の release 経路の担当であり、結果の再試行と
      // 最終記録はそちらが持つ。ここで放棄すると完了済みの結果を捨ててハンドラを再実行することになる。
      if (run.finishing || run.abandoned) return;
      // 【補足】headroom = リース期限までの残り時間。次の延長周期（interval）より長く残っていれば再試行できる。
      // ストアの時計が信用できない（undefined）場合は余裕 0 とみなして安全側（放棄）に倒す。
      const interval = Math.max(
        1,
        Math.floor(this.options.leaseDurationMs / 3),
      );
      const now = this.storeNow();
      const headroom = now === undefined ? 0 : run.lease.expiresAt - now;
      if (headroom > interval) {
        debugLogger.warn(
          `Managed activation '${run.lease.activationId}' renewal failed` +
            ` transiently; retrying within its lease:` +
            ` ${toError(error).message}`,
        );
        this.scheduleRenewal(run);
        return;
      }
      // No headroom left for another tick: the lease lapses and the
      // recovery wake re-queues the activation. The handler may still be in
      // flight, so the terminal decision belongs to execute() — it awaits
      // the handler and records the handler's own outcome once the
      // activation's transient-failure budget is spent.
      // 次の周期までの余裕が無い: リースは失効し、回復ウェイクがアクティベーションを再キューする。
      // ハンドラはまだ実行中かもしれないので、最終結果の判断は execute() に任せる。execute() は
      // ハンドラの終了を待ち、アクティベーションの一時失敗予算が尽きていればハンドラ自身の結果を記録する。
      debugLogger.warn(
        `Managed activation '${run.lease.activationId}' abandoned` +
          ` after a renewal failure: ${toError(error).message}`,
      );
      this.abandonAfterTransientFailures(run, error);
    }
  }

  /**
   * Reads the store clock without letting a validating-clock throw escape an
   * error path: undefined means "the clock cannot be trusted", which callers
   * treat as no headroom / lease expired — the fail-safe that abandons and
   * lets the consecutive-failure streak escalate to a loud halt.
   *
   * 日本語
   * ストアの時計を読む。検証付きの時計が例外を投げても、それをエラー処理経路の外へ漏らさない。
   * undefined は「時計を信用できない」を意味し、呼び出し側はこれを「余裕なし／リース期限切れ」として扱う。
   * これは放棄に倒して、連続失敗カウントが最終的に明示的な停止（halt）へ発展するようにするフェイルセーフである。
   */
  private storeNow(): number | undefined {
    try {
      return this.store.getCurrentTime();
    } catch {
      return undefined;
    }
  }

  /**
   * Tracks consecutive transient store failures. Any successful store call
   * resets the streak; reaching the bound means the "transient" failure is a
   * persistent outage in disguise, and the worker halts loudly instead of
   * spinning forever.
   *
   * 日本語
   * 連続した一時的ストア失敗を数える。ストア呼び出しが 1 回でも成功すれば連続カウントはリセットされる。
   * 上限に達したら、その「一時的」失敗は実は恒久障害であるとみなし、永遠に空回りする代わりに
   * ワーカーを明示的に停止させる。
   * 【補足】引数なしで呼ぶと「成功」、エラーを渡すと「一時失敗」の記録になる。
   * 上限は MAX_TRANSIENT_STORE_FAILURES_PER_SLOT × maxActiveSlots。
   */
  private noteStoreOutcome(error?: unknown): void {
    if (error === undefined) {
      this.transientStoreFailures = 0;
      return;
    }
    this.transientStoreFailures++;
    // A dispose or halt raced the failure: the streak still counts, but the
    // escalation must not record a bogus store halt on a dead worker.
    // dispose/halt と失敗が競合した場合: カウントは進めるが、停止済みワーカーに
    // 偽のストア起因の停止理由を記録してはならない。
    if (this.disposed || this.fatalError) return;
    if (
      this.transientStoreFailures >=
      MAX_TRANSIENT_STORE_FAILURES_PER_SLOT *
        Math.max(1, this.options.maxActiveSlots)
    ) {
      this.halt(
        new Error(
          `Harness Worker '${this.options.workerId}' halted after` +
            ` ${this.transientStoreFailures} consecutive transient store` +
            ` failures; last: ${toError(error).message}`,
        ),
      );
    }
  }

  /**
   * Bounded release retries, spaced by RELEASE_RETRY_DELAY_MS and only while
   * the lease is still ours. Returns 'released' once the outcome is recorded,
   * 'stale' if the lease is provably lost, and 'exhausted' once the attempt
   * bound, the lease window, or the worker's liveness runs out.
   *
   * 日本語
   * 回数制限付きの release 再試行。RELEASE_RETRY_DELAY_MS 間隔で、リースがまだ自分のものである間だけ行う。
   * 結果が記録されれば 'released'、リースを確実に失っていれば 'stale'、試行回数・リース期限・
   * ワーカーの生存状態のいずれかが尽きたら 'exhausted' を返す。
   * 【補足】戻り値の型は文字列リテラルのユニオンで、呼び出し側（execute()）が 3 通りを分岐する。
   */
  private async retryReleaseWithinLease(
    run: ActiveRun,
    outcome: 'completed' | 'failed',
  ): Promise<'released' | 'stale' | 'exhausted'> {
    for (let attempt = 0; attempt < MAX_RELEASE_ATTEMPTS; attempt++) {
      if (this.disposed || this.fatalError || this.store.haltedError) {
        return 'exhausted';
      }
      const now = this.storeNow();
      if (now === undefined || now >= run.lease.expiresAt) {
        return 'exhausted';
      }
      // 【補足】setTimeout を Promise で包んだ非同期スリープ（Java の Thread.sleep と違いスレッドは止めない）。
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, RELEASE_RETRY_DELAY_MS);
        timer.unref();
      });
      // A dispose or halt that landed during the sleep must stop the write:
      // dispose leaves the lease to lapse so a successor re-queues the
      // activation, and a terminal release here would make that retryable
      // failure permanent.
      // スリープ中に dispose/halt が起きたら書き込みを止めなければならない。dispose はリースを
      // 失効させて後継ワーカーに再キューさせる設計であり、ここで最終的な release をすると、
      // 再試行できたはずの失敗が恒久的な結果になってしまう。
      if (this.disposed || this.fatalError || this.store.haltedError) {
        return 'exhausted';
      }
      try {
        await this.store.release(run.lease, outcome);
        this.noteStoreOutcome();
        this.activationTransientFailures.delete(activationKey(run.activation));
        return 'released';
      } catch (error) {
        if (error instanceof ManagedActivationStaleLeaseError) {
          return 'stale';
        }
        const storeHalted = this.store.haltedError;
        if (storeHalted) {
          this.halt(storeHalted);
          return 'exhausted';
        }
        run.transientFailures++;
        this.noteStoreOutcome(error);
      }
    }
    return 'exhausted';
  }

  /**
   * Merges the transient failures an abandoned run absorbed into the
   * activation's cross-run budget. Every abandon path must call it: in the
   * single-owner store a stale lease is an expired one, so the activation
   * re-queues here — dropping the count would let a persistently failing
   * activation re-run forever. A stale-ended run passes a minimum of one:
   * the dropped run is itself an absorbed failure even when it recorded no
   * transient one.
   *
   * 日本語
   * 放棄された run が吸収した一時失敗の回数を、アクティベーション単位の（再実行をまたぐ）予算に加算する。
   * すべての放棄経路で呼ばなければならない。単一所有者のストアでは「古い（stale）リース」とは
   * 期限切れのリースのことなので、アクティベーションはここから再キューされる。回数を捨てると、
   * 失敗し続けるアクティベーションが永遠に再実行されてしまう。stale で終わった run は最低 1 を渡す:
   * 一時失敗を記録していなくても、打ち切られた run 自体が吸収した失敗だからである。
   * 【補足】`minimum = 0` は引数のデフォルト値（Java のオーバーロードの代わりに使える）。
   */
  private noteAbandonedFailures(run: ActiveRun, minimum = 0): void {
    const absorbed = Math.max(run.transientFailures, minimum);
    if (absorbed === 0) return;
    const key = activationKey(run.activation);
    this.activationTransientFailures.set(
      key,
      (this.activationTransientFailures.get(key) ?? 0) + absorbed,
    );
  }

  /**
   * Abandons a run after transient store failures: the handler is aborted,
   * the lease is left to expire and the recovery wake re-queues the
   * activation. The terminal decision is not made here: the handler may
   * still be in flight, so execute() records the handler's own outcome once
   * the run settles and the activation's transient-failure budget is spent.
   *
   * 日本語
   * 一時的なストア失敗の後に run を放棄する: ハンドラを中断し、リースは期限切れに任せ、
   * 回復ウェイクがアクティベーションを再キューする。最終結果の判断はここでは行わない。
   * ハンドラはまだ実行中かもしれないので、run が終わり、アクティベーションの一時失敗予算が
   * 尽きた時点で execute() がハンドラ自身の結果を記録する。
   * 【補足】呼び出し元は renew()（延長の余裕切れ）と execute()（release 再試行の枯渇）。
   */
  private abandonAfterTransientFailures(run: ActiveRun, error: unknown): void {
    run.abandoned = true;
    run.abortedInFlight = !run.finishing;
    run.controller.abort(error);
    this.noteAbandonedFailures(run);
  }

  /**
   * Records the terminal outcome for an activation whose transient-failure
   * budget is spent. Called only from execute() after the handler settled,
   * so the write never certifies a still-running handler; the outcome is
   * the handler's own unless the scheduler itself aborted the run
   * mid-handler, which is recorded as a failure. A lease that lapsed while
   * the run was abandoning is re-claimed first: release() fences on the
   * remembered lease and would reject it as stale, so the terminal write
   * needs the fresh claim's lease. Returns true once the outcome is
   * durably recorded.
   *
   * 日本語
   * 一時失敗予算を使い切ったアクティベーションの最終結果を記録する。ハンドラ終了後の execute() からのみ
   * 呼ばれるので、まだ実行中のハンドラの結果を確定させることはない。記録する結果は基本的にハンドラ自身のものだが、
   * スケジューラー自身がハンドラ実行中に中断した run は失敗として記録する。放棄処理の間にリースが失効していたら
   * 先に再 claim する: release() は記憶しているリースでフェンシングするため、古いリースでは stale として
   * 拒否される。よって最終書き込みには新しく claim したリースが必要になる。
   * 結果が永続的に記録されたら true を返す。
   */
  private async settleTerminalOutcome(
    run: ActiveRun,
    outcome: 'completed' | 'failed',
  ): Promise<boolean> {
    // Yield one scheduler turn before committing: a dispose() or halt()
    // racing the abandon decision must land before the write is issued,
    // because a terminal record from a stopped worker would make a
    // retryable failure permanent.
    // 確定書き込みの前にイベントループを 1 周譲る。放棄判断と競合する dispose()/halt() は、
    // 書き込み発行より先に反映されなければならない。停止したワーカーが最終結果を記録すると、
    // 再試行できたはずの失敗が恒久的になるため。
    // 【補足】setTimeout(…, 0) はマクロタスクとして次周回に回るので、既に予約済みのタイマー等が先に動く。
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 0);
      timer.unref();
    });
    if (this.disposed || this.fatalError || this.store.haltedError) {
      return false;
    }
    try {
      await this.store.release(run.lease, outcome);
    } catch (error) {
      if (!(error instanceof ManagedActivationStaleLeaseError)) {
        return this.noteTerminalWriteFailure(error);
      }
      // The remembered lease is stale — in the single-owner store that is
      // an expired one. Re-claim so the terminal write fences on a live
      // lease; a live foreign claim means another worker owns the outcome.
      // 記憶しているリースは古い（単一所有者のストアでは期限切れを意味する）。最終書き込みが有効な
      // リースでフェンシングされるよう再 claim する。他者の有効な claim があれば、結果はそのワーカーのもの。
      if (this.disposed || this.fatalError) return false;
      let fresh: ManagedActivationLease | undefined;
      try {
        fresh = await this.store.claim(
          run.activation,
          this.options.workerId,
          this.options.leaseDurationMs,
        );
      } catch (claimError) {
        return this.noteTerminalWriteFailure(claimError);
      }
      // 【補足】claim がリースを返さない＝他のワーカーが有効なリースを持っている。
      if (!fresh) return false;
      // A dispose or halt that landed during the claim must stop the write:
      // the fresh lease is left to lapse so a successor re-queues the
      // activation.
      // claim 中に dispose/halt が起きたら書き込みを止める。新しいリースは失効に任せ、
      // 後継ワーカーがアクティベーションを再キューする。
      if (this.disposed || this.fatalError || this.store.haltedError) {
        return false;
      }
      try {
        await this.store.release(fresh, outcome);
      } catch (secondError) {
        if (secondError instanceof ManagedActivationStaleLeaseError) {
          // Lost the fresh lease too; keep the spent budget and leave the
          // activation to its new owner.
          // 新しいリースも失った。使い切った予算はそのまま残し、アクティベーションは新しい所有者に任せる。
          return false;
        }
        return this.noteTerminalWriteFailure(secondError);
      }
    }
    this.noteStoreOutcome();
    this.activationTransientFailures.delete(activationKey(run.activation));
    return true;
  }

  /**
   * Classifies a terminal-write failure the way every other store
   * continuation does: a halted store (consistency damage) halts the worker
   * loudly, a transient one keeps the spent budget so the re-run re-attempts
   * the write. On a disposed or halted scheduler neither happens — a bogus
   * 'is disposed' halt must not overwrite a clean shutdown.
   *
   * 日本語
   * 最終書き込みの失敗を、他のストア継続処理と同じ方針で分類する。ストアが停止していれば（整合性の破損）
   * ワーカーを明示的に停止させ、一時失敗なら使い切った予算を保ったまま、再実行時に書き込みを再試行させる。
   * dispose/halt 済みのスケジューラーではどちらも行わない — 偽の「is disposed」停止で正常な終了を上書きしないため。
   * 【補足】戻り値の型 `false` はリテラル型で、常に false を返すことを型で表している。
   */
  private noteTerminalWriteFailure(error: unknown): false {
    if (this.disposed || this.fatalError) return false;
    const storeHalted = this.store.haltedError;
    if (storeHalted) {
      this.halt(storeHalted);
      return false;
    }
    // The terminal write failed transiently; the lease expiry re-queues the
    // activation and its next abandon re-attempts the terminal release.
    // 最終書き込みが一時的に失敗した。リースの失効でアクティベーションは再キューされ、
    // 次に放棄されたときに最終 release が再試行される。
    this.noteStoreOutcome(error);
    return false;
  }

  // 【補足】メモリ待ち状態を解除し、ポーリング間隔を初期値に戻す。
  private clearMemoryBlocked(): void {
    this.memoryBlocked = false;
    this.memoryBlockedPollMs = MEMORY_BLOCKED_POLL_MS;
  }

  /** Arms the wake a memory-blocked pump still needs and steps the backoff. （メモリ待ちの pump に必要なウェイクを仕掛け、バックオフを 1 段進める） */
  private armBlockedWake(): void {
    // A dispose or halt may have raced the decision to arm; a wake firing on
    // a dead scheduler surfaces a bogus 'is disposed' halt.
    // 仕掛ける判断と dispose/halt が競合した可能性がある。停止済みスケジューラーでウェイクが発火すると
    // 偽の「is disposed」停止が表面化する。
    if (this.disposed || this.fatalError) return;
    // 【補足】リース期限切れのウェイクを仕掛けた場合は新たに claim できる機会なので間隔を初期値へ戻し、
    // ポーリングを仕掛けた場合は間隔を倍にする（上限 30 秒）。
    const wake = this.scheduleRecoveryWake(this.memoryBlockedPollMs);
    this.memoryBlockedPollMs =
      wake === 'lease'
        ? MEMORY_BLOCKED_POLL_MS
        : Math.min(this.memoryBlockedPollMs * 2, MEMORY_BLOCKED_POLL_MAX_MS);
  }

  // 【補足】delay ミリ秒後に pump を起こすタイマーを設定する（1 本だけ保持。pump 冒頭で解除される）。
  private armRecoveryTimer(delay: number): void {
    this.recoveryTimer = setTimeout(() => {
      this.recoveryTimer = undefined;
      void this.requestPump().catch(() => undefined);
    }, delay);
    this.recoveryTimer.unref();
  }

  /**
   * Arms the recovery wake for the next reclaimable lease expiry. A blocked
   * pump passes its headroom poll cadence and takes the sooner lease wake
   * only when the lease expires inside the base poll interval: reclaiming
   * waits on headroom either way, so a later expiry is covered by the
   * cadence. Returns what was armed — 'lease' restarts the blocked backoff,
   * since a lease transition is a fresh chance to claim.
   *
   * 日本語
   * 次に回収可能になるリースの期限に合わせて回復ウェイクを仕掛ける。メモリ待ちの pump は
   * 自分のポーリング間隔を渡し、リース期限が基本ポーリング間隔（1 秒）以内に来る場合に限って
   * その早いリースウェイクを採用する。いずれにせよ回収にはメモリ余裕が必要なので、それより遅い期限は
   * ポーリングで拾える。仕掛けたものを返す — 'lease' はブロック時のバックオフをリセットする
   * （リースの状態遷移は新たに claim できる機会だから）。
   * 【補足】'none' は何も仕掛けなかったことを表す（待つべきリースが無くブロックもしていない、または停止済み）。
   */
  private scheduleRecoveryWake(
    blockedPollMs?: number,
  ): 'lease' | 'poll' | 'none' {
    // A dispose or halt may have raced the decision to arm; a wake firing on
    // a dead scheduler surfaces a bogus 'is disposed' halt.
    // 仕掛ける判断と dispose/halt が競合した可能性がある。停止済みスケジューラーでウェイクが発火すると
    // 偽の「is disposed」停止が表面化する。
    if (this.disposed || this.fatalError) return 'none';
    // 【補足】未完了のアクティベーションをキュー順に走査し、各セッションの先頭だけを見る
    // （同一セッション内は直列なので、先頭以外のリースは回収対象にならない）。
    // 先頭が他者（または過去の自分）に割り当て済み（assigned）で、自分が実行中でないものの
    // リース期限のうち最も早いものを expiry とする。
    const activeKeys = new Set(this.active.keys());
    const seenSessions = new Set<string>();
    const pendingKeys = new Set<string>();
    let expiry: number | undefined;
    for (const activation of this.store.listPending()) {
      pendingKeys.add(activationKey(activation.descriptor));
      const key = sessionKey(activation.descriptor);
      if (seenSessions.has(key)) continue;
      seenSessions.add(key);
      if (
        activation.status !== 'assigned' ||
        activeKeys.has(activationKey(activation.descriptor))
      ) {
        continue;
      }
      expiry =
        expiry === undefined
          ? activation.lease!.expiresAt
          : Math.min(expiry, activation.lease!.expiresAt);
    }
    // An activation that is neither pending nor running can never be
    // re-queued; drop its budget entry so the map tracks only live work.
    // 未完了でも実行中でもないアクティベーションは二度と再キューされないので、その予算エントリを削除し、
    // Map が生きている作業だけを追跡するようにする（メモリリーク防止）。
    // 【補足】Map の反復中の delete は JS では安全（Java の ConcurrentModificationException は起きない）。
    for (const key of this.activationTransientFailures.keys()) {
      if (!pendingKeys.has(key) && !activeKeys.has(key)) {
        this.activationTransientFailures.delete(key);
      }
    }
    if (expiry === undefined) {
      // No reclaimable lease; a blocked pump with queued work still polls
      // for headroom, since nothing else re-runs it.
      // 回収可能なリースが無い。キューに作業を抱えたままブロックしている pump は、他に再実行してくれる
      // ものが無いので、引き続きメモリ余裕をポーリングする。
      if (blockedPollMs === undefined) return 'none';
      this.armRecoveryTimer(blockedPollMs);
      return 'poll';
    }
    const remaining = expiry - this.store.getCurrentTime();
    if (
      blockedPollMs !== undefined &&
      (remaining <= 0 || remaining > MEMORY_BLOCKED_POLL_MS)
    ) {
      this.armRecoveryTimer(blockedPollMs);
      return 'poll';
    }
    // An already-expired lease is reclaimable now, but a zero delay would
    // spin the pump while the worker stays memory-blocked — poll instead.
    // 既に期限切れのリースは今すぐ回収可能だが、遅延 0 にするとワーカーがメモリ待ちのままの間
    // pump が空回りするので、代わりに 1 秒でポーリングする。
    // 【補足】2_147_483_647 は setTimeout が扱える最大遅延（約 24.8 日、32bit 符号付き整数の上限）。
    // これを超えると Node.js は遅延を 1ms とみなしてしまうため上限で切り詰めている。
    this.armRecoveryTimer(
      Math.min(remaining <= 0 ? 1_000 : remaining, 2_147_483_647),
    );
    return 'lease';
  }

  // 【補足】回復不能な状態でスケジューラーを停止する（最初の理由だけを保持）。
  // dispose と同様に実行中の run を放棄・中断するが、fatalError が設定されるので以後の
  // start/submit などは assertUsable() でこのエラーを投げる。haltedError で外部から理由を参照できる。
  private halt(error: Error): void {
    if (this.fatalError) return;
    this.fatalError = error;
    if (this.recoveryTimer) clearTimeout(this.recoveryTimer);
    this.recoveryTimer = undefined;
    for (const run of this.active.values()) {
      run.abandoned = true;
      if (run.renewalTimer) clearTimeout(run.renewalTimer);
      run.controller.abort(error);
    }
  }

  // 【補足】停止（halt）または破棄（dispose）済みなら例外を投げる。公開メソッドと pump の入口で使う。
  private assertUsable(): void {
    if (this.fatalError) throw this.fatalError;
    if (this.disposed) {
      throw new Error(`Harness Worker '${this.options.workerId}' is disposed.`);
    }
  }
}
