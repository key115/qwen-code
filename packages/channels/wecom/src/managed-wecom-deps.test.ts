/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: managed-wecom-deps.ts（マネージド WeCom アダプターの本番用依存:
// SDK の WebSocket クライアント生成・接続状態・送信・ファイルロック）の単体テスト。
// 本物の @wecom/aibot-node-sdk の代わりに、実 SDK の癖を再現した偽クライアント FakeWSClient を
// vi.mock で差し込み、テストからイベント（authenticated / disconnected / kick / message.*）を
// 手動で発火して、接続ライフサイクル・受信の振り分け・送信の分割と失敗の伝え方を検証する。
// ここで保証した性質を前提に managed-wecom-adapter.ts が「二重送信しない・取りこぼしを記録する」
// 設計を組んでいるため、SDK の挙動を想定し違えると上位の保証が崩れる。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WecomSettings } from './managed-wecom-adapter.js';

// The deps witnesses run against a fake SDK client mirroring the real SDK's
// verified quirks: connect() returns this synchronously (authentication is
// the async 'authenticated' event), sendMessage resolves with the receipt
// frame and rejects with the frame itself on non-zero errcode or with an
// Error on ack timeout, and a kick is 'event.disconnected_event'.
//
// 日本語
// これらの検証（witness）は、実 SDK で確認済みの癖を真似た偽の SDK クライアントに対して実行する:
// - connect() は自分自身（this）を同期的に返す（認証は非同期で、'authenticated' イベントで通知される）
// - sendMessage は成功時に受領フレーム（receipt frame）で resolve し、errcode が 0 以外なら
//   Error ではなくフレームそのもので reject し、ACK タイムアウトなら Error で reject する
// - サーバーからの強制切断（kick）は 'event.disconnected_event' イベントで届く

// 【補足】vi.hoisted() は vi.mock() のファクトリーより先に評価される値を作る仕組み。
// vi.mock はファイル先頭に巻き上げ（hoist）られるため、通常の const はファクトリー内から参照できない。
// mockState は偽クライアントとテストで共有する状態:
// - options: コンストラクタに渡された設定 / instance: 生成された偽クライアント（イベント発火用）
// - sendBehavior: sendMessage の振る舞い（成功・errcode・タイムアウト・ソケット例外）を切り替える
// - sent: 送信された内容の記録 / disconnects: disconnect() の呼び出し回数

const mockState = vi.hoisted(() => ({
  options: null as null | Record<string, unknown>,
  instance: null as null | {
    connected: boolean;
    emit: (event: string, ...args: unknown[]) => void;
  },
  sendBehavior: 'ok' as 'ok' | 'errcode' | 'timeout' | 'throw',
  sent: [] as Array<{ chatid: string; body: unknown }>,
  disconnects: 0,
}));

// 【補足】SDK モジュール全体を差し替え、WSClient として最小限の EventEmitter 風クラスを返す。
vi.mock('@wecom/aibot-node-sdk', () => {
  class FakeWSClient {
    private listeners = new Map<string, Set<(...args: unknown[]) => void>>();
    connected = false;
    constructor(options: Record<string, unknown>) {
      mockState.options = options;
      mockState.instance = this;
    }
    on(event: string, handler: (...args: unknown[]) => void): this {
      if (!this.listeners.has(event)) this.listeners.set(event, new Set());
      this.listeners.get(event)!.add(handler);
      return this;
    }
    off(event: string, handler: (...args: unknown[]) => void): this {
      this.listeners.get(event)?.delete(handler);
      return this;
    }
    emit(event: string, ...args: unknown[]): void {
      for (const handler of [...(this.listeners.get(event) ?? [])]) {
        handler(...args);
      }
    }
    connect(): this {
      // The real SDK constructs the socket synchronously and authenticates
      // asynchronously; the test drives the events explicitly.
      // 実 SDK はソケットを同期的に作り、認証は非同期で行う。テストではイベントを明示的に発火させる。
      return this;
    }
    disconnect(): void {
      mockState.disconnects += 1;
      this.connected = false;
    }
    get isConnected(): boolean {
      return this.connected;
    }
    async sendMessage(chatid: string, body: unknown): Promise<unknown> {
      mockState.sent.push({ chatid, body });
      if (mockState.sendBehavior === 'errcode') {
        // The real SDK rejects with the receipt frame itself, not an Error.
        // 実 SDK は Error ではなく受領フレームそのもので reject する。
        throw {
          headers: { req_id: 'r' },
          errcode: 45009,
          errmsg: 'rate limited',
        };
      }
      if (mockState.sendBehavior === 'timeout') {
        throw new Error('Reply ack timeout (5000ms) for reqId: r');
      }
      if (mockState.sendBehavior === 'throw') {
        throw new Error('WebSocket is not open');
      }
      return { headers: { req_id: 'r' }, errcode: 0, errmsg: 'ok' };
    }
  }
  return { WSClient: FakeWSClient };
});

