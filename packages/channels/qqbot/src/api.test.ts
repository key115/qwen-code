// 【補足】このファイルの役割: packages/channels/qqbot/src/api.ts（QQ Bot の REST API クライアント）のユニットテスト。
// 対象: アクセストークン取得、WebSocket ゲートウェイ URL の取得と検証、メッセージ送信・汎用 API 呼び出し、
// リッチメディア（画像・動画・音声・ファイル）の分割アップロード、エラーコード解析。
// グローバルの fetch をモックに差し替え、実際の HTTP 通信は一切行わない。各テストは
// 「どの URL に・どのメソッド/ヘッダー/ボディで」リクエストしたか、失敗時にどう例外/リトライするかを検証する。
// 特にセキュリティ上重要な点（エラーメッセージにレスポンス本文を含めない、ゲートウェイは wss://*.qq.com のみ許可、
// 署名付き URL へのアップロードに Bot トークンを付けない）を回帰テストで固定している。
import { describe, it, expect, vi, beforeEach } from 'vitest';

// 【補足】fetch のモック。vi.fn<typeof fetch>() で本物の fetch と同じ型を付け、mock.calls[n] から
// [url, init] を型付きで取り出せるようにしている。vi.stubGlobal() で globalThis.fetch を置き換える。
const { mockFetch } = vi.hoisted(() => ({
  mockFetch: vi.fn<typeof fetch>(),
}));

vi.stubGlobal('fetch', mockFetch);

// Mock AbortSignal.timeout — our mock fetch doesn't actually use the signal,
// so returning a simple object is sufficient.
//
// 日本語
// AbortSignal.timeout（一定時間後に中断される中断シグナルを作る API）をモック化する。
// モックの fetch はシグナルを実際には使わないので、単純なオブジェクトを返せば十分。
// 【補足】api.ts は fetch のタイムアウトに AbortSignal.timeout() を使う。本物だとタイマーが残るため差し替えている。
vi.stubGlobal(
  'AbortSignal',
  class {
    static timeout(_ms: number) {
      return { aborted: false } as AbortSignal;
    }
  },
);

// 【補足】グローバルのスタブを設定した後に動的 import でテスト対象を読み込む（読み込み時点でモックが有効になるように）。
const {
  QQ_FILE_TYPE,
  QQRichMediaError,
  fetchAccessToken,
  fetchGatewayUrl,
  getApiBase,
  parseQQErrorCode,
  requestQQApi,
  sendQQMessage,
  uploadQQRichMedia,
  validateGatewayUrl,
} = await import('./api.js');

// 【補足】fetch が返す Response の最小限の偽物を作るヘルパー。api.ts が使う ok / status / text() / json() /
// body.cancel() だけを実装し、`as unknown as Response` で型を合わせている。
// body に文字列を渡すとそのまま、オブジェクトを渡すと JSON 文字列としてレスポンス本文になる。
function mockResponse(ok: boolean, status: number, body: unknown): Response {
  return {
    ok,
    status,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
    json: async () => (typeof body === 'string' ? JSON.parse(body) : body),
    // body?.cancel() is a no-op in tests — fetchAccessToken now calls
    // resp.body?.cancel() in the error path to drain Undici connections.
    // 日本語: テストでは body?.cancel() は何もしない。fetchAccessToken はエラー時に
    // resp.body?.cancel() を呼び、Undici（Node.js 組み込み fetch の実装）のコネクションを解放するようになったため。
    body: {
      cancel: async () => undefined,
    },
  } as unknown as Response;
}

// 【補足】本番/サンドボックス（QQ の開発用テスト環境）で API のベース URL が切り替わることを検証する。
describe('getApiBase', () => {
  it('returns production host when sandbox is false', () => {
    expect(getApiBase(false)).toBe('https://api.sgroup.qq.com');
  });

  it('returns sandbox host when sandbox is true', () => {
    expect(getApiBase(true)).toBe('https://sandbox.api.sgroup.qq.com');
  });
});

