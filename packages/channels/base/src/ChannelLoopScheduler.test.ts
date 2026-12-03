// 【補足】このファイルの役割: ChannelLoopScheduler（./ChannelLoopScheduler.ts）の単体テスト。
// チャネルのループ（cron 予約ジョブ）を定期的に調べて実行するスケジューラについて、
//   - start()/stop() とタイマー、起動時の runningSince 掃除
//   - 期限判定（lastFiredAt / lastFinishedAt を基準にした次回時刻）、単発ジョブの無効化
//   - 失敗回数の記録と自動無効化、ブリッジ復旧（markBridgeRecovery）時の扱い、スキップ扱い
//   - 同時実行数の上限（5 件）、ハングしたジョブがほかを止めないこと、永続化失敗時の後始末
// を検証する。ストアは ChannelLoopStore 本物ではなく、メモリ上の jobs 配列を操作するフェイク
// （list/update/disable の 3 メソッドだけ）を使い、ファイル I/O を排除している。
// 実運用では packages/cli/src/commands/channel/start.ts などがスケジューラを生成する。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ChannelLoopScheduler,
  ChannelLoopSkippedError,
} from './ChannelLoopScheduler.js';
import type { ChannelLoop, ChannelLoopStore } from './ChannelLoopStore.js';

describe('ChannelLoopScheduler', () => {
  // 【補足】各テストで共有する状態。jobs はフェイクストアの「保存内容」、runLoopPrompt は
  // チャネル（ChannelLoopRunner）の実行メソッドのモック、nowMs はテストの「現在時刻」（ミリ秒）。
  // `Pick<ChannelLoopStore, ...>` は指定したメソッドだけを持つ型（Java のインターフェース抽出に近い）。
  let jobs: ChannelLoop[];
  let store: Pick<ChannelLoopStore, 'list' | 'update' | 'disable'>;
  let runLoopPrompt: ReturnType<typeof vi.fn>;
  let nowMs: number;

  // 【補足】テストの基準となる有効な繰り返しジョブ。cron は毎分（'* * * * *'）、作成は 01:00。
  const baseJob: ChannelLoop = {
    id: 'job-1',
    channelName: 'feishu-main',
    target: {
      channelName: 'feishu-main',
      senderId: 'alice',
      chatId: 'chat-1',
    },
    cwd: '/repo',
    cron: '* * * * *',
    prompt: 'summarize',
    label: 'summary',
    recurring: true,
    enabled: true,
    createdBy: 'Alice',
    createdAt: '2026-06-30T01:00:00.000Z',
    consecutiveFailures: 0,
    runCount: 0,
  };

  // 【補足】runLoopPrompt の第 2 引数（options）を照合するマッチャーを作るヘルパー。
  // 既定のタイムアウトは 5 分（300_000ms、スケジューラの loopTimeoutMs 既定値）で、
  // shouldContinue は関数であることだけを確認する。
  const runOptions = (timeoutMs = 300_000) =>
    expect.objectContaining({
      timeoutMs,
      shouldContinue: expect.any(Function),
    });

  // 【補足】テストごとに状態を初期化する。現在時刻は 01:05:30（作成時刻 01:00 より後）。
  // update/disable のフェイクは jobs 配列を新しい配列に置き換え、実ストアの「部分更新」を再現する。
  // runLoopPrompt は既定で 'done summary' を返して成功する。
  beforeEach(() => {
    jobs = [{ ...baseJob }];
    nowMs = Date.parse('2026-06-30T01:05:30.000Z');
    store = {
      list: vi.fn(async () => jobs),
      update: vi.fn(async (id, patch) => {
        jobs = jobs.map((job) => (job.id === id ? { ...job, ...patch } : job));
        return true;
      }),
      disable: vi.fn(async (id) => {
        jobs = jobs.map((job) =>
          job.id === id ? { ...job, enabled: false } : job,
        );
        return true;
      }),
    };
    runLoopPrompt = vi.fn(async () => 'done summary');
  });

  // 【補足】start() 直後に起動時処理（list 1 回目）が走り、1 秒進めると初回 tick（2 回目）と
  // setInterval の tick（3 回目）が実行されること、stop() 後は時間を進めても list が呼ばれないことを確認する。
  // vi.useFakeTimers() で setInterval を偽の時計に置き換え、advanceTimersByTimeAsync で時間を進める。
  it('starts immediately, ticks on the interval, and stops scheduling', async () => {
    jobs = [];
    const scheduler = new ChannelLoopScheduler({
      store,
      channels: new Map([['feishu-main', { runLoopPrompt }]]),
      now: () => new Date(nowMs),
      nextFireTime: () => new Date(nowMs + 60_000),
      intervalMs: 1_000,
    });

    vi.useFakeTimers();
    try {
      scheduler.start();
      await Promise.resolve();
      expect(store.list).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1_000);
      expect(store.list).toHaveBeenCalledTimes(3);

      scheduler.stop();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(store.list).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
      scheduler.stop();
    }
  });

  // 【補足】前回プロセスが残した runningSince（実行中の印）が起動時に消されること、
  // 起動ログにジョブ数・有効数・掃除した件数が出ることを確認する。
  // process.stderr.write をスパイしてログ出力を捕まえ、テスト出力を汚さないよう mockImplementation で握りつぶす。
  it('clears stale running state and logs startup diagnostics', async () => {
    jobs = [
      {
        ...baseJob,
        runningSince: '2026-06-30T00:59:00.000Z',
      },
      {
        ...baseJob,
        id: 'job-2',
        enabled: false,
      },
    ];
    const writeSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const scheduler = new ChannelLoopScheduler({
      store,
      channels: new Map([['feishu-main', { runLoopPrompt }]]),
      now: () => new Date(nowMs),
      nextFireTime: () => new Date(nowMs + 60_000),
      intervalMs: 1_000,
    });

    vi.useFakeTimers();
    try {
      scheduler.start();

      await vi.waitFor(() => {
        expect(store.update).toHaveBeenCalledWith('job-1', {
          runningSince: undefined,
        });
      });
      expect(writeSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          '[scheduler] started, tick interval 1000ms, jobs 2, enabled 1, cleared stale running 1',
        ),
      );
    } finally {
      vi.useRealTimers();
      scheduler.stop();
      writeSpy.mockRestore();
    }
  });

  // 【補足】期限切れ（次回時刻 01:01 < 現在 01:05:30）の有効ジョブがチャネル経由で実行され、
  // 成功時の状態（開始/終了時刻、結果プレビュー、lastStatus 'ok'、失敗数 0、runningSince 解除、runCount+1）
  // がまとめて保存されることを確認する。fire() は tick() から await されない（fire-and-forget）ため、
  // 保存は vi.waitFor で条件が満たされるまで待って検証する。
  it('fires an overdue enabled job through its channel and records success', async () => {
    const scheduler = new ChannelLoopScheduler({
      store,
      channels: new Map([['feishu-main', { runLoopPrompt }]]),
      now: () => new Date(nowMs),
      nextFireTime: () => new Date('2026-06-30T01:01:00.000Z'),
    });

    await scheduler.tick();

    expect(runLoopPrompt).toHaveBeenCalledWith(baseJob, runOptions());
    await vi.waitFor(() => {
      expect(store.update).toHaveBeenCalledWith('job-1', {
        lastFiredAt: '2026-06-30T01:05:30.000Z',
        lastFinishedAt: '2026-06-30T01:05:30.000Z',
        lastResultPreview: 'done summary',
        lastStatus: 'ok',
        lastError: undefined,
        consecutiveFailures: 0,
        runningSince: undefined,
        runCount: 1,
      });
    });
  });

  // 【補足】600 文字の結果が 500 文字（MAX_RESULT_PREVIEW_LENGTH）に切り詰めて保存されること。
  // 長い出力でループ保存ファイルが肥大化しないようにするための制限。
  it('truncates long result previews before storing success', async () => {
    runLoopPrompt.mockResolvedValue('x'.repeat(600));
    const scheduler = new ChannelLoopScheduler({
      store,
      channels: new Map([['feishu-main', { runLoopPrompt }]]),
      now: () => new Date(nowMs),
      nextFireTime: () => new Date('2026-06-30T01:01:00.000Z'),
    });

    await scheduler.tick();

    await vi.waitFor(() => {
      expect(store.update).toHaveBeenCalledWith(
        'job-1',
        expect.objectContaining({
          lastResultPreview: 'x'.repeat(500),
        }),
      );
    });
  });

  // 【補足】取りこぼし分（catch-up）を 1 回実行した後、同じ遅れで再実行しないことを確認する。
  // nextFireTime のモックは「基準時刻が現在より前なら過去の時刻、そうでなければ未来の時刻」を返す。
  // 1 回目の tick は基準 = 作成時刻なので期限到来 → 実行され、lastFiredAt/lastFinishedAt が現在時刻になる。
  // 2 回目の tick は基準 = 現在時刻なので未来 → 実行されない。結果として呼び出しは 1 回だけ。
  it('does not replay a recurring job again after recording the catch-up fire', async () => {
    const nextFireTime = vi.fn((_, after: Date) => {
      if (after.getTime() < nowMs) return new Date(nowMs - 60_000);
      return new Date(nowMs + 60_000);
    });
    const scheduler = new ChannelLoopScheduler({
      store,
      channels: new Map([['feishu-main', { runLoopPrompt }]]),
      now: () => new Date(nowMs),
      nextFireTime,
    });

    await scheduler.tick();
    await scheduler.tick();

    expect(runLoopPrompt).toHaveBeenCalledTimes(1);
  });

  // 【補足】単発ジョブ（recurring: false）は成功時の保存と同じ update で enabled: false にされること。
  // disable() を別に呼ばず 1 回の書き込みで済ませる（store.disable が呼ばれないことも確認）。
  it('disables a one-shot job after it fires', async () => {
    jobs = [{ ...baseJob, recurring: false }];
    const scheduler = new ChannelLoopScheduler({
      store,
      channels: new Map([['feishu-main', { runLoopPrompt }]]),
      now: () => new Date(nowMs),
      nextFireTime: () => new Date(nowMs - 60_000),
    });

    await scheduler.tick();

    await vi.waitFor(() => {
      expect(store.update).toHaveBeenCalledWith('job-1', {
        lastFiredAt: '2026-06-30T01:05:30.000Z',
        lastFinishedAt: '2026-06-30T01:05:30.000Z',
        lastResultPreview: 'done summary',
        lastStatus: 'ok',
        lastError: undefined,
        consecutiveFailures: 0,
        runningSince: undefined,
        runCount: 1,
        enabled: false,
      });
    });
    expect(store.disable).not.toHaveBeenCalled();
  });

  // 【補足】stop() 前に始まった実行が、stop() 後に遅れて完了しても古い結果を書き込まないことを確認する。
  // 手順:
  //   1. 1 回目の runLoopPrompt は外から resolve できる Promise を返して保留（finishFirst で後から完了させる）
  //   2. stop() で世代番号が進み inFlightJobs がクリアされる → 次の tick で同じジョブが 2 回目として実行される
  //   3. 2 回目は 'second result' で成功し、runningSince が解除される
  //   4. その後 1 回目を 'stale result' で完了させても、runningSince が自分の値と一致しないので保存されない
  // `let finishFirst!:` の `!` は「後で必ず代入される」と TS に伝える明確な代入アサーション。
  // mockImplementation は 3 回目以降の既定動作（永遠に完了しない Promise）を設定している。
  it('does not let stopped in-flight loops write stale lifecycle state', async () => {
    let finishFirst!: (value: string) => void;
    runLoopPrompt.mockImplementation(() => new Promise(() => undefined));
    runLoopPrompt
      .mockImplementationOnce(
        () => new Promise<string>((resolve) => void (finishFirst = resolve)),
      )
      .mockResolvedValueOnce('second result');
    const scheduler = new ChannelLoopScheduler({
      store,
      channels: new Map([['feishu-main', { runLoopPrompt }]]),
      now: () => new Date(nowMs),
      nextFireTime: () => new Date(nowMs - 60_000),
    });

    void scheduler.tick();
    await vi.waitFor(() => expect(runLoopPrompt).toHaveBeenCalledOnce());

    scheduler.stop();
    void scheduler.tick();

    await vi.waitFor(() => expect(runLoopPrompt).toHaveBeenCalledTimes(2));
    await vi.waitFor(() =>
      expect(store.update).toHaveBeenCalledWith(
        'job-1',
        expect.objectContaining({ lastResultPreview: 'second result' }),
      ),
    );
    finishFirst('stale result');
    await Promise.resolve();

    expect(store.update).not.toHaveBeenCalledWith(
      'job-1',
      expect.objectContaining({ lastResultPreview: 'stale result' }),
    );
    expect(store.update).toHaveBeenCalledWith(
      'job-1',
      expect.objectContaining({
        lastResultPreview: 'second result',
        runningSince: undefined,
      }),
    );
  });

  // 【補足】次回時刻の基準（anchor）が lastFiredAt（01:00）より新しい lastFinishedAt（01:05）になることを確認する。
  // 基準 01:05 + 1 分 = 01:06 は現在 01:05:30 より後なので実行されない。実行が長引いた直後に
  // 続けて再実行されるのを防ぐための仕様（ChannelLoopScheduler.ts の lastAnchor()）。
  it('uses lastFinishedAt as the recurrence anchor', async () => {
    jobs = [
      {
        ...baseJob,
        lastFiredAt: '2026-06-30T01:00:00.000Z',
        lastFinishedAt: '2026-06-30T01:05:00.000Z',
      },
    ];
    const nextFireTime = vi.fn(
      (_, after: Date) => new Date(after.getTime() + 60_000),
    );
    const scheduler = new ChannelLoopScheduler({
      store,
      channels: new Map([['feishu-main', { runLoopPrompt }]]),
      now: () => new Date('2026-06-30T01:05:30.000Z'),
      nextFireTime,
    });

    await scheduler.tick();

    expect(runLoopPrompt).not.toHaveBeenCalled();
    expect(nextFireTime).toHaveBeenCalledWith(
      baseJob.cron,
      new Date('2026-06-30T01:05:00.000Z'),
    );
  });

  // 【補足】コンストラクタの loopTimeoutMs がそのまま runLoopPrompt の timeoutMs に渡ることを確認する。
  it('passes the timeout budget to the channel runner', async () => {
    const scheduler = new ChannelLoopScheduler({
      store,
      channels: new Map([['feishu-main', { runLoopPrompt }]]),
      now: () => new Date(nowMs),
      nextFireTime: () => new Date(nowMs - 60_000),
      loopTimeoutMs: 1234,
    });

    await scheduler.tick();

    expect(runLoopPrompt).toHaveBeenCalledWith(baseJob, runOptions(1234));
  });

  // 【補足】runLoopPrompt が完了する前に、最初の update で runningSince と lastFiredAt が保存されることを確認する。
  // 実行中にプロセスが落ちても「実行中だった」ことと開始時刻が残り、一覧表示や次回時刻の計算に使える。
  it('marks a loop as running before awaiting the channel loop', async () => {
    let finish!: (value: string) => void;
    runLoopPrompt.mockImplementation(
      () => new Promise((resolve) => void (finish = resolve)),
    );
    const scheduler = new ChannelLoopScheduler({
      store,
      channels: new Map([['feishu-main', { runLoopPrompt }]]),
      now: () => new Date(nowMs),
      nextFireTime: () => new Date(nowMs - 60_000),
    });

    const tick = scheduler.tick();

    await vi.waitFor(() => expect(runLoopPrompt).toHaveBeenCalledOnce());
    expect(store.update).toHaveBeenNthCalledWith(1, 'job-1', {
      runningSince: '2026-06-30T01:05:30.000Z',
      lastFiredAt: '2026-06-30T01:05:30.000Z',
    });

    finish('done summary');
    await tick;
  });

  // 【補足】失敗が記録され、連続失敗数が上限（maxConsecutiveFailures = 5）に達すると自動無効化されること。
  // 既に 4 回失敗しているジョブがもう 1 回失敗 → consecutiveFailures 5、enabled: false を 1 回の update で保存し、
  // 自動無効化のログが stderr に出ることを確認する。
  it('records failures and disables a job after repeated errors', async () => {
    jobs = [{ ...baseJob, consecutiveFailures: 4 }];
    runLoopPrompt.mockRejectedValue(new Error('cannot cold send'));
    const writeSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const scheduler = new ChannelLoopScheduler({
      store,
      channels: new Map([['feishu-main', { runLoopPrompt }]]),
      now: () => new Date(nowMs),
      nextFireTime: () => new Date(nowMs - 60_000),
      maxConsecutiveFailures: 5,
    });

    await scheduler.tick();

    await vi.waitFor(() => {
      expect(store.update).toHaveBeenCalledWith('job-1', {
        lastFiredAt: '2026-06-30T01:05:30.000Z',
        lastFinishedAt: '2026-06-30T01:05:30.000Z',
        lastStatus: 'error',
        lastError: 'cannot cold send',
        lastResultPreview: undefined,
        consecutiveFailures: 5,
        runningSince: undefined,
        runCount: 1,
        enabled: false,
      });
    });
    expect(store.disable).not.toHaveBeenCalled();
    expect(writeSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        '[scheduler] loop job-1 auto-disabled after 5 consecutive failures',
      ),
    );
    writeSpy.mockRestore();
  });

  // 【補足】実行中にブリッジ（エージェントプロセス）の復旧が起きて中断された場合、エラー内容は記録するが
  // 連続失敗数は増やさず、ジョブも無効化しないことを確認する。失敗 4 回のジョブで検証しているのは、
  // 誤って数えると 5 回目になり自動無効化されてしまう境界だから。
  // runLoopPrompt の中で markBridgeRecovery() を呼び、recoveryEpoch が実行開始時と変わった状況を作る。
  it('clears an in-flight loop aborted by bridge recovery instead of failing it', async () => {
    jobs = [{ ...baseJob, consecutiveFailures: 4 }];
    const scheduler = new ChannelLoopScheduler({
      store,
      channels: new Map([['feishu-main', { runLoopPrompt }]]),
      now: () => new Date(nowMs),
      nextFireTime: () => new Date(nowMs - 60_000),
      maxConsecutiveFailures: 5,
    });
    runLoopPrompt.mockImplementation(async () => {
      // The bridge is replaced mid-prompt; recovery marks the scheduler before
      // the in-flight prompt rejects.
      //
      // 日本語
      // プロンプト実行中にブリッジが置き換えられる。実行中のプロンプトが reject される前に、
      // 復旧処理がスケジューラに印を付ける。
      scheduler.markBridgeRecovery();
      throw new Error('bridge replaced during prompt');
    });

    await scheduler.tick();

    await vi.waitFor(() => {
      expect(store.update).toHaveBeenCalledWith(
        'job-1',
        expect.objectContaining({
          lastStatus: 'error',
          lastError: 'bridge replaced during prompt',
          runningSince: undefined,
        }),
      );
    });
    // 【補足】update の全呼び出しのうち consecutiveFailures を含む書き込みが 1 つも無いことを確認する。
    const failureCountWrites = (
      store.update as ReturnType<typeof vi.fn>
    ).mock.calls.filter(
      ([, patch]) =>
        (patch as { consecutiveFailures?: number }).consecutiveFailures !==
        undefined,
    );
    expect(failureCountWrites).toHaveLength(0);
    expect(jobs[0]?.consecutiveFailures).toBe(4);
    expect(jobs[0]?.enabled).toBe(true);
  });

  // 【補足】ブリッジ復旧が「プロンプト実行前」（runningSince 保存の最中）に起きた場合は、その後の失敗を
  // 新しいブリッジ上の本当の失敗として数えることを確認する。スケジューラは runningSince 保存後に
  // recoveryEpoch を取り直すので、復旧前の印とは比較されない。
  // 手順: runningSince を含む update を updateBlocked で止める → その間に markBridgeRecovery() →
  // releaseUpdate() で再開 → runLoopPrompt が失敗 → consecutiveFailures: 1 で記録される。
  it('records a genuine failure when recovery starts before the prompt runs', async () => {
    let releaseUpdate!: () => void;
    const updateBlocked = new Promise<void>((r) => (releaseUpdate = r));
    store.update = vi.fn(async (id, patch) => {
      if ((patch as { runningSince?: string }).runningSince) {
        await updateBlocked;
      }
      jobs = jobs.map((job) => (job.id === id ? { ...job, ...patch } : job));
      return true;
    });
    runLoopPrompt.mockRejectedValue(new Error('genuine failure on new bridge'));
    const scheduler = new ChannelLoopScheduler({
      store,
      channels: new Map([['feishu-main', { runLoopPrompt }]]),
      now: () => new Date(nowMs),
      nextFireTime: () => new Date(nowMs - 60_000),
    });

    const tick = scheduler.tick();
    await vi.waitFor(() => expect(store.update).toHaveBeenCalledOnce());
    scheduler.markBridgeRecovery();
    releaseUpdate();
    await tick;

    await vi.waitFor(() => {
      expect(store.update).toHaveBeenCalledWith(
        'job-1',
        expect.objectContaining({
          lastStatus: 'error',
          lastError: 'genuine failure on new bridge',
          consecutiveFailures: 1,
        }),
      );
    });
  });

  // 【補足】単発ジョブは失敗しても再試行せず、1 回の失敗で無効化されること。
  it('disables one-shot loops after a failed attempt', async () => {
    jobs = [{ ...baseJob, recurring: false }];
    runLoopPrompt.mockRejectedValue(new Error('cannot cold send'));
    const scheduler = new ChannelLoopScheduler({
      store,
      channels: new Map([['feishu-main', { runLoopPrompt }]]),
      now: () => new Date(nowMs),
      nextFireTime: () => new Date(nowMs - 60_000),
    });

    await scheduler.tick();

    await vi.waitFor(() => {
      expect(store.update).toHaveBeenCalledWith(
        'job-1',
        expect.objectContaining({ lastStatus: 'error', enabled: false }),
      );
    });
  });

  // 【補足】失敗時、lastFiredAt は tick 開始時の時刻、lastFinishedAt は失敗時点の時刻（15 秒後）で記録されること。
  // now のモックは 1 回目（runTick 内）だけ 01:05:30 を返し、以降は 01:05:45 を返す。
  it('records failure finish time when the loop fails', async () => {
    runLoopPrompt.mockRejectedValue(new Error('cannot cold send'));
    const scheduler = new ChannelLoopScheduler({
      store,
      channels: new Map([['feishu-main', { runLoopPrompt }]]),
      now: vi
        .fn()
        .mockReturnValueOnce(new Date(nowMs))
        .mockReturnValue(new Date(nowMs + 15_000)),
      nextFireTime: () => new Date(nowMs - 60_000),
    });

    await scheduler.tick();

    await vi.waitFor(() => {
      expect(store.update).toHaveBeenCalledWith(
        'job-1',
        expect.objectContaining({
          lastFiredAt: '2026-06-30T01:05:30.000Z',
          lastFinishedAt: '2026-06-30T01:05:45.000Z',
        }),
      );
    });
  });

  // 【補足】このプロセスの channels に登録されていないチャネル名のジョブは、実行も状態更新もしないこと。
  // 同じループファイルを複数プロセス（別チャネル）で共有しても、他プロセスのジョブに手を出さないため。
  it('skips jobs for channels owned by another process', async () => {
    jobs = [{ ...baseJob, channelName: 'other-channel' }];
    const scheduler = new ChannelLoopScheduler({
      store,
      channels: new Map([['feishu-main', { runLoopPrompt }]]),
      now: () => new Date(nowMs),
      nextFireTime: () => new Date(nowMs - 60_000),
    });

    await scheduler.tick();

    expect(runLoopPrompt).not.toHaveBeenCalled();
    expect(store.update).not.toHaveBeenCalled();
    expect(store.disable).not.toHaveBeenCalled();
  });

  // 【補足】job-1 が完了しない（ハングする）場合でも、同じ tick 内で job-2 が起動されること。
  // 各ジョブは await せずに並行起動されるため、1 件の遅延がほかを止めない。
  it('continues firing other due jobs when one job is still running', async () => {
    const secondJob = { ...baseJob, id: 'job-2' };
    jobs = [{ ...baseJob }, secondJob];
    runLoopPrompt.mockImplementation((job: ChannelLoop) => {
      if (job.id === 'job-1') return new Promise(() => undefined);
      return Promise.resolve();
    });
    const scheduler = new ChannelLoopScheduler({
      store,
      channels: new Map([['feishu-main', { runLoopPrompt }]]),
      now: () => new Date(nowMs),
      nextFireTime: () => new Date(nowMs - 60_000),
    });

    void scheduler.tick();
    await vi.waitFor(() => {
      expect(runLoopPrompt).toHaveBeenCalledWith(secondJob, runOptions());
    });
  });

  // 【補足】期限到来ジョブが 6 件あっても、同時実行の上限（MAX_CONCURRENT_LOOP_FIRES = 5）までしか起動しないこと。
  // 残りの 1 件は次の tick（空きスロットができたとき）に回る。
  it('starts at most five due jobs per tick', async () => {
    jobs = Array.from({ length: 6 }, (_, index) => ({
      ...baseJob,
      id: `job-${index + 1}`,
    }));
    runLoopPrompt.mockImplementation(() => new Promise(() => undefined));
    const scheduler = new ChannelLoopScheduler({
      store,
      channels: new Map([['feishu-main', { runLoopPrompt }]]),
      now: () => new Date(nowMs),
      nextFireTime: () => new Date(nowMs - 60_000),
    });

    await scheduler.tick();

    await vi.waitFor(() => {
      expect(runLoopPrompt).toHaveBeenCalledTimes(5);
    });
  });

  // 【補足】job-1 がハングしたままでも、後続の tick が進み、後から追加された job-2 が実行されること。
  // tick() はジョブ完了を待たないので、ハングしたジョブが tick 全体を止めない（job-1 は inFlightJobs に残り再起動されない）。
  it('does not block later ticks behind a hung job', async () => {
    const laterJob = {
      ...baseJob,
      id: 'job-2',
      createdAt: '2026-06-30T01:06:00.000Z',
    };
    jobs = [{ ...baseJob }];
    runLoopPrompt.mockImplementation((job: ChannelLoop) => {
      if (job.id === 'job-1') return new Promise(() => undefined);
      return Promise.resolve();
    });
    const scheduler = new ChannelLoopScheduler({
      store,
      channels: new Map([['feishu-main', { runLoopPrompt }]]),
      now: () => new Date(nowMs),
      nextFireTime: () => new Date(nowMs - 60_000),
    });

    void scheduler.tick();
    await vi.waitFor(() => {
      expect(runLoopPrompt).toHaveBeenCalledWith(baseJob, runOptions());
    });
    jobs = [jobs[0]!, laterJob];
    void scheduler.tick();

    await vi.waitFor(() => {
      expect(runLoopPrompt).toHaveBeenCalledWith(laterJob, runOptions());
    });
  });

  // 【補足】実行は成功したが成功状態の保存（lastStatus 'ok' の update）が失敗した場合、ジョブの失敗としては
  // 扱わず（disable しない）、ログを出して runningSince だけを解除すること。
  // update の呼び出しは 3 回: (1) runningSince 設定 (2) 成功状態の保存（例外） (3) runningSince 解除。
  it('logs success persistence failures without recording a job failure', async () => {
    store.update = vi.fn(async (id, patch) => {
      if (patch.lastStatus === 'ok') {
        throw new Error('disk full');
      }
      jobs = jobs.map((job) => (job.id === id ? { ...job, ...patch } : job));
      return true;
    });
    const writeSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const scheduler = new ChannelLoopScheduler({
      store,
      channels: new Map([['feishu-main', { runLoopPrompt }]]),
      now: () => new Date(nowMs),
      nextFireTime: () => new Date(nowMs - 60_000),
    });

    await scheduler.tick();

    await vi.waitFor(() => {
      expect(store.update).toHaveBeenCalledTimes(3);
    });
    expect(store.disable).not.toHaveBeenCalled();
    expect(store.update).toHaveBeenCalledWith('job-1', {
      runningSince: undefined,
    });
    expect(writeSpy).toHaveBeenCalledWith(
      expect.stringContaining('succeeded but status persist failed'),
    );
    writeSpy.mockRestore();
  });

  // 【補足】失敗状態の保存（lastStatus 'error' の update）自体が失敗した場合でも、runningSince を解除して
  // 「実行中のまま」残らないようにし、ログを出すこと。
  it('clears running state when failure persistence fails', async () => {
    runLoopPrompt.mockRejectedValue(new Error('cannot cold send'));
    store.update = vi.fn(async (id, patch) => {
      if (patch.lastStatus === 'error') {
        throw new Error('disk full');
      }
      jobs = jobs.map((job) => (job.id === id ? { ...job, ...patch } : job));
      return true;
    });
    const writeSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const scheduler = new ChannelLoopScheduler({
      store,
      channels: new Map([['feishu-main', { runLoopPrompt }]]),
      now: () => new Date(nowMs),
      nextFireTime: () => new Date(nowMs - 60_000),
    });

    await scheduler.tick();

    await vi.waitFor(() => {
      expect(store.update).toHaveBeenCalledWith('job-1', {
        runningSince: undefined,
      });
    });
    expect(writeSpy).toHaveBeenCalledWith(
      expect.stringContaining('failure persist failed'),
    );
    writeSpy.mockRestore();
  });

  // 【補足】失敗後に最新のジョブを読み直す処理（catch 内の findJob）が失敗した場合、失敗は記録せず
  // runningSince だけを解除してログを出すこと。
  // list のモック: 1 回目（runTick）と 2 回目（fire 冒頭の findJob）は正常、3 回目（catch 内の findJob）で例外。
  // 4 回目以降（clearRunningSince 内の確認）は既定の実装に戻り、jobs を返す。
  it('clears running state when failure-state reload fails', async () => {
    runLoopPrompt.mockRejectedValue(new Error('cannot cold send'));
    (store.list as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce(jobs)
      .mockResolvedValueOnce(jobs)
      .mockRejectedValueOnce(new Error('cron unreadable'));
    const writeSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const scheduler = new ChannelLoopScheduler({
      store,
      channels: new Map([['feishu-main', { runLoopPrompt }]]),
      now: () => new Date(nowMs),
      nextFireTime: () => new Date(nowMs - 60_000),
    });

    try {
      await scheduler.tick();

      await vi.waitFor(() => {
        expect(store.update).toHaveBeenCalledWith('job-1', {
          runningSince: undefined,
        });
      });
      expect(store.update).not.toHaveBeenCalledWith(
        'job-1',
        expect.objectContaining({ lastStatus: 'error' }),
      );
      expect(store.disable).not.toHaveBeenCalled();
      expect(writeSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          '[scheduler] findJob failed in catch for loop job-1: cron unreadable',
        ),
      );
    } finally {
      writeSpy.mockRestore();
    }
  });

  // 【補足】ChannelLoopSkippedError（例: ユーザーの割り込み指示でターンが破棄された）は失敗ではなく
  // スキップとして扱い、lastFinishedAt の更新と runningSince の解除だけを行うこと。
  it('does not record skipped loop turns as job failures', async () => {
    runLoopPrompt.mockRejectedValue(new ChannelLoopSkippedError('user steer'));
    const scheduler = new ChannelLoopScheduler({
      store,
      channels: new Map([['feishu-main', { runLoopPrompt }]]),
      now: () => new Date(nowMs),
      nextFireTime: () => new Date(nowMs - 60_000),
    });

    await scheduler.tick();

    await vi.waitFor(() => {
      expect(store.update).toHaveBeenCalledWith('job-1', {
        lastFinishedAt: '2026-06-30T01:05:30.000Z',
        runningSince: undefined,
      });
    });
    expect(store.update).not.toHaveBeenCalledWith(
      'job-1',
      expect.objectContaining({ lastStatus: 'error' }),
    );
  });

  // 【補足】tick で期限到来と判定した後、実行直前にストアを読み直して無効化を検出したら実行しないこと。
  // list の 1 回目（tick 時）は有効、2 回目（fire 内の findJob）は無効を返す。
  // tick と実行の間にユーザーがループを取り消した場合の競合を防ぐ。
  it('rechecks that a job is still enabled before firing', async () => {
    store.list = vi
      .fn()
      .mockResolvedValueOnce([{ ...baseJob }])
      .mockResolvedValueOnce([{ ...baseJob, enabled: false }]);
    const scheduler = new ChannelLoopScheduler({
      store,
      channels: new Map([['feishu-main', { runLoopPrompt }]]),
      now: () => new Date(nowMs),
      nextFireTime: () => new Date(nowMs - 60_000),
    });

    await scheduler.tick();

    expect(runLoopPrompt).not.toHaveBeenCalled();
  });

  // 【補足】cron 式の解釈で例外が出るジョブ（job-1）は無視し、後ろにある正常なジョブ（job-2）は実行されること。
  // isDue() が例外を握りつぶすので、不正な 1 件が tick 全体を失敗させない。
  it('ignores a malformed cron job and still fires later due jobs', async () => {
    const secondJob = { ...baseJob, id: 'job-2' };
    jobs = [{ ...baseJob }, secondJob];
    const nextFireTime = vi.fn((cron: string) => {
      if (cron === baseJob.cron) throw new Error('impossible cron');
      return new Date(nowMs - 60_000);
    });
    jobs[1] = { ...secondJob, cron: '*/5 * * * *' };
    const scheduler = new ChannelLoopScheduler({
      store,
      channels: new Map([['feishu-main', { runLoopPrompt }]]),
      now: () => new Date(nowMs),
      nextFireTime,
    });

    await scheduler.tick();

    expect(runLoopPrompt).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'job-2' }),
      runOptions(),
    );
  });
});
