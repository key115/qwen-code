// 【補足】このファイルの役割: ./status-card-controller.ts の StatusCardController のテスト。
// エージェントの実行中の出力を DingTalk の「ステータスカード」（AI カード）にストリーミング表示する仕組みを、
// DingTalk カード API クライアントをモックして検証する。
// 主な検証点:
// - カードの作成（createAndDeliver）→ ストリーム更新（openOrUpdateStream）→ 終了表示（updateInstance）の流れ
// - 更新の間引き（500ms 単位のスロットリング）・同時書き込みは 1 本だけ・最新内容への合体（coalesce）
// - ステータス行（「フェーズ · モデル名 · 経過秒数」）の定期更新と、失敗が続いたときの停止（サーキットブレーカー）
// - API 失敗時の指数バックオフ再試行、恒久的失敗の判定、破棄（abandon / dispose）時の後始末
// - カードの停止ボタン（claimStop）は所有者だけが、現在の実行に対してだけ使えること
// - 英語/中国語の表示、画像パスの秘匿、20000 文字上限での古い出力の切り詰め
// 実際の呼び出し元は ./interaction-presenter.ts（replace / complete / fail / cancelRun など）と
// ./DingtalkAdapter.ts（claimStop / deliverCompletedResult）。
// 中国語の期待値（'已完成' = 完了、'已失败' = 失敗 など）はテストデータなので訳さない。
// 多くのテストは vi.useFakeTimers() で時間を進め、間引きやリトライのタイミングを決定的に検証している。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChannelOutputSegmentContext } from '@qwen-code/channel-base';
import {
  DingtalkCardRequestError,
  type DingtalkInteractiveCardClient,
} from './interactive-card-client.js';
import { StatusCardController } from './status-card-controller.js';

// 【補足】claim 系メソッドの戻り値の期待形（accepted / forbidden / ignored のユニオン型）。
type ExpectedCallbackResult =
  | { kind: 'accepted'; execute: () => Promise<void> }
  | {
      kind: 'forbidden';
      actorId: string;
      target: { chatId: string; isGroup: boolean };
    }
  | { kind: 'ignored'; actorId?: string };

// 【補足】unknown を期待型として扱うための型アサーションだけのヘルパー。
function callbackResult(value: unknown): ExpectedCallbackResult {
  return value as ExpectedCallbackResult;
}

// 【補足】結果が accepted であることを確認し、実際の処理を行う execute 関数を取り出す。
function acceptedExecution(value: unknown): () => Promise<void> {
  const result = callbackResult(value);
  expect(result.kind).toBe('accepted');
  if (result.kind !== 'accepted') {
    throw new Error(`Expected accepted callback, received ${result.kind}`);
  }
  return result.execute;
}

// 【補足】出力セグメントの文脈（ChannelOutputSegmentContext）を作る。1 つのセグメント = 1 枚のカード。
// runId は実行（1 回のエージェント応答）の ID で、1 つの実行に複数のセグメントが属することがある。
function segment(
  segmentId = 'segment-1',
  overrides: Partial<ChannelOutputSegmentContext> = {},
): ChannelOutputSegmentContext {
  return {
    channelName: 'dingtalk',
    sessionId: 'session-1',
    runId: 'run-1',
    segmentId,
    owner: { kind: 'channel_user', id: 'owner-1' },
    target: { chatId: 'cid-1' },
    ...overrides,
  };
}

// 【補足】カードの配信先（グループチャット cid-1）。
const target = { chatId: 'cid-1', isGroup: true };

// 【補足】コントローラー内部の private な管理用 Map/Set を覗くためのキャスト。
// 終了したカードの記録が残り続けない（メモリリークしない）ことの確認などに使う。
function tracking(controller: StatusCardController) {
  return controller as unknown as {
    recordsBySegment: Map<string, unknown>;
    recordsByOutTrack: Map<string, unknown>;
    segmentIdsByRun: Map<string, Set<string>>;
    terminalSegmentIds: Set<string>;
  };
}

// 【補足】外から resolve / reject できる Promise（Java の CompletableFuture に近い）。
// API 呼び出しを途中で止めて「書き込み中」の状態を作るのに使う。
function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// 【補足】カード API クライアントのモックとコントローラーを組み立てる。
// - model: ステータス行に表示するモデル名 / language: 表示言語 / onError: 内部エラーの報告先
// - cancelRun: 停止ボタンが押されたときに実行を止める関数（エージェント側の中断処理の代わり）
function createHarness(
  options: {
    model?: string;
    language?: string;
    onError?(operation: string, error: unknown): void;
  } = {},
) {
  const client = {
    createAndDeliver: vi.fn().mockResolvedValue(undefined),
    openOrUpdateStream: vi.fn().mockResolvedValue(undefined),
    updateInstance: vi.fn().mockResolvedValue(undefined),
  } as unknown as DingtalkInteractiveCardClient;
  const cancelRun = vi.fn().mockResolvedValue(true);
  const controller = new StatusCardController({
    client,
    cancelRun,
    ...options,
  });
  return { client, cancelRun, controller };
}

