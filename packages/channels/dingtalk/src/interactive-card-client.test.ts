import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DingtalkInteractiveCardClient,
  QUESTION_CARD_TEMPLATE_ID,
  STATUS_CARD_TEMPLATE_ID,
  DingtalkCardRequestError,
} from './interactive-card-client.js';

// 【補足】このファイルの役割: interactive-card-client.ts の DingtalkInteractiveCardClient のテスト。
// このクライアントは DingTalk の OpenAPI（https://api.dingtalk.com/v1.0/card/...）を呼び、
// インタラクティブカードの作成・配信（createAndDeliver）、ストリーミング更新（openOrUpdateStream）、
// 変数更新（updateInstance）を行う。DingtalkAdapter.ts（Legacy）と managed-dingtalk-deps.ts（managed、
// strictResponses: true）から生成される。
// テストでは本物の HTTP 通信をせず、コンストラクタに fetch の偽物（fetchMock）を注入して
// 「どの URL・メソッド・ヘッダー・ボディで呼んだか」と「応答に応じた成功/失敗・再試行可否の判定」を検証する。
// 【補足】fetch を引数で注入できる設計（依存性注入）は Java の DI と同じ発想で、テスト容易性のため。

// 【補足】vi.fn<typeof fetch>() は fetch と同じ型シグネチャを持つモック関数。
const fetchMock = vi.fn<typeof fetch>();

