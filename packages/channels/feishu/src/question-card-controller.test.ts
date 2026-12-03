import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ChannelUserInputRequestContext,
  UserInputSettlementReason,
} from '@qwen-code/channel-base';
import { FeishuQuestionCardController } from './question-card-controller.js';

// 【補足】このファイルの役割: question-card-controller.ts の FeishuQuestionCardController のテスト。
// このコントローラーは、エージェントからの選択式質問を Feishu（飛書 / Lark）のカードとして表示し、
//   reserved（送信中）→ pending（回答待ち）→ claimed（ボタン押下を受理）→ terminal（終了）
// という状態遷移を管理する。呼び出し元は FeishuAdapter.ts（present / claim / cancelRun / dispose）。
// テストは 3 グループ:
//   1. presentation: カード送信（present）の成否・同時実行制限・送信中に解決された場合
//   2. callbacks: ボタン押下（claim → execute）の検証、なりすまし拒否、応答失敗時の後始末
//   3. terminal cleanup: タイムアウト・run 取消・dispose・競合（race）時の終端カード表示
// Feishu API は直接呼ばず、sendCard / patchCard / sendFallback をモック関数として注入して検証する。
// UI 文言は中国語: 已过期 = 期限切れ、已取消 = 取消済み、已提交 = 提出済み、正在处理 = 処理中、
// 该问题已过期或已处理 = この質問は期限切れか処理済み、请完整选择有效答案 = 有効な回答をすべて選択してください。

// 【補足】外から resolve / reject できる Promise を作るヘルパー（Java の CompletableFuture に近い）。
// 「カード送信がまだ終わっていない間に別のイベントが起きる」といった競合状態を、テストで順序を制御して再現するために使う。
// `let resolve!:` の `!` は「後で必ず代入される」と TypeScript に伝える確定代入アサーション。
function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, reject, resolve };
}