import { createManagedWecomDeps } from './managed-wecom-deps.js';

const SETTINGS: WecomSettings = {
  botId: 'bot-1',
  secret: 'secret',
  pollInterval: 2_000,
};

// 【補足】SDK が届ける受信フレーム（aibot_msg_callback）の例。既定は user-1 からの 1 対 1 テキスト。
function textFrame(overrides: Record<string, unknown> = {}) {
  return {
    cmd: 'aibot_msg_callback',
    headers: { req_id: 'req-1' },
    body: {
      msgid: 'msg-1',
      msgtype: 'text',
      chattype: 'single',
      aibotid: 'bot-1',
      from: { userid: 'user-1' },
      text: { content: 'hello' },
      ...overrides,
    },
  };
}

// 【補足】ストリームクライアントを作り、受信（received）と停止理由（stops）を記録する配列を返す。
// 接続はまだしない。
function setup() {
  const deps = createManagedWecomDeps();
  const received: Array<{ messageId: string; data: string }> = [];
  const stops: string[] = [];
  const stream = deps.createStreamClient(
    SETTINGS,
    (messageId, data) => received.push({ messageId, data }),
    (reason) => stops.push(reason),
  );
  return { deps, stream, received, stops };
}

// 【補足】setup() の後、connect() → 偽クライアントで 'authenticated' 発火 まで済ませた
// 「認証済み」状態を作るヘルパー。connect() の Promise は authenticated で resolve される。
async function authenticatedSetup() {
  const ctx = setup();
  const connecting = ctx.stream.connect();
  mockState.instance!.connected = true;
  mockState.instance!.emit('authenticated');
  await connecting;
  return ctx;
}