// 【補足】メッセージ送信（POST）の検証。QQ Bot API の認証ヘッダーは `Authorization: QQBot <token>` 形式で、
// 一般的な Bearer ではない点に注意。戻り値は Response をそのまま返し、ステータス判定は呼び出し元
// （QQChannel.ts）に任せる設計であることも確認する。
describe('sendQQMessage', () => {
  // 【補足】vi.clearAllMocks() で呼び出し履歴を消し、既定では 200 OK を返すようにしておく。
  beforeEach(() => {
    vi.clearAllMocks();
    mockFetch.mockResolvedValue(mockResponse(true, 200, ''));
  });

  it('sends POST with JSON body and correct headers', async () => {
    await sendQQMessage(
      'https://api.example.com',
      '/v2/users/abc/messages',
      'token-123',
      { content: 'hello', msg_type: 0 },
    );

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe('https://api.example.com/v2/users/abc/messages');
    expect(init?.method).toBe('POST');
    expect((init?.headers as Record<string, string>)?.['Content-Type']).toBe(
      'application/json',
    );
    expect((init?.headers as Record<string, string>)?.['Authorization']).toBe(
      'QQBot token-123',
    );
    expect(init?.body).toBe(JSON.stringify({ content: 'hello', msg_type: 0 }));
  });

  it('returns the fetch Response directly', async () => {
    const fake = mockResponse(true, 200, '');
    mockFetch.mockResolvedValue(fake);

    const resp = await sendQQMessage(
      'https://api.example.com',
      '/v2/groups/g123/messages',
      'tok',
      { content: 'hi', msg_type: 0 },
    );

    expect(resp).toBe(fake);
  });
});

// 【補足】任意メソッドの汎用 API 呼び出しの検証。GET/DELETE ではボディも Content-Type も付けないこと
// （不要な Content-Type を付けると一部 API が拒否しうる）、DELETE がメッセージ撤回（recall）に使われることを確認する。
describe('requestQQApi', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFetch.mockResolvedValue(mockResponse(true, 200, ''));
  });

  it('sends GET without a body or Content-Type', async () => {
    await requestQQApi(
      'https://api.example.com',
      'GET',
      '/v2/groups/g123/info',
      'tok',
    );

    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe('https://api.example.com/v2/groups/g123/info');
    expect(init?.method).toBe('GET');
    expect(init?.body).toBeUndefined();
    expect(
      (init?.headers as Record<string, string>)?.['Content-Type'],
    ).toBeUndefined();
    expect((init?.headers as Record<string, string>)?.['Authorization']).toBe(
      'QQBot tok',
    );
  });

  it('sends DELETE for message recall without a body', async () => {
    await requestQQApi(
      'https://api.example.com',
      'DELETE',
      '/v2/groups/g123/messages/m456',
      'tok',
    );

    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe('https://api.example.com/v2/groups/g123/messages/m456');
    expect(init?.method).toBe('DELETE');
    expect(init?.body).toBeUndefined();
  });

  it('returns the fetch Response directly', async () => {
    const fake = mockResponse(true, 200, '');
    mockFetch.mockResolvedValue(fake);

    const resp = await requestQQApi(
      'https://api.example.com',
      'GET',
      '/v2/groups/g123/status',
      'tok',
    );

    expect(resp).toBe(fake);
  });
});

// 【補足】appId + clientSecret でのアクセストークン取得（https://bots.qq.com/app/getAppAccessToken）の検証。
// 成功時の値の変換（access_token → accessToken）、expires_in 欠落時の既定値 7200 秒、
// HTTP エラーやトークン欠落時の例外を確認する。
describe('fetchAccessToken', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns access token on success', async () => {
    mockFetch.mockResolvedValue(
      mockResponse(true, 200, {
        access_token: 'tok-abc',
        expires_in: 7200,
      }),
    );

    const result = await fetchAccessToken('app-id', 'secret');
    expect(result).toEqual({ accessToken: 'tok-abc', expiresIn: 7200 });
  });

  it('defaults expiresIn to 7200 when missing', async () => {
    mockFetch.mockResolvedValue(
      mockResponse(true, 200, { access_token: 'tok-no-exp' }),
    );

    const result = await fetchAccessToken('app-id', 'secret');
    expect(result).toEqual({ accessToken: 'tok-no-exp', expiresIn: 7200 });
  });

  // 【補足】エラーメッセージはログやユーザー向け表示に出るため、認証エラーのレスポンス本文
  // （機密情報を含みうる）を混ぜないことをセキュリティ回帰テストとして固定している。
  it('throws on HTTP error with exact status-only message (no body leak)', async () => {
    mockFetch.mockResolvedValue(mockResponse(false, 401, 'unauthorized-body'));

    // Exact regex: the message must NOT contain the response body — a
    // regression that reintroduces `: ${body}` would fail this assertion.
    // 日本語: 完全一致の正規表現（^...$）で検査する。メッセージにレスポンス本文を含めてはならない。
    // `: ${body}` を付け足すような退行（regression）が起きればこのアサーションが失敗する。
    await expect(fetchAccessToken('bad', 'bad')).rejects.toThrow(
      /^QQ Bot token request failed \(HTTP 401\)$/,
    );
  });

  it('throws when response is missing access_token', async () => {
    mockFetch.mockResolvedValue(mockResponse(true, 200, { other: 'data' }));

    await expect(fetchAccessToken('app-id', 'secret')).rejects.toThrow(
      'QQ Bot token response missing access_token',
    );
  });

  // 【補足】リクエストボディのキー名は API 仕様どおり `clientSecret`（コード内の呼び名 appSecret ではない）。
  it('sends appId and clientSecret in JSON body', async () => {
    mockFetch.mockResolvedValue(
      mockResponse(true, 200, {
        access_token: 'tok',
        expires_in: 3600,
      }),
    );

    await fetchAccessToken('my-app', 'my-secret');

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe('https://bots.qq.com/app/getAppAccessToken');
    expect(init?.method).toBe('POST');
    const body = JSON.parse(init?.body as string);
    expect(body).toEqual({ appId: 'my-app', clientSecret: 'my-secret' });
  });
});