// 【補足】指定ボディ・ステータスの JSON 応答（Web 標準の Response オブジェクト）を作るヘルパー。
function response(body: unknown = {}, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

// 【補足】テスト対象クライアントを作るヘルパー。アクセストークンの取得・無効化関数は
// 指定が無ければ固定値 'access-token' を返すモックを使う。
function createClient(
  options: {
    getAccessToken?: () => Promise<string>;
    invalidateAccessToken?: (token: string) => void;
  } = {},
): DingtalkInteractiveCardClient {
  return new DingtalkInteractiveCardClient({
    robotCode: 'robot-code',
    getAccessToken:
      options.getAccessToken ?? vi.fn().mockResolvedValue('access-token'),
    invalidateAccessToken:
      options.invalidateAccessToken ?? vi.fn<(token: string) => void>(),
    fetch: fetchMock,
  });
}

describe('DingtalkInteractiveCardClient', () => {
  // 【補足】各テストの前にモックの呼び出し履歴と挙動をリセットし、既定では 200 + {} を返すようにする。
  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(response());
  });

  // 【補足】グループ宛てステータスカードの作成・配信リクエストの形を丸ごと固定する。
  // ポイント: (1) アクセストークンは x-acs-dingtalk-access-token ヘッダーで送る、
  // (2) タイムアウト用の AbortSignal が付く、(3) cardParamMap の値は文字列化される（2 → '2'）、
  // (4) グループは openSpaceId が 'dtv1.card//IM_GROUP.<chatId>'、(5) コールバックは STREAM 方式で受ける。
  it('creates and delivers a group status card with string parameters', async () => {
    await createClient().createAndDeliver({
      templateId: STATUS_CARD_TEMPLATE_ID,
      outTrackId: 'status-1',
      target: { chatId: 'cid-group', isGroup: true },
      cardParamMap: { content: 'hello', flowStatus: 2 },
    });

    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(
      'https://api.dingtalk.com/v1.0/card/instances/createAndDeliver',
    );
    expect(init).toMatchObject({
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-acs-dingtalk-access-token': 'access-token',
      },
      signal: expect.any(AbortSignal),
    });
    expect(JSON.parse(String(init?.body))).toEqual({
      cardTemplateId: STATUS_CARD_TEMPLATE_ID,
      outTrackId: 'status-1',
      cardData: {
        cardParamMap: { content: 'hello', flowStatus: '2' },
      },
      callbackType: 'STREAM',
      imGroupOpenSpaceModel: { supportForward: true },
      imRobotOpenSpaceModel: { supportForward: true },
      openSpaceId: 'dtv1.card//IM_GROUP.cid-group',
      userIdType: 1,
      imGroupOpenDeliverModel: {
        robotCode: 'robot-code',
        extension: { dynamicSummary: 'true' },
      },
    });
  });

  // 【補足】個人チャット（isGroup: false）宛ては IM_ROBOT 空間として配信されることを確認する。
  it('creates and delivers a direct question card', async () => {
    await createClient().createAndDeliver({
      templateId: QUESTION_CARD_TEMPLATE_ID,
      outTrackId: 'question-1',
      target: { chatId: 'user-1', isGroup: false },
      cardParamMap: { form: { fields: [] } },
    });

    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]?.body))).toMatchObject(
      {
        openSpaceId: 'dtv1.card//IM_ROBOT.user-1',
        imRobotOpenDeliverModel: {
          spaceType: 'IM_ROBOT',
          robotCode: 'robot-code',
          extension: { dynamicSummary: 'true' },
        },
      },
    );
  });

  // 【補足】ストリーミング更新は差分ではなく毎回「全文スナップショット」（isFull: true）を送る契約。
  // guid はリクエストごとの一意 ID。finalize: false なら isFinalize: false（まだ続きがある）。
  it('opens or updates streaming with the DingTalk full-snapshot contract', async () => {
    await createClient().openOrUpdateStream({
      outTrackId: 'status-1',
      key: 'content',
      content: 'snapshot',
      finalize: false,
    });

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('https://api.dingtalk.com/v1.0/card/streaming');
    expect(init?.method).toBe('PUT');
    expect(JSON.parse(String(init?.body))).toMatchObject({
      outTrackId: 'status-1',
      guid: expect.any(String),
      key: 'content',
      content: 'snapshot',
      isFull: true,
      isFinalize: false,
      isError: false,
    });
  });

  // 【補足】カード変数の更新（PUT /card/instances）。値は文字列化し、updateCardDataByKey: true で
  // 指定したキーだけを更新する（他の変数を消さない）ことを確認する。
  it('updates instance variables as strings', async () => {
    await createClient().updateInstance({
      outTrackId: 'status-1',
      cardParamMap: { flowStatus: 3, content: 'done' },
    });

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('https://api.dingtalk.com/v1.0/card/instances');
    expect(init?.method).toBe('PUT');
    expect(JSON.parse(String(init?.body))).toEqual({
      outTrackId: 'status-1',
      cardData: {
        cardParamMap: { flowStatus: '3', content: 'done' },
      },
      cardUpdateOptions: { updateCardDataByKey: true },
    });
  });

  // 【補足】失敗は 2 種類ある: HTTP エラー（403 など）と、HTTP 200 でも受信者ごとの配信結果
  // deliverResults に success: false が入っている場合。どちらも例外にし、後者はテンプレート ID と
  // errorMsg をメッセージに含める（原因調査のため）。
  it('rejects HTTP and per-recipient delivery failures', async () => {
    fetchMock.mockResolvedValueOnce(response({ message: 'forbidden' }, 403));
    await expect(
      createClient().updateInstance({
        outTrackId: 'status-1',
        cardParamMap: {},
      }),
    ).rejects.toThrow('HTTP 403');

    fetchMock.mockResolvedValueOnce(
      response({
        result: {
          deliverResults: [{ success: false, errorMsg: 'template denied' }],
        },
      }),
    );
    await expect(
      createClient().createAndDeliver({
        templateId: QUESTION_CARD_TEMPLATE_ID,
        outTrackId: 'question-1',
        target: { chatId: 'user-1', isGroup: false },
        cardParamMap: {},
      }),
    ).rejects.toThrow(`${QUESTION_CARD_TEMPLATE_ID}: template denied`);
  });

  // 【補足】受信者ごとの配信失敗はテンプレート拒否など恒久的な原因なので、再試行しても無駄 → retryable: false。
  // 呼び出し側はこの retryable フラグで再試行するかどうかを決める。
  it('classifies a per-recipient delivery failure as non-retryable', async () => {
    fetchMock.mockResolvedValueOnce(
      response({
        result: {
          deliverResults: [{ success: false, errorMsg: 'template denied' }],
        },
      }),
    );

    const request = createClient().createAndDeliver({
      templateId: STATUS_CARD_TEMPLATE_ID,
      outTrackId: 'status-1',
      target: { chatId: 'cid-1', isGroup: true },
      cardParamMap: {},
    });

    await expect(request).rejects.toBeInstanceOf(DingtalkCardRequestError);
    await expect(request).rejects.toMatchObject({ retryable: false });
  });

  // 【補足】タイムアウト（408）・Too Early（425）・レート制限（429）・サーバーエラー（5xx）は
  // 一時的な障害なので retryable: true に分類されることを確認する。
  it.each([408, 425, 429, 500, 503])(
    'classifies HTTP %s as retryable',
    async (status) => {
      fetchMock.mockResolvedValueOnce(response({}, status));

      await expect(
        createClient().updateInstance({
          outTrackId: 'status-1',
          cardParamMap: {},
        }),
      ).rejects.toMatchObject<DingtalkCardRequestError>({
        retryable: true,
      });
    },
  );

  // 【補足】401（認証エラー）はトークン期限切れの可能性が高い。古いトークンを無効化（キャッシュ破棄）し、
  // 新しいトークンを取り直して 1 回だけ再送することを確認する。モックは 1 回目に古いトークン、
  // 2 回目に新しいトークンを返し、fetch は 401 → 200 の順で応答する。
  it('refreshes the access token and retries once on HTTP 401', async () => {
    const getAccessToken = vi
      .fn<() => Promise<string>>()
      .mockResolvedValueOnce('stale-token')
      .mockResolvedValueOnce('fresh-token');
    const invalidateAccessToken = vi.fn<(token: string) => void>();
    fetchMock
      .mockResolvedValueOnce(response({}, 401))
      .mockResolvedValueOnce(response());

    await createClient({
      getAccessToken,
      invalidateAccessToken,
    }).updateInstance({
      outTrackId: 'status-1',
      cardParamMap: {},
    });

    expect(invalidateAccessToken).toHaveBeenCalledOnce();
    expect(invalidateAccessToken).toHaveBeenCalledWith('stale-token');
    expect(
      fetchMock.mock.calls.map(
        ([, init]) =>
          (init?.headers as Record<string, string>)[
            'x-acs-dingtalk-access-token'
          ],
      ),
    ).toEqual(['stale-token', 'fresh-token']);
  });

  // 【補足】トークンを更新しても 401 が続く場合は無限ループせず、2 回の送信で諦めて非再試行エラーにする。
  it('stops after one token refresh when HTTP 401 persists', async () => {
    const invalidateAccessToken = vi.fn<(token: string) => void>();
    fetchMock.mockResolvedValue(response({}, 401));

    await expect(
      createClient({ invalidateAccessToken }).updateInstance({
        outTrackId: 'status-1',
        cardParamMap: {},
      }),
    ).rejects.toMatchObject<DingtalkCardRequestError>({ retryable: false });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(invalidateAccessToken).toHaveBeenCalledOnce();
  });

  // 【補足】リクエスト不正・権限なし・存在しない（400/403/404）は再試行しても結果が変わらないので retryable: false。
  it.each([400, 403, 404])(
    'classifies HTTP %s as non-retryable',
    async (status) => {
      fetchMock.mockResolvedValueOnce(response({}, status));

      await expect(
        createClient().updateInstance({
          outTrackId: 'status-1',
          cardParamMap: {},
        }),
      ).rejects.toMatchObject<DingtalkCardRequestError>({
        retryable: false,
      });
    },
  );
});

