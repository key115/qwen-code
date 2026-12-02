// 【補足】このファイルの役割: ChannelLoopStore に保存されたループ（cron 予約ジョブ）を定期的に調べ、
// 実行時刻が来たものをチャネルに実行させるスケジューラ。
// - 生成: packages/cli/src/commands/channel/start.ts と packages/cli/src/commands/channel/daemon-worker.ts。
//   nextFireTime（cron 式の次回時刻計算）は CLI 側から注入される。
// - 実行: ChannelLoopRunner.runLoopPrompt()（実体は ChannelBase.runLoopPrompt()、
//   packages/channels/base/src/ChannelBase.ts）がエージェントにプロンプトを送り、結果をチャットへ送る。
// - 主な仕組み:
//   1. setInterval（既定 60 秒）ごとに tick() → 期限到来の有効ジョブを最大 5 件まで並行起動
//   2. 実行前に runningSince/lastFiredAt を保存、終了後に結果・失敗数を保存
//   3. 連続失敗が上限（既定 5 回）に達したら自動で無効化
//   4. generation（stop() で増える世代番号）で、停止後に完了した古い実行の結果を書き込まないようにする
//   5. recoveryEpoch で、ブリッジ（エージェントプロセス）再起動による中断を失敗回数に数えない
import type {
  ChannelLoop,
  ChannelLoopPatch,
  ChannelLoopStore,
} from './ChannelLoopStore.js';

// 【補足】保存する実行結果プレビューの最大文字数と、同時に実行できるループ数の上限。
const MAX_RESULT_PREVIEW_LENGTH = 500;
const MAX_CONCURRENT_LOOP_FIRES = 5;

// 【補足】ループを実行できるチャネルのインターフェース（ChannelBase が実装）。
// timeoutMs: 実行のタイムアウト、shouldContinue: 実行途中で「まだ続けてよいか」を問い合わせるコールバック
// （ループが取り消された・スケジューラが止まった場合に false を返し、結果の送信を止める）。
// 戻り値は結果テキスト（プレビューとして保存）。ChannelLoopSkippedError を投げると「スキップ」扱い。
export interface ChannelLoopRunner {
  runLoopPrompt(
    job: ChannelLoop,
    options?: { timeoutMs?: number; shouldContinue?: () => Promise<boolean> },
  ): Promise<string | undefined>;
}

// 【補足】store は Pick<…> で必要なメソッド（list/update/disable）だけを要求する。テストで
// 簡単なフェイクを渡せるようにするため（構造的型付け: 形が合えばクラスを継承していなくてもよい）。
// channels はチャネル名 → 実行者の Map。nextFireTime は cron 式と基準時刻から次回実行時刻を返す関数。
export interface ChannelLoopSchedulerOptions {
  store: Pick<ChannelLoopStore, 'list' | 'update' | 'disable'>;
  channels: ReadonlyMap<string, ChannelLoopRunner>;
  nextFireTime: (cron: string, after: Date) => Date;
  now?: () => Date;
  maxConsecutiveFailures?: number;
  intervalMs?: number;
  loopTimeoutMs?: number;
}

/** Why a loop run was skipped; carried as data so reporting never depends on message wording. （ループ実行がスキップされた理由。報告がメッセージの文言に依存しないよう、データとして持ち運ぶ） */
export type ChannelLoopSkipReason = 'cancel_command' | 'clear' | 'dropped';

// 【補足】ループ実行が「失敗」ではなく「スキップ」されたことを表す例外。ChannelBase.runLoopPrompt() などが
// 投げる（例: セッションがクリアされた、取り消しコマンドが来た、配信前に破棄された）。
// スケジューラはこれを受けると失敗回数を増やさず、終了時刻だけを記録する（recordSkipped）。
// reason: 'cancel_command' = 取り消しコマンド、'clear' = セッションのクリア、'dropped' = その他の破棄。
export class ChannelLoopSkippedError extends Error {
  constructor(
    message: string,
    readonly reason: ChannelLoopSkipReason = 'dropped',
  ) {
    super(message);
  }
}

export class ChannelLoopScheduler {
  private readonly store: Pick<ChannelLoopStore, 'list' | 'update' | 'disable'>;
  private readonly channels: ReadonlyMap<string, ChannelLoopRunner>;
  private readonly nextFireTime: (cron: string, after: Date) => Date;
  private readonly now: () => Date;
  private readonly maxConsecutiveFailures: number;
  private readonly intervalMs: number;
  private readonly loopTimeoutMs: number;
  // 【補足】`ReturnType<typeof setInterval>` は setInterval の戻り値型（Node では Timeout オブジェクト）。
  private timer: ReturnType<typeof setInterval> | undefined;
  // 【補足】実行中の tick。tick() の多重実行を防ぎ、実行中なら同じ Promise を返す。
  private runningTick: Promise<void> | undefined;
  // 【補足】実行中のジョブ ID → 実行ごとの一意トークン（Symbol）。同じジョブの二重起動を防ぎ、
  // stop() 後に新しい実行が始まっていても、古い実行の finally が新しい印を消さないようにする。
  private readonly inFlightJobs = new Map<string, symbol>();
  // 【補足】世代番号。stop() のたびに増やし、各非同期処理は開始時の値と比べて「停止後なら何もしない」。
  private generation = 0;
  // 【補足】ブリッジ復旧の回数。実行開始時と例外発生時で値が違えば、ブリッジ再起動で中断されたとみなす。
  private recoveryEpoch = 0;