describe('StatusCardController', () => {
  // 【補足】バックグラウンドタスクの完了結果などを単発で送る deliverCompletedResult()。
  // 最初から完了状態（flowStatus: 3）のカードを 1 回の createAndDeliver で送り、ストリーム更新や記録の保持は
  // 行わない。停止ボタンも無効（stop_action: 'false'）で、claimStop しても ignored になる。
  // 第 3 引数の 'task_*' は出典ラベルで、Markdown エスケープされて本文の先頭に付く。
  it('delivers a standalone result as completed without live state or a stop action', async () => {
    const { client, controller, cancelRun } = createHarness({
      model: 'test-model',
      language: 'zh-CN',
    });
    await expect(
      controller.deliverCompletedResult(target, 'Follow-up result', 'task_*'),
    ).resolves.toBe(true);
    const request = vi.mocked(client.createAndDeliver).mock.calls[0]![0];
    expect(request).toEqual(
      expect.objectContaining({
        target,
        cardParamMap: {
          blockList: JSON.stringify([
            { type: 0, markdown: 'task\\_\\*\n\nFollow-up result' },
          ]),
          content: 'task\\_\\*\n\nFollow-up result',
          copy_content: 'task\\_\\*\n\nFollow-up result',
          flowStatus: 3,
          statusLine: '已完成 · test-model',
          hasAction: 'false',
          stop_action: 'false',
        },
      }),
    );
    expect(client.openOrUpdateStream).not.toHaveBeenCalled();
    expect(client.updateInstance).not.toHaveBeenCalled();
    expect(tracking(controller).recordsBySegment.size).toBe(0);
    expect(controller.claimStop(request.outTrackId, 'owner-1')).toEqual({
      kind: 'ignored',
      actorId: 'owner-1',
    });
    expect(cancelRun).not.toHaveBeenCalled();
  });

  // 【補足】カード上限（20000 文字）を超える結果は切り詰めずに false を返し、呼び出し元に
  // 通常メッセージ（分割送信）でのフォールバックを任せる。結果を途中で切ると情報が失われるため。
  it('leaves an oversized result intact for message fallback', async () => {
    const { client, controller } = createHarness();
    expect(
      await controller.deliverCompletedResult(
        target,
        'x'.repeat(20_000),
        'source',
      ),
    ).toBe(false);
    expect(client.createAndDeliver).not.toHaveBeenCalled();
  });

  // 【補足】単発結果の状態（失敗・停止・取消・実行中の部分結果）ごとの中国語ステータス行を確認する。
  it.each([
    ['failed', false, '已失败'],
    ['stopped', false, '已终止'],
    ['cancelled', false, '已取消'],
    ['running', true, '部分结果'],
  ] as const)(
    'localizes a %s standalone result',
    async (status, partial, label) => {
      const { client, controller } = createHarness({ language: 'zh-CN' });
      await controller.deliverCompletedResult(target, 'Result', undefined, {
        status,
        partial,
      });
      expect(client.createAndDeliver).toHaveBeenCalledWith(
        expect.objectContaining({
          cardParamMap: expect.objectContaining({
            statusLine: label,
            flowStatus: 3,
            stop_action: 'false',
          }),
        }),
      );
    },
  );

  // 【補足】カード配信に失敗したら false を返し（呼び出し元がメッセージで代替送信する）、内部に記録を残さない。
  it('falls back when result-card delivery fails', async () => {
    const { client, controller } = createHarness();
    vi.mocked(client.createAndDeliver).mockRejectedValueOnce(
      new Error('offline'),
    );
    expect(await controller.deliverCompletedResult(target, 'Result')).toBe(
      false,
    );
    expect(tracking(controller).recordsBySegment.size).toBe(0);
    expect(client.openOrUpdateStream).not.toHaveBeenCalled();
  });

  // 【補足】偽タイマーを使うテストがあるので、各テストの開始時に本物のタイマーへ戻す。
  beforeEach(() => {
    vi.useRealTimers();
  });

  // 【補足】最初の replace()（出力内容のスナップショット）でカードが作成・配信され、ストリーム更新が開かれる。
  // 本文の先頭にはフェーズ表示（'🤔 Thinking'）が付き、停止ボタンが有効（stop_action: 'true'）になる。
  it('creates and opens a status card on the first content snapshot', async () => {
    const { client, controller } = createHarness();

    expect(client.createAndDeliver).not.toHaveBeenCalled();
    controller.replace(segment(), target, 'first');

    await vi.waitFor(() =>
      expect(client.createAndDeliver).toHaveBeenCalledOnce(),
    );
    expect(client.createAndDeliver).toHaveBeenCalledWith(
      expect.objectContaining({
        outTrackId: expect.stringMatching(/^qwen-status-/),
        target: { chatId: 'cid-1', isGroup: true },
        cardParamMap: expect.objectContaining({
          content: '🤔 Thinking\n\nfirst',
          statusLine: '0s',
          hasAction: 'true',
          stop_action: 'true',
        }),
      }),
    );
    await vi.waitFor(() =>
      expect(client.openOrUpdateStream).toHaveBeenCalledWith(
        expect.objectContaining({
          content: '🤔 Thinking\n\nfirst',
          finalize: false,
        }),
      ),
    );
  });

  // 【補足】実行のフェーズ（ここでは fetching）が変わると、カード先頭のフェーズ表示だけが変わる
  //（ツール名や引数などの詳細は表示しない）。500ms の間引き後に更新される。
  it('projects localized granular phases without tool details', async () => {
    vi.useFakeTimers();
    const { client, controller } = createHarness({ language: 'zh-CN' });

    controller.replace(segment(), target, 'answer');
    await vi.advanceTimersByTimeAsync(0);
    vi.mocked(client.openOrUpdateStream).mockClear();

    await controller.updateRunPhase('run-1', 'fetching');
    await vi.advanceTimersByTimeAsync(500);

    expect(client.openOrUpdateStream).toHaveBeenLastCalledWith(
      expect.objectContaining({
        content: '🌐 获取中\n\nanswer',
        finalize: false,
      }),
    );
  });

  // 【補足】中国語表示のとき、完了・失敗の最終ステータス行が '已完成 · 0s' / '已失败 · 0s' になる。
  // vi.setSystemTime(0) で現在時刻を固定し、経過秒数を 0s にしている。
  it('localizes terminal status lines for a Chinese display language', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { client, controller } = createHarness({ language: 'zh-CN' });

    controller.replace(segment(), target, 'first');
    await vi.advanceTimersByTimeAsync(0);

    await expect(
      controller.complete('segment-1', 'final answer'),
    ).resolves.toBe(true);
    expect(client.updateInstance).toHaveBeenLastCalledWith(
      expect.objectContaining({
        cardParamMap: expect.objectContaining({
          flowStatus: 3,
          statusLine: '已完成 · 0s',
        }),
      }),
    );

    controller.replace(segment('segment-2'), target, 'retry');
    await vi.advanceTimersByTimeAsync(0);
    controller.fail('segment-2', 'boom');
    await vi.runAllTimersAsync();

    expect(client.updateInstance).toHaveBeenLastCalledWith(
      expect.objectContaining({
        cardParamMap: expect.objectContaining({
          flowStatus: 3,
          statusLine: '已失败 · 0s',
        }),
      }),
    );
  });

  // 【補足】最初のカード作成時点で、replace() で渡した内容がすでに含まれていることを確認する
  //（作成後の最初の更新まで空のカードが見えないようにする）。
  it('includes replacement content in the initial card delivery', async () => {
    const { client, controller } = createHarness();

    controller.replace(segment(), target, '@Alice');

    await vi.waitFor(() =>
      expect(client.createAndDeliver).toHaveBeenCalledWith(
        expect.objectContaining({
          cardParamMap: expect.objectContaining({
            content: '🤔 Thinking\n\n@Alice',
          }),
        }),
      ),
    );
    expect(client.openOrUpdateStream).toHaveBeenCalledWith(
      expect.objectContaining({
        content: '🤔 Thinking\n\n@Alice',
        finalize: false,
      }),
    );
  });

  // 【補足】大きな出力が続けて届いたとき:
  // 1. 書き込みは 500ms ごとに間引かれ、499ms 時点ではまだ書かない
  // 2. 間の更新は最新の内容 1 回分にまとめる（coalesce）
  // 3. 本文が 20000 文字を超える分は先頭を切り詰め、'[Earlier output truncated]' を付けて末尾（最新部分）を残す
  it('coalesces bounded full snapshots with one write in flight', async () => {
    vi.useFakeTimers();
    const { client, controller } = createHarness();
    controller.replace(segment(), target, 'a'.repeat(19_000));
    await vi.advanceTimersByTimeAsync(0);
    vi.mocked(client.openOrUpdateStream).mockClear();

    controller.replace(
      segment(),
      target,
      'a'.repeat(19_000) + 'b'.repeat(2_000),
    );
    await vi.advanceTimersByTimeAsync(499);
    expect(client.openOrUpdateStream).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    expect(client.openOrUpdateStream).toHaveBeenCalledOnce();
    const content = vi.mocked(client.openOrUpdateStream).mock.calls[0]![0]
      .content;
    expect(content.length).toBeLessThanOrEqual(20_000);
    expect(content).toContain('[Earlier output truncated]');
    expect(content.endsWith('b'.repeat(2_000))).toBe(true);
  });

  // 【補足】カード作成が遅れている間に届いた複数のスナップショットは、作成完了後に最新のもの（'latest'）だけを書く。
  // 古い内容（'initial' や 'queued'）へ表示が巻き戻らないことを確認する。
  // 最後の flushPending() は、未書き込みの内容が残っていないので追加の書き込みをしないことを確認する。
  it('does not rewind content after delayed card creation', async () => {
    vi.useFakeTimers();
    const { client, controller } = createHarness();
    const creationGate = deferred<void>();
    vi.mocked(client.createAndDeliver).mockImplementationOnce(async () => {
      await creationGate.promise;
    });

    controller.replace(segment(), target, 'initial');
    controller.replace(segment(), target, 'queued');
    await vi.advanceTimersByTimeAsync(500);
    controller.replace(segment(), target, 'latest');

    creationGate.resolve();
    await vi.advanceTimersByTimeAsync(0);

    expect(
      vi
        .mocked(client.openOrUpdateStream)
        .mock.calls.map(([request]) => request.content),
    ).toEqual(['🤔 Thinking\n\nlatest', '🤔 Thinking\n\nlatest']);

    await vi.advanceTimersByTimeAsync(1_000);
    await expect(controller.flushPending('segment-1')).resolves.toBe(true);
    expect(client.openOrUpdateStream).toHaveBeenCalledTimes(2);
  });

  // 【補足】ストリーム書き込み中（writeGate で停止中）に新しい内容（'third'）が届いたら、書き込み完了後に
  // もう一度フラッシュを予約し直して最新内容を書く。予約し直さないと 'third' が表示されないまま残る。
  it('re-arms a flush when content changes during a stream write', async () => {
    vi.useFakeTimers();
    const { client, controller } = createHarness();
    controller.replace(segment(), target, 'first');
    await vi.advanceTimersByTimeAsync(0);
    vi.mocked(client.openOrUpdateStream).mockClear();

    const writeGate = deferred<void>();
    vi.mocked(client.openOrUpdateStream).mockImplementationOnce(async () => {
      await writeGate.promise;
    });
    controller.replace(segment(), target, 'second');
    await vi.advanceTimersByTimeAsync(500);
    controller.replace(segment(), target, 'third');

    writeGate.resolve();
    await vi.advanceTimersByTimeAsync(500);
    expect(
      vi
        .mocked(client.openOrUpdateStream)
        .mock.calls.map(([request]) => request.content),
    ).toEqual(['🤔 Thinking\n\nsecond', '🤔 Thinking\n\nthird']);
  });

  // 【補足】最新内容を書き終えた後は、未書き込みフラグ（hasPendingWrite）もフラッシュ用タイマーも残さない
  //（無駄な書き込みやタイマーの残留を防ぐ）。内部状態を tracking() で直接確認している。
  it('does not re-arm a flush after writing the latest content', async () => {
    vi.useFakeTimers();
    const { controller } = createHarness();
    controller.replace(segment(), target, 'first');
    await vi.advanceTimersByTimeAsync(0);

    controller.replace(segment(), target, 'second');
    await vi.advanceTimersByTimeAsync(500);

    expect(
      tracking(controller).recordsBySegment.get('segment-1'),
    ).toMatchObject({
      hasPendingWrite: false,
      flushTimer: undefined,
    });
  });

  // 【補足】ストリーミング中の本文に含まれる `[IMAGE: /ローカルパス]` は '[Image pending]' に置き換え、
  // どのストリーム書き込みにもローカルパス（ユーザー名を含み得る）が出ないことを確認する。
  it('hides streamed image paths in status snapshots', async () => {
    vi.useFakeTimers();
    const { client, controller } = createHarness();

    controller.replace(
      segment(),
      target,
      'before [IMAGE: /Users/ben/private/image.png] after',
    );
    await vi.advanceTimersByTimeAsync(500);

    const streamContents = vi
      .mocked(client.openOrUpdateStream)
      .mock.calls.map(([request]) => request.content);
    expect(streamContents.join('\n')).not.toContain('/Users/ben/private');
    expect(streamContents.at(-1)).toBe(
      '🤔 Thinking\n\nbefore [Image pending] after',
    );
  });

  // 【補足】ストリーミング中のカードが取り消された（cancel_command）場合の最終表示でも、画像パスを隠す。
  // 終了表示では本文の先頭のフェーズ表示は外れ、コピー用本文（copy_content）にも同じ内容が入る。
  it('hides image paths when a streaming card is cancelled', async () => {
    const { client, controller } = createHarness();

    controller.replace(
      segment(),
      target,
      'before [IMAGE: /Users/ben/private/image.png] after',
    );
    await vi.waitFor(() =>
      expect(client.createAndDeliver).toHaveBeenCalledOnce(),
    );

    controller.cancelRun('run-1', 'cancel_command');

    await vi.waitFor(() =>
      expect(client.updateInstance).toHaveBeenCalledWith(
        expect.objectContaining({
          cardParamMap: expect.objectContaining({
            content: 'before [Image pending] after',
            copy_content: 'before [Image pending] after',
          }),
        }),
      ),
    );
    const terminalPayload = JSON.stringify(
      vi.mocked(client.updateInstance).mock.calls.at(-1)?.[0].cardParamMap,
    );
    expect(terminalPayload).not.toContain('/Users/ben/private');
  });

  // 【補足】ステータス行は「モデル名 · 経過秒数」。出力が来ていない（idle の）間も 1 秒ごとに経過秒数だけを
  // updateInstance で更新する（cardParamMap に statusLine だけを渡す部分更新）。
  // 経過秒数は切り上げで表示される（1.2 秒後の時刻 + 1 秒 = 2.2 秒 → '2s'）【推測】。
  it('shows the configured model and refreshes elapsed time while idle', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { client, controller } = createHarness({
      model: 'qwen3.7-max',
    });

    controller.replace(segment(), target, 'first');
    await vi.advanceTimersByTimeAsync(0);

    expect(client.createAndDeliver).toHaveBeenCalledWith(
      expect.objectContaining({
        cardParamMap: expect.objectContaining({
          statusLine: 'qwen3.7-max · 0s',
        }),
      }),
    );

    vi.mocked(client.updateInstance).mockClear();
    vi.setSystemTime(1_200);
    await vi.advanceTimersByTimeAsync(1_000);

    expect(client.updateInstance).toHaveBeenCalledWith(
      expect.objectContaining({
        cardParamMap: {
          statusLine: 'qwen3.7-max · 2s',
        },
      }),
    );

    vi.mocked(client.updateInstance).mockClear();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(client.updateInstance).toHaveBeenCalledWith(
      expect.objectContaining({
        cardParamMap: {
          statusLine: 'qwen3.7-max · 3s',
        },
      }),
    );
  });

  // 【補足】途中から接続した（再接続した）DingTalk クライアントでも全文を表示できるよう、5 秒ごとに
  // 本文全体（content）をステータス行と一緒に書き直す（チェックポイント）。その間の 1 秒ごとの更新は
  // ステータス行だけ。チェックポイントでも画像パスは隠される。
  it('periodically republishes the full content for reconnected clients', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { client, controller } = createHarness();

    controller.replace(segment(), target, 'first');
    await vi.advanceTimersByTimeAsync(0);
    vi.mocked(client.updateInstance).mockClear();

    controller.replace(
      segment(),
      target,
      'latest [IMAGE: /Users/ben/private/image.png]',
    );
    await vi.advanceTimersByTimeAsync(4_999);
    expect(
      vi
        .mocked(client.updateInstance)
        .mock.calls.filter(([request]) => request.cardParamMap.content),
    ).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(1);
    expect(client.updateInstance).toHaveBeenLastCalledWith(
      expect.objectContaining({
        cardParamMap: {
          content: '🤔 Thinking\n\nlatest [Image pending]',
          statusLine: '5s',
        },
      }),
    );

    vi.mocked(client.updateInstance).mockClear();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(client.updateInstance).toHaveBeenLastCalledWith(
      expect.objectContaining({
        cardParamMap: {
          statusLine: '6s',
        },
      }),
    );

    vi.mocked(client.updateInstance).mockClear();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(client.updateInstance).toHaveBeenLastCalledWith(
      expect.objectContaining({
        cardParamMap: {
          content: '🤔 Thinking\n\nlatest [Image pending]',
          statusLine: '10s',
        },
      }),
    );
  });

  // 【補足】本文全体のチェックポイント書き込みが失敗したら onError に報告し、次の 1 秒後のステータス更新で
  // 本文全体を再送する（5 秒後まで待たない）。
  it('retries a failed full-content checkpoint on the next status update', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const onError = vi.fn();
    const { client, controller } = createHarness({ onError });

    controller.replace(segment(), target, 'first');
    await vi.advanceTimersByTimeAsync(0);
    vi.mocked(client.updateInstance).mockClear();
    controller.replace(segment(), target, 'latest');
    let checkpointFailed = false;
    vi.mocked(client.updateInstance).mockImplementation(async (request) => {
      if (request.cardParamMap.content && !checkpointFailed) {
        checkpointFailed = true;
        throw new Error('checkpoint failed');
      }
    });

    await vi.advanceTimersByTimeAsync(5_000);
    expect(client.updateInstance).toHaveBeenLastCalledWith(
      expect.objectContaining({
        cardParamMap: {
          content: '🤔 Thinking\n\nlatest',
          statusLine: '5s',
        },
      }),
    );
    expect(onError).toHaveBeenCalledWith(
      'status card metadata',
      expect.any(Error),
    );

    vi.mocked(client.updateInstance).mockClear();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(client.updateInstance).toHaveBeenLastCalledWith(
      expect.objectContaining({
        cardParamMap: {
          content: '🤔 Thinking\n\nlatest',
          statusLine: '6s',
        },
      }),
    );
  });

  // 【補足】チェックポイント書き込みの途中で complete() が呼ばれた場合、完了処理はその書き込みが終わるまで待ち、
  // その後に最終状態（flowStatus: 3 = 完了、'Completed · 5s'）を書く。順序が逆になると、遅れて終わった
  // チェックポイントが最終表示を「実行中」の内容で上書きしてしまう。完了後は定期更新も止まる。
  it('writes terminal state after an in-flight full-content checkpoint', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { client, controller } = createHarness();
    const checkpointStarted = deferred<void>();
    const checkpointGate = deferred<void>();

    controller.replace(segment(), target, 'first');
    await vi.advanceTimersByTimeAsync(0);
    vi.mocked(client.updateInstance).mockClear();
    vi.mocked(client.updateInstance).mockImplementation(async (request) => {
      if (
        request.cardParamMap.content &&
        request.cardParamMap.flowStatus === undefined
      ) {
        checkpointStarted.resolve();
        await checkpointGate.promise;
      }
    });

    controller.replace(segment(), target, 'latest running');
    await vi.advanceTimersByTimeAsync(5_000);
    await checkpointStarted.promise;
    const completion = controller.complete('segment-1', 'final answer');
    let settled = false;
    void completion.then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);

    checkpointGate.resolve();
    await expect(completion).resolves.toBe(true);
    expect(client.updateInstance).toHaveBeenLastCalledWith(
      expect.objectContaining({
        cardParamMap: expect.objectContaining({
          content: 'final answer',
          flowStatus: 3,
          statusLine: 'Completed · 5s',
        }),
      }),
    );

    const updateCount = vi.mocked(client.updateInstance).mock.calls.length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(client.updateInstance).toHaveBeenCalledTimes(updateCount);
  });

  // 【補足】モデル名が設定されていなければ、ステータス行は経過秒数だけ（'0s' / '2s'）になる。
  it('omits an unconfigured model from running status', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { client, controller } = createHarness();

    controller.replace(segment(), target, 'first');
    await vi.advanceTimersByTimeAsync(0);

    expect(client.createAndDeliver).toHaveBeenCalledWith(
      expect.objectContaining({
        cardParamMap: expect.objectContaining({
          statusLine: '0s',
        }),
      }),
    );

    vi.setSystemTime(1_200);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(client.updateInstance).toHaveBeenCalledWith(
      expect.objectContaining({
        cardParamMap: {
          statusLine: '2s',
        },
      }),
    );
  });

  // 【補足】ステータス行（メタデータ）の更新が失敗しても、本文のストリーミングは止めずに続ける。
  it('keeps content streaming after a metadata update fails', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const onError = vi.fn();
    const { client, controller } = createHarness({
      model: 'qwen3.7-max',
      onError,
    });
    controller.replace(segment(), target, 'first');
    await vi.advanceTimersByTimeAsync(0);

    vi.mocked(client.updateInstance).mockRejectedValueOnce(
      new Error('metadata failed'),
    );
    vi.setSystemTime(1_200);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(onError).toHaveBeenCalledWith(
      'status card metadata',
      expect.any(Error),
    );

    vi.mocked(client.openOrUpdateStream).mockClear();
    controller.replace(segment(), target, 'firstsecond');
    vi.setSystemTime(2_200);
    await vi.advanceTimersByTimeAsync(500);
    expect(client.openOrUpdateStream).toHaveBeenCalledWith(
      expect.objectContaining({
        content: '🤔 Thinking\n\nfirstsecond',
        finalize: false,
      }),
    );
  });

  // 【補足】ステータス行の更新が 3 回連続で失敗したら、定期更新を止める（サーキットブレーカー）。
  // 障害中に毎秒失敗する API 呼び出しを続けて、ログや API 制限を浪費しないため。
  it('stops status refreshes after repeated metadata failures', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const onError = vi.fn();
    const { client, controller } = createHarness({ onError });
    controller.replace(segment(), target, 'first');
    await vi.advanceTimersByTimeAsync(0);
    vi.mocked(client.updateInstance).mockRejectedValue(
      new Error('metadata down'),
    );

    await vi.advanceTimersByTimeAsync(3_000);

    expect(client.updateInstance).toHaveBeenCalledTimes(3);
    expect(onError).toHaveBeenCalledTimes(3);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(client.updateInstance).toHaveBeenCalledTimes(3);
  });

  // 【補足】ブレーカーで止まった後でも、本文の書き込み（ここでは replace 後の更新）が成功すれば
  // ステータス行の定期更新が再開する。
  it('resumes status refreshes once metadata updates recover', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { client, controller } = createHarness();
    controller.replace(segment(), target, 'first');
    await vi.advanceTimersByTimeAsync(0);
    vi.mocked(client.updateInstance).mockRejectedValue(
      new Error('metadata down'),
    );
    await vi.advanceTimersByTimeAsync(3_000);
    vi.mocked(client.updateInstance).mockResolvedValue(undefined);
    vi.mocked(client.updateInstance).mockClear();

    controller.replace(segment(), target, 'first more');
    await vi.advanceTimersByTimeAsync(500);
    expect(client.updateInstance).toHaveBeenCalledTimes(1);

    vi.mocked(client.updateInstance).mockClear();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(client.updateInstance).toHaveBeenCalled();
  });

  // 【補足】停止（cancel_command）時の最終ステータス行には、停止した瞬間の正確な経過秒数（12.4 秒 → '12s'）を書く。
  it('writes the exact elapsed second with a stopped terminal state', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { client, controller } = createHarness({
      model: 'qwen3.7-max',
    });
    controller.replace(segment(), target, 'answer');
    await vi.advanceTimersByTimeAsync(0);

    vi.setSystemTime(12_400);
    controller.cancelRun('run-1', 'cancel_command');
    await vi.runAllTimersAsync();

    expect(client.updateInstance).toHaveBeenLastCalledWith(
      expect.objectContaining({
        cardParamMap: expect.objectContaining({
          statusLine: 'Stopped · qwen3.7-max · 12s',
        }),
      }),
    );
  });

  // 【補足】同じ実行（run-1）に属する 2 つのセグメントは別々のカード（異なる outTrackId）になり、
  // それぞれ独立して完了できる。
  it('keeps two segments from the same run independent', async () => {
    const { client, controller } = createHarness();
    controller.replace(segment('segment-1'), target, 'first answer');
    controller.replace(segment('segment-2'), target, 'second answer');

    await vi.waitFor(() =>
      expect(client.createAndDeliver).toHaveBeenCalledTimes(2),
    );
    const [firstOutTrackId, secondOutTrackId] = vi
      .mocked(client.createAndDeliver)
      .mock.calls.map(([request]) => request.outTrackId);
    expect(firstOutTrackId).not.toBe(secondOutTrackId);

    await expect(
      controller.complete('segment-1', 'first answer'),
    ).resolves.toBe(true);
    await expect(
      controller.complete('segment-2', 'second answer'),
    ).resolves.toBe(true);

    expect(client.updateInstance).toHaveBeenCalledWith(
      expect.objectContaining({
        outTrackId: firstOutTrackId,
        cardParamMap: expect.objectContaining({
          content: 'first answer',
        }),
      }),
    );
    expect(client.updateInstance).toHaveBeenCalledWith(
      expect.objectContaining({
        outTrackId: secondOutTrackId,
        cardParamMap: expect.objectContaining({
          content: 'second answer',
        }),
      }),
    );
  });

  // 【補足】cancelRun('run-1') は run-1 に属するカードだけを終了させ、別の実行（run-2）のカードには触れない。
  // run-2 のカードはその後も通常どおり完了できる。
  it('cancels every live segment from the exact run only', async () => {
    const { client, controller } = createHarness();
    controller.replace(segment('segment-1'), target, 'one');
    controller.replace(segment('segment-2'), target, 'two');
    controller.replace(
      segment('other-segment', {
        runId: 'run-2',
        sessionId: 'session-2',
      }),
      target,
      'other',
    );

    await vi.waitFor(() =>
      expect(client.createAndDeliver).toHaveBeenCalledTimes(3),
    );
    const [firstOutTrackId, secondOutTrackId, otherOutTrackId] = vi
      .mocked(client.createAndDeliver)
      .mock.calls.map(([request]) => request.outTrackId);

    controller.cancelRun('run-1', 'cancel_command');

    await vi.waitFor(() =>
      expect(client.updateInstance).toHaveBeenCalledTimes(2),
    );
    expect(
      vi
        .mocked(client.updateInstance)
        .mock.calls.map(([request]) => request.outTrackId),
    ).toEqual(expect.arrayContaining([firstOutTrackId, secondOutTrackId]));
    expect(client.updateInstance).not.toHaveBeenCalledWith(
      expect.objectContaining({ outTrackId: otherOutTrackId }),
    );

    await expect(controller.complete('other-segment', 'other')).resolves.toBe(
      true,
    );
  });

  // 【補足】完了処理の 2 段階:
  // 1. ストリームを空の内容 + finalize: true で閉じる
  // 2. updateInstance でカードの「V2 インスタンスフィールド」（blockList: 本文ブロックの JSON、content、
  //    copy_content、flowStatus: 3 = 完了、ステータス行、停止ボタン無効化）に最終内容を書く
  // 完了後に遅れて届いたスナップショット（'late'）は無視され、新しいカードもストリーム更新も発生しない。
  it('commits final content through V2 instance fields and rejects late snapshots', async () => {
    const { client, controller } = createHarness();
    controller.replace(segment(), target, 'answer');

    await expect(controller.complete('segment-1', 'answer')).resolves.toBe(
      true,
    );
    expect(client.openOrUpdateStream).toHaveBeenLastCalledWith(
      expect.objectContaining({
        content: '',
        finalize: true,
      }),
    );
    expect(client.updateInstance).toHaveBeenLastCalledWith(
      expect.objectContaining({
        cardParamMap: {
          blockList: '[{"type":0,"markdown":"answer"}]',
          content: 'answer',
          copy_content: 'answer',
          flowStatus: 3,
          statusLine: 'Completed · 0s',
          hasAction: 'false',
          stop_action: 'false',
        },
      }),
    );

    controller.replace(segment(), target, 'late');
    expect(client.createAndDeliver).toHaveBeenCalledOnce();
    expect(client.openOrUpdateStream).toHaveBeenCalledTimes(2);
  });

  // 【補足】完了時の本文が空（応答本文が無い）なら、それまでにストリーミングした内容を最終表示として残す。
  it('retains streamed content when completion has no response body', async () => {
    const { client, controller } = createHarness();
    controller.replace(segment(), target, 'streamed answer');

    await expect(controller.complete('segment-1', '')).resolves.toBe(true);

    expect(client.updateInstance).toHaveBeenLastCalledWith(
      expect.objectContaining({
        cardParamMap: expect.objectContaining({
          blockList: '[{"type":0,"markdown":"streamed answer"}]',
          content: 'streamed answer',
          copy_content: 'streamed answer',
        }),
      }),
    );
  });

  // 【補足】ストリームを閉じる処理（finalize）が失敗しても、カードの最終状態フィールドの更新は行い、
  // カードが「実行中」のまま残らないようにする。
  it('updates terminal fields when stream finalization fails', async () => {
    const { client, controller } = createHarness();
    controller.replace(segment(), target, 'answer');
    await vi.waitFor(() =>
      expect(client.openOrUpdateStream).toHaveBeenCalledOnce(),
    );
    vi.mocked(client.openOrUpdateStream).mockRejectedValueOnce(
      new Error('stream finalize unavailable'),
    );

    await expect(controller.complete('segment-1', 'answer')).resolves.toBe(
      true,
    );

    expect(client.updateInstance).toHaveBeenLastCalledWith(
      expect.objectContaining({
        cardParamMap: expect.objectContaining({
          flowStatus: 3,
          hasAction: 'false',
          stop_action: 'false',
        }),
      }),
    );
  });

  // 【補足】DingtalkCardRequestError の第 2 引数 false は「再試行しても無駄な（non-retryable）エラー」。
  // その場合は最終状態の更新を再試行せず、complete() は false を返す。
  it('does not retry a non-retryable terminal update', async () => {
    vi.useFakeTimers();
    const { client, controller } = createHarness();
    controller.replace(segment(), target, 'answer');
    await vi.advanceTimersByTimeAsync(0);
    vi.mocked(client.updateInstance).mockRejectedValueOnce(
      new DingtalkCardRequestError('terminal rejected', false),
    );

    await expect(controller.complete('segment-1', 'answer')).resolves.toBe(
      false,
    );
    expect(client.updateInstance).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(60_000);
    expect(client.updateInstance).toHaveBeenCalledOnce();
  });

  // 【補足】停止ボタン（claimStop）は、カードの所有者だけが現在の実行に対して使える。
  // 他人 → forbidden（同じ人の 2 回目は ignored）、所有者 → accepted（2 回目は ignored）。
  // execute() で cancelRun(sessionId, runId) が呼ばれ、実際にエージェントの実行が中断される。
  it('allows only the owner to stop the exact current run', async () => {
    const { client, cancelRun, controller } = createHarness();
    controller.replace(segment(), target, 'answer');
    await vi.waitFor(() =>
      expect(client.createAndDeliver).toHaveBeenCalledOnce(),
    );
    const outTrackId = vi.mocked(client.createAndDeliver).mock.calls[0]![0]
      .outTrackId;

    expect(callbackResult(controller.claimStop(outTrackId, 'other'))).toEqual({
      kind: 'forbidden',
      actorId: 'other',
      target,
    });
    expect(callbackResult(controller.claimStop(outTrackId, 'other'))).toEqual({
      kind: 'ignored',
    });
    const execute = acceptedExecution(
      controller.claimStop(outTrackId, 'owner-1'),
    );
    expect(callbackResult(controller.claimStop(outTrackId, 'owner-1'))).toEqual(
      {
        kind: 'ignored',
        actorId: 'owner-1',
      },
    );
    await execute();

    expect(cancelRun).toHaveBeenCalledWith('session-1', 'run-1');
  });

  // 【補足】flushPending()（区切り＝boundary で未書き込み内容をすべて書き出す処理）の書き込み中に
  // 新しいスナップショットが届いた場合、それも書き終えてから完了を返すことを確認する。
  it('drains a snapshot queued while the boundary drain write is in flight', async () => {
    const { client, controller } = createHarness();
    controller.replace(segment(), target, 'first');
    await vi.waitFor(() =>
      expect(client.openOrUpdateStream).toHaveBeenCalledOnce(),
    );
    const gate = deferred<void>();
    vi.mocked(client.openOrUpdateStream).mockImplementation(async (request) => {
      if (request.content.endsWith('first more')) await gate.promise;
    });
    controller.replace(segment(), target, 'first more');

    const pending = controller.flushPending('segment-1');
    await vi.waitFor(() =>
      expect(client.openOrUpdateStream).toHaveBeenCalledTimes(2),
    );
    controller.replace(segment(), target, 'first more second');
    gate.resolve();

    await expect(pending).resolves.toBe(true);
    expect(
      vi
        .mocked(client.openOrUpdateStream)
        .mock.calls.map(([request]) => request.content),
    ).toContain('🤔 Thinking\n\nfirst more second');
  });

  // 【補足】isCardLive() は、カード作成中ならその完了を待ってから「カードが使えるか」を返す。
  // 作成中に false を返すと、呼び出し元が不要なフォールバック送信をしてしまう。
  // await Promise.resolve() を 2 回挟んでマイクロタスクを進め、まだ解決していないことを確認している。
  it('awaits in-flight creation before reporting liveness', async () => {
    const { client, controller } = createHarness();
    const gate = deferred<void>();
    vi.mocked(client.createAndDeliver).mockImplementationOnce(async () => {
      await gate.promise;
    });
    controller.ensure(segment(), target);

    const live = controller.isCardLive('segment-1');
    let settled = false;
    void live.then(() => {
      settled = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(false);

    gate.resolve();
    await expect(live).resolves.toBe(true);
  });

  // 【補足】カード作成の途中でセグメントが破棄（abandon）された場合、作成完了後にそのカードをすぐ
  // 完了状態（flowStatus: 3、停止ボタン無効）にして閉じる。ストリーム更新は行わない。
  // 閉じないと、誰も更新しない「実行中」のカードがチャットに残り続ける。
  it('closes a card created while its segment is abandoned', async () => {
    const { client, controller } = createHarness();
    const creation = deferred<void>();
    vi.mocked(client.createAndDeliver).mockImplementationOnce(
      async () => creation.promise,
    );
    controller.replace(segment(), target, 'answer');
    await vi.waitFor(() =>
      expect(client.createAndDeliver).toHaveBeenCalledOnce(),
    );

    controller.abandon('segment-1');
    creation.resolve();

    await vi.waitFor(() =>
      expect(client.updateInstance).toHaveBeenCalledWith(
        expect.objectContaining({
          cardParamMap: {
            flowStatus: 3,
            hasAction: 'false',
            stop_action: 'false',
          },
        }),
      ),
    );
    expect(client.openOrUpdateStream).not.toHaveBeenCalled();
  });

  // 【補足】再試行不可のエラーでカード作成に失敗したら、再試行もストリーム更新もせず、
  // flushPending() は false（カードで配信できなかった）を返す。
  it('does not retry or claim delivery after a non-retryable creation failure', async () => {
    vi.useFakeTimers();
    const { client, controller } = createHarness();
    vi.mocked(client.createAndDeliver).mockRejectedValueOnce(
      new DingtalkCardRequestError('status template denied', false),
    );
    controller.ensure(segment(), target);

    await expect(controller.flushPending('segment-1')).resolves.toBe(false);
    expect(client.openOrUpdateStream).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(60_000);
    expect(client.createAndDeliver).toHaveBeenCalledOnce();
  });

  // 【補足】一時的なエラー（HTTP 503、再試行可）でカード作成に失敗した場合の指数バックオフ:
  // 1. 1 回目失敗 → onError に報告、1 秒後に再試行を予約
  // 2. バックオフ中に区切りに達したら、待たずに false（フォールバック）を返す
  // 3. 1 秒後に 2 回目の作成（同じ outTrackId、最新内容 'first more' 入り）→ 再び失敗、今度は 2 秒後
  // 4. 3 回目で成功し、カードが使える状態になってストリーム更新が再開する
  it('retries card creation after a transient failure and resumes streaming', async () => {
    vi.useFakeTimers();
    const onError = vi.fn();
    const { client, controller } = createHarness({ onError });
    vi.mocked(client.createAndDeliver)
      .mockRejectedValueOnce(new DingtalkCardRequestError('HTTP 503', true))
      .mockRejectedValueOnce(new DingtalkCardRequestError('HTTP 503', true));
    controller.replace(segment(), target, 'first');
    await vi.advanceTimersByTimeAsync(0);
    expect(client.createAndDeliver).toHaveBeenCalledOnce();
    expect(onError).toHaveBeenCalledWith(
      'status card creation',
      expect.any(Error),
    );

    // A boundary reached during the backoff falls back instead of waiting.
    // （訳）バックオフ中に区切り（boundary）に達した場合は、待たずにフォールバックする。
    await expect(controller.isCardLive('segment-1')).resolves.toBe(false);
    await expect(controller.flushPending('segment-1')).resolves.toBe(false);

    controller.replace(segment(), target, 'first more');
    await vi.advanceTimersByTimeAsync(999);
    expect(client.createAndDeliver).toHaveBeenCalledOnce();
    expect(client.openOrUpdateStream).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    expect(client.createAndDeliver).toHaveBeenCalledTimes(2);
    const firstCreate = vi.mocked(client.createAndDeliver).mock.calls[0]![0];
    const secondCreate = vi.mocked(client.createAndDeliver).mock.calls[1]![0];
    expect(secondCreate).toEqual(
      expect.objectContaining({
        outTrackId: firstCreate.outTrackId,
        cardParamMap: expect.objectContaining({
          content: '🤔 Thinking\n\nfirst more',
        }),
      }),
    );
    await vi.advanceTimersByTimeAsync(1_999);
    expect(client.createAndDeliver).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);

    expect(client.createAndDeliver).toHaveBeenCalledTimes(3);
    expect(
      vi.mocked(client.createAndDeliver).mock.calls[2]![0].outTrackId,
    ).toBe(firstCreate.outTrackId);
    await expect(controller.isCardLive('segment-1')).resolves.toBe(true);
    expect(client.openOrUpdateStream).toHaveBeenLastCalledWith(
      expect.objectContaining({
        outTrackId: firstCreate.outTrackId,
        content: '🤔 Thinking\n\nfirst more',
        finalize: false,
      }),
    );
  });

  // 【補足】バックオフ中に dispose()（コントローラー全体の破棄）されたら、予約していた再試行を行わない。
  it('abandons a backing-off creation when disposed', async () => {
    vi.useFakeTimers();
    const { client, controller } = createHarness();
    vi.mocked(client.createAndDeliver).mockRejectedValueOnce(
      new DingtalkCardRequestError('HTTP 503', true),
    );
    controller.ensure(segment(), target);
    await vi.advanceTimersByTimeAsync(0);
    expect(client.createAndDeliver).toHaveBeenCalledOnce();

    controller.dispose();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(client.createAndDeliver).toHaveBeenCalledOnce();
  });

  // 【補足】カード作成が失敗した時点で、isCardLive() は（再試行を待たずに）すぐ false を返す。
  it('reports a card as not live as soon as its creation attempt fails', async () => {
    const { client, controller } = createHarness();
    const gate = deferred<void>();
    vi.mocked(client.createAndDeliver).mockImplementationOnce(async () => {
      await gate.promise;
      throw new Error('HTTP 503');
    });
    controller.ensure(segment(), target);
    const live = controller.isCardLive('segment-1');

    gate.resolve();

    await expect(live).resolves.toBe(false);
    expect(client.createAndDeliver).toHaveBeenCalledOnce();
    controller.dispose();
  });

  // 【補足】バックオフ中にセグメントが完了した場合は再試行をやめ、complete() は false
  //（カードで配信できなかった）を返して、呼び出し元にメッセージでのフォールバックを任せる。
  it('abandons a backing-off creation when the segment finalizes', async () => {
    vi.useFakeTimers();
    const { client, controller } = createHarness();
    vi.mocked(client.createAndDeliver).mockRejectedValueOnce(
      new Error('HTTP 503'),
    );
    controller.replace(segment(), target, 'answer');
    await vi.advanceTimersByTimeAsync(0);

    await expect(controller.complete('segment-1', 'answer')).resolves.toBe(
      false,
    );

    await vi.advanceTimersByTimeAsync(60_000);
    expect(client.createAndDeliver).toHaveBeenCalledOnce();
    expect(client.updateInstance).not.toHaveBeenCalled();
  });

  // 【補足】カード作成待ちの間に積まれたフラッシュがあっても、最初のストリーム書き込みが再試行不可エラーで
  // 失敗した時点で「恒久的な失敗」として記録（latch）し、残りのフラッシュは捨てる。
  // isCardLive() は false になり、以後ストリーム書き込みは行わない。
  it('drops a queued flush once the stream latches a permanent failure', async () => {
    vi.useFakeTimers();
    const { client, controller } = createHarness();
    const gate = deferred<void>();
    vi.mocked(client.createAndDeliver).mockImplementationOnce(async () => {
      await gate.promise;
    });
    vi.mocked(client.openOrUpdateStream).mockRejectedValueOnce(
      new DingtalkCardRequestError('stream rejected', false),
    );
    controller.replace(segment(), target, 'first');
    controller.replace(segment(), target, 'first more');
    await vi.advanceTimersByTimeAsync(500);
    expect(client.openOrUpdateStream).not.toHaveBeenCalled();

    gate.resolve();
    await vi.advanceTimersByTimeAsync(0);

    expect(client.openOrUpdateStream).toHaveBeenCalledOnce();
    await expect(controller.isCardLive('segment-1')).resolves.toBe(false);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(client.openOrUpdateStream).toHaveBeenCalledOnce();
  });

  // 【補足】配信済みカードの最初のストリーム書き込みが（再試行可能な）失敗をし、さらに最終状態の更新も
  // 失敗した場合でも、complete() は true（カードは届いている）を返し、1 秒後に最終状態の更新を再試行する。
  // カードを作り直すことはしない（createAndDeliver は 1 回のまま）。
  it('finalizes a delivered card when its initial stream fails', async () => {
    vi.useFakeTimers();
    const { client, controller } = createHarness();
    vi.mocked(client.openOrUpdateStream).mockRejectedValueOnce(
      new Error('initial stream connection lost'),
    );
    controller.replace(segment(), target, 'final answer');
    await vi.advanceTimersByTimeAsync(0);
    vi.mocked(client.updateInstance).mockRejectedValueOnce(
      new Error('terminal connection lost'),
    );

    await expect(
      controller.complete('segment-1', 'final answer'),
    ).resolves.toBe(true);
    expect(client.updateInstance).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(999);
    expect(client.updateInstance).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);

    expect(client.updateInstance).toHaveBeenCalledTimes(2);
    expect(client.createAndDeliver).toHaveBeenCalledOnce();
    expect(client.updateInstance).toHaveBeenLastCalledWith(
      expect.objectContaining({
        cardParamMap: expect.objectContaining({
          content: 'final answer',
          flowStatus: 3,
          hasAction: 'false',
          stop_action: 'false',
        }),
      }),
    );
  });

  // 【補足】本文のストリーム書き込みが再試行不可エラーで失敗したら、ステータス行の定期更新も止める
  //（壊れたカードに対してステータス更新を続けても意味が無いため）。
  it('stops status refreshes after a non-retryable content failure', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const onError = vi.fn();
    const { client, controller } = createHarness({ onError });
    controller.replace(segment(), target, 'first');
    await vi.advanceTimersByTimeAsync(0);
    const gate = deferred<void>();
    vi.mocked(client.openOrUpdateStream).mockImplementationOnce(async () => {
      await gate.promise;
      throw new DingtalkCardRequestError('stream rejected', false);
    });
    controller.replace(segment(), target, 'first more');
    await vi.advanceTimersByTimeAsync(500);
    // The status timer fires while the failing write is still in flight and
    // queues its refresh behind it.
    //
    // 日本語
    // 失敗する書き込みがまだ進行中の間にステータス用タイマーが発火し、その更新が書き込みの後ろに並ぶ。
    await vi.advanceTimersByTimeAsync(500);
    gate.resolve();
    await vi.advanceTimersByTimeAsync(0);

    expect(onError).toHaveBeenCalledWith(
      'status card streaming',
      expect.any(Error),
    );
    expect(client.updateInstance).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(client.updateInstance).not.toHaveBeenCalled();
  });

  // 【補足】一時的な失敗で本文の書き込みに失敗したら、1 秒 → 2 秒と指数バックオフで再試行する。
  // 再試行で書くのは失敗した時点の内容ではなく、その間に届いた最新のスナップショット（'latest after recovery'）。
  it('retries the latest snapshot after a transient content failure', async () => {
    vi.useFakeTimers();
    const onError = vi.fn();
    const { client, controller } = createHarness({ onError });
    controller.replace(segment(), target, 'first');
    await vi.advanceTimersByTimeAsync(0);
    vi.mocked(client.openOrUpdateStream).mockClear();
    vi.mocked(client.openOrUpdateStream)
      .mockRejectedValueOnce(new Error('stream died'))
      .mockRejectedValueOnce(new Error('stream died again'));

    controller.replace(segment(), target, 'first more');
    await vi.advanceTimersByTimeAsync(500);
    expect(onError).toHaveBeenCalledWith(
      'status card streaming',
      expect.any(Error),
    );
    expect(client.openOrUpdateStream).toHaveBeenCalledOnce();

    controller.replace(segment(), target, 'latest after recovery');
    await vi.advanceTimersByTimeAsync(999);
    expect(client.openOrUpdateStream).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);

    expect(client.openOrUpdateStream).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(client.openOrUpdateStream).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);

    expect(client.openOrUpdateStream).toHaveBeenCalledTimes(3);
    expect(client.openOrUpdateStream).toHaveBeenLastCalledWith(
      expect.objectContaining({
        content: '🤔 Thinking\n\nlatest after recovery',
        finalize: false,
      }),
    );
    await expect(controller.isCardLive('segment-1')).resolves.toBe(true);
    expect(onError).toHaveBeenCalledTimes(2);
  });

  // 【補足】フェーズ変更（updateRunPhase）があっても、再試行のバックオフ待ちを飛ばして即座に書き込まない。
  // バックオフ（1 秒）明けに、新しいフェーズ表示（'🌐 Fetching'）込みの内容で書く。
  it('does not bypass stream retry backoff for a phase update', async () => {
    vi.useFakeTimers();
    const { client, controller } = createHarness();
    controller.replace(segment(), target, 'first');
    await vi.advanceTimersByTimeAsync(0);
    vi.mocked(client.openOrUpdateStream).mockClear();
    vi.mocked(client.openOrUpdateStream).mockRejectedValueOnce(
      new Error('stream died'),
    );

    controller.replace(segment(), target, 'first more');
    await vi.advanceTimersByTimeAsync(500);
    expect(client.openOrUpdateStream).toHaveBeenCalledOnce();

    await controller.updateRunPhase('run-1', 'fetching');
    await vi.advanceTimersByTimeAsync(999);
    expect(client.openOrUpdateStream).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);

    expect(client.openOrUpdateStream).toHaveBeenCalledTimes(2);
    expect(client.openOrUpdateStream).toHaveBeenLastCalledWith(
      expect.objectContaining({
        content: '🌐 Fetching\n\nfirst more',
        finalize: false,
      }),
    );
  });

  // 【補足】本文書き込み・ストリームの終了処理・最終状態の更新がすべて失敗しても、最終状態の更新を再試行して
  // 最終的に完了表示へ回復することを確認する。ステータス行の経過秒数は完了時点（20 秒）のものを使う。
  // 失敗した本文の再書き込み（finalize: false）は追加で行われず、onError は 3 回呼ばれる。
  it('recovers terminal state after content and finalization failures', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const onError = vi.fn();
    const { client, controller } = createHarness({ onError });
    controller.replace(segment(), target, 'first');
    await vi.advanceTimersByTimeAsync(0);
    vi.mocked(client.openOrUpdateStream).mockClear();
    vi.mocked(client.updateInstance).mockClear();

    vi.mocked(client.openOrUpdateStream).mockRejectedValueOnce(
      new Error('content connection lost'),
    );
    controller.replace(segment(), target, 'final answer');
    await vi.advanceTimersByTimeAsync(500);

    vi.mocked(client.openOrUpdateStream).mockRejectedValueOnce(
      new Error('finalize connection lost'),
    );
    vi.mocked(client.updateInstance).mockRejectedValueOnce(
      new Error('terminal connection lost'),
    );
    vi.setSystemTime(20_000);
    await expect(
      controller.complete('segment-1', 'final answer'),
    ).resolves.toBe(true);

    expect(client.updateInstance).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(999);
    expect(client.updateInstance).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);

    expect(client.updateInstance).toHaveBeenCalledTimes(2);
    expect(client.openOrUpdateStream).toHaveBeenLastCalledWith(
      expect.objectContaining({ finalize: true }),
    );
    // The elapsed time is the one at completion, not at the retry.
    // （訳）経過時間は再試行時点ではなく、完了時点のもの。
    expect(client.updateInstance).toHaveBeenLastCalledWith(
      expect.objectContaining({
        cardParamMap: expect.objectContaining({
          content: 'final answer',
          flowStatus: 3,
          statusLine: 'Completed · 20s',
          hasAction: 'false',
          stop_action: 'false',
        }),
      }),
    );
    expect(
      vi
        .mocked(client.openOrUpdateStream)
        .mock.calls.filter(([request]) => !request.finalize),
    ).toHaveLength(1);
    expect(onError).toHaveBeenCalledTimes(3);
  });

  // 【補足】最終状態の更新が失敗し続けると、再試行間隔は 1s → 2s → 4s → 8s → 16s → 30s → 30s と倍々に延び、
  // 30 秒で頭打ちになる。各間隔の 1ms 手前ではまだ再試行していないことも確認する。
  it('backs off exponentially and caps terminal retries at 30s', async () => {
    vi.useFakeTimers();
    const { client, controller } = createHarness();
    controller.replace(segment(), target, 'answer');
    await vi.advanceTimersByTimeAsync(0);
    vi.mocked(client.updateInstance).mockClear();
    vi.mocked(client.updateInstance).mockRejectedValue(
      new Error('terminal connection lost'),
    );

    await expect(controller.complete('segment-1', 'answer')).resolves.toBe(
      true,
    );
    expect(client.updateInstance).toHaveBeenCalledOnce();

    const delays = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000];
    for (const [index, delay] of delays.entries()) {
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(client.updateInstance).toHaveBeenCalledTimes(index + 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(client.updateInstance).toHaveBeenCalledTimes(index + 2);
    }
  });

  // 【補足】区切りでの書き出し（flushPending）が失敗した後にセグメントが破棄（abandon）された場合、
  // 本文の再試行もステータス更新も止め、カードを閉じる更新（flowStatus: 3）を 1 回だけ行う。
  it('stops retrying after a failed boundary drain is abandoned', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { client, controller } = createHarness();
    controller.replace(segment(), target, 'first');
    await vi.advanceTimersByTimeAsync(0);
    const drain = deferred<void>();
    vi.mocked(client.openOrUpdateStream).mockImplementationOnce(
      async () => drain.promise,
    );
    controller.replace(segment(), target, 'first more');

    const flushed = controller.flushPending('segment-1');
    await vi.advanceTimersByTimeAsync(1_000);
    // Hold the heartbeat the status tick chained while the drain hung, so it
    // is still in flight when abandon() detaches the record.
    // 日本語
    // 書き出しが止まっている間にステータスのタイマーがつないだハートビート（定期のステータス更新）を保留し、
    // abandon() が記録を切り離す時点でまだ進行中であるようにする。
    const heartbeat = deferred<void>();
    vi.mocked(client.updateInstance).mockImplementation(async (request) => {
      if (request.cardParamMap.flowStatus === undefined) {
        await heartbeat.promise;
      }
    });
    drain.reject(new Error('stream blip'));
    await expect(flushed).resolves.toBe(false);
    const updatesBeforeAbandon = vi.mocked(client.updateInstance).mock.calls
      .length;
    controller.abandon('segment-1');
    heartbeat.resolve();

    await vi.advanceTimersByTimeAsync(60_000);
    expect(client.openOrUpdateStream).toHaveBeenCalledTimes(2);
    expect(client.updateInstance).toHaveBeenCalledTimes(
      updatesBeforeAbandon + 1,
    );
    expect(client.updateInstance).toHaveBeenLastCalledWith(
      expect.objectContaining({
        cardParamMap: {
          flowStatus: 3,
          hasAction: 'false',
          stop_action: 'false',
        },
      }),
    );
  });

  // 【補足】完了処理（最終状態の更新が失敗して再試行待ち）と破棄（abandon）が競合した場合でも、
  // 最終状態の再試行は取り消さずに行う。取り消すとカードが「実行中」のまま残ってしまう。
  it('keeps a terminal retry when abandon races finalization', async () => {
    vi.useFakeTimers();
    const { client, controller } = createHarness();
    controller.replace(segment(), target, 'answer');
    await vi.advanceTimersByTimeAsync(0);
    vi.mocked(client.updateInstance).mockRejectedValueOnce(
      new Error('terminal connection lost'),
    );

    await expect(controller.complete('segment-1', 'answer')).resolves.toBe(
      true,
    );
    expect(client.updateInstance).toHaveBeenCalledOnce();
    controller.abandon('segment-1');

    await vi.advanceTimersByTimeAsync(1_000);
    expect(client.updateInstance).toHaveBeenCalledTimes(2);
    expect(client.updateInstance).toHaveBeenLastCalledWith(
      expect.objectContaining({
        cardParamMap: expect.objectContaining({
          content: 'answer',
          flowStatus: 3,
        }),
      }),
    );
  });

  // 【補足】失敗した書き込みを区切りでの書き出し（flushPending）が回復させた後は、バックオフ状態が解除され、
  // 次の更新は通常どおり 500ms の間引きで書かれる（長いバックオフが残らない）。
  it('re-arms flushes promptly after a boundary drain recovers a failed write', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { client, controller } = createHarness();
    controller.replace(segment(), target, 'first');
    await vi.advanceTimersByTimeAsync(0);
    vi.mocked(client.openOrUpdateStream).mockRejectedValueOnce(
      new Error('stream blip'),
    );
    controller.replace(segment(), target, 'first more');
    await vi.advanceTimersByTimeAsync(500);
    expect(client.openOrUpdateStream).toHaveBeenCalledTimes(2);

    await expect(controller.flushPending('segment-1')).resolves.toBe(true);
    expect(client.openOrUpdateStream).toHaveBeenCalledTimes(3);

    controller.replace(segment(), target, 'first more second');
    await vi.advanceTimersByTimeAsync(499);
    expect(client.openOrUpdateStream).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(client.openOrUpdateStream).toHaveBeenCalledTimes(4);
    expect(client.openOrUpdateStream).toHaveBeenLastCalledWith(
      expect.objectContaining({
        content: '🤔 Thinking\n\nfirst more second',
      }),
    );
  });

  // 【補足】カードが終了状態（完了・失敗）になったら、内部の管理用 Map から記録を削除する（メモリリーク防止）。
  // 終了済みのセグメント ID だけは terminalSegmentIds に残し、遅れて届く更新を無視するのに使う。
  // dispose() でそれも空になる。
  it('untracks records once they reach a terminal state', async () => {
    const { client, controller } = createHarness();
    const maps = tracking(controller);
    controller.replace(segment('segment-1'), target, 'answer');
    vi.mocked(client.createAndDeliver).mockRejectedValueOnce(
      new DingtalkCardRequestError('status template denied', false),
    );
    controller.replace(segment('segment-2'), target, 'never ready');
    await vi.waitFor(() =>
      expect(client.createAndDeliver).toHaveBeenCalledTimes(2),
    );
    expect(maps.recordsBySegment.size).toBe(2);
    expect(maps.recordsByOutTrack.size).toBe(2);
    expect(maps.segmentIdsByRun.get('run-1')?.size).toBe(2);

    await expect(controller.complete('segment-1', 'answer')).resolves.toBe(
      true,
    );
    await expect(controller.complete('segment-2', 'never ready')).resolves.toBe(
      false,
    );

    expect(maps.recordsBySegment.size).toBe(0);
    expect(maps.recordsByOutTrack.size).toBe(0);
    expect(maps.segmentIdsByRun.size).toBe(0);
    expect(maps.terminalSegmentIds).toEqual(
      new Set(['segment-1', 'segment-2']),
    );

    controller.dispose();
    expect(maps.terminalSegmentIds.size).toBe(0);
  });

  // 【補足】dispose()（アダプター停止時の破棄）後は、予約済みの再試行（本文・最終状態）をすべて取り消し、
  // 新たな replace / ensure も無視する。dispose を 2 回呼んでも安全であること（冪等性）も確認する。
  // 破棄済みのセグメントを complete() しても false を返す。
  it('cancels pending recovery when disposed', async () => {
    vi.useFakeTimers();
    const { client, controller } = createHarness();
    controller.replace(segment('stream-segment'), target, 'first');
    await vi.advanceTimersByTimeAsync(0);
    vi.mocked(client.openOrUpdateStream).mockRejectedValueOnce(
      new Error('content connection lost'),
    );
    controller.replace(segment('stream-segment'), target, 'updated');
    await vi.advanceTimersByTimeAsync(500);

    controller.replace(segment('terminal-segment'), target, 'answer');
    await vi.advanceTimersByTimeAsync(0);
    vi.mocked(client.updateInstance).mockRejectedValueOnce(
      new Error('terminal connection lost'),
    );
    await expect(
      controller.complete('terminal-segment', 'answer'),
    ).resolves.toBe(true);

    const streamCalls = vi.mocked(client.openOrUpdateStream).mock.calls.length;
    const updateCalls = vi.mocked(client.updateInstance).mock.calls.length;
    const createCalls = vi.mocked(client.createAndDeliver).mock.calls.length;
    controller.dispose();
    controller.dispose();
    controller.replace(segment('late-segment'), target, 'late');
    controller.ensure(segment('post-dispose-segment'), target);
    await vi.advanceTimersByTimeAsync(60_000);

    expect(client.openOrUpdateStream).toHaveBeenCalledTimes(streamCalls);
    expect(client.updateInstance).toHaveBeenCalledTimes(updateCalls);
    expect(client.createAndDeliver).toHaveBeenCalledTimes(createCalls);
    await expect(
      controller.complete('stream-segment', 'updated'),
    ).resolves.toBe(false);
  });

  // 【補足】ステータス更新のサーキットブレーカー（3 回連続失敗で停止）は、一度成功すれば失敗カウントが
  // リセットされ、次に再び 3 回失敗するまでは更新を続ける。
  it('resets the status failure breaker after a successful push', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { client, controller } = createHarness();
    controller.replace(segment(), target, 'first');
    await vi.advanceTimersByTimeAsync(0);
    vi.mocked(client.updateInstance).mockRejectedValue(
      new Error('metadata down'),
    );
    await vi.advanceTimersByTimeAsync(3_000);
    expect(client.updateInstance).toHaveBeenCalledTimes(3);

    vi.mocked(client.updateInstance).mockResolvedValue(undefined);
    controller.replace(segment(), target, 'first more');
    await vi.advanceTimersByTimeAsync(500);
    expect(client.updateInstance).toHaveBeenCalledTimes(4);

    vi.mocked(client.updateInstance).mockRejectedValue(
      new Error('metadata blip'),
    );
    vi.mocked(client.updateInstance).mockClear();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(client.updateInstance).toHaveBeenCalledTimes(3);
  });

  // 【補足】ブレーカーが作動した後、出力が無い（idle の）状態でも、時々「試し打ち（probe）」の更新を行い、
  // API が回復していればステータス行の定期更新を再開する。本文の更新が来なくても復帰できるようにするため。
  it('revives idle status refreshes via a probe after the breaker trips', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { client, controller } = createHarness();
    controller.replace(segment(), target, 'first');
    await vi.advanceTimersByTimeAsync(0);
    vi.mocked(client.updateInstance).mockRejectedValue(
      new Error('metadata down'),
    );
    await vi.advanceTimersByTimeAsync(3_000);
    expect(client.updateInstance).toHaveBeenCalledTimes(3);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(client.updateInstance).toHaveBeenCalledTimes(3);

    vi.mocked(client.updateInstance).mockResolvedValue(undefined);
    vi.mocked(client.updateInstance).mockClear();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(client.updateInstance.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  // 【補足】完了済みの古いカードの停止ボタンが押されても ignored にし、後から始まった別の実行を
  // 誤って止めない（cancelRun は呼ばれない）。
  it('does not let a completed historical card stop a later run', async () => {
    const { client, cancelRun, controller } = createHarness();
    controller.replace(segment(), target, 'answer');
    await vi.waitFor(() =>
      expect(client.createAndDeliver).toHaveBeenCalledOnce(),
    );
    const outTrackId = vi.mocked(client.createAndDeliver).mock.calls[0]![0]
      .outTrackId;
    await controller.complete('segment-1', 'answer');

    expect(callbackResult(controller.claimStop(outTrackId, 'owner-1'))).toEqual(
      {
        kind: 'ignored',
        actorId: 'owner-1',
      },
    );
    expect(cancelRun).not.toHaveBeenCalled();
  });
});