// 【補足】strictResponses オプションのテスト。managed モードでは受領記録を一度しか書けないため、
// 「例外が出なかった = 配信成功」とみなさず、成功が明示された応答だけを成功扱いにする。
// 判断できない応答は「結果不明（ambiguous）」として retryable: true の例外にする。
// Legacy（strictResponses なし）は従来どおり寛容に成功扱いすることも対比で確認する。
describe('DingtalkInteractiveCardClient strictResponses (H5e, R1-2)', () => {
  beforeEach(() => {
    fetchMock.mockReset();
  });

  function strictClient(): DingtalkInteractiveCardClient {
    return new DingtalkInteractiveCardClient({
      robotCode: 'robot-code',
      getAccessToken: vi.fn().mockResolvedValue('access-token'),
      invalidateAccessToken: vi.fn<(token: string) => void>(),
      fetch: fetchMock,
      strictResponses: true,
    });
  }

  const CREATE = {
    templateId: STATUS_CARD_TEMPLATE_ID,
    outTrackId: 'status-1',
    target: { chatId: 'user-1', isGroup: false },
    cardParamMap: { content: 'hello' },
  };

  // 【補足】Legacy の寛容モード: JSON でない 200 応答も deliverResults の無い応答も成功として解決する。
  it('tolerant (Legacy): a non-JSON 200 body and a missing deliverResults both resolve', async () => {
    fetchMock.mockResolvedValueOnce(new Response('not json', { status: 200 }));
    await expect(
      createClient().createAndDeliver(CREATE),
    ).resolves.toBeUndefined();
    fetchMock.mockResolvedValueOnce(response({ result: {} }));
    await expect(
      createClient().createAndDeliver(CREATE),
    ).resolves.toBeUndefined();
  });

  // 【補足】strict: 200 でもボディが読めなければ配信できたか不明なので例外（再試行可能）。
  it('strict: a non-JSON 200 body throws ambiguous', async () => {
    fetchMock.mockResolvedValueOnce(new Response('not json', { status: 200 }));
    await expect(
      strictClient().createAndDeliver(CREATE),
    ).rejects.toMatchObject<DingtalkCardRequestError>({ retryable: true });
  });

  // 【補足】strict: deliverResults が無い・空・result 自体が無い応答は配信の証拠にならないので例外。
  it.each([{ result: {} }, { result: { deliverResults: [] } }, {}])(
    'strict: a create answer without a success deliverResults throws ambiguous (%j)',
    async (body) => {
      fetchMock.mockResolvedValueOnce(response(body));
      await expect(
        strictClient().createAndDeliver(CREATE),
      ).rejects.toMatchObject<DingtalkCardRequestError>({ retryable: true });
    },
  );

  // 【補足】strict: success: true のエントリがあれば成功として解決する。
  it('strict: a confirmed deliverResults success resolves', async () => {
    fetchMock.mockResolvedValueOnce(
      response({ result: { deliverResults: [{ success: true }] } }),
    );
    await expect(
      strictClient().createAndDeliver(CREATE),
    ).resolves.toBeUndefined();
  });

  // 【補足】strict: 更新系（updateInstance）は配信ステップが無いので、読める 200 ボディなら成功、
  // 空ボディなど読めない応答は結果不明として例外にする。
  it('strict: an edit with a readable 200 body resolves, an unreadable one throws', async () => {
    fetchMock.mockResolvedValueOnce(response({ result: true }));
    await expect(
      strictClient().updateInstance({
        outTrackId: 'status-1',
        cardParamMap: {},
      }),
    ).resolves.toBeUndefined();
    fetchMock.mockResolvedValueOnce(new Response('', { status: 200 }));
    await expect(
      strictClient().updateInstance({
        outTrackId: 'status-1',
        cardParamMap: {},
      }),
    ).rejects.toMatchObject<DingtalkCardRequestError>({ retryable: true });
  });
});
