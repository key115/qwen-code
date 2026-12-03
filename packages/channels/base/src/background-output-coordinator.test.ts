// 【補足】このファイルの役割: BackgroundOutputCoordinator（./background-output-coordinator.ts）の単体テスト。
// このクラスはサブエージェント / シェル / モニター / ワークフローなどのバックグラウンド出力を、
// 出力モード per_turn / per_task のときに（セッション, 種類, taskId, turnId）単位で 1 件に集約し、
// ターン完了時（または最大 10 分後）にチャットへ送る。送り先の解決（resolveDelivery）や送信は非同期で、
// 失敗時は 30 秒間隔・最大 3 回まで再試行する。実際の利用元は packages/channels/dingtalk/src/DingtalkAdapter.ts。
// テストでは偽タイマー（vi.useFakeTimers）で時間を進め、deferred() で Promise の解決順を手動制御して、
// 「解決待ち中に別のセグメントや完了通知が届く」といった競合（race）の扱いを検証する。
// 各テストの最後で expectIdle() を呼び、内部の Map/Set とタイマーが空に戻る＝リークしないことも確認している。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BackgroundOutputCoordinator,
  type BackgroundOutputCoordinatorOptions,
  type BackgroundOutputPacket,
  type BackgroundOutputTarget,
} from './background-output-coordinator.js';
import type { BackgroundResponseContext } from './ChannelAgentBridge.js';
import type { SessionTarget } from './types.js';

// 【補足】外部から resolve / reject できる Promise を作るヘルパー（Java の CompletableFuture に近い）。
// 非同期の送り先解決や送信が「いつ終わるか」をテスト側で決めるために使う。
// `let resolve!:` の `!` は「代入前に使わないことを保証する」明確な代入アサーション（definite assignment）。
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

// 【補足】dispatch() の第 3 引数となるバックグラウンド応答のメタデータを作るファクトリ。
// 既定は「agent 種別・task-1/turn-1・実行中（turnComplete: false）」。最終結果を表すときは
// status: 'completed', turnComplete: true を上書きする。
function context(
  overrides: Partial<BackgroundResponseContext> = {},
): BackgroundResponseContext {
  return {
    kind: 'agent',
    taskId: 'task-1',
    turnId: 'turn-1',
    status: 'running',
    turnComplete: false,
    ...overrides,
  };
}

// 【補足】テスト対象と注入コールバック（モック）一式を組み立てる。
// - send: 実際の送信関数の代わり。送られたパケットを packets 配列に記録し、そのパケットの turnComplete を受領として返す。
// - getTarget / resolveDelivery: ワークフローの起動元（workflowOrigin）があればそれを、なければ既定の target を返す。
// - isRetryableError: 既定では全エラーを再試行可能とみなす。
// overrides で任意のオプションを差し替えられる。
function fixture(overrides: Partial<BackgroundOutputCoordinatorOptions> = {}) {
  const target: SessionTarget = {
    channelName: 'test-channel',
    senderId: 'user-1',
    chatId: 'chat-1',
    isGroup: true,
  };
  const packets: BackgroundOutputPacket[] = [];
  const send = vi.fn(async (packet: BackgroundOutputPacket) => {
    packets.push({ ...packet });
    return { turnComplete: packet.turnComplete };
  });
  const options = {
    outputMode: 'per_turn' as const,
    getTarget: vi.fn<BackgroundOutputCoordinatorOptions['getTarget']>(
      (_sessionId, workflowOrigin) => workflowOrigin ?? target,
    ),
    getSourceLabel: vi.fn(() => 'Named session'),
    resolveDelivery: vi.fn<
      BackgroundOutputCoordinatorOptions['resolveDelivery']
    >(async (_sessionId, workflowOrigin) => ({
      target: workflowOrigin ?? target,
      sourceLabel: 'Named session',
      ...(workflowOrigin ? { workflowOrigin } : {}),
    })),
    createDelivery: vi.fn(() => send),
    isRetryableError: vi.fn(() => true),
    log: vi.fn(),
    ...overrides,
  };
  const coordinator = new BackgroundOutputCoordinator(options);
  return { coordinator, target, packets, send, options };
}

