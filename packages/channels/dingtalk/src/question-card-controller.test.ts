// 【補足】このファイルの役割: ./question-card-controller.ts の QuestionCardController のテスト。
// エージェントが利用者へ質問する（ask_user_question 系のユーザー入力要求）とき、DingTalk の
// フォーム付きインタラクティブカードで質問を表示し、回答を受け取ってエージェントへ返す流れを検証する。
// 主な検証点:
// - present(): 複数の質問を 1 枚のフォームカードにまとめる（単一選択/複数選択 + 「その他」自由入力欄）
// - claim(): 質問の所有者だけが 1 回だけ回答できる。未知の項目・二重送信・他人の操作は拒否/無視
// - カード配信失敗時のテキストでのフォールバック、タイムアウト、別経路での決着時の終了表示
// - 同じチャット内で複数の質問カードが並んだときの優先順位（新しい実行が優先、利用者ごとに独立 など）
// 実際の呼び出し元は ./interaction-presenter.ts（present / cancelRun）と ./DingtalkAdapter.ts（claim）。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ChannelUserInputRequestContext,
  UserInputSettlementReason,
} from '@qwen-code/channel-base';
import type { DingtalkInteractiveCardClient } from './interactive-card-client.js';
import { QuestionCardController } from './question-card-controller.js';

// 【補足】claim() の戻り値の期待形。ユニオン型（|）で 3 通りのどれかを表す:
// accepted（受理。execute() で実際の回答処理を行う）/ forbidden（所有者以外の操作）/ ignored（無視）。
type ExpectedCallbackResult =
  | { kind: 'accepted'; execute: () => Promise<void> }
  | {
      kind: 'forbidden';
      actorId: string;
      target: { chatId: string; isGroup: boolean };
    }
  | { kind: 'ignored'; actorId?: string };

// 【補足】unknown をテスト用の期待型に変換するだけのヘルパー（型アサーション）。
function callbackResult(value: unknown): ExpectedCallbackResult {
  return value as ExpectedCallbackResult;
}

// 【補足】結果が accepted であることを確認し、回答処理を行う execute 関数を取り出す。
function acceptedExecution(value: unknown): () => Promise<void> {
  const result = callbackResult(value);
  expect(result.kind).toBe('accepted');
  if (result.kind !== 'accepted') {
    throw new Error(`Expected accepted callback, received ${result.kind}`);
  }
  return result.execute;
}

// 【補足】外から resolve / reject できる Promise（Java の CompletableFuture に近い）。カード配信の完了を
// テスト側で遅らせ、配信途中に起きる出来事（別経路での決着など）を再現するのに使う。
function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, reject, resolve };
}