// 【補足】WebSocket ゲートウェイ URL（GET /gateway）の取得を検証する。QQ Bot はこの URL に WebSocket で接続して
// イベント（受信メッセージ等）を受け取る。sandbox フラグで問い合わせ先ホストが変わること、
// HTTP エラーや url 欠落で例外になることを確認する。
describe('fetchGatewayUrl', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns WebSocket URL from production gateway', async () => {
    mockFetch.mockResolvedValue(
      mockResponse(true, 200, { url: 'wss://gateway.qq.com/ws' }),
    );

    const url = await fetchGatewayUrl('tok', false);
    expect(url).toBe('wss://gateway.qq.com/ws');
    expect(mockFetch).toHaveBeenCalledWith(
      'https://api.sgroup.qq.com/gateway',
      expect.objectContaining({
        headers: { Authorization: 'QQBot tok' },
      }),
    );
  });

  it('uses sandbox gateway when sandbox is true', async () => {
    mockFetch.mockResolvedValue(
      mockResponse(true, 200, { url: 'wss://sandbox.gateway.qq.com/ws' }),
    );

    await fetchGatewayUrl('tok', true);
    expect(mockFetch).toHaveBeenCalledWith(
      'https://sandbox.api.sgroup.qq.com/gateway',
      expect.anything(),
    );
  });

  it('throws on HTTP error', async () => {
    mockFetch.mockResolvedValue(mockResponse(false, 500, 'server error'));

    await expect(fetchGatewayUrl('tok', false)).rejects.toThrow(
      'QQ Bot gateway request failed (HTTP 500)',
    );
  });

  it('throws when response is missing url field', async () => {
    mockFetch.mockResolvedValue(mockResponse(true, 200, {}));

    await expect(fetchGatewayUrl('tok', false)).rejects.toThrow(
      'QQ Bot gateway response missing WebSocket URL',
    );
  });
});

// 【補足】ゲートウェイ URL の検証ロジック単体のテスト。接続後に IDENTIFY でアクセストークンを送るため、
// 接続先を誤るとトークンが漏れる。そのため次を強制する:
// 1) wss://（TLS 付き WebSocket）のみ許可し、https:// / http:// / ws:// は拒否
// 2) ホスト名は *.qq.com のみ許可。*.tencentcs.com（Tencent Cloud API Gateway の既定ドメインで、
//    第三者でも取得できる）や *.tencent.com のような広いサフィックスは拒否
// 3) URL に埋め込まれた userinfo（user:password@）は除去して返す（ログ等への資格情報漏れ防止）
describe('validateGatewayUrl', () => {
  it('rejects https URLs', () => {
    expect(() => validateGatewayUrl('https://gateway.qq.com/ws')).toThrow(
      'wss://',
    );
  });

  it('rejects http URLs', () => {
    expect(() => validateGatewayUrl('http://gateway.qq.com/ws')).toThrow(
      'wss://',
    );
  });

  it('rejects ws URLs', () => {
    expect(() => validateGatewayUrl('ws://gateway.qq.com/ws')).toThrow(
      'wss://',
    );
  });

  it('accepts valid wss URL on *.qq.com', () => {
    const url = 'wss://api.sgroup.qq.com/ws';
    expect(validateGatewayUrl(url)).toBe(url);
  });

  it('accepts sandbox wss URL on *.qq.com', () => {
    const url = 'wss://sandbox.api.sgroup.qq.com/ws';
    expect(validateGatewayUrl(url)).toBe(url);
  });

  it('rejects *.tencentcs.com (attacker-controlled Tencent Cloud API Gateway)', () => {
    const url = 'wss://service-apigw.tencentcs.com/ws';
    expect(() => validateGatewayUrl(url)).toThrow('unexpected hostname');
  });

  it('rejects *.tencent.com (broad suffix)', () => {
    const url = 'wss://malicious.tencent.com/ws';
    expect(() => validateGatewayUrl(url)).toThrow('unexpected hostname');
  });

  it('rejects unknown hostname', () => {
    const url = 'wss://evil.example.com/ws';
    expect(() => validateGatewayUrl(url)).toThrow('unexpected hostname');
  });

  it('rejects invalid URLs', () => {
    expect(() => validateGatewayUrl('not a valid url')).toThrow(
      'not a valid URL',
    );
  });

  it('strips userinfo from valid wss URL with embedded credentials', () => {
    const url = 'wss://user:password@gateway.qq.com/ws';
    const result = validateGatewayUrl(url);
    expect(result).toBe('wss://gateway.qq.com/ws');
    expect(result).not.toContain('user');
    expect(result).not.toContain('password');
  });
});