// 【補足】テスト間で偽 SDK の状態が漏れないよう毎回リセットする。
beforeEach(() => {
  mockState.options = null;
  mockState.instance = null;
  mockState.sendBehavior = 'ok';
  mockState.sent = [];
  mockState.disconnects = 0;
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// 【補足】接続〜認証〜切断・kick までのライフサイクルと、受信フレームの振り分けを検証する。
describe('managed WeCom deps stream lifecycle', () => {
  // 【補足】SDK に渡す設定を確認する。maxReconnectAttempts / maxAuthFailureAttempts = -1 は
  // 「無制限に再接続・再認証を試みる」意味。常駐プロセスなので一時障害で諦めないようにする。
  it('constructs the client with infinite retry and the configured wsUrl', async () => {
    const deps = createManagedWecomDeps();
    const stream = deps.createStreamClient(
      { ...SETTINGS, wsUrl: 'wss://example.invalid/ws' },
      () => {},
      () => {},
    );
    const connecting = stream.connect();
    expect(mockState.options).toMatchObject({
      botId: 'bot-1',
      secret: 'secret',
      wsUrl: 'wss://example.invalid/ws',
      maxReconnectAttempts: -1,
      maxAuthFailureAttempts: -1,
    });
    mockState.instance!.emit('authenticated');
    await connecting;
    stream.disconnect();
  });

  it('isConnected tracks authentication, not the socket reaching OPEN', async () => {
    const { deps, stream } = setup();
    const connecting = stream.connect();
    // The SDK marks isConnected at WebSocket.OPEN, before the subscribe
    // acknowledgement. Readiness must stay false in that window so the claim
    // phase does not send on a socket that may still fail authentication.
    // SDK は WebSocket が OPEN になった時点（購読の ACK より前）で isConnected を立てる。
    // その間は準備完了（readiness）を false のままにして、まだ認証に失敗し得るソケットで
    // claim フェーズが送信しないようにする必要がある。
    mockState.instance!.connected = true;
    expect(deps.isConnected()).toBe(false);
    mockState.instance!.emit('authenticated');
    await connecting;
    expect(deps.isConnected()).toBe(true);
    // A transient disconnect clears readiness; the socket reopening alone does
    // not restore it until the replacement socket authenticates.
    // 一時的な切断で準備完了は解除される。ソケットが再び開いただけでは戻らず、
    // 新しいソケットが認証を終えて初めて戻る。
    mockState.instance!.emit('disconnected', 'reconnect backoff');
    expect(deps.isConnected()).toBe(false);
    mockState.instance!.connected = true; // socket OPEN again, auth pending （ソケットは再 OPEN、認証待ち）
    expect(deps.isConnected()).toBe(false);
    mockState.instance!.emit('authenticated');
    expect(deps.isConnected()).toBe(true);
    stream.disconnect();
    expect(deps.isConnected()).toBe(false);
  });

  it('connect resolves only on the authenticated event', async () => {
    const { stream } = setup();
    let resolved = false;
    const connecting = stream.connect().then(() => {
      resolved = true;
    });
    // The socket is constructed but not authenticated: connect must wait.
    // ソケットは作られたが未認証: connect は待ち続けなければならない。
    // 【補足】setImmediate を 1 回待って、マイクロタスクが一巡しても resolve されないことを確かめる。
    await new Promise((resolve) => setImmediate(resolve));
    expect(resolved).toBe(false);
    mockState.instance!.emit('authenticated');
    await connecting;
    expect(resolved).toBe(true);
    stream.disconnect();
  });

  // 【補足】偽タイマー（vi.useFakeTimers）で 30 秒進め、認証タイムアウトで reject されること、
  // 後始末として disconnect が呼ばれること（ソケットを残さない）を確認する。
  it('connect rejects on the authentication timeout', async () => {
    vi.useFakeTimers();
    const { stream } = setup();
    const connecting = stream.connect();
    const assertion = expect(connecting).rejects.toThrow(/timed out/);
    await vi.advanceTimersByTimeAsync(30_000);
    await assertion;
    expect(mockState.disconnects).toBeGreaterThan(0);
  });

  it('connect rejects on an auth error and sanitizes the message', async () => {
    const { stream } = setup();
    const connecting = stream.connect();
    mockState.instance!.emit(
      'error',
      new Error('Authentication failed: line one\nline two'),
    );
    await expect(connecting).rejects.toThrow(/Authentication failed/);
    // The multi-line SDK error must not forge a second log line.
    // 複数行の SDK エラーで偽のログ行を作らせてはならない。
    // 【補足】改行は `\n` という 2 文字にエスケープされる（ログインジェクション対策）。
    await expect(connecting).rejects.toThrow(/line one\\nline two/);
    expect(mockState.disconnects).toBeGreaterThan(0);
  });

  it('connect rejects on a kick before authentication', async () => {
    const { stream, stops } = setup();
    const connecting = stream.connect();
    mockState.instance!.emit('event.disconnected_event', {});
    await expect(connecting).rejects.toThrow(/kick/);
    // The pre-auth kick is the connect failure, not a post-connect stop.
    // 認証前の kick は connect の失敗として扱い、接続後の停止（onStopped）としては扱わない。
    expect(stops).toEqual([]);
  });

  it('routes only message.text frames, as (msgid, JSON body)', async () => {
    const { stream, received } = await authenticatedSetup();
    mockState.instance!.emit('message.text', textFrame());
    expect(received).toHaveLength(1);
    expect(received[0]!.messageId).toBe('msg-1');
    expect(JSON.parse(received[0]!.data)).toMatchObject({
      msgid: 'msg-1',
      text: { content: 'hello' },
    });
    // Other message types never reach the adapter: the deps subscribe only
    // to message.text.
    // 他の種類のメッセージはアダプターに届かない: deps は message.text だけを購読している。
    mockState.instance!.emit('message.image', textFrame({ msgtype: 'image' }));
    mockState.instance!.emit('message', textFrame());
    expect(received).toHaveLength(1);
    stream.disconnect();
  });

  // 【補足】msgid は重複排除と状態ファイルのキーになるため、無い（空・undefined）フレームは捨てる。
  it('drops a frame without a msgid', async () => {
    const { stream, received } = await authenticatedSetup();
    mockState.instance!.emit('message.text', textFrame({ msgid: '' }));
    mockState.instance!.emit('message.text', textFrame({ msgid: undefined }));
    expect(received).toEqual([]);
    stream.disconnect();
  });

  // 【補足】認証完了前に届いたメッセージは受け付けない（受信ゲートがまだ開いていない）。
  it('drops messages before authentication', async () => {
    const { stream, received } = setup();
    const connecting = stream.connect();
    mockState.instance!.emit('message.text', textFrame());
    expect(received).toEqual([]);
    mockState.instance!.emit('authenticated');
    await connecting;
    stream.disconnect();
  });

  it('a kick after authentication invokes onStopped exactly once and clears the send path', async () => {
    const { deps, stream, stops } = await authenticatedSetup();
    mockState.instance!.emit('event.disconnected_event', {});
    expect(stops).toHaveLength(1);
    expect(stops[0]).toContain('displaced');
    // A second kick event must not stop the adapter twice.
    // 2 回目の kick イベントでアダプターを 2 度停止させてはならない。
    mockState.instance!.emit('event.disconnected_event', {});
    expect(stops).toHaveLength(1);
    // The send path rides the live client; after the kick it fails transient.
    // 送信経路は生きているクライアントに乗っているので、kick 後は一時的な失敗（not connected）になる。
    await expect(deps.sendMessage('user-1', 'reply')).rejects.toThrow(
      /not connected/,
    );
    expect(mockState.sent).toEqual([]);
    stream.disconnect();
  });

  it('a kick during reauthentication still displaces the established adapter', async () => {
    const { deps, stream, stops } = await authenticatedSetup();
    // A transient disconnect clears send readiness, but the stream stays
    // established (the initial handshake completed).
    // 一時的な切断で送信の準備完了は解除されるが、ストリームは「確立済み」のまま
    // （最初のハンドシェイクは完了している）。
    mockState.instance!.emit('disconnected', 'network blip');
    expect(deps.isConnected()).toBe(false);
    // The replacement socket is kicked BEFORE it re-authenticates. The kick is
    // terminal regardless of current readiness: the displacement handler must
    // fire once, not be ignored because authenticated is false (the SDK treats
    // the kick as terminal and disables reconnect, so an ignored kick would
    // leave the adapter holding its lock and deregistering the new owner).
    // 置き換え後のソケットが再認証する「前に」kick される。kick は現在の準備状態に関係なく終端であり、
    // 追い出しハンドラは authenticated が false だからといって無視されず、1 回だけ発火しなければならない
    // （SDK は kick を終端とみなして再接続を無効化するので、kick を無視するとアダプターがロックを
    // 握ったままになり、新しい所有者の登録を解除してしまう）。
    mockState.instance!.emit('event.disconnected_event', {});
    expect(stops).toHaveLength(1);
    expect(stops[0]).toContain('displaced');
    expect(deps.isConnected()).toBe(false);
    // A second kick must not stop the adapter twice.
    // 2 回目の kick でアダプターを 2 度停止させてはならない。
    mockState.instance!.emit('event.disconnected_event', {});
    expect(stops).toHaveLength(1);
    stream.disconnect();
  });

  // 【補足】自分から disconnect() した後の送信は 'not connected' で失敗する（古いクライアントで送らない）。
  it('disconnect clears the send path', async () => {
    const { deps, stream } = await authenticatedSetup();
    stream.disconnect();
    await expect(deps.sendMessage('user-1', 'reply')).rejects.toThrow(
      /not connected/,
    );
  });
});

// 【補足】送信経路: markdown メッセージとしての送信、長文の分割、失敗の伝え方を検証する。
describe('managed WeCom deps send path', () => {
  // 【補足】予算（3,800 バイト）以内なら分割せず markdown 1 通で送る。
  it('sends a within-budget segment as one markdown message', async () => {
    const { deps, stream } = await authenticatedSetup();
    await deps.sendMessage('user-1', 'a short reply');
    expect(mockState.sent).toEqual([
      {
        chatid: 'user-1',
        body: { msgtype: 'markdown', markdown: { content: 'a short reply' } },
      },
    ]);
    stream.disconnect();
  });

  it('splits an over-budget segment into ordered provider-sized chunks', async () => {
    const { deps, stream } = await authenticatedSetup();
    // ~12k bytes of plain text: several 3,800-byte-target chunks, each within
    // the 20,000-byte hard cap, in order, all to the same chatid.
    // 約 12k バイトのプレーンテキスト: 目標 3,800 バイトのチャンク複数個に分かれ、
    // それぞれが 20,000 バイトの絶対上限以内で、順序どおり、すべて同じ chatid 宛てになる。
    const text = Array.from(
      { length: 40 },
      (_, i) => `paragraph ${i} ${'x'.repeat(280)}`,
    ).join('\n\n');
    await deps.sendMessage('user-1', text);
    expect(mockState.sent.length).toBeGreaterThan(1);
    for (const send of mockState.sent) {
      expect(send.chatid).toBe('user-1');
      const body = send.body as { markdown: { content: string } };
      expect(
        Buffer.byteLength(body.markdown.content, 'utf8'),
      ).toBeLessThanOrEqual(20_000);
    }
    // Order-preserving: the concatenation of the chunks recovers the source
    // text (the splitter may normalize whitespace at boundaries, so compare
    // the paragraph sequence instead of raw bytes).
    // 順序の保持: チャンクを連結すると元のテキストに戻る（分割器は境界の空白を正規化し得るので、
    // 生のバイト列ではなく段落の並び順で比較する）。
    const joined = mockState.sent
      .map(
        (send) =>
          (send.body as { markdown: { content: string } }).markdown.content,
      )
      .join('\n\n');
    for (let i = 0; i < 40; i += 1) {
      expect(joined.indexOf(`paragraph ${i} `)).toBeGreaterThanOrEqual(0);
      if (i > 0) {
        expect(joined.indexOf(`paragraph ${i} `)).toBeGreaterThan(
          joined.indexOf(`paragraph ${i - 1} `),
        );
      }
    }
    stream.disconnect();
  });

  it('re-fences an oversized code block across chunks without a lone marker', async () => {
    const { deps, stream } = await authenticatedSetup();
    // The fence must exceed the 20,000-byte HARD cap to trigger the split at
    // all: a closed fence under the cap is emitted whole, so a smaller fixture
    // would assert parity on the unsplit original and witness nothing.
    // 分割を起こすには、コードフェンスが 20,000 バイトの絶対上限を超えている必要がある:
    // 上限以下の閉じたフェンスは丸ごと 1 チャンクで出るので、小さな fixture では分割されていない原文の
    // 対応（偶数個）を確認するだけになり、何も検証できない。
    const fence = '```\n' + 'code line\n'.repeat(2_100) + '```';
    const text = `before\n\n${fence}\n\nafter`;
    await deps.sendMessage('user-1', text);
    const contents = mockState.sent.map(
      (send) =>
        (send.body as { markdown: { content: string } }).markdown.content,
    );
    expect(contents.length).toBeGreaterThan(1);
    // No chunk may carry a lone fence marker: the splitter keeps the fence
    // together (or repeats it with a notice), never cuts inside the block
    // without re-fencing.
    // 単独のフェンス記号を持つチャンクがあってはならない: 分割器はフェンスをまとめて保つか
    // （注記付きで）繰り返し、フェンスを付け直さずにブロック内部で切ることはしない。
    // 【補足】各チャンク内の ``` の個数が偶数 = 開きと閉じが対になっている、で判定している。
    for (const content of contents) {
      const opens = (content.match(/```/g) ?? []).length;
      expect(opens % 2).toBe(0);
    }
    stream.disconnect();
  });

  // 【補足】SDK が errcode 付きフレームで reject した場合、deps は加工せずそのまま呼び出し元
  // （アダプター）へ伝える。アダプターはこれを見て受領を failed/unknown に振り分ける。
  it('surfaces a non-zero-errcode receipt frame rejection', async () => {
    const { deps, stream } = await authenticatedSetup();
    mockState.sendBehavior = 'errcode';
    await expect(deps.sendMessage('user-1', 'reply')).rejects.toMatchObject({
      errcode: 45009,
    });
    stream.disconnect();
  });

  // 【補足】ACK タイムアウト（届いたか不明）とソケット未接続も、元のエラーのまま伝わることを確認する。
  it('surfaces an ack timeout and a socket failure', async () => {
    const { deps, stream } = await authenticatedSetup();
    mockState.sendBehavior = 'timeout';
    await expect(deps.sendMessage('user-1', 'reply')).rejects.toThrow(
      /ack timeout/,
    );
    mockState.sendBehavior = 'throw';
    await expect(deps.sendMessage('user-1', 'reply')).rejects.toThrow(
      /not open/,
    );
    stream.disconnect();
  });

  it('a multi-chunk segment stops at the first failing chunk', async () => {
    const { deps, stream } = await authenticatedSetup();
    const text = Array.from(
      { length: 40 },
      (_, i) => `paragraph ${i} ${'x'.repeat(280)}`,
    ).join('\n\n');
    mockState.sendBehavior = 'errcode';
    await expect(deps.sendMessage('user-1', text)).rejects.toMatchObject({
      errcode: 45009,
    });
    // Exactly one chunk attempted: the failure aborts the rest of the
    // segment (the adapter receipts it unknown; the control plane re-claims).
    // 試行されたチャンクはちょうど 1 つ: 失敗でセグメントの残りは中止される
    // （アダプターはこれを unknown として受領報告し、コントロールプレーンが再度 claim する）。
    expect(mockState.sent).toHaveLength(1);
    stream.disconnect();
  });
});

// 【補足】レビュー指摘（2 回目）で修正した不具合の回帰テスト群。
describe('managed WeCom deps review fixes (round 2)', () => {
  // 【補足】テキスト以外のフレームは捨て、その種類名を含む診断ログを「1 回だけ」出す（latch = 一度立てたら
  // 戻らないフラグ）。同じ種類が何度来てもログを溢れさせないため。
  it('a non-text frame is dropped with a latched diagnostic naming the type', async () => {
    const written: string[] = [];
    const spy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation((chunk: unknown) => {
        written.push(String(chunk));
        return true;
      });
    const { stream, received, stops } = await authenticatedSetup();
    // The real SDK emits the generic 'message' event for every type, including
    // text. A text frame must NOT trip the non-text latch: without the
    // msgtype !== 'text' exemption the first text frame of every session would
    // write a false "dropped" line and set the latch, hiding later real drops.
    // 実 SDK はテキストを含むすべての種類で汎用の 'message' イベントを発火する。テキストフレームで
    // 非テキスト用の latch を作動させてはならない: msgtype !== 'text' の除外が無いと、毎セッション最初の
    // テキストフレームで誤った「dropped」行を書いて latch を立ててしまい、後の本物の破棄が隠れてしまう。
    mockState.instance!.emit('message', textFrame());
    expect(written.filter((l) => l.includes('non-text frame'))).toEqual([]);
    // Now a genuine non-text frame: exactly one latched line naming the type.
    // 次に本物の非テキストフレーム: 種類名を含む latch 済みの行がちょうど 1 行出る。
    mockState.instance!.emit('message', textFrame({ msgtype: 'image' }));
    mockState.instance!.emit('message', textFrame({ msgtype: 'image' }));
    const nonText = written.filter((l) => l.includes('non-text frame'));
    expect(nonText).toHaveLength(1);
    expect(nonText[0]).toContain('image');
    expect(received).toEqual([]);
    expect(stops).toEqual([]);
    spy.mockRestore();
    stream.disconnect();
  });

  it('disconnect interrupts a pending connect promptly with the stop reason', async () => {
    const { stream } = setup();
    const connecting = stream.connect();
    // Never authenticate; disconnect must settle the handshake now, not 30s later.
    // 認証させないまま disconnect する。ハンドシェイクは 30 秒後ではなく即座に決着しなければならない。
    await new Promise((resolve) => setImmediate(resolve));
    stream.disconnect();
    await expect(connecting).rejects.toThrow(/stopped before authentication/);
  });

  // 【補足】SDK の 'error' イベントのログは、秘密を含み得る複数行メッセージでも 1 行に収める
  // （改行・CR をエスケープし、偽のログ行を作らせない）。
  it('the SDK error logger sanitizes a multi-line credential-bearing message', async () => {
    const written: string[] = [];
    const spy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation((chunk: unknown) => {
        written.push(String(chunk));
        return true;
      });
    const { stream } = await authenticatedSetup();
    mockState.instance!.emit(
      'error',
      new Error('secret=ABC123\nsecond line\r\nthird'),
    );
    const errLines = written.filter((l) => l.includes('SDK error'));
    expect(errLines).toHaveLength(1);
    // One physical line: real newlines are rendered as escapes, not emitted.
    // 物理的に 1 行: 実際の改行は出力されず、エスケープ表記になる。
    expect(errLines[0]!.includes('\nsecond line')).toBe(false);
    expect(errLines[0]).toContain('\\n');
    spy.mockRestore();
    stream.disconnect();
  });

  // 【補足】deps.lock() は状態ディレクトリを所有者のみアクセス可（0700）で作り、排他ロックを取る。
  // 同じボットを 2 プロセスで動かすと互いに kick し合うため、2 つ目の取得は即座に失敗させる。
  // `mode & 0o777` でパーミッションのビットだけを取り出して比較している。
  it('deps.lock creates the directory 0700 and a second acquire refuses', async () => {
    const { mkdtempSync, rmSync, statSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const parent = mkdtempSync(join(tmpdir(), 'wecom-lock-'));
    const dir = join(parent, 'state-dir');
    const deps = createManagedWecomDeps();
    const release = await deps.lock(dir, () => {});
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    // retries:0 → a second owner surfaces the refusal immediately, not blocks.
    // retries:0 なので、2 つ目の所有者は待たされずに即座に拒否される。
    await expect(deps.lock(dir, () => {})).rejects.toThrow();
    await release();
    rmSync(parent, { recursive: true, force: true });
  });

  it('a transient disconnect keeps the inbound gate open across reconnect', async () => {
    const { stream, received, stops } = await authenticatedSetup();
    mockState.instance!.emit('disconnected', 'network blip');
    // The SDK reconnects and re-authenticates on the same client; the deps
    // must NOT close the inbound gate (only a kick is fatal).
    // SDK は同じクライアントで再接続・再認証する。deps は受信ゲートを閉じてはならない（致命的なのは kick だけ）。
    mockState.instance!.emit('authenticated');
    mockState.instance!.emit('message.text', textFrame());
    expect(received).toHaveLength(1);
    expect(stops).toEqual([]);
    stream.disconnect();
  });
});