  constructor(options: ChannelLoopSchedulerOptions) {
    this.store = options.store;
    this.channels = options.channels;
    this.nextFireTime = options.nextFireTime;
    this.now = options.now ?? (() => new Date());
    this.maxConsecutiveFailures = options.maxConsecutiveFailures ?? 5;
    this.intervalMs = options.intervalMs ?? 60_000;
    this.loopTimeoutMs = options.loopTimeoutMs ?? 5 * 60_000;
  }

  // 【補足】スケジューラを開始する。
  //   1. 起動時の後始末（前回プロセスが残した runningSince を消す）を行い、完了後に初回 tick を実行
  //   2. 並行して setInterval で定期 tick を登録
  // `void` は Promise を意図的に待たないことを示す（fire-and-forget）。エラーは catch で stderr に出す。
  // `unref?.()` はこのタイマーだけではプロセスを生かし続けないようにする（終了を妨げない）。
  start(): void {
    if (this.timer) return;
    const generation = this.generation;
    const startup = this.reconcileStartupState();
    void startup
      .then(() => {
        if (!this.timer || this.generation !== generation) return;
        return this.tick();
      })
      .catch((err) => {
        process.stderr.write(`[scheduler] initial tick failed: ${err}\n`);
      });
    this.timer = setInterval(() => {
      void this.tick().catch((err) => {
        process.stderr.write(`[scheduler] interval tick failed: ${err}\n`);
      });
    }, this.intervalMs);
    this.timer.unref?.();
  }

