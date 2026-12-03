// 【補足】このファイルの役割: ./permission-card-controller.ts の PermissionCardController のテスト。
// ツール実行の権限確認（「このコマンドを実行してよいか？」）を DingTalk のインタラクティブカードで提示し、
// 利用者のカード操作（コールバック）を検証してエージェントへ回答を返す流れを確認する。
// 主な検証点:
// - present(): 提示可能な選択肢だけをフォーム（CHECKBOX_GROUP）にして配信する。英語/中国語の文言
// - claim(): 許可・拒否・取消の受理、二重押下の無視、権限の無い他人（foreign actor）の操作の拒否、
//   偽造されたフォーム値の無視
// - タイムアウト時は自動で拒否（deny）し、カードを「失効（expired）」表示に更新する
// - 他の経路で決着した場合や実行（run）終了時のカードの終了処理、未処理の Promise 拒否を出さないこと
// 実際の呼び出し元は ./interaction-presenter.ts（present / cancelRun）と ./DingtalkAdapter.ts（claim）。
// 権限確認はエージェントが危険な操作を勝手に実行しないための安全装置なので、取り違えは重大な問題になる。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ChannelPermissionRequestContext,
  UserInputSettlementReason,
} from '@qwen-code/channel-base';
import {
  QUESTION_CARD_TEMPLATE_ID,
  type DingtalkInteractiveCardClient,
} from './interactive-card-client.js';
import { PermissionCardController } from './permission-card-controller.js';

// 【補足】外から resolve / reject できる Promise を作るヘルパー（Java の CompletableFuture に近い）。
// カード配信や更新の完了タイミングをテスト側で制御し、処理途中の状態を検証するのに使う。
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