// 【補足】ユーザー入力要求の文脈（ChannelUserInputRequestContext）を作るヘルパー。本番では
// @qwen-code/channel-base の ChannelBase が作る。質問は 2 つ:
// - answerKey '0': 地域（単一選択） / answerKey '1': シグナル（複数選択 multiSelect: true）
// submitOptionId は回答送信時にエージェントへ返す選択肢 ID。sourceLabel は質問元（例: サブエージェント名）。
// settle(reason) で「ChannelBase 側で要求が決着した」ことを購読者へ通知できる。
function createContext(requestId = 'request-1', sourceLabel?: string) {
  const listeners = new Set<(reason: UserInputSettlementReason) => void>();
  const respond = vi.fn().mockResolvedValue(true);
  const context: ChannelUserInputRequestContext = {
    requestId,
    sessionId: 'session-1',
    runId: 'run-1',
    owner: { kind: 'channel_user', id: 'owner-1' },
    target: {
      channelName: 'dingtalk',
      chatId: 'cid-1',
      senderId: 'owner-1',
      isGroup: true,
    },
    questions: [
      {
        answerKey: '0',
        header: 'Region',
        question: 'Which region?',
        options: [
          { label: 'Beijing', description: 'Use Beijing.' },
          { label: 'Shanghai', description: 'Use Shanghai.' },
        ],
        multiSelect: false,
      },
      {
        answerKey: '1',
        header: 'Signals',
        question: 'Which signals?',
        options: [
          { label: 'Logs', description: 'Use logs.' },
          { label: 'Metrics', description: 'Use metrics.' },
        ],
        multiSelect: true,
      },
    ],
    submitOptionId: 'proceed_once',
    ...(sourceLabel ? { sourceLabel } : {}),
    onSettled(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    respond,
  };
  return {
    context,
    respond,
    settle(reason: UserInputSettlementReason) {
      for (const listener of [...listeners]) listener(reason);
    },
  };
}

// 【補足】テスト対象と、DingTalk カード API クライアントのモックを組み立てる。
// sendFallback はカードが使えないときにテキストメッセージで代替通知する関数。
function createHarness(timeoutMs = 300_000) {
  const client = {
    createAndDeliver: vi.fn().mockResolvedValue(undefined),
    openOrUpdateStream: vi.fn().mockResolvedValue(undefined),
    updateInstance: vi.fn().mockResolvedValue(undefined),
  } as unknown as DingtalkInteractiveCardClient;
  const sendFallback = vi.fn().mockResolvedValue(undefined);
  const controller = new QuestionCardController({
    client,
    timeoutMs,
    sendFallback,
  });
  return { client, sendFallback, controller };
}

describe('QuestionCardController', () => {
  // 【補足】タイマーを偽物にするテストがあるので、各テストの開始時に本物のタイマーへ戻す。
  beforeEach(() => {
    vi.useRealTimers();
  });

  // 【補足】フォームの項目構成を確認する。質問ごとに選択欄（単一選択は CHECKBOX_GROUP、複数選択は
  // MULTI_CHECKBOX_GROUP）と、「その他」用の自由入力欄（<answerKey>_other, TEXT）が 1 組ずつ並ぶ。
  it('renders all normalized questions in one form card', async () => {
    const { client, controller } = createHarness();
    const { context } = createContext();

    await expect(
      controller.present(context, { chatId: 'cid-1', isGroup: true }),
    ).resolves.toEqual({ kind: 'presented' });

    expect(client.createAndDeliver).toHaveBeenCalledWith(
      expect.objectContaining({
        outTrackId: expect.stringMatching(/^qwen-question-/),
        cardParamMap: expect.objectContaining({
          card_status: 'pending',
          form: {
            fields: [
              expect.objectContaining({
                name: '0',
                type: 'CHECKBOX_GROUP',
              }),
              expect.objectContaining({
                name: '0_other',
                type: 'TEXT',
              }),
              expect.objectContaining({
                name: '1',
                type: 'MULTI_CHECKBOX_GROUP',
              }),
              expect.objectContaining({
                name: '1_other',
                type: 'TEXT',
              }),
            ],
          },
        }),
      }),
    );
  });

  // 【補足】質問元ラベル（sourceLabel）は Markdown 記号をエスケープしたうえで、回答待ち表示にも終了表示にも
  // 先頭に残す。エスケープしないと '[review_*]' がリンクや強調として解釈され、表示が崩れる。
  it('retains the escaped source label in pending and terminal question cards', async () => {
    const { client, controller } = createHarness();
    const { context, settle } = createContext('request-1', '[review_*]');

    await controller.present(context, { chatId: 'cid-1', isGroup: true });
    expect(client.createAndDeliver).toHaveBeenCalledWith(
      expect.objectContaining({
        cardParamMap: expect.objectContaining({
          question_desc: '\\[review\\_\\*\\]\n\nWhich region?',
        }),
      }),
    );

    settle('cancelled');
    await vi.waitFor(() => {
      expect(client.updateInstance).toHaveBeenCalledWith(
        expect.objectContaining({
          cardParamMap: expect.objectContaining({
            question_desc: '\\[review\\_\\*\\]\n\nCancelled.',
          }),
        }),
      );
    });
  });

  // 【補足】カード配信中に要求が別経路で決着したら、配信完了後に回答待ちへ戻さず、即座に expired
  //（「このカードの外で解決済み」）表示へ更新する。
  it('does not reactivate a request settled during delivery', async () => {
    const delivery = deferred<void>();
    const { client, controller } = createHarness();
    vi.mocked(client.createAndDeliver).mockReturnValue(delivery.promise);
    const { context, settle, respond } = createContext();

    const presenting = controller.present(context, {
      chatId: 'cid-1',
      isGroup: true,
    });
    settle('resolved_outside_presenter');
    delivery.resolve();

    await expect(presenting).resolves.toEqual({ kind: 'presented' });
    expect(respond).not.toHaveBeenCalled();
    expect(client.updateInstance).toHaveBeenCalledWith(
      expect.objectContaining({
        cardParamMap: expect.objectContaining({
          card_status: 'expired',
          question_desc: 'Resolved outside this card.',
        }),
      }),
    );
  });

  // 【補足】カード配信に失敗したら、テキストで「要求は取り消された」と目に見える形で通知し、
  // エージェントへは cancelled を返す（質問に答える手段が無いまま待たせ続けないため）。
  it('falls back visibly and cancels when card delivery fails', async () => {
    const { client, controller, sendFallback } = createHarness();
    vi.mocked(client.createAndDeliver).mockRejectedValue(
      new Error('template unavailable'),
    );
    const { context, respond } = createContext();

    await expect(
      controller.present(context, { chatId: 'cid-1', isGroup: true }),
    ).resolves.toEqual({ kind: 'handled' });

    expect(sendFallback).toHaveBeenCalledWith(
      'cid-1',
      expect.stringContaining('request was cancelled'),
    );
    expect(respond).toHaveBeenCalledWith({
      outcome: { outcome: 'cancelled' },
    });
  });

  // 【補足】フォールバック通知の本文には sourceLabel を埋め込まず、第 3 引数で別途渡す
  //（送信側で適切にエスケープ・装飾させるため【推測】）。
  it('passes the source label separately when card delivery falls back', async () => {
    const { client, controller, sendFallback } = createHarness();
    vi.mocked(client.createAndDeliver).mockRejectedValue(
      new Error('template unavailable'),
    );
    const { context } = createContext('request-1', '[review_*]');

    await controller.present(context, { chatId: 'cid-1', isGroup: true });

    expect(sendFallback).toHaveBeenCalledWith(
      'cid-1',
      expect.not.stringContaining('[review'),
      '[review_*]',
    );
  });

  // 【補足】既に別経路で決着した後に配信が失敗しても、フォールバック通知や二重の取消をしない。
  it('does not cancel again when delivery fails after external settlement', async () => {
    const delivery = deferred<void>();
    const { client, controller, sendFallback } = createHarness();
    vi.mocked(client.createAndDeliver).mockReturnValue(delivery.promise);
    const { context, settle, respond } = createContext();

    const presenting = controller.present(context, {
      chatId: 'cid-1',
      isGroup: true,
    });
    settle('resolved_outside_presenter');
    delivery.reject(new Error('late delivery failure'));

    await expect(presenting).resolves.toEqual({ kind: 'presented' });
    expect(sendFallback).not.toHaveBeenCalled();
    expect(respond).not.toHaveBeenCalled();
  });

  // 【補足】回答受付の基本シナリオ:
  // 1. 所有者以外（other）の送信 → forbidden（呼び出し元が警告を返す）
  // 2. 同じ人物の再送信 → ignored（何度も警告しない）
  // 3. 所有者の送信 → accepted（この時点でカードを確保 = claim）
  // 4. その後の所有者の再送信や取消 → ignored（既に確保済み）
  // 5. execute() で回答をエージェントへ返す。複数選択は 'Logs, Metrics' のようにカンマ区切りで連結される
  // 最後にカードが submitted（送信済み）表示になることを確認する。
  it('claims one owner callback and submits validated answers', async () => {
    const { client, controller } = createHarness();
    const { context, respond } = createContext();
    await controller.present(context, { chatId: 'cid-1', isGroup: true });
    const outTrackId = vi.mocked(client.createAndDeliver).mock.calls[0]![0]
      .outTrackId;

    expect(
      callbackResult(
        controller.claim({
          outTrackId,
          actionId: 'submit',
          actorId: 'other',
          formData: { '0': 'Beijing', '1': ['Logs'] },
        }),
      ),
    ).toEqual({
      kind: 'forbidden',
      actorId: 'other',
      target: { chatId: 'cid-1', isGroup: true },
    });
    expect(
      callbackResult(
        controller.claim({
          outTrackId,
          actionId: 'submit',
          actorId: 'other',
          formData: { '0': 'Beijing', '1': ['Logs'] },
        }),
      ),
    ).toEqual({ kind: 'ignored' });
    const execute = acceptedExecution(
      controller.claim({
        outTrackId,
        actionId: 'submit',
        actorId: 'owner-1',
        formData: { '0': 'Beijing', '1': ['Logs', 'Metrics'] },
      }),
    );
    expect(
      callbackResult(
        controller.claim({
          outTrackId,
          actionId: 'submit',
          actorId: 'owner-1',
          formData: { '0': 'Shanghai', '1': ['Logs'] },
        }),
      ),
    ).toEqual({ kind: 'ignored', actorId: 'owner-1' });
    expect(
      callbackResult(
        controller.claim({
          outTrackId,
          actionId: 'cancel',
          actorId: 'owner-1',
          formData: {},
        }),
      ),
    ).toEqual({ kind: 'ignored', actorId: 'owner-1' });

    await execute();
    expect(respond).toHaveBeenCalledOnce();
    expect(respond).toHaveBeenCalledWith({
      outcome: { outcome: 'selected', optionId: 'proceed_once' },
      answers: { '0': 'Beijing', '1': 'Logs, Metrics' },
    });
    expect(client.updateInstance).toHaveBeenLastCalledWith(
      expect.objectContaining({
        outTrackId,
        cardParamMap: expect.objectContaining({
          card_status: 'submitted',
        }),
      }),
    );
  });

  // 【補足】質問に無いフォーム項目（unexpected）が含まれる送信は偽造とみなし、確保する前に無視する。
  it('rejects unknown answer keys before claiming the request', async () => {
    const { client, controller } = createHarness();
    const { context, respond } = createContext();
    await controller.present(context, { chatId: 'cid-1', isGroup: true });
    const outTrackId = vi.mocked(client.createAndDeliver).mock.calls[0]![0]
      .outTrackId;

    expect(
      callbackResult(
        controller.claim({
          outTrackId,
          actionId: 'submit',
          actorId: 'owner-1',
          formData: { '0': 'Beijing', unexpected: 'secret' },
        }),
      ),
    ).toEqual({ kind: 'ignored', actorId: 'owner-1' });
    expect(respond).not.toHaveBeenCalled();
  });

  // 【補足】テンプレート組み込みの取消（isCancel: true）は、回答なしで cancelled をエージェントへ返す。
  it('submits the built-in cancel callback without form answers', async () => {
    const { client, controller } = createHarness();
    const { context, respond } = createContext();
    await controller.present(context, { chatId: 'cid-1', isGroup: true });
    const outTrackId = vi.mocked(client.createAndDeliver).mock.calls[0]![0]
      .outTrackId;

    await acceptedExecution(
      controller.claim({
        outTrackId,
        actionId: 'request-1',
        actorId: 'owner-1',
        formData: {},
        hasBusinessPayload: true,
        isCancel: true,
      }),
    )();

    expect(respond).toHaveBeenCalledWith({
      outcome: { outcome: 'cancelled' },
    });
    expect(client.updateInstance).toHaveBeenLastCalledWith(
      expect.objectContaining({
        outTrackId,
        cardParamMap: expect.objectContaining({
          card_status: 'cancelled',
        }),
      }),
    );
  });

  // 【補足】業務データを伴わないコールバック（hasBusinessPayload: false）は無視する。
  // '__qwen_other__' は「その他」を選んだことを表す特別な値で、その場合は '0_other' の自由入力の内容
  //（'Shenzhen'）が回答になる。空の自由入力欄は無視される。
  it('ignores non-business callbacks and accepts custom answers', async () => {
    const { client, controller } = createHarness();
    const { context, respond } = createContext();
    await controller.present(context, { chatId: 'cid-1', isGroup: true });
    const outTrackId = vi.mocked(client.createAndDeliver).mock.calls[0]![0]
      .outTrackId;

    expect(
      callbackResult(
        controller.claim({
          outTrackId,
          actionId: 'request-1',
          actorId: 'owner-1',
          formData: {},
          hasBusinessPayload: false,
          isCancel: false,
        }),
      ),
    ).toEqual({ kind: 'ignored', actorId: 'owner-1' });
    await acceptedExecution(
      controller.claim({
        outTrackId,
        actionId: 'request-1',
        actorId: 'owner-1',
        formData: {
          '0': '__qwen_other__',
          '0_other': 'Shenzhen',
          '1': ['Logs'],
          '1_other': '',
        },
        hasBusinessPayload: true,
        isCancel: false,
      }),
    )();

    expect(respond).toHaveBeenCalledWith({
      outcome: { outcome: 'selected', optionId: 'proceed_once' },
      answers: { '0': 'Shenzhen', '1': 'Logs' },
    });
  });

  // 【補足】respond が false（エージェント側がもう受け付けない）を返した場合、カードを expired にして終了させ、
  // 確保（claim）は解除しない。解除すると再送信で同じ要求にもう一度回答しようとしてしまう。
  it('terminalizes a rejected responder without releasing the claim', async () => {
    const { client, controller } = createHarness();
    const { context, respond } = createContext();
    respond.mockResolvedValue(false);
    await controller.present(context, { chatId: 'cid-1', isGroup: true });
    const outTrackId = vi.mocked(client.createAndDeliver).mock.calls[0]![0]
      .outTrackId;

    await acceptedExecution(
      controller.claim({
        outTrackId,
        actionId: 'cancel',
        actorId: 'owner-1',
        formData: {},
      }),
    )();

    expect(client.updateInstance).toHaveBeenLastCalledWith(
      expect.objectContaining({
        cardParamMap: expect.objectContaining({
          card_status: 'expired',
          question_desc: 'This question is no longer available.',
        }),
      }),
    );
    expect(
      callbackResult(
        controller.claim({
          outTrackId,
          actionId: 'cancel',
          actorId: 'owner-1',
          formData: {},
        }),
      ),
    ).toEqual({ kind: 'ignored', actorId: 'owner-1' });
  });

  // 【補足】タイムアウト時は、まずカードを expired 表示にしてから、元の要求を cancelled で終了させる。
  it('expires before cancelling the original request', async () => {
    vi.useFakeTimers();
    const { client, controller } = createHarness(1_000);
    const { context, respond } = createContext();
    await controller.present(context, { chatId: 'cid-1', isGroup: true });
    const outTrackId = vi.mocked(client.createAndDeliver).mock.calls[0]![0]
      .outTrackId;

    await vi.advanceTimersByTimeAsync(1_000);

    expect(client.updateInstance).toHaveBeenCalledWith(
      expect.objectContaining({
        outTrackId,
        cardParamMap: expect.objectContaining({ card_status: 'expired' }),
      }),
    );
    expect(respond).toHaveBeenCalledWith({
      outcome: { outcome: 'cancelled' },
    });
  });

  // 【補足】利用者が新しいメッセージを送ったなどで実行（run）が置き換えられた場合、cancelRun(runId, 'expired') で
  // カードを expired にする。エージェントへの応答は行わない（実行自体が既に終わっているため）。
  it('expires a card superseded by a new message without responding to the agent', async () => {
    const { client, controller } = createHarness();
    const { context, respond } = createContext();
    await controller.present(context, { chatId: 'cid-1', isGroup: true });
    const outTrackId = vi.mocked(client.createAndDeliver).mock.calls[0]![0]
      .outTrackId;

    controller.cancelRun('run-1', 'expired');
    await vi.waitFor(() =>
      expect(client.updateInstance).toHaveBeenCalledWith(
        expect.objectContaining({
          outTrackId,
          cardParamMap: expect.objectContaining({
            card_status: 'expired',
          }),
        }),
      ),
    );

    expect(respond).not.toHaveBeenCalled();
  });

  // 【補足】別セッションの質問カード同士は干渉せず、それぞれ独立して回答できる。
  it('keeps pending requests in different sessions independently claimable', async () => {
    const { client, controller } = createHarness();
    const first = createContext('request-1');
    const second = createContext('request-2');
    second.context.sessionId = 'session-2';
    second.context.runId = 'run-2';
    await controller.present(first.context, {
      chatId: 'cid-1',
      isGroup: true,
    });
    await controller.present(second.context, {
      chatId: 'cid-1',
      isGroup: true,
    });
    const [firstOutTrackId, secondOutTrackId] = vi
      .mocked(client.createAndDeliver)
      .mock.calls.map(([request]) => request.outTrackId);

    await acceptedExecution(
      controller.claim({
        outTrackId: firstOutTrackId,
        actionId: 'submit',
        actorId: 'owner-1',
        formData: { '0': 'Beijing', '1': ['Logs'] },
      }),
    )();

    expect(first.respond).toHaveBeenCalledOnce();
    expect(second.respond).not.toHaveBeenCalled();
    const executeSecond = acceptedExecution(
      controller.claim({
        outTrackId: secondOutTrackId,
        actionId: 'submit',
        actorId: 'owner-1',
        formData: { '0': 'Shanghai', '1': ['Metrics'] },
      }),
    );
    await executeSecond();
    expect(second.respond).toHaveBeenCalledOnce();
  });

  // 【補足】同じスコープ（同じチャット・同じ利用者）で新しい実行（run-2）の質問が提示されたら、
  // 古い実行のカードは expired にして回答を受け付けない（古い質問への回答が新しい会話に混ざるのを防ぐ）。
  it('expires the prior card when a newer run is presented in the same scope', async () => {
    const { client, controller } = createHarness();
    const first = createContext('request-1');
    const second = createContext('request-2');
    second.context.runId = 'run-2';

    await controller.present(first.context, {
      chatId: 'cid-1',
      isGroup: true,
    });
    await controller.present(second.context, {
      chatId: 'cid-1',
      isGroup: true,
    });
    const [firstOutTrackId, secondOutTrackId] = vi
      .mocked(client.createAndDeliver)
      .mock.calls.map(([request]) => request.outTrackId);

    expect(client.updateInstance).toHaveBeenCalledWith(
      expect.objectContaining({
        outTrackId: firstOutTrackId,
        cardParamMap: expect.objectContaining({ card_status: 'expired' }),
      }),
    );
    expect(first.respond).not.toHaveBeenCalled();
    expect(
      callbackResult(
        controller.claim({
          outTrackId: firstOutTrackId,
          actionId: 'submit',
          actorId: 'owner-1',
          formData: { '0': 'Beijing', '1': ['Logs'] },
        }),
      ),
    ).toEqual({ kind: 'ignored', actorId: 'owner-1' });
    expect(
      callbackResult(
        controller.claim({
          outTrackId: secondOutTrackId,
          actionId: 'submit',
          actorId: 'owner-1',
          formData: { '0': 'Shanghai', '1': ['Metrics'] },
        }),
      ).kind,
    ).toBe('accepted');
  });

  // 【補足】古い実行に対する遅れて届いた終了処理（cancelRun / settle）やコールバックが、
  // 新しい実行のカードを巻き添えで終了させないことを確認する。
  // mockClear() で updateInstance のそれまでの呼び出し記録を消してから検証している。
  it('keeps a newer run claimable after old settlement and callback events', async () => {
    const { client, controller } = createHarness();
    const first = createContext('request-1');
    const second = createContext('request-2');
    second.context.runId = 'run-2';
    await controller.present(first.context, {
      chatId: 'cid-1',
      isGroup: true,
    });
    await controller.present(second.context, {
      chatId: 'cid-1',
      isGroup: true,
    });
    const [firstOutTrackId, secondOutTrackId] = vi
      .mocked(client.createAndDeliver)
      .mock.calls.map(([request]) => request.outTrackId);
    vi.mocked(client.updateInstance).mockClear();

    controller.cancelRun('run-1', 'expired');
    first.settle('resolved_outside_presenter');

    expect(
      callbackResult(
        controller.claim({
          outTrackId: firstOutTrackId,
          actionId: 'submit',
          actorId: 'owner-1',
          formData: { '0': 'Beijing', '1': ['Logs'] },
        }),
      ),
    ).toEqual({ kind: 'ignored', actorId: 'owner-1' });
    expect(client.updateInstance).not.toHaveBeenCalledWith(
      expect.objectContaining({ outTrackId: secondOutTrackId }),
    );

    const executeSecond = acceptedExecution(
      controller.claim({
        outTrackId: secondOutTrackId,
        actionId: 'submit',
        actorId: 'owner-1',
        formData: { '0': 'Shanghai', '1': ['Metrics'] },
      }),
    );
    await executeSecond();
    expect(second.respond).toHaveBeenCalledOnce();
  });

  // 【補足】同じ実行がカード配信中にもう 1 つ質問を出した場合、2 つ目は unsupported を返して
  // 呼び出し元に別の方法で扱わせ、1 つ目のカードは有効なまま残す。
  it('keeps the first card active when the same run requests another question', async () => {
    const firstDelivery = deferred<void>();
    const { client, controller } = createHarness();
    vi.mocked(client.createAndDeliver).mockReturnValueOnce(
      firstDelivery.promise,
    );
    const first = createContext('request-1');
    const second = createContext('request-2');
    const firstPresentation = controller.present(first.context, {
      chatId: 'cid-1',
      isGroup: true,
    });
    await vi.waitFor(() =>
      expect(client.createAndDeliver).toHaveBeenCalledOnce(),
    );
    const firstOutTrackId = vi.mocked(client.createAndDeliver).mock.calls[0]![0]
      .outTrackId;

    await expect(
      controller.present(second.context, {
        chatId: 'cid-1',
        isGroup: true,
      }),
    ).resolves.toEqual({ kind: 'unsupported' });

    expect(client.createAndDeliver).toHaveBeenCalledOnce();
    expect(client.updateInstance).not.toHaveBeenCalledWith(
      expect.objectContaining({ outTrackId: firstOutTrackId }),
    );
    expect(first.respond).not.toHaveBeenCalled();
    expect(second.respond).not.toHaveBeenCalled();

    firstDelivery.resolve();
    await expect(firstPresentation).resolves.toEqual({ kind: 'presented' });
    expect(
      callbackResult(
        controller.claim({
          outTrackId: firstOutTrackId,
          actionId: 'submit',
          actorId: 'owner-1',
          formData: { '0': 'Beijing', '1': ['Logs'] },
        }),
      ).kind,
    ).toBe('accepted');
  });

  // 【補足】配信の完了順が逆転した（古い run-1 の配信が後から終わった）場合でも、新しい run-2 のカードが
  // 有効で、古いカードは無視されることを確認する。
  it('keeps the newer card active when deliveries finish out of order', async () => {
    const firstDelivery = deferred<void>();
    const { client, controller } = createHarness();
    vi.mocked(client.createAndDeliver)
      .mockReturnValueOnce(firstDelivery.promise)
      .mockResolvedValueOnce(undefined);
    const first = createContext('request-1');
    const second = createContext('request-2');
    second.context.runId = 'run-2';

    const firstPresentation = controller.present(first.context, {
      chatId: 'cid-1',
      isGroup: true,
    });
    await controller.present(second.context, {
      chatId: 'cid-1',
      isGroup: true,
    });
    firstDelivery.resolve();
    await firstPresentation;
    const [firstOutTrackId, secondOutTrackId] = vi
      .mocked(client.createAndDeliver)
      .mock.calls.map(([request]) => request.outTrackId);

    expect(
      callbackResult(
        controller.claim({
          outTrackId: firstOutTrackId,
          actionId: 'submit',
          actorId: 'owner-1',
          formData: { '0': 'Beijing', '1': ['Logs'] },
        }),
      ),
    ).toEqual({ kind: 'ignored', actorId: 'owner-1' });
    expect(
      callbackResult(
        controller.claim({
          outTrackId: secondOutTrackId,
          actionId: 'submit',
          actorId: 'owner-1',
          formData: { '0': 'Shanghai', '1': ['Metrics'] },
        }),
      ).kind,
    ).toBe('accepted');
  });

  // 【補足】同じチャットでも利用者（owner）が違えば別スコープ。互いのカードを expired にせず、両方とも回答できる。
  it('keeps pending cards isolated between users', async () => {
    const { client, controller } = createHarness();
    const first = createContext('request-1');
    const second = createContext('request-2');
    second.context.owner = { kind: 'channel_user', id: 'owner-2' };
    second.context.target = {
      ...second.context.target,
      senderId: 'owner-2',
    };
    await controller.present(first.context, {
      chatId: 'cid-1',
      isGroup: true,
    });
    await controller.present(second.context, {
      chatId: 'cid-1',
      isGroup: true,
    });
    const [firstOutTrackId, secondOutTrackId] = vi
      .mocked(client.createAndDeliver)
      .mock.calls.map(([request]) => request.outTrackId);

    expect(client.updateInstance).not.toHaveBeenCalled();
    expect(
      callbackResult(
        controller.claim({
          outTrackId: firstOutTrackId,
          actionId: 'submit',
          actorId: 'owner-1',
          formData: { '0': 'Beijing', '1': ['Logs'] },
        }),
      ).kind,
    ).toBe('accepted');
    expect(
      callbackResult(
        controller.claim({
          outTrackId: secondOutTrackId,
          actionId: 'submit',
          actorId: 'owner-2',
          formData: { '0': 'Shanghai', '1': ['Metrics'] },
        }),
      ).kind,
    ).toBe('accepted');
  });

  // 【補足】回答をエージェントへ返した後にカードの終了表示の更新が失敗しても、回答を取り消さない
  //（execute() は成功で終わり、respond は 1 回だけ）。表示の失敗で処理済みの回答をやり直すと二重処理になる。
  it('does not roll back an accepted answer when terminal projection fails', async () => {
    const { client, controller } = createHarness();
    const { context, respond } = createContext();
    await controller.present(context, { chatId: 'cid-1', isGroup: true });
    const outTrackId = vi.mocked(client.createAndDeliver).mock.calls[0]![0]
      .outTrackId;
    vi.mocked(client.updateInstance).mockRejectedValueOnce(
      new Error('projection failed'),
    );

    await expect(
      acceptedExecution(
        controller.claim({
          outTrackId,
          actionId: 'submit',
          actorId: 'owner-1',
          formData: { '0': 'Beijing', '1': ['Logs'] },
        }),
      )(),
    ).resolves.toBeUndefined();

    expect(respond).toHaveBeenCalledOnce();
    expect(respond).toHaveBeenCalledWith({
      outcome: { outcome: 'selected', optionId: 'proceed_once' },
      answers: { '0': 'Beijing', '1': 'Logs' },
    });
  });
});
