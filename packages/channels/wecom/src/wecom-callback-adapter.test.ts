// 【補足】このファイルの役割: wecom-callback-adapter.ts の WeComCallbackChannel（WeCom 自建アプリの
// HTTP コールバックを受けて、アプリのメッセージ送信 API で返信するチャネル）の結合テスト。
// 実際に 127.0.0.1 の空きポートで HTTP サーバーを起動し、テスト側で WeCom と同じ方式で暗号化・署名した
// リクエストを本物の fetch（realFetch）で送り込む。一方、チャネルから WeCom API（gettoken・message/send）
// への送信は vi.stubGlobal で差し替えた fetch モック（api）で受け止め、外部には出ない。
// 主な検証観点:
// - URL 検証（GET）・メッセージ受信（POST）・重複排除・送信者の許可判定（allowlist/pairing）
// - 偽造/古い/宛先違い/全員宛てのリクエストの拒否、リクエストサイズ制限、ポート競合・停止処理
// - 返信時のアクセストークンのキャッシュと再取得、2048 バイト分割、秘密情報をエラーに出さないこと
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import type { Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import type {
  ChannelAgentBridge,
  ChannelConfig,
  Envelope,
  SessionTarget,
} from '@qwen-code/channel-base';
import { WeComCallbackChannel } from './wecom-callback-adapter.js';

// 【補足】テスト用の AES 鍵（32 バイト全部 42）と署名用トークン。
// realFetch は stubGlobal で fetch を差し替える前の本物を保存しておき、テストから
// チャネルの HTTP サーバーへリクエストを送るのに使う（差し替え後の fetch はチャネル→WeCom API 用）。
const key = Buffer.alloc(32, 42);
const token = 'callback-token';
const realFetch = globalThis.fetch;

// 【補足】テスト用サブクラス。processInbound() を上書きして、エージェントに渡す代わりに
// 受信した Envelope（正規化済みメッセージ）を配列に記録する。これにより「許可判定・重複排除を
// 通過して最終的に処理されたメッセージ」だけを数えられる。
// acceptsTarget() は protected な supportsProactiveTarget() をテストから呼ぶための公開ラッパー。

class RecordingChannel extends WeComCallbackChannel {
  readonly received: Envelope[] = [];
  protected override async processInbound(envelope: Envelope): Promise<void> {
    this.received.push(envelope);
  }
  acceptsTarget(target: SessionTarget) {
    return this.supportsProactiveTarget(target);
  }
}

// 【補足】復号後の平文に相当するメッセージ XML を作る。既定は「alice からのテキスト DM」。
// overrides で特定フィールドだけ差し替えて、宛先違いや送信者違いなどの異常系を作る。
// 本文に中国語と `&`・`<code>` を含めて、CDATA と文字コードが正しく扱われるかも見る。
function payload(overrides: Record<string, string> = {}) {
  const fields = {
    ToUserName: 'corp',
    AgentID: '1000002',
    FromUserName: 'alice',
    MsgType: 'text',
    Content: '你好 & <code>',
    MsgId: '12345',
    ...overrides,
  };
  return (
    '<xml>' +
    Object.entries(fields)
      .map(([k, v]) => `<${k}><![CDATA[${v}]]></${k}>`)
      .join('') +
    '</xml>'
  );
}

// 【補足】WeCom 側の暗号化・署名を再現するヘルパー。手順:
//   1. 平文フレーム = 乱数 16 バイト + 本文長 4 バイト（BE）+ 本文 + 受信者 corpId を作る
//   2. 32 バイト境界まで PKCS#7 風にパディングし、AES-256-CBC（IV = 鍵の先頭 16 バイト）で暗号化
//   3. token・timestamp・nonce・暗号文をソートして連結した SHA1 を msg_signature とする
// 戻り値の params は GET（echostr）にも POST（msg_signature 等）にも使えるクエリ、
// body は POST 用の外側 XML（<Encrypt> に暗号文を入れたもの）。
// options.corp で受信者を、options.timestamp で時刻を変えて異常系を作れる。
function signed(
  plaintext: string,
  options: { corp?: string; timestamp?: string } = {},
) {
  const text = Buffer.from(plaintext);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(text.length);
  const framed = Buffer.concat([
    randomBytes(16),
    length,
    text,
    Buffer.from(options.corp ?? 'corp'),
  ]);
  const padding = 32 - (framed.length % 32);
  const cipher = createCipheriv('aes-256-cbc', key, key.subarray(0, 16));
  cipher.setAutoPadding(false);
  const encrypted = Buffer.concat([
    cipher.update(Buffer.concat([framed, Buffer.alloc(padding, padding)])),
    cipher.final(),
  ]).toString('base64');
  const timestamp = options.timestamp ?? String(Math.floor(Date.now() / 1000));
  const nonce = '123';
  const signature = createHash('sha1')
    .update([token, timestamp, nonce, encrypted].sort().join(''))
    .digest('hex');
  return {
    params: new URLSearchParams({
      timestamp,
      nonce,
      msg_signature: signature,
      echostr: encrypted,
    }),
    body: `<xml><Encrypt><![CDATA[${encrypted}]]></Encrypt></xml>`,
  };
}

describe('WeCom Callback adapter', () => {
  let channel: RecordingChannel;
  let address: string;
  let config: ChannelConfig & Record<string, unknown>;
  let bridge: ChannelAgentBridge;
  // 【補足】api はチャネルが WeCom API へ送る fetch のモック。
  // qwenHome は一時ディレクトリで、QWEN_HOME をここへ向けてペアリング情報などの保存先を
  // 実際のホームディレクトリから隔離する。
  const api = vi.fn<typeof fetch>();
  const qwenHome = mkdtempSync(join(tmpdir(), 'wecom-callback-home-'));

  beforeAll(() => {
    vi.stubEnv('QWEN_HOME', qwenHome);
  });

  afterAll(() => {
    vi.unstubAllEnvs();
    rmSync(qwenHome, { recursive: true, force: true });
  });

  // 【補足】各テストの前準備:
  //   1. いったん net サーバーをポート 0 で listen して OS に空きポートを割り当てさせ、番号だけ取って閉じる
  //   2. そのポートで allowlist（alice のみ許可）のチャネルを作り connect()（HTTP サーバー起動）
  //   3. WeCom API モックは /gettoken には access_token を、その他には errcode: 0（成功）を返す
  // bridge はエージェント本体の代わりのスタブで、このファイルではほぼ呼ばれない前提。
  beforeEach(async () => {
    const reservation = createServer();
    await new Promise<void>((resolve) =>
      reservation.listen(0, '127.0.0.1', resolve),
    );
    const bound = reservation.address();
    if (!bound || typeof bound === 'string')
      throw new Error('Missing test port');
    const port = bound.port;
    await new Promise<void>((resolve) => reservation.close(() => resolve()));
    config = {
      type: 'wecom-callback',
      token,
      corpId: 'corp',
      agentId: '1000002',
      corpSecret: 'app-secret',
      encodingAESKey: key.toString('base64').slice(0, -1),
      webhookPort: port,
      privatePolicy: 'allowlist',
      allowedUsers: ['alice'],
      sessionScope: 'user',
      cwd: process.cwd(),
      groupPolicy: 'disabled',
      groups: {},
    };
    bridge = {
      availableCommands: [],
      on: vi.fn(),
      off: vi.fn(),
      newSession: vi.fn(async () => 'session'),
      prompt: vi.fn(async () => ''),
      cancelSession: vi.fn(async () => {}),
    } as unknown as ChannelAgentBridge;
    channel = new RecordingChannel('callback', config, bridge);
    await channel.connect();
    address = `http://127.0.0.1:${port}/wecom/callback`;
    api.mockReset();
    api.mockImplementation(async (url) =>
      Response.json(
        String(url).includes('/gettoken?')
          ? { errcode: 0, access_token: 'access-1', expires_in: 7200 }
          : { errcode: 0 },
      ),
    );
    vi.stubGlobal('fetch', api);
  });

  afterEach(async () => {
    await channel.disconnect();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  // 【補足】メッセージ XML を暗号化・署名して、チャネルの HTTP サーバーへ POST する共通ヘルパー。
  const post = async (
    url: string,
    xml: string,
    options?: Parameters<typeof signed>[1],
  ) => {
    const request = signed(xml, options);
    return realFetch(`${url}?${request.params}`, {
      method: 'POST',
      body: request.body,
    });
  };

  // 【補足】コールバック URL 登録時の検証（GET + echostr）。復号結果を前後の空白も含めて
  // 一字一句そのまま返さないと WeCom 側の検証が失敗するため、トリムなどをしないことを確認する。
  // WeCom API は呼ばれない。
  it('returns the exact decrypted verification challenge', async () => {
    const request = signed('  你好+challenge  ');
    const response = await realFetch(`${address}?${request.params}`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('  你好+challenge  ');
    expect(api).not.toHaveBeenCalled();
  });

  // 【補足】正規の DM が Envelope に正しく変換されて処理されることを確認したあと、
  //   - 同じ MsgId の再送 → 重複として無視
  //   - allowlist 外の送信者 'denied' → 許可判定で除外
  //   - MsgType が event（テキスト以外）→ 無視
  // のいずれも received が増えないことを確認する。
  it('routes an authenticated DM through access checks and deduplicates retries', async () => {
    expect(await (await post(address, payload())).text()).toBe('success');
    await vi.waitFor(() => expect(channel.received).toHaveLength(1));
    expect(channel.received[0]).toMatchObject({
      senderId: 'alice',
      chatId: 'alice',
      text: '你好 & <code>',
      messageId: '12345',
      isGroup: false,
    });
    await post(address, payload());
    await post(address, payload({ FromUserName: 'denied', MsgId: 'other' }));
    await post(address, payload({ MsgType: 'event', MsgId: 'event' }));
    expect(channel.received).toHaveLength(1);
    expect(api).not.toHaveBeenCalled();
  });

  // 【補足】WeCom は数秒以内に応答が無いと再送してくるため、エージェント処理（handleInbound）が
  // 終わっていなくても先に 'success' を返すことを確認する。handleInbound を終わらない Promise に
  // 差し替え、それでも応答が返ってくることで「処理完了を待たない」ことを示している。
  it('acknowledges while the agent is still running', async () => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const inbound = vi.spyOn(channel, 'handleInbound').mockReturnValue(pending);
    expect(await (await post(address, payload())).text()).toBe('success');
    expect(inbound).toHaveBeenCalledOnce();
    finish();
  });

  // 【補足】リプレイ許容幅は現在時刻 ±5 分（300,000ms）。5 分先の時刻を持つメッセージは
  // 「受信時刻とメッセージ時刻の遅い方 + 5 分」= now + 10 分まで重複記録を保持する必要がある。
  // Date.now をモックして時計を進め、
  //   - +300,001ms と +600,000ms では同じリクエストが重複として無視される（200 だが処理されない）
  //   - +600,001ms では時刻が許容幅外になり 400
  // となることで、重複記録が許容幅より先に消えて再処理される穴が無いことを確認する。
  it('deduplicates future-dated callbacks throughout their acceptance window', async () => {
    const now = Math.floor(Date.now() / 1000) * 1000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const request = signed(payload(), {
      timestamp: String((now + 300_000) / 1000),
    });
    const deliver = () =>
      realFetch(`${address}?${request.params}`, {
        method: 'POST',
        body: request.body,
      });
    expect((await deliver()).status).toBe(200);
    await vi.waitFor(() => expect(channel.received).toHaveLength(1));
    for (const elapsed of [300_001, 600_000]) {
      clock.mockReturnValue(now + elapsed);
      expect((await deliver()).status).toBe(200);
      expect(channel.received).toHaveLength(1);
    }
    clock.mockReturnValue(now + 600_001);
    expect((await deliver()).status).toBe(400);
  });

  // 【補足】重複排除用の seen（上限 10,000 件）を 9,999 件まで埋めた状態で、
  //   1. 許可外の送信者 → 200 を返しつつ seen には記録しない（攻撃者に上限を埋められないため）。
  //      stderr に拒否理由 sender_denied が出る
  //   2. 許可された送信者 → 記録されて 10,000 件に達し、処理される
  //   3. さらに新しいメッセージ → 上限超過で 503（WeCom に後で再送させる）
  // を確認する。private な seen へは `as unknown as {...}` の型キャストで無理やりアクセスしている。
  it('keeps denied senders out of the bounded retry cache', async () => {
    const seen = (channel as unknown as { seen: Map<string, number> }).seen;
    for (let index = 0; index < 9_999; index++) {
      seen.set(`existing-${index}`, Date.now() + 300_000);
    }
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    expect(
      (
        await post(
          address,
          payload({ FromUserName: 'denied', MsgId: 'denied' }),
        )
      ).status,
    ).toBe(200);
    expect(stderr).toHaveBeenCalledWith(
      '[Channel:callback] preflight rejected reason=sender_denied\n',
    );
    expect(seen.size).toBe(9_999);
    expect((await post(address, payload())).status).toBe(200);
    await vi.waitFor(() => expect(channel.received).toHaveLength(1));
    expect(
      (await post(address, payload({ MsgId: 'over-capacity' }))).status,
    ).toBe(503);
    expect(channel.received).toHaveLength(1);
  });

  // 【補足】privatePolicy が 'pairing'（未知の送信者にはペアリング手続きを促す）の場合、
  // 未登録の bob からのメッセージは処理されずに onPairingRequired が呼ばれ、
  // seen にも記録されない（ペアリング後の再送を重複として捨ててしまわない）ことを確認する。
  it('preserves pairing for senders outside the retry cache', async () => {
    await channel.disconnect();
    channel = new RecordingChannel(
      'callback',
      { ...config, privatePolicy: 'pairing' },
      bridge,
    );
    const pairing = vi
      .spyOn(
        channel as unknown as { onPairingRequired: () => Promise<void> },
        'onPairingRequired',
      )
      .mockResolvedValue();
    await channel.connect();
    expect(
      (await post(address, payload({ FromUserName: 'bob', MsgId: 'pairing' })))
        .status,
    ).toBe(200);
    await vi.waitFor(() => expect(pairing).toHaveBeenCalledOnce());
    expect(channel.received).toHaveLength(0);
    expect(
      (channel as unknown as { seen: Map<string, number> }).seen.size,
    ).toBe(0);
  });

  // 【補足】処理（dispatch）前に 400 で拒否すべきケース:
  //   - 署名が偽物 / timestamp が古い（'1' = 1970 年）/ 受信者 corpId が違う
  //   - 復号後の AgentID・ToUserName が自アプリと違う（別アプリ宛て）
  //   - 送信者が '@all' や 'alice|bob'（複数宛て記法）/ MsgId が空
  // どれも received に入らず、WeCom API も呼ばれないこと。
  it('rejects forged, stale, misrouted and broadcast messages before dispatch', async () => {
    const forged = signed(payload());
    forged.params.set('msg_signature', '0'.repeat(40));
    expect(
      (
        await realFetch(`${address}?${forged.params}`, {
          method: 'POST',
          body: forged.body,
        })
      ).status,
    ).toBe(400);
    expect((await post(address, payload(), { timestamp: '1' })).status).toBe(
      400,
    );
    expect((await post(address, payload(), { corp: 'other' })).status).toBe(
      400,
    );
    for (const overrides of [
      { AgentID: '1' },
      { ToUserName: 'other' },
      { FromUserName: '@all' },
      { FromUserName: 'alice|bob' },
      { MsgId: '' },
    ]) {
      expect((await post(address, payload(overrides))).status).toBe(400);
    }
    expect(channel.received).toEqual([]);
    expect(api).not.toHaveBeenCalled();
  });

  // 【補足】本文 65KiB（上限超過）は 413、パス違いは 404、PUT は 405。
  // disconnect() 後はポートが閉じて接続できず、sendMessage() も 'disconnected' で失敗することを確認する。
  it('bounds requests and closes the listener on disconnect', async () => {
    const request = signed('ignored');
    const large = await realFetch(`${address}?${request.params}`, {
      method: 'POST',
      body: 'x'.repeat(65 * 1024),
    });
    expect(large.status).toBe(413);
    expect((await realFetch(address + '/wrong')).status).toBe(404);
    expect((await realFetch(address, { method: 'PUT' })).status).toBe(405);
    await channel.disconnect();
    await expect(realFetch(address)).rejects.toThrow();
    await expect(channel.sendMessage('alice', 'late')).rejects.toThrow(
      'disconnected',
    );
    expect(api).not.toHaveBeenCalled();
  });

  // 【補足】同じポートで 2 つ目のチャネルを起動すると、EADDRINUSE が connect() の失敗として
  // 呼び出し元に伝わる（黙って失敗しない）ことを確認する。
  it('reports port conflicts at startup', async () => {
    const second = new WeComCallbackChannel('second', config, bridge);
    await expect(second.connect()).rejects.toMatchObject({
      code: 'EADDRINUSE',
    });
    await second.disconnect();
  });

  // 【補足】起動後に HTTP サーバーが 'error' イベントを出しても、プロセスを落とさず、
  // エラー詳細（秘密が含まれうる）を出さない固定文言だけを stderr に書き、受信も継続できることを確認する。
  // Node.js の EventEmitter は 'error' のリスナーが無いと例外になるため、この処理が必要。
  it('handles listener errors after startup without exposing error details', async () => {
    const server = (channel as unknown as { server: Server }).server;
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    expect(() =>
      server.emit('error', new Error('private error detail')),
    ).not.toThrow();
    expect(stderr).toHaveBeenCalledWith(
      '[WeCom Callback] HTTP server error.\n',
    );
    expect((await post(address, payload())).status).toBe(200);
    await vi.waitFor(() => expect(channel.received).toHaveLength(1));
  });

  // 【補足】connect() の完了を待たずに disconnect() した場合、connect() は 'disconnected' で
  // reject され、ポートで待ち受けが残らないことを確認する（起動と停止の競合対策）。
  // 先に expect(...).rejects を作っておくのは、未処理 rejection の警告を避けるため。
  it('can stop while startup is pending without leaving a listener', async () => {
    await channel.disconnect();
    const pending = new WeComCallbackChannel('pending', config, bridge);
    const connection = pending.connect();
    const rejected = expect(connection).rejects.toThrow('disconnected');
    await pending.disconnect();
    await rejected;
    await expect(realFetch(address)).rejects.toThrow();
  });

  // 【補足】WeCom API へのリクエストが応答待ちのまま停止した場合、AbortSignal で中断され、
  // sendMessage() が 'API request failed' で終わる（ハングしない）ことを確認する。
  // モックは signal の 'abort' イベントを受けたときだけ reject する Promise を返す。
  it('aborts an in-flight application API request on shutdown', async () => {
    api.mockImplementationOnce(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(new Error('aborted')),
            { once: true },
          );
        }),
    );
    const sending = expect(
      channel.sendMessage('alice', 'hello'),
    ).rejects.toThrow('API request failed');
    await vi.waitFor(() => expect(api).toHaveBeenCalledOnce());
    await channel.disconnect();
    await sending;
  });

  // 【補足】WeCom の message/send は errcode: 0 でも、宛先が無効・未ライセンスの場合は
  // invaliduser / unlicenseduser に宛先 ID を入れて返す。宛先が 1 人だけなので、
  // これは「届かなかった」とみなして失敗にすべき、ということを確認する。
  it.each(['invaliduser', 'unlicenseduser'])(
    'treats a rejected single recipient as a failed delivery: %s',
    async (field) => {
      api
        .mockResolvedValueOnce(
          Response.json({
            errcode: 0,
            access_token: 'token',
            expires_in: 7200,
          }),
        )
        .mockResolvedValueOnce(Response.json({ errcode: 0, [field]: 'alice' }));
      await expect(channel.sendMessage('alice', 'hello')).rejects.toThrow(
        'delivery failed',
      );
      expect(api).toHaveBeenCalledTimes(2);
    },
  );

  // 【補足】長い返信（中国語・絵文字・英字の混在 × 700）を送ると、
  //   - access_token の取得は 1 回だけ（キャッシュされる）
  //   - 各メッセージは UTF-8 で 2048 バイト以下に分割され、連結すると元の文字列に一致する
  //     （サロゲートペアの絵文字を途中で切らない）
  //   - 宛先は alice 1 人のみで、部署（toparty）・タグ（totag）宛てにはしない
  // を確認する。
  it('caches tokens and splits replies without changing Unicode text', async () => {
    const text = '你🙂a'.repeat(700);
    await channel.sendMessage('alice', text);
    const requests = api.mock.calls;
    expect(
      requests.filter(([url]) => String(url).includes('/gettoken?')),
    ).toHaveLength(1);
    const messages = requests
      .filter(([url]) => String(url).includes('/message/send?'))
      .map(([, init]) => JSON.parse(String(init?.body)));
    expect(messages.map((m) => m.text.content).join('')).toBe(text);
    expect(
      messages.every(
        (m) =>
          Buffer.byteLength(m.text.content) <= 2048 &&
          m.touser === 'alice' &&
          m.agentid === 1000002 &&
          !m.toparty &&
          !m.totag,
      ),
    ).toBe(true);
  });

  // 【補足】errcode 40014（不正なトークン）/ 42001（期限切れ）のときは、トークンを取り直して
  // 1 回だけ再送する。呼び出し順は gettoken(old) → send(失敗) → gettoken(new) → send(成功) の 4 回で、
  // 最後の送信が新しいトークンを使っていることを確認する。
  it.each([40014, 42001])(
    'refreshes an invalid token once for code %s',
    async (code) => {
      api
        .mockResolvedValueOnce(
          Response.json({ errcode: 0, access_token: 'old', expires_in: 7200 }),
        )
        .mockResolvedValueOnce(Response.json({ errcode: code }))
        .mockResolvedValueOnce(
          Response.json({ errcode: 0, access_token: 'new', expires_in: 7200 }),
        )
        .mockResolvedValueOnce(Response.json({ errcode: 0 }));
      await channel.sendMessage('alice', 'hello');
      expect(api).toHaveBeenCalledTimes(4);
      expect(String(api.mock.calls[3]![0])).toContain('access_token=new');
    },
  );

  // 【補足】ネットワークエラーなど「届いたか分からない」失敗では再送しない（二重送信を防ぐ）。
  // また、エラーメッセージにアクセストークンや WeCom の errmsg を含めず、固定文言と errcode だけを出す
  // （ログやチャット経由で秘密が漏れないため）。正規表現の ^...$ で全文一致を確認している。
  it('does not retry uncertain delivery or expose platform errors/secrets', async () => {
    api
      .mockResolvedValueOnce(
        Response.json({
          errcode: 0,
          access_token: 'secret-token',
          expires_in: 7200,
        }),
      )
      .mockRejectedValueOnce(
        new Error('https://api?access_token=secret-token'),
      );
    await expect(channel.sendMessage('alice', 'hello')).rejects.toThrow(
      /^WeCom Callback API request failed$/,
    );
    expect(api).toHaveBeenCalledTimes(2);
    api.mockResolvedValueOnce(
      Response.json({ errcode: 81013, errmsg: 'secret-token' }),
    );
    await expect(channel.sendMessage('alice', 'hello')).rejects.toThrow(
      /^WeCom Callback message delivery failed \(code 81013\)$/,
    );
    expect(api).toHaveBeenCalledTimes(3);
  });

  // 【補足】前半: 同時に 2 件送っても gettoken は 1 回だけ（取得中の Promise を共有する）。
  // 後半: 42001 → トークン再取得 → また 42001 の場合、再取得は 1 回までで打ち切って失敗にする
  // （無限ループ防止）。累計呼び出しは 3（前半）+ 3（後半）= 6 回。
  it('shares concurrent token fetches and limits invalid-token retries', async () => {
    await Promise.all([
      channel.sendMessage('alice', '1'),
      channel.sendMessage('bob', '2'),
    ]);
    expect(
      api.mock.calls.filter(([url]) => String(url).includes('/gettoken?')),
    ).toHaveLength(1);
    api
      .mockResolvedValueOnce(Response.json({ errcode: 42001 }))
      .mockResolvedValueOnce(
        Response.json({ errcode: 0, access_token: 'fresh', expires_in: 7200 }),
      )
      .mockResolvedValueOnce(Response.json({ errcode: 42001 }));
    await expect(channel.sendMessage('alice', '3')).rejects.toThrow('42001');
    expect(api).toHaveBeenCalledTimes(6);
  });

  // 【補足】このチャネルは 1 対 1 の DM 専用。sendMessage() は '@all'（大文字小文字問わず）・
  // 'a|b' の複数宛て・空文字・前後空白付きを拒否し、能動送信の宛先判定もグループやスレッドを拒否する。
  // 誤って全社員に一斉送信する事故を防ぐための検証。
  it('rejects multi-recipient and group/thread proactive targets', async () => {
    for (const user of ['@all', '@ALL', 'alice|bob', '', ' alice']) {
      await expect(channel.sendMessage(user, 'hello')).rejects.toThrow(
        'single user',
      );
    }
    expect(
      channel.acceptsTarget({
        channelName: 'callback',
        senderId: 'alice',
        chatId: 'alice',
        isGroup: false,
      }),
    ).toBe(true);
    expect(
      channel.acceptsTarget({
        channelName: 'callback',
        senderId: 'alice',
        chatId: 'alice',
        isGroup: true,
      }),
    ).toBe(false);
    expect(
      channel.acceptsTarget({
        channelName: 'callback',
        senderId: 'alice',
        chatId: 'alice',
        threadId: 'thread',
      }),
    ).toBe(false);
    expect(api).not.toHaveBeenCalled();
  });
});