// 【補足】権限要求の文脈（ChannelPermissionRequestContext）を作るヘルパー。本番では
// @qwen-code/channel-base の ChannelBase が作る。
// - includeAlways: 「このプロジェクトでは常に許可」の選択肢を含めるか
// - respond: 利用者の回答をエージェントへ返す関数（vi.fn() で呼び出しを記録）
// - settle(reason): ChannelBase 側で要求が決着した（別経路で回答された等）ことを onSettled の購読者へ通知する
function createContext(requestId = 'permission-1', includeAlways = true) {
  const listeners = new Set<(reason: UserInputSettlementReason) => void>();
  const respond = vi.fn().mockResolvedValue(true);
  const context: ChannelPermissionRequestContext = {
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
    title: 'Run tests',
    decisions: [
      { kind: 'allow_once', label: 'Allow once' },
      ...(includeAlways
        ? [
            {
              kind: 'allow_always' as const,
              label: 'Always allow for this project',
            },
          ]
        : []),
      { kind: 'deny', label: 'Deny' },
    ],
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

// 【補足】テスト対象のコントローラーと、DingTalk のカード API クライアントのモックを組み立てる。
// createAndDeliver: カード作成・配信 / updateInstance: カード内容の更新（終了表示など）。
// timeoutMs は回答待ちのタイムアウト（既定 5 分）、locale は表示言語。
function createHarness(timeoutMs = 300_000, locale: 'en' | 'zh' = 'en') {
  const client = {
    createAndDeliver: vi.fn().mockResolvedValue(undefined),
    openOrUpdateStream: vi.fn().mockResolvedValue(undefined),
    updateInstance: vi.fn().mockResolvedValue(undefined),
  } as unknown as DingtalkInteractiveCardClient;
  const onError = vi.fn();
  const controller = new PermissionCardController({
    client,
    timeoutMs,
    locale,
    onError,
  });
  return { client, controller, onError };
}

// 【補足】カード操作のコールバック（DingTalk から届く「フォーム送信」イベント）を作る。
// 既定は owner-1 が submit ボタンで allow_once を選んだもの。overrides で一部を差し替える。
// hasBusinessPayload は「フォーム値などの業務データを伴うか」を表す。
function callback(
  outTrackId: string,
  decision: unknown = 'allow_once',
  overrides: Record<string, unknown> = {},
) {
  return {
    outTrackId,
    actionId: 'submit',
    actorId: 'owner-1',
    formData: { permission_decision: decision },
    hasBusinessPayload: true,
    ...overrides,
  };
}

// 【補足】配信したカードの outTrackId（カードを識別する ID）を、createAndDeliver の 1 回目の呼び出し引数から取り出す。
function deliveredOutTrackId(client: DingtalkInteractiveCardClient): string {
  const request = vi.mocked(client.createAndDeliver).mock.calls[0]![0];
  return request.outTrackId;
}

// 【補足】claim() の結果が accepted（受理）であることを確認し、実際の処理を行う execute 関数を返す。
// claim は同期的に受理判定だけを行い、回答の送信など非同期の処理は execute() で行う 2 段階構成になっている。
function acceptedExecution(
  result: ReturnType<PermissionCardController['claim']>,
) {
  expect(result.kind).toBe('accepted');
  if (result.kind !== 'accepted') {
    throw new Error(`Expected accepted callback, received ${result.kind}`);
  }
  return result.execute;
}

describe('PermissionCardController', () => {
  // 【補足】タイマーを偽物にするテストがあるので、各テストの開始時に本物のタイマーへ戻す。
  beforeEach(() => {
    vi.useRealTimers();
  });

  // 【補足】ChannelBase が提示した選択肢（ここでは allow_always を除いた 2 つ）だけがフォームに並ぶことを確認する。
  // outTrackId は 'qwen-permission-' で始まるランダムな ID。
  it('renders only the permission decisions advertised by ChannelBase', async () => {
    const { client, controller } = createHarness();
    const { context } = createContext('permission-once', false);

    await expect(
      controller.present(context, { chatId: 'cid-1', isGroup: true }),
    ).resolves.toEqual({ kind: 'presented' });

    expect(client.createAndDeliver).toHaveBeenCalledWith({
      templateId: QUESTION_CARD_TEMPLATE_ID,
      outTrackId: expect.stringMatching(/^qwen-permission-/),
      target: { chatId: 'cid-1', isGroup: true },
      cardParamMap: expect.objectContaining({
        question_id: 'permission-once',
        question_title: 'Permission required',
        question_desc: 'Run tests',
        card_status: 'pending',
        form: {
          fields: [
            {
              name: 'permission_decision',
              label: 'Choose how to continue',
              type: 'CHECKBOX_GROUP',
              required: true,
              options: [
                { value: 'allow_once', text: 'Allow once' },
                { value: 'deny', text: 'Deny' },
              ],
            },
          ],
        },
      }),
    });
  });

  // 【補足】locale: 'zh' のとき、カードの固定文言（タイトル・送信ボタン・フォームのラベル）が中国語になる。
  // 中国語文字列はテストデータなので翻訳しない（'需要授权' = 「承認が必要」など）。
  it('renders permission cards in Chinese', async () => {
    const { client, controller } = createHarness(300_000, 'zh');
    const { context } = createContext('permission-zh', false);
    context.decisions = [
      { kind: 'allow_once', label: '仅允许本次' },
      { kind: 'deny', label: '拒绝' },
    ];

    await controller.present(context, { chatId: 'cid-1', isGroup: true });
    expect(client.createAndDeliver).toHaveBeenCalledWith(
      expect.objectContaining({
        cardParamMap: expect.objectContaining({
          question_title: '需要授权',
          form_btn_text: '提交',
          form: {
            fields: [expect.objectContaining({ label: '请选择后续操作' })],
          },
        }),
      }),
    );
  });

  // 【補足】4 種類の終了状態（承認・拒否・失効・取消）それぞれで、中国語の説明文とボタン文言にカードが
  // 更新されることを確認する。状態の作り方:
  // - approved / denied: 該当の選択肢でコールバックを受理して実行
  // - expired: ChannelBase 側で別経路により決着した（settle）
  // - cancelled: 実行（run-1）が終了し、cancelRun() で未回答のカードを取り消した
  it.each([
    ['approved', 'allow_once', '已授权。', '已授权'],
    ['denied', 'deny', '已拒绝授权。', '已拒绝'],
    ['expired', undefined, '此授权请求已失效。', '已失效'],
    ['cancelled', undefined, '授权请求已取消。', '已取消'],
  ] as const)(
    'projects the %s terminal state in Chinese',
    async (cardStatus, decision, description, button) => {
      const { client, controller } = createHarness(300_000, 'zh');
      const { context, settle } = createContext(`permission-zh-${cardStatus}`);
      await controller.present(context, { chatId: 'cid-1', isGroup: true });
      const outTrackId = deliveredOutTrackId(client);

      if (decision) {
        await acceptedExecution(
          controller.claim(callback(outTrackId, decision)),
        )();
      } else if (cardStatus === 'expired') {
        settle('resolved_outside_presenter');
      } else {
        controller.cancelRun('run-1');
      }

      await vi.waitFor(() =>
        expect(client.updateInstance).toHaveBeenCalledWith({
          outTrackId,
          cardParamMap: {
            card_status: cardStatus,
            question_desc: description,
            form_btn_text: button,
          },
        }),
      );
    },
  );

  // 【補足】同じカードへの 2 回目の操作（二重押下や DingTalk の再送）は ignored になり、respond は 1 回だけ。
  // 選択肢に応じてカードの表示状態（approved / denied）が変わることも確認する。
  it.each([
    ['allow_once', 'approved'],
    ['allow_always', 'approved'],
    ['deny', 'denied'],
  ] as const)(
    'settles %s once and projects %s',
    async (decision, cardStatus) => {
      const { client, controller } = createHarness();
      const { context, respond } = createContext();
      await controller.present(context, { chatId: 'cid-1', isGroup: true });
      const outTrackId = deliveredOutTrackId(client);

      const first = controller.claim(callback(outTrackId, decision));
      const duplicate = controller.claim(callback(outTrackId, decision));
      await acceptedExecution(first)();

      expect(duplicate).toEqual({ kind: 'ignored', actorId: 'owner-1' });
      expect(respond).toHaveBeenCalledOnce();
      expect(respond).toHaveBeenCalledWith(decision);
      expect(client.updateInstance).toHaveBeenCalledWith({
        outTrackId,
        cardParamMap: expect.objectContaining({ card_status: cardStatus }),
      });
    },
  );

  // 【補足】カードテンプレートの「取消」アクション（isCancel: true）は、権限を拒否（deny）として扱い、
  // カードを cancelled 表示にする。
  it('cancels and denies the permission through the template cancel action', async () => {
    const { client, controller } = createHarness();
    const { context, respond } = createContext();
    await controller.present(context, { chatId: 'cid-1', isGroup: true });
    const outTrackId = deliveredOutTrackId(client);

    const result = controller.claim(
      callback(outTrackId, undefined, {
        actionId: 'cancel',
        formData: {},
        isCancel: true,
      }),
    );
    await acceptedExecution(result)();

    expect(respond).toHaveBeenCalledOnce();
    expect(respond).toHaveBeenCalledWith('deny');
    expect(client.updateInstance).toHaveBeenCalledWith({
      outTrackId,
      cardParamMap: expect.objectContaining({ card_status: 'cancelled' }),
    });
  });

  // 【補足】権限要求の所有者（owner-1）以外が操作した場合は forbidden を返す（呼び出し元が「権限がありません」
  // と返信するため）。同じ人物からの 2 回目は ignored にして、何度も警告を返さない
  // （＝攻撃者に繰り返し利用できる応答を与えない）。別の人物なら再び forbidden。respond は一切呼ばれない。
  it('rejects foreign actors without exposing a reusable feedback response', async () => {
    const { client, controller } = createHarness();
    const { context, respond } = createContext();
    await controller.present(context, { chatId: 'cid-1', isGroup: true });
    const outTrackId = deliveredOutTrackId(client);

    expect(
      controller.claim(
        callback(outTrackId, 'allow_once', { actorId: 'intruder' }),
      ),
    ).toEqual({
      kind: 'forbidden',
      actorId: 'intruder',
      target: { chatId: 'cid-1', isGroup: true },
    });
    expect(
      controller.claim(
        callback(outTrackId, 'allow_once', { actorId: 'intruder' }),
      ),
    ).toEqual({ kind: 'ignored' });
    expect(
      controller.claim(
        callback(outTrackId, 'allow_once', { actorId: 'intruder-2' }),
      ),
    ).toEqual({
      kind: 'forbidden',
      actorId: 'intruder-2',
      target: { chatId: 'cid-1', isGroup: true },
    });
    expect(respond).not.toHaveBeenCalled();
  });

  // 【補足】提示していない選択肢・複数選択・未知のフォーム項目は、偽造された送信とみなして無視する。
  it.each([
    ['unknown decision', 'not-advertised', {}],
    ['multiple decisions', ['allow_once', 'deny'], {}],
    ['unknown form field', 'allow_once', { extra: 'forged' }],
  ])('ignores %s', async (_name, decision, extraForm) => {
    const { client, controller } = createHarness();
    const { context, respond } = createContext();
    await controller.present(context, { chatId: 'cid-1', isGroup: true });
    const outTrackId = deliveredOutTrackId(client);

    expect(
      controller.claim(
        callback(outTrackId, decision, {
          formData: { permission_decision: decision, ...extraForm },
        }),
      ),
    ).toEqual({ kind: 'ignored', actorId: 'owner-1' });
    expect(respond).not.toHaveBeenCalled();
  });

  // 【補足】カード配信に失敗したら unsupported を返し、呼び出し元にテキストでの確認など別の方法へ
  // フォールバックさせる。要求自体は決着させない（respond を呼ばない）。
  it('returns unsupported without settling when card delivery fails', async () => {
    const { client, controller } = createHarness();
    vi.mocked(client.createAndDeliver).mockRejectedValue(
      new Error('template unavailable'),
    );
    const { context, respond } = createContext();

    await expect(
      controller.present(context, { chatId: 'cid-1', isGroup: true }),
    ).resolves.toEqual({ kind: 'unsupported' });

    expect(respond).not.toHaveBeenCalled();
    expect(client.updateInstance).not.toHaveBeenCalled();
  });

  // 【補足】回答が無いままタイムアウトしたら、安全側に倒して自動で拒否（deny）し、カードを expired にする。
  it('expires and denies a timed-out permission', async () => {
    vi.useFakeTimers();
    const { client, controller } = createHarness(1_000);
    const { context, respond } = createContext();
    await controller.present(context, { chatId: 'cid-1', isGroup: true });

    await vi.advanceTimersByTimeAsync(1_000);

    expect(respond).toHaveBeenCalledWith('deny');
    expect(client.updateInstance).toHaveBeenCalledWith(
      expect.objectContaining({
        cardParamMap: expect.objectContaining({ card_status: 'expired' }),
      }),
    );
  });

  // 【補足】タイムアウト時の拒否（respond('deny')）は、カード更新（updateInstance）の完了を待たずに同期的に
  // 確定させる。カード更新が遅れている間に利用者の操作が割り込んでも、二重に決着しないようにするため。
  it('claims the timeout denial before terminal card projection settles', async () => {
    vi.useFakeTimers();
    const projection = deferred<void>();
    const { client, controller } = createHarness(1_000);
    vi.mocked(client.updateInstance).mockReturnValue(projection.promise);
    const { context, respond } = createContext();
    await controller.present(context, { chatId: 'cid-1', isGroup: true });

    vi.advanceTimersByTime(1_000);

    expect(respond).toHaveBeenCalledOnce();
    expect(respond).toHaveBeenCalledWith('deny');
    projection.resolve();
    await vi.runAllTimersAsync();
  });

  // 【補足】ChannelBase 側で要求が別経路で決着した（resolved_outside_presenter）場合、カードを expired にし、
  // その後のカード操作は無視する。respond は呼ばない（既に決着済みなので）。
  it('terminalizes when ChannelBase settles the request elsewhere', async () => {
    const { client, controller } = createHarness();
    const { context, respond, settle } = createContext();
    await controller.present(context, { chatId: 'cid-1', isGroup: true });
    const outTrackId = deliveredOutTrackId(client);

    settle('resolved_outside_presenter');
    await vi.waitFor(() =>
      expect(client.updateInstance).toHaveBeenCalledWith({
        outTrackId,
        cardParamMap: expect.objectContaining({ card_status: 'expired' }),
      }),
    );

    expect(respond).not.toHaveBeenCalled();
    expect(controller.claim(callback(outTrackId))).toEqual({
      kind: 'ignored',
      actorId: 'owner-1',
    });
  });

  // 【補足】カード配信の途中（createAndDeliver が完了する前）に要求が決着した場合、配信完了後に
  // 回答待ち状態へ戻してはならず、すぐに expired 表示へ更新する。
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
        cardParamMap: expect.objectContaining({ card_status: 'expired' }),
      }),
    );
  });

  // 【補足】実行（run）が終了したら、その実行に属する未回答の権限カードをすべて cancelled にする。
  // 実行が終わっているので回答を返す先が無く、respond は呼ばない。
  it('cancels every pending permission owned by a terminal run', async () => {
    const { client, controller } = createHarness();
    const first = createContext('permission-1');
    const second = createContext('permission-2');
    await controller.present(first.context, {
      chatId: 'cid-1',
      isGroup: true,
    });
    await controller.present(second.context, {
      chatId: 'cid-1',
      isGroup: true,
    });

    controller.cancelRun('run-1');

    await vi.waitFor(() =>
      expect(client.updateInstance).toHaveBeenCalledTimes(2),
    );
    expect(
      vi
        .mocked(client.updateInstance)
        .mock.calls.map(([request]) => request.cardParamMap['card_status']),
    ).toEqual(['cancelled', 'cancelled']);
    expect(first.respond).not.toHaveBeenCalled();
    expect(second.respond).not.toHaveBeenCalled();
  });
  // 【補足】DingTalk の CHECKBOX_GROUP は値を配列（['allow_once']）や { value: ... } の形で送ってくることがあるので、
  // どちらの形でも 1 つの選択として受理することを確認する。
  it('accepts checkbox-shaped decision submissions', async () => {
    const { client, controller } = createHarness();
    const { context, respond } = createContext();
    await controller.present(context, { chatId: 'cid-1', isGroup: true });
    const outTrackId = deliveredOutTrackId(client);

    await acceptedExecution(
      controller.claim(callback(outTrackId, ['allow_once'])),
    )();
    expect(respond).toHaveBeenCalledOnce();
    expect(respond).toHaveBeenCalledWith('allow_once');

    const second = createContext('permission-2');
    await controller.present(second.context, {
      chatId: 'cid-1',
      isGroup: true,
    });
    const secondOutTrackId = vi.mocked(client.createAndDeliver).mock
      .calls[1]![0].outTrackId;

    await acceptedExecution(
      controller.claim(callback(secondOutTrackId, { value: 'allow_once' })),
    )();
    expect(second.respond).toHaveBeenCalledOnce();
    expect(second.respond).toHaveBeenCalledWith('allow_once');
  });

  // 【補足】業務データを伴わない（hasBusinessPayload: false）cancel アクションだけのコールバックは、
  // 利用者の明示的な操作ではない【推測】ので無視する。
  it('ignores a payload-less callback that only carries the cancel action', async () => {
    const { client, controller } = createHarness();
    const { context, respond } = createContext();
    await controller.present(context, { chatId: 'cid-1', isGroup: true });
    const outTrackId = deliveredOutTrackId(client);

    expect(
      controller.claim(
        callback(outTrackId, undefined, {
          actionId: 'cancel',
          formData: {},
          hasBusinessPayload: false,
          isCancel: false,
        }),
      ),
    ).toEqual({ kind: 'ignored', actorId: 'owner-1' });
    expect(respond).not.toHaveBeenCalled();
  });

  // 【補足】テンプレートによっては送信ボタンの actionId が 'submit' ではなく requestId になるため、それも受理する。
  it('accepts a submit delivered with the requestId action id', async () => {
    const { client, controller } = createHarness();
    const { context, respond } = createContext();
    await controller.present(context, { chatId: 'cid-1', isGroup: true });
    const outTrackId = deliveredOutTrackId(client);

    await acceptedExecution(
      controller.claim(
        callback(outTrackId, 'allow_once', { actionId: 'permission-1' }),
      ),
    )();

    expect(respond).toHaveBeenCalledOnce();
    expect(respond).toHaveBeenCalledWith('allow_once');
  });

  // 【補足】actionId が 'cancel' でなくても、テンプレート組み込みの取消フラグ（isCancel: true）だけで拒否として扱う。
  it('denies through the template built-in cancel flag alone', async () => {
    const { client, controller } = createHarness();
    const { context, respond } = createContext();
    await controller.present(context, { chatId: 'cid-1', isGroup: true });
    const outTrackId = deliveredOutTrackId(client);

    await acceptedExecution(
      controller.claim(
        callback(outTrackId, undefined, {
          actionId: 'permission-1',
          formData: {},
          isCancel: true,
        }),
      ),
    )();

    expect(respond).toHaveBeenCalledOnce();
    expect(respond).toHaveBeenCalledWith('deny');
    expect(client.updateInstance).toHaveBeenCalledWith(
      expect.objectContaining({
        cardParamMap: expect.objectContaining({ card_status: 'cancelled' }),
      }),
    );
  });

  // 【補足】タイムアウト時の拒否で respond が reject（ブリッジがオフライン等）しても、未処理の Promise 拒否
  // （unhandledRejection。Node.js ではプロセス異常終了の原因になり得る）を出さず、onError に報告するだけにする。
  // process.on('unhandledRejection') で拒否を記録し、空であることを確認している。
  it('keeps a rejecting timeout denial off the unhandled rejection queue', async () => {
    const rejections: string[] = [];
    const onUnhandled = (reason: unknown) =>
      rejections.push(String((reason as Error).message));
    process.on('unhandledRejection', onUnhandled);
    try {
      const projection = deferred<void>();
      const { client, controller, onError } = createHarness(1);
      vi.mocked(client.updateInstance).mockReturnValue(projection.promise);
      const { context } = createContext();
      const decisions: string[] = [];
      context.respond = async (decision) => {
        decisions.push(decision);
        throw new Error('bridge offline');
      };
      await controller.present(context, { chatId: 'cid-1', isGroup: true });

      await vi.waitFor(() =>
        expect(client.updateInstance).toHaveBeenCalledOnce(),
      );

      expect(decisions).toEqual(['deny']);
      expect(rejections).toEqual([]);
      expect(onError).toHaveBeenCalledWith(
        'expired permission cancellation',
        expect.any(Error),
      );
      projection.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(onError).toHaveBeenCalledOnce();
      expect(rejections).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