  // 【補足】停止。タイマーを止めて世代番号を進めることで、実行中のジョブは結果を保存せずに終わる
  // （runningSince は各実行が自分で掃除する）。実行中の runLoopPrompt 自体は中断しない。
  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
    }
    this.timer = undefined;
    this.runningTick = undefined;
    this.generation++;
    this.inFlightJobs.clear();
  }

  /**
   * Mark that a bridge recovery started. Loop prompts already in flight that
   * the bridge replacement aborts are cleared instead of counted as agent
   * failures, so a crash-restart cannot auto-disable a loop.
   *
   * 日本語
   * ブリッジの復旧が始まったことを記録する。ブリッジの置き換えで中断された実行中のループプロンプトは、
   * エージェントの失敗として数えずに状態をクリアするので、クラッシュ → 再起動でループが自動無効化
   * されることはない。
   * 【補足】packages/cli/src/commands/channel/start.ts の recoverBridge() から呼ばれる。
   */
  markBridgeRecovery(): void {
    this.recoveryEpoch++;
  }

  // 【補足】起動時の整合処理。前回プロセスが実行中に終了すると runningSince が残るので消しておく
  // （isDue は runningSince を見ないが、ChannelBase のループ一覧表示が 'running' のままになるのを防ぐ）。
  private async reconcileStartupState(): Promise<void> {
    const jobs = await this.store.list();
    const staleRunning = jobs.filter((job) => job.runningSince);
    for (const job of staleRunning) {
      await this.clearRunningSince(job.id);
    }
    const enabledCount = jobs.filter((job) => job.enabled).length;
    process.stderr.write(
      `[scheduler] started, tick interval ${this.intervalMs}ms, jobs ${jobs.length}, enabled ${enabledCount}, cleared stale running ${staleRunning.length}\n`,
    );
  }

  // 【補足】1 回分の確認処理。既に実行中の tick があればそれを返し、重ねて実行しない。
  // finally で runningTick を解除するが、その間に stop() 等で別の tick に変わっていれば触らない。
  async tick(): Promise<void> {
    if (this.runningTick) return this.runningTick;
    const tick = this.runTick().finally(() => {
      if (this.runningTick === tick) {
        this.runningTick = undefined;
      }
    });
    this.runningTick = tick;
    return this.runningTick;
  }

  // 【補足】期限到来ジョブの選定と起動。条件: 有効 / 実行できるチャネルが登録済み / 実行中でない / 期限到来。
  // 空きスロット（最大 5 − 実行中数）の分だけ fireOnce() を待たずに起動する。残りは次の tick に回る。
  private async runTick(): Promise<void> {
    const generation = this.generation;
    const now = this.now();
    const jobs = await this.store.list();
    if (this.generation !== generation) {
      return;
    }
    const dueJobs = jobs.filter(
      (job) =>
        job.enabled &&
        this.channels.has(job.channelName) &&
        !this.inFlightJobs.has(job.id) &&
        this.isDue(job, now),
    );
    const availableSlots = MAX_CONCURRENT_LOOP_FIRES - this.inFlightJobs.size;
    if (availableSlots <= 0) return;
    for (const job of dueJobs.slice(0, availableSlots)) {
      void this.fireOnce(job, now, generation);
    }
  }

  // 【補足】期限判定: 基準時刻（lastAnchor）以降の次回 cron 時刻が現在以前なら実行する。
  // cron 式が不正なら例外を握りつぶして false（そのジョブだけ実行されない）。
  private isDue(job: ChannelLoop, now: Date): boolean {
    try {
      const after = new Date(lastAnchor(job));
      return this.nextFireTime(job.cron, after).getTime() <= now.getTime();
    } catch (err) {
      process.stderr.write(
        `[scheduler] invalid cron for loop ${job.id}: ${err}\n`,
      );
      return false;
    }
  }

  // 【補足】fire() のラッパー。inFlightJobs に印を付けてから実行し、想定外の例外はログに出して握りつぶす
  // （void で起動されるため、ここで捕まえないと未処理の Promise reject になる）。
  private async fireOnce(
    job: ChannelLoop,
    now: Date,
    generation: number,
  ): Promise<void> {
    const token = Symbol(job.id);
    this.inFlightJobs.set(job.id, token);
    try {
      await this.fire(job, now, generation);
    } catch (err) {
      process.stderr.write(
        `[scheduler] unhandled error for loop ${job.id}: ${err instanceof Error ? err.message : String(err)}\n`,
      );
    } finally {
      if (this.inFlightJobs.get(job.id) === token) {
        this.inFlightJobs.delete(job.id);
      }
    }
  }

  // 【補足】ループ 1 回の実行本体。流れ:
  //   1. 最新のジョブをストアから読み直し、無効化済み・停止後なら何もしない
  //   2. runningSince/lastFiredAt を保存（実行中の印。次回時刻の基準にもなる）
  //   3. runLoopPrompt() でエージェントに実行させる
  //   4. 例外時: スキップ → recordSkipped / 停止・無効化済み → 印を消すだけ /
  //      ブリッジ復旧中 → 失敗数を増やさずエラーだけ記録 / それ以外 → recordFailure
  //   5. 成功時: 自分の runningSince がまだ残っている場合だけ結果を保存（別処理が上書きしていたら諦める）。
  //      recurring でなければここで無効化する
  private async fire(
    job: ChannelLoop,
    now: Date,
    generation: number,
  ): Promise<void> {
    const channel = this.channels.get(job.channelName);
    if (!channel) {
      return;
    }
    const latestJob = await this.findJob(job.id);
    if (!latestJob?.enabled) return;
    if (this.generation !== generation) return;
    let recoveryEpoch = this.recoveryEpoch;

    const runningSince = now.toISOString();
    let resultPreview: string | undefined;
    try {
      await this.store.update(latestJob.id, {
        runningSince,
        lastFiredAt: runningSince,
      });
      if (this.generation !== generation) {
        await this.clearRunningSince(latestJob.id, runningSince);
        return;
      }
      recoveryEpoch = this.recoveryEpoch;
      resultPreview = await channel.runLoopPrompt(latestJob, {
        timeoutMs: this.loopTimeoutMs,
        shouldContinue: async () => {
          if (this.generation !== generation) {
            return false;
          }
          const currentJob = await this.findJob(latestJob.id);
          return currentJob?.enabled === true;
        },
      });
    } catch (err) {
      if (err instanceof ChannelLoopSkippedError) {
        await this.recordSkipped(latestJob.id, runningSince);
        return;
      }
      let currentJob: ChannelLoop | undefined;
      try {
        currentJob = await this.findJob(latestJob.id);
      } catch (findErr) {
        process.stderr.write(
          `[scheduler] findJob failed in catch for loop ${latestJob.id}: ${findErr instanceof Error ? findErr.message : String(findErr)}\n`,
        );
        await this.clearRunningSince(latestJob.id, runningSince);
        return;
      }
      if (this.generation !== generation || !currentJob?.enabled) {
        await this.clearRunningSince(latestJob.id, runningSince);
        return;
      }
      if (recoveryEpoch !== this.recoveryEpoch) {
        try {
          await this.store.update(latestJob.id, {
            lastFinishedAt: this.now().toISOString(),
            lastStatus: 'error',
            lastError: truncateError(
              err instanceof Error ? err.message : String(err),
            ),
            runningSince: undefined,
          });
        } catch {
          await this.clearRunningSince(latestJob.id, runningSince);
        }
        return;
      }
      await this.recordFailure(
        currentJob,
        now,
        err instanceof Error ? err.message : String(err),
      );
      return;
    }

    const currentJob = await this.findJob(latestJob.id);
    if (!currentJob || currentJob.runningSince !== runningSince) {
      return;
    }

    const finishedAt = this.now();
    const patch: ChannelLoopPatch = {
      lastFiredAt: runningSince,
      lastFinishedAt: finishedAt.toISOString(),
      lastResultPreview: truncateResultPreview(resultPreview),
      lastStatus: 'ok',
      lastError: undefined,
      consecutiveFailures: 0,
      runningSince: undefined,
      runCount: currentJob.runCount + 1,
    };
    if (!currentJob.recurring) {
      patch.enabled = false;
    }
    try {
      await this.store.update(latestJob.id, patch);
    } catch (err) {
      process.stderr.write(
        `[scheduler] loop ${latestJob.id} succeeded but status persist failed: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      await this.clearRunningSince(latestJob.id, runningSince);
    }
  }

  private async findJob(id: string): Promise<ChannelLoop | undefined> {
    const jobs = await this.store.list();
    return jobs.find((job) => job.id === id);
  }

  // 【補足】実行中の印を消す。expectedRunningSince を渡すと、それが自分の実行の印と一致する場合だけ消す
  // （後から始まった別の実行の印を誤って消さないため）。失敗してもログだけで例外は投げない。
  private async clearRunningSince(
    id: string,
    expectedRunningSince?: string,
  ): Promise<void> {
    try {
      if (expectedRunningSince) {
        const currentJob = await this.findJob(id);
        if (currentJob?.runningSince !== expectedRunningSince) return;
      }
      await this.store.update(id, { runningSince: undefined });
    } catch (err) {
      process.stderr.write(
        `[scheduler] failed to clear running state for loop ${id}: ${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
  }

  // 【補足】スキップを記録する。失敗数・実行回数・lastStatus は変えず、終了時刻だけ更新して印を消す。
  private async recordSkipped(
    id: string,
    expectedRunningSince: string,
  ): Promise<void> {
    try {
      const currentJob = await this.findJob(id);
      if (!currentJob || currentJob.runningSince !== expectedRunningSince) {
        return;
      }
      await this.store.update(id, {
        lastFinishedAt: this.now().toISOString(),
        runningSince: undefined,
      });
    } catch (err) {
      process.stderr.write(
        `[scheduler] failed to record skipped loop ${id}: ${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
  }

  // 【補足】失敗を記録する。連続失敗数と実行回数を増やし、エラーメッセージを 1000 文字に切り詰めて保存する。
  // 単発ジョブ（recurring=false）は 1 回で、繰り返しジョブは連続失敗が上限に達したら無効化する。
  private async recordFailure(
    job: ChannelLoop,
    now: Date,
    message: string,
  ): Promise<void> {
    const consecutiveFailures = job.consecutiveFailures + 1;
    const patch: ChannelLoopPatch = {
      lastFiredAt: now.toISOString(),
      lastFinishedAt: this.now().toISOString(),
      lastStatus: 'error',
      lastError: truncateError(message),
      lastResultPreview: undefined,
      consecutiveFailures,
      runningSince: undefined,
      runCount: job.runCount + 1,
    };
    if (!job.recurring) {
      patch.enabled = false;
    }
    if (consecutiveFailures >= this.maxConsecutiveFailures) {
      patch.enabled = false;
      process.stderr.write(
        `[scheduler] loop ${job.id} auto-disabled after ${consecutiveFailures} consecutive failures\n`,
      );
    }
    try {
      await this.store.update(job.id, patch);
    } catch (err) {
      process.stderr.write(
        `[scheduler] loop ${job.id} failure persist failed: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      await this.clearRunningSince(job.id);
    }
  }
}

// 【補足】次回実行時刻を計算する基準時刻。開始時刻と終了時刻の新しい方、どちらも無ければ作成時刻。
// 終了時刻も考慮するので、実行が長引いて次の cron 時刻を過ぎても、終了直後に続けて再実行されにくい。
function lastAnchor(job: ChannelLoop): string {
  if (job.lastFiredAt && job.lastFinishedAt) {
    return new Date(job.lastFiredAt).getTime() >
      new Date(job.lastFinishedAt).getTime()
      ? job.lastFiredAt
      : job.lastFinishedAt;
  }
  return job.lastFinishedAt ?? job.lastFiredAt ?? job.createdAt;
}

function truncateResultPreview(text: string | undefined): string | undefined {
  return text === undefined
    ? undefined
    : text.slice(0, MAX_RESULT_PREVIEW_LENGTH);
}

function truncateError(message: string): string {
  return message.slice(0, 1000);
}