// 【補足】channel-base が渡すユーザー入力リクエストのコンテキスト（ChannelUserInputRequestContext）を模擬する。
// - respond: 回答を channel-base（最終的にはエージェント）に返す関数。既定で成功（true）を返すモック
// - onSettled: リクエストが別経路で解決（取消・外部回答など）されたときの通知を購読する関数
// - settle(): テストから onSettled の購読者を呼び出し、「外部で解決された」状況を再現する
// 既定値は session-1 / run-1 / owner-1 / チャット oc_1（グループ）、質問は単一選択 1 件。overrides で上書き可能。
function createContext(
  requestId = 'request-1',
  overrides: Partial<ChannelUserInputRequestContext> = {},
) {
  const listeners = new Set<(reason: UserInputSettlementReason) => void>();
  const respond = vi.fn().mockResolvedValue(true);
  const context: ChannelUserInputRequestContext = {
    requestId,
    sessionId: 'session-1',
    runId: 'run-1',
    owner: { kind: 'channel_user', id: 'owner-1' },
    target: {
      channelName: 'feishu',
      chatId: 'oc_1',
      senderId: 'owner-1',
      isGroup: true,
    },
    questions: [
      {
        answerKey: '0',
        header: 'Region',
        question: 'Which region?',
        options: [{ label: 'Beijing', description: 'Use Beijing.' }],
        multiSelect: false,
      },
    ],
    submitOptionId: 'allow-once',
    onSettled(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    respond,
    ...overrides,
  };
  return {
    context,
    respond,
    settle(reason: UserInputSettlementReason) {
      for (const listener of [...listeners]) listener(reason);
    },
  };
}

// 【補足】コントローラーと注入する依存（モック）をまとめて作るテスト用の組み立て関数（harness）。
// - sendCard: カード送信。既定でメッセージ ID 'om_1' を返す
// - patchCard: 既存カードの更新（終端表示への差し替え）。既定で成功
// - sendFallback: カードが使えないときのテキスト送信
// - onError: エラー報告
// timeoutMs は回答期限（既定 270 秒）。
function createHarness(timeoutMs = 270_000) {
  const sendCard = vi.fn().mockResolvedValue('om_1');
  const patchCard = vi.fn().mockResolvedValue(true);
  const sendFallback = vi.fn().mockResolvedValue(undefined);
  const onError = vi.fn();
  const controller = new FeishuQuestionCardController({
    timeoutMs,
    sendCard,
    patchCard,
    sendFallback,
    onError,
  });
  return { controller, onError, patchCard, sendCard, sendFallback };
}

// 【補足】カードの表示（present）に関するテスト群。
describe('FeishuQuestionCardController presentation', () => {
  beforeEach(() => vi.useRealTimers());

  // 【補足】カード送信中（sendCard が未完了）にリクエストが外部で解決された場合、送信完了後に
  // そのカードを「已过期（期限切れ）」に差し替え、回答待ちに戻さないこと。以後のボタン押下は「処理済み」と応答する。
  // 送信前にリクエストを予約（reserved）しておかないと、この競合で古いカードが操作可能なまま残ってしまう。
  it('reserves the request before delivery and does not reactivate it after settlement', async () => {
    const delivery = deferred<string>();
    const { controller, patchCard, sendCard } = createHarness();
    sendCard.mockReturnValue(delivery.promise);
    const { context, settle } = createContext();

    const presenting = controller.present(context);
    settle('resolved_outside_presenter');
    delivery.resolve('om_1');

    await expect(presenting).resolves.toEqual({ kind: 'presented' });
    expect(patchCard).toHaveBeenCalledWith(
      'om_1',
      expect.objectContaining({ schema: '2.0' }),
    );
    expect(JSON.stringify(patchCard.mock.calls[0]?.[1])).toContain('已过期');
    expect(JSON.stringify(patchCard.mock.calls[0]?.[1])).not.toContain(
      '已取消',
    );
    expect(controller.claim(validCancel())).toEqual({
      kind: 'handled',
      response: {
        toast: { type: 'warning', content: '该问题已过期或已处理。' },
      },
    });
  });

  // 【補足】onSettled() に購読を登録したその場で（同期的に）解決通知が来た場合、カードを送らず購読を解除すること。
  // 解除し忘れるとリスナーが残り続ける（メモリリーク）。
  it('unsubscribes when settlement fires during listener registration', async () => {
    const unsubscribe = vi.fn();
    const { controller, patchCard, sendCard } = createHarness();
    const { context } = createContext('request-synchronously-settled', {
      onSettled(listener) {
        listener('cancelled');
        return unsubscribe;
      },
    });

    await expect(controller.present(context)).resolves.toEqual({
      kind: 'presented',
    });

    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(sendCard).not.toHaveBeenCalled();
    expect(patchCard).not.toHaveBeenCalled();
  });

  // 【補足】カード送信がメッセージ ID を返して初めて 'presented'（表示済み）を返すこと。
  it('returns presented only after native delivery provides a message id', async () => {
    const { controller, sendCard } = createHarness();
    const { context } = createContext();

    await expect(controller.present(context)).resolves.toEqual({
      kind: 'presented',
    });
    expect(sendCard).toHaveBeenCalledWith(
      'oc_1',
      expect.objectContaining({ schema: '2.0' }),
    );
  });

  // 【補足】カード送信に失敗したら、質問内容をテキストで送って（「互动问题卡片投递失败」= カード送信失敗）ユーザーに知らせ、
  // リクエストを取消として応答する（エージェントが回答を永遠に待ち続けないように）。'handled' を返し、
  // 同じスコープの予約が解放されて次の質問は普通に表示できることも確認する。
  it('falls back visibly and cancels when native delivery fails', async () => {
    const { controller, onError, sendCard, sendFallback } = createHarness();
    sendCard.mockRejectedValue(new Error('delivery failed'));
    const { context, respond } = createContext();

    await expect(controller.present(context)).resolves.toEqual({
      kind: 'handled',
    });
    expect(sendFallback).toHaveBeenCalledWith(
      'oc_1',
      expect.stringContaining('互动问题卡片投递失败'),
    );
    expect(sendFallback).toHaveBeenCalledWith(
      'oc_1',
      expect.stringContaining('Which region?'),
    );
    expect(respond).toHaveBeenCalledWith({ outcome: { outcome: 'cancelled' } });
    expect(onError).toHaveBeenCalledWith(
      'question card delivery',
      expect.any(Error),
    );

    sendCard.mockResolvedValue('om_retry');
    await expect(
      controller.present(createContext('request-retry').context),
    ).resolves.toEqual({ kind: 'presented' });
  });

  // 【補足】送信が成功扱いでもメッセージ ID が空なら、後でカードを更新できないため失敗と同じ扱いにする。
  it('falls back and cancels when delivery resolves without a message id', async () => {
    const { controller, sendCard, sendFallback } = createHarness();
    sendCard.mockResolvedValue('');
    const { context, respond } = createContext('request-empty-id');

    await expect(controller.present(context)).resolves.toEqual({
      kind: 'handled',
    });
    expect(sendFallback).toHaveBeenCalledWith(
      'oc_1',
      expect.stringContaining('互动问题卡片投递失败'),
    );
    expect(respond).toHaveBeenCalledWith({ outcome: { outcome: 'cancelled' } });
  });

  // 【補足】送信中にリクエストが既に解決済みなら、その後送信が失敗しても代替テキスト送信や取消応答は行わない（二重の後始末を防ぐ）。
  it('keeps a synchronously settled request from falling back on delivery failure', async () => {
    const delivery = deferred<string>();
    const { controller, sendCard, sendFallback } = createHarness();
    sendCard.mockReturnValue(delivery.promise);
    const { context, respond, settle } = createContext('request-sync-settled');

    const presenting = controller.present(context);
    settle('run_cancelled');
    delivery.reject(new Error('delivery failed'));

    await expect(presenting).resolves.toEqual({ kind: 'presented' });
    expect(sendFallback).not.toHaveBeenCalled();
    expect(respond).not.toHaveBeenCalled();
  });

  // 【補足】同じスコープ（セッション × 質問の持ち主）では同時に 1 つの質問しか出せない。1 件目の送信中に来た 2 件目は
  // 'unsupported' を返す（呼び出し側は別の表示方法に回す）。1 件目は送信完了後に通常どおり操作できる。
  it('rejects a second same-scope request while the first delivery is in flight', async () => {
    const delivery = deferred<string>();
    const { controller, sendCard } = createHarness();
    sendCard.mockReturnValue(delivery.promise);
    const first = createContext('first-in-flight');

    const presenting = controller.present(first.context);
    await expect(
      controller.present(createContext('second-in-flight').context),
    ).resolves.toEqual({ kind: 'unsupported' });
    delivery.resolve('om_first');
    await expect(presenting).resolves.toEqual({ kind: 'presented' });

    expect(
      controller.claim(
        validCancel('first-in-flight', { messageId: 'om_first' }),
      ),
    ).toMatchObject({ kind: 'handled', execute: expect.any(Function) });
  });

  // 【補足】1 件目が回答待ちのまま残っている場合も同様に、同じスコープの 2 件目は 'unsupported'。
  it('returns unsupported for a second live request in the same session and owner scope', async () => {
    const { controller } = createHarness();
    const first = createContext();
    const second = createContext('request-2');

    await expect(controller.present(first.context)).resolves.toEqual({
      kind: 'presented',
    });
    await expect(controller.present(second.context)).resolves.toEqual({
      kind: 'unsupported',
    });
  });

  // 【補足】同じセッション・同じグループチャットでも、質問の持ち主（owner）が異なればスコープは別なので、両方表示・操作できる。
  it('keeps concurrent owners in one shared session and chat independent', async () => {
    const { controller, sendCard } = createHarness();
    sendCard.mockResolvedValueOnce('om_one').mockResolvedValueOnce('om_two');
    const first = createContext('request-shared-1');
    const second = createContext('request-shared-2', {
      owner: { kind: 'channel_user', id: 'owner-2' },
      target: {
        channelName: 'feishu',
        chatId: 'oc_1',
        senderId: 'owner-2',
        isGroup: true,
      },
    });

    await expect(controller.present(first.context)).resolves.toEqual({
      kind: 'presented',
    });
    await expect(controller.present(second.context)).resolves.toEqual({
      kind: 'presented',
    });
    expect(
      controller.claim(
        validCancel('request-shared-1', { messageId: 'om_one' }),
      ),
    ).toMatchObject({ kind: 'handled', execute: expect.any(Function) });
    expect(
      controller.claim(
        validCancel('request-shared-2', {
          operatorId: 'owner-2',
          messageId: 'om_two',
        }),
      ),
    ).toMatchObject({ kind: 'handled', execute: expect.any(Function) });
  });

  // 【補足】表示後に 'cancelled' で解決されたら、カードを「已过期」ではなく「已取消」に更新すること（理由に応じた表示）。
  it('projects 已取消 when a delivered question settles as cancelled', async () => {
    const { controller, patchCard } = createHarness();
    const { context, settle } = createContext('request-settle-cancelled');
    await controller.present(context);

    settle('cancelled');
    await vi.waitFor(() => expect(patchCard).toHaveBeenCalledOnce());

    const card = JSON.stringify(patchCard.mock.calls[0]?.[1]);
    expect(card).toContain('已取消');
    expect(card).not.toContain('已过期');
  });
});

// 【補足】ボタン押下時のコールバック処理のテスト群。claim() は 2 段階になっている:
//   1. claim(): Feishu のコールバックに同期的に返す応答（トースト表示 + 差し替え後のカード）と execute 関数を返す
//   2. execute(): その後で非同期に context.respond() を呼び、エージェントに回答を渡す
// Feishu はコールバックに短時間で応答する必要があるため、時間のかかる処理を execute に分けている。
describe('FeishuQuestionCardController callbacks', () => {
  // 【補足】正しい持ち主の送信: claim 時点では「正在处理...（処理中）」カードとトーストを返すだけで respond はまだ呼ばない。
  // claim 済みのリクエストへの 2 回目の操作は「処理済み」になる。execute で respond が呼ばれ（複数選択は「, 」区切り）、
  // カードは「已提交」に更新される。その後スコープが解放され、次の質問を表示できる。
  it('claims a valid owner submit synchronously and responds only from execute', async () => {
    const { controller, patchCard, sendFallback } = createHarness();
    const { context, respond } = createContext('request-submit', {
      questions: [
        {
          answerKey: '0',
          header: 'Region',
          question: 'Which region?',
          options: [{ label: 'Beijing', description: 'Use Beijing.' }],
          multiSelect: false,
        },
        {
          answerKey: '1',
          header: 'Sources',
          question: 'Which sources?',
          options: [
            { label: 'Logs', description: 'Use logs.' },
            { label: 'Metrics', description: 'Use metrics.' },
          ],
          multiSelect: true,
        },
      ],
    });
    await controller.present(context);

    const claimed = controller.claim(
      submit('request-submit', { '0': 'Beijing', '1': ['Logs', 'Metrics'] }),
    );
    expect(claimed).toMatchObject({
      kind: 'handled',
      response: {
        toast: { type: 'success', content: '答案已提交，正在处理。' },
        card: {
          type: 'raw',
          data: expect.objectContaining({ schema: '2.0' }),
        },
      },
    });
    expect(JSON.stringify(claimed)).toContain('正在处理...');
    expect(JSON.stringify(claimed)).toContain('Beijing');
    expect(JSON.stringify(claimed)).toContain('Logs, Metrics');
    expect(respond).not.toHaveBeenCalled();
    expect(controller.claim(validCancel('request-submit'))).toEqual({
      kind: 'handled',
      response: {
        toast: { type: 'warning', content: '该问题已过期或已处理。' },
      },
    });

    if (claimed.kind !== 'handled' || !claimed.execute) {
      throw new Error('Expected claimed callback execution');
    }
    await claimed.execute();

    expect(respond).toHaveBeenCalledWith({
      outcome: { outcome: 'selected', optionId: 'allow-once' },
      answers: { '0': 'Beijing', '1': 'Logs, Metrics' },
    });
    expect(patchCard).toHaveBeenCalledWith(
      'om_1',
      expect.objectContaining({ schema: '2.0' }),
    );
    expect(JSON.stringify(patchCard.mock.calls.at(-1)?.[1])).toContain(
      'Logs, Metrics',
    );
    expect(JSON.stringify(patchCard.mock.calls.at(-1)?.[1])).toContain(
      '已提交',
    );
    expect(sendFallback).not.toHaveBeenCalled();

    await expect(
      controller.present(createContext('request-after-submit').context),
    ).resolves.toEqual({ kind: 'presented' });
  });

  // 【補足】正しい持ち主の取消: claim 応答に「已取消」の終端カードを含めて返し、execute で取消を respond する。
  // 終端カードはコールバック応答で既に届いているので、patchCard は呼ばない（失敗する設定にしてもフォールバック不要）。
  it('claims a valid owner cancellation and responds from execute', async () => {
    const { controller, patchCard, sendFallback } = createHarness();
    patchCard.mockResolvedValue(false);
    const { context, respond } = createContext('request-cancel');
    await controller.present(context);

    const claimed = controller.claim(validCancel('request-cancel'));
    expect(claimed).toMatchObject({
      kind: 'handled',
      response: {
        toast: { type: 'info', content: '已取消。' },
        card: {
          type: 'raw',
          data: expect.objectContaining({ schema: '2.0' }),
        },
      },
    });
    expect(JSON.stringify(claimed)).toContain('**已取消**');
    expect(respond).not.toHaveBeenCalled();
    if (claimed.kind !== 'handled' || !claimed.execute) {
      throw new Error('Expected claimed callback execution');
    }
    await claimed.execute();

    expect(respond).toHaveBeenCalledWith({ outcome: { outcome: 'cancelled' } });
    // The terminal card already went out in the claim callback response: no
    // redundant PATCH, and no fallback even if patching would fail.
    //
    // 日本語
    // 終端カードは claim のコールバック応答で既に送られている: 余計な PATCH（カード更新）はせず、
    // パッチが失敗する設定でも代替テキストは送らない。
    expect(patchCard).not.toHaveBeenCalled();
    expect(sendFallback).not.toHaveBeenCalled();
    await expect(
      controller.present(createContext('request-after-cancel').context),
    ).resolves.toEqual({ kind: 'presented' });
  });

  // 【補足】カード送信時点のチャット ID を記録して照合に使うこと。後から context.target.chatId が変わっても影響を受けない。
  it('correlates callbacks with the chat id captured at delivery time', async () => {
    const { controller } = createHarness();
    const { context } = createContext('request-captured-chat');
    await controller.present(context);
    context.target.chatId = 'oc_changed';

    expect(
      controller.claim(validCancel('request-captured-chat')),
    ).toMatchObject({
      kind: 'handled',
      execute: expect.any(Function),
    });
  });

  // 【補足】カード更新に失敗して代替テキストを送る場合も、送信時に記録したチャット ID（oc_1）宛てに送ること。
  it('projects the terminal fallback to the chat id captured at delivery time', async () => {
    const { controller, patchCard, sendFallback } = createHarness();
    patchCard.mockResolvedValue(false);
    const { context } = createContext('request-captured-fallback');
    await controller.present(context);
    context.target.chatId = 'oc_changed';

    const claimed = controller.claim(
      submit('request-captured-fallback', { '0': 'Beijing' }),
    );
    if (claimed.kind !== 'handled' || !claimed.execute) {
      throw new Error('Expected claimed callback execution');
    }
    await claimed.execute();

    expect(sendFallback).toHaveBeenCalledWith(
      'oc_1',
      expect.stringContaining('已提交'),
    );
  });

  // 【補足】なりすまし・誤操作の拒否（fail closed = 判断できないときは安全側で拒否）。操作者が無い／持ち主以外、
  // チャット ID やメッセージ ID が無い／異なるコールバックは「処理済み」とだけ応答し、リクエストを claim しない。
  // グループチャットでは他のメンバーもボタンを押せるため、持ち主以外の回答でエージェントが動くのを防ぐ必要がある。
  // 拒否後も、正しい持ち主の操作は受け付けられることを最後に確認する。
  it.each([
    ['missing operator', validCancel('request-1', { operatorId: undefined })],
    [
      'foreign operator',
      validCancel('request-1', { operatorId: 'other-user' }),
    ],
    ['missing chat', validCancel('request-1', { chatId: undefined })],
    ['wrong chat', validCancel('request-1', { chatId: 'oc_other' })],
    ['missing message', validCancel('request-1', { messageId: undefined })],
    ['wrong message', validCancel('request-1', { messageId: 'om_other' })],
    [
      'submit with missing operator',
      submit('request-1', { '0': 'Beijing' }, { operatorId: undefined }),
    ],
    [
      'submit with foreign operator',
      submit('request-1', { '0': 'Beijing' }, { operatorId: 'other-user' }),
    ],
    [
      'submit from wrong chat',
      submit('request-1', { '0': 'Beijing' }, { chatId: 'oc_other' }),
    ],
    [
      'submit with wrong message',
      submit('request-1', { '0': 'Beijing' }, { messageId: 'om_other' }),
    ],
  ])(
    'fails closed for %s without claiming the request',
    async (_name, data) => {
      const { controller, patchCard } = createHarness();
      const { context, respond } = createContext();
      await controller.present(context);

      expect(controller.claim(data)).toEqual({
        kind: 'handled',
        response: {
          toast: { type: 'warning', content: '该问题已过期或已处理。' },
        },
      });
      expect(patchCard).not.toHaveBeenCalled();
      expect(respond).not.toHaveBeenCalled();
      const claimed = controller.claim(validCancel());
      expect(claimed).toMatchObject({
        kind: 'handled',
        execute: expect.any(Function),
      });
    },
  );

  // 【補足】フォームの値が不正（選択肢に無い値）なら警告トーストを返すだけで、回答待ちのまま保つ。後で正しく送信し直せる。
  it('keeps a malformed form pending for a later valid owner submission', async () => {
    const { controller, patchCard } = createHarness();
    const { context } = createContext();
    await controller.present(context);

    expect(controller.claim(submit('request-1', { '0': 'Unknown' }))).toEqual({
      kind: 'handled',
      response: {
        toast: { type: 'warning', content: '请完整选择有效答案。' },
      },
    });
    expect(patchCard).not.toHaveBeenCalled();
    expect(
      controller.claim(submit('request-1', { '0': 'Beijing' })),
    ).toMatchObject({
      kind: 'handled',
      execute: expect.any(Function),
    });
  });

  // 【補足】知らない requestId の質問カード操作でも 'handled' として期限切れのトーストを返す（他の処理に回さない）。
  it('returns an expiry acknowledgement for an unknown explicit Ask action', () => {
    const { controller } = createHarness();

    expect(controller.claim(validCancel('unknown'))).toMatchObject({
      kind: 'handled',
      response: { toast: expect.any(Object) },
    });
  });

  // 【補足】取消の respond が失敗（false を返す / 例外）しても、既に届けた「已取消」カードを「已过期」に書き換えたり
  // 代替テキストを出したりしないこと。エラーは onError に報告し、リクエストは閉じたまま、スコープは解放する。
  it.each([
    ['returns false', vi.fn().mockResolvedValue(false)],
    ['throws', vi.fn().mockRejectedValue(new Error('response failed'))],
  ])(
    'keeps the callback-delivered cancel card when the responder %s',
    async (_name, respond) => {
      const { controller, onError, patchCard } = createHarness();
      const { context } = createContext('request-failed', { respond });
      await controller.present(context);
      const claimed = controller.claim(validCancel('request-failed'));
      if (claimed.kind !== 'handled' || !claimed.execute) {
        throw new Error('Expected claimed callback execution');
      }

      await claimed.execute();

      expect(onError).toHaveBeenCalledWith(
        'question response',
        expect.any(Error),
      );
      // The cancel card was delivered by the callback response; a rejected
      // responder must not flip it to 已过期 or post a fallback beside it.
      //
      // 日本語
      // 取消カードはコールバック応答で届けた。respond が拒否されても、それを「已过期」に変えたり、
      // 横に代替テキストを投稿したりしてはならない。
      expect(patchCard).not.toHaveBeenCalled();
      expect(controller.claim(validCancel('request-failed'))).toEqual({
        kind: 'handled',
        response: {
          toast: { type: 'warning', content: '该问题已过期或已处理。' },
        },
      });
      // The failed respond must still release the session+owner scope.
      // respond が失敗しても、セッション × 持ち主のスコープは解放しなければならない（次の質問を出せるように）。
      await expect(
        controller.present(createContext('request-after-reject').context),
      ).resolves.toEqual({ kind: 'presented' });
    },
  );

  // 【補足】送信の respond が受け付けられなかった（false / 例外）場合、カードを「已过期」で終了させること。
  // 「已提交」と表示するとユーザーは回答が届いたと誤解するため。リクエストは閉じ、スコープは解放する。
  it.each([
    ['returns false', vi.fn().mockResolvedValue(false)],
    ['throws', vi.fn().mockRejectedValue(new Error('response failed'))],
  ])(
    'terminalizes an unaccepted submission as expired when the responder %s',
    async (_name, respond) => {
      const { controller, onError, patchCard } = createHarness();
      const { context } = createContext('request-submit-failed', { respond });
      await controller.present(context);
      const claimed = controller.claim(
        submit('request-submit-failed', { '0': 'Beijing' }),
      );
      if (claimed.kind !== 'handled' || !claimed.execute) {
        throw new Error('Expected claimed callback execution');
      }

      await claimed.execute();

      expect(onError).toHaveBeenCalledWith(
        'question response',
        expect.any(Error),
      );
      expect(patchCard).toHaveBeenCalledOnce();
      expect(JSON.stringify(patchCard.mock.calls[0]?.[1])).toContain('已过期');
      // The request stays closed and the session+owner scope is released.
      // リクエストは閉じたままで、セッション × 持ち主のスコープは解放される。
      expect(
        controller.claim(submit('request-submit-failed', { '0': 'Beijing' })),
      ).toEqual({
        kind: 'handled',
        response: {
          toast: { type: 'warning', content: '该问题已过期或已处理。' },
        },
      });
      await expect(
        controller.present(
          createContext('request-after-submit-failure').context,
        ),
      ).resolves.toEqual({ kind: 'presented' });
    },
  );

  // 【補足】上のケースでカード更新もできなかったら、「已过期」と質問内容をテキストで送る。
  it('falls back to text when an unaccepted submission cannot patch the card', async () => {
    const { controller, patchCard, sendFallback } = createHarness();
    patchCard.mockResolvedValue(false);
    const respond = vi.fn().mockResolvedValue(false);
    const { context } = createContext('request-submit-expiry', { respond });
    await controller.present(context);
    const claimed = controller.claim(
      submit('request-submit-expiry', { '0': 'Beijing' }),
    );
    if (claimed.kind !== 'handled' || !claimed.execute) {
      throw new Error('Expected claimed callback execution');
    }

    await claimed.execute();

    expect(sendFallback).toHaveBeenCalledWith(
      'oc_1',
      expect.stringContaining('已过期'),
    );
    expect(sendFallback).toHaveBeenCalledWith(
      'oc_1',
      expect.stringContaining('Region: Which region?'),
    );
  });

  // 【補足】回答が受け付けられた後にカード更新（「已提交」への差し替え）が失敗しても、リクエストを回答待ちに戻さないこと。
  // 代わりに「已提交」と回答内容をテキストで送り、エラーを onError に報告する。
  it('does not reopen an accepted response when its terminal patch fails', async () => {
    const { controller, onError, patchCard, sendFallback } = createHarness();
    patchCard.mockResolvedValue(false);
    const { context, respond } = createContext('request-patch');
    await controller.present(context);
    const claimed = controller.claim(
      submit('request-patch', { '0': 'Beijing' }),
    );
    if (claimed.kind !== 'handled' || !claimed.execute) {
      throw new Error('Expected claimed callback execution');
    }

    await claimed.execute();

    expect(respond).toHaveBeenCalledWith({
      outcome: { outcome: 'selected', optionId: 'allow-once' },
      answers: { '0': 'Beijing' },
    });
    expect(onError).toHaveBeenCalledWith(
      'question card finalization',
      expect.any(Error),
    );
    expect(sendFallback).toHaveBeenCalledWith(
      'oc_1',
      expect.stringContaining('已提交'),
    );
    expect(sendFallback).toHaveBeenCalledWith(
      'oc_1',
      expect.stringContaining('Region: Beijing'),
    );
    expect(controller.claim(validCancel('request-patch'))).toEqual({
      kind: 'handled',
      response: {
        toast: { type: 'warning', content: '该问题已过期或已处理。' },
      },
    });
  });

  // 【補足】run の取消（cancelRun）による終端カード更新が例外で失敗した場合も、「已取消」をテキストで知らせる。
  it('falls back to text when the terminal patch rejects', async () => {
    const { controller, onError, patchCard, sendFallback } = createHarness();
    patchCard.mockRejectedValue(new Error('patch failed'));
    const { context, respond } = createContext('request-patch-reject');
    await controller.present(context);

    controller.cancelRun('run-1');
    await vi.waitFor(() => expect(sendFallback).toHaveBeenCalledOnce());

    expect(onError).toHaveBeenCalledWith(
      'question card finalization',
      expect.any(Error),
    );
    expect(sendFallback).toHaveBeenCalledWith(
      'oc_1',
      expect.stringContaining('已取消'),
    );
    expect(respond).not.toHaveBeenCalled();
  });

  // 【補足】カード更新も代替テキスト送信も失敗した場合、両方を onError に報告し、Promise の拒否を外に漏らさない
  // （unhandled rejection でプロセスが落ちたり警告が出たりしないように）。
  it('contains a rejected terminal fallback without leaking a rejection', async () => {
    const { controller, onError, patchCard, sendFallback } = createHarness();
    patchCard.mockResolvedValue(false);
    sendFallback.mockRejectedValue(new Error('fallback failed'));
    const { context } = createContext('request-fallback-reject');
    await controller.present(context);

    controller.cancelRun('run-1');
    await vi.waitFor(() => {
      expect(onError).toHaveBeenCalledWith(
        'question terminal fallback delivery',
        expect.any(Error),
      );
    });
    expect(onError).toHaveBeenCalledWith(
      'question card finalization',
      expect.any(Error),
    );
  });

  // 【補足】送信後のカード更新失敗時の代替テキストに、回答内容（Region: Beijing）が含まれること。
  it('includes submitted answers in the patch-failure fallback', async () => {
    const { controller, patchCard, sendFallback } = createHarness();
    patchCard.mockResolvedValue(false);
    const { context, respond } = createContext('request-answer-fallback');
    await controller.present(context);
    const claimed = controller.claim(
      submit('request-answer-fallback', { '0': 'Beijing' }),
    );
    if (claimed.kind !== 'handled' || !claimed.execute) {
      throw new Error('Expected claimed callback execution');
    }

    await claimed.execute();

    expect(respond).toHaveBeenCalledWith({
      outcome: { outcome: 'selected', optionId: 'allow-once' },
      answers: { '0': 'Beijing' },
    });
    expect(sendFallback).toHaveBeenCalledWith(
      'oc_1',
      expect.stringContaining('已提交'),
    );
    expect(sendFallback).toHaveBeenCalledWith(
      'oc_1',
      expect.stringContaining('Region: Beijing'),
    );
  });

  // 【補足】取消の respond が false を返しても、エラー報告だけしてリクエストは閉じたまま、スコープは解放すること。
  it('reports a rejected responder without reopening the request', async () => {
    const { controller, onError } = createHarness();
    const respond = vi.fn().mockResolvedValue(false);
    const { context } = createContext('request-rejected', { respond });
    await controller.present(context);
    const claimed = controller.claim(validCancel('request-rejected'));
    if (claimed.kind !== 'handled' || !claimed.execute) {
      throw new Error('Expected claimed callback execution');
    }

    await claimed.execute();

    expect(onError).toHaveBeenCalledWith(
      'question response',
      expect.any(Error),
    );
    expect(controller.claim(validCancel('request-rejected'))).toEqual({
      kind: 'handled',
      response: {
        toast: { type: 'warning', content: '该问题已过期或已处理。' },
      },
    });
    // The failed respond must still release the session+owner scope.
    // respond が失敗しても、セッション × 持ち主のスコープは解放しなければならない（次の質問を出せるように）。
    await expect(
      controller.present(createContext('request-after-reject').context),
    ).resolves.toEqual({ kind: 'presented' });
  });

  // 【補足】異なるセッション・持ち主・チャットの 3 件を同時に表示し、それぞれを claim できること。
  // また、ある claim の execute が他のリクエストに影響しない（自分の respond だけを呼ぶ）ことを確認する。
  it('keeps concurrent sessions and owners independent', async () => {
    const { controller, sendCard } = createHarness();
    sendCard
      .mockResolvedValueOnce('om_one')
      .mockResolvedValueOnce('om_two')
      .mockResolvedValueOnce('om_three');
    const first = createContext('request-one');
    const second = createContext('request-two', {
      runId: 'run-2',
      owner: { kind: 'channel_user', id: 'owner-2' },
      target: {
        channelName: 'feishu',
        chatId: 'oc_2',
        senderId: 'owner-2',
        isGroup: true,
      },
    });
    const third = createContext('request-three', {
      runId: 'run-3',
      sessionId: 'session-2',
      target: {
        channelName: 'feishu',
        chatId: 'oc_3',
        senderId: 'owner-1',
        isGroup: true,
      },
    });
    await controller.present(first.context);
    await controller.present(second.context);
    await controller.present(third.context);

    const firstClaimed = controller.claim(
      validCancel('request-one', { messageId: 'om_one' }),
    );
    const secondClaimed = controller.claim(
      validCancel('request-two', {
        operatorId: 'owner-2',
        chatId: 'oc_2',
        messageId: 'om_two',
      }),
    );
    const thirdClaimed = controller.claim(
      validCancel('request-three', {
        chatId: 'oc_3',
        messageId: 'om_three',
      }),
    );
    expect(firstClaimed).toMatchObject({
      kind: 'handled',
      execute: expect.any(Function),
    });
    expect(secondClaimed).toMatchObject({
      kind: 'handled',
      execute: expect.any(Function),
    });
    expect(thirdClaimed).toMatchObject({
      kind: 'handled',
      execute: expect.any(Function),
    });

    // Executing one claimed callback must settle only its own request.
    // claim 済みコールバックを 1 つ実行しても、解決されるのはそのリクエストだけでなければならない。
    if (thirdClaimed.kind !== 'handled' || !thirdClaimed.execute) {
      throw new Error('Expected claimed callback execution');
    }
    await thirdClaimed.execute();
    expect(third.respond).toHaveBeenCalledWith({
      outcome: { outcome: 'cancelled' },
    });
    expect(first.respond).not.toHaveBeenCalled();
    expect(second.respond).not.toHaveBeenCalled();

    // A sibling claim must still settle its own request afterwards.
    // その後でも、兄弟の claim は自分のリクエストを解決できなければならない。
    if (firstClaimed.kind !== 'handled' || !firstClaimed.execute) {
      throw new Error('Expected claimed callback execution');
    }
    await firstClaimed.execute();
    expect(first.respond).toHaveBeenCalledWith({
      outcome: { outcome: 'cancelled' },
    });
    expect(second.respond).not.toHaveBeenCalled();
  });
});

// 【補足】終了処理（タイムアウト・run 取消・dispose）と、非同期処理が交錯する競合状態のテスト群。
// 「どのカード表示が最終的に残るか」「respond が二重に呼ばれないか」「内部の Map にゴミが残らないか」を確認する。
describe('FeishuQuestionCardController terminal cleanup', () => {
  beforeEach(() => vi.useRealTimers());

  // 【補足】回答期限（270 秒）が来たら、まずカードを「已过期」に更新し（patch）、その後で取消を respond すること（順序も検証）。
  // 内部の byRequest（requestId → レコード）と activeByScope（スコープ → 有効なリクエスト）が空になることも、
  // private フィールドに型キャストでアクセスして確認する（メモリリークの防止）。
  it('expires locally before cancelling the original request', async () => {
    vi.useFakeTimers();
    const events: string[] = [];
    const { controller, patchCard, sendFallback } = createHarness(270_000);
    patchCard.mockImplementation(async () => {
      events.push('patch');
      return true;
    });
    const respond = vi.fn().mockImplementation(async () => {
      events.push('respond');
      return true;
    });
    const { context } = createContext('request-timeout', { respond });
    await controller.present(context);

    await vi.advanceTimersByTimeAsync(270_000);

    expect(events).toEqual(['patch', 'respond']);
    expect(JSON.stringify(patchCard.mock.calls[0]?.[1])).toContain('已过期');
    expect(sendFallback).not.toHaveBeenCalled();
    expect(respond).toHaveBeenCalledWith({ outcome: { outcome: 'cancelled' } });
    expect(controller.claim(validCancel('request-timeout'))).toEqual({
      kind: 'handled',
      response: {
        toast: { type: 'warning', content: '该问题已过期或已处理。' },
      },
    });
    expect(
      (controller as unknown as { byRequest: Map<string, unknown> }).byRequest
        .size,
    ).toBe(0);
    expect(
      (controller as unknown as { activeByScope: Map<string, unknown> })
        .activeByScope.size,
    ).toBe(0);
  });

  // 【補足】不正なフォーム送信で警告を返した後も、期限タイマーは止まらず、期限が来れば期限切れ処理されること。
  it('keeps the expiry timer alive after a malformed-form rejection', async () => {
    vi.useFakeTimers();
    try {
      const respond = vi.fn().mockResolvedValue(true);
      const { controller, patchCard } = createHarness(270_000);
      const { context } = createContext('request-malformed-expiry', {
        respond,
      });
      await controller.present(context);

      expect(
        controller.claim(
          submit('request-malformed-expiry', { '0': 'Unknown' }),
        ),
      ).toEqual({
        kind: 'handled',
        response: {
          toast: { type: 'warning', content: '请完整选择有效答案。' },
        },
      });

      await vi.advanceTimersByTimeAsync(270_000);

      expect(JSON.stringify(patchCard.mock.calls[0]?.[1])).toContain('已过期');
      expect(respond).toHaveBeenCalledWith({
        outcome: { outcome: 'cancelled' },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】cancelRun('run-1') は run-1 に属するすべての質問を「已取消」にし、別の run（run-2）の質問は残すこと。
  // 2 回呼んでもカード更新は 1 件につき 1 回だけ（冪等性 = idempotency）。
  it('cancels every live request for a run exactly once', async () => {
    const { controller, patchCard, sendCard } = createHarness();
    sendCard
      .mockResolvedValueOnce('om_one')
      .mockResolvedValueOnce('om_two')
      .mockResolvedValueOnce('om_three');
    const first = createContext('request-run-one');
    const second = createContext('request-run-two', {
      sessionId: 'session-2',
      owner: { kind: 'channel_user', id: 'owner-2' },
      target: {
        channelName: 'feishu',
        chatId: 'oc_2',
        senderId: 'owner-2',
        isGroup: true,
      },
    });
    const otherRun = createContext('request-run-other', {
      runId: 'run-2',
      sessionId: 'session-3',
      owner: { kind: 'channel_user', id: 'owner-3' },
      target: {
        channelName: 'feishu',
        chatId: 'oc_3',
        senderId: 'owner-3',
        isGroup: true,
      },
    });
    await controller.present(first.context);
    await controller.present(second.context);
    await controller.present(otherRun.context);

    controller.cancelRun('run-1');
    await vi.waitFor(() => expect(patchCard).toHaveBeenCalledTimes(2));
    controller.cancelRun('run-1');
    await Promise.resolve();
    await Promise.resolve();

    expect(patchCard).toHaveBeenCalledTimes(2);
    expect(patchCard).toHaveBeenCalledWith(
      'om_one',
      expect.objectContaining({ schema: '2.0' }),
    );
    expect(patchCard).toHaveBeenCalledWith(
      'om_two',
      expect.objectContaining({ schema: '2.0' }),
    );
    expect(JSON.stringify(patchCard.mock.calls[0]?.[1])).toContain('已取消');
    expect(JSON.stringify(patchCard.mock.calls[1]?.[1])).toContain('已取消');
    expect(
      controller.claim(
        validCancel('request-run-other', {
          operatorId: 'owner-3',
          chatId: 'oc_3',
          messageId: 'om_three',
        }),
      ),
    ).toMatchObject({ kind: 'handled', execute: expect.any(Function) });
    expect(
      controller.claim(validCancel('request-run-one', { messageId: 'om_one' })),
    ).toEqual({
      kind: 'handled',
      response: {
        toast: { type: 'warning', content: '该问题已过期或已处理。' },
      },
    });
    expect(
      controller.claim(
        validCancel('request-run-two', {
          operatorId: 'owner-2',
          chatId: 'oc_2',
          messageId: 'om_two',
        }),
      ),
    ).toEqual({
      kind: 'handled',
      response: {
        toast: { type: 'warning', content: '该问题已过期或已处理。' },
      },
    });
  });

  // 【補足】dispose()（チャネル切断時）は残っている質問のカードを期限切れにし、その後の解決通知やボタン操作は無視すること。
  it('disposes live records and ignores settlement or callbacks afterwards', async () => {
    const { controller, patchCard } = createHarness();
    const { context, settle, respond } = createContext('request-dispose');
    await controller.present(context);

    controller.dispose();
    await vi.waitFor(() => expect(patchCard).toHaveBeenCalledTimes(1));
    settle('cancelled');

    expect(patchCard).toHaveBeenCalledTimes(1);
    expect(respond).not.toHaveBeenCalled();
    expect(controller.claim(validCancel('request-dispose'))).toEqual({
      kind: 'handled',
      response: {
        toast: { type: 'warning', content: '该问题已过期或已处理。' },
      },
    });
  });

  // 【補足】カード送信中に run が取消された場合、送信完了後に「已取消」へ更新し、操作可能に戻さないこと。
  it('patches a terminal card after late delivery without reactivating it', async () => {
    const delivery = deferred<string>();
    const { controller, patchCard, sendCard } = createHarness();
    sendCard.mockReturnValue(delivery.promise);
    const { context, respond } = createContext('request-late');

    const presenting = controller.present(context);
    controller.cancelRun('run-1');
    delivery.resolve('om_late');

    await expect(presenting).resolves.toEqual({ kind: 'presented' });
    expect(patchCard).toHaveBeenCalledWith(
      'om_late',
      expect.objectContaining({ schema: '2.0' }),
    );
    expect(JSON.stringify(patchCard.mock.calls[0]?.[1])).toContain('已取消');
    expect(respond).not.toHaveBeenCalled();
    expect(
      controller.claim(validCancel('request-late', { messageId: 'om_late' })),
    ).toEqual({
      kind: 'handled',
      response: {
        toast: { type: 'warning', content: '该问题已过期或已处理。' },
      },
    });
  });

  // 【補足】カード送信中に dispose された場合も同様に、送信完了後に「已过期」へ更新する。
  it('patches a terminal card when delivery lands across disposal', async () => {
    const delivery = deferred<string>();
    const { controller, patchCard, sendCard } = createHarness();
    sendCard.mockReturnValue(delivery.promise);
    const { context, respond } = createContext('request-dispose-late');

    const presenting = controller.present(context);
    controller.dispose();
    delivery.resolve('om_late');

    await expect(presenting).resolves.toEqual({ kind: 'presented' });
    expect(patchCard).toHaveBeenCalledWith(
      'om_late',
      expect.objectContaining({ schema: '2.0' }),
    );
    expect(JSON.stringify(patchCard.mock.calls[0]?.[1])).toContain('已过期');
    expect(respond).not.toHaveBeenCalled();
    expect(
      controller.claim(
        validCancel('request-dispose-late', { messageId: 'om_late' }),
      ),
    ).toEqual({
      kind: 'handled',
      response: {
        toast: { type: 'warning', content: '该问题已过期或已处理。' },
      },
    });
  });

  // 【補足】claim 後・execute 前に dispose されたら、execute しても respond しない。カードも再更新しない。
  it('ignores a claimed callback execution after disposal', async () => {
    const { controller, patchCard } = createHarness();
    const { context, respond } = createContext('request-claimed-dispose');
    await controller.present(context);
    const claimed = controller.claim(validCancel('request-claimed-dispose'));
    if (claimed.kind !== 'handled' || !claimed.execute) {
      throw new Error('Expected claimed callback execution');
    }

    controller.dispose();
    await Promise.resolve();
    await claimed.execute();

    expect(respond).not.toHaveBeenCalled();
    // The callback response already delivered the terminal cancel card; the
    // dispose-time expiry terminalization must not re-patch it.
    //
    // 日本語
    // コールバック応答で既に終端の取消カードを届けている。dispose 時の期限切れによる終了処理で、それを再パッチしてはならない。
    expect(patchCard).not.toHaveBeenCalled();
  });

  // 【補足】claim 後・execute 前にリクエストが外部で解決（run 取消）された場合も、execute では respond もカード更新もしない。
  it('terminalizes a claimed callback settled before execute starts', async () => {
    const { controller, patchCard } = createHarness();
    const { context, respond, settle } = createContext(
      'request-claimed-settled',
    );
    await controller.present(context);
    const claimed = controller.claim(validCancel('request-claimed-settled'));
    if (claimed.kind !== 'handled' || !claimed.execute) {
      throw new Error('Expected claimed callback execution');
    }

    settle('run_cancelled');
    await Promise.resolve();
    await claimed.execute();

    expect(respond).not.toHaveBeenCalled();
    // The callback response already delivered the terminal card; settlement
    // and the late execute must not re-patch it.
    //
    // 日本語
    // コールバック応答で既に終端カードを届けている。解決通知や遅れて来た execute で、それを再パッチしてはならない。
    expect(patchCard).not.toHaveBeenCalled();
  });

  // 【補足】自分の respond によって channel-base がリクエストを解決すると、その解決通知（エコー）が onSettled 経由で
  // 戻ってくる。これを「外部で解決された」と誤解して期限切れ表示にしないこと。respond 完了後に「已提交」になる。
  // （responding フラグでエコーを吸収している）
  it('absorbs the settlement echo of an in-flight accepted response', async () => {
    const response = deferred<boolean>();
    const respond = vi.fn().mockReturnValue(response.promise);
    const { controller, patchCard } = createHarness();
    const { context, settle } = createContext('request-echo', { respond });
    await controller.present(context);
    const claimed = controller.claim(
      submit('request-echo', { '0': 'Beijing' }),
    );
    if (claimed.kind !== 'handled' || !claimed.execute) {
      throw new Error('Expected claimed callback execution');
    }

    const executing = claimed.execute();
    await vi.waitFor(() => expect(respond).toHaveBeenCalledOnce());

    // ChannelBase settles the request in the same turn that accepts the
    // controller's own response; the echo must not terminalize the record.
    //
    // 日本語
    // ChannelBase は、コントローラー自身の応答を受け付けたのと同じターンでリクエストを解決する。
    // そのエコー（跳ね返りの通知）でレコードを終了させてはならない。
    settle('resolved_outside_presenter');
    await Promise.resolve();
    await Promise.resolve();

    expect(patchCard).not.toHaveBeenCalled();
    expect(
      (controller as unknown as { byRequest: Map<string, unknown> }).byRequest
        .size,
    ).toBe(1);

    response.resolve(true);
    await executing;

    expect(patchCard).toHaveBeenCalledOnce();
    expect(JSON.stringify(patchCard.mock.calls[0]?.[1])).toContain('已提交');
  });

  // 【補足】respond 実行中に run が取消され「已取消」更新が始まっても、respond が受け付けられたら最終表示は「已提交」にすること。
  // カード更新は Promise チェーンで直列化されるので、「已取消」更新の完了を待ってから「已提交」更新が走る（順序が逆転しない）。
  it('lets an accepted in-flight submission override run cancellation', async () => {
    const response = deferred<boolean>();
    const cancelledPatch = deferred<boolean>();
    const respond = vi.fn().mockReturnValue(response.promise);
    const { controller, patchCard } = createHarness();
    patchCard
      .mockReturnValueOnce(cancelledPatch.promise)
      .mockResolvedValueOnce(true);
    const { context } = createContext('request-in-flight', { respond });
    await controller.present(context);
    const claimed = controller.claim(
      submit('request-in-flight', { '0': 'Beijing' }),
    );
    if (claimed.kind !== 'handled' || !claimed.execute) {
      throw new Error('Expected claimed callback execution');
    }

    const executing = claimed.execute();
    await vi.waitFor(() => expect(respond).toHaveBeenCalledOnce());
    controller.cancelRun('run-1');
    await vi.waitFor(() => expect(patchCard).toHaveBeenCalledOnce());
    response.resolve(true);
    await Promise.resolve();
    expect(patchCard).toHaveBeenCalledTimes(1);
    cancelledPatch.resolve(true);
    await executing;

    expect(patchCard).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(patchCard.mock.calls.at(-1)?.[1])).toContain(
      '已提交',
    );
  });

  // 【補足】逆に、run 取消のせいで respond が受け付けられなかった（false）場合は「已取消」表示をそのまま保つ。
  it('keeps the run-cancelled label when an in-flight response settles not-accepted', async () => {
    const response = deferred<boolean>();
    const respond = vi.fn().mockReturnValue(response.promise);
    const { controller, onError, patchCard } = createHarness();
    const { context } = createContext('request-race-expiry', { respond });
    await controller.present(context);
    const claimed = controller.claim(
      submit('request-race-expiry', { '0': 'Beijing' }),
    );
    if (claimed.kind !== 'handled' || !claimed.execute) {
      throw new Error('Expected claimed callback execution');
    }

    const executing = claimed.execute();
    await vi.waitFor(() => expect(respond).toHaveBeenCalledOnce());
    controller.cancelRun('run-1');
    await vi.waitFor(() => expect(patchCard).toHaveBeenCalledOnce());
    expect(JSON.stringify(patchCard.mock.calls[0]?.[1])).toContain('已取消');

    // Run cancellation also settles the pending permission, so the in-flight
    // response resolves not-accepted; the 已取消 card must hold.
    //
    // 日本語
    // run の取消は保留中の権限リクエストも解決するので、実行中の応答は「受け付けられなかった」で終わる。
    // 「已取消」カードはそのまま維持されなければならない。
    response.resolve(false);
    await executing;

    expect(patchCard).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(
      'question response',
      expect.any(Error),
    );
  });

  // 【補足】respond 実行中に dispose されたら、カードは「已过期」にし、respond が後で成功しても「已提交」に更新しない。
  // dispose 後のコントローラーは新しい質問を 'unsupported' として受け付けない。
  it('cleans an in-flight record on dispose and ignores its late projection', async () => {
    const response = deferred<boolean>();
    const respond = vi.fn().mockReturnValue(response.promise);
    const { controller, patchCard } = createHarness();
    const { context } = createContext('request-in-flight-dispose', { respond });
    await controller.present(context);
    const claimed = controller.claim(
      submit('request-in-flight-dispose', { '0': 'Beijing' }),
    );
    if (claimed.kind !== 'handled' || !claimed.execute) {
      throw new Error('Expected claimed callback execution');
    }

    const executing = claimed.execute();
    await vi.waitFor(() => expect(respond).toHaveBeenCalledOnce());
    controller.dispose();
    await vi.waitFor(() => expect(patchCard).toHaveBeenCalledOnce());
    await expect(
      controller.present(createContext('replacement').context),
    ).resolves.toEqual({ kind: 'unsupported' });
    response.resolve(true);
    await executing;

    expect(patchCard).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(patchCard.mock.calls[0]?.[1])).toContain('已过期');
  });
});

// 【補足】Feishu から届く「取消ボタン押下」のコールバックデータを作るヘルパー。既定は正しい持ち主（owner-1）・
// チャット oc_1・カード om_1。options でキーを明示的に undefined にすると、そのフィールド自体を省く
// （Object.hasOwn で「指定されていない」と「undefined を指定した」を区別している）。
function validCancel(
  requestId = 'request-1',
  options: { operatorId?: string; chatId?: string; messageId?: string } = {},
) {
  const operatorId = Object.hasOwn(options, 'operatorId')
    ? options.operatorId
    : 'owner-1';
  const chatId = Object.hasOwn(options, 'chatId') ? options.chatId : 'oc_1';
  const messageId = Object.hasOwn(options, 'messageId')
    ? options.messageId
    : 'om_1';
  return {
    ...(operatorId ? { operator: { open_id: operatorId } } : {}),
    ...(chatId || messageId
      ? {
          context: {
            ...(chatId ? { open_chat_id: chatId } : {}),
            ...(messageId ? { open_message_id: messageId } : {}),
          },
        }
      : {}),
    action: {
      name: `qwen_ask_cancel_${requestId}`,
      value: { action: 'qwen_ask_cancel', operation_id: requestId },
    },
  };
}

// 【補足】「送信ボタン押下」のコールバックデータを作るヘルパー。form_value にフォームの入力値を入れる以外は validCancel と同じ。
function submit(
  requestId: string,
  formValue: Record<string, unknown>,
  options: { operatorId?: string; chatId?: string; messageId?: string } = {},
) {
  const operatorId = Object.hasOwn(options, 'operatorId')
    ? options.operatorId
    : 'owner-1';
  const chatId = Object.hasOwn(options, 'chatId') ? options.chatId : 'oc_1';
  const messageId = Object.hasOwn(options, 'messageId')
    ? options.messageId
    : 'om_1';
  return {
    ...(operatorId ? { operator: { open_id: operatorId } } : {}),
    ...(chatId || messageId
      ? {
          context: {
            ...(chatId ? { open_chat_id: chatId } : {}),
            ...(messageId ? { open_message_id: messageId } : {}),
          },
        }
      : {}),
    action: {
      name: `qwen_ask_submit_${requestId}`,
      value: { action: 'qwen_ask_submit', operation_id: requestId },
      form_value: formValue,
    },
  };
}