// 【補足】fetchGatewayUrl() が API から受け取った URL を必ず validateGatewayUrl() に通していることの結合テスト。
// /gateway のレスポンスが改ざん・誤誘導された場合でも、危険な URL を返さずに例外になることを確認する。
describe('fetchGatewayUrl + validateGatewayUrl integration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('rejects when API returns a non-wss URL (http://)', async () => {
    mockFetch.mockResolvedValue(
      mockResponse(true, 200, { url: 'http://gateway.qq.com/ws' }),
    );

    await expect(fetchGatewayUrl('tok', false)).rejects.toThrow('wss://');
  });

  it('rejects when API returns a non-wss URL (ws://)', async () => {
    mockFetch.mockResolvedValue(
      mockResponse(true, 200, { url: 'ws://gateway.qq.com/ws' }),
    );

    await expect(fetchGatewayUrl('tok', false)).rejects.toThrow('wss://');
  });

  it('rejects when API returns a *.tencentcs.com wss:// URL', async () => {
    mockFetch.mockResolvedValue(
      mockResponse(true, 200, {
        url: 'wss://bot-123.apigw.tencentcs.com/ws',
      }),
    );

    await expect(fetchGatewayUrl('tok', false)).rejects.toThrow(
      'unexpected hostname',
    );
  });

  it('rejects when API returns an invalid URL', async () => {
    mockFetch.mockResolvedValue(
      mockResponse(true, 200, { url: 'not a valid url' }),
    );

    await expect(fetchGatewayUrl('tok', false)).rejects.toThrow(
      'not a valid URL',
    );
  });

  it('accepts when API returns a valid wss:// URL', async () => {
    mockFetch.mockResolvedValue(
      mockResponse(true, 200, { url: 'wss://api.sgroup.qq.com/ws' }),
    );

    await expect(fetchGatewayUrl('tok', false)).resolves.toBe(
      'wss://api.sgroup.qq.com/ws',
    );
  });
});