// 【補足】コーディネーターが完全に後片付けされた（集約・解決待ち・退避中の状態がすべて空で、
// 保留中のタイマーもない）ことを確認する。private フィールドを読むため `as unknown as {...}` で
// 型を付け替えている（TypeScript の private はコンパイル時だけの制約なので実行時には読める）。
function expectIdle(coordinator: BackgroundOutputCoordinator) {
  const state = coordinator as unknown as {
    backgroundResponseAggregations: Map<string, unknown>;
    detachedBackgroundResponseAggregations: Set<unknown>;
    pendingBackgroundResponseTerminals: Map<string, unknown>;
    detachedPendingBackgroundResponseTerminals: Set<unknown>;
  };
  expect(state.backgroundResponseAggregations.size).toBe(0);
  expect(state.detachedBackgroundResponseAggregations.size).toBe(0);
  expect(state.pendingBackgroundResponseTerminals.size).toBe(0);
  expect(state.detachedPendingBackgroundResponseTerminals.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
}

describe('BackgroundOutputCoordinator', () => {
  // 【補足】10 分の集約タイムアウトや 30 秒の再試行間隔を実時間で待たないよう、全テストで偽タイマーを使う。
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  // 【補足】出力モードが未指定 / per_response のときは集約対象外であることを検証。
  // dispatch() が false（＝コーディネーターは引き受けない、呼び出し側が即時送信する）を返し、
  // 送り先解決も送信も行わない。
  it.each([undefined, 'per_response'] as const)(
    'leaves output immediate for mode %s',
    async (outputMode) => {
      const { coordinator, options, packets } = fixture({ outputMode });
      await expect(
        coordinator.dispatch('session-1', 'Result', context()),
      ).resolves.toBe(false);
      expect(options.resolveDelivery).not.toHaveBeenCalled();
      expect(packets).toEqual([]);
    },
  );

  // 【補足】per_turn モードでも、コンテキスト自体が無い / turnComplete が未定義のときはターンの境界が
  // 分からないため集約せず false を返す（即時送信に任せる）ことを検証。
  it('leaves output immediate when turn metadata is missing', async () => {
    const { coordinator, options } = fixture();
    await expect(coordinator.dispatch('session-1', 'Result')).resolves.toBe(
      false,
    );
    await expect(
      coordinator.dispatch(
        'session-1',
        'Result',
        context({ turnComplete: undefined }),
      ),
    ).resolves.toBe(false);
    expect(options.resolveDelivery).not.toHaveBeenCalled();
  });

  // 【補足】各種別について、ターン中の出力は送らずに溜め、空白だけの出力は無視し、ターン完了時に
  // 「最後の空でない出力」1 件だけを送ることを検証。ラベル（label）は途中の出力のものが引き継がれ、
  // workflow の場合は起動元チャット（channelWorkflowOrigin）が送り先になる（出どころの帰属を保つ）。
  it.each(['agent', 'shell', 'monitor', 'workflow'] as const)(
    'selects the latest non-empty %s output and preserves attribution',
    async (kind) => {
      const { coordinator, packets, options, target } = fixture();
      const origin = {
        ...target,
        chatId: 'launch-chat',
        userInitiated: true as const,
      };
      const launchContext = {
        kind,
        ...(kind === 'workflow' ? { channelWorkflowOrigin: origin } : {}),
      };
      await coordinator.dispatch(
        'session-1',
        'Earlier output',
        context(launchContext),
      );
      await coordinator.dispatch(
        'session-1',
        'Latest output',
        context({ ...launchContext, label: 'npm test' }),
      );
      await coordinator.dispatch('session-1', '  ', context(launchContext));
      expect(packets).toEqual([]);

      await coordinator.dispatch(
        'session-1',
        '',
        context({ ...launchContext, status: 'completed', turnComplete: true }),
      );

      expect(packets).toEqual([
        {
          kind,
          status: 'completed',
          text: 'Latest output',
          label: 'npm test',
          partial: false,
          turnComplete: true,
        },
      ]);
      expect(options.createDelivery).toHaveBeenCalledWith('session-1', {
        target: kind === 'workflow' ? origin : target,
        ...(kind === 'workflow' ? { workflowOrigin: origin } : {}),
        sourceLabel: 'Named session',
      });
      expectIdle(coordinator);
    },
  );

  // 【補足】ワークフローの起動元チャットが無効になった（getTarget が undefined）状態で drain すると、
  // 溜めていた結果を送らず破棄し、その旨をログに残すことを検証。存在しない送り先への誤送信を防ぐ。
  it('discards a buffered workflow when its launch target is retired', async () => {
    const { coordinator, packets, options, target } = fixture();
    await coordinator.dispatch(
      'session-1',
      'Buffered workflow result',
      context({
        kind: 'workflow',
        channelWorkflowOrigin: { ...target, chatId: 'launch-chat' },
      }),
    );
    options.getTarget.mockReturnValue(undefined);
    await coordinator.drain('session-1');
    expect(packets).toEqual([]);
    expect(options.log).toHaveBeenCalledWith(
      expect.stringContaining('launch target is no longer available'),
    );
    expectIdle(coordinator);
  });

  // 【補足】送り先解決が終わっていない（pending）ワークフロー結果でも、drain 時は解決を待たずに
  // 起動元チャットへ partial（途中）扱いで送り切ることを検証。後から解決が終わっても二重送信しない。
  it('drains a held workflow result to its live launch chat', async () => {
    const pending = deferred<BackgroundOutputTarget>();
    const { coordinator, target, packets, options } = fixture({
      resolveDelivery: () => pending.promise,
    });
    const launch = { ...target, chatId: 'launch-chat' };
    const response = coordinator.dispatch(
      'session-1',
      'Held workflow result',
      context({ kind: 'workflow', channelWorkflowOrigin: launch }),
    );
    await coordinator.drain('session-1');
    expect(packets).toEqual([
      expect.objectContaining({
        text: 'Held workflow result',
        partial: true,
        turnComplete: true,
      }),
    ]);
    expect(options.createDelivery).toHaveBeenCalledWith(
      'session-1',
      expect.objectContaining({ target: launch, workflowOrigin: launch }),
    );
    pending.resolve({ target: launch, workflowOrigin: launch });
    await response;
    expect(packets).toHaveLength(1);
    expectIdle(coordinator);
  });

  // 【補足】per_task モードでも集約される（dispatch が true を返す）こと、送り先解決は同じキーにつき
  // 1 回だけ行われること、完了時に最新の出力だけが送られることを検証。
  it('aggregates unclaimed per-task background output until its turn completes', async () => {
    const { coordinator, packets, options } = fixture({
      outputMode: 'per_task',
    });
    await expect(
      coordinator.dispatch('session-1', 'Earlier', context()),
    ).resolves.toBe(true);
    await expect(
      coordinator.dispatch('session-1', 'Latest', context()),
    ).resolves.toBe(true);
    expect(options.resolveDelivery).toHaveBeenCalledOnce();
    expect(packets).toEqual([]);
    await coordinator.dispatch(
      'session-1',
      '',
      context({ status: 'completed', turnComplete: true }),
    );
    expect(packets).toEqual([
      expect.objectContaining({ text: 'Latest', turnComplete: true }),
    ]);
    expectIdle(coordinator);
  });

  // 【補足】taskId または turnId が異なる出力は別キーとして集約され、互いに上書きしないことを検証。
  it('keeps separate task and turn results separate', async () => {
    const { coordinator, packets } = fixture();
    const turns = [
      ['task-1', 'turn-1'],
      ['task-2', 'turn-1'],
      ['task-1', 'turn-2'],
    ];
    for (const [taskId, turnId] of turns) {
      await coordinator.dispatch(
        'session-1',
        taskId + '/' + turnId,
        context({ taskId, turnId }),
      );
    }
    expect(packets).toEqual([]);
    for (const [taskId, turnId] of turns) {
      await coordinator.dispatch(
        'session-1',
        '',
        context({ taskId, turnId, status: 'completed', turnComplete: true }),
      );
    }
    expect(packets.map((packet) => packet.text)).toEqual([
      'task-1/turn-1',
      'task-2/turn-1',
      'task-1/turn-2',
    ]);
    expectIdle(coordinator);
  });

  // 【補足】送り先解決中に「空テキストの完了通知（terminal marker）」が届いた場合、それを捨てずに
  // 駐車（park）しておき、解決後に溜めた結果へ failed などの最終状態を反映して 1 件送ることを検証。
  it('parks an empty terminal marker while the target is resolving', async () => {
    const pending = deferred<BackgroundOutputTarget>();
    const { coordinator, packets, target } = fixture({
      resolveDelivery: () => pending.promise,
    });
    const response = coordinator.dispatch('session-1', 'Result', context());
    await coordinator.dispatch(
      'session-1',
      '',
      context({ status: 'failed', turnComplete: true }),
    );
    expect(packets).toEqual([]);
    pending.resolve({ target });
    await response;
    expect(packets).toEqual([
      expect.objectContaining({
        text: 'Result',
        status: 'failed',
        turnComplete: true,
        partial: false,
      }),
    ]);
  });

  // 【補足】2 つの送り先解決が並行し、後から来た方（Latest）が先に解決しても、到着順を保って
  // 「最後に届いた出力」を最終結果とすることを検証。古い解決（Earlier）が全部終わるまで送信は保留される。
  it('retains arrival order when concurrent target resolutions finish backwards', async () => {
    const first = deferred<BackgroundOutputTarget>();
    const second = deferred<BackgroundOutputTarget>();
    const resolveDelivery = vi
      .fn<BackgroundOutputCoordinatorOptions['resolveDelivery']>()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const { coordinator, packets, target } = fixture({ resolveDelivery });
    const earlier = coordinator.dispatch('session-1', 'Earlier', context());
    const latest = coordinator.dispatch('session-1', 'Latest', context());
    second.resolve({ target });
    await latest;
    await coordinator.dispatch(
      'session-1',
      '',
      context({
        status: 'completed',
        turnComplete: true,
        label: 'terminal label',
      }),
    );
    expect(packets).toEqual([]);
    first.resolve({ target });
    await earlier;
    expect(packets).toEqual([
      expect.objectContaining({
        text: 'Latest',
        turnComplete: true,
        partial: false,
        label: 'terminal label',
      }),
    ]);
  });

  // 【補足】ターンが 10 分以上終わらない場合、溜まった出力をいったん partial として送る（待ち時間の上限）。
  // その後に完了通知が来たら、新しい本文が無くても空テキストの最終結果を送ってターン完了を伝えることを検証。
  it('emits bounded partial output and a later empty terminal result', async () => {
    const { coordinator, packets } = fixture();
    await coordinator.dispatch('session-1', 'Result', context());
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(packets).toEqual([
      expect.objectContaining({
        text: 'Result',
        partial: true,
        turnComplete: false,
      }),
    ]);
    await coordinator.dispatch(
      'session-1',
      '',
      context({ status: 'completed', turnComplete: true }),
    );
    expect(packets[1]).toEqual(
      expect.objectContaining({ text: '', partial: false, turnComplete: true }),
    );
    expect(vi.getTimerCount()).toBe(0);
  });

  // 【補足】10 分タイムアウトでの partial 送信が失敗した後に完了通知が来た場合、
  // 再送は createDelivery で作った同じ送信関数を使い（作り直さない）、パケット内容は最新の完了状態
  // （partial: false・ラベル更新）に差し替えて 1 件だけ届くことを検証。
  it('retries using the same per-delivery closure and refreshed terminal packet', async () => {
    const { coordinator, packets, send, options } = fixture();
    send.mockRejectedValueOnce(new Error('Transient send failure'));
    await coordinator.dispatch('session-1', 'Result', context());
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    await coordinator.dispatch(
      'session-1',
      '',
      context({
        status: 'completed',
        turnComplete: true,
        label: 'terminal label',
      }),
    );
    expect(send).toHaveBeenCalledTimes(2);
    expect(options.createDelivery).toHaveBeenCalledOnce();
    expect(packets).toEqual([
      expect.objectContaining({
        text: 'Result',
        partial: false,
        turnComplete: true,
        label: 'terminal label',
      }),
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  // 【補足】partial 送信が進行中に完了通知が来ても、その送信の受領が turnComplete: false なら
  // 「最終結果は未配信」と判断し、追加で空の最終結果を送ることを検証。完了通知の取りこぼし防止。
  it('does not mistake an in-flight partial delivery for a delivered terminal result', async () => {
    const inFlight = deferred<{ turnComplete: boolean }>();
    const { coordinator, packets, send } = fixture();
    send.mockImplementationOnce(() => inFlight.promise);
    await coordinator.dispatch('session-1', 'Result', context());
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    await coordinator.dispatch(
      'session-1',
      '',
      context({ status: 'completed', turnComplete: true }),
    );
    inFlight.resolve({ turnComplete: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledTimes(2);
    expect(packets).toEqual([
      expect.objectContaining({ text: '', partial: false, turnComplete: true }),
    ]);
  });

  // 【補足】一部チャンク送信済みで失敗 → 再送が turnComplete: false を返した（＝完了前に組み立てたチャンクの再送だった）
  // 場合、その受領を尊重して最終結果を別途送る（send が計 3 回呼ばれる）ことを検証。
  // BackgroundOutputDelivery の JSDoc にある「再送は false を返す」契約に対応するテスト。
  it('honors a terminal-false receipt from a retry with already-sent chunks', async () => {
    const { coordinator, packets, send } = fixture();
    send
      .mockRejectedValueOnce(new Error('Some chunks were sent'))
      .mockResolvedValueOnce({ turnComplete: false });
    await coordinator.dispatch('session-1', 'Result', context());
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    await coordinator.dispatch(
      'session-1',
      '',
      context({ status: 'completed', turnComplete: true }),
    );
    expect(send).toHaveBeenCalledTimes(3);
    expect(packets).toEqual([
      expect.objectContaining({ text: '', partial: false, turnComplete: true }),
    ]);
  });

  // 【補足】isRetryableError が false を返す恒久的エラーでは再試行せず 1 回で諦め、ログを 1 回だけ出して
  // 状態を片付けることを検証。
  it('stops after a permanent delivery error', async () => {
    const { coordinator, send, options } = fixture({
      isRetryableError: () => false,
    });
    send.mockRejectedValue(new Error('Permanent rejection'));
    await coordinator.dispatch(
      'session-1',
      'Result',
      context({ status: 'completed', turnComplete: true }),
    );
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(send).toHaveBeenCalledOnce();
    expect(options.createDelivery).toHaveBeenCalledOnce();
    expect(options.log).toHaveBeenCalledExactlyOnceWith(
      'background response delivery failed (attempt 1): Permanent rejection\n',
    );
    expectIdle(coordinator);
  });

  // 【補足】一時的エラーが続いても送信は最大 3 回で打ち切られ、タイマーが残らないことを検証（無限再試行の防止）。
  it('bounds transient delivery retries', async () => {
    const { coordinator, send } = fixture();
    send.mockRejectedValue(new Error('Unavailable'));
    await coordinator.dispatch(
      'session-1',
      'Result',
      context({ status: 'completed', turnComplete: true }),
    );
    await vi.advanceTimersByTimeAsync(90 * 1000);
    expect(send).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  // 【補足】drain（停止・セッション終了時の吐き出し）では、解決待ちの出力を getTarget の現在の送り先へ
  // partial 扱いで即送ることを検証。停止処理が遅い resolveDelivery に引きずられないようにするため。
  it('drains pending output as partial without waiting for target resolution', async () => {
    const pending = deferred<BackgroundOutputTarget>();
    const { coordinator, target, packets, options } = fixture({
      resolveDelivery: () => pending.promise,
    });
    const response = coordinator.dispatch(
      'session-1',
      'Held result',
      context(),
    );
    await coordinator.drain('session-1');
    expect(packets).toEqual([
      expect.objectContaining({
        text: 'Held result',
        partial: true,
        turnComplete: true,
      }),
    ]);
    expect(options.createDelivery).toHaveBeenCalledWith('session-1', {
      target,
      sourceLabel: 'Named session',
    });
    pending.resolve({ target });
    await response;
    expect(packets).toHaveLength(1);
    expectIdle(coordinator);
  });

  // 【補足】解決中にセッションの送り先（所有チャット）が別のもの（replacement）に変わった場合、
  // 解決結果の古い送り先には送らないことを検証。別チャットへの情報漏れ・誤配信を防ぐ安全策。
  it('does not deliver to a target whose session ownership changed while resolving', async () => {
    const pending = deferred<BackgroundOutputTarget>();
    const { coordinator, target, packets, options } = fixture({
      resolveDelivery: () => pending.promise,
    });
    const response = coordinator.dispatch(
      'session-1',
      'Result',
      context({ status: 'completed', turnComplete: true }),
    );
    options.getTarget.mockReturnValue({ ...target, chatId: 'replacement' });
    pending.resolve({ target });
    await response;
    await vi.advanceTimersByTimeAsync(90 * 1000);
    expect(packets).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  // 【補足】drain() の Promise は、進行中の送信（First）と、その間に溜まった残り（Tail）の送信が
  // 両方終わるまで解決しないことを検証。drained フラグで「まだ終わっていない」状態を段階的に確認している。
  it('waits for an in-flight delivery and its buffered tail when draining', async () => {
    const first = deferred<{ turnComplete: boolean }>();
    const tail = deferred<{ turnComplete: boolean }>();
    const { coordinator, send } = fixture();
    send.mockImplementationOnce(() => first.promise);
    send.mockImplementationOnce(() => tail.promise);
    await coordinator.dispatch('session-1', 'First', context());
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    await coordinator.dispatch('session-1', 'Tail', context());
    let drained = false;
    const drain = coordinator.drain('session-1').then(() => {
      drained = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(drained).toBe(false);
    first.resolve({ turnComplete: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]?.[0]).toMatchObject({
      text: 'Tail',
      turnComplete: true,
      partial: true,
    });
    expect(drained).toBe(false);
    tail.resolve({ turnComplete: true });
    await drain;
    expect(drained).toBe(true);
    expectIdle(coordinator);
  });

  // 【補足】drain 時に送り先の所有が変わっていたら解決待ちの出力を破棄し、破棄件数をログに出すこと、
  // その後に古い解決が終わっても送信しないことを検証。
  it('reports pending output discarded during drain after ownership changes', async () => {
    const pending = deferred<BackgroundOutputTarget>();
    const { coordinator, target, packets, options } = fixture({
      resolveDelivery: () => pending.promise,
    });
    const response = coordinator.dispatch('session-1', 'Result', context());
    options.getTarget.mockReturnValue({ ...target, chatId: 'replacement' });
    await coordinator.drain('session-1');
    expect(packets).toEqual([]);
    expect(options.log).toHaveBeenCalledExactlyOnceWith(
      'background response target unavailable during drain; 1 buffered segment(s) discarded\n',
    );
    expectIdle(coordinator);
    pending.resolve({ target });
    await response;
    expect(packets).toEqual([]);
    expectIdle(coordinator);
  });

  // 【補足】引数なし drain()（全セッション対象＝シャットダウン）で送信が失敗した場合、ログは出すが
  // 再試行タイマーは残さない（停止後に送信が走らない）ことを検証。
  it('logs a failed drain without leaving retries after shutdown', async () => {
    const { coordinator, send, options } = fixture();
    send.mockRejectedValue(new Error('Unavailable'));
    await coordinator.dispatch('session-1', 'Result', context());
    await coordinator.drain();
    expect(send).toHaveBeenCalledOnce();
    expect(options.log).toHaveBeenCalledExactlyOnceWith(
      'background response delivery failed (attempt 1): Unavailable\n',
    );
    expectIdle(coordinator);
    await vi.advanceTimersByTimeAsync(90 * 1000);
    expect(send).toHaveBeenCalledOnce();
  });

  // 【補足】送り先解決が 3 回とも undefined（解決不能）で諦めたとき、ログの破棄件数がバッファを消す前の
  // 件数（1 件）になっていることを検証。消した後に数えて 0 件と誤報告するバグの回帰防止。
  it('reports the pre-clear buffered count when target resolution retries are exhausted', async () => {
    const { coordinator, options, packets } = fixture({
      resolveDelivery: vi.fn(async () => undefined),
    });
    await coordinator.dispatch('session-1', 'Result', context());
    await coordinator.dispatch(
      'session-1',
      '',
      context({ turnComplete: true }),
    );
    await vi.advanceTimersByTimeAsync(90 * 1000);
    expect(options.resolveDelivery).toHaveBeenCalledTimes(3);
    expect(options.log).toHaveBeenCalledExactlyOnceWith(
      'background response target unresolved after 3 attempts; 1 buffered segment(s) discarded\n',
    );
    expect(packets).toEqual([]);
    expectIdle(coordinator);
  });

  // 【補足】解決失敗で 2 セグメントを捨てた後、同じターンで遅れて解決が成功しても、捨てた事実
  // （resolutionDropped）を保持し、後続の出力（Recovered tail）を partial（完全な出力ではない）として送ることを検証。
  // 利用者に「途中が欠けている」ことを正しく伝えるため。
  it('retains resolution loss when an outstanding resolver recovers the active turn', async () => {
    const late = deferred<BackgroundOutputTarget>();
    const latest = deferred<BackgroundOutputTarget>();
    const resolveDelivery = vi
      .fn<BackgroundOutputCoordinatorOptions['resolveDelivery']>()
      .mockResolvedValueOnce(undefined)
      .mockReturnValueOnce(late.promise)
      .mockResolvedValue(undefined);
    const { coordinator, packets, target, options } = fixture({
      resolveDelivery,
    });
    await coordinator.dispatch('session-1', 'Discarded first', context());
    const recovering = coordinator.dispatch(
      'session-1',
      'Discarded second',
      context(),
    );
    await vi.advanceTimersByTimeAsync(90 * 1000);
    expect(resolveDelivery).toHaveBeenCalledTimes(4);
    expect(options.log).toHaveBeenCalledWith(
      'background response target unresolved after 3 attempts; 2 buffered segment(s) discarded\n',
    );
    resolveDelivery.mockReturnValueOnce(latest.promise);
    const recovered = coordinator.dispatch(
      'session-1',
      'Recovered tail',
      context(),
    );
    await coordinator.dispatch(
      'session-1',
      '',
      context({ status: 'completed', turnComplete: true }),
    );
    late.resolve({ target });
    await recovering;
    expect(packets).toEqual([]);
    latest.resolve({ target });
    await recovered;
    expect(packets).toEqual([
      expect.objectContaining({
        text: 'Recovered tail',
        partial: true,
        turnComplete: true,
      }),
    ]);
    expectIdle(coordinator);
  });

  // 【補足】解決失敗で破棄したまま完了したターンの「欠損」状態を、同じキーで始まった新しいターンへ
  // 引き継がないことを検証。新しいターンの結果は partial: false の完全な結果として送られる。
  it('does not inherit a completed resolution loss when the same key starts a fresh turn', async () => {
    const late = deferred<BackgroundOutputTarget>();
    const resolveDelivery = vi
      .fn<BackgroundOutputCoordinatorOptions['resolveDelivery']>()
      .mockResolvedValueOnce(undefined)
      .mockReturnValueOnce(late.promise)
      .mockResolvedValue(undefined);
    const { coordinator, packets, target } = fixture({ resolveDelivery });
    await coordinator.dispatch('session-1', 'Discarded first', context());
    const earlier = coordinator.dispatch(
      'session-1',
      'Discarded second',
      context(),
    );
    await coordinator.dispatch(
      'session-1',
      '',
      context({ turnComplete: true }),
    );
    await vi.advanceTimersByTimeAsync(90 * 1000);
    expect(resolveDelivery).toHaveBeenCalledTimes(4);
    resolveDelivery.mockResolvedValue({ target });
    await coordinator.dispatch('session-1', 'Fresh result', context());
    late.resolve({ target });
    await earlier;
    expect(packets).toEqual([]);
    await coordinator.dispatch(
      'session-1',
      '',
      context({ status: 'completed', turnComplete: true }),
    );
    expect(packets).toEqual([
      expect.objectContaining({
        text: 'Fresh result',
        partial: false,
        turnComplete: true,
      }),
    ]);
    expectIdle(coordinator);
  });

  // 【補足】破棄済みで完了したターンについて、遅れていた最後の解決が成功しても、そのターンを
  // 再開して送信したり状態を残したりしないことを検証。
  it('does not reopen a completed discarded turn when its last resolver succeeds', async () => {
    const late = deferred<BackgroundOutputTarget>();
    const resolveDelivery = vi
      .fn<BackgroundOutputCoordinatorOptions['resolveDelivery']>()
      .mockResolvedValueOnce(undefined)
      .mockReturnValueOnce(late.promise)
      .mockResolvedValue(undefined);
    const { coordinator, packets, target } = fixture({ resolveDelivery });
    await coordinator.dispatch('session-1', 'Discarded first', context());
    const earlier = coordinator.dispatch(
      'session-1',
      'Discarded second',
      context(),
    );
    await coordinator.dispatch(
      'session-1',
      '',
      context({ turnComplete: true }),
    );
    await vi.advanceTimersByTimeAsync(90 * 1000);
    expect(resolveDelivery).toHaveBeenCalledTimes(4);
    late.resolve({ target });
    await earlier;
    expect(packets).toEqual([]);
    expectIdle(coordinator);
  });

  // 【補足】resolveDelivery が例外を投げた場合、dispatch はその例外で reject するが、出力は捨てずに
  // 30 秒後の再解決で回復し、最終的に 1 件送られることを検証。完了通知が再解決の前（terminal=true）でも
  // 後（terminal=false）でも同じ結果になることを確かめている。
  it.each([false, true])(
    'recovers from a thrown target resolution with terminal=%s',
    async (terminal) => {
      const resolveDelivery =
        vi.fn<BackgroundOutputCoordinatorOptions['resolveDelivery']>();
      const { coordinator, target, packets } = fixture({ resolveDelivery });
      resolveDelivery.mockRejectedValueOnce(new Error('Owner lock failed'));
      resolveDelivery.mockResolvedValue({ target, sourceLabel: 'Recovered' });
      await expect(
        coordinator.dispatch('session-1', 'Result', context()),
      ).rejects.toThrow('Owner lock failed');
      if (terminal) {
        await coordinator.dispatch(
          'session-1',
          '',
          context({
            status: 'completed',
            turnComplete: true,
            label: 'recovered label',
          }),
        );
      }
      await vi.advanceTimersByTimeAsync(30 * 1000);
      if (!terminal) {
        expect(packets).toEqual([]);
        await coordinator.dispatch(
          'session-1',
          '',
          context({
            status: 'completed',
            turnComplete: true,
            label: 'recovered label',
          }),
        );
      }
      expect(resolveDelivery).toHaveBeenCalledTimes(2);
      expect(packets).toEqual([
        expect.objectContaining({
          text: 'Result',
          status: 'completed',
          turnComplete: true,
          label: 'recovered label',
        }),
      ]);
      expectIdle(coordinator);
    },
  );

  // 【補足】並行する 2 つの解決のうち、後の方が成功して集約が既にできている状態で、先の解決が
  // 例外（throw）または解決不能（unavailable）で終わった場合でも、既存の集約を確定させて最新結果を送ることを検証。
  // 先の解決の失敗が、成功済みの集約を巻き込んで消したり送信を止めたりしないこと。
  it.each(['throw', 'unavailable'] as const)(
    'settles the existing aggregation when a concurrent resolver ends with %s',
    async (failure) => {
      const first = deferred<BackgroundOutputTarget | undefined>();
      const resolveDelivery =
        vi.fn<BackgroundOutputCoordinatorOptions['resolveDelivery']>();
      const { coordinator, target, packets } = fixture({ resolveDelivery });
      resolveDelivery.mockReturnValueOnce(first.promise);
      resolveDelivery.mockResolvedValue({ target });
      const earlier = coordinator.dispatch('session-1', 'Earlier', context());
      await coordinator.dispatch(
        'session-1',
        'Latest',
        context({ label: 'latest label' }),
      );
      await coordinator.dispatch(
        'session-1',
        '',
        context({ status: 'completed', turnComplete: true }),
      );
      expect(packets).toEqual([]);
      if (failure === 'throw') {
        const rejected = expect(earlier).rejects.toThrow('Owner lock failed');
        first.reject(new Error('Owner lock failed'));
        await rejected;
      } else {
        first.resolve(undefined);
        await earlier;
      }
      expect(packets).toEqual([
        expect.objectContaining({
          text: 'Latest',
          label: 'latest label',
          status: 'completed',
          turnComplete: true,
        }),
      ]);
      expectIdle(coordinator);
    },
  );
});