// 【補足】リッチメディアの分割アップロード（uploadQQRichMedia）のテスト。フローは次の 4 段階:
// 1) upload_prepare: ファイルサイズ・md5・sha1・md5_10m を送り、upload_id とパート一覧（署名付き URL）を得る
// 2) 各パートを署名付き URL（COS = Tencent Cloud のオブジェクトストレージ）へ PUT
// 3) upload_part_finish: パートごとの完了を md5 付きで通知
// 4) merge（POST /v2/{users|groups}/{chatId}/files）: 結合してメディアハンドル file_info と ttl を得る
// mockFetch.mockResolvedValueOnce() を呼び出し順に積み、上記の各段階のレスポンスを 1 つずつ返す。
// 失敗系では、リトライ可能な失敗（40093001 / 850027、HTTP 429、5xx、通信エラー）だけが再試行され、
// それ以外は QQRichMediaError（stage / status / code を持つ）で即座に失敗することを検証する。
// 【補足】リトライ間隔は本物の setTimeout（約 1 秒）を待つため、リトライ系テストは少し時間がかかる。
describe('uploadQQRichMedia', () => {
  const bytes = Buffer.from('file body');
  const base = 'https://api.sgroup.qq.com';

  // 【補足】既定の引数（1 対 1 チャット 'CHAT' に 'report.txt' を file 種別で送る）で uploadQQRichMedia を呼ぶヘルパー。
  // Partial<Parameters<typeof uploadQQRichMedia>[0]> は「関数の第 1 引数の型の、全プロパティを省略可能にした型」。
  // テストごとに変えたい項目だけを overrides で上書きする。
  function upload(
    overrides: Partial<Parameters<typeof uploadQQRichMedia>[0]> = {},
  ) {
    return uploadQQRichMedia({
      base,
      accessToken: 'tok',
      scope: 'users',
      chatId: 'CHAT',
      fileName: 'report.txt',
      bytes,
      fileType: QQ_FILE_TYPE.file,
      ...overrides,
    });
  }

  // 【補足】upload_prepare の成功レスポンス本文を組み立てるヘルパー。parts にはパート番号・署名付き URL・
  // パートのバイト数を渡す。upload_config.retry_delay=1 は「リトライ間隔 1 秒」の指定。
  function prepareBody(
    parts: Array<{ index: number; url: string; size: number }>,
  ) {
    return {
      upload_id: 'upload-1',
      block_size: 10485760,
      parts: parts.map((part) => ({
        index: part.index,
        presigned_url: part.url,
        block_size: part.size,
      })),
      upload_config: { concurrency: 1, retry_timeout: 300, retry_delay: 1 },
    };
  }

  beforeEach(() => {
    // clearAllMocks keeps queued mockResolvedValueOnce responses, so one failing
    // case would leak its queue into the next one; reset drops the queue.
    // 日本語: clearAllMocks は積まれた mockResolvedValueOnce のレスポンスを残すため、あるテストが途中で失敗すると
    // 余ったレスポンスが次のテストに漏れる。mockReset なら積まれたキューも破棄される。
    mockFetch.mockReset();
  });

  // 【補足】it.each はパラメータ化テスト（JUnit の @ParameterizedTest 相当）。各ファイル種別の数値コード
  // （image=1, video=2, voice=3, file=4）が prepare（calls[0]）と merge（calls[3]）の両方に送られることを確認する。
  it.each([
    [QQ_FILE_TYPE.image, 1],
    [QQ_FILE_TYPE.video, 2],
    [QQ_FILE_TYPE.voice, 3],
    [QQ_FILE_TYPE.file, 4],
  ])(
    'sends file_type %i in both the prepare and the merge body',
    async (fileType, expected) => {
      mockFetch
        .mockResolvedValueOnce(
          mockResponse(
            true,
            200,
            prepareBody([
              { index: 1, url: 'https://cos.test/p1', size: bytes.length },
            ]),
          ),
        )
        .mockResolvedValueOnce(mockResponse(true, 200, ''))
        .mockResolvedValueOnce(mockResponse(true, 200, {}))
        .mockResolvedValueOnce(
          mockResponse(true, 200, { file_info: 'FILE-INFO', ttl: 0 }),
        );

      await upload({ fileType });

      expect(
        JSON.parse(String(mockFetch.mock.calls[0]![1]?.body)),
      ).toMatchObject({ file_type: expected });
      expect(
        JSON.parse(String(mockFetch.mock.calls[3]![1]?.body)),
      ).toMatchObject({ file_type: expected });
    },
  );

  // 【補足】正常系の全段階を通し、各リクエストの URL とボディを 1 つずつ検証する。
  // merge の srv_send_msg=false は「アップロードだけしてユーザーへはまだ送らない」指定（送信は呼び出し元が別途行う）。
  it('walks prepare → PUT → part_finish → merge and returns the handle', async () => {
    mockFetch
      .mockResolvedValueOnce(
        mockResponse(
          true,
          200,
          prepareBody([
            { index: 1, url: 'https://cos.test/p1', size: bytes.length },
          ]),
        ),
      )
      .mockResolvedValueOnce(mockResponse(true, 200, ''))
      .mockResolvedValueOnce(mockResponse(true, 200, {}))
      .mockResolvedValueOnce(
        mockResponse(true, 200, { file_info: 'FILE-INFO', ttl: 86400 }),
      );

    await expect(upload()).resolves.toEqual({
      fileInfo: 'FILE-INFO',
      ttl: 86400,
    });

    expect(mockFetch).toHaveBeenCalledTimes(4);
    const [prepareUrl, prepareInit] = mockFetch.mock.calls[0]!;
    expect(prepareUrl).toBe(`${base}/v2/users/CHAT/upload_prepare`);
    expect(JSON.parse(String(prepareInit?.body))).toEqual({
      file_type: 4,
      file_size: String(bytes.length),
      file_name: 'report.txt',
      md5: expect.any(String),
      sha1: expect.any(String),
      md5_10m: expect.any(String),
    });

    const [partUrl, partInit] = mockFetch.mock.calls[1]!;
    expect(partUrl).toBe('https://cos.test/p1');
    expect(partInit?.method).toBe('PUT');
    // The presigned URL carries its own signature; the bot token must not leak
    // onto the COS request.
    // 日本語: 署名付き URL（presigned URL）は URL 自体に署名を含むので認証ヘッダーは不要。
    // Bot トークンを COS へのリクエストに付けて外部ストレージへ漏らしてはならない。
    expect(partInit?.headers).toBeUndefined();

    const [finishUrl, finishInit] = mockFetch.mock.calls[2]!;
    expect(finishUrl).toBe(`${base}/v2/users/CHAT/upload_part_finish`);
    expect(JSON.parse(String(finishInit?.body))).toEqual({
      upload_id: 'upload-1',
      part_index: 1,
      block_size: bytes.length,
      md5: expect.any(String),
    });

    const [mergeUrl, mergeInit] = mockFetch.mock.calls[3]!;
    expect(mergeUrl).toBe(`${base}/v2/users/CHAT/files`);
    expect(JSON.parse(String(mergeInit?.body))).toEqual({
      upload_id: 'upload-1',
      file_type: 4,
      file_name: 'report.txt',
      srv_send_msg: false,
    });
  });

  // 【補足】md5_10m はファイル先頭 10002432 バイト（約 10MB）だけの md5 で、プラットフォームが要求する値。
  // それより大きいファイルでは全体の md5 と異なる値になることを確認する（32 文字 = 16 進表記の md5）。
  it('computes md5_10m over the first 10002432 bytes only', async () => {
    const big = Buffer.alloc(10002432 + 10, 7);
    mockFetch
      .mockResolvedValueOnce(
        mockResponse(
          true,
          200,
          prepareBody([
            { index: 1, url: 'https://cos.test/p1', size: big.length },
          ]),
        ),
      )
      .mockResolvedValueOnce(mockResponse(true, 200, ''))
      .mockResolvedValueOnce(mockResponse(true, 200, {}))
      .mockResolvedValueOnce(
        mockResponse(true, 200, { file_info: 'FI', ttl: 0 }),
      );

    await upload({ bytes: big });

    const body = JSON.parse(String(mockFetch.mock.calls[0]![1]?.body)) as {
      md5: string;
      md5_10m: string;
    };
    expect(body.md5_10m).not.toBe(body.md5);
    expect(body.md5_10m).toHaveLength(32);
  });

  // 【補足】part_finish がリトライ可能コード 40093001 で失敗 → 再試行で成功し、fetch が計 5 回呼ばれることを確認する。
  it('retries the retryable 40093001 part_finish failure', async () => {
    mockFetch
      .mockResolvedValueOnce(
        mockResponse(
          true,
          200,
          prepareBody([
            { index: 1, url: 'https://cos.test/p1', size: bytes.length },
          ]),
        ),
      )
      .mockResolvedValueOnce(mockResponse(true, 200, ''))
      .mockResolvedValueOnce(
        mockResponse(false, 400, { code: 40093001, message: 'retry' }),
      )
      .mockResolvedValueOnce(mockResponse(true, 200, {}))
      .mockResolvedValueOnce(
        mockResponse(true, 200, { file_info: 'FI', ttl: 0 }),
      );

    await expect(upload()).resolves.toEqual({ fileInfo: 'FI', ttl: 0 });
    expect(mockFetch).toHaveBeenCalledTimes(5);
  });

  // 【補足】2 パートに分かれる場合、各パートの開始位置を前パートまでのサイズの累積（オフセット）で決め、
  // 2 つ目の PUT が後半のバイト列だけを送ること、part_finish がパートごとの md5 と正しい part_index を持つことを確認する。
  // 呼び出し順: [0]prepare [1]PUT p1 [2]finish p1 [3]PUT p2 [4]finish p2 [5]merge
  it('splits parts by cumulative offsets and hashes each slice', async () => {
    const first = bytes.subarray(0, 4);
    const second = bytes.subarray(4);
    mockFetch
      .mockResolvedValueOnce(
        mockResponse(
          true,
          200,
          prepareBody([
            { index: 1, url: 'https://cos.test/p1', size: first.length },
            { index: 2, url: 'https://cos.test/p2', size: second.length },
          ]),
        ),
      )
      .mockResolvedValueOnce(mockResponse(true, 200, ''))
      .mockResolvedValueOnce(mockResponse(true, 200, {}))
      .mockResolvedValueOnce(mockResponse(true, 200, ''))
      .mockResolvedValueOnce(mockResponse(true, 200, {}))
      .mockResolvedValueOnce(
        mockResponse(true, 200, { file_info: 'FI', ttl: 0 }),
      );

    await upload();

    const secondPut = mockFetch.mock.calls[3]!;
    expect(secondPut[0]).toBe('https://cos.test/p2');
    expect(Buffer.from(secondPut[1]?.body as Uint8Array).toString()).toBe(
      second.toString(),
    );
    const firstFinish = JSON.parse(
      String(mockFetch.mock.calls[2]![1]?.body),
    ) as { md5: string; part_index: number };
    const secondFinish = JSON.parse(
      String(mockFetch.mock.calls[4]![1]?.body),
    ) as { md5: string; part_index: number };
    expect(firstFinish.part_index).toBe(1);
    expect(secondFinish.part_index).toBe(2);
    expect(firstFinish.md5).not.toBe(secondFinish.md5);
  });

  // 【補足】prepare がパートを 1 つも返さない異常応答では、それ以上リクエストせず QQRichMediaError で失敗する。
  it('rejects when prepare returns no parts', async () => {
    mockFetch.mockResolvedValueOnce(
      mockResponse(true, 200, {
        upload_id: 'u',
        block_size: 10485760,
        parts: [],
      }),
    );

    await expect(upload()).rejects.toBeInstanceOf(QQRichMediaError);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  // 【補足】パートの合計サイズ（2 バイト）がファイルサイズ（'file body' = 9 バイト）に満たない場合、
  // 全パートの PUT/finish の後に検出して merge を呼ばずに失敗する（中途半端なファイルを結合しない）。
  it('rejects when the parts do not cover the file', async () => {
    mockFetch
      .mockResolvedValueOnce(
        mockResponse(
          true,
          200,
          prepareBody([{ index: 1, url: 'https://cos.test/p1', size: 2 }]),
        ),
      )
      .mockResolvedValueOnce(mockResponse(true, 200, ''))
      .mockResolvedValueOnce(mockResponse(true, 200, {}));

    await expect(upload()).rejects.toThrow(/cover 2 of 9 bytes/);
    // Nothing is merged when the split does not add up.
    // 日本語: 分割の合計が合わないときは何も merge しない。
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  // 【補足】merge が成功ステータスでも file_info（以降のメッセージ送信で使うメディアハンドル）が無ければ失敗扱い。
  it('rejects when the merge returns no file_info', async () => {
    mockFetch
      .mockResolvedValueOnce(
        mockResponse(
          true,
          200,
          prepareBody([
            { index: 1, url: 'https://cos.test/p1', size: bytes.length },
          ]),
        ),
      )
      .mockResolvedValueOnce(mockResponse(true, 200, ''))
      .mockResolvedValueOnce(mockResponse(true, 200, {}))
      .mockResolvedValueOnce(mockResponse(true, 200, { ttl: 10 }));

    await expect(upload()).rejects.toThrow(/no file_info/);
  });

  // 【補足】リトライ不可のエラー（850031 = ファイルが大きすぎる等）は 1 回で諦め、例外に段階（stage）・HTTP ステータス・
  // プラットフォームのエラーコードを載せる。呼び出し元（QQChannel.ts）はこのコードでユーザー向けの説明を出し分ける。
  it('carries the platform error code on a non-retryable failure', async () => {
    mockFetch.mockResolvedValueOnce(
      mockResponse(false, 400, { code: 850031, message: 'too large' }),
    );

    await expect(upload()).rejects.toMatchObject({
      stage: 'prepare',
      status: 400,
      code: 850031,
    });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  // 【補足】40093002（そのチャットの 1 日のファイル送信上限に到達）は 40093001 と似たコードだがリトライしても無駄なので対象外。merge が 1 回で失敗する（計 4 回）ことを確認。
  it('does not retry a non-retryable merge failure', async () => {
    mockFetch
      .mockResolvedValueOnce(
        mockResponse(
          true,
          200,
          prepareBody([
            { index: 1, url: 'https://cos.test/p1', size: bytes.length },
          ]),
        ),
      )
      .mockResolvedValueOnce(mockResponse(true, 200, ''))
      .mockResolvedValueOnce(mockResponse(true, 200, {}))
      .mockResolvedValueOnce(
        mockResponse(false, 400, { code: 40093002, message: 'quota' }),
      );

    await expect(upload()).rejects.toMatchObject({ code: 40093002 });
    expect(mockFetch).toHaveBeenCalledTimes(4);
  });

  // 【補足】以下 4 件は各段階・各種のリトライ可能な失敗が 1 回だけ起きる場合に、再試行で成功する（fetch 計 5 回）ことを確認する:
  // prepare の 40093001 / 850027（「後で再試行」）、PUT の HTTP 429 / 通信エラー（socket hang up）、part_finish の HTTP 500。
  it('retries upload_prepare on the retryable 40093001', async () => {
    mockFetch
      .mockResolvedValueOnce(
        mockResponse(false, 400, { code: 40093001, message: 'retry' }),
      )
      .mockResolvedValueOnce(
        mockResponse(
          true,
          200,
          prepareBody([
            { index: 1, url: 'https://cos.test/p1', size: bytes.length },
          ]),
        ),
      )
      .mockResolvedValueOnce(mockResponse(true, 200, ''))
      .mockResolvedValueOnce(mockResponse(true, 200, {}))
      .mockResolvedValueOnce(
        mockResponse(true, 200, { file_info: 'FI', ttl: 0 }),
      );

    await expect(upload()).resolves.toEqual({ fileInfo: 'FI', ttl: 0 });
    expect(mockFetch).toHaveBeenCalledTimes(5);
  });

  it('retries upload_prepare on 850027', async () => {
    mockFetch
      .mockResolvedValueOnce(
        mockResponse(false, 400, { code: 850027, message: 'later' }),
      )
      .mockResolvedValueOnce(
        mockResponse(
          true,
          200,
          prepareBody([
            { index: 1, url: 'https://cos.test/p1', size: bytes.length },
          ]),
        ),
      )
      .mockResolvedValueOnce(mockResponse(true, 200, ''))
      .mockResolvedValueOnce(mockResponse(true, 200, {}))
      .mockResolvedValueOnce(
        mockResponse(true, 200, { file_info: 'FI', ttl: 0 }),
      );

    await expect(upload()).resolves.toEqual({ fileInfo: 'FI', ttl: 0 });
    expect(mockFetch).toHaveBeenCalledTimes(5);
  });

  it('retries a part PUT rejected with 429', async () => {
    mockFetch
      .mockResolvedValueOnce(
        mockResponse(
          true,
          200,
          prepareBody([
            { index: 1, url: 'https://cos.test/p1', size: bytes.length },
          ]),
        ),
      )
      .mockResolvedValueOnce(mockResponse(false, 429, 'slow down'))
      .mockResolvedValueOnce(mockResponse(true, 200, ''))
      .mockResolvedValueOnce(mockResponse(true, 200, {}))
      .mockResolvedValueOnce(
        mockResponse(true, 200, { file_info: 'FI', ttl: 0 }),
      );

    await expect(upload()).resolves.toEqual({ fileInfo: 'FI', ttl: 0 });
    expect(mockFetch).toHaveBeenCalledTimes(5);
  });

  it('retries a part PUT that fails at the transport', async () => {
    mockFetch
      .mockResolvedValueOnce(
        mockResponse(
          true,
          200,
          prepareBody([
            { index: 1, url: 'https://cos.test/p1', size: bytes.length },
          ]),
        ),
      )
      .mockRejectedValueOnce(new Error('socket hang up'))
      .mockResolvedValueOnce(mockResponse(true, 200, ''))
      .mockResolvedValueOnce(mockResponse(true, 200, {}))
      .mockResolvedValueOnce(
        mockResponse(true, 200, { file_info: 'FI', ttl: 0 }),
      );

    await expect(upload()).resolves.toEqual({ fileInfo: 'FI', ttl: 0 });
    expect(mockFetch).toHaveBeenCalledTimes(5);
  });

  it('retries a part_finish rejected with 500', async () => {
    mockFetch
      .mockResolvedValueOnce(
        mockResponse(
          true,
          200,
          prepareBody([
            { index: 1, url: 'https://cos.test/p1', size: bytes.length },
          ]),
        ),
      )
      .mockResolvedValueOnce(mockResponse(true, 200, ''))
      .mockResolvedValueOnce(mockResponse(false, 500, 'boom'))
      .mockResolvedValueOnce(mockResponse(true, 200, {}))
      .mockResolvedValueOnce(
        mockResponse(true, 200, { file_info: 'FI', ttl: 0 }),
      );

    await expect(upload()).resolves.toEqual({ fileInfo: 'FI', ttl: 0 });
    expect(mockFetch).toHaveBeenCalledTimes(5);
  });
});

// 【補足】エラーレスポンス本文からプラットフォームのエラーコードを取り出す処理の検証。エンドポイントにより
// `code` と `err_code` のどちらで返るか異なるので両方を読む。JSON でない本文やコードが無い本文では undefined。
describe('parseQQErrorCode', () => {
  it('reads code and err_code', () => {
    expect(parseQQErrorCode('{"code":850031}')).toBe(850031);
    expect(parseQQErrorCode('{"err_code":40093001}')).toBe(40093001);
  });

  it('returns undefined for non-JSON and code-less bodies', () => {
    expect(parseQQErrorCode('boom')).toBeUndefined();
    expect(parseQQErrorCode('{"message":"x"}')).toBeUndefined();
  });
});
