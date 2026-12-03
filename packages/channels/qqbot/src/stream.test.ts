import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import {
  type QQChannel as QQChannelClass,
  DeliveryError,
} from './QQChannel.js';
import type { ToolCallEvent } from '@qwen-code/channel-base';
// 【補足】このファイルの役割: QQ ボット チャネル（packages/channels/qqbot/src/QQChannel.ts の QQChannel）の
// 「ストリーミング返信」処理を検証する単体テスト。LLM の応答はチャンク（断片）単位で届くので、QQChannel は
// セッションごとにバッファ（streamState）へ溜め、2 秒間新しいチャンクが来なければ（アイドルフラッシュ）、
// ツール呼び出し時（onToolCall）、応答完了時（onResponseComplete）に QQ API へ送信する。
// QQ API の受動返信（passive reply）は「元メッセージの msg_id + 連番 msg_seq」で重複排除されるため、
// 返信先アンカー（sessionReplyMsgId）・msg_seq カウンター（msgSeqMap）・送信中マーカー（flushingSessions）・
// 削除延期フラグ（pendingStreamDelete）・サイドバッファ（streamOrphanBuffer、通称スタッシュ）などの
// 状態が複雑に絡む。ここではターンの置き換え（superseded）・キャンセル・送信失敗・TTL 失効・切断などの
// 競合パターンで「返信が欠けない・重複しない・別のメッセージにぶら下がらない・状態がリークしない」ことを確認する。
// 実際のネットワーク送信（./api.js の sendQQMessage）はモックし、vi.useFakeTimers() で時間を進めて検証する。
// 関連テスト: events.test.ts（イベント処理）、send.test.ts（送信経路）。

const { mockSendQQMessage, mockFetchAccessToken, responseMessageIdRef } =
  vi.hoisted(() => ({
    mockSendQQMessage: vi.fn(),
    mockFetchAccessToken: vi.fn(),
    // Mutable so a test can make the mocked ChannelBase report the messageId of
    // the turn a response belongs to, and change it mid-flight to simulate a
    // successor turn taking the slot.
    // 日本語
    // 変更可能（mutable）にしてあるのは、モックした ChannelBase が「その応答がどのターンの messageId に
    // 属するか」を返せるようにし、さらに途中で値を変えて後継ターン（successor turn）がスロットを
    // 奪う状況を再現できるようにするため。
    // 【補足】vi.hoisted() は vi.mock() のファクトリより先に評価されるので、ファクトリ内から参照できる。
    responseMessageIdRef: { current: undefined as string | undefined },
  }));

// The mocked ChannelBase's getResponseSourceLabel answer. Mutable so a test can
// model the per-turn state a successor overwrites: the stash/sealed-head
// delivery must take its label from the turn that wrote the text, not from this
// lookup.
// 日本語
// モックした ChannelBase の getResponseSourceLabel が返す値。変更可能にしてあるのは、後継ターンが
// 上書きするターン単位の状態を再現するため: スタッシュ / 封印済みヘッド（sealed head）の配信では、
// ラベルをこの参照からではなく、テキストを書いたターン自身から取らなければならない。
const responseSourceLabelRef = { current: undefined as string | undefined };

// 【補足】ここから下は依存モジュールのモック。ファイル I/O（node:fs）、QQ API 呼び出し（./api.js）、
// 認証情報（./accounts.js）、QR ログイン（./login.js）を差し替え、実ネットワークやディスクに触れないようにする。
vi.mock('node:fs', () => ({
  mkdirSync: vi.fn(),
  readFileSync: vi.fn(),
  writeFileSync: vi.fn(),
  existsSync: vi.fn(() => false),
  renameSync: vi.fn(),
}));

vi.mock('./api.js', () => ({
  sendQQMessage: mockSendQQMessage,
  getApiBase: () => 'https://api.sgroup.qq.com',
  fetchAccessToken: mockFetchAccessToken,
  fetchGatewayUrl: vi.fn(),
}));

vi.mock('./accounts.js', () => ({
  getCredsFilePath: () => '/tmp/test-creds.json',
  loadCredentials: () => null,
  saveCredentials: vi.fn(),
}));

vi.mock('./login.js', () => ({
  qrCodeLogin: vi.fn(),
}));

vi.mock('@qwen-code/channel-base', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/channel-base')>();
  return {
    // Spread the real module so tests assert against the shipped exports
    // (truncateUtf16Units and the sanitizers in particular) instead of
    // hand-written mirrors; only the base classes and the path helper are
    // stubbed.
    // 日本語
    // 実モジュールを展開（spread）しておくことで、テストは手書きの模造品ではなく実際に出荷される export
    // （特に truncateUtf16Units とサニタイザー群）に対して検証する。スタブにするのは基底クラス群と
    // パスヘルパーだけ。
    // 【補足】ChannelBase は QQChannel の親クラス。ここでは最小限の代役クラスに置き換え、テストから
    // responseMessageIdRef / responseSourceLabelRef で戻り値を操作できるようにしている。
    ...actual,
    ChannelBase: class {
      protected config: Record<string, unknown> = {};
      protected bridge: Record<string, unknown> = {};
      protected router: Record<string, unknown> = {};
      protected name: string = '';
      constructor(
        name: string,
        config: Record<string, unknown>,
        bridge: Record<string, unknown>,
        options?: Record<string, unknown>,
      ) {
        this.name = name;
        this.config = config;
        this.bridge = bridge;
        this.router = (options?.['router'] ?? {}) as Record<string, unknown>;
      }
      protected handleInbound(_env: unknown): Promise<void> {
        return Promise.resolve();
      }
      /** Minimal stand-in for ChannelBase.setBridge (bridge crash-recovery). （ChannelBase.setBridge の最小限の代役。ブリッジのクラッシュ復旧で使われる） */
      setBridge(bridge: Record<string, unknown>): void {
        this.bridge = bridge;
        (
          this.router as { setBridge?: (b: Record<string, unknown>) => void }
        ).setBridge?.(bridge);
      }
      protected getResponseMessageId(_sessionId: string): string | undefined {
        return responseMessageIdRef.current;
      }
      protected getResponseSourceLabel(_sessionId: string): string | undefined {
        return responseSourceLabelRef.current;
      }
      protected isProactivePromptTurn(_sessionId: string): boolean {
        return false;
      }
      protected formatMarkdownAttributedText(
        text: string,
        sourceLabel?: string,
      ): string {
        const label = sourceLabel?.replace(
          /([\\`*_[\]{}()#+.!|>~-])/gu,
          '\\$1',
        );
        return label ? `${label}\n${text}` : text;
      }
      protected formatAttributedText(
        text: string,
        sourceLabel?: string,
      ): string {
        return sourceLabel ? `${sourceLabel} ${text}` : text;
      }
      protected async onResponseComplete(
        _chatId: string,
        fullText: string,
        sessionId: string,
      ): Promise<void> {
        await (
          this as unknown as {
            sendResponseMessage: (
              c: string,
              t: string,
              s: string,
            ) => Promise<void>;
          }
        ).sendResponseMessage(_chatId, fullText, sessionId);
      }
      onSessionDied(_sessionId: string): void {
        // no-op in mock; overridden by QQChannel
        // 日本語訳: モックでは何もしない。QQChannel 側でオーバーライドされる
      }
    },
    SessionRouter: class {
      restoreSessions(): Promise<void> {
        return Promise.resolve();
      }
    },
    getGlobalQwenDir: () => '/tmp/test-qwen',
    // The sanitizers and code-point truncation are pure: keep the shipped
    // implementations rather than mirrors, so the double cannot diverge from
    // what production imports. Pinned by the test double suite at the bottom
    // of this file.
    // 日本語
    // サニタイザーとコードポイント単位の切り詰めは純粋関数: 模造品ではなく出荷実装をそのまま使い、
    // テストダブル（test double）が本番の import 内容と食い違わないようにする。このことはファイル末尾の
    // テストダブル用スイートで固定（pin）している。
    sanitizeLogText: actual.sanitizeLogText,
    sanitizeSenderName: actual.sanitizeSenderName,
    sanitizePromptText: actual.sanitizePromptText,
    truncateCodePoints: actual.truncateCodePoints,
  };
});

const { QQChannel } = await import('./QQChannel.js');
// 【補足】モック定義の後で動的 import（top-level await）する。vi.mock は巻き上げられるが、
// 明示的に後から import することでモック適用済みの QQChannel を確実に取得する。

type MockResponse = {
  ok: boolean;
  status: number;
  text: () => Promise<string>;
};

// 【補足】fetch の Response を模した最小オブジェクトを作る。sendQQMessage のモック戻り値に使う。
function mockResponse(ok: boolean, status = 200): MockResponse {
  return { ok, status, text: async () => '' };
}

// 【補足】テスト用の QQChannel を生成する。アクセストークンを事前に設定して認証処理を省き、
// 'test-chat' / 'chat-a' / 'chat-b' を C2C（1 対 1 チャット）として登録しておく。
// private フィールドへは `as unknown as Record<string, unknown>` でキャストして触る
// （Java のリフレクションで private に触るのに近いテスト専用の手口）。
function makeChannel(
  overrides: Record<string, unknown> = {},
  bridgeOverride: Record<string, unknown> = {},
): QQChannelClass {
  const ch = new QQChannel(
    'test-bot',
    {
      type: 'qq',
      token: '',
      senderPolicy: 'open' as const,
      allowedUsers: [],
      sessionScope: 'user' as const,
      cwd: '/tmp',
      groupPolicy: 'disabled' as const,
      dmPolicy: 'open',
      groups: {},
      appID: 'test-app-id',
      appSecret: 'test-secret',
      ...overrides,
    },
    bridgeOverride as unknown as import('@qwen-code/channel-base').ChannelAgentBridge,
  );
  const chp = ch as unknown as Record<string, unknown>;
  chp['accessToken'] = 'test-token';
  chp['tokenExpiresAt'] = Date.now() + 3600_000;
  (chp['chatTypeMap'] as Map<string, string>).set('test-chat', 'c2c');
  (chp['chatTypeMap'] as Map<string, string>).set('chat-a', 'c2c');
  (chp['chatTypeMap'] as Map<string, string>).set('chat-b', 'c2c');
  return ch;
}

// 【補足】QQChannel の private な streamState（セッション ID → ストリーミング状態）を取り出すヘルパー。
// buffer: 未送信テキスト、timer: アイドルフラッシュ用タイマー、msgId: 返信先アンカー、turn: 作成時のターン番号、
// sealedPre: 応答境界（response boundary）で封印された先頭部分。
function streamState(ch: QQChannelClass) {
  return (ch as unknown as Record<string, unknown>)['streamState'] as Map<
    string,
    {
      chatId: string;
      buffer: string;
      timer: ReturnType<typeof setTimeout> | null;
      sourceLabel?: string;
      msgId?: string;
      turn: number;
      sealedPre?: string;
    }
  >;
}

/**
 * The ownership-keyed flush marker's value is the awaited streamState entry —
 * production never stores `undefined`, so fixtures seed a real entry shape.
 *
 * 日本語
 * 所有者キー付き（ownership-keyed）フラッシュマーカー（flushingSessions）の値は、await 中の streamState
 * エントリそのもの — 本番コードが `undefined` を格納することはないので、フィクスチャも実際のエントリ形状を入れる。
 */
type FlushMarkerState = {
  chatId: string;
  buffer: string;
  timer: ReturnType<typeof setTimeout> | null;
  retryCount: number;
  turn: number;
};

function flushMarkerState(turn = 1): FlushMarkerState {
  return {
    chatId: 'test-chat',
    buffer: '',
    timer: null,
    retryCount: 0,
    turn,
  };
}

// 【補足】以下の onResponseChunk / onResponseComplete / onResponseBoundary / setReplyMsgId / onPromptStart は、
// QQChannel の protected/private メソッドを型キャスト経由で呼ぶ薄いラッパー。ChannelBase（ブリッジ）が
// 実運用で呼ぶフックを、テストから任意の順序・タイミングで直接呼び出して競合状態を再現するために使う。
function onResponseChunk(
  ch: QQChannelClass,
  chatId: string,
  chunk: string,
  sessionId: string,
  messageId?: string,
  sourceLabel?: string,
) {
  return (
    ch as unknown as {
      onResponseChunk: (
        c: string,
        h: string,
        s: string,
        segment?: { messageId?: string; sourceLabel?: string },
      ) => void;
    }
  ).onResponseChunk(
    chatId,
    chunk,
    sessionId,
    messageId || sourceLabel ? { messageId, sourceLabel } : undefined,
  );
}

function onResponseComplete(
  ch: QQChannelClass,
  chatId: string,
  fullText: string,
  sessionId: string,
) {
  return (
    ch as unknown as {
      onResponseComplete: (c: string, f: string, s: string) => Promise<void>;
    }
  ).onResponseComplete(chatId, fullText, sessionId);
}

function onResponseBoundary(
  ch: QQChannelClass,
  chatId: string,
  sessionId: string,
) {
  return (
    ch as unknown as {
      onResponseBoundary: (c: string, s: string) => void;
    }
  ).onResponseBoundary(chatId, sessionId);
}

function setReplyMsgId(ch: QQChannelClass, chatId: string, msgId: string) {
  (
    ch as unknown as {
      setReplyMsgId: (c: string, m: string) => void;
    }
  ).setReplyMsgId(chatId, msgId);
}

function onPromptStart(
  ch: QQChannelClass,
  chatId: string,
  sessionId: string,
  messageId?: string,
) {
  (
    ch as unknown as {
      onPromptStart: (c: string, s: string, m?: string) => void;
    }
  ).onPromptStart(chatId, sessionId, messageId);
}

// 【補足】onToolCall に渡すツール呼び出しイベントの最小フィクスチャ。
function toolCall(sessionId: string): ToolCallEvent {
  return {
    sessionId,
    toolCallId: 'tc-1',
    toolName: 'search',
    args: { q: 'weather' },
  } as unknown as ToolCallEvent;
}

/** Helper: drain microtasks to let async sendMessage chains settle. （ヘルパー: マイクロタスクを何度か消化し、非同期の sendMessage チェーンを決着させる） */
// 【補足】Promise の .then() はマイクロタスクとして実行されるので、await Promise.resolve() を複数回
// 挟むと、多段の .then/.catch/.finally チェーンが進む。偽タイマーではマイクロタスクは進まないため必要。
async function drain() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

/** Join everything written to process.stderr since the last spy call. （前回のスパイ呼び出し以降に process.stderr へ書かれた内容をすべて連結する） */
function capturedStderr(): string {
  return vi
    .mocked(process.stderr.write)
    .mock.calls.map((c) => String(c[0]))
    .join('');
}

/** No lone surrogate: the runtime check behind String#isWellFormed. （孤立サロゲート（lone surrogate）がないこと: String#isWellFormed の背後にある実行時チェック） */
function wellFormed(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

// ────────────────────────────────────────────────────────────────

// 【補足】onResponseChunk: チャンクを受け取ったときのバッファ蓄積・アイドルタイマー設定・
// 前ターンの古い状態（stale state）の破棄を検証する。
describe('onResponseChunk', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSendQQMessage.mockResolvedValue(mockResponse(true));
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // 【補足】最初のチャンクで streamState エントリが作られ、アイドルタイマーが設定されることを確認。
  it('creates a new streamState entry with the chunk and sets an idle timer', () => {
    const ch = makeChannel();
    onResponseChunk(ch, 'test-chat', 'hello', 'sess-1');

    const st = streamState(ch);
    expect(st.has('sess-1')).toBe(true);
    expect(st.get('sess-1')!.buffer).toBe('hello');
    expect(st.get('sess-1')!.chatId).toBe('test-chat');
    expect(st.get('sess-1')!.timer).not.toBeNull();
  });

  // 【補足】発信元ラベル（sourceLabel）はリトライ用の生バッファとは別に保持され、送信時に 1 回だけ
  // Markdown エスケープされて先頭に付くことを確認。
  it('keeps source metadata separate from the raw retry buffer and labels the flush once', async () => {
    const ch = makeChannel();
    onResponseChunk(
      ch,
      'test-chat',
      'raw response',
      'sess-1',
      undefined,
      '[review_*]',
    );

    expect(streamState(ch).get('sess-1')).toMatchObject({
      buffer: 'raw response',
      sourceLabel: '[review_*]',
    });

    vi.advanceTimersByTime(2000);
    await drain();
    const body = mockSendQQMessage.mock.calls[0]?.[3] as {
      markdown: { content: string };
    };
    expect(body.markdown.content).toBe('\\[review\\_\\*\\]\nraw response');
  });

  // 【補足】同じセッションのチャンクは 1 つのバッファに連結されることを確認。
  it('accumulates multiple chunks into the same session buffer', () => {
    const ch = makeChannel();
    onResponseChunk(ch, 'test-chat', 'hello', 'sess-1');
    onResponseChunk(ch, 'test-chat', ' world', 'sess-1');
    onResponseChunk(ch, 'test-chat', '!', 'sess-1');

    expect(streamState(ch).get('sess-1')!.buffer).toBe('hello world!');
  });

  // 【補足】セッションが違えばバッファも独立していることを確認。
  it('maintains independent buffers for different sessions', () => {
    const ch = makeChannel();
    onResponseChunk(ch, 'chat-a', 'aaa', 'sess-a');
    onResponseChunk(ch, 'chat-b', 'bbb', 'sess-b');

    const st = streamState(ch);
    expect(st.get('sess-a')!.buffer).toBe('aaa');
    expect(st.get('sess-a')!.chatId).toBe('chat-a');
    expect(st.get('sess-b')!.buffer).toBe('bbb');
    expect(st.get('sess-b')!.chatId).toBe('chat-b');
    expect(st.size).toBe(2);
  });

  // 【補足】新しいチャンクが来たら前のアイドルタイマーが clearTimeout されることを確認。
  it('cancels previous idle timer when a new chunk arrives', () => {
    const ch = makeChannel();
    vi.spyOn(global, 'clearTimeout');

    onResponseChunk(ch, 'test-chat', 'first', 'sess-1');
    const firstTimer = streamState(ch).get('sess-1')!.timer;

    onResponseChunk(ch, 'test-chat', 'second', 'sess-1');
    expect(clearTimeout).toHaveBeenCalledWith(firstTimer);
  });

  // 【補足】onPromptStart で設定した返信先アンカー（msgId）が、エントリ作成時に取り込まれることを確認。
  it('snaps the onPromptStart anchor into the streamState entry on creation', () => {
    const ch = makeChannel();
    // onPromptStart anchors the session; the first chunk carries it into
    // the new streamState entry.
    // 日本語訳: onPromptStart がセッションのアンカーを設定し、最初のチャンクがそれを新しい
    // streamState エントリに持ち込む。
    onPromptStart(ch, 'test-chat', 'sess-1', 'msg-A');

    onResponseChunk(ch, 'test-chat', 'hello', 'sess-1');

    expect(streamState(ch).get('sess-1')!.msgId).toBe('msg-A');
  });

  // 【補足】チャンクが来るたびに 2 秒のアイドルタイマーがリセットされる（1.5 秒 + 1.5 秒では送信されない）ことを確認。
  it('resets the idle timer on each new chunk', async () => {
    const ch = makeChannel();
    onResponseChunk(ch, 'test-chat', 'part1', 'sess-1');

    vi.advanceTimersByTime(1500);
    onResponseChunk(ch, 'test-chat', 'part2', 'sess-1');

    vi.advanceTimersByTime(1500);
    await drain();
    expect(mockSendQQMessage).not.toHaveBeenCalled();

    vi.advanceTimersByTime(500);
    await drain();
    expect(mockSendQQMessage).toHaveBeenCalledTimes(1);
  });

  // 【補足】前ターンの古い streamState が、新ターンの最初のチャンクで破棄され、前ターンの保留フラグも
  // クリアされること。ただし送信中マーカーと msg_seq は送信中チェーン自身が決着時に解放することを確認。
  it('drops stale state from a previous turn and clears its parking flags', async () => {
    const ch = makeChannel();
    let resolveSend: (v: MockResponse) => void;
    const sendPromise = new Promise<MockResponse>((r) => {
      resolveSend = r;
    });
    mockSendQQMessage.mockReturnValue(sendPromise);
    const chp = ch as unknown as Record<string, unknown>;
    const flushingSessions = chp['flushingSessions'] as Map<string, unknown>;
    const pendingStreamDelete = chp['pendingStreamDelete'] as Set<string>;
    const flushedSessions = chp['flushedSessions'] as Set<string>;

    // Turn 1 anchors and streams; its idle flush captured the buffer and is
    // in flight (send pending), and the completion deferred the teardown
    // (pendingStreamDelete parked) when the new prompt starts before the
    // send settles. The stale entry carries NO residual (the flush already
    // took it), so the drop path runs.
    // 日本語
    // ターン 1 がアンカーを設定してストリーミングし、そのアイドルフラッシュがバッファを取り込んで送信中
    // （send 未決着）。完了処理は後始末を延期した（pendingStreamDelete に保留）状態で、送信が決着する前に
    // 新しいプロンプトが始まる。古いエントリには残余（residual）がない（フラッシュが既に取り込んだ）ので、
    // 破棄（drop）経路が実行される。
    onPromptStart(ch, 'test-chat', 'sess-1', 'msg-1');
    onResponseChunk(ch, 'test-chat', 'turn-1-buffer', 'sess-1');
    expect(streamState(ch).get('sess-1')!.turn).toBe(1);
    vi.advanceTimersByTime(2000);
    await drain();
    // Flush in flight: buffer captured, flushingSessions armed. Seed a
    // flushed record too — the stale-drop must clear it along with the
    // other turn-1 parking flags (thread 56).
    // 日本語
    // フラッシュ送信中: バッファは取り込まれ、flushingSessions が設定済み。flushed 記録も入れておく —
    // 古い状態の破棄では、ターン 1 の他の保留フラグと一緒にこれもクリアされなければならない（thread 56）。
    expect(streamState(ch).get('sess-1')!.buffer).toBe('');
    expect(flushingSessions.has('sess-1')).toBe(true);
    flushedSessions.add('sess-1');
    pendingStreamDelete.add('sess-1');

    // Turn 2 starts: bumps the turn counter and overwrites the anchor.
    // 日本語訳: ターン 2 開始: ターンカウンターを進め、アンカーを上書きする。
    onPromptStart(ch, 'test-chat', 'sess-1', 'msg-2');

    // The first chunk of turn 2 hits the stale-state branch: the old entry
    // (turn=1) is dropped along with its parking flags, and a fresh entry is
    // created under turn 2's anchor.
    // 日本語
    // ターン 2 の最初のチャンクは古い状態の分岐に入る: 古いエントリ（turn=1）は保留フラグごと破棄され、
    // ターン 2 のアンカーで新しいエントリが作られる。
    onResponseChunk(ch, 'test-chat', 'turn-2-chunk', 'sess-1');

    const st = streamState(ch).get('sess-1')!;
    expect(st.buffer).toBe('turn-2-chunk');
    expect(st.msgId).toBe('msg-2');
    expect(st.turn).toBe(2);
    // The turn-1 parking flags are cleared so turn 2's onResponseComplete /
    // onPromptEnd are not short-circuited into a silent reply loss.
    // 日本語訳: ターン 1 の保留フラグがクリアされるので、ターン 2 の onResponseComplete / onPromptEnd が
    // 短絡されて返信が黙って失われることはない。
    expect(pendingStreamDelete.has('sess-1')).toBe(false);
    expect(flushedSessions.has('sess-1')).toBe(false);
    // The flush marker is NOT cleared here: it is ownership-keyed, and only
    // the chain whose send is still in flight may release it.
    // 日本語訳: フラッシュマーカーはここではクリアされない: マーカーは所有者キー付きで、
    // 送信がまだ進行中のチェーンだけが解放できる。
    expect(flushingSessions.has('sess-1')).toBe(true);

    const seqMap = chp['msgSeqMap'] as Map<string, number>;

    // In flight: the superseded branch's release was vetoed by the live flush
    // marker, so the counter is still registered. Without this the final
    // `has('msg-1') === false` below cannot tell that veto apart from an
    // immediate reclaim (the settling chain would find nothing to delete).
    // 日本語
    // 送信中: 置き換え済み分岐の解放は生きたフラッシュマーカーに拒否（veto）されたので、カウンターは
    // まだ登録されている。これがないと、下の最終的な `has('msg-1') === false` が「拒否」と「即時回収」を
    // 区別できない（決着するチェーンが削除対象を見つけられなくなる）。
    expect(seqMap.get('msg-1')).toBe(1);

    // Clean up the still-pending turn-1 send; its own chain releases both
    // the marker and the superseded turn's msg_seq counter on settle.
    // 日本語訳: まだ未決着のターン 1 の送信を片付ける。そのチェーン自身が決着時にマーカーと、
    // 置き換え済みターンの msg_seq カウンターの両方を解放する。
    resolveSend!(mockResponse(true));
    await drain();
    expect(flushingSessions.has('sess-1')).toBe(false);
    // The superseded turn's counter was released by the in-flight chain's
    // own settle, not by the superseded branch (its release was vetoed by
    // the live flush marker).
    // 日本語訳: 置き換え済みターンのカウンターは、置き換え済み分岐ではなく送信中チェーン自身の決着で解放された
    // （置き換え済み分岐の解放は生きたフラッシュマーカーに拒否された）。
    expect(seqMap.has('msg-1')).toBe(false);
  });

  // 【補足】置き換え済みターンの送信が一時的失敗（transient failure）したとき、戻し先のエントリがないため
  // 捨てられるペイロードが stderr に記録される（黙って消えない）ことを確認。
  it('reports the payload a superseded in-flight send drops on a transient failure', async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const pendingStreamDelete = chp['pendingStreamDelete'] as Set<string>;
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);

    // Turn 1's idle flush captures 'turn-1-buffer' and stays in flight.
    // 日本語訳: ターン 1 のアイドルフラッシュが 'turn-1-buffer' を取り込み、送信中のままになる。
    onPromptStart(ch, 'test-chat', 'sess-1', 'msg-1');
    onResponseChunk(ch, 'test-chat', 'turn-1-buffer', 'sess-1');
    let rejectSend!: (e: unknown) => void;
    mockSendQQMessage.mockReturnValueOnce(
      new Promise<MockResponse>((_resolve, reject) => {
        rejectSend = reject;
      }),
    );
    vi.advanceTimersByTime(2000);
    await drain();
    expect(streamState(ch).get('sess-1')!.buffer).toBe('');

    // Turn 1's completion deferred to the in-flight chain; turn 2 then starts
    // and its first chunk drops the stale entry (no residual), clearing the
    // park flag so turn 2 is not short-circuited.
    // 日本語
    // ターン 1 の完了は送信中チェーンに延期された。続いてターン 2 が始まり、その最初のチャンクが古いエントリ
    // （残余なし）を破棄して保留フラグをクリアするので、ターン 2 は短絡されない。
    pendingStreamDelete.add('sess-1');
    onPromptStart(ch, 'test-chat', 'sess-1', 'msg-2');
    onResponseChunk(ch, 'test-chat', 'turn-2-chunk', 'sess-1');
    expect(pendingStreamDelete.has('sess-1')).toBe(false);

    // The superseded send fails transiently with no entry left to re-buffer
    // into: its payload is abandoned (a superseded turn's payload is never
    // re-sealed into a successor), and that loss must be observable.
    // 日本語
    // 置き換え済みの送信が一時的に失敗するが、戻し先のエントリがもうない: そのペイロードは放棄される
    // （置き換え済みターンのペイロードが後継ターンに再封印されることはない）。そしてその損失は観測可能でなければならない。
    rejectSend(new DeliveryError('RATE_LIMITED', 'rate limited'));
    await drain();

    expect(capturedStderr()).toContain('dropped 13 chars of an abandoned turn');
    stderrSpy.mockRestore();
  });
});

// 【補足】アイドルフラッシュ: 最後のチャンクから IDLE_FLUSH_MS（2 秒）経過で自動送信される挙動と、
// 返信先アンカー（msg_id）・msg_seq カウンターの管理を検証する。
describe('idle-flush timer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSendQQMessage.mockResolvedValue(mockResponse(true));
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // 【補足】最後のチャンクから 2 秒後にバッファが自動送信されることを確認。
  it('auto-flushes the buffer 2 seconds after the last chunk', async () => {
    const ch = makeChannel();
    onResponseChunk(ch, 'test-chat', 'auto-flush me', 'sess-1');

    expect(streamState(ch).get('sess-1')!.timer).not.toBeNull();

    vi.advanceTimersByTime(2000);
    await drain();

    expect(mockSendQQMessage).toHaveBeenCalledTimes(1);
    // Verify content was sent (sendQQMessage takes 4 args, body is 4th)
    // 日本語訳: 送信内容の確認（sendQQMessage は引数 4 つで、本文は 4 番目）
    const body = mockSendQQMessage.mock.calls[0][3] as Record<string, unknown>;
    expect((body.markdown as Record<string, string>).content).toBe(
      'auto-flush me',
    );
  });

  // 【補足】アイドルフラッシュが成功したら streamState エントリが削除されることを確認。
  it('deletes streamState on successful idle flush', async () => {
    const ch = makeChannel();
    onResponseChunk(ch, 'test-chat', 'hello', 'sess-1');

    vi.advanceTimersByTime(2000);
    await drain();

    // streamState cleaned up on success
    // 日本語訳: 成功時に streamState が片付く
    expect(streamState(ch).has('sess-1')).toBe(false);
    // Verify content was sent
    // 日本語訳: 送信内容の確認
    const body = mockSendQQMessage.mock.calls[0][3] as Record<string, unknown>;
    expect((body.markdown as Record<string, string>).content).toBe('hello');
  });

  // 【補足】onToolCall が先にバッファを空にしていれば、アイドルタイマー発火時に何も送らないことを確認。
  it('does not flush if buffer was already emptied by onToolCall', async () => {
    const ch = makeChannel();
    onResponseChunk(ch, 'test-chat', 'pre-tool text', 'sess-1');
    ch.onToolCall('test-chat', toolCall('sess-1'));
    await drain();
    mockSendQQMessage.mockClear();

    vi.advanceTimersByTime(2000);
    await drain();
    expect(mockSendQQMessage).not.toHaveBeenCalled();
  });

  // 【補足】セッションごとに独立したアイドルタイマーを持つことを確認。
  it('each session has its own independent idle timer', async () => {
    const ch = makeChannel();
    onResponseChunk(ch, 'chat-a', 'a-text', 'sess-a');
    vi.advanceTimersByTime(1500);
    onResponseChunk(ch, 'chat-b', 'b-text', 'sess-b');

    vi.advanceTimersByTime(500);
    await drain();
    expect(mockSendQQMessage).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1500);
    await drain();
    expect(mockSendQQMessage).toHaveBeenCalledTimes(2);
  });

  // 【補足】同じチャット内の複数ストリームが、それぞれの発端メッセージ（originating message）に紐付いたままであることを確認。
  it('keeps same-chat streams bound to their originating messages', async () => {
    const ch = makeChannel();
    const replyContexts = (
      ch as unknown as {
        replyContextByMessageId: Map<
          string,
          { chatId: string; msgId: string; timestamp: number }
        >;
      }
    ).replyContextByMessageId;
    const timestamp = Date.now();
    replyContexts.set('msg-a', {
      chatId: 'test-chat',
      msgId: 'msg-a',
      timestamp,
    });
    replyContexts.set('msg-b', {
      chatId: 'test-chat',
      msgId: 'msg-b',
      timestamp,
    });

    onResponseChunk(ch, 'test-chat', 'a-1', 'session-a', 'msg-a');
    onResponseChunk(ch, 'test-chat', 'b-1', 'session-b', 'msg-b');
    vi.advanceTimersByTime(2000);
    await drain();

    expect(mockSendQQMessage).toHaveBeenCalledTimes(2);
    expect(mockSendQQMessage.mock.calls[0][3]).toMatchObject({
      msg_id: 'msg-a',
      msg_seq: 1,
    });
    expect(mockSendQQMessage.mock.calls[1][3]).toMatchObject({
      msg_id: 'msg-b',
      msg_seq: 1,
    });

    onResponseChunk(ch, 'test-chat', 'a-2', 'session-a', 'msg-a');
    vi.advanceTimersByTime(2000);
    await drain();
    expect(mockSendQQMessage.mock.calls[2][3]).toMatchObject({
      msg_id: 'msg-a',
      msg_seq: 2,
    });
  });

  // 【補足】ストリーム途中で新しいメッセージがチャット単位の replyMsgId を上書きしても、チャンクは
  // 元の msgId に紐付いたまま送られることを確認。
  it('keeps chunks anchored to the originating msgId when a newer message overwrites replyMsgId mid-stream', async () => {
    const ch = makeChannel();
    // User A's message starts a streaming reply; onPromptStart anchors it.
    // 日本語訳: ユーザー A のメッセージがストリーミング返信を開始し、onPromptStart がアンカーを設定する。
    onPromptStart(ch, 'test-chat', 'sess-A', 'msg-A');
    onResponseChunk(ch, 'test-chat', 'chunk1 ', 'sess-A');

    // User B's message arrives mid-stream and overwrites the chat-level entry.
    // 日本語訳: ユーザー B のメッセージがストリーム途中に届き、チャット単位のエントリを上書きする。
    setReplyMsgId(ch, 'test-chat', 'msg-B');

    vi.advanceTimersByTime(2000);
    await drain();

    expect(mockSendQQMessage).toHaveBeenCalledTimes(1);
    const body = mockSendQQMessage.mock.calls[0][3] as Record<string, unknown>;
    // A's chunk must stay under A's msg_id — not get re-parented onto B.
    // 日本語訳: A のチャンクは A の msg_id に留まらなければならない — B に付け替えられてはならない。
    expect(body['msg_id']).toBe('msg-A');
  });

  // 【補足】同じチャットの 2 セッションが、それぞれ自分の msgId にチャンクを紐付けることを確認。
  it('two sessions on the same chat each anchor their streaming chunks to their own msgId', async () => {
    const ch = makeChannel();
    // A triggers a stream.
    // 日本語訳: A がストリームを開始する。
    onPromptStart(ch, 'test-chat', 'sess-A', 'msg-A');
    onResponseChunk(ch, 'test-chat', 'part-A ', 'sess-A');
    // B arrives mid-stream, overwrites the entry, and triggers its own stream.
    // 日本語訳: B がストリーム途中に届き、エントリを上書きして自分のストリームを開始する。
    setReplyMsgId(ch, 'test-chat', 'msg-B');
    onPromptStart(ch, 'test-chat', 'sess-B', 'msg-B');
    onResponseChunk(ch, 'test-chat', 'part-B ', 'sess-B');

    vi.advanceTimersByTime(2000);
    await drain();

    expect(mockSendQQMessage).toHaveBeenCalledTimes(2);
    // Assert the (msg_id, content) pairing, not just the multiset of ids: a
    // regression that resolves a sibling session's anchor produces the same
    // sorted ids ['msg-A','msg-B'] while cross-posting each session's text.
    // 日本語
    // id の集合だけでなく（msg_id, 内容）の組を検証する: 兄弟セッションのアンカーを解決してしまう退行
    // （regression）でも、ソート済み id は ['msg-A','msg-B'] と同じになるが、各セッションのテキストが相互に混線する。
    const delivered = mockSendQQMessage.mock.calls
      .map((c) => {
        const body = c[3] as Record<string, unknown>;
        return [
          body['msg_id'],
          (body['markdown'] as Record<string, string>).content,
        ];
      })
      .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
    // Each session's chunk goes under the msgId that triggered it.
    // 日本語訳: 各セッションのチャンクは、それを発生させた msgId の下に送られる。
    expect(delivered).toEqual([
      ['msg-A', 'part-A '],
      ['msg-B', 'part-B '],
    ]);
  });

  // 【補足】上書きされた msgId に紐付くストリームが、自分の msg_seq カウンターを保持し続けることを確認。
  // （msg_seq が 1 に戻ると QQ 側で重複とみなされ、返信が黙って捨てられるため）
  it('a stream anchored to an overwritten msgId keeps its msg_seq counter (not reset by setReplyMsgId)', async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const seqMap = chp['msgSeqMap'] as Map<string, number>;
    onPromptStart(ch, 'test-chat', 'sess-A', 'msg-A');
    // Establish the chat-level entry pointing at msg-A FIRST, then overwrite
    // it with msg-B while A's stream is live. setReplyMsgId itself never drops
    // the previous msgId's counter (see its NOTE); this pins that the
    // overwrite is not what reclaims it — the counter survives because the
    // session anchor still names msg-A.
    // 日本語
    // まずチャット単位のエントリを msg-A に向けて作り、A のストリームが生きている間に msg-B で上書きする。
    // setReplyMsgId 自体は前の msgId のカウンターを捨てない（その NOTE 参照）。ここで固定するのは
    // 「上書きがカウンターを回収するわけではない」こと — セッションのアンカーがまだ msg-A を指しているので
    // カウンターは生き残る。
    setReplyMsgId(ch, 'test-chat', 'msg-A');
    onResponseChunk(ch, 'test-chat', 'part1 ', 'sess-A');

    // A's first chunk is sent (seq 1 for msg-A).
    // 日本語訳: A の最初のチャンクが送信される（msg-A の seq 1）。
    vi.advanceTimersByTime(2000);
    await drain();
    expect(seqMap.get('msg-A')).toBe(1);

    // B overwrites the chat-level entry while A's stream continues.
    // 日本語訳: A のストリームが続く間に B がチャット単位のエントリを上書きする。
    setReplyMsgId(ch, 'test-chat', 'msg-B');
    onResponseChunk(ch, 'test-chat', 'part2 ', 'sess-A');

    // A's seq counter must survive the overwrite (setReplyMsgId guard).
    // 日本語訳: A の seq カウンターは上書きを生き延びなければならない（setReplyMsgId のガード）。
    expect(seqMap.get('msg-A')).toBe(1);

    vi.advanceTimersByTime(2000);
    await drain();
    expect(mockSendQQMessage).toHaveBeenCalledTimes(2);
    // Second chunk of msg-A continues at seq 2, anchored to msg-A.
    // 日本語訳: msg-A の 2 つ目のチャンクは seq 2 で続き、msg-A に紐付く。
    expect(seqMap.get('msg-A')).toBe(2);
    const secondBody = mockSendQQMessage.mock.calls[1][3] as Record<
      string,
      unknown
    >;
    expect(secondBody['msg_id']).toBe('msg-A');
    expect(secondBody['msg_seq']).toBe(2);
  });

  // 【補足】キャンセルされたターンの古いアンカーが onPromptEnd で解放され、次のプロンプトが新しいアンカーを設定できることを確認。
  it('onPromptEnd releases a cancelled session anchor so the next prompt sets a fresh one', async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const sessionAnchors = chp['sessionReplyMsgId'] as Map<
      string,
      { msgId: string; timestamp: number }
    >;
    // A stale anchor left behind by a cancelled turn (onResponseComplete is
    // skipped on cancel, so only onPromptEnd can release it).
    // 日本語訳: キャンセルされたターンが残した古いアンカー（キャンセル時は onResponseComplete がスキップされる
    // ので、解放できるのは onPromptEnd だけ）。
    sessionAnchors.set('sess-A', { msgId: 'msg-OLD', timestamp: Date.now() });
    // Meanwhile the chat-level entry has moved on to a newer message.
    // 日本語訳: その間にチャット単位のエントリは新しいメッセージに移っている。
    setReplyMsgId(ch, 'test-chat', 'msg-NEW');

    // ChannelBase's finally invokes onPromptEnd even after cancellation.
    // 日本語訳: ChannelBase の finally は、キャンセル後でも onPromptEnd を呼び出す。
    (
      ch as unknown as { onPromptEnd: (c: string, s: string) => void }
    ).onPromptEnd('test-chat', 'sess-A');
    expect(sessionAnchors.has('sess-A')).toBe(false);

    // The next prompt on the same session anchors from ITS OWN triggering
    // message (onPromptStart) — the stale msg-OLD must not leak through.
    // 日本語訳: 同じセッションの次のプロンプトは、自分自身の発端メッセージからアンカーを設定する
    // （onPromptStart）— 古い msg-OLD が漏れ出してはならない。
    onPromptStart(ch, 'test-chat', 'sess-A', 'msg-NEW');
    onResponseChunk(ch, 'test-chat', 'hello ', 'sess-A');
    vi.advanceTimersByTime(2000);
    await drain();

    expect(mockSendQQMessage).toHaveBeenCalledTimes(1);
    const body = mockSendQQMessage.mock.calls[0][3] as Record<string, unknown>;
    expect(body['msg_id']).toBe('msg-NEW');
  });

  // 【補足】セッションのアンカー解放時、どこからも参照されない（孤立した）msg_seq は削除し、まだ使われているものは残すことを確認。
  it('releasing a session anchor purges its orphaned msg_seq entry (but keeps live ones)', () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const sessionAnchors = chp['sessionReplyMsgId'] as Map<
      string,
      { msgId: string; timestamp: number }
    >;
    const seqMap = chp['msgSeqMap'] as Map<string, number>;
    const replyMap = chp['replyMsgId'] as Map<
      string,
      { msgId: string; timestamp: number }
    >;
    const promptEnd = (ch: QQChannelClass, chatId: string, sessionId: string) =>
      (
        ch as unknown as { onPromptEnd: (c: string, s: string) => void }
      ).onPromptEnd(chatId, sessionId);

    // Session A streams under msg-A while the chat entry still references it.
    // 日本語訳: チャットエントリがまだ msg-A を参照している間に、セッション A が msg-A でストリーミングする。
    sessionAnchors.set('sess-A', { msgId: 'msg-A', timestamp: Date.now() });
    seqMap.set('msg-A', 3);
    replyMap.set('test-chat', { msgId: 'msg-A', timestamp: Date.now() });

    // Chat entry still points at msg-A → its seq must survive the release.
    // 日本語訳: チャットエントリがまだ msg-A を指す → 解放されても seq は残らなければならない。
    promptEnd(ch, 'test-chat', 'sess-A');
    expect(seqMap.get('msg-A')).toBe(3);

    // Chat entry moves to msg-B with no session anchored to msg-A anymore:
    // the next release must drop the orphaned seq counter.
    // 日本語訳: チャットエントリが msg-B に移り、もう msg-A にアンカーしているセッションもない:
    // 次の解放では孤立した seq カウンターを削除しなければならない。
    sessionAnchors.set('sess-A', { msgId: 'msg-A', timestamp: Date.now() });
    replyMap.set('test-chat', { msgId: 'msg-B', timestamp: Date.now() });
    promptEnd(ch, 'test-chat', 'sess-A');
    expect(seqMap.has('msg-A')).toBe(false);
  });

  // 【補足】同じ msgId にアンカーした 2 セッションの片方を解放しても、共有の seq カウンターが残ることを確認。
  it('releasing one of two sessions anchored to the same msgId keeps the shared seq counter', () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const sessionAnchors = chp['sessionReplyMsgId'] as Map<
      string,
      { msgId: string; timestamp: number }
    >;
    const seqMap = chp['msgSeqMap'] as Map<string, number>;
    const promptEnd = (ch: QQChannelClass, chatId: string, sessionId: string) =>
      (
        ch as unknown as { onPromptEnd: (c: string, s: string) => void }
      ).onPromptEnd(chatId, sessionId);

    // Two concurrent sessions both stream under msg-X (e.g. two sessions in
    // the same chat triggered by the same message). Releasing one of them
    // must NOT purge msg-X's seq counter while the other is still anchored.
    // 日本語
    // 並行する 2 セッションがどちらも msg-X でストリーミングしている（例: 同じチャットで同じメッセージから
    // 起動された 2 セッション）。片方を解放しても、もう片方がまだアンカーしている間は msg-X の seq カウンターを
    // 消してはならない。
    sessionAnchors.set('sess-A', { msgId: 'msg-X', timestamp: Date.now() });
    sessionAnchors.set('sess-B', { msgId: 'msg-X', timestamp: Date.now() });
    seqMap.set('msg-X', 3);

    promptEnd(ch, 'test-chat', 'sess-A');

    // sess-B still anchors msg-X → isMsgIdAnchoredBySession keeps the seq.
    // 日本語訳: sess-B がまだ msg-X にアンカーしている → isMsgIdAnchoredBySession が seq を保持する。
    expect(seqMap.get('msg-X')).toBe(3);
    expect(sessionAnchors.has('sess-A')).toBe(false);
    expect(sessionAnchors.has('sess-B')).toBe(true);
  });

  // 【補足】onPromptStart は前ターンのアンカーを上書き前に「解放」し、孤立した seq を連鎖削除（cascade）することを確認。
  it('onPromptStart releases the previous turn anchor before overwriting, cascading its orphaned seq', () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const sessionAnchors = chp['sessionReplyMsgId'] as Map<
      string,
      { msgId: string; timestamp: number }
    >;
    const seqMap = chp['msgSeqMap'] as Map<string, number>;
    const replyMap = chp['replyMsgId'] as Map<
      string,
      { msgId: string; timestamp: number }
    >;

    // The previous turn's anchor is live with a real msg_seq counter, the
    // chat entry has moved on to msg-B, and no streamState entry holds msg-A
    // (no residual buffer) — so the release on the next prompt must cascade
    // the orphaned counter away. A bare set() overwrite (no release) would
    // skip the cascade and leak msg-A's counter forever.
    // 日本語
    // 前ターンのアンカーは実際の msg_seq カウンター付きで生きており、チャットエントリは msg-B に移っていて、
    // msg-A を持つ streamState エントリもない（残余バッファなし）— よって次のプロンプトでの解放は孤立した
    // カウンターを連鎖削除しなければならない。単純な set() による上書き（解放なし）だと連鎖削除が飛ばされ、
    // msg-A のカウンターが永久にリークする。
    sessionAnchors.set('sess-1', { msgId: 'msg-A', timestamp: Date.now() });
    seqMap.set('msg-A', 2);
    replyMap.set('test-chat', { msgId: 'msg-B', timestamp: Date.now() });

    onPromptStart(ch, 'test-chat', 'sess-1', 'msg-B');

    expect(sessionAnchors.get('sess-1')!.msgId).toBe('msg-B');
    expect(seqMap.has('msg-A')).toBe(false);
  });

  // 【補足】フラッシュ送信中で後始末が延期されたセッションには onPromptEnd が手を出さず、Promise チェーンに任せることを確認。
  it('onPromptEnd leaves a deferred (in-flight flush) session for its promise chain to finish', () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const sessionAnchors = chp['sessionReplyMsgId'] as Map<
      string,
      { msgId: string; timestamp: number }
    >;
    const pendingDeletes = chp['pendingStreamDelete'] as Set<string>;
    const st = streamState(ch);

    // A chunk is buffered and a flush is in flight (deferred completion).
    // onPromptStart sets the anchor; the first chunk snaps it into state.
    // 日本語訳: チャンクがバッファされ、フラッシュが送信中（完了は延期）。onPromptStart がアンカーを設定し、
    // 最初のチャンクがそれを状態に取り込む。
    onPromptStart(ch, 'test-chat', 'sess-A', 'msg-A');
    onResponseChunk(ch, 'test-chat', 'tail ', 'sess-A');
    pendingDeletes.add('sess-A');

    // onPromptEnd must NOT clear state that the in-flight flush's .then()
    // owns — clearing it would trip the identity guard and drop the
    // residual buffer. The .then() chain re-flushes and releases instead.
    // 日本語
    // onPromptEnd は送信中フラッシュの .then() が所有している状態をクリアしてはならない — クリアすると
    // 同一性ガード（identity guard）に引っかかり残余バッファが捨てられる。代わりに .then() チェーンが
    // 再フラッシュして解放する。
    (
      ch as unknown as { onPromptEnd: (c: string, s: string) => void }
    ).onPromptEnd('test-chat', 'sess-A');
    expect(st.has('sess-A')).toBe(true);
    expect(pendingDeletes.has('sess-A')).toBe(true);
    expect(sessionAnchors.has('sess-A')).toBe(true);
    expect(st.get('sess-A')!.buffer).toBe('tail ');
  });

  // 【補足】キャンセル時でも onPromptEnd が残余バッファを送信してから状態を片付けることを確認（途中までの出力を失わない）。
  it('onPromptEnd flushes the residual buffer before tearing down stream state (cancel keeps partial output)', async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const flushingSessions = chp['flushingSessions'] as Map<string, unknown>;
    const pendingStreamDelete = chp['pendingStreamDelete'] as Set<string>;
    const flushedSessions = chp['flushedSessions'] as Set<string>;
    const sessionAnchors = chp['sessionReplyMsgId'] as Map<
      string,
      { msgId: string; timestamp: number }
    >;
    const turnCounter = chp['turnCounter'] as Map<string, number>;
    const seqMap = chp['msgSeqMap'] as Map<string, number>;

    // A real turn streams a partial reply and is then cancelled mid-stream:
    // ChannelBase skips onResponseComplete on cancel, so only onPromptEnd
    // runs. The buffered tail must still be delivered — on origin/main the
    // idle timer would have flushed it; dropping it here would be a silent
    // reply loss (wenshao probe: main sends once, the old PR path sent
    // zero times).
    // 日本語
    // 実際のターンが途中まで返信をストリーミングし、途中でキャンセルされる: キャンセル時 ChannelBase は
    // onResponseComplete をスキップするので、実行されるのは onPromptEnd だけ。バッファ済みの末尾はそれでも
    // 配信されなければならない — origin/main ではアイドルタイマーがフラッシュしていたので、ここで捨てると
    // 返信が黙って失われる（wenshao の調査: main は 1 回送信、旧 PR の経路は 0 回送信）。
    setReplyMsgId(ch, 'test-chat', 'msg-A');
    onPromptStart(ch, 'test-chat', 'sess-1', 'msg-A');
    onResponseChunk(ch, 'test-chat', 'partial reply ', 'sess-1');

    (
      ch as unknown as { onPromptEnd: (c: string, s: string) => void }
    ).onPromptEnd('test-chat', 'sess-1');

    // The flush fires immediately (no idle-timer advance needed); sendMessage
    // awaits resolveRoute, so drive the async chain to settle.
    // 日本語訳: フラッシュは即座に実行される（アイドルタイマーを進める必要はない）。sendMessage は
    // resolveRoute を await するので、非同期チェーンを決着まで進める。
    await drain();

    expect(mockSendQQMessage).toHaveBeenCalledTimes(1);
    const body = mockSendQQMessage.mock.calls[0][3] as Record<string, unknown>;
    expect((body.markdown as Record<string, string>).content).toBe(
      'partial reply ',
    );
    expect(body['msg_id']).toBe('msg-A');
    expect(body['msg_seq']).toBe(1);

    // Every structure the turn touched is back to empty — nothing leaks.
    // 日本語訳: このターンが触ったすべての構造が空に戻る — 何もリークしない。
    expect(streamState(ch).size).toBe(0);
    expect(flushingSessions.size).toBe(0);
    expect(pendingStreamDelete.size).toBe(0);
    expect(flushedSessions.size).toBe(0);
    expect(sessionAnchors.size).toBe(0);
    expect(turnCounter.size).toBe(0);
    // The chat-level entry still points at msg-A, so its msg_seq counter is
    // deliberately kept (cascaded away only when the chat entry moves on or
    // expires — the TTL eviction).
    // 日本語訳: チャット単位のエントリがまだ msg-A を指しているので、その msg_seq カウンターは意図的に残す
    // （連鎖削除されるのはチャットエントリが移るか期限切れになったとき — TTL による退去（eviction））。
    expect(seqMap.has('msg-A')).toBe(true);
  });

  // 【補足】遅いターン（5 分超）でも、チャットエントリが期限切れ・上書きされていても、自分の発端 msgId にアンカーすることを確認。
  it('anchors a slow turn to its triggering msgId even after the chat entry expires or moves on', async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const sessionAnchors = chp['sessionReplyMsgId'] as Map<
      string,
      { msgId: string; timestamp: number }
    >;
    const replyMap = chp['replyMsgId'] as Map<
      string,
      { msgId: string; timestamp: number }
    >;

    // User A triggers a turn. The chat-level entry is already stale by the
    // time the model's first chunk arrives (slow turn > 5-minute TTL), and a
    // concurrent message from user B has since overwritten it.
    // 日本語
    // ユーザー A がターンを開始する。モデルの最初のチャンクが届く頃にはチャット単位のエントリは既に古く
    // （遅いターン > 5 分の TTL）、その間にユーザー B の並行メッセージが上書きしている。
    onPromptStart(ch, 'test-chat', 'sess-A', 'msg-A');
    replyMap.set('test-chat', {
      msgId: 'msg-A',
      timestamp: Date.now() - 10 * 60_000,
    });
    setReplyMsgId(ch, 'test-chat', 'msg-B');

    onResponseChunk(ch, 'test-chat', 'slow reply ', 'sess-A');
    vi.advanceTimersByTime(2000);
    await drain();

    expect(mockSendQQMessage).toHaveBeenCalledTimes(1);
    const body = mockSendQQMessage.mock.calls[0][3] as Record<string, unknown>;
    // Anchored to A's triggering message — the opportunistic capture would
    // have picked up B's msgId here.
    // 日本語訳: A の発端メッセージにアンカーされる — 機会主義的な取得（opportunistic capture）だと
    // ここで B の msgId を拾ってしまっていた。
    expect(body['msg_id']).toBe('msg-A');
    expect(sessionAnchors.get('sess-A')!.msgId).toBe('msg-A');
  });

  // 【補足】TTL を過ぎたアンカーは捨てられ、チャンクは能動送信（active send、msg_id なし）になることを確認。
  it('drops the anchor past its TTL so chunks go out as active sends', async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const sessionAnchors = chp['sessionReplyMsgId'] as Map<
      string,
      { msgId: string; timestamp: number }
    >;
    const replyMap = chp['replyMsgId'] as Map<
      string,
      { msgId: string; timestamp: number }
    >;
    const seqMap = chp['msgSeqMap'] as Map<string, number>;
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);

    // Anchor set at prompt start, but the first chunk only arrives after the
    // TTL elapsed (model thought for > 5 minutes) — and the chat-level entry
    // is gone/expired too, so the send must be fully active (no msg_id).
    // 日本語
    // アンカーはプロンプト開始時に設定されたが、最初のチャンクが届くのは TTL 経過後（モデルが 5 分超考えた）—
    // しかもチャット単位のエントリも無い / 期限切れなので、送信は完全に能動送信（msg_id なし）でなければならない。
    sessionAnchors.set('sess-A', {
      msgId: 'msg-STALE',
      timestamp: Date.now() - (300_000 + 1000),
    });
    replyMap.delete('test-chat');
    // The stale anchor's seq counter: the drop must go through the release
    // path so this orphaned counter is cascaded away too (a raw delete of
    // the anchor would leave it behind — thread 49).
    // 日本語
    // 古いアンカーの seq カウンター: 破棄は解放経路を通らなければならず、この孤立カウンターも連鎖削除される
    // （アンカーを生の delete で消すと、これが取り残される — thread 49）。
    seqMap.set('msg-STALE', 3);

    onResponseChunk(ch, 'test-chat', 'late ', 'sess-A');
    vi.advanceTimersByTime(2000);
    await drain();

    // The stale anchor was dropped at read time, cascading its seq counter.
    // 日本語訳: 古いアンカーは読み取り時に破棄され、その seq カウンターも連鎖削除された。
    expect(sessionAnchors.has('sess-A')).toBe(false);
    expect(seqMap.has('msg-STALE')).toBe(false);
    expect(capturedStderr()).toContain('per-session reply anchor expired');
    expect(mockSendQQMessage).toHaveBeenCalledTimes(1);
    const body = mockSendQQMessage.mock.calls[0][3] as Record<string, unknown>;
    expect(body['msg_id']).toBeUndefined();
    stderrSpy.mockRestore();
  });

  // 【補足】streamState に取り込まれたアンカーが後から TTL を過ぎた場合、次の送信区間はアンカーなしで送られることを確認。
  it('expires a stale streamState anchor so a later window goes out unanchored', async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const sessionAnchors = chp['sessionReplyMsgId'] as Map<
      string,
      { msgId: string; timestamp: number }
    >;
    const st = chp['streamState'] as Map<
      string,
      {
        chatId: string;
        buffer: string;
        timer: ReturnType<typeof setTimeout> | null;
        retryCount: number;
        msgId?: string;
        msgIdTimestamp?: number;
        replyContext?: { chatId: string; msgId: string; timestamp: number };
        turn: number;
      }
    >;

    // The entry was created while the anchor was still fresh (as
    // createStreamState, and the transient re-buffer / boundary-keep paths,
    // do) and the anchor then aged past the TTL while the entry stayed alive —
    // a streamState entry can outlive the 300s window on the deferred/parked
    // paths. The next window's flush reads the entry's msgId as the override,
    // so without a TTL gate at the read site that expired anchor goes back on
    // the wire as a passive reply to a long-gone message.
    // 日本語
    // エントリはアンカーがまだ新しい時点で作られ（createStreamState や、一時的失敗の再バッファ / 境界での
    // 保持経路がそうする）、その後エントリが生き続ける間にアンカーが TTL を超えて古くなった — streamState
    // エントリは延期 / 保留経路で 300 秒の枠を超えて生き得る。次の区間のフラッシュはエントリの msgId を
    // 上書き値（override）として読むので、読み取り箇所に TTL ゲートがないと、期限切れのアンカーが
    // とっくに過去のメッセージへの受動返信として再び送信されてしまう。
    const stale = Date.now() - (300_000 + 1000);
    sessionAnchors.set('sess-A', { msgId: 'msg-STALE', timestamp: stale });
    st.set('sess-A', {
      chatId: 'test-chat',
      buffer: '',
      timer: null,
      retryCount: 0,
      msgId: 'msg-STALE',
      msgIdTimestamp: stale,
      // A live reply context is deliberately present: an expired override must
      // go out unanchored, NOT fall back to this entry (that fallback is the
      // re-parenting the override parameter exists to prevent).
      // 日本語
      // 生きた返信コンテキストを意図的に用意している: 期限切れの上書き値はアンカーなしで送られるべきで、
      // このエントリにフォールバックしてはならない（そのフォールバックこそ、override 引数が防ぐために
      // 存在する「付け替え」）。
      replyContext: {
        chatId: 'test-chat',
        msgId: 'msg-CTX',
        timestamp: Date.now(),
      },
      turn: 0,
    });

    onResponseChunk(ch, 'test-chat', 'late ', 'sess-A');
    vi.advanceTimersByTime(2000);
    await drain();

    expect(mockSendQQMessage).toHaveBeenCalledTimes(1);
    const body = mockSendQQMessage.mock.calls[0][3] as Record<string, unknown>;
    expect(body['msg_id']).toBeUndefined();
    expect(body['msg_seq']).toBeUndefined();
  });

  // 【補足】TTL 内のアンカーなら、後の送信区間もアンカー付きのまま送られることを確認。
  it('keeps a streamState anchor inside the TTL so a later window stays anchored', async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const sessionAnchors = chp['sessionReplyMsgId'] as Map<
      string,
      { msgId: string; timestamp: number }
    >;
    const st = chp['streamState'] as Map<
      string,
      {
        chatId: string;
        buffer: string;
        timer: ReturnType<typeof setTimeout> | null;
        retryCount: number;
        msgId?: string;
        msgIdTimestamp?: number;
        turn: number;
      }
    >;

    // Same shape as the stale case, but the anchor is inside the TTL: the
    // override must still anchor the send (the read-site gate is a TTL check,
    // not a blanket ban on the override).
    // 日本語訳: 古いケースと同じ形だが、アンカーは TTL 内: 上書き値は引き続き送信をアンカーしなければならない
    // （読み取り箇所のゲートは TTL チェックであって、上書き値の全面禁止ではない）。
    const fresh = Date.now();
    sessionAnchors.set('sess-A', { msgId: 'msg-FRESH', timestamp: fresh });
    st.set('sess-A', {
      chatId: 'test-chat',
      buffer: '',
      timer: null,
      retryCount: 0,
      msgId: 'msg-FRESH',
      msgIdTimestamp: fresh,
      turn: 0,
    });

    onResponseChunk(ch, 'test-chat', 'chunk ', 'sess-A');
    vi.advanceTimersByTime(2000);
    await drain();

    expect(mockSendQQMessage).toHaveBeenCalledTimes(1);
    const body = mockSendQQMessage.mock.calls[0][3] as Record<string, unknown>;
    expect(body['msg_id']).toBe('msg-FRESH');
    expect(body['msg_seq']).toBe(1);
  });
});

// 【補足】onToolCall によるフラッシュ: モデルがツールを呼ぶ直前に、それまでの文章（「検索します…」など）を
// 即座に送信する挙動を検証する。ツール実行中にユーザーを待たせないための仕組み。
describe('onToolCall flush', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSendQQMessage.mockResolvedValue(mockResponse(true));
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // 【補足】バッファが空でなければ onToolCall で即送信されることを確認。
  it('flushes buffer and sends when buffer is non-empty', async () => {
    const ch = makeChannel();
    onResponseChunk(ch, 'test-chat', 'let me search...', 'sess-1');

    ch.onToolCall('test-chat', toolCall('sess-1'));
    await drain();

    expect(mockSendQQMessage).toHaveBeenCalledTimes(1);
    const body = mockSendQQMessage.mock.calls[0][3] as Record<string, unknown>;
    expect((body.markdown as Record<string, string>).content).toBe(
      'let me search...',
    );
  });

  // 【補足】ツール呼び出し時のフラッシュが、チャット単位のエントリではなくセッションの発端 msgId に紐付くことを確認。
  it('flushes the tool-call buffer anchored to the session triggering msgId', async () => {
    const ch = makeChannel();
    onPromptStart(ch, 'test-chat', 'sess-1', 'msg-A');
    onResponseChunk(ch, 'test-chat', 'thinking before tool', 'sess-1');

    ch.onToolCall('test-chat', toolCall('sess-1'));
    await drain();

    expect(mockSendQQMessage).toHaveBeenCalledTimes(1);
    const body = mockSendQQMessage.mock.calls[0][3] as Record<string, unknown>;
    expect((body['markdown'] as Record<string, string>)['content']).toBe(
      'thinking before tool',
    );
    // The tool-call flush goes out under the session's own triggering msgId,
    // not whatever the chat-level entry points at.
    // 日本語訳: ツール呼び出し時のフラッシュは、チャット単位のエントリが何を指しているかに関係なく、
    // セッション自身の発端 msgId の下で送られる。
    expect(body['msg_id']).toBe('msg-A');
    expect(body['msg_seq']).toBe(1);
  });

  // 【補足】そのセッションのバッファが無ければ何もしないことを確認。
  it('does nothing when there is no buffer for the session', () => {
    const ch = makeChannel();
    ch.onToolCall('test-chat', toolCall('sess-unknown'));
    expect(mockSendQQMessage).not.toHaveBeenCalled();
  });

  // 【補足】フラッシュ時にアイドルタイマーが取り消されることを確認（二重送信防止）。
  it('cancels the idle timer when flushing', () => {
    const ch = makeChannel();
    vi.spyOn(global, 'clearTimeout');

    onResponseChunk(ch, 'test-chat', 'text', 'sess-1');
    const timer = streamState(ch).get('sess-1')!.timer;

    ch.onToolCall('test-chat', toolCall('sess-1'));
    expect(clearTimeout).toHaveBeenCalledWith(timer);
  });

  // 【補足】非同期送信の前に（同期的に）バッファがクリアされることを確認。送信中に届くチャンクと混ざらないようにするため。
  it('clears the buffer before async send', () => {
    const ch = makeChannel();
    onResponseChunk(ch, 'test-chat', 'text before tool', 'sess-1');

    ch.onToolCall('test-chat', toolCall('sess-1'));

    expect(streamState(ch).get('sess-1')!.buffer).toBe('');
  });

  // 【補足】ツールを呼んだセッションだけがフラッシュされ、他セッションには影響しないことを確認。
  it('only flushes the triggering session, not other sessions', async () => {
    const ch = makeChannel();
    onResponseChunk(ch, 'chat-a', 'buffer-a', 'sess-a');
    onResponseChunk(ch, 'chat-b', 'buffer-b', 'sess-b');

    ch.onToolCall('chat-a', toolCall('sess-a'));
    await drain();

    expect(mockSendQQMessage).toHaveBeenCalledTimes(1);
    expect(streamState(ch).get('sess-b')!.buffer).toBe('buffer-b');
  });

  // 【補足】バッファが既に空なら何もしないことを確認。
  it('does nothing when buffer is already empty', async () => {
    const ch = makeChannel();
    onResponseChunk(ch, 'test-chat', 'txt', 'sess-1');
    ch.onToolCall('test-chat', toolCall('sess-1'));
    await drain();
    mockSendQQMessage.mockClear();

    ch.onToolCall('test-chat', toolCall('sess-1'));
    expect(mockSendQQMessage).not.toHaveBeenCalled();
  });

  // 【補足】送信失敗時はバッファへ戻して再試行し、黙って失われないことを確認。
  it('send failure re-buffers and retries (not silently lost)', async () => {
    const ch = makeChannel();
    let rejectSend: (err: Error) => void;
    const sendPromise = new Promise<MockResponse>((_resolve, reject) => {
      rejectSend = reject;
    });
    mockSendQQMessage.mockReturnValue(sendPromise);

    // Anchor the session (a real turn triggered the stream) and simulate an
    // already-succeeded flush record; the retry-exhaustion path must clean
    // up both along with the reply anchor.
    // 日本語
    // セッションをアンカーし（実際のターンがストリームを開始した）、既に成功したフラッシュ記録を模擬する。
    // リトライ上限到達（retry exhaustion）の経路は、返信アンカーと一緒にそれらも片付けなければならない。
    onPromptStart(ch, 'test-chat', 'sess-1', 'msg-A');
    onResponseChunk(ch, 'test-chat', 'text before tool', 'sess-1');
    ch.onToolCall('test-chat', toolCall('sess-1'));

    const chp = ch as unknown as Record<string, unknown>;
    const pendingStreamDelete = chp['pendingStreamDelete'] as Set<string>;
    const flushedSessions = chp['flushedSessions'] as Set<string>;
    const sessionAnchors = chp['sessionReplyMsgId'] as Map<
      string,
      { msgId: string; timestamp: number }
    >;
    flushedSessions.add('sess-1');
    pendingStreamDelete.add('sess-1');

    rejectSend!(new Error('send failed'));
    try {
      await sendPromise;
    } catch {
      /* expected （想定どおりの失敗） */
    }
    await drain();

    // Re-buffered for retry instead of silently dropped. The pending flag is
    // re-armed for the retry chain so its settle path releases the reply
    // anchor exactly once (the anchor must survive until the tail's send has
    // resolved its msg_seq from msgSeqMap).
    // 日本語
    // 黙って捨てずに、再試行用に再バッファする。保留フラグはリトライチェーン用に再設定されるので、その決着経路が
    // 返信アンカーをちょうど 1 回解放する（アンカーは、末尾の送信が msgSeqMap から msg_seq を解決し終えるまで
    // 生き残る必要がある）。
    expect(pendingStreamDelete.has('sess-1')).toBe(true);
    expect(streamState(ch).has('sess-1')).toBe(true);
    expect(streamState(ch).get('sess-1')!.buffer).toBe('text before tool');

    // After MAX_FLUSH_RETRIES retries, streamState is cleaned up
    // 日本語訳: MAX_FLUSH_RETRIES 回の再試行後、streamState は片付けられる
    for (let i = 0; i < 3; i++) {
      vi.advanceTimersByTime(2000);
      await drain();
    }
    expect(streamState(ch).has('sess-1')).toBe(false);
    // Retry exhaustion releases the pending flag, the flushed record, and
    // the session's reply anchor (all exactly once).
    // 日本語訳: リトライ上限到達で、保留フラグ・flushed 記録・セッションの返信アンカーが解放される（いずれもちょうど 1 回）。
    expect(pendingStreamDelete.has('sess-1')).toBe(false);
    expect(flushedSessions.has('sess-1')).toBe(false);
    expect(sessionAnchors.has('sess-1')).toBe(false);
  });
});

// 【補足】onResponseComplete: 応答完了時に残りのバッファ（または fullText 全体）を送信し、状態を片付ける処理を検証する。
// 応答境界（response boundary）・スタッシュ・古いターンの分岐（stale branch）など、完了時の複雑な分岐もここで扱う。
describe('onResponseComplete', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSendQQMessage.mockResolvedValue(mockResponse(true));
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // 【補足】完了時に残りのバッファを送信し streamState を削除することを確認。
  it('sends remaining buffer and deletes streamState', async () => {
    const ch = makeChannel();
    onResponseChunk(ch, 'test-chat', 'remaining text', 'sess-1');

    await onResponseComplete(ch, 'test-chat', 'remaining text', 'sess-1');

    expect(mockSendQQMessage).toHaveBeenCalledTimes(1);
    const body = mockSendQQMessage.mock.calls[0][3] as Record<string, unknown>;
    expect((body.markdown as Record<string, string>).content).toBe(
      'remaining text',
    );
    expect(streamState(ch).has('sess-1')).toBe(false);
  });

  // 【補足】1 ターンを通しで実行した後、ストリーミング用の 6 つの構造がすべて空に戻る（リークしない）ことを確認。
  it('a complete turn leaves all six streaming structures empty', async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const flushingSessions = chp['flushingSessions'] as Map<string, unknown>;
    const pendingStreamDelete = chp['pendingStreamDelete'] as Set<string>;
    const flushedSessions = chp['flushedSessions'] as Set<string>;
    const sessionAnchors = chp['sessionReplyMsgId'] as Map<
      string,
      { msgId: string; timestamp: number }
    >;
    const turnCounter = chp['turnCounter'] as Map<string, number>;

    // A full turn: prompt starts (anchors + bumps the turn counter), chunks
    // stream, the response completes (final flush), then the prompt ends
    // (ChannelBase's finally). Every structure the turn touched must be back
    // to empty — nothing may leak into the next turn.
    // 日本語
    // 完全な 1 ターン: プロンプト開始（アンカー設定 + ターンカウンター加算）、チャンクのストリーミング、
    // 応答完了（最終フラッシュ）、プロンプト終了（ChannelBase の finally）。このターンが触ったすべての構造は
    // 空に戻らなければならない — 次のターンに何も漏れてはならない。
    onPromptStart(ch, 'test-chat', 'sess-1', 'msg-A');
    onResponseChunk(ch, 'test-chat', 'hello', 'sess-1');
    await onResponseComplete(ch, 'test-chat', 'hello', 'sess-1');
    (
      ch as unknown as { onPromptEnd: (c: string, s: string) => void }
    ).onPromptEnd('test-chat', 'sess-1');

    expect(streamState(ch).size).toBe(0);
    expect(flushingSessions.size).toBe(0);
    expect(pendingStreamDelete.size).toBe(0);
    expect(flushedSessions.size).toBe(0);
    expect(sessionAnchors.size).toBe(0);
    expect(turnCounter.size).toBe(0);
  });

  // 【補足】replyMsgId が上書きされても、最終セグメントはセッション単位で取り込んだ msgId で送られることを確認。
  it('final segment keeps the captured per-session msgId even after replyMsgId is overwritten', async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const seqMap = chp['msgSeqMap'] as Map<string, number>;
    const sessionAnchors = chp['sessionReplyMsgId'] as Map<
      string,
      { msgId: string; timestamp: number }
    >;
    // Real flow: the triggering message sets the chat-level entry, the
    // session anchors to it, and the stream has already sent two segments
    // under msg-A (seq counter at 2).
    // 日本語
    // 実際の流れ: 発端メッセージがチャット単位のエントリを設定し、セッションがそれにアンカーし、ストリームは
    // 既に msg-A の下で 2 セグメント送信済み（seq カウンターは 2）。
    setReplyMsgId(ch, 'test-chat', 'msg-A');
    onPromptStart(ch, 'test-chat', 'sess-A', 'msg-A');
    onResponseChunk(ch, 'test-chat', 'final tail', 'sess-A');
    seqMap.set('msg-A', 2);

    // A concurrent message overwrites the chat-level entry mid-stream via
    // the real setReplyMsgId path. sess-A still anchors msg-A, and
    // setReplyMsgId deliberately does not reclaim the previous msgId's
    // counter (see its NOTE); the surviving replyContextByMessageId entry
    // keeps it reachable. No guard inside setReplyMsgId is exercised here —
    // isMsgIdAnchoredBySession is reached only through isMsgSeqStillInUse on
    // the release paths, and it is replyContextByMessageId that vetoes the
    // reclaim if one is ever attempted. This assertion pins that the counter
    // is not dropped on the overwrite.
    // 日本語
    // 並行メッセージが本物の setReplyMsgId 経路でストリーム途中にチャット単位のエントリを上書きする。
    // sess-A はまだ msg-A にアンカーしており、setReplyMsgId は意図的に前の msgId のカウンターを回収しない
    // （その NOTE 参照）。生き残る replyContextByMessageId エントリがカウンターを到達可能に保つ。
    // ここでは setReplyMsgId 内のガードは一切実行されない — isMsgIdAnchoredBySession に到達するのは解放経路上の
    // isMsgSeqStillInUse 経由だけで、回収が試みられた場合にそれを拒否するのは replyContextByMessageId のほう。
    // このアサーションは「上書き時にカウンターが捨てられない」ことを固定する。
    setReplyMsgId(ch, 'test-chat', 'msg-B');
    expect(seqMap.get('msg-A')).toBe(2);

    await onResponseComplete(ch, 'test-chat', 'ignored-fulltext', 'sess-A');

    expect(mockSendQQMessage).toHaveBeenCalledTimes(1);
    const body = mockSendQQMessage.mock.calls[0][3] as Record<string, unknown>;
    expect((body.markdown as Record<string, string>).content).toBe(
      'final tail',
    );
    // The final segment stays under A's msg_id and continues its seq counter.
    // 日本語訳: 最終セグメントは A の msg_id のままで、seq カウンターも続きから使う。
    expect(body['msg_id']).toBe('msg-A');
    expect(body['msg_seq']).toBe(3);
    // The anchor is released after the final segment goes out. The counter is
    // NOT cascaded away: replyContextByMessageId still names msg-A, so a send
    // could still resolve it. The retention is bounded — evicting
    // that routing entry reclaims the counter.
    // 日本語
    // 最終セグメント送信後にアンカーは解放される。カウンターは連鎖削除されない: replyContextByMessageId が
    // まだ msg-A を指しているので、送信がそれを解決する可能性が残っているから。保持は有限 —
    // そのルーティングエントリが退去すればカウンターも回収される。
    expect(sessionAnchors.has('sess-A')).toBe(false);
    expect(seqMap.get('msg-A')).toBe(3);
    (chp['deleteReplyContext'] as (c: unknown) => void).call(ch, {
      chatId: 'test-chat',
      msgId: 'msg-A',
      timestamp: Date.now(),
    });
    expect(seqMap.has('msg-A')).toBe(false);
  });

  // 【補足】最終セグメントがセッションアンカーの msg_seq を続きから使う（1 に戻らない）ことを確認。
  it('final segment continues the msg_seq counter of its session anchor', async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const seqMap = chp['msgSeqMap'] as Map<string, number>;

    // Part 1 streams and is flushed by the idle timer → msg_seq 1 for msg-A.
    // 日本語訳: パート 1 がストリーミングされ、アイドルタイマーでフラッシュされる → msg-A の msg_seq は 1。
    onPromptStart(ch, 'test-chat', 'sess-A', 'msg-A');
    onResponseChunk(ch, 'test-chat', 'part-1 ', 'sess-A');
    vi.advanceTimersByTime(2000);
    await drain();
    expect(seqMap.get('msg-A')).toBe(1);

    // Residual buffer arrives, then the response completes. The final send
    // must continue the counter (msg_seq 2) — releasing the anchor before
    // it would drop msgSeqMap['msg-A'] and reset the sequence to 1, which
    // QQ dedupes on (msg_id + msg_seq) and silently drops the reply tail.
    // 日本語
    // 残りのバッファが届き、応答が完了する。最終送信はカウンターを続けなければならない（msg_seq 2）—
    // その前にアンカーを解放すると msgSeqMap['msg-A'] が消えて連番が 1 に戻り、QQ は（msg_id + msg_seq）で
    // 重複排除するので返信の末尾が黙って捨てられる。
    onResponseChunk(ch, 'test-chat', 'residual', 'sess-A');
    await onResponseComplete(ch, 'test-chat', 'ignored-fulltext', 'sess-A');

    expect(mockSendQQMessage).toHaveBeenCalledTimes(2);
    const finalBody = mockSendQQMessage.mock.calls[1][3] as Record<
      string,
      unknown
    >;
    expect((finalBody.markdown as Record<string, string>).content).toBe(
      'residual',
    );
    expect(finalBody['msg_id']).toBe('msg-A');
    expect(finalBody['msg_seq']).toBe(2);
    // The terminal release cascades msg-A's counter away: the turn is over
    // and nothing else is anchored to msg-A (no chat-level entry was ever
    // established in this test).
    // 日本語
    // 最後の解放で msg-A のカウンターは連鎖削除される: ターンは終わり、他に msg-A にアンカーしているものはない
    // （このテストではチャット単位のエントリは一度も作られていない）。
    expect(seqMap.has('msg-A')).toBe(false);
  });

  // 【補足】アンカーが TTL で失効していれば、最終セグメントは能動送信（msg_id なし）になることを確認。
  it('final segment goes out as an active send when the anchor has expired (TTL)', async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const sessionAnchors = chp['sessionReplyMsgId'] as Map<
      string,
      { msgId: string; timestamp: number }
    >;
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    // onPromptStart anchors sess-A to msg-A; the first chunk snaps it into
    // streamState while it is still fresh.
    // 日本語訳: onPromptStart が sess-A を msg-A にアンカーし、まだ新しいうちに最初のチャンクがそれを
    // streamState に取り込む。
    onPromptStart(ch, 'test-chat', 'sess-A', 'msg-A');
    onResponseChunk(ch, 'test-chat', 'final tail', 'sess-A');
    // The final segment only arrives after the 5-minute TTL elapsed — the
    // anchor is stale by the time onResponseComplete reads it, so the send
    // must fall back to the active path (no msg_id, no msg_seq).
    // 日本語
    // 最終セグメントが届くのは 5 分の TTL 経過後 — onResponseComplete が読む時点でアンカーは古いので、
    // 送信は能動経路（msg_id なし、msg_seq なし）にフォールバックしなければならない。
    sessionAnchors.set('sess-A', {
      msgId: 'msg-A',
      timestamp: Date.now() - (300_000 + 1000),
    });

    await onResponseComplete(ch, 'test-chat', 'ignored-fulltext', 'sess-A');

    expect(mockSendQQMessage).toHaveBeenCalledTimes(1);
    const body = mockSendQQMessage.mock.calls[0][3] as Record<string, unknown>;
    expect((body.markdown as Record<string, string>).content).toBe(
      'final tail',
    );
    expect(body['msg_id']).toBeUndefined();
    // The fallback to the active path is logged, not silent (a silent
    // fallback here is what made the final segment race the chat-level
    // entry in the first place — thread 46).
    // 日本語
    // 能動経路へのフォールバックはログに残される（黙ってはいない）。ここで黙ってフォールバックしていたことが、
    // そもそも最終セグメントがチャット単位エントリと競合した原因だった — thread 46。
    expect(capturedStderr()).toContain('expired for final segment');
    // The stale anchor is dropped via the release path.
    // 日本語訳: 古いアンカーは解放経路を通じて破棄される。
    expect(sessionAnchors.has('sess-A')).toBe(false);
    stderrSpy.mockRestore();
  });

  // 【補足】streamState が無いときは fullText（応答全文）を送ることを確認。
  it('falls back to fullText when no streamState', async () => {
    const ch = makeChannel();
    await onResponseComplete(ch, 'test-chat', 'nothing', 'sess-none');
    const body = mockSendQQMessage.mock.calls[0][3] as Record<string, unknown>;
    expect((body.markdown as Record<string, string>).content).toBe('nothing');
  });

  // 【補足】応答境界（response boundary）でバッファが消されず、直後のツール呼び出しのフラッシュで送られることを確認（Fix B）。
  it('preserves the buffer a following tool call flushes at a response boundary (Fix B)', async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const pendingStreamDelete = chp['pendingStreamDelete'] as Set<string>;
    const sessionAnchors = chp['sessionReplyMsgId'] as Map<
      string,
      { msgId: string; timestamp: number }
    >;
    onPromptStart(ch, 'test-chat', 'sess-1', 'msg-A');
    onResponseChunk(ch, 'test-chat', 'intermediate ', 'sess-1');

    // Production emits the boundary immediately before the tool-call event
    // that flushAndTrack's caller (onToolCall) reads the buffer with, so the
    // entry and its residual must survive the boundary rather than be deleted.
    // 日本語
    // 本番では、境界はツール呼び出しイベントの直前に発行され、flushAndTrack の呼び出し元（onToolCall）が
    // そのイベントでバッファを読むので、エントリとその残余は境界で削除されずに生き残らなければならない。
    onResponseBoundary(ch, 'test-chat', 'sess-1');
    const kept = streamState(ch).get('sess-1');
    expect(kept).toBeDefined();
    expect(kept!.buffer).toBe('intermediate ');
    // A window gap between response windows must keep the reply anchor alive.
    // 日本語訳: 応答区間の間の区切りでは、返信アンカーを生かしておかなければならない。
    expect(sessionAnchors.has('sess-1')).toBe(true);

    ch.onToolCall('test-chat', toolCall('sess-1'));
    await drain();
    expect(sentContents().filter((c) => c === 'intermediate ')).toHaveLength(1);

    // The post-tool text completes the turn normally, and the pre-boundary
    // text must not be re-sent alongside it.
    // 日本語訳: ツール後のテキストでターンは通常どおり完了し、境界前のテキストがそれと一緒に再送されてはならない。
    onResponseChunk(ch, 'test-chat', 'final', 'sess-1');
    await onResponseComplete(ch, 'test-chat', 'final', 'sess-1');

    const contents = sentContents();
    expect(contents.filter((c) => c === 'intermediate ')).toHaveLength(1);
    expect(contents.filter((c) => c === 'final')).toHaveLength(1);
    expect(streamState(ch).has('sess-1')).toBe(false);
    expect(pendingStreamDelete.has('sess-1')).toBe(false);
    // Exact total, not just the per-content counts above: an extra send
    // anywhere in the boundary/keep path must fail this test.
    // 日本語訳: 内容ごとの件数だけでなく、合計件数を厳密に確認する: 境界 / 保持経路のどこかで余分な送信が
    // あればこのテストは失敗しなければならない。
    expect(mockSendQQMessage).toHaveBeenCalledTimes(2);
  });

  // 【補足】境界の後にツール呼び出しが続かない場合、境界前のバッファはアイドルタイマーに引き継がれることを確認（Fix B）。
  it('hands a pre-boundary buffer to the idle timer when no tool call follows (Fix B)', async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const pendingStreamDelete = chp['pendingStreamDelete'] as Set<string>;
    const flushingSessions = chp['flushingSessions'] as Map<string, unknown>;
    const flushedSessions = chp['flushedSessions'] as Set<string>;
    onPromptStart(ch, 'test-chat', 'sess-1', 'msg-A');
    onResponseChunk(ch, 'test-chat', 'intermediate ', 'sess-1');

    // A plan update emits the boundary alone; the buffer must survive it and
    // merge with the post-boundary chunk rather than be dropped.
    // 日本語訳: プラン更新は境界だけを発行する。バッファはそれを生き延び、捨てられずに境界後のチャンクと統合されなければならない。
    onResponseBoundary(ch, 'test-chat', 'sess-1');
    expect(streamState(ch).get('sess-1')!.buffer).toBe('intermediate ');
    onResponseChunk(ch, 'test-chat', 'final', 'sess-1');
    expect(streamState(ch).get('sess-1')!.buffer).toBe('intermediate final');

    vi.advanceTimersByTime(2000);
    await drain();

    const contents = sentContents();
    expect(contents.filter((c) => c === 'intermediate final')).toHaveLength(1);
    expect(contents.some((c) => c.includes('intermediate intermediate'))).toBe(
      false,
    );

    // The completion is a no-op: the idle flush already delivered the text.
    // 日本語訳: 完了処理は何もしない: アイドルフラッシュが既にテキストを配信済み。
    await onResponseComplete(ch, 'test-chat', 'final', 'sess-1');
    expect(
      sentContents().filter((c) => c === 'intermediate final'),
    ).toHaveLength(1);
    expect(streamState(ch).has('sess-1')).toBe(false);
    expect(flushingSessions.has('sess-1')).toBe(false);
    expect(pendingStreamDelete.has('sess-1')).toBe(false);
    expect(flushedSessions.has('sess-1')).toBe(false);
    // Exact total: the idle flush is the only send, and the completion after
    // it is a no-op. An extra delivery anywhere in the path must fail.
    // 日本語訳: 合計件数を厳密に: 送信はアイドルフラッシュの 1 回だけで、その後の完了処理は何もしない。
    // 経路のどこかで余分な配信があれば失敗しなければならない。
    expect(mockSendQQMessage).toHaveBeenCalledTimes(1);
  });

  // 【補足】応答境界で、送信中フラッシュのマーカーがクリアされることを確認。
  it('clears an in-flight flush marker at response boundary', () => {
    const ch = makeChannel();
    const channel = ch as unknown as Record<string, unknown>;
    const flushingSessions = channel['flushingSessions'] as Map<
      string,
      FlushMarkerState
    >;
    flushingSessions.set('sess-1', flushMarkerState());

    onResponseBoundary(ch, 'test-chat', 'sess-1');

    expect(flushingSessions.has('sess-1')).toBe(false);
  });

  // 【補足】置き換え済みターンのサイドバッファ（スタッシュ）が、次の応答区間の先頭に付け足されないことを確認（wenshao §3）。
  it('does not let a superseded orphan side-buffer entry prepend to the next window (wenshao §3)', () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const orphanBuffer = chp['streamOrphanBuffer'] as Map<
      string,
      { turn: number; text: string; pre?: string }
    >;
    const turnCounter = chp['turnCounter'] as Map<string, number>;
    turnCounter.set('sess-1', 1);
    // A superseded turn's stashed head is still parked in the side buffer
    // when the response boundary fires (new response window on the same
    // session). The boundary preserves it — a mid-turn boundary must not
    // destroy a live turn's stash — but the next window's first fresh
    // entry must not prepend it: the drain site drops entries whose turn is
    // not the live turn.
    // 日本語
    // 置き換え済みターンのスタッシュ済みヘッドが、応答境界の発火時（同じセッションの新しい応答区間）にまだ
    // サイドバッファに残っている。境界はそれを保持する — ターン途中の境界が生きたターンのスタッシュを壊しては
    // ならない — が、次の区間で最初に作られる新規エントリはそれを前置してはならない: 消費箇所は
    // ターンが実行中ターンでないエントリを破棄する。
    orphanBuffer.set('sess-1', {
      turn: 0,
      text: 'stale-orphan',
    });

    onResponseBoundary(ch, 'test-chat', 'sess-1');

    expect(orphanBuffer.has('sess-1')).toBe(true);

    // A chunk after the boundary creates a fresh entry under the next
    // window's text — the dead-turn stash is dropped, not prepended.
    // 日本語訳: 境界後のチャンクは次の区間のテキストで新規エントリを作る — 死んだターンのスタッシュは
    // 前置されず捨てられる。
    onResponseChunk(ch, 'test-chat', 'fresh', 'sess-1');
    expect(streamState(ch).get('sess-1')!.buffer).toBe('fresh');
    expect(orphanBuffer.has('sess-1')).toBe(false);
  });

  // 【補足】バッファが空（既にフラッシュ済み）なら完了時に送信しないことを確認。
  it('does not send when buffer is empty (already flushed)', async () => {
    const ch = makeChannel();
    onResponseChunk(ch, 'test-chat', 'all flushed', 'sess-1');
    ch.onToolCall('test-chat', toolCall('sess-1'));
    await drain();
    mockSendQQMessage.mockClear();

    await onResponseComplete(ch, 'test-chat', 'all flushed', 'sess-1');

    expect(mockSendQQMessage).not.toHaveBeenCalled();
  });

  // 【補足】複数セッションの完了がそれぞれ正しく処理されることを確認。
  it('handles completion across multiple sessions', async () => {
    const ch = makeChannel();
    onResponseChunk(ch, 'chat-a', 'text-a', 'sess-a');
    onResponseChunk(ch, 'chat-b', 'text-b', 'sess-b');

    await onResponseComplete(ch, 'chat-a', 'text-a', 'sess-a');

    expect(streamState(ch).has('sess-a')).toBe(false);
    expect(streamState(ch).has('sess-b')).toBe(true);
    expect(streamState(ch).get('sess-b')!.buffer).toBe('text-b');
    expect(mockSendQQMessage).toHaveBeenCalledTimes(1);
  });

  // 【補足】速いターンのチャンクが古い状態ガードで全部迂回された場合でも、完了時に（前ターンの残余ではなく）
  // 自分のテキストを配信することを確認。
  it("a fast turn whose chunks were dropped by the stale guard delivers its own text (not the previous turn's residual)", async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const pendingStreamDelete = chp['pendingStreamDelete'] as Set<string>;
    const sessionAnchors = chp['sessionReplyMsgId'] as Map<
      string,
      { msgId: string; timestamp: number }
    >;
    const turnCounter = chp['turnCounter'] as Map<string, number>;
    const seqMap = chp['msgSeqMap'] as Map<string, number>;

    // Turn 1 streams and its deferred flush chain still owns the entry
    // (pendingStreamDelete parked, buffered residual, live idle timer).
    // 日本語訳: ターン 1 がストリーミングし、その延期フラッシュチェーンがまだエントリを所有している
    // （pendingStreamDelete に保留、バッファに残余、アイドルタイマーが生きている）。
    onPromptStart(ch, 'test-chat', 'sess-1', 'msg-A');
    onResponseChunk(ch, 'test-chat', 'turn-1-residual', 'sess-1');
    pendingStreamDelete.add('sess-1');

    // Turn 2 starts: bumps the turn counter and anchors the session to its
    // OWN triggering message (msg-B). Its chunks are ALL dropped by the
    // stale guard (state.buffer + pendingStreamDelete early-return), so no
    // fresh entry is created — onResponseComplete still sees turn 1's.
    // 日本語
    // ターン 2 開始: ターンカウンターを進め、セッションを自分の発端メッセージ（msg-B）にアンカーする。
    // そのチャンクはすべて古い状態ガードで落とされる（state.buffer + pendingStreamDelete による早期 return）ので、
    // 新しいエントリは作られない — onResponseComplete はまだターン 1 のエントリを見る。
    onPromptStart(ch, 'test-chat', 'sess-1', 'msg-B');
    expect(turnCounter.get('sess-1')).toBe(2);
    // The turn's chunk reaches the stale guard while turn 1's entry is parked:
    // it is diverted into the orphan side buffer, so no fresh entry is created
    // and turn 1's residual is left for its own chain.
    // 日本語
    // ターン 1 のエントリが保留中なので、このターンのチャンクは古い状態ガードに当たり、孤立サイドバッファ
    // （orphan side buffer）へ迂回される。よって新規エントリは作られず、ターン 1 の残余はターン 1 自身のチェーンに任される。
    onResponseChunk(ch, 'test-chat', 'turn-2-chunk', 'sess-1');
    expect(streamState(ch).get('sess-1')!.turn).toBe(1);
    // Seed msg-B's seq counter (a first flush of this reply would have
    // consumed it) so the stale-branch release's cascade is observable.
    // 日本語訳: msg-B の seq カウンターを事前に設定しておく（この返信の最初のフラッシュなら消費していたはず）。
    // そうすることで古い分岐の解放による連鎖削除が観測可能になる。
    seqMap.set('msg-B', 1);

    // The response completes: the stale branch sends turn 2's full text
    // under THIS turn's own anchor (msg-B, set by onPromptStart) rather than
    // falling back to the racy chat-level entry — and turn 1's entry must
    // survive for its own chain.
    // 日本語
    // 応答が完了する: 古い分岐は、競合しやすいチャット単位エントリにフォールバックせず、このターン自身の
    // アンカー（onPromptStart が設定した msg-B）の下でターン 2 の全文を送る — そしてターン 1 のエントリは
    // ターン 1 自身のチェーンのために生き残らなければならない。
    await onResponseComplete(ch, 'test-chat', 'TURN-2-FULL', 'sess-1');

    expect(mockSendQQMessage).toHaveBeenCalledTimes(1);
    const body = mockSendQQMessage.mock.calls[0][3] as Record<string, unknown>;
    expect((body.markdown as Record<string, string>).content).toBe(
      'TURN-2-FULL',
    );
    // The stale branch anchors the send to this turn's own msg-B, then
    // releases it — cascading msg-B's orphaned seq counter away.
    // 日本語訳: 古い分岐は送信をこのターン自身の msg-B にアンカーし、その後解放する — msg-B の孤立した
    // seq カウンターは連鎖削除される。
    expect(body['msg_id']).toBe('msg-B');
    expect(seqMap.has('msg-B')).toBe(false);
    // Turn 1's entry is left untouched for its deferred flush chain.
    // 日本語訳: ターン 1 のエントリは、その延期フラッシュチェーンのために手付かずで残る。
    expect(streamState(ch).get('sess-1')!.buffer).toBe('turn-1-residual');
    expect(streamState(ch).get('sess-1')!.turn).toBe(1);
    expect(pendingStreamDelete.has('sess-1')).toBe(true);
    // Turn 2's anchor is released (its reply already went out).
    // 日本語訳: ターン 2 のアンカーは解放される（返信は既に送信済み）。
    expect(sessionAnchors.has('sess-1')).toBe(false);

    // Turn 1's deferred chain settles on its idle timer and delivers its own
    // residual as the second message — the full reply is continuous.
    // 日本語訳: ターン 1 の延期チェーンはアイドルタイマーで決着し、自分の残余を 2 通目として配信する —
    // 返信全体が途切れずにつながる。
    vi.advanceTimersByTime(2000);
    await drain();
    expect(mockSendQQMessage).toHaveBeenCalledTimes(2);
    const residualBody = mockSendQQMessage.mock.calls[1][3] as Record<
      string,
      unknown
    >;
    expect((residualBody.markdown as Record<string, string>).content).toBe(
      'turn-1-residual',
    );
  });

  // 【補足】古いターンの送信が例外を投げても、そのアンカーが（finally で）解放されることを確認。
  it('releases the stale turn anchor even when its send throws', async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const pendingStreamDelete = chp['pendingStreamDelete'] as Set<string>;
    const sessionAnchors = chp['sessionReplyMsgId'] as Map<
      string,
      { msgId: string; timestamp: number }
    >;
    const inFlight = chp['inFlightMsgSeqSends'] as Map<string, number>;
    const seqMap = chp['msgSeqMap'] as Map<string, number>;

    // Turn 1 streams and its deferred flush chain still owns the entry, so
    // turn 2's chunks are all dropped by the stale guard and turn 2 completes
    // through the stale branch.
    // 日本語訳: ターン 1 がストリーミングし、その延期フラッシュチェーンがまだエントリを所有しているので、
    // ターン 2 のチャンクはすべて古い状態ガードで落とされ、ターン 2 は古い分岐を通って完了する。
    onPromptStart(ch, 'test-chat', 'sess-1', 'msg-A');
    onResponseChunk(ch, 'test-chat', 'turn-1-residual', 'sess-1');
    pendingStreamDelete.add('sess-1');
    onPromptStart(ch, 'test-chat', 'sess-1', 'msg-B');
    onResponseChunk(ch, 'test-chat', 'turn-2-chunk', 'sess-1');
    expect(sessionAnchors.get('sess-1')!.msgId).toBe('msg-B');

    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    mockSendQQMessage.mockRejectedValueOnce(
      new DeliveryError('FALLBACK_FAILED', 'permanent failure'),
    );

    await expect(
      onResponseComplete(ch, 'test-chat', 'TURN-2-FULL', 'sess-1'),
    ).rejects.toThrow();

    // The throw must not skip the release. onPromptEnd cannot cover it (the
    // predecessor's park flag makes it early-return) and turn 1's chain
    // releases only its own expectedMsgId, so an unreleased msg-B would veto
    // every reclaim of its msg_seq counter until the sweeper TTL.
    // 日本語
    // 例外が解放をスキップしてはならない。onPromptEnd ではカバーできず（前ターンの保留フラグで早期 return する）、
    // ターン 1 のチェーンは自分の expectedMsgId しか解放しないので、解放されない msg-B は sweeper の TTL まで
    // その msg_seq カウンターの回収をすべて拒否してしまう。
    expect(sessionAnchors.has('sess-1')).toBe(false);
    // The paired in-flight marker must be cleared by the same finally: left
    // behind it would veto the counter's reclaim forever, exactly like the
    // anchor the assertion above pins.
    // 日本語
    // 対になる送信中マーカーも同じ finally でクリアされなければならない: 残っていると、上のアサーションが固定する
    // アンカーと同様に、カウンターの回収を永久に拒否してしまう。
    expect(inFlight.has('msg-B')).toBe(false);
    // Observably: the released anchor's counter is reclaimable again, so the
    // sweeper drops it now instead of retaining a msgId nothing names.
    // 日本語訳: 観測できる形で: 解放されたアンカーのカウンターは再び回収可能になり、sweeper は何も指していない
    // msgId を保持し続けるのではなく、今それを削除する。
    seqMap.set('msg-B', 3);
    (chp['reclaimOrphanMsgSeqCounters'] as () => boolean).call(ch);
    expect(seqMap.has('msg-B')).toBe(false);
    onPromptEnd(ch, 'test-chat', 'sess-1');
    expect(sessionAnchors.has('sess-1')).toBe(false);
    stderrSpy.mockRestore();
  });

  // 【補足】古い分岐の送信が、後継ターンのアンカーを決して解放しないことを確認。
  it("a stale-branch send never releases a successor turn's anchor", async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const pendingStreamDelete = chp['pendingStreamDelete'] as Set<string>;
    const sessionAnchors = chp['sessionReplyMsgId'] as Map<
      string,
      { msgId: string; timestamp: number }
    >;
    const seqMap = chp['msgSeqMap'] as Map<string, number>;
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);

    // Turn 1 streams and its deferred flush chain still owns the entry, so
    // turn 2's chunks are all diverted by the stale guard and turn 2 completes
    // through the stale branch.
    // 日本語訳: ターン 1 がストリーミングし、その延期フラッシュチェーンがまだエントリを所有しているので、
    // ターン 2 のチャンクはすべて古い状態ガードで迂回され、ターン 2 は古い分岐を通って完了する。
    onPromptStart(ch, 'test-chat', 'sess-1', 'msg-A');
    onResponseChunk(ch, 'test-chat', 'turn-1-residual', 'sess-1');
    pendingStreamDelete.add('sess-1');
    onPromptStart(ch, 'test-chat', 'sess-1', 'msg-B');
    onResponseChunk(ch, 'test-chat', 'turn-2-chunk', 'sess-1');
    expect(streamState(ch).get('sess-1')!.turn).toBe(1);

    // Suspend the stale-branch send so a successor turn can re-anchor the
    // session while it is still in flight.
    // 日本語訳: 古い分岐の送信を一時停止させ、送信中に後継ターンがセッションを再アンカーできるようにする。
    let resolveSend!: (v: MockResponse) => void;
    mockSendQQMessage.mockReturnValueOnce(
      new Promise<MockResponse>((res) => {
        resolveSend = res;
      }),
    );
    const completion = onResponseComplete(
      ch,
      'test-chat',
      'TURN-2-FULL',
      'sess-1',
    );
    await drain();
    expect(mockSendQQMessage).toHaveBeenCalledTimes(1);
    expect(
      (mockSendQQMessage.mock.calls[0][3] as Record<string, unknown>)['msg_id'],
    ).toBe('msg-B');

    // A successor turn overwrites the session anchor with msg-C before the
    // stale send settles. The finally must release the msgId it captured
    // (msg-B): passing it keeps the identity guard from deleting msg-C, while
    // an unconditional releaseSessionReplyAnchor(sessionId) would drop the
    // successor's anchor and reclaim its msg_seq counter.
    // 日本語
    // 古い送信が決着する前に、後継ターンがセッションアンカーを msg-C で上書きする。finally は自分が取り込んだ
    // msgId（msg-B）を解放しなければならない: それを渡すことで同一性ガードが msg-C を消さずに済む。一方、
    // 無条件の releaseSessionReplyAnchor(sessionId) だと後継のアンカーを消し、その msg_seq カウンターを回収してしまう。
    onPromptStart(ch, 'test-chat', 'sess-1', 'msg-C');
    expect(sessionAnchors.get('sess-1')!.msgId).toBe('msg-C');
    seqMap.set('msg-C', 3);

    resolveSend(mockResponse(true));
    await completion;
    await drain();

    expect(sessionAnchors.get('sess-1')!.msgId).toBe('msg-C');
    expect(seqMap.get('msg-C')).toBe(3);
    stderrSpy.mockRestore();
  });
});

// 【補足】pendingStreamDelete（送信中のため削除を延期したセッション）と送信チェーンの協調を検証する。
// 完了処理が送信中に来た場合、後始末は送信の .then() 側で行われる必要がある。
describe('pendingStreamDelete coordination', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // 【補足】アイドルフラッシュ送信中なら後始末を延期し、送信が resolve したら片付けることを確認。
  it('defers cleanup when idle-flush in flight, cleans up on resolve', async () => {
    const ch = makeChannel();
    let resolveSend: (v: MockResponse) => void;
    const sendPromise = new Promise<MockResponse>((r) => {
      resolveSend = r;
    });
    mockSendQQMessage.mockReturnValue(sendPromise);

    // A real turn anchored the session; the deferred-complete .then() else
    // branch must release that anchor (previously a no-op because no test
    // built an anchor, so the release path was never exercised).
    // 日本語
    // 実際のターンがセッションをアンカーした。延期された完了処理の .then() の else 分岐はそのアンカーを
    // 解放しなければならない（以前はアンカーを作るテストがなかったので何もせず、解放経路が一度も実行されていなかった）。
    setReplyMsgId(ch, 'test-chat', 'msg-A');
    onPromptStart(ch, 'test-chat', 'sess-1', 'msg-A');
    onResponseChunk(ch, 'test-chat', 'streaming text', 'sess-1');
    vi.advanceTimersByTime(2000);
    await drain();

    const chp = ch as unknown as Record<string, unknown>;
    const flushingSessions = chp['flushingSessions'] as Map<string, unknown>;
    const pendingStreamDelete = chp['pendingStreamDelete'] as Set<string>;
    const completedTurns = chp['completedTurns'] as Map<string, number>;
    const sessionAnchors = chp['sessionReplyMsgId'] as Map<
      string,
      { msgId: string; timestamp: number }
    >;
    const seqMap = chp['msgSeqMap'] as Map<string, number>;

    expect(mockSendQQMessage).toHaveBeenCalledTimes(1);
    expect(flushingSessions.has('sess-1')).toBe(true);

    // onResponseComplete fires while idle-flush is in-flight
    // 日本語訳: アイドルフラッシュの送信中に onResponseComplete が発火する
    await onResponseComplete(ch, 'test-chat', 'streaming text', 'sess-1');

    expect(pendingStreamDelete.has('sess-1')).toBe(true);
    expect(streamState(ch).has('sess-1')).toBe(true);
    // The deferred completion recorded this turn; the chain's own terminal
    // settle is the only teardown that can drop it.
    // 日本語訳: 延期された完了がこのターンを記録した。それを削除できる後始末は、チェーン自身の最終決着だけ。
    expect(completedTurns.get('sess-1')).toBe(1);

    // Let the idle-flush send promise resolve
    // 日本語訳: アイドルフラッシュの送信 Promise を resolve させる
    resolveSend!(mockResponse(true));
    await drain();

    // Cleaned up
    // 日本語訳: 片付け済み
    expect(pendingStreamDelete.has('sess-1')).toBe(false);
    expect(streamState(ch).has('sess-1')).toBe(false);
    expect(flushingSessions.has('sess-1')).toBe(false);
    expect(completedTurns.has('sess-1')).toBe(false);
    // The deferred chain's else branch released the anchor; the chat-level
    // entry still points at msg-A, so its msg_seq counter is kept (cascaded
    // away only when the chat entry moves on or expires).
    // 日本語訳: 延期チェーンの else 分岐がアンカーを解放した。チャット単位のエントリはまだ msg-A を指しているので、
    // その msg_seq カウンターは残る（連鎖削除されるのはチャットエントリが移るか期限切れになったときだけ）。
    expect(sessionAnchors.has('sess-1')).toBe(false);
    expect(seqMap.has('msg-A')).toBe(true);
  });

  // 【補足】削除延期中の送信が失敗しても、再バッファして再試行し、状態がリークしないことを確認。
  it('pendingStreamDelete failure re-buffers and retries (no leak)', async () => {
    const ch = makeChannel();
    let rejectSend: (err: Error) => void;
    const sendPromise = new Promise<MockResponse>((_resolve, reject) => {
      rejectSend = reject;
    });
    mockSendQQMessage.mockReturnValue(sendPromise);

    // A real turn anchored the session; simulate an already-succeeded flush
    // record so the retry-exhaustion path is verified to clean up the
    // pending flag, the flushed record, AND the reply anchor.
    // 日本語訳: 実際のターンがセッションをアンカーした。既に成功したフラッシュ記録を模擬し、リトライ上限到達の
    // 経路が保留フラグ・flushed 記録・返信アンカーをすべて片付けることを検証する。
    onPromptStart(ch, 'test-chat', 'sess-1', 'msg-A');
    onResponseChunk(ch, 'test-chat', 'text', 'sess-1');
    vi.advanceTimersByTime(2000);
    await drain();

    const chp = ch as unknown as Record<string, unknown>;
    const pendingStreamDelete = chp['pendingStreamDelete'] as Set<string>;
    const flushedSessions = chp['flushedSessions'] as Set<string>;
    const sessionAnchors = chp['sessionReplyMsgId'] as Map<
      string,
      { msgId: string; timestamp: number }
    >;
    const seqMap = chp['msgSeqMap'] as Map<string, number>;
    flushedSessions.add('sess-1');
    pendingStreamDelete.add('sess-1');

    rejectSend!(new Error('send failed'));
    try {
      await sendPromise;
    } catch {
      /* expected （想定どおりの失敗） */
    }
    await drain();

    // Re-buffered for retry instead of silently dropped. The pending flag is
    // re-armed for the retry chain so its settle path releases the reply
    // anchor exactly once (the anchor must survive until the tail's send has
    // resolved its msg_seq from msgSeqMap).
    // 日本語
    // 黙って捨てずに、再試行用に再バッファする。保留フラグはリトライチェーン用に再設定されるので、その決着経路が
    // 返信アンカーをちょうど 1 回解放する（アンカーは、末尾の送信が msgSeqMap から msg_seq を解決し終えるまで
    // 生き残る必要がある）。
    expect(pendingStreamDelete.has('sess-1')).toBe(true);
    expect(streamState(ch).has('sess-1')).toBe(true);
    expect(streamState(ch).get('sess-1')!.buffer).toBe('text');

    // A successor turn starts while the retry chain is still running: its
    // onPromptStart overwrote the anchor with msg-B. The exhaustion release
    // must keep the successor's anchor (expectedMsgId identity check) while
    // still cascading the superseded turn's msg_seq away (thread 55). (The
    // first send rolled msg-A's counter back to 0 on failure — it is tracked,
    // which is what matters for the cascade.)
    // 日本語
    // リトライチェーンの実行中に後継ターンが始まる: その onPromptStart がアンカーを msg-B で上書きした。
    // 上限到達時の解放は、後継のアンカーを残しつつ（expectedMsgId による同一性チェック）、置き換え済みターンの
    // msg_seq は連鎖削除しなければならない（thread 55）。（最初の送信は失敗時に msg-A のカウンターを 0 に
    // 巻き戻したが、追跡はされているので連鎖削除にとってはそれで十分。）
    sessionAnchors.set('sess-1', { msgId: 'msg-B', timestamp: Date.now() });
    seqMap.set('msg-B', 5);
    expect(seqMap.has('msg-A')).toBe(true);

    // After retries exhausted, streamState is cleaned up
    // 日本語訳: リトライ上限到達後、streamState は片付けられる
    for (let i = 0; i < 3; i++) {
      vi.advanceTimersByTime(2000);
      await drain();
    }
    expect(streamState(ch).has('sess-1')).toBe(false);
    // Exhaustion releases the pending flag and the flushed record...
    // 日本語訳: 上限到達で保留フラグと flushed 記録が解放される…
    expect(pendingStreamDelete.has('sess-1')).toBe(false);
    expect(flushedSessions.has('sess-1')).toBe(false);
    // ...but the successor's anchor and its counter survive the release
    // (the expectedMsgId identity check sees the overwritten entry)...
    // 日本語訳: …しかし後継のアンカーとそのカウンターは解放を生き延びる（expectedMsgId の同一性チェックが
    // 上書き済みのエントリを見る）…
    expect(sessionAnchors.get('sess-1')!.msgId).toBe('msg-B');
    expect(seqMap.get('msg-B')).toBe(5);
    // ...while the superseded turn's own counter was cascaded away.
    // 日本語訳: …一方、置き換え済みターン自身のカウンターは連鎖削除された。
    expect(seqMap.has('msg-A')).toBe(false);
  });
});

// 【補足】ストリーミングのガード（再接続世代 _reconnectId、送信中マーカー flushingSessions）が
// 古いタイマーや二重送信を防ぐことを検証する。
describe('streaming guards', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSendQQMessage.mockResolvedValue(mockResponse(true));
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // 【補足】再接続で _reconnectId が変わった後は、古いアイドルフラッシュのコールバックが何もしないことを確認。
  it('stale _reconnectId prevents idleFlush callback', async () => {
    const ch = makeChannel();
    onResponseChunk(ch, 'test-chat', 'stale text', 'sess-1');

    const chp = ch as unknown as Record<string, unknown>;
    chp['_reconnectId'] = (chp['_reconnectId'] as number) + 1;

    vi.advanceTimersByTime(2000);
    await drain();

    expect(mockSendQQMessage).not.toHaveBeenCalled();
  });

  // 【補足】flushingSessions ガードが二重送信を防ぐことを確認。
  it('flushingSessions guard prevents double-send', async () => {
    const ch = makeChannel();
    let resolveSend: (v: MockResponse) => void;
    const sendPromise = new Promise<MockResponse>((r) => {
      resolveSend = r;
    });
    mockSendQQMessage.mockReturnValue(sendPromise);

    onResponseChunk(ch, 'test-chat', 'hello', 'sess-1');
    vi.advanceTimersByTime(2000);
    await drain();

    expect(mockSendQQMessage).toHaveBeenCalledTimes(1);

    // A residual arrives while that send is still in flight, so the manual
    // idleFlush below reaches the flushingSessions guard instead of
    // returning early on an empty buffer.
    // 日本語訳: その送信がまだ進行中に残余が届くので、下の手動 idleFlush は空バッファで早期 return せず、
    // flushingSessions のガードに到達する。
    onResponseChunk(ch, 'test-chat', ' residual', 'sess-1');
    expect(streamState(ch).get('sess-1')!.buffer).toBe(' residual');

    const chp = ch as unknown as Record<string, unknown>;
    const flushingSessions = chp['flushingSessions'] as Map<
      string,
      FlushMarkerState
    >;
    flushingSessions.set('sess-1', flushMarkerState());

    (chp['idleFlush'] as (sid: string, rid: number) => void)(
      'sess-1',
      chp['_reconnectId'] as number,
    );

    resolveSend!(mockResponse(true));
    await drain();

    expect(mockSendQQMessage).toHaveBeenCalledTimes(1);
  });
});

// 【補足】エラー回復経路: 送信失敗時の再試行（バックオフ）、リトライ上限、恒久失敗（permanent failure）での後始末、
// 切断・セッション消滅時の状態クリアを検証する。
describe('error recovery paths', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // 【補足】アイドルフラッシュは送信失敗後に再試行し、成功することを確認。
  it('idleFlush retries after send failure and succeeds', async () => {
    const ch = makeChannel();
    mockSendQQMessage
      .mockRejectedValueOnce(new Error('network error'))
      .mockResolvedValue(mockResponse(true));

    onResponseChunk(ch, 'test-chat', 'retry me', 'sess-1');
    vi.advanceTimersByTime(2000);
    await drain();

    // First send failed
    // 日本語訳: 最初の送信は失敗
    expect(mockSendQQMessage).toHaveBeenCalledTimes(1);

    // Advance retry timer
    // 日本語訳: リトライ用タイマーを進める
    vi.advanceTimersByTime(2000);
    await drain();

    // Retry succeeded
    // 日本語訳: 再試行は成功
    expect(mockSendQQMessage).toHaveBeenCalledTimes(2);
  });

  // 【補足】MAX_FLUSH_RETRIES 回失敗したら再試行をやめることを確認（無限リトライ防止）。
  it('idleFlush stops retrying after MAX_FLUSH_RETRIES failures', async () => {
    const ch = makeChannel();
    mockSendQQMessage.mockRejectedValue(new Error('persistent error'));

    onResponseChunk(ch, 'test-chat', 'doomed', 'sess-1');

    // Each idleFlush fires + MAX_FLUSH_RETRIES retries before giving up
    // 日本語訳: idleFlush が 1 回発火し、さらに MAX_FLUSH_RETRIES 回再試行してから諦める
    for (let i = 0; i <= 3; i++) {
      vi.advanceTimersByTime(2000);
      await drain();
    }

    // After retries exhausted, streamState is deleted
    // 日本語訳: リトライ上限到達後、streamState は削除される
    expect(streamState(ch).has('sess-1')).toBe(false);
  });

  // 【補足】pendingStreamDelete が設定された状態で送信が失敗しても再試行する（データを黙って失わない）ことを確認。
  it('retries when pendingStreamDelete is set and send fails (no silent data loss)', async () => {
    const ch = makeChannel();
    mockSendQQMessage
      .mockRejectedValueOnce(new Error('fail'))
      .mockResolvedValue(mockResponse(true));

    onResponseChunk(ch, 'test-chat', 'last words', 'sess-1');

    const chp = ch as unknown as Record<string, unknown>;
    const pendingStreamDelete = chp['pendingStreamDelete'] as Set<string>;
    pendingStreamDelete.add('sess-1');

    // Trigger first idleFlush
    // 日本語訳: 最初の idleFlush を発火させる
    vi.advanceTimersByTime(2000);
    await drain();

    // pendingStreamDelete should be re-armed for the retry chain (the anchor
    // must survive until the retried tail's send has read its msg_seq), buffer
    // restored for retry
    // 日本語訳: pendingStreamDelete はリトライチェーン用に再設定され（再試行する末尾の送信が msg_seq を読むまで
    // アンカーを生かしておく必要がある）、バッファは再試行用に復元される
    expect(pendingStreamDelete.has('sess-1')).toBe(true);
    expect(streamState(ch).get('sess-1')!.buffer).toBe('last words');

    // Advance retry timer
    // 日本語訳: リトライ用タイマーを進める
    vi.advanceTimersByTime(2000);
    await drain();

    expect(mockSendQQMessage).toHaveBeenCalledTimes(2);
    expect(streamState(ch).has('sess-1')).toBe(false);
    // The retry chain's .then() released the pending flag on success.
    // 日本語訳: リトライチェーンの .then() が成功時に保留フラグを解放した。
    expect(pendingStreamDelete.has('sess-1')).toBe(false);
  });

  // 【補足】onToolCall のフラッシュも送信失敗後に再試行されることを確認。
  it('onToolCall retries after send failure', async () => {
    const ch = makeChannel();
    mockSendQQMessage
      .mockRejectedValueOnce(new Error('fail'))
      .mockResolvedValue(mockResponse(true));

    onResponseChunk(ch, 'test-chat', 'tool text', 'sess-1');
    ch.onToolCall('test-chat', toolCall('sess-1'));
    await drain();

    expect(mockSendQQMessage).toHaveBeenCalledTimes(1);

    // Advance retry timer
    // 日本語訳: リトライ用タイマーを進める
    vi.advanceTimersByTime(2000);
    await drain();

    expect(mockSendQQMessage).toHaveBeenCalledTimes(2);
  });

  // 【補足】onToolCall の catch は（クロージャに捕まえた古い状態ではなく）最新の streamState を使うことを確認。
  it('onToolCall catch uses fresh streamState (stale closure fix)', async () => {
    const ch = makeChannel();
    let rejectSend: (err: Error) => void;
    const sendPromise = new Promise<MockResponse>((_r, rej) => {
      rejectSend = rej as (err: Error) => void;
    });
    mockSendQQMessage.mockReturnValue(sendPromise);

    onResponseChunk(ch, 'test-chat', 'before tool', 'sess-1');
    ch.onToolCall('test-chat', toolCall('sess-1'));

    // While send is in flight, simulate new chunks arriving via onResponseChunk
    // The current streamState still exists so onResponseChunk mutates it
    // 日本語訳: 送信中に、onResponseChunk 経由で新しいチャンクが届く状況を模擬する。
    // 現在の streamState はまだ存在するので、onResponseChunk はそれを書き換える。
    (ch as unknown as Record<string, unknown>)['onResponseChunk'](
      'test-chat',
      ' fresh',
      'sess-1',
    );

    // Let the original send fail
    // 日本語訳: 元の送信を失敗させる
    rejectSend!(new Error('send failed'));
    try {
      await sendPromise;
    } catch {
      /* expected （想定どおりの失敗） */
    }
    await drain();

    // The retry buffer should include the fresh chunk (appended by .catch())
    // 日本語訳: リトライ用バッファには新しいチャンク（.catch() が追記したもの）も含まれているはず
    const st = streamState(ch).get('sess-1');
    expect(st).toBeDefined();
    expect(st!.buffer).toContain('before tool');
    expect(st!.buffer).toContain(' fresh');
  });

  // 【補足】置き換え済みターンの恒久失敗が、後継のアンカーを残しつつ自分の msg_seq を孤立させないことを確認。
  it("a superseded turn's permanent failure keeps the successor anchor and does not orphan its msg_seq", async () => {
    const ch = makeChannel();
    let rejectSend: (err: Error) => void;
    const sendPromise = new Promise<MockResponse>((_r, rej) => {
      rejectSend = rej as (err: Error) => void;
    });
    mockSendQQMessage.mockReturnValue(sendPromise);
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);

    const chp = ch as unknown as Record<string, unknown>;
    const sessionAnchors = chp['sessionReplyMsgId'] as Map<
      string,
      { msgId: string; timestamp: number }
    >;
    const seqMap = chp['msgSeqMap'] as Map<string, number>;

    // Turn 1 streams and its flush stays in flight (msg-A's seq recorded).
    // Deliberately NO setReplyMsgId for msg-A: a chat-level routing entry
    // would keep msg-A's counter alive through every release via
    // isMsgSeqStillInUse's replyContextByMessageId clause, making the
    // permanent-failure release below unobservable. With only the live stream
    // entry and the flush marker vetoing while the send is in flight, the
    // settle release is the sole owner of msg-A's counter.
    // 日本語
    // ターン 1 がストリーミングし、そのフラッシュは送信中のまま（msg-A の seq が記録される）。
    // 意図的に msg-A の setReplyMsgId は行わない: チャット単位のルーティングエントリがあると、
    // isMsgSeqStillInUse の replyContextByMessageId 条件によって msg-A のカウンターがどの解放でも生き残り、
    // 下の恒久失敗時の解放が観測できなくなる。送信中に拒否権を持つのが生きたストリームエントリと
    // フラッシュマーカーだけなら、決着時の解放が msg-A のカウンターの唯一の所有者になる。
    onPromptStart(ch, 'test-chat', 'sess-1', 'msg-A');
    onResponseChunk(ch, 'test-chat', 'part1', 'sess-1');
    vi.advanceTimersByTime(2000);
    await drain();
    expect(mockSendQQMessage).toHaveBeenCalledTimes(1);
    expect(seqMap.get('msg-A')).toBe(1);

    // A residual arrives while the send is still in flight — the turn-1
    // entry now holds buffer + timer, which is what keeps msg-A's counter
    // alive through turn 2's onPromptStart cascade below.
    // 日本語
    // 送信がまだ進行中に残余が届く — ターン 1 のエントリはバッファ + タイマーを持つことになり、
    // それが下のターン 2 の onPromptStart による連鎖削除で msg-A のカウンターを生かしておく。
    onResponseChunk(ch, 'test-chat', ' residual', 'sess-1');

    // Turn 2 starts: its triggering message overwrites the chat entry, then
    // onPromptStart bumps the turn. The superseded entry's residual keeps
    // seqMap['msg-A'] alive for now.
    // 日本語
    // ターン 2 開始: その発端メッセージがチャットエントリを上書きし、次に onPromptStart がターンを進める。
    // 置き換え済みエントリの残余が、いまのところ seqMap['msg-A'] を生かしている。
    setReplyMsgId(ch, 'test-chat', 'msg-B');
    onPromptStart(ch, 'test-chat', 'sess-1', 'msg-B');
    expect(seqMap.get('msg-A')).toBe(1);

    // Turn 2's first chunk replaces the entry (stale branch, no
    // pendingStreamDelete): turn 1's state and flags are dropped — its
    // residual is discarded with an observable log line rather than
    // silently — and a fresh entry is created, but turn 1's send is still
    // in flight with its captured state object.
    // 日本語
    // ターン 2 の最初のチャンクがエントリを置き換える（古い分岐、pendingStreamDelete なし）: ターン 1 の状態と
    // フラグは破棄される — その残余は黙ってではなく観測可能なログ行とともに捨てられる — そして新規エントリが
    // 作られるが、ターン 1 の送信は取り込んだ状態オブジェクトを持ったままなお送信中。
    onResponseChunk(ch, 'test-chat', 'turn-2', 'sess-1');
    expect(streamState(ch).get('sess-1')!.turn).toBe(2);
    expect(streamState(ch).get('sess-1')!.msgId).toBe('msg-B');
    expect(capturedStderr()).toContain('superseded turn');

    // The superseded turn's send fails permanently. The identity guard
    // (current !== state) must NOT release the successor's anchor — but
    // msg-A's seq counter must STILL be cascaded away (the release runs
    // outside the guard with the expectedMsgId check), otherwise it orphans.
    // 日本語
    // 置き換え済みターンの送信が恒久的に失敗する。同一性ガード（current !== state）は後継のアンカーを
    // 解放してはならない — しかし msg-A の seq カウンターはそれでも連鎖削除されなければならない
    // （解放は expectedMsgId チェック付きでガードの外で実行される）。さもないと孤立する。
    rejectSend!(new DeliveryError('RETRY_EXHAUSTED', 'permanent failure'));
    try {
      await sendPromise;
    } catch {
      /* expected （想定どおりの失敗） */
    }
    await drain();

    // Turn 2's state and anchor survive untouched...
    // 日本語訳: ターン 2 の状態とアンカーは手付かずで生き残る…
    expect(streamState(ch).get('sess-1')!.turn).toBe(2);
    expect(streamState(ch).get('sess-1')!.msgId).toBe('msg-B');
    expect(sessionAnchors.get('sess-1')!.msgId).toBe('msg-B');
    // ...but the superseded turn's counter is not orphaned: the settle release
    // ran outside the identity guard (current !== state) and reclaimed msg-A
    // now that the in-flight stream entry that vetoed it is gone. Scoping that
    // release to `current === state` leaves the counter to the 60s sweep.
    // 日本語
    // …しかし置き換え済みターンのカウンターは孤立しない: 決着時の解放は同一性ガード（current !== state）の外で
    // 実行され、拒否していた送信中のストリームエントリがなくなった今、msg-A を回収した。
    // この解放を `current === state` に限定すると、カウンターは 60 秒ごとの掃除（sweep）任せになる。
    expect(seqMap.has('msg-A')).toBe(false);
    // The permanent failure sent exactly once (the superseded 'part1'); the
    // replacement entry's 'turn-2' buffer is never sent before teardown.
    // 日本語訳: 恒久失敗の送信はちょうど 1 回（置き換え済みの 'part1'）。置き換え後のエントリの 'turn-2' バッファは
    // 後始末までに一度も送信されない。
    expect(mockSendQQMessage).toHaveBeenCalledTimes(1);
    stderrSpy.mockRestore();
  });

  // 【補足】延期（保留）中のセッションの恒久失敗で、保留フラグ・フラッシュ記録・ターンカウンターがまとめて片付くことを確認。
  it('a permanent failure of a deferred (pending) session cleans the pending flag, flush record and turn counter', async () => {
    const ch = makeChannel();
    mockSendQQMessage.mockRejectedValue(
      new DeliveryError('RETRY_EXHAUSTED', 'permanent failure'),
    );
    const chp = ch as unknown as Record<string, unknown>;
    const st = streamState(ch);
    const pendingStreamDelete = chp['pendingStreamDelete'] as Set<string>;
    const flushedSessions = chp['flushedSessions'] as Set<string>;
    const turnCounter = chp['turnCounter'] as Map<string, number>;
    const completedTurns = chp['completedTurns'] as Map<string, number>;
    const sessionAnchors = chp['sessionReplyMsgId'] as Map<
      string,
      { msgId: string; timestamp: number }
    >;
    const seqMap = chp['msgSeqMap'] as Map<string, number>;

    // A deferred turn (cancelled/ended while its final flush was in flight):
    // the flush chain owns a live streamState entry, the session is parked
    // in pendingStreamDelete with a flushed record, and the turn counter
    // still belongs to this turn.
    // 日本語
    // 延期されたターン（最終フラッシュの送信中にキャンセル / 終了した）: フラッシュチェーンが生きた streamState
    // エントリを所有し、セッションは flushed 記録付きで pendingStreamDelete に保留され、ターンカウンターは
    // まだこのターンのもの。
    const state = {
      chatId: 'test-chat',
      buffer: 'residual',
      timer: null as ReturnType<typeof setTimeout> | null,
      retryCount: 0,
      msgId: 'msg-P',
      turn: 5,
    };
    st.set('sess-1', state);
    pendingStreamDelete.add('sess-1');
    flushedSessions.add('sess-1');
    turnCounter.set('sess-1', 5);
    completedTurns.set('sess-1', 5);
    sessionAnchors.set('sess-1', { msgId: 'msg-P', timestamp: Date.now() });
    seqMap.set('msg-P', 2);

    (
      chp['flushAndTrack'] as (
        sessionId: string,
        buffer: string,
        state: typeof state,
        logLabel: string,
      ) => void
    )('sess-1', 'residual', state, 'test');

    await drain();

    // The permanent failure drops the entry and releases the anchor
    // (cascading the orphaned seq) — and because the session was parked in
    // pendingStreamDelete, the pending flag, the flushed record and this
    // turn's counter are all cleaned in one go.
    // 日本語
    // 恒久失敗はエントリを破棄してアンカーを解放する（孤立した seq も連鎖削除）— そしてセッションが
    // pendingStreamDelete に保留されていたので、保留フラグ・flushed 記録・このターンのカウンターが一度にすべて片付く。
    expect(st.has('sess-1')).toBe(false);
    expect(sessionAnchors.has('sess-1')).toBe(false);
    expect(seqMap.has('msg-P')).toBe(false);
    expect(pendingStreamDelete.has('sess-1')).toBe(false);
    expect(flushedSessions.has('sess-1')).toBe(false);
    expect(turnCounter.has('sess-1')).toBe(false);
    expect(completedTurns.has('sess-1')).toBe(false);
  });

  // 【補足】能動（proactive）ターンの恒久失敗が、後継のアンカーを決して解放しないことを確認。
  it('a permanent failure of a proactive turn never releases the successor anchor', async () => {
    const ch = makeChannel();
    mockSendQQMessage.mockRejectedValue(
      new DeliveryError('RETRY_EXHAUSTED', 'permanent failure'),
    );
    const chp = ch as unknown as Record<string, unknown>;
    const st = streamState(ch);
    const sessionAnchors = chp['sessionReplyMsgId'] as Map<
      string,
      { msgId: string; timestamp: number }
    >;
    const seqMap = chp['msgSeqMap'] as Map<string, number>;

    // A proactive turn (no triggering message → state.msgId is undefined)
    // streams and its send fails permanently. Meanwhile a user turn already
    // overwrote the session anchor with msg-B. The permanent-catch release
    // is guarded on state.msgId — without the guard, the legacy
    // release-by-sessionId would delete the successor's anchor and cascade
    // its seq counter away.
    // 日本語
    // 能動ターン（発端メッセージがない → state.msgId は undefined）がストリーミングし、その送信が恒久的に失敗する。
    // その間にユーザーのターンが既にセッションアンカーを msg-B で上書きしている。恒久失敗の catch での解放は
    // state.msgId でガードされている — ガードがないと、旧来の sessionId 指定の解放が後継のアンカーを消し、
    // その seq カウンターを連鎖削除してしまう。
    const state = {
      chatId: 'test-chat',
      buffer: 'proactive',
      timer: null as ReturnType<typeof setTimeout> | null,
      retryCount: 0,
      msgId: undefined,
      turn: 1,
    };
    st.set('sess-1', state);
    sessionAnchors.set('sess-1', { msgId: 'msg-B', timestamp: Date.now() });
    seqMap.set('msg-B', 5);

    (
      chp['flushAndTrack'] as (
        sessionId: string,
        buffer: string,
        state: typeof state,
        logLabel: string,
      ) => void
    )('sess-1', 'proactive', state, 'test');

    await drain();

    expect(sessionAnchors.get('sess-1')!.msgId).toBe('msg-B');
    expect(seqMap.get('msg-B')).toBe(5);
  });

  // 【補足】disconnect() がストリーミング状態をすべてクリアすることを確認。
  it('disconnect() clears all streaming state', () => {
    const ch = makeChannel();
    onResponseChunk(ch, 'test-chat', 'buffered', 'sess-1');

    const chp = ch as unknown as Record<string, unknown>;
    const flushingSessions = chp['flushingSessions'] as Map<
      string,
      FlushMarkerState
    >;
    const pendingStreamDelete = chp['pendingStreamDelete'] as Set<string>;
    const flushedSessions = chp['flushedSessions'] as Set<string>;
    const sessionAnchors = chp['sessionReplyMsgId'] as Map<
      string,
      { msgId: string; timestamp: number }
    >;
    const turnCounter = chp['turnCounter'] as Map<string, number>;
    const completedTurns = chp['completedTurns'] as Map<string, number>;

    flushingSessions.set('sess-1', flushMarkerState());
    pendingStreamDelete.add('sess-1');
    flushedSessions.add('sess-1');
    sessionAnchors.set('sess-1', { msgId: 'msg-A', timestamp: Date.now() });
    turnCounter.set('sess-1', 3);
    completedTurns.set('sess-1', 3);

    (chp['disconnect'] as () => void)();

    expect(streamState(ch).size).toBe(0);
    expect(flushingSessions.size).toBe(0);
    expect(pendingStreamDelete.size).toBe(0);
    expect(flushedSessions.size).toBe(0);
    expect(sessionAnchors.size).toBe(0);
    expect(turnCounter.size).toBe(0);
    expect(completedTurns.size).toBe(0);
  });

  // 【補足】disconnect() が捨てるバッファ済みテキストの長さをログに出すことを確認（黙って捨てない）。
  it('disconnect() logs the buffered stream text length it drops', () => {
    const ch = makeChannel();
    onResponseChunk(ch, 'test-chat', 'buffered tail', 'sess-1');
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);

    (ch as unknown as { disconnect: () => void }).disconnect();

    expect(capturedStderr()).toContain(
      'dropping 13 chars of buffered stream text on disconnect for sess-1',
    );
    expect(streamState(ch).size).toBe(0);
    stderrSpy.mockRestore();
  });

  // 【補足】onSessionDied が死んだセッションのストリーム状態を片付けることを確認。
  it('onSessionDied cleans up stream state for dead session', () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const sessionAnchors = chp['sessionReplyMsgId'] as Map<
      string,
      { msgId: string; timestamp: number }
    >;
    const seqMap = chp['msgSeqMap'] as Map<string, number>;
    // Anchor the session to its triggering message (onPromptStart), then
    // stream a chunk so onSessionDied must clean up both the stream state
    // and the reply anchor (releaseSessionReplyAnchor).
    // 日本語
    // セッションを発端メッセージにアンカーし（onPromptStart）、チャンクを 1 つストリーミングして、
    // onSessionDied がストリーム状態と返信アンカー（releaseSessionReplyAnchor）の両方を片付ける必要がある状況にする。
    onPromptStart(ch, 'test-chat', 'sess-1', 'msg-1');
    expect(sessionAnchors.has('sess-1')).toBe(true);
    onResponseChunk(ch, 'test-chat', 'alive', 'sess-1');
    // A completion record for this session must not outlive it, or a later
    // session reusing the session id would inherit it.
    // 日本語訳: このセッションの完了記録はセッションより長生きしてはならない。さもないと同じセッション ID を
    // 再利用する後のセッションがそれを引き継いでしまう。
    const completedTurns = chp['completedTurns'] as Map<string, number>;
    completedTurns.set('sess-1', 1);
    // The anchor's seq counter: onSessionDied disarms the entry (timer nulled,
    // buffer cleared) before its release, so the dead session's residual is
    // dropped by the same call and the only remaining vetoes are a genuine
    // in-flight flush or an anchored in-flight send — neither is armed here.
    // 日本語
    // アンカーの seq カウンター: onSessionDied は解放前にエントリを無効化（タイマーを null、バッファをクリア）するので、
    // 死んだセッションの残余は同じ呼び出しで捨てられ、残る拒否理由は本物の送信中フラッシュか、アンカー付きの
    // 送信中の送信だけ — ここではどちらも設定されていない。
    seqMap.set('msg-1', 2);

    vi.spyOn(global, 'clearTimeout');
    const entry = streamState(ch).get('sess-1');
    const timer = entry!.timer;

    ch.onSessionDied('sess-1');

    expect(clearTimeout).toHaveBeenCalledWith(timer);
    expect(streamState(ch).has('sess-1')).toBe(false);
    // releaseSessionReplyAnchor drops the dead session's reply anchor too.
    // 日本語訳: releaseSessionReplyAnchor は死んだセッションの返信アンカーも削除する。
    expect(sessionAnchors.has('sess-1')).toBe(false);
    // No send is in flight (flushingSessions/inFlightMsgSeqSends empty), so
    // the residual this same call discards must not keep the counter alive. A
    // genuine in-flight flush keeping it is pinned by events.test.ts B5.
    // 日本語
    // 送信中のものはない（flushingSessions / inFlightMsgSeqSends は空）ので、この同じ呼び出しが捨てる残余が
    // カウンターを生かし続けてはならない。本物の送信中フラッシュがそれを保持するケースは events.test.ts の B5 で固定されている。
    expect(seqMap.has('msg-1')).toBe(false);

    expect(
      (chp['flushingSessions'] as Map<string, unknown>).has('sess-1'),
    ).toBe(false);
    expect((chp['pendingStreamDelete'] as Set<string>).has('sess-1')).toBe(
      false,
    );
    expect((chp['flushedSessions'] as Set<string>).has('sess-1')).toBe(false);
    expect(completedTurns.has('sess-1')).toBe(false);
    // The dead session's turn counter is dropped too.
    // 日本語訳: 死んだセッションのターンカウンターも削除される。
    expect((chp['turnCounter'] as Map<string, number>).has('sess-1')).toBe(
      false,
    );
  });

  // 【補足】置き換え済みターンのバッファを捨てるとき、その msg_seq カウンターも連鎖削除されることを確認。
  it("cascades a superseded turn's msg_seq counter when it discards the buffer", () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const seqMap = chp['msgSeqMap'] as Map<string, number>;
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const streamState = chp['streamState'] as Map<
      string,
      { msgId?: string; buffer: string }
    >;

    onPromptStart(ch, 'test-chat', 'sess-1', 'msg-1');
    onResponseChunk(ch, 'test-chat', 'alive', 'sess-1');
    const entry = streamState.get('sess-1')!;
    expect(entry.msgId).toBe('msg-1');
    expect(entry.buffer).toBe('alive');
    seqMap.set('msg-1', 2);

    // A new prompt bumps the turn generation, so the next chunk finds turn 1's
    // entry superseded: it logs and discards the buffer and deletes the entry.
    // The release must therefore not let that same buffer veto the cascade —
    // no path can re-drive the flush it claims to protect.
    // 日本語
    // 新しいプロンプトがターン世代を進めるので、次のチャンクはターン 1 のエントリを置き換え済みとみなす:
    // ログを出してバッファを捨て、エントリを削除する。よって解放時に、その同じバッファが連鎖削除を拒否しては
    // ならない — それが守っているはずのフラッシュを再実行できる経路はもう存在しない。
    onPromptStart(ch, 'test-chat', 'sess-1', 'msg-1');
    onResponseChunk(ch, 'test-chat', 'next', 'sess-1');

    expect(seqMap.has('msg-1')).toBe(false);
    // The discard is observable, not silent: the superseded turn's 5 buffered
    // chars are logged before the release cascades the counter.
    // 日本語訳: 破棄は黙ってではなく観測可能: 置き換え済みターンのバッファ 5 文字がログに出てから、
    // 解放がカウンターを連鎖削除する。
    expect(capturedStderr()).toContain(
      'dropping 5 chars of superseded turn 1 for sess-1',
    );
    stderrSpy.mockRestore();
  });
  // 【補足】既にフラッシュ中なら、リトライタイマーが発火しても再送しないことを確認。
  it('flushingSessions guard prevents retry while already flushing', async () => {
    const ch = makeChannel();
    mockSendQQMessage.mockRejectedValue(new Error('fail'));

    onResponseChunk(ch, 'test-chat', 'hello', 'sess-1');

    const chp = ch as unknown as Record<string, unknown>;
    const flushingSessions = chp['flushingSessions'] as Map<
      string,
      FlushMarkerState
    >;

    // First idleFlush triggers
    // 日本語訳: 最初の idleFlush が発火する
    vi.advanceTimersByTime(2000);
    await drain();

    expect(mockSendQQMessage).toHaveBeenCalledTimes(1);

    // Simulate that the session is now marked as flushing (duplicate prevention)
    // 日本語訳: セッションが現在フラッシュ中としてマークされた状況を模擬する（重複防止）
    flushingSessions.set('sess-1', flushMarkerState());

    // Retry timer fires but idleFlush bails due to flushingSessions guard
    // 日本語訳: リトライタイマーは発火するが、flushingSessions ガードで idleFlush は何もせず抜ける
    vi.advanceTimersByTime(2000);
    await drain();

    // No additional send call
    // 日本語訳: 追加の送信呼び出しはない
    expect(mockSendQQMessage).toHaveBeenCalledTimes(1);
  });

  // 【補足】disconnect() が streamState のタイマーを clearTimeout することを確認。
  it('disconnect() calls clearTimeout on streamState timers', () => {
    const ch = makeChannel();
    vi.spyOn(global, 'clearTimeout');

    onResponseChunk(ch, 'test-chat', 'buffered', 'sess-1');
    const entry = streamState(ch).get('sess-1');
    expect(entry!.timer).not.toBeNull();

    const chp = ch as unknown as Record<string, unknown>;
    (chp['disconnect'] as () => void)();

    expect(clearTimeout).toHaveBeenCalledWith(entry!.timer);
  });

  // 【補足】flushedSessions（送信済み）により、onResponseComplete での重複送信が省かれることを確認。
  it('wasFlushed dedup skips send in onResponseComplete', async () => {
    const ch = makeChannel();
    // Reset mock implementation (previous test may have left it rejecting)
    // 日本語訳: モック実装をリセットする（前のテストが reject する設定のまま残しているかもしれない）
    mockSendQQMessage.mockResolvedValue(mockResponse(true));

    const chp = ch as unknown as Record<string, unknown>;
    const flushedSessions = chp['flushedSessions'] as Set<string>;
    flushedSessions.add('sess-1');

    await onResponseComplete(ch, 'test-chat', 'full text', 'sess-1');

    // wasFlushed=true + no streamState => remaining='' => no send
    // 日本語訳: wasFlushed=true かつ streamState なし => remaining='' => 送信しない
    expect(mockSendQQMessage).not.toHaveBeenCalled();
  });

  // 【補足】onToolCall も flushingSessions ガードにより、フラッシュ中は送信しないことを確認。
  it('onToolCall flushingSessions guard prevents send while flushing', () => {
    const ch = makeChannel();
    onResponseChunk(ch, 'test-chat', 'tool text', 'sess-1');

    const chp = ch as unknown as Record<string, unknown>;
    const flushingSessions = chp['flushingSessions'] as Map<
      string,
      FlushMarkerState
    >;
    flushingSessions.set('sess-1', flushMarkerState());

    ch.onToolCall('test-chat', toolCall('sess-1'));

    // Buffer should NOT be cleared (guard prevented the send path)
    // 日本語訳: バッファはクリアされない（ガードが送信経路を止めた）
    expect(streamState(ch).get('sess-1')!.buffer).toBe('tool text');
    // sendMessage should NOT have been called
    // 日本語訳: sendMessage は呼ばれない
    expect(mockSendQQMessage).not.toHaveBeenCalled();
  });
});

// 【補足】バッファ上限（MAX_BUFFER_LENGTH = 4096 文字）を超えたときの即時フラッシュと、サイドバッファ（スタッシュ）の
// 上限処理を検証する（#11）。メモリの無制限増加を防ぎつつ、テキストを失わないための仕組み。
describe('buffer limit flush (#11)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSendQQMessage.mockResolvedValue(mockResponse(true));
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // 【補足】バッファが MAX_BUFFER_LENGTH を超えたら即座にフラッシュすることを確認。
  it('flushes immediately when buffer exceeds MAX_BUFFER_LENGTH', async () => {
    const ch = makeChannel();
    // MAX_BUFFER_LENGTH = 4096, send a chunk that pushes past it
    // 日本語訳: MAX_BUFFER_LENGTH = 4096。上限を超えるチャンクを送る
    const bigChunk = 'a'.repeat(3000);
    onResponseChunk(ch, 'test-chat', bigChunk, 'sess-1');

    // Buffer is under limit, no immediate flush
    // 日本語訳: バッファは上限未満なので即時フラッシュはない
    expect(mockSendQQMessage).not.toHaveBeenCalled();

    // Push over the limit
    // 日本語訳: 上限を超えさせる
    onResponseChunk(ch, 'test-chat', 'b'.repeat(2000), 'sess-1');
    await drain();

    // Should flush immediately
    // 日本語訳: 即座にフラッシュされるはず
    expect(mockSendQQMessage).toHaveBeenCalledTimes(1);
    const body = mockSendQQMessage.mock.calls[0][3] as Record<string, unknown>;
    expect((body.markdown as Record<string, string>).content).toBe(
      bigChunk + 'b'.repeat(2000),
    );
  });

  // 【補足】送信中に上限に達した場合は並行送信せず、再バッファしてタイマーを再設定することを確認。
  it('re-buffers and re-arms the timer when the size cap is hit while a send is in flight', async () => {
    const ch = makeChannel();
    let resolveSend: (v: MockResponse) => void;
    const sendPromise = new Promise<MockResponse>((r) => {
      resolveSend = r;
    });
    mockSendQQMessage.mockReturnValue(sendPromise);

    const chp = ch as unknown as Record<string, unknown>;
    const flushingSessions = chp['flushingSessions'] as Map<string, unknown>;

    // Start a flush and leave the send in flight (flushingSessions armed).
    // 日本語訳: フラッシュを開始し、送信を進行中のままにする（flushingSessions が設定される）。
    onResponseChunk(ch, 'test-chat', 'first part', 'sess-1');
    vi.advanceTimersByTime(2000);
    await drain();
    expect(mockSendQQMessage).toHaveBeenCalledTimes(1);
    expect(flushingSessions.has('sess-1')).toBe(true);

    // Chunks that push the buffer past the cap while the send is still in
    // flight must NOT fire a concurrent send — the size-cap branch re-buffers
    // and re-arms the idle timer. Note the overflow is delivered by THAT
    // re-armed timer, not the in-flight chain's .then() (pendingStreamDelete
    // is not set here, so .then() never re-flushes).
    // 日本語
    // 送信がまだ進行中のときにバッファを上限超えにするチャンクが来ても、並行送信を発生させてはならない —
    // 上限分岐は再バッファしてアイドルタイマーを再設定する。超過分を配信するのはその再設定されたタイマーであって、
    // 送信中チェーンの .then() ではない点に注意（ここでは pendingStreamDelete が設定されていないので、
    // .then() は再フラッシュしない）。
    const bigChunk = 'a'.repeat(3000);
    onResponseChunk(ch, 'test-chat', bigChunk, 'sess-1');
    onResponseChunk(ch, 'test-chat', 'b'.repeat(2000), 'sess-1');

    expect(mockSendQQMessage).toHaveBeenCalledTimes(1);
    const st = streamState(ch).get('sess-1')!;
    expect(st.buffer).toBe(bigChunk + 'b'.repeat(2000));
    expect(st.timer).not.toBeNull();

    // The in-flight send settles (no re-flush — .then() sees the non-empty
    // buffer and keeps the entry), then the re-armed idle timer fires and
    // delivers the overflow. Without it the buffered overflow is stranded.
    // 日本語
    // 送信中の送信が決着し（再フラッシュなし — .then() は空でないバッファを見てエントリを残す）、
    // 次に再設定されたアイドルタイマーが発火して超過分を配信する。これがないとバッファされた超過分が取り残される。
    resolveSend!(mockResponse(true));
    await drain();
    vi.advanceTimersByTime(2000);
    await drain();

    expect(mockSendQQMessage).toHaveBeenCalledTimes(2);
    const overflowBody = mockSendQQMessage.mock.calls[1][3] as Record<
      string,
      unknown
    >;
    expect(
      (overflowBody['markdown'] as Record<string, string>)['content'],
    ).toBe(bigChunk + 'b'.repeat(2000));
  });

  // 【補足】保留中のセッションがサイドバッファへ迂回させるチャンクにも上限がかかることを確認。
  it('caps a parked session diverting chunks into the orphan side buffer', async () => {
    const ch = makeChannel({ bufferFlushLength: 40 });
    const chp = ch as unknown as Record<string, unknown>;
    const orphanBuffer = chp['streamOrphanBuffer'] as Map<
      string,
      { turn: number; text: string; pre?: string }
    >;
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);

    // The predecessor send never settles, so every successor chunk takes the
    // parked early return and appends to the side buffer — the one accumulator
    // with no flush outlet of its own.
    // 日本語
    // 前任の送信が決着しないので、後継のチャンクはすべて保留中の早期 return を通ってサイドバッファに追記される —
    // 独自のフラッシュ出口を持たない唯一の蓄積先。
    const { resolveSend } = await reachStaleStash(ch);
    expect(orphanBuffer.get('s1')!.text).toBe('T2-HEAD ');

    for (let i = 0; i < 12; i++) {
      onResponseChunk(ch, 'test-chat', 'x'.repeat(10), 's1');
      expect(orphanBuffer.get('s1')!.text.length).toBeLessThanOrEqual(40);
    }
    expect(orphanBuffer.get('s1')!.text.length).toBe(40);
    // One line for the whole episode, not one per over-cap chunk: the divert
    // window can stay open for the process's life, so repeats only accumulate
    // (the cumulative total follows when the stash leaves the buffer).
    // 日本語
    // 上限超えのチャンクごとに 1 行ではなく、エピソード全体で 1 行: 迂回の窓はプロセスの生存期間中ずっと
    // 開いたままになり得るので、繰り返しは集計だけする（累計はスタッシュがバッファを出るときに出力される）。
    expect(
      stderrSpy.mock.calls
        .map((c) => String(c[0]))
        .filter((line) => line.includes('over the buffer limit')),
    ).toHaveLength(1);

    stderrSpy.mockRestore();
    resolveSend(mockResponse(true));
    await drain();
  });

  // 【補足】迂回エピソードが終わったとき、上限で捨てた累計が 1 回だけ報告されることを確認。
  it('reports the cumulative cap total once when the divert episode ends', async () => {
    const ch = makeChannel({ bufferFlushLength: 40 });
    const chp = ch as unknown as Record<string, unknown>;
    const orphanBuffer = chp['streamOrphanBuffer'] as Map<
      string,
      { turn: number; text: string; capDropped?: number }
    >;
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);

    const { resolveSend } = await reachStaleStash(ch);
    for (let i = 0; i < 12; i++) {
      onResponseChunk(ch, 'test-chat', 'x'.repeat(10), 's1');
    }
    expect(
      stderrSpy.mock.calls
        .map((c) => String(c[0]))
        .filter((line) => line.includes('over the buffer limit')),
    ).toHaveLength(1);
    const droppedTotal = orphanBuffer.get('s1')!.capDropped!;
    expect(droppedTotal).toBeGreaterThan(0);

    // A fresh prompt supersedes the stash, ending the episode: the aggregate
    // that the suppressed per-chunk lines would have carried is reported once.
    // 日本語訳: 新しいプロンプトがスタッシュを置き換え、エピソードが終わる: 抑止された 1 チャンクごとの行が
    // 伝えるはずだった集計が 1 回だけ報告される。
    onPromptStart(ch, 'test-chat', 's1', 'msg-C');
    expect(orphanBuffer.has('s1')).toBe(false);
    const logged = stderrSpy.mock.calls.map((c) => String(c[0])).join('');
    expect(logged).toContain('stash capped:');
    expect(logged).toContain(`(${droppedTotal} total)`);

    stderrSpy.mockRestore();
    resolveSend(mockResponse(true));
    await drain();
  });

  // 【補足】disconnect がバッファをクリアする前に、上限による累計損失が報告されることを確認。
  it('reports the cumulative cap total before disconnect clears the buffer', async () => {
    const ch = makeChannel({ bufferFlushLength: 40 });
    const chp = ch as unknown as Record<string, unknown>;
    const orphanBuffer = chp['streamOrphanBuffer'] as Map<
      string,
      { turn: number; text: string; capDropped?: number }
    >;
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);

    const { resolveSend } = await reachStaleStash(ch);
    for (let i = 0; i < 12; i++) {
      onResponseChunk(ch, 'test-chat', 'x'.repeat(10), 's1');
    }
    // The first overflow logged immediately; the rest only accumulated.
    // 日本語訳: 最初の超過は即座にログに出て、残りは集計されるだけ。
    expect(
      stderrSpy.mock.calls
        .map((c) => String(c[0]))
        .filter((line) => line.includes('over the buffer limit')),
    ).toHaveLength(1);
    const droppedTotal = orphanBuffer.get('s1')!.capDropped!;
    expect(droppedTotal).toBeGreaterThan(0);

    // disconnect() is the only end for this episode — it drops the map with no
    // report site after it, so the pending total must be flushed first.
    // 日本語訳: このエピソードを終わらせられるのは disconnect() だけ — その後に報告箇所がないままマップを
    // 破棄するので、保留中の累計は先に出力しておかなければならない。
    const heldChars = orphanBuffer.get('s1')!.text.length;
    ch.disconnect();
    expect(orphanBuffer.size).toBe(0);
    const logged = stderrSpy.mock.calls.map((c) => String(c[0])).join('');
    expect(logged).toContain('stash capped:');
    expect(logged).toContain(`(${droppedTotal} total)`);
    // The text still in the buffer is discarded here with no later delivery
    // site, so its loss is logged like every other drop rather than only the
    // cap total.
    // 日本語訳: バッファに残っているテキストはここで捨てられ、後で配信される箇所もないので、その損失は
    // 上限の累計だけでなく、他の破棄と同様にログに記録される。
    expect(logged).toContain(
      `dropping ${heldChars} chars of turn 2 stash on disconnect for s1`,
    );

    stderrSpy.mockRestore();
    resolveSend(mockResponse(true));
    await drain();
  });

  // 【補足】スタッシュを上限で切り詰めたとき、封印済み pre もそれに合わせて切り詰められ、
  // 「pre は常にスタッシュ本文の先頭部分（prefix）」という不変条件が保たれることを確認。
  it('trims a sealed pre to stay a prefix of the capped stash', async () => {
    const ch = makeChannel({ bufferFlushLength: 40 });
    const chp = ch as unknown as Record<string, unknown>;
    const orphanBuffer = chp['streamOrphanBuffer'] as Map<
      string,
      { turn: number; text: string; pre?: string; capDropped?: number }
    >;
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const { resolveSend } = await reachStaleStash(ch);

    // Grow the stash under the cap, then seal the whole stash at a boundary.
    // 日本語訳: 上限内でスタッシュを育て、境界でスタッシュ全体を封印する。
    for (let i = 0; i < 3; i++) {
      onResponseChunk(ch, 'test-chat', '0123456789', 's1');
    }
    onResponseBoundary(ch, 'test-chat', 's1');
    const before = orphanBuffer.get('s1')!;
    expect(before.text.length).toBe(38);
    expect(before.pre).toBe(before.text);

    // Shrink the limit under the sealed prefix's length and force a trim: the
    // cap then crosses the sealed region, so `pre` is longer than the kept
    // text and must be trimmed with it or the prefix invariant breaks.
    // 日本語
    // 上限を封印済み先頭部分の長さより小さくして切り詰めを強制する: 上限が封印領域にかかるので、
    // `pre` は保持されるテキストより長くなり、一緒に切り詰めないと prefix 不変条件が壊れる。
    const state = (
      chp['streamState'] as Map<string, { sourceLabel?: string }>
    ).get('s1')!;
    state.sourceLabel = 'L'.repeat(20); // limit 19 （上限 19）
    onResponseChunk(ch, 'test-chat', '0123456789', 's1');

    const after = orphanBuffer.get('s1')!;
    expect(after.text.length).toBe(19);
    expect(after.text.startsWith('T2-HEAD ')).toBe(true);
    expect(after.pre).toBe(after.text);
    expect(after.text.startsWith(after.pre!)).toBe(true);
    const logged = stderrSpy.mock.calls.map((c) => String(c[0])).join('');
    expect(logged).toContain('dropping 29 chars');
    // The trim of `pre` is the same characters the text trim already counted,
    // so it is reported but not charged again: the loss is measured from what
    // the stash held before the chunk, not text + pre.
    // 日本語
    // `pre` の切り詰めは、本文の切り詰めで既に数えたのと同じ文字なので、報告はするが二重には計上しない:
    // 損失はチャンク追加前にスタッシュが持っていた量から測る（本文 + pre ではない）。
    // 【補足】sourceLabel を長くすると、ラベル込みの送信上限から逆算される本文の上限が縮む、という仕組みを利用している【推測】。
    expect(logged).toContain('and its sealed pre');
    expect(after.capDropped).toBe(29);

    stderrSpy.mockRestore();
    resolveSend(mockResponse(true));
    await drain();
  });

  // 【補足】切り詰めを繰り返しても、スタッシュの損失は 1 文字につき 1 回だけ計上されることを確認。
  it('counts a capped stash loss once per character across repeated trims', async () => {
    // The sealed pre is trimmed by more than one cap: shrinking the limit
    // between chunks makes a later chunk trim `pre` beyond the text trim, so a
    // form that charges the pre trim as a second loss accumulates instead of
    // cancelling out.
    // 日本語
    // 封印済み pre が 1 回の上限分より多く切り詰められる: チャンク間で上限を縮めると、後のチャンクが
    // 本文の切り詰めを超えて `pre` を切り詰めるので、pre の切り詰めを 2 つ目の損失として計上する実装だと
    // 打ち消し合わずに累積してしまう。
    const ch = makeChannel({ bufferFlushLength: 40 });
    const chp = ch as unknown as Record<string, unknown>;
    const orphanBuffer = chp['streamOrphanBuffer'] as Map<
      string,
      {
        turn: number;
        text: string;
        pre?: string;
        capDropped?: number;
        capLogged?: number;
      }
    >;
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const { resolveSend } = await reachStaleStash(ch);
    const state = (
      chp['streamState'] as Map<string, { sourceLabel?: string }>
    ).get('s1')!;

    // Grow the stash under the 40-char cap, then seal the whole 39-char text
    // at a boundary.
    // 日本語訳: 40 文字の上限内でスタッシュを育て、39 文字の本文全体を境界で封印する。
    onResponseChunk(ch, 'test-chat', 'A'.repeat(31), 's1');
    onResponseBoundary(ch, 'test-chat', 's1');
    const sealed = orphanBuffer.get('s1')!;
    expect(sealed.text.length).toBe(39);
    expect(sealed.pre).toBe(sealed.text);

    // Shrink the limit to 30 and add 5 chars: 44 -> 30 drops 14 characters,
    // and the 39-char sealed pre has to be trimmed with the text.
    // 日本語訳: 上限を 30 に縮めて 5 文字追加: 44 -> 30 で 14 文字が落ち、39 文字の封印済み pre も
    // 本文と一緒に切り詰めなければならない。
    state.sourceLabel = 'L'.repeat(9); // limit 30 （上限 30）
    onResponseChunk(ch, 'test-chat', 'B'.repeat(5), 's1');

    // Shrink it again to 20 and add 5 more: 35 -> 20 drops 15, of which the
    // pre trim (30 -> 20) is a subset of the same characters.
    // 日本語訳: さらに 20 に縮めて 5 文字追加: 35 -> 20 で 15 文字が落ち、そのうち pre の切り詰め
    // （30 -> 20）は同じ文字の部分集合。
    state.sourceLabel = 'L'.repeat(19); // limit 20 （上限 20）
    onResponseChunk(ch, 'test-chat', 'C'.repeat(5), 's1');

    // A third chunk at that limit only trims the text: the pre is already
    // flush with it, so 25 -> 20 drops 5 more.
    // 日本語訳: その上限での 3 つ目のチャンクは本文だけを切り詰める: pre は既に本文と揃っているので、
    // 25 -> 20 でさらに 5 文字落ちる。
    onResponseChunk(ch, 'test-chat', 'D'.repeat(5), 's1');

    const stashed = orphanBuffer.get('s1')!;
    expect(stashed.text.length).toBe(20);
    expect(stashed.text).toBe('T2-HEAD ' + 'A'.repeat(12));
    expect(stashed.pre).toBe(stashed.text);
    // 14 + 15 + 5 characters really left the stash. The pre trims of 9 and 10
    // are those same characters, so charging them again would report 53.
    // 日本語訳: 実際にスタッシュから出たのは 14 + 15 + 5 文字。pre の切り詰め 9 と 10 はそれと同じ文字なので、
    // 二重に計上すると 53 と報告されてしまう。
    expect(stashed.capDropped).toBe(34);
    const firstLine = stderrSpy.mock.calls
      .map((c) => String(c[0]))
      .find((line) => line.includes('over the buffer limit'));
    expect(firstLine).toContain('dropping 14 chars');
    expect(firstLine).toContain('and its sealed pre');

    // The cumulative summary reports only the drops the first line did not:
    // 34 - 14. The double-counted form would report 53 in total.
    // 日本語訳: 累計サマリーは最初の行が報告しなかった分だけを報告する: 34 - 14。二重計上する実装なら合計 53 と報告する。
    onPromptStart(ch, 'test-chat', 's1', 'msg-C');
    const logged = stderrSpy.mock.calls.map((c) => String(c[0])).join('');
    expect(logged).toContain('20 further chars dropped (34 total)');
    expect(logged).not.toContain('(53 total)');

    stderrSpy.mockRestore();
    resolveSend(mockResponse(true));
    await drain();
  });

  // 【補足】スタッシュはコードポイント境界で切り詰められ、孤立サロゲート（不正な UTF-16）を作らないことを確認。
  // 【補足】JavaScript の文字列は UTF-16 なので、絵文字などの astral 文字は 2 コード単位（サロゲートペア）になる。
  it('caps the stash on a code-point boundary, never a lone surrogate', async () => {
    const ch = makeChannel({ bufferFlushLength: 40 });
    const chp = ch as unknown as Record<string, unknown>;
    const orphanBuffer = chp['streamOrphanBuffer'] as Map<
      string,
      { turn: number; text: string; pre?: string }
    >;
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const { resolveSend } = await reachStaleStash(ch);

    // A 9-unit budget with an astral character straddling unit 9: a raw
    // `slice(0, 9)` would keep a lone high surrogate and put invalid UTF-16 on
    // the wire; the code-point-aware cut drops the character whole.
    // 日本語
    // 9 単位の予算で、9 単位目をまたぐ astral 文字（BMP 外の文字）がある: 素朴な `slice(0, 9)` だと
    // 上位サロゲートだけが残り、不正な UTF-16 が送信されてしまう。コードポイントを意識した切り詰めは文字ごと落とす。
    const state = (
      chp['streamState'] as Map<string, { sourceLabel?: string }>
    ).get('s1')!;
    state.sourceLabel = 'L'.repeat(30); // limit 9 （上限 9）
    onResponseChunk(ch, 'test-chat', '\u{1f600}', 's1');

    const stashed = orphanBuffer.get('s1')!;
    expect(stashed.text).toBe('T2-HEAD ');
    expect(stashed.text.length).toBe(8);
    expect(wellFormed(stashed.text)).toBe(true);
    const logged = stderrSpy.mock.calls.map((c) => String(c[0])).join('');
    expect(logged).toContain('dropping 2 chars'); // 10 units in, 8 kept （入力 10 単位のうち 8 を保持）

    stderrSpy.mockRestore();
    resolveSend(mockResponse(true));
    await drain();
  });

  /**
   * Arrange the handoff-cap scenario both of its assertions need: turn 1's
   * sealed head is in flight when a boundary clears it, completion parks the
   * turn, turn 2 diverts a long chunk into the side buffer and seals it, and
   * turn 1's permanent failure then hands its head off in front of that
   * stash. The caller sets `state.sourceLabel` (the limit knob), rejects with
   * `rejectSend`, and asserts what the merge kept and logged.
   *
   * 日本語
   * 引き渡し時の上限シナリオ（両方のアサーションが必要とする状態）を用意する: ターン 1 の封印済みヘッドが
   * 送信中に境界がそれをクリアし、完了処理がターンを保留にし、ターン 2 が長いチャンクをサイドバッファへ迂回させて
   * 封印し、その後ターン 1 の恒久失敗がそのスタッシュの前にヘッドを引き渡す。呼び出し側は `state.sourceLabel`
   * （上限を調整するつまみ）を設定し、`rejectSend` で reject させ、統合が保持した内容とログ出力を検証する。
   */
  async function arrangeHandoffCap(ch: QQChannelClass) {
    const chp = ch as unknown as Record<string, unknown>;
    const stateMap = chp['streamState'] as Map<
      string,
      { sealedPre?: string; sourceLabel?: string }
    >;
    const orphanBuffer = chp['streamOrphanBuffer'] as Map<
      string,
      { turn: number; text: string; pre?: string }
    >;
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    setReplyMsgId(ch, 'test-chat', 'msg-A');
    onPromptStart(ch, 'test-chat', 's1', 'msg-A');

    // Turn 1: 'HEAD' buffers, a boundary seals it, and the drain takes it with
    // the send still unresolved.
    // 日本語訳: ターン 1: 'HEAD' がバッファされ、境界がそれを封印し、送信が未決着のまま取り出し（drain）がそれを持っていく。
    onResponseChunk(ch, 'test-chat', 'HEAD', 's1');
    onResponseBoundary(ch, 'test-chat', 's1');
    let rejectSend!: (e: unknown) => void;
    mockSendQQMessage.mockReturnValueOnce(
      new Promise<MockResponse>((_resolve, reject) => {
        rejectSend = reject;
      }),
    );
    vi.advanceTimersByTime(2000);
    await drain();

    // A residual buffers, completion parks turn 1, and turn 2's chunk diverts
    // into the side buffer under turn 2; a boundary then seals its `pre`.
    // 日本語訳: 残余がバッファされ、完了処理がターン 1 を保留し、ターン 2 のチャンクはターン 2 の所有として
    // サイドバッファへ迂回される。その後、境界がその `pre` を封印する。
    onResponseChunk(ch, 'test-chat', 'Q', 's1');
    await onResponseComplete(ch, 'test-chat', 'HEAD', 's1');
    setReplyMsgId(ch, 'test-chat', 'msg-B');
    onPromptStart(ch, 'test-chat', 's1', 'msg-B');
    const long = 'X'.repeat(38);
    onResponseChunk(ch, 'test-chat', long, 's1');
    onResponseBoundary(ch, 'test-chat', 's1');
    expect(orphanBuffer.get('s1')).toEqual({ turn: 2, text: long, pre: long });

    const state = stateMap.get('s1')!;
    const limitOf = () =>
      (chp['streamBufferLimit'] as (s: unknown) => number).call(ch, state);
    return { chp, orphanBuffer, stderrSpy, rejectSend, limitOf, long };
  }

  // 【補足】引き渡されたスタッシュの統合が上限で切り詰められても、封印済みヘッドは保たれることを確認。
  it('caps the handed-off stash merge while keeping the sealed head', async () => {
    const ch = makeChannel({ bufferFlushLength: 40 });
    const { orphanBuffer, stderrSpy, rejectSend, limitOf, long } =
      await arrangeHandoffCap(ch);

    // Turn 1's permanent failure hands its sealed head off in front of that
    // 38-char stash: 4 + 38 = 42 exceeds the 40-char limit.
    // 日本語訳: ターン 1 の恒久失敗が、封印済みヘッドをその 38 文字のスタッシュの前に引き渡す: 4 + 38 = 42 は
    // 40 文字の上限を超える。
    rejectSend(new DeliveryError('RETRY_EXHAUSTED', 'permanent failure'));
    await drain();

    const limit = limitOf();
    expect(limit).toBe(40);
    const stashed = orphanBuffer.get('s1')!;
    expect(stashed.turn).toBe(2);
    expect(stashed.text.length).toBeLessThanOrEqual(limit);
    // The sealed head is the reason the handoff exists, so it survives whole.
    // 日本語訳: 封印済みヘッドこそ引き渡しが存在する理由なので、丸ごと生き残る。
    expect(stashed.text).toBe('HEAD' + 'X'.repeat(36));
    expect(stashed.text.startsWith('HEAD')).toBe(true);
    expect(stashed.pre).toBe(stashed.text);
    expect(stashed.text.startsWith(stashed.pre!)).toBe(true);
    const drops = stderrSpy.mock.calls
      .map((c) => String(c[0]))
      .filter((line) => line.includes('successor stash over the buffer limit'))
      .map((line) => Number(/dropping (\d+) chars/.exec(line)?.[1] ?? '0'));
    expect(drops).toEqual([2]);
    // The logged loss telescopes: kept + dropped is what the merge held.
    // 日本語訳: ログに出る損失は差し引きで一致する: 保持分 + 破棄分 = 統合が持っていた量。
    expect(stashed.text.length + drops[0]).toBe('HEAD'.length + long.length);
    stderrSpy.mockRestore();
  });

  // 【補足】上限がヘッドより小さくても、封印済みヘッドは丸ごと保たれることを確認。
  it('keeps the sealed head whole when the limit is smaller than the head', async () => {
    const ch = makeChannel({ bufferFlushLength: 40 });
    const { chp, orphanBuffer, stderrSpy, rejectSend, limitOf, long } =
      await arrangeHandoffCap(ch);

    // A very long rendered source label shrinks this state's limit below the
    // sealed head's own length: the head must still survive whole.
    // 日本語訳: 非常に長い表示用ソースラベルがこの状態の上限を封印済みヘッド自身の長さ未満まで縮める:
    // それでもヘッドは丸ごと生き残らなければならない。
    (chp['streamState'] as Map<string, { sourceLabel?: string }>).get(
      's1',
    )!.sourceLabel = 'L'.repeat(36); // limit 3 （上限 3）

    rejectSend(new DeliveryError('RETRY_EXHAUSTED', 'permanent failure'));
    await drain();

    const limit = limitOf();
    expect(limit).toBe(3);
    const stashed = orphanBuffer.get('s1')!;
    expect(stashed.turn).toBe(2);
    // The sealed head is the reason the handoff exists, so it is kept whole
    // even though it is longer than the limit...
    // 日本語訳: 封印済みヘッドこそ引き渡しが存在する理由なので、上限より長くても丸ごと保持される…
    expect(stashed.text).toBe('HEAD');
    expect(stashed.text.length).toBeGreaterThan(limit);
    // ...and the successor's contribution is dropped entirely.
    // 日本語訳: …そして後継の追加分は丸ごと捨てられる。
    expect(stashed.text).not.toContain('X');
    expect(stashed.pre).toBe('HEAD');
    expect(stashed.text.startsWith(stashed.pre!)).toBe(true);
    const drops = stderrSpy.mock.calls
      .map((c) => String(c[0]))
      .filter((line) => line.includes('successor stash over the buffer limit'))
      .map((line) => Number(/dropping (\d+) chars/.exec(line)?.[1] ?? '0'));
    // The whole successor tail, measured from what was kept.
    // 日本語訳: 後継の末尾全体。保持された分から測る。
    expect(drops).toEqual([long.length]);
    expect(stashed.text.length + drops[0]).toBe('HEAD'.length + long.length);
    stderrSpy.mockRestore();
  });
});

// The send path now reports why it did not reach the wire, and the streaming
// path routes a route-blocked send through the same transient-retry /
// permanent-teardown arms a thrown DeliveryError uses instead of recording it
// delivered.
// 日本語
// 送信経路は、送信（wire）に届かなかった理由を報告するようになった。そしてストリーミング経路は、
// ルートが塞がれた送信を「配信済み」と記録するのではなく、DeliveryError が投げられた場合と同じ
// 一時的リトライ / 恒久的後始末の分岐に回す。
// 【補足】ルート解決（resolveRoute）: チャット ID から C2C / グループの送信先を決める処理。chatTypeMap に
// 登録がないとルートを解決できない。
describe('send path route reporting', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSendQQMessage.mockResolvedValue(mockResponse(true));
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // 【補足】解決できないルートが「配信済み」ではなく恒久失敗の分岐で報告されることを確認。
  it('reports an unresolvable route through the permanent-failure arm, not as a delivered send', async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    (chp['chatTypeMap'] as Map<string, string>).delete('test-chat');
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);

    onResponseChunk(ch, 'test-chat', 'text', 's1');
    vi.advanceTimersByTime(2000);
    await drain();

    expect(mockSendQQMessage).not.toHaveBeenCalled();
    expect(streamState(ch).has('s1')).toBe(false);
    // The block is permanent, so flushAndTrack takes its permanent-failure
    // teardown instead of recording the send as delivered. resolveRoute's own
    // diagnostic stays, so the drop is traceable either way.
    // 日本語訳: ブロックは恒久的なので、flushAndTrack は送信を配信済みと記録せず、恒久失敗の後始末を取る。
    // resolveRoute 自身の診断ログも残るので、どちらにしても破棄は追跡できる。
    const logged = stderrSpy.mock.calls.map((c) => String(c[0]));
    expect(
      logged.some((c) =>
        c.includes(
          'resolveRoute: no chat type for test-chat, dropping message',
        ),
      ),
    ).toBe(true);
    expect(
      logged.some((c) =>
        c.includes('idleFlush delivery failed (FALLBACK_FAILED)'),
      ),
    ).toBe(true);
    stderrSpy.mockRestore();
  });
});

// 【補足】送信中ガードに止められた idleFlush が、タイマーを再設定する（末尾を取り残さない）ことを検証する（#5）。
describe('idleFlush guard re-schedule (#5)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // 【補足】フラッシュ中ガードが idleFlush を止めたとき、タイマーが再設定されることを確認。
  it('re-schedules timer when flushing guard blocks idleFlush', async () => {
    const ch = makeChannel();
    // Resolve the send eventually
    // 日本語訳: 送信は後で resolve させる
    let resolveSend: (v: MockResponse) => void;
    const sendPromise = new Promise<MockResponse>((r) => {
      resolveSend = r;
    });
    mockSendQQMessage.mockReturnValue(sendPromise);

    onResponseChunk(ch, 'test-chat', 'hello', 'sess-1');

    // Fire idleFlush timer
    // 日本語訳: idleFlush タイマーを発火させる
    vi.advanceTimersByTime(2000);
    await drain();

    expect(mockSendQQMessage).toHaveBeenCalledTimes(1);

    // Now the session is flushing. Simulate another idleFlush firing.
    // idleFlush should set a new timer and return.
    // 日本語訳: これでセッションはフラッシュ中。もう 1 回 idleFlush が発火する状況を模擬する。
    // idleFlush は新しいタイマーを設定して return するはず。
    const st = streamState(ch).get('sess-1')!;
    expect(st.buffer).toBe(''); // buffer was cleared （日本語訳: バッファはクリア済み）

    // Simulate: buffer gets content while flushing
    // 日本語訳: 模擬: フラッシュ中にバッファに内容が入る
    st.buffer = 'new content';

    // Another idleFlush fires but flushingSessions guard blocks
    // 日本語訳: もう 1 回 idleFlush が発火するが、flushingSessions ガードが止める
    const chp = ch as unknown as Record<string, unknown>;
    const prevTimer = st.timer;
    (chp['idleFlush'] as (sid: string, rid: number) => void)(
      'sess-1',
      chp['_reconnectId'] as number,
    );

    // A new timer should have been set for re-schedule
    // 日本語訳: 再スケジュール用の新しいタイマーが設定されているはず
    expect(st.timer).not.toBeNull();
    expect(st.timer).not.toBe(prevTimer);

    // Clean up
    // 日本語訳: 後片付け
    resolveSend!(mockResponse(true));
    // Clean up
    // 日本語訳: 後片付け
    resolveSend!(mockResponse(true));
  });

  // 【補足】送信中に止められたフラッシュが、期限切れのタイマーハンドルを再設定し、末尾を取り残さないことを確認。
  it('a flush blocked by an in-flight send re-arms its expired timer so the tail is never stranded', async () => {
    const ch = makeChannel();
    let resolveSend: (v: MockResponse) => void;
    const sendPromise = new Promise<MockResponse>((r) => {
      resolveSend = r;
    });
    mockSendQQMessage.mockReturnValue(sendPromise);
    const chp = ch as unknown as Record<string, unknown>;
    const flushingSessions = chp['flushingSessions'] as Map<string, unknown>;

    // The turn streams; the first idle flush captures the buffer and its
    // send stays in flight (flushingSessions armed, buffer emptied).
    // 日本語訳: ターンがストリーミングし、最初のアイドルフラッシュがバッファを取り込み、その送信は進行中のまま
    // （flushingSessions が設定され、バッファは空）。
    onResponseChunk(ch, 'test-chat', 'first', 'sess-1');
    vi.advanceTimersByTime(2000);
    await drain();
    expect(mockSendQQMessage).toHaveBeenCalledTimes(1);
    expect(flushingSessions.has('sess-1')).toBe(true);

    // A chunk arriving during the in-flight send arms a fresh idle timer —
    // this is the handle idleFlush finds truthy-but-expired when it fires.
    // 日本語訳: 送信中に届いたチャンクが新しいアイドルタイマーを設定する — これが、idleFlush 発火時に
    // 「truthy だが期限切れ」のハンドルとして見つかるもの。
    onResponseChunk(ch, 'test-chat', ' tail', 'sess-1');
    const st = streamState(ch).get('sess-1')!;
    const expiredTimer = st.timer;
    expect(expiredTimer).not.toBeNull();

    // The idle timer fires while the send is still blocked. idleFlush must
    // clear the expired handle and re-arm unconditionally — a plain
    // `if (!state.timer)` guard would see the truthy expired handle and skip
    // the re-arm, stranding the tail forever.
    // 日本語
    // 送信がまだ止まっている間にアイドルタイマーが発火する。idleFlush は期限切れのハンドルをクリアして
    // 無条件に再設定しなければならない — 素朴な `if (!state.timer)` ガードだと truthy な期限切れハンドルを見て
    // 再設定をスキップし、末尾が永久に取り残される。
    // 【補足】setTimeout が返すハンドルは発火後もオブジェクトとして残るので truthy のまま、という JS の性質による問題。
    vi.advanceTimersByTime(2000);
    expect(st.timer).not.toBeNull();
    expect(st.timer).not.toBe(expiredTimer);

    // The re-armed timer actually delivers the tail once the send settles.
    // 日本語訳: 再設定されたタイマーは、送信が決着した後に実際に末尾を配信する。
    resolveSend!(mockResponse(true));
    await drain();
    vi.advanceTimersByTime(2000);
    await drain();
    expect(mockSendQQMessage).toHaveBeenCalledTimes(2);
    const tailBody = mockSendQQMessage.mock.calls[1][3] as Record<
      string,
      unknown
    >;
    expect((tailBody['markdown'] as Record<string, string>)['content']).toBe(
      ' tail',
    );
  });
});

// 【補足】送信中に新しいチャンクが届き、その後 onResponseComplete が来た場合でも、送信の .then() が
// 残りを再スケジュールして配信することを検証する（#4）。
describe('in-flight send + new chunk + onResponseComplete (#4)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // 【補足】送信中に届いた新しい内容が、onResponseComplete の後に .then() によって再スケジュールされることを確認。
  it('new content during send re-scheduled by .then() after onResponseComplete', async () => {
    const ch = makeChannel();
    let resolveSend: (v: MockResponse) => void;
    const sendPromise = new Promise<MockResponse>((r) => {
      resolveSend = r;
    });
    mockSendQQMessage.mockReturnValue(sendPromise);

    // Anchor the session to msg-A so the residual tail resolves the same
    // msg_id and continues its msg_seq. The anchor is released when the tail
    // settles, but the counter is deliberately KEPT while the chat-level entry
    // still names msg-A (both asserted below).
    // 日本語
    // セッションを msg-A にアンカーし、残余の末尾が同じ msg_id を解決して msg_seq を続けられるようにする。
    // アンカーは末尾が決着したときに解放されるが、チャット単位のエントリがまだ msg-A を指している間は
    // カウンターは意図的に保持される（どちらも下で検証する）。
    const chp = ch as unknown as Record<string, unknown>;
    const pendingStreamDelete = chp['pendingStreamDelete'] as Set<string>;
    const sessionAnchors = chp['sessionReplyMsgId'] as Map<
      string,
      { msgId: string; timestamp: number }
    >;
    const seqMap = chp['msgSeqMap'] as Map<string, number>;

    // Production flow: the triggering message sets the chat-level entry
    // before onPromptStart anchors the session to the same id.
    // 日本語訳: 本番の流れ: 発端メッセージがチャット単位のエントリを設定し、その後 onPromptStart が
    // セッションを同じ id にアンカーする。
    setReplyMsgId(ch, 'test-chat', 'msg-A');
    onPromptStart(ch, 'test-chat', 'sess-1', 'msg-A');
    onResponseChunk(ch, 'test-chat', 'part1', 'sess-1');
    vi.advanceTimersByTime(2000);
    await drain();

    // First send in-flight. New content arrives.
    // 日本語訳: 最初の送信が進行中。新しい内容が届く。
    onResponseChunk(ch, 'test-chat', ' part2', 'sess-1');

    pendingStreamDelete.add('sess-1');

    // Resolve the send
    // 日本語訳: 送信を resolve させる
    resolveSend!(mockResponse(true));
    await drain();

    // .then() should: delete pendingStreamDelete, re-arm it for the re-flush
    // chain (residual buffer still queued — the anchor must survive until the
    // tail's send has read its msg_seq), and schedule a new idleFlush timer
    // (the immediate re-flush is blocked by the flushingSessions guard until
    // .finally() clears it).
    // 日本語
    // .then() がやるべきこと: pendingStreamDelete を削除し、再フラッシュチェーン用に再設定する（残余バッファが
    // まだ待っている — 末尾の送信が msg_seq を読むまでアンカーが生き残る必要がある）、そして新しい idleFlush
    // タイマーをスケジュールする（即時の再フラッシュは、.finally() がクリアするまで flushingSessions ガードに止められる）。
    expect(pendingStreamDelete.has('sess-1')).toBe(true);
    expect(streamState(ch).has('sess-1')).toBe(true);
    expect(streamState(ch).get('sess-1')!.buffer).toBe(' part2');
    expect(streamState(ch).get('sess-1')!.timer).not.toBeNull();
    expect(mockSendQQMessage).toHaveBeenCalledTimes(1);
    // The anchor survived the first chain — the residual tail still needs it.
    // 日本語訳: アンカーは最初のチェーンを生き延びた — 残余の末尾がまだそれを必要としている。
    expect(sessionAnchors.has('sess-1')).toBe(true);

    // The re-armed idle timer fires the residual re-flush; the shared mock
    // promise is already resolved so the tail send settles within the drain.
    // 日本語訳: 再設定されたアイドルタイマーが残余の再フラッシュを発火させる。共有のモック Promise は既に
    // resolve 済みなので、末尾の送信は drain の中で決着する。
    vi.advanceTimersByTime(2000);
    await drain();

    expect(mockSendQQMessage).toHaveBeenCalledTimes(2);
    const tailBody = mockSendQQMessage.mock.calls[1][3] as Record<
      string,
      unknown
    >;
    expect((tailBody['markdown'] as Record<string, string>)['content']).toBe(
      ' part2',
    );
    // Tail continues msg-A's sequence (msg_seq 2) instead of resetting.
    // 日本語訳: 末尾は msg-A の連番を続ける（msg_seq 2）。リセットはされない。
    expect(tailBody['msg_id']).toBe('msg-A');
    expect(tailBody['msg_seq']).toBe(2);

    // The tail's settle path released the anchor. The chat-level entry still
    // points at msg-A, so its msg_seq counter is deliberately KEPT — it is
    // only cascaded away when the chat entry moves on or expires (TTL).
    // 日本語
    // 末尾の決着経路がアンカーを解放した。チャット単位のエントリはまだ msg-A を指しているので、その msg_seq
    // カウンターは意図的に保持される — 連鎖削除されるのはチャットエントリが移るか期限切れ（TTL）になったときだけ。
    expect(pendingStreamDelete.has('sess-1')).toBe(false);
    expect(streamState(ch).has('sess-1')).toBe(false);
    expect(sessionAnchors.has('sess-1')).toBe(false);
    expect(seqMap.has('msg-A')).toBe(true);
  });
});

// 【補足】送信中に新しいチャンクが届いた場合、送信の .then() が streamState を削除せず保持することを検証する（#12）。
describe('.then() retains streamState during send (#12)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // 【補足】送信中に新しいチャンクが届いたら、.then() は streamState を残すことを確認。
  it('retains streamState when new chunk arrives during in-flight send', async () => {
    const ch = makeChannel();
    let resolveSend: (v: MockResponse) => void;
    const sendPromise = new Promise<MockResponse>((r) => {
      resolveSend = r;
    });
    mockSendQQMessage.mockReturnValue(sendPromise);

    onResponseChunk(ch, 'test-chat', 'initial', 'sess-1');
    vi.advanceTimersByTime(2000);
    await drain();

    // First send is in-flight
    // 日本語訳: 最初の送信が進行中
    expect(mockSendQQMessage).toHaveBeenCalledTimes(1);

    // New chunk arrives while send is in-flight
    // 日本語訳: 送信中に新しいチャンクが届く
    onResponseChunk(ch, 'test-chat', ' additional', 'sess-1');

    const st = streamState(ch);
    expect(st.has('sess-1')).toBe(true);
    expect(st.get('sess-1')!.buffer).toContain('additional');

    // Resolve the send
    // 日本語訳: 送信を resolve させる
    resolveSend!(mockResponse(true));
    await drain();

    // .then() should see buffer is non-empty and retain streamState
    // 日本語訳: .then() はバッファが空でないことを見て streamState を残すはず
    expect(st.has('sess-1')).toBe(true);
    expect(st.get('sess-1')!.buffer).toBe(' additional');
  });
});

// 【補足】同一性ガード（identity guard）: 送信の .then() が、自分が送信開始時に掴んだ状態オブジェクトと
// 現在の streamState が同じ場合だけ状態を触ることを検証する（#3, #6）。セッションが作り直された場合の誤操作を防ぐ。
describe('identity guard (#3, #6)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // 【補足】送信中にセッションが死んで作り直された場合、古い送信の .then() が新しい状態を変更しないことを確認。
  it('.then() does not modify state when session died during send', async () => {
    const ch = makeChannel();
    let resolveSend: (v: MockResponse) => void;
    const sendPromise = new Promise<MockResponse>((r) => {
      resolveSend = r;
    });
    mockSendQQMessage.mockReturnValue(sendPromise);

    onResponseChunk(ch, 'test-chat', 'dying session', 'sess-1');
    vi.advanceTimersByTime(2000);
    await drain();

    // First send is in-flight
    // Kill the session
    // 日本語訳: 最初の送信が進行中
    // 日本語訳: セッションを終了させる
    ch.onSessionDied('sess-1');

    expect(streamState(ch).has('sess-1')).toBe(false);

    // Now a new session starts with the same ID
    // 日本語訳: 同じ ID で新しいセッションが始まる
    onResponseChunk(ch, 'test-chat', 'new session', 'sess-1');

    const newState = streamState(ch).get('sess-1');
    expect(newState).toBeDefined();
    expect(newState!.buffer).toBe('new session');

    // Now resolve the OLD send
    // 日本語訳: ここで「古い」送信を resolve させる
    resolveSend!(mockResponse(true));
    await drain();

    // .then() should detect current !== state and return early
    // The NEW session should NOT be affected
    // 日本語訳: .then() は current !== state を検出して早期 return するはず
    // 日本語訳: 新しいセッションは影響を受けないはず
    expect(streamState(ch).has('sess-1')).toBe(true);
    expect(streamState(ch).get('sess-1')!.buffer).toBe('new session');
    // flushedSessions should NOT include the new session (old send added it,
    // but the guard skips that addition for the wrong state)
    // The old send would add flushedSessions but since the session was re-created,
    // it's a different state object, so the guard returns early.
    // flushedSessions may or may not have sess-1 depending on if the first send
    // added it before onSessionDied cleared it. onSessionDied clears flushedSessions.
    // 日本語
    // flushedSessions は新しいセッションを含まないはず（古い送信が追加したが、状態が違うのでガードがその追加を
    // スキップする）。古い送信は flushedSessions に追加しようとするが、セッションが作り直されたので状態オブジェクトが
    // 異なり、ガードは早期 return する。flushedSessions に sess-1 があるかどうかは、最初の送信が onSessionDied に
    // クリアされる前に追加したかどうかによる。onSessionDied は flushedSessions をクリアする。
  });
});

// 【補足】キャンセル（onPromptEnd のみ実行）と送信中フラッシュの協調を検証する。キャンセル時でも末尾を失わず、
// アンカー・msg_seq を正しく引き継ぎ、次のターンに漏らさないことが目的。
describe('cancel/flush coordination', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // clearAllMocks does not clear implementations, so install the default
    // send mock here: otherwise individual cases pass only through leakage
    // from an earlier test's mockResolvedValue and fail standalone.
    // 日本語
    // clearAllMocks は実装（mockResolvedValue など）をクリアしないので、デフォルトの送信モックをここで設定する:
    // そうしないと、個々のケースは前のテストの mockResolvedValue が漏れていることでしか通らず、単独実行では失敗する。
    mockSendQQMessage.mockResolvedValue(mockResponse(true));
    vi.useFakeTimers();
  });

  afterEach(() => {
    mockFetchAccessToken.mockReset();
    vi.useRealTimers();
  });

  // 【補足】送信中に残余がある状態でキャンセルしても、最終的に末尾が配信されることを確認。
  it('cancel with a buffered residual while a send is in flight eventually delivers the tail', async () => {
    const ch = makeChannel();
    let resolveSend: (v: MockResponse) => void;
    const sendPromise = new Promise<MockResponse>((r) => {
      resolveSend = r;
    });
    mockSendQQMessage.mockReturnValue(sendPromise);

    const chp = ch as unknown as Record<string, unknown>;
    const flushingSessions = chp['flushingSessions'] as Map<string, unknown>;
    const pendingStreamDelete = chp['pendingStreamDelete'] as Set<string>;
    const flushedSessions = chp['flushedSessions'] as Set<string>;
    const sessionAnchors = chp['sessionReplyMsgId'] as Map<
      string,
      { msgId: string; timestamp: number }
    >;
    const turnCounter = chp['turnCounter'] as Map<string, number>;
    const seqMap = chp['msgSeqMap'] as Map<string, number>;

    // Turn 1 streams and its first flush stays in flight.
    // 日本語訳: ターン 1 がストリーミングし、最初のフラッシュは送信中のまま。
    setReplyMsgId(ch, 'test-chat', 'msg-A');
    onPromptStart(ch, 'test-chat', 'sess-1', 'msg-A');
    onResponseChunk(ch, 'test-chat', 'part1 ', 'sess-1');
    vi.advanceTimersByTime(2000);
    await drain();
    expect(mockSendQQMessage).toHaveBeenCalledTimes(1);
    expect(flushingSessions.has('sess-1')).toBe(true);

    // A tail arrives while the send is in flight, then the turn is cancelled
    // (ChannelBase skips onResponseComplete on cancel — only onPromptEnd
    // runs, which defers to the in-flight chain).
    // 日本語
    // 送信中に末尾が届き、その後ターンがキャンセルされる（キャンセル時 ChannelBase は onResponseComplete を
    // スキップする — 実行されるのは onPromptEnd だけで、それは送信中チェーンに処理を任せる）。
    onResponseChunk(ch, 'test-chat', 'tail', 'sess-1');
    (
      ch as unknown as { onPromptEnd: (c: string, s: string) => void }
    ).onPromptEnd('test-chat', 'sess-1');

    expect(pendingStreamDelete.has('sess-1')).toBe(true);
    const st = streamState(ch).get('sess-1')!;
    expect(st.buffer).toBe('tail');
    expect(st.timer).not.toBeNull();

    // The in-flight send is still unresolved past the re-schedule window: the
    // expired-but-truthy timer handle must not prevent a re-arm.
    // 日本語訳: 送信中の送信は再スケジュール期間を過ぎても未決着: 期限切れだが truthy なタイマーハンドルが
    // 再設定を妨げてはならない。
    vi.advanceTimersByTime(2000);
    await drain();
    expect(mockSendQQMessage).toHaveBeenCalledTimes(1);
    expect(st.timer).not.toBeNull();

    // Resolve the in-flight send: .then() re-arms the tail flush (still
    // blocked until .finally() clears flushingSessions), and the fresh idle
    // timer delivers the tail.
    // 日本語
    // 送信中の送信を resolve させる: .then() が末尾のフラッシュを再設定し（.finally() が flushingSessions を
    // クリアするまではまだ止められる）、新しいアイドルタイマーが末尾を配信する。
    resolveSend!(mockResponse(true));
    await drain();
    vi.advanceTimersByTime(2000);
    await drain();

    expect(mockSendQQMessage).toHaveBeenCalledTimes(2);
    const tailBody = mockSendQQMessage.mock.calls[1][3] as Record<
      string,
      unknown
    >;
    expect((tailBody['markdown'] as Record<string, string>)['content']).toBe(
      'tail',
    );
    // The tail continues msg-A's sequence (msg_seq 2) instead of resetting.
    // 日本語訳: 末尾は msg-A の連番を続ける（msg_seq 2）。リセットはされない。
    expect(tailBody['msg_id']).toBe('msg-A');
    expect(tailBody['msg_seq']).toBe(2);

    // Every structure the turn touched is back to empty — except the
    // chat-level entry still pointing at msg-A, whose msg_seq counter is
    // deliberately kept until the entry moves on or expires (TTL).
    // 日本語
    // このターンが触ったすべての構造は空に戻る — ただし、まだ msg-A を指すチャット単位のエントリは除く。
    // その msg_seq カウンターは、エントリが移るか期限切れ（TTL）になるまで意図的に残される。
    expect(streamState(ch).size).toBe(0);
    expect(flushingSessions.size).toBe(0);
    expect(pendingStreamDelete.size).toBe(0);
    expect(flushedSessions.size).toBe(0);
    expect(sessionAnchors.size).toBe(0);
    expect(turnCounter.size).toBe(0);
    expect(seqMap.has('msg-A')).toBe(true);
  });

  // 【補足】送信中にキャンセルされたターンを onPromptEnd が延期扱いにし、後から来る末尾がアンカーを保つことを確認。
  it('onPromptEnd defers a cancelled turn whose send is in flight so the tail keeps its anchor', async () => {
    const ch = makeChannel();
    let resolveSend: (v: MockResponse) => void;
    const sendPromise = new Promise<MockResponse>((r) => {
      resolveSend = r;
    });
    mockSendQQMessage.mockReturnValue(sendPromise);

    const chp = ch as unknown as Record<string, unknown>;
    const pendingStreamDelete = chp['pendingStreamDelete'] as Set<string>;
    const sessionAnchors = chp['sessionReplyMsgId'] as Map<
      string,
      { msgId: string; timestamp: number }
    >;
    const seqMap = chp['msgSeqMap'] as Map<string, number>;

    // Turn 1 streams; the flush captures the whole buffer and stays in
    // flight (nothing left buffered).
    // 日本語訳: ターン 1 がストリーミングし、フラッシュがバッファ全体を取り込んで送信中のまま（バッファには何も残らない）。
    setReplyMsgId(ch, 'test-chat', 'msg-A');
    onPromptStart(ch, 'test-chat', 'sess-1', 'msg-A');
    onResponseChunk(ch, 'test-chat', 'part1', 'sess-1');
    vi.advanceTimersByTime(2000);
    await drain();
    expect(mockSendQQMessage).toHaveBeenCalledTimes(1);
    expect(streamState(ch).get('sess-1')!.buffer).toBe('');

    // Cancel with NO buffered residual: onPromptEnd must defer like
    // onResponseComplete does — purging the entry here would trip the
    // in-flight chain's identity guard, and releasing the anchor now would
    // drop msg-A's seq counter while the chain's tail still needs it.
    // 日本語
    // バッファ済みの残余がない状態でのキャンセル: onPromptEnd は onResponseComplete と同様に延期しなければならない —
    // ここでエントリを消すと送信中チェーンの同一性ガードに引っかかり、今アンカーを解放するとチェーンの末尾が
    // まだ必要としている msg-A の seq カウンターが消えてしまう。
    (
      ch as unknown as { onPromptEnd: (c: string, s: string) => void }
    ).onPromptEnd('test-chat', 'sess-1');

    expect(streamState(ch).has('sess-1')).toBe(true);
    expect(pendingStreamDelete.has('sess-1')).toBe(true);
    expect(sessionAnchors.get('sess-1')!.msgId).toBe('msg-A');

    // A tail arrives while the send is still in flight; it must keep the
    // session's anchor (msg-A) and continue its seq instead of going out as
    // an active message.
    // 日本語訳: 送信がまだ進行中のときに末尾が届く。それはセッションのアンカー（msg-A）を保ち、能動メッセージとして
    // 送られるのではなく seq を続けなければならない。
    onResponseChunk(ch, 'test-chat', ' tail', 'sess-1');
    expect(streamState(ch).get('sess-1')!.buffer).toBe(' tail');

    resolveSend!(mockResponse(true));
    await drain();
    vi.advanceTimersByTime(2000);
    await drain();

    expect(mockSendQQMessage).toHaveBeenCalledTimes(2);
    const body = mockSendQQMessage.mock.calls[1][3] as Record<string, unknown>;
    expect((body['markdown'] as Record<string, string>)['content']).toBe(
      ' tail',
    );
    expect(body['msg_id']).toBe('msg-A');
    expect(body['msg_seq']).toBe(2);
    expect(streamState(ch).has('sess-1')).toBe(false);
    expect(pendingStreamDelete.has('sess-1')).toBe(false);
    expect(sessionAnchors.has('sess-1')).toBe(false);
    // The chat-level entry still points at msg-A, so its msg_seq counter is
    // kept until the entry moves on or expires.
    // 日本語訳: チャット単位のエントリはまだ msg-A を指しているので、その msg_seq カウンターはエントリが移るか
    // 期限切れになるまで保持される。
    expect(seqMap.has('msg-A')).toBe(true);
  });

  // 【補足】バックオフ付き再試行がタイマーを再設定する前に、保留中のアイドルタイマーハンドルがクリアされる
  // （孤立したタイマーが残らない）ことを確認。
  it('clears a parked idle handle before the backoff retry re-arms it', async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const pendingStreamDelete = chp['pendingStreamDelete'] as Set<string>;
    const st = streamState(ch);

    setReplyMsgId(ch, 'test-chat', 'msg-A');
    onPromptStart(ch, 'test-chat', 'sess-1', 'msg-A');

    // The head flush stays in flight.
    // 日本語訳: 先頭のフラッシュは送信中のまま。
    let rejectHead!: (e: unknown) => void;
    mockSendQQMessage.mockReturnValueOnce(
      new Promise<MockResponse>((_r, rej) => {
        rejectHead = rej;
      }),
    );
    onResponseChunk(ch, 'test-chat', 'part1 ', 'sess-1');
    vi.advanceTimersByTime(2000);
    await drain();
    expect(mockSendQQMessage).toHaveBeenCalledTimes(1);

    // The first transient failure re-buffers the payload and arms retry #1 at
    // the idle cadence (retryCount 1).
    // 日本語訳: 最初の一時的失敗でペイロードが再バッファされ、通常のアイドル間隔でリトライ #1 が設定される（retryCount 1）。
    rejectHead(new Error('send failed'));
    await drain();
    const state = st.get('sess-1')!;
    const retryState = state as unknown as { retryCount: number };
    expect(retryState.retryCount).toBe(1);

    // Retry #1 is in flight when a tail arrives: the chunk arms the entry's
    // idle handle. The cancel then parks the session before onPromptEnd's
    // clearTimeout, so that handle is deliberately left live.
    // 日本語
    // リトライ #1 の送信中に末尾が届く: そのチャンクがエントリのアイドルハンドルを設定する。その後キャンセルが
    // onPromptEnd の clearTimeout より前にセッションを保留にするので、そのハンドルは意図的に生きたまま残される。
    let rejectRetry!: (e: unknown) => void;
    mockSendQQMessage.mockReturnValueOnce(
      new Promise<MockResponse>((_r, rej) => {
        rejectRetry = rej;
      }),
    );
    vi.advanceTimersByTime(2000);
    await drain();
    expect(mockSendQQMessage).toHaveBeenCalledTimes(2);
    onResponseChunk(ch, 'test-chat', 'tail', 'sess-1');
    onPromptEnd(ch, 'test-chat', 'sess-1');
    expect(pendingStreamDelete.has('sess-1')).toBe(true);
    expect(state.timer).not.toBeNull();

    // The second transient failure pushes retryCount to 2, so the retry arm
    // selects IDLE_FLUSH_BACKOFF_MS (4000). It must clear the live parked
    // handle instead of orphaning it.
    // 日本語
    // 2 回目の一時的失敗で retryCount が 2 になるので、リトライ分岐は IDLE_FLUSH_BACKOFF_MS（4000）を選ぶ。
    // その際、生きている保留中ハンドルを孤立させずにクリアしなければならない。
    rejectRetry(new Error('send failed'));
    await drain();
    expect(retryState.retryCount).toBe(2);
    // The failed send's own bookkeeping armed the channel's debounced
    // persistence handle; drop it so the count below covers stream timers
    // only.
    // 日本語訳: 失敗した送信自身の記録処理が、チャネルのデバウンス（debounce）付き永続化ハンドルを設定した。
    // 下の件数がストリーム用タイマーだけを数えるよう、それを取り除く。
    const saveTimer = chp['saveTimer'] as ReturnType<typeof setTimeout> | null;
    if (saveTimer) clearTimeout(saveTimer);
    // Exactly one handle survives — the 4s backoff retry. The parked idle
    // handle was cleared before the re-arm, not orphaned.
    // 日本語訳: 生き残るハンドルはちょうど 1 つ — 4 秒のバックオフ再試行。保留中のアイドルハンドルは再設定前に
    // クリアされ、孤立していない。
    expect(vi.getTimerCount()).toBe(1);
    expect(state.timer).not.toBeNull();

    // The idle cadence must not fire anything: the lone handle is the backoff
    // retry and the orphaned IDLE_FLUSH_MS handle is gone.
    // 日本語訳: アイドル間隔では何も発火してはならない: 唯一のハンドルはバックオフ再試行で、孤立した
    // IDLE_FLUSH_MS のハンドルは消えている。
    vi.advanceTimersByTime(2000);
    await drain();
    expect(mockSendQQMessage).toHaveBeenCalledTimes(2);

    // The backoff retry still fires on schedule and delivers the tail.
    // 日本語訳: バックオフ再試行は予定どおり発火し、末尾を配信する。
    vi.advanceTimersByTime(2000);
    await drain();
    expect(mockSendQQMessage).toHaveBeenCalledTimes(3);
  });

  // 【補足】キャンセルされたターンの延期中の残余が、新しいターンのチャンク到着で捨てられないことを確認。
  it("keeps a cancelled turn's deferred residual when a new turn's chunk arrives", async () => {
    const ch = makeChannel();
    let resolveSend: (v: MockResponse) => void;
    const sendPromise = new Promise<MockResponse>((r) => {
      resolveSend = r;
    });
    mockSendQQMessage.mockReturnValue(sendPromise);

    const chp = ch as unknown as Record<string, unknown>;
    const pendingStreamDelete = chp['pendingStreamDelete'] as Set<string>;
    const sessionAnchors = chp['sessionReplyMsgId'] as Map<
      string,
      { msgId: string; timestamp: number }
    >;
    const turnCounter = chp['turnCounter'] as Map<string, number>;
    const seqMap = chp['msgSeqMap'] as Map<string, number>;

    // Turn 1 streams, its flush is in flight, a tail is buffered, then the
    // turn is cancelled: the deferred flush chain owns the tail.
    // 日本語訳: ターン 1 がストリーミングし、フラッシュが送信中、末尾がバッファされ、その後ターンがキャンセルされる:
    // 延期フラッシュチェーンが末尾を所有する。
    onPromptStart(ch, 'test-chat', 'sess-1', 'msg-A');
    onResponseChunk(ch, 'test-chat', 'part1 ', 'sess-1');
    vi.advanceTimersByTime(2000);
    await drain();
    expect(mockSendQQMessage).toHaveBeenCalledTimes(1);
    onResponseChunk(ch, 'test-chat', 'tail', 'sess-1');
    (
      ch as unknown as { onPromptEnd: (c: string, s: string) => void }
    ).onPromptEnd('test-chat', 'sess-1');
    expect(pendingStreamDelete.has('sess-1')).toBe(true);

    // Turn 2 starts and its first chunk hits the stale branch while the
    // deferred flush still owns the residual: the entry, live timer and
    // flags must survive so the chain can deliver the tail — dropping them
    // here would trip the chain's identity guard and strand the tail.
    // 日本語
    // ターン 2 が始まり、延期フラッシュがまだ残余を所有している間に、その最初のチャンクが古い状態の分岐に入る:
    // チェーンが末尾を配信できるよう、エントリ・生きたタイマー・フラグは生き残らなければならない — ここで捨てると
    // チェーンの同一性ガードに引っかかり、末尾が取り残される。
    onPromptStart(ch, 'test-chat', 'sess-1', 'msg-B');
    // Turn 2's onPromptStart released turn 1's anchor, but the cascaded
    // msg_seq must survive while the streamState entry still holds the msgId
    // with a pending flush (thread 29) — the tail continues at seq 2 below.
    // 日本語
    // ターン 2 の onPromptStart はターン 1 のアンカーを解放したが、streamState エントリがフラッシュ保留中の msgId を
    // まだ持っている間は、連鎖削除された msg_seq は生き残らなければならない（thread 29）— 下で末尾は seq 2 で続く。
    expect(seqMap.get('msg-A')).toBe(1);
    onResponseChunk(ch, 'test-chat', 'turn-2', 'sess-1');

    expect(streamState(ch).get('sess-1')!.buffer).toBe('tail');
    expect(streamState(ch).get('sess-1')!.timer).not.toBeNull();
    expect(pendingStreamDelete.has('sess-1')).toBe(true);
    expect(turnCounter.get('sess-1')).toBe(2);

    // The in-flight send settles: the chain re-flushes the tail and its
    // terminal settle cleans its own flags WITHOUT deleting turn 2's counter.
    // 日本語訳: 送信中の送信が決着する: チェーンは末尾を再フラッシュし、最終決着で自分のフラグを片付けるが、
    // ターン 2 のカウンターは消さない。
    resolveSend!(mockResponse(true));
    await drain();
    vi.advanceTimersByTime(2000);
    await drain();

    expect(mockSendQQMessage).toHaveBeenCalledTimes(2);
    const tailBody = mockSendQQMessage.mock.calls[1][3] as Record<
      string,
      unknown
    >;
    expect((tailBody['markdown'] as Record<string, string>)['content']).toBe(
      'tail',
    );
    expect(tailBody['msg_id']).toBe('msg-A');
    // The stale entry is gone; turn 2's counter and anchor survive the settle.
    // 日本語訳: 古いエントリは消えた。ターン 2 のカウンターとアンカーは決着を生き延びる。
    expect(streamState(ch).has('sess-1')).toBe(false);
    expect(pendingStreamDelete.has('sess-1')).toBe(false);
    expect(turnCounter.get('sess-1')).toBe(2);
    expect(sessionAnchors.get('sess-1')!.msgId).toBe('msg-B');

    // Turn 2's next chunk starts fresh under its own anchor — with the
    // side-buffered 'turn-2' chunk prepended (its HEAD was stashed while the
    // deferred chain owned the entry, so it is not silently dropped).
    // 日本語
    // ターン 2 の次のチャンクは、自分のアンカーの下で新しく始まる — サイドバッファに入っていた 'turn-2' チャンクを
    // 先頭に付けて（延期チェーンがエントリを所有している間にそのヘッドがスタッシュされたので、黙って失われない）。
    onResponseChunk(ch, 'test-chat', ' turn-2-more', 'sess-1');
    const st = streamState(ch).get('sess-1')!;
    expect(st.buffer).toBe('turn-2 turn-2-more');
    expect(st.msgId).toBe('msg-B');
    expect(st.turn).toBe(2);

    // Clean up turn 2's idle flush — the side-buffered HEAD + the fresh
    // chunk go out as a single message under turn 2's anchor.
    // 日本語訳: ターン 2 のアイドルフラッシュを片付ける — サイドバッファのヘッド + 新しいチャンクが、
    // ターン 2 のアンカーの下で 1 通のメッセージとして送られる。
    vi.advanceTimersByTime(2000);
    await drain();
    expect(mockSendQQMessage).toHaveBeenCalledTimes(3);
  });

  // 【補足】延期中の能動（proactive）ターンのフラッシュが、後継のアンカーを消さないことを確認。
  it("a deferred proactive turn's flush does not erase the successor's anchor", async () => {
    const ch = makeChannel();
    let resolveSend: (v: MockResponse) => void;
    const sendPromise = new Promise<MockResponse>((r) => {
      resolveSend = r;
    });
    mockSendQQMessage.mockReturnValue(sendPromise);

    const chp = ch as unknown as Record<string, unknown>;
    const sessionAnchors = chp['sessionReplyMsgId'] as Map<
      string,
      { msgId: string; timestamp: number }
    >;
    const pendingStreamDelete = chp['pendingStreamDelete'] as Set<string>;
    const turnCounter = chp['turnCounter'] as Map<string, number>;

    // Proactive turn (cron/loop/webhook): no triggering message → no anchor,
    // but the turn counter is still bumped so its streamState entries carry
    // a distinct generation (a messageId-gated bump would keep the counter
    // at 0 and stale-state detection would never engage).
    // 日本語
    // 能動ターン（cron / loop / webhook）: 発端メッセージがない → アンカーはないが、ターンカウンターは進むので、
    // その streamState エントリは別の世代を持つ（messageId がある場合だけ進めると、カウンターは 0 のままで
    // 古い状態の検出が働かない）。
    onPromptStart(ch, 'test-chat', 'sess-1');
    expect(turnCounter.get('sess-1')).toBe(1);
    onResponseChunk(ch, 'test-chat', 'proactive ', 'sess-1');
    vi.advanceTimersByTime(2000);
    await drain();
    expect(mockSendQQMessage).toHaveBeenCalledTimes(1);
    expect(sessionAnchors.has('sess-1')).toBe(false);

    // Completion is deferred while the send is in flight.
    // 日本語訳: 送信中なので完了処理は延期される。
    await onResponseComplete(ch, 'test-chat', 'proactive ', 'sess-1');
    expect(pendingStreamDelete.has('sess-1')).toBe(true);

    // A user turn starts and anchors msg-B while the deferred chain settles.
    // 日本語訳: 延期チェーンが決着する間に、ユーザーのターンが始まって msg-B にアンカーする。
    onPromptStart(ch, 'test-chat', 'sess-1', 'msg-B');
    expect(sessionAnchors.get('sess-1')!.msgId).toBe('msg-B');

    // The deferred chain settles with state.msgId === undefined: it must not
    // release anything — an unconditional release would delete msg-B.
    // 日本語訳: 延期チェーンは state.msgId === undefined で決着する: 何も解放してはならない —
    // 無条件に解放すると msg-B が消える。
    resolveSend!(mockResponse(true));
    await drain();

    expect(sessionAnchors.get('sess-1')!.msgId).toBe('msg-B');
    expect(pendingStreamDelete.has('sess-1')).toBe(false);

    // Turn 2's chunks stream under its own anchor.
    // 日本語訳: ターン 2 のチャンクは自分のアンカーの下でストリーミングされる。
    onResponseChunk(ch, 'test-chat', 'user reply ', 'sess-1');
    vi.advanceTimersByTime(2000);
    await drain();
    expect(mockSendQQMessage).toHaveBeenCalledTimes(2);
    const body = mockSendQQMessage.mock.calls[1][3] as Record<string, unknown>;
    expect(body['msg_id']).toBe('msg-B');
    expect(sessionAnchors.get('sess-1')!.msgId).toBe('msg-B');
  });

  // 【補足】キャンセル中のターンで一時的失敗が起きても、送信中に溜まった残余が保たれることを確認。
  it('a transient failure during a cancelled turn preserves the residual accumulated during the in-flight send', async () => {
    const ch = makeChannel();
    let rejectSend: (err: Error) => void;
    const sendPromise = new Promise<MockResponse>((_r, rej) => {
      rejectSend = rej as (err: Error) => void;
    });
    mockSendQQMessage.mockReturnValue(sendPromise);

    const chp = ch as unknown as Record<string, unknown>;
    const pendingStreamDelete = chp['pendingStreamDelete'] as Set<string>;
    const seqMap = chp['msgSeqMap'] as Map<string, number>;

    // Production flow: the triggering message sets the chat-level entry
    // before onPromptStart anchors the session to the same id.
    // 日本語訳: 本番の流れ: 発端メッセージがチャット単位のエントリを設定し、その後 onPromptStart が
    // セッションを同じ id にアンカーする。
    setReplyMsgId(ch, 'test-chat', 'msg-A');
    onPromptStart(ch, 'test-chat', 'sess-1', 'msg-A');
    onResponseChunk(ch, 'test-chat', 'part1', 'sess-1');
    vi.advanceTimersByTime(2000);
    await drain();
    expect(mockSendQQMessage).toHaveBeenCalledTimes(1);

    // The turn is ending (deferred); a residual arrives during the send.
    // 日本語訳: ターンは終了中（延期）。送信中に残余が届く。
    pendingStreamDelete.add('sess-1');
    onResponseChunk(ch, 'test-chat', ' fresh', 'sess-1');

    // The in-flight send fails transiently: the retry buffer must keep BOTH
    // the failed payload and the residual that arrived during the send (the
    // pending branch previously overwrote the residual).
    // 日本語
    // 送信中の送信が一時的に失敗する: リトライ用バッファは、失敗したペイロードと送信中に届いた残余の「両方」を
    // 保たなければならない（以前は保留分岐が残余を上書きしていた）。
    rejectSend!(new Error('send failed'));
    try {
      await sendPromise;
    } catch {
      /* expected （想定どおりの失敗） */
    }
    await drain();

    expect(streamState(ch).get('sess-1')!.buffer).toBe('part1 fresh');
    expect(pendingStreamDelete.has('sess-1')).toBe(true); // re-armed for retry （日本語訳: リトライ用に再設定）

    // The retry succeeds and settles.
    // 日本語訳: 再試行が成功して決着する。
    mockSendQQMessage.mockResolvedValue(mockResponse(true));
    vi.advanceTimersByTime(2000);
    await drain();

    expect(mockSendQQMessage).toHaveBeenCalledTimes(2);
    const body = mockSendQQMessage.mock.calls[1][3] as Record<string, unknown>;
    expect((body['markdown'] as Record<string, string>)['content']).toBe(
      'part1 fresh',
    );
    expect(streamState(ch).has('sess-1')).toBe(false);
    expect(pendingStreamDelete.has('sess-1')).toBe(false);
    // The chat-level entry still points at msg-A, so its msg_seq counter is
    // kept until the entry moves on or expires.
    // 日本語訳: チャット単位のエントリはまだ msg-A を指しているので、その msg_seq カウンターはエントリが移るか
    // 期限切れになるまで保持される。
    expect(seqMap.has('msg-A')).toBe(true);
  });

  // 【補足】ストリームが無い場合の onPromptEnd のフォールスルー経路が、アンカーを解放しすべての構造をクリアすることを確認。
  it('onPromptEnd fallthrough releases the anchor and clears every structure when no stream is active', () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const flushingSessions = chp['flushingSessions'] as Map<string, unknown>;
    const pendingStreamDelete = chp['pendingStreamDelete'] as Set<string>;
    const flushedSessions = chp['flushedSessions'] as Set<string>;
    const sessionAnchors = chp['sessionReplyMsgId'] as Map<
      string,
      { msgId: string; timestamp: number }
    >;
    const turnCounter = chp['turnCounter'] as Map<string, number>;
    const orphanBuffer = chp['streamOrphanBuffer'] as Map<
      string,
      { turn: number; text: string; pre?: string }
    >;
    const seqMap = chp['msgSeqMap'] as Map<string, number>;
    const promptEnd = (ch: QQChannelClass, chatId: string, sessionId: string) =>
      (
        ch as unknown as { onPromptEnd: (c: string, s: string) => void }
      ).onPromptEnd(chatId, sessionId);

    // A prompt that never streamed (e.g. cancelled before the first chunk)
    // still leaves a stale anchor + turn counter; the fallthrough teardown
    // must release all structures. Seed every structure the fallthrough
    // touches — with an empty-buffer stream entry (a buffered residual would
    // take the ownership-transfer path instead of this one), the flushed
    // record, the turn counter, the reply anchor and the orphan side buffer.
    // 日本語
    // 一度もストリーミングしなかったプロンプト（例: 最初のチャンク前にキャンセル）でも、古いアンカーとターン
    // カウンターは残る。フォールスルーの後始末はすべての構造を解放しなければならない。フォールスルーが触る
    // すべての構造を事前に設定する — 空バッファのストリームエントリ（バッファに残余があると、こちらではなく
    // 所有権移譲の経路に入る）、flushed 記録、ターンカウンター、返信アンカー、孤立サイドバッファ。
    streamState(ch).set('sess-1', {
      chatId: 'test-chat',
      buffer: '',
      timer: null,
      retryCount: 0,
      msgId: 'msg-A',
      turn: 1,
    });
    flushedSessions.add('sess-1');
    turnCounter.set('sess-1', 1);
    sessionAnchors.set('sess-1', { msgId: 'msg-A', timestamp: Date.now() });
    // A superseded turn's stash (turn 0 vs the live turn 1) is dropped here,
    // not delivered, so the fallthrough still clears everything.
    // 日本語訳: 置き換え済みターンのスタッシュ（ターン 0 と、実行中のターン 1）はここで配信されずに捨てられるので、
    // フォールスルーはやはりすべてをクリアする。
    orphanBuffer.set('sess-1', { turn: 0, text: 'stray' });
    seqMap.set('msg-A', 3);

    promptEnd(ch, 'test-chat', 'sess-1');

    expect(streamState(ch).size).toBe(0);
    expect(flushingSessions.size).toBe(0);
    expect(pendingStreamDelete.size).toBe(0);
    expect(flushedSessions.size).toBe(0);
    expect(sessionAnchors.size).toBe(0);
    expect(turnCounter.size).toBe(0);
    expect(orphanBuffer.size).toBe(0);
    // The anchor release cascades msg-A's orphaned counter away.
    // 日本語訳: アンカーの解放で、msg-A の孤立カウンターが連鎖削除される。
    expect(seqMap.has('msg-A')).toBe(false);
  });

  // 【補足】expectedMsgId が一致しない解放は、後継のアンカーを残しつつ古い seq は連鎖削除することを確認。
  it('release with a mismatched expectedMsgId keeps the successor anchor but cascades the old seq', () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const sessionAnchors = chp['sessionReplyMsgId'] as Map<
      string,
      { msgId: string; timestamp: number }
    >;
    const seqMap = chp['msgSeqMap'] as Map<string, number>;
    const replyMap = chp['replyMsgId'] as Map<
      string,
      { msgId: string; timestamp: number }
    >;

    // A successor turn overwrote the anchor (msg-B) while the superseded
    // turn's deferred chain settles with its own expectedMsgId (msg-A).
    // 日本語訳: 置き換え済みターンの延期チェーンが自分の expectedMsgId（msg-A）で決着する間に、
    // 後継ターンがアンカーを上書きした（msg-B）。
    sessionAnchors.set('sess-1', { msgId: 'msg-B', timestamp: Date.now() });
    seqMap.set('msg-A', 2);
    seqMap.set('msg-B', 1);
    replyMap.set('test-chat', { msgId: 'msg-B', timestamp: Date.now() });

    (
      ch as unknown as {
        releaseSessionReplyAnchor: (s: string, m?: string) => void;
      }
    ).releaseSessionReplyAnchor('sess-1', 'msg-A');

    // The successor's anchor survives the stale release...
    // 日本語訳: 後継のアンカーは古い解放を生き延びる…
    expect(sessionAnchors.get('sess-1')!.msgId).toBe('msg-B');
    // ...but the superseded turn's seq counter is cascaded away.
    // 日本語訳: …しかし置き換え済みターンの seq カウンターは連鎖削除される。
    expect(seqMap.has('msg-A')).toBe(false);
    expect(seqMap.get('msg-B')).toBe(1);
  });

  // 【補足】onPromptEnd がバッファ済みの状態をフラッシュチェーンに引き渡すので、送信中に届いた残余も配信されることを確認。
  it('onPromptEnd hands the buffered state to the flush chain, so a residual arriving during the send is still delivered', async () => {
    const ch = makeChannel();
    let resolveSend: (v: MockResponse) => void;
    const sendPromise = new Promise<MockResponse>((r) => {
      resolveSend = r;
    });
    mockSendQQMessage.mockReturnValue(sendPromise);

    const chp = ch as unknown as Record<string, unknown>;
    const pendingStreamDelete = chp['pendingStreamDelete'] as Set<string>;

    // A turn streams a partial reply and is cancelled while the tail is
    // still buffered. onPromptEnd parks the session and hands the state to
    // the in-flight flush chain (ownership transfer). If it fell through to
    // the teardown instead, the chain's identity guard would trip on
    // resolve and the residual arriving during the send would go out as a
    // fresh, anchor-less entry — losing the reply anchor mid-stream.
    // 日本語
    // ターンが途中まで返信をストリーミングし、末尾がまだバッファにある間にキャンセルされる。onPromptEnd は
    // セッションを保留にし、状態を送信中のフラッシュチェーンに引き渡す（所有権移譲）。もし代わりに後始末へ
    // フォールスルーすると、resolve 時にチェーンの同一性ガードに引っかかり、送信中に届いた残余はアンカーなしの
    // 新規エントリとして送られる — ストリーム途中で返信アンカーを失う。
    onPromptStart(ch, 'test-chat', 'sess-1', 'msg-A');
    onResponseChunk(ch, 'test-chat', 'partial ', 'sess-1');
    (
      ch as unknown as { onPromptEnd: (c: string, s: string) => void }
    ).onPromptEnd('test-chat', 'sess-1');
    await drain();

    // The session is parked and the flush is in flight with 'partial '
    // captured under the reply anchor.
    // 日本語訳: セッションは保留中で、フラッシュは返信アンカーの下で 'partial ' を取り込んで送信中。
    expect(pendingStreamDelete.has('sess-1')).toBe(true);
    expect(mockSendQQMessage).toHaveBeenCalledTimes(1);
    const firstBody = mockSendQQMessage.mock.calls[0][3] as Record<
      string,
      unknown
    >;
    expect((firstBody['markdown'] as Record<string, string>)['content']).toBe(
      'partial ',
    );
    expect(firstBody['msg_id']).toBe('msg-A');

    // A residual arrives while the flush is in flight; the entry survived
    // (onPromptEnd returned), so it accumulates instead of being dropped.
    // 日本語訳: フラッシュの送信中に残余が届く。エントリは生き残った（onPromptEnd は return した）ので、
    // 捨てられずに蓄積される。
    onResponseChunk(ch, 'test-chat', 'tail', 'sess-1');

    // The in-flight send settles; the chain re-flushes the residual on its
    // re-armed idle timer — still under msg-A, so the reply content is
    // continuous and stays anchored (msg_seq continues at 2).
    // 日本語訳: 送信中の送信が決着する。チェーンは再設定されたアイドルタイマーで残余を再フラッシュする —
    // まだ msg-A の下なので、返信内容は連続し、アンカーも保たれる（msg_seq は 2 から続く）。
    resolveSend!(mockResponse(true));
    await drain();
    vi.advanceTimersByTime(2000);
    await drain();

    expect(mockSendQQMessage).toHaveBeenCalledTimes(2);
    const tailBody = mockSendQQMessage.mock.calls[1][3] as Record<
      string,
      unknown
    >;
    expect((tailBody['markdown'] as Record<string, string>)['content']).toBe(
      'tail',
    );
    expect(tailBody['msg_id']).toBe('msg-A');
    expect(pendingStreamDelete.has('sess-1')).toBe(false);
  });

  // 【補足】末尾のフラッシュ送信中に解放が起きても、msg-A の seq を 1 に戻さず保持し、ルーティングエントリの
  // 退去後に回収されることを確認。
  it('release while a tail flush is in flight keeps msg-A seq instead of resetting it to 1, then reclaims it once the routing entry is evicted', async () => {
    const ch = makeChannel();
    let resolveTailSend: (v: MockResponse) => void;
    const tailSendPromise = new Promise<MockResponse>((r) => {
      resolveTailSend = r;
    });
    mockSendQQMessage.mockResolvedValue(mockResponse(true));

    const chp = ch as unknown as Record<string, unknown>;
    const seqMap = chp['msgSeqMap'] as Map<string, number>;
    const flushingSessions = chp['flushingSessions'] as Map<string, unknown>;
    const pendingStreamDelete = chp['pendingStreamDelete'] as Set<string>;
    const sessionAnchors = chp['sessionReplyMsgId'] as Map<
      string,
      { msgId: string; timestamp: number }
    >;

    // Turn 1 streams; its first flush delivers (msg-A, seq 1) and settles.
    // 日本語訳: ターン 1 がストリーミングし、最初のフラッシュが配信して（msg-A, seq 1）決着する。
    setReplyMsgId(ch, 'test-chat', 'msg-A');
    onPromptStart(ch, 'test-chat', 's1', 'msg-A');
    onResponseChunk(ch, 'test-chat', 'hello ', 's1');
    vi.advanceTimersByTime(2000);
    await drain();
    expect(mockSendQQMessage).toHaveBeenCalledTimes(1);
    expect(seqMap.get('msg-A')).toBe(1);

    // A tail arrives and the turn is cancelled: onPromptEnd hands the
    // residual to an immediate flush and keeps its send in flight. The
    // streamState entry is now drained (buffer '', timer null) — the only
    // marker that the tail flush is still alive is the flushingSessions flag.
    // 日本語
    // 末尾が届き、ターンがキャンセルされる: onPromptEnd は残余を即時フラッシュに渡し、その送信は進行中のまま。
    // streamState エントリはもう空（buffer ''、timer null）— 末尾のフラッシュがまだ生きていることを示す唯一の
    // 印は flushingSessions フラグ。
    mockSendQQMessage.mockReturnValueOnce(tailSendPromise);
    onResponseChunk(ch, 'test-chat', 'world', 's1');
    (
      ch as unknown as { onPromptEnd: (c: string, s: string) => void }
    ).onPromptEnd('test-chat', 's1');
    await drain();

    // The tail flush captured the residual and is suspended in flight.
    // 日本語訳: 末尾のフラッシュは残余を取り込み、送信中で一時停止している。
    expect(seqMap.get('msg-A')).toBe(2); // seq already assigned to the tail send （日本語訳: seq は既に末尾の送信に割り当て済み）
    expect(flushingSessions.has('s1')).toBe(true);
    expect(pendingStreamDelete.has('s1')).toBe(true);
    const st = streamState(ch).get('s1')!;
    expect(st.buffer).toBe('');
    expect(st.timer).toBeNull();
    expect(st.msgId).toBe('msg-A');

    // The next turn starts with a newer message: onPromptStart releases the
    // superseded anchor. The release must NOT cascade msg-A's counter away —
    // the in-flight flush still owns the tail. The old (buffer || timer)
    // guard missed this drained-entry window and reset the tail's msg_seq to
    // 1 on its re-flush, which QQ dedupes on msg_id + msg_seq and silently
    // drops.
    // 日本語
    // 次のターンが新しいメッセージで始まる: onPromptStart は置き換え済みのアンカーを解放する。その解放は msg-A の
    // カウンターを連鎖削除してはならない — 送信中のフラッシュがまだ末尾を所有している。旧来の (buffer || timer)
    // ガードはこの「空になったエントリ」の期間を見逃し、再フラッシュ時に末尾の msg_seq を 1 に戻していた。
    // QQ は msg_id + msg_seq で重複排除するので、それは黙って捨てられる。
    setReplyMsgId(ch, 'test-chat', 'msg-B');
    onPromptStart(ch, 'test-chat', 's1', 'msg-B');

    expect(sessionAnchors.get('s1')!.msgId).toBe('msg-B');
    expect(seqMap.get('msg-A')).toBe(2);

    // The tail send settles; the chain's terminal release is deferred to its
    // .finally(), after the in-flight marker is cleared. The counter is then
    // retained because replyContextByMessageId still names msg-A —
    // a later send could still resolve it — and is reclaimed once that routing
    // entry is evicted.
    // 日本語
    // 末尾の送信が決着する。チェーンの最終的な解放は、送信中マーカーがクリアされた後の .finally() に延期される。
    // その後カウンターは、replyContextByMessageId がまだ msg-A を指しているので保持され — 後の送信がまだそれを
    // 解決し得る — そのルーティングエントリが退去すると回収される。
    resolveTailSend!(mockResponse(true));
    await drain();

    expect(seqMap.get('msg-A')).toBe(2);
    (chp['deleteReplyContext'] as (c: unknown) => void).call(ch, {
      chatId: 'test-chat',
      msgId: 'msg-A',
      timestamp: Date.now(),
    });
    expect(seqMap.has('msg-A')).toBe(false);
    expect(streamState(ch).has('s1')).toBe(false);
    expect(flushingSessions.has('s1')).toBe(false);
    expect(pendingStreamDelete.has('s1')).toBe(false);
  });

  // 【補足】末尾のフラッシュ送信中に古い状態の破棄で解放が起きても、msg-A の seq が保たれることを確認（wenshao blocking 1）。
  it('stale-drop release during an in-flight tail flush keeps msg-A seq (wenshao blocking 1)', async () => {
    const ch = makeChannel();
    let releaseTokenGate: () => void;
    const tokenGate = new Promise<void>((r) => {
      releaseTokenGate = r;
    });
    const chp = ch as unknown as Record<string, unknown>;
    const seqMap = chp['msgSeqMap'] as Map<string, number>;
    const flushingSessions = chp['flushingSessions'] as Map<string, unknown>;

    // Turn 1, segment 1 → (msg-A, seq 1): the idle flush delivers and
    // settles, recording msg-A's counter.
    // 日本語訳: ターン 1 のセグメント 1 → (msg-A, seq 1): アイドルフラッシュが配信して決着し、msg-A のカウンターを記録する。
    setReplyMsgId(ch, 'test-chat', 'msg-A');
    onPromptStart(ch, 'test-chat', 's1', 'msg-A');
    onResponseChunk(ch, 'test-chat', 'hello ', 's1');
    vi.advanceTimersByTime(2000);
    await drain();
    expect(mockSendQQMessage).toHaveBeenCalledTimes(1);
    expect(seqMap.get('msg-A')).toBe(1);

    // Tail arrives, turn cancelled. Expire the token so the tail's
    // sendMessage suspends in resolveRoute → fetchToken, BEFORE it reads
    // msgSeqMap. The tail send is now live in flushingSessions but has not
    // yet consumed the counter.
    // 日本語
    // 末尾が届き、ターンがキャンセルされる。トークンを期限切れにして、末尾の sendMessage が msgSeqMap を読む「前」に
    // resolveRoute → fetchToken で一時停止するようにする。末尾の送信は flushingSessions 上では生きているが、
    // まだカウンターを消費していない。
    chp['tokenExpiresAt'] = Date.now() - 1;
    mockFetchAccessToken.mockImplementation(async () => {
      await tokenGate; // held open by the test （日本語訳: テストが開いたまま保持する）
      return { accessToken: 'test-token', expiresIn: 7200 };
    });
    onResponseChunk(ch, 'test-chat', 'world', 's1');
    (
      ch as unknown as { onPromptEnd: (c: string, s: string) => void }
    ).onPromptEnd('test-chat', 's1');
    await drain();

    expect(flushingSessions.has('s1')).toBe(true); // tail send is live （日本語訳: 末尾の送信は生きている）
    expect(seqMap.get('msg-A')).toBe(1); // seq not yet assigned to the tail （日本語訳: seq はまだ末尾に割り当てられていない）

    // Next turn starts; its first chunk arrives while the tail is still
    // suspended. The stale-drop branch releases the superseded anchor — the
    // release must run BEFORE the streamState/flushingSessions teardown so
    // the in-flight guard sees the live tail send and keeps msg-A's counter
    // (the old delete-then-release order dropped the counter here, and the
    // tail's re-flush would resolve nextSeq = 1 — QQ dedupes on msg_id +
    // msg_seq and silently drops the reply tail).
    // Evict msg-A's routing entry first: while it is still present the
    // routing-map veto masks the ordering this test names, so a release that
    // ran after the teardown would keep the counter for the wrong reason.
    // 日本語
    // 次のターンが始まり、末尾がまだ一時停止している間にその最初のチャンクが届く。古い状態の破棄分岐が
    // 置き換え済みのアンカーを解放する — この解放は streamState / flushingSessions の後始末より「前」に実行
    // しなければならない。そうすれば送信中ガードが生きた末尾の送信を見て msg-A のカウンターを保持する
    // （旧来の「削除してから解放」の順序ではここでカウンターが消え、末尾の再フラッシュは nextSeq = 1 を解決していた —
    // QQ は msg_id + msg_seq で重複排除し、返信の末尾を黙って捨てる）。
    // msg-A のルーティングエントリを先に退去させる: それが残っている間はルーティングマップの拒否が、このテストが
    // 名指しする順序の問題を覆い隠してしまい、後始末の後に実行された解放でも間違った理由でカウンターが保持されてしまう。
    (chp['deleteReplyContext'] as (c: unknown) => void).call(ch, {
      chatId: 'test-chat',
      msgId: 'msg-A',
      timestamp: Date.now(),
    });
    expect(seqMap.get('msg-A')).toBe(1); // held by the in-flight tail alone （日本語訳: 送信中の末尾だけが保持している）
    setReplyMsgId(ch, 'test-chat', 'msg-B');
    onPromptStart(ch, 'test-chat', 's1', 'msg-B');
    expect(seqMap.get('msg-A')).toBe(1); // onPromptStart's release IS guarded （日本語訳: onPromptStart の解放はガードされている）
    onResponseChunk(ch, 'test-chat', 'next turn text', 's1'); // stale-drop branch （日本語訳: 古い状態の破棄分岐）
    expect(seqMap.has('msg-A')).toBe(true); // counter kept while the tail is live （日本語訳: 末尾が生きている間はカウンターが保持される）

    // The stale branch dropped turn 1's entry and flags; turn 2's chunk
    // created a fresh entry under msg-B.
    // 日本語訳: 古い分岐がターン 1 のエントリとフラグを破棄した。ターン 2 のチャンクは msg-B の下で新しいエントリを作った。
    expect(streamState(ch).get('s1')!.turn).toBe(2);
    expect(streamState(ch).get('s1')!.msgId).toBe('msg-B');

    // Settle the suspended tail send so nothing dangles: its chain's
    // identity guard sees the replaced entry and touches nothing.
    // 日本語訳: 一時停止中の末尾の送信を決着させ、宙ぶらりんを残さない: そのチェーンの同一性ガードは
    // 置き換えられたエントリを見て何も触らない。
    releaseTokenGate!();
    await drain();
    // The tail's re-flush resolved the retained counter: (msg-A, 2). Had the
    // release dropped it, this send would have resolved (msg-A, 1) — a pair QQ
    // already accepted and therefore dedupes.
    // 日本語訳: 末尾の再フラッシュは保持されていたカウンターを解決した: (msg-A, 2)。解放がそれを消していたら、
    // この送信は (msg-A, 1) を解決していた — QQ が既に受理済みの組なので重複排除される。
    const tailBody = mockSendQQMessage.mock.calls
      .map((c) => c[3] as Record<string, unknown>)
      .find((b) => b['msg_id'] === 'msg-A' && b['msg_seq'] === 2);
    expect(tailBody).toBeDefined();
    // Turn 2's idle timer delivers its own chunk under msg-B.
    // 日本語訳: ターン 2 のアイドルタイマーが、自分のチャンクを msg-B の下で配信する。
    vi.advanceTimersByTime(2000);
    await drain();
  });

  // 【補足】キャンセルされたターンの孤立したヘッドが、次のターンの返信に混入しないことを確認（wenshao blocking 2）。
  it("cancelled turn's orphaned head does not leak into the next turn's reply (wenshao blocking 2)", async () => {
    const ch = makeChannel();
    let resolveSend: (v: MockResponse) => void;
    const sendPromise = new Promise<MockResponse>((r) => {
      resolveSend = r;
    });
    mockSendQQMessage.mockReturnValue(sendPromise);

    // Turn 1: first flush goes in flight and stays suspended; more text
    // buffers behind it; onResponseComplete defers into pendingStreamDelete.
    // 日本語訳: ターン 1: 最初のフラッシュが送信中で一時停止したまま。その後ろにさらにテキストがバッファされ、
    // onResponseComplete が pendingStreamDelete に延期する。
    onResponseChunk(ch, 'test-chat', 'T1-head ', 's1');
    vi.advanceTimersByTime(2000);
    await drain();
    onResponseChunk(ch, 'test-chat', 'T1-tail', 's1');
    void onResponseComplete(ch, 'test-chat', 'T1-head T1-tail', 's1');
    await drain();

    // Turn 2 streams — its chunk lands in streamOrphanBuffer (the deferred
    // chain still owns the entry) — then is cancelled. onPromptEnd must
    // deliver that stashed HEAD on turn 2's own anchor (msg-B) rather than
    // leaving it for turn 3 to drop as superseded.
    // 日本語
    // ターン 2 がストリーミングする — そのチャンクは streamOrphanBuffer に入る（延期チェーンがまだエントリを所有している）—
    // その後キャンセルされる。onPromptEnd はそのスタッシュ済みヘッドを、ターン 3 に置き換え済みとして捨てさせる
    // のではなく、ターン 2 自身のアンカー（msg-B）で配信しなければならない。
    setReplyMsgId(ch, 'test-chat', 'msg-B');
    onPromptStart(ch, 'test-chat', 's1', 'msg-B');
    onResponseChunk(ch, 'test-chat', 'T2-SECRET', 's1');
    (
      ch as unknown as { onPromptEnd: (c: string, s: string) => void }
    ).onPromptEnd('test-chat', 's1');

    // Turn 1's chain settles: the deferred re-flush delivers T1-tail, then
    // frees the entry.
    // 日本語訳: ターン 1 のチェーンが決着する: 延期された再フラッシュが T1-tail を配信し、その後エントリを解放する。
    resolveSend!(mockResponse(true));
    await vi.advanceTimersByTimeAsync(20_000);
    await drain();
    expect(streamState(ch).has('s1')).toBe(false);

    // Turn 3 — in thread scope, another member's question on the same
    // session. Turn 2's HEAD went out as its own message, so turn 3's reply
    // head is its own text, not "T2-SECRETT3-answer".
    // 日本語
    // ターン 3 — スレッドスコープで、同じセッションへの別メンバーの質問。ターン 2 のヘッドは独立したメッセージとして
    // 送られたので、ターン 3 の返信の先頭はターン 3 自身のテキストであり、"T2-SECRETT3-answer" ではない。
    setReplyMsgId(ch, 'test-chat', 'msg-C');
    onPromptStart(ch, 'test-chat', 's1', 'msg-C');
    onResponseChunk(ch, 'test-chat', 'T3-answer', 's1');
    vi.advanceTimersByTime(2000);
    await drain();

    // Four sends: T1-head, the cancelled turn's own T2-SECRET, T1-tail and
    // T3-answer. The cancelled text is delivered once as its own message and
    // never concatenated into turn 3's reply. Each expected message must
    // appear exactly once (order-free), so a duplication cannot pass.
    // 日本語
    // 送信は 4 回: T1-head、キャンセルされたターン自身の T2-SECRET、T1-tail、T3-answer。キャンセルされたテキストは
    // 独立したメッセージとして 1 回だけ配信され、ターン 3 の返信に連結されることはない。期待する各メッセージは
    // ちょうど 1 回ずつ現れなければならない（順不同）ので、重複があれば通らない。
    expect(mockSendQQMessage).toHaveBeenCalledTimes(4);
    const contents = sentContents();
    for (const expected of ['T1-head ', 'T2-SECRET', 'T1-tail', 'T3-answer']) {
      expect(contents.filter((c) => c === expected)).toHaveLength(1);
    }
    expect(contents.some((c) => c.includes('T2-SECRETT3-answer'))).toBe(false);
    const body = mockSendQQMessage.mock.calls[3][3] as Record<string, unknown>;
    expect((body['markdown'] as Record<string, string>)['content']).toBe(
      'T3-answer',
    );
  });

  // 【補足】resolveRoute で一時停止中の最終セグメントがある間にセッションが死んでも、msg-A の seq が保たれることを確認。
  it('final segment suspended in resolveRoute keeps msg-A seq when the session dies', async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const seqMap = chp['msgSeqMap'] as Map<string, number>;
    const streamState = chp['streamState'] as Map<string, unknown>;
    const flushingSessions = chp['flushingSessions'] as Map<string, unknown>;

    // Turn 1's first segment delivers (msg-A, seq 1) and settles.
    // 日本語訳: ターン 1 の最初のセグメントが配信して（msg-A, seq 1）決着する。
    setReplyMsgId(ch, 'test-chat', 'msg-A');
    onPromptStart(ch, 'test-chat', 's1', 'msg-A');
    onResponseChunk(ch, 'test-chat', 'head ', 's1');
    vi.advanceTimersByTime(2000);
    await drain();
    expect(mockSendQQMessage).toHaveBeenCalledTimes(1);
    expect(seqMap.get('msg-A')).toBe(1);

    // A newer message moves the chat-level entry (ordinary group traffic), and
    // setReplyMsgId deliberately leaves the previous msgId's routing entry in
    // replyContextByMessageId; evict that too, so only the in-flight marker can
    // protect the counter.
    // 日本語
    // 新しいメッセージがチャット単位のエントリを動かし（通常のグループの会話）、setReplyMsgId は意図的に前の msgId の
    // ルーティングエントリを replyContextByMessageId に残す。それも退去させ、カウンターを守れるのが送信中マーカー
    // だけになるようにする。
    setReplyMsgId(ch, 'test-chat', 'msg-C');
    (chp['deleteReplyContext'] as (c: unknown) => void).call(ch, {
      chatId: 'test-chat',
      msgId: 'msg-A',
      timestamp: Date.now(),
    });
    expect(
      (chp['replyContextByMessageId'] as Map<string, unknown>).has('msg-A'),
    ).toBe(false);

    // Expire the token: the terminal send suspends in resolveRoute →
    // fetchToken, BEFORE it reads msgSeqMap.
    // 日本語訳: トークンを期限切れにする: 最終送信は msgSeqMap を読む「前」に resolveRoute → fetchToken で一時停止する。
    let releaseToken!: () => void;
    const tokenGate = new Promise<void>((r) => {
      releaseToken = r;
    });
    chp['tokenExpiresAt'] = Date.now() - 1;
    mockFetchAccessToken.mockImplementation(async () => {
      await tokenGate;
      return { accessToken: 'test-token', expiresIn: 7200 };
    });

    onResponseChunk(ch, 'test-chat', 'tail', 's1');
    const completion = onResponseComplete(ch, 'test-chat', 'head tail', 's1');
    await drain();

    // The terminal send is suspended with no streamState entry and no
    // flushingSessions marker — only the in-flight refcount can see it.
    // 日本語訳: 最終送信は、streamState エントリも flushingSessions マーカーもない状態で一時停止している —
    // それが見えるのは送信中の参照カウント（inFlightMsgSeqSends）だけ。
    expect(mockSendQQMessage).toHaveBeenCalledTimes(1);
    expect(streamState.has('s1')).toBe(false);
    expect(flushingSessions.has('s1')).toBe(false);

    // Session death lands in that window: the guard must keep the counter so
    // the suspended send still resolves msg_seq 2, not a duplicate of (msg-A,1).
    // 日本語訳: その期間にセッション消滅が起きる: ガードはカウンターを保持し、一時停止中の送信が (msg-A,1) の
    // 重複ではなく msg_seq 2 を解決できるようにしなければならない。
    ch.onSessionDied('s1');

    releaseToken();
    await completion;
    await drain();

    const tailBody = mockSendQQMessage.mock.calls[1][3] as Record<
      string,
      unknown
    >;
    expect(tailBody['msg_id']).toBe('msg-A');
    expect(tailBody['msg_seq']).toBe(2);
  });

  // 【補足】deleteReplyContext（返信コンテキストの削除）が、保留中の残余の msg_seq カウンターを消さないことを確認。
  it("deleteReplyContext keeps a parked residual's msg_seq counter", async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const seqMap = chp['msgSeqMap'] as Map<string, number>;
    const streamState = chp['streamState'] as Map<
      string,
      { msgId?: string; buffer: string }
    >;
    const flushingSessions = chp['flushingSessions'] as Map<string, unknown>;
    const pendingStreamDelete = chp['pendingStreamDelete'] as Set<string>;

    // Turn 1's head delivers (msg-A, seq 1) and settles.
    // 日本語訳: ターン 1 のヘッドが配信して（msg-A, seq 1）決着する。
    setReplyMsgId(ch, 'test-chat', 'msg-A');
    onPromptStart(ch, 'test-chat', 's1', 'msg-A');
    onResponseChunk(ch, 'test-chat', 'T1-head ', 's1');
    vi.advanceTimersByTime(2000);
    await drain();
    expect(mockSendQQMessage).toHaveBeenCalledTimes(1);
    expect(seqMap.get('msg-A')).toBe(1);

    // The next flush suspends; a residual buffers behind it and the turn parks.
    // 日本語訳: 次のフラッシュが一時停止する。その後ろに残余がバッファされ、ターンは保留になる。
    let resolveSend!: (v: MockResponse) => void;
    const sendPromise = new Promise<MockResponse>((r) => {
      resolveSend = r;
    });
    mockSendQQMessage.mockReturnValueOnce(sendPromise);
    onResponseChunk(ch, 'test-chat', 'T1-tail ', 's1');
    vi.advanceTimersByTime(2000);
    await drain();
    expect(flushingSessions.has('s1')).toBe(true);
    onResponseChunk(ch, 'test-chat', 'T1-resid ', 's1');
    onPromptEnd(ch, 'test-chat', 's1');
    expect(pendingStreamDelete.has('s1')).toBe(true);
    expect(streamState.get('s1')!.msgId).toBe('msg-A');
    expect(streamState.get('s1')!.buffer).toBe('T1-resid ');

    // A successor turn moves the anchor; the release veto keeps the counter
    // because the parked entry still holds msg-A with a buffered residual.
    // 日本語訳: 後継ターンがアンカーを動かす。保留中のエントリがまだ msg-A をバッファ済みの残余付きで持っているので、
    // 解放の拒否がカウンターを保持する。
    setReplyMsgId(ch, 'test-chat', 'msg-B');
    onPromptStart(ch, 'test-chat', 's1', 'msg-B');
    expect(seqMap.get('msg-A')).toBe(2);

    // The sweep's exact call for the expired msg-A context: the shared
    // predicate must keep the counter while the parked residual owns it.
    // 日本語訳: 期限切れの msg-A コンテキストに対する掃除処理（sweep）の正確な呼び出し: 共有の判定関数は、
    // 保留中の残余がカウンターを所有している間はそれを保持しなければならない。
    const contexts = chp['replyContextByMessageId'] as Map<
      string,
      { chatId: string; msgId: string; timestamp: number }
    >;
    (
      chp['deleteReplyContext'] as (c: {
        chatId: string;
        msgId: string;
        timestamp: number;
      }) => void
    )(contexts.get('msg-A')!);

    // The parked residual flushes and continues at seq 3, not 1.
    // 日本語訳: 保留中の残余がフラッシュされ、1 ではなく seq 3 で続く。
    resolveSend(mockResponse(true));
    await drain();
    vi.advanceTimersByTime(6000);
    await drain();

    const residualBody = mockSendQQMessage.mock.calls[2][3] as Record<
      string,
      unknown
    >;
    expect(residualBody['msg_id']).toBe('msg-A');
    expect(residualBody['msg_seq']).toBe(3);

    // Once the parked residual has settled and the anchor has moved on, the
    // counter is no longer held by anything and must be reclaimed — the other
    // direction of the guard, so "kept while parked" cannot be confused with
    // "never reclaimed".
    // 日本語
    // 保留中の残余が決着し、アンカーが移った後は、カウンターはもう何にも保持されておらず回収されなければならない —
    // ガードの逆方向の確認。これで「保留中は保持」が「永久に回収されない」と混同されないようにする。
    expect(seqMap.has('msg-A')).toBe(false);
  });

  // 【補足】並行する送信の片方が失敗しても、もう片方が受理された seq を巻き戻さないことを確認。
  it('a failed concurrent send does not roll back a seq another send accepted', async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const seqMap = chp['msgSeqMap'] as Map<string, number>;

    setReplyMsgId(ch, 'test-chat', 'msg-A');

    // Session s2's anchored send starts first (msg-A, seq 1) and suspends.
    // 日本語訳: セッション s2 のアンカー付き送信が先に始まり（msg-A, seq 1）、一時停止する。
    onPromptStart(ch, 'test-chat', 's2', 'msg-A');
    let rejectB!: (e: unknown) => void;
    const promiseB = new Promise<MockResponse>((_res, rej) => {
      rejectB = rej;
    });
    mockSendQQMessage.mockReturnValueOnce(promiseB);
    onResponseChunk(ch, 'test-chat', 'B-text', 's2');
    vi.advanceTimersByTime(2000);
    await drain();
    expect(seqMap.get('msg-A')).toBe(1);

    // Session s1's anchored send runs under the SAME msgId and succeeds seq 2.
    // 日本語訳: セッション s1 のアンカー付き送信が「同じ」msgId で実行され、seq 2 で成功する。
    onPromptStart(ch, 'test-chat', 's1', 'msg-A');
    mockSendQQMessage.mockResolvedValueOnce(mockResponse(true));
    onResponseChunk(ch, 'test-chat', 'A-text', 's1');
    vi.advanceTimersByTime(2000);
    await drain();
    expect(seqMap.get('msg-A')).toBe(2);
    const aBody = sentBodies().at(-1)!;
    expect(aBody['msg_id']).toBe('msg-A');
    expect(aBody['msg_seq']).toBe(2);

    // s2's suspended send now fails: the rollback must not forget s1's
    // accepted seq 2 while s1's anchor is still live.
    // 日本語訳: ここで s2 の一時停止中の送信が失敗する: s1 のアンカーがまだ生きている間は、巻き戻し（rollback）が
    // s1 の受理済み seq 2 を忘れてはならない。
    rejectB(new Error('network down'));
    await drain();

    // Clear s2's retry timer so the next advanceTimersByTime does not replay it.
    // 日本語訳: 次の advanceTimersByTime で再実行されないよう、s2 のリトライタイマーをクリアする。
    const s2state = (chp['streamState'] as Map<string, { timer: unknown }>).get(
      's2',
    );
    if (s2state?.timer) {
      clearTimeout(s2state.timer as ReturnType<typeof setTimeout>);
      (s2state as { timer: unknown }).timer = null;
    }

    // The counter must still reflect the accepted seq 2.
    // 日本語訳: カウンターは受理済みの seq 2 をまだ反映していなければならない。
    expect(seqMap.get('msg-A')).toBe(2);

    // The next two sends continue at 3 and 4; a replay of 1 and 2 would
    // duplicate an accepted (msg_id, msg_seq) pair that QQ dedupes and drops.
    // 日本語訳: 次の 2 回の送信は 3 と 4 で続く。1 と 2 を再実行すると、受理済みの (msg_id, msg_seq) の組と重複し、
    // QQ に重複排除されて捨てられる。
    onResponseChunk(ch, 'test-chat', 'C-text', 's1');
    vi.advanceTimersByTime(2000);
    await drain();
    onResponseChunk(ch, 'test-chat', 'D-text', 's1');
    vi.advanceTimersByTime(2000);
    await drain();
    const replayed = sentBodies()
      .filter((b) => b['msg_id'] === 'msg-A')
      .map((b) => b['msg_seq']);
    expect(replayed).toEqual([1, 2, 3, 4]);
  });

  // 【補足】キャンセルされたスタッシュの再送が、リトライのバックオフ中や TTL 掃除（sweep）をまたいでも
  // msg_seq カウンターを保持し続けることを確認。
  it('holds a cancelled-stash msg_seq counter across its retry backoff and a TTL sweep', async () => {
    // Unlimited retries keep the cancelled-stash delivery in its loop long
    // enough for a sweep tick to land inside a 2s/4s backoff window — the
    // window the in-flight registration must cover.
    // 日本語
    // リトライ無制限にすると、キャンセルされたスタッシュの配信がループに長く留まるので、掃除のティックが
    // 2 秒 / 4 秒のバックオフ期間の中に入る — 送信中の登録がカバーしなければならない期間。
    const ch = makeChannel({ maxFlushRetries: 0 });
    const chp = ch as unknown as Record<string, unknown>;
    const msgSeqMap = chp['msgSeqMap'] as Map<string, number>;
    const sessionAnchors = chp['sessionReplyMsgId'] as Map<
      string,
      { msgId: string; timestamp: number }
    >;
    setReplyMsgId(ch, 'test-chat', 'msg-A');
    onPromptStart(ch, 'test-chat', 's1', 'msg-A');
    onResponseChunk(ch, 'test-chat', 'part-1 ', 's1');
    await vi.advanceTimersByTimeAsync(2100);
    await drain();
    expect(msgSeqMap.get('msg-A')).toBe(1);

    // Age every naming entry past the TTL so one sweep tick can evict the last
    // holder while the cancelled stash is still being retried.
    // 日本語訳: 名前を参照しているすべてのエントリを TTL 超えまで古くし、キャンセルされたスタッシュがまだ再試行中の間に
    // 1 回の掃除ティックが最後の保持者を退去させられるようにする。
    const stale = Date.now() - 300_001;
    sessionAnchors.set('s1', { msgId: 'msg-A', timestamp: stale });
    (
      chp['replyMsgId'] as Map<string, { msgId: string; timestamp: number }>
    ).set('test-chat', { msgId: 'msg-A', timestamp: stale });
    const contexts = chp['replyContextByMessageId'] as Map<
      string,
      { chatId: string; msgId: string; timestamp: number }
    >;
    const context = contexts.get('msg-A');
    expect(context).toBeDefined();
    context!.timestamp = stale;

    mockSendQQMessage.mockRejectedValue(new Error('transient'));
    const delivery = (
      ch as unknown as {
        deliverCancelledStash: (
          c: string,
          s: string,
          t: string,
          a?: string | null,
          ts?: number,
        ) => Promise<void>;
      }
    ).deliverCancelledStash(
      'test-chat',
      's1',
      'STASHED-HEAD',
      'msg-A',
      // The caller asserts this anchor is still live (the read site expires it
      // against this capture time); the aged session entry above only drives
      // the TTL sweep this test exercises.
      // 日本語
      // 呼び出し側はこのアンカーがまだ生きていると主張している（読み取り箇所はこの取り込み時刻を基準に失効させる）。
      // 上で古くしたセッションエントリは、このテストが実行する TTL 掃除を動かすためだけのもの。
      Date.now(),
    );
    await drain();

    // One sweep tick lands inside a backoff sleep, where no send is awaiting
    // but the pending attempt still needs its counter.
    // 日本語訳: 1 回の掃除ティックがバックオフの待機中に入る。そこでは await 中の送信はないが、保留中の試行は
    // まだカウンターを必要としている。
    (chp['startReplyMsgIdCleanup'] as () => void).call(ch);
    await vi.advanceTimersByTimeAsync(61_000);
    await drain();
    expect(msgSeqMap.has('msg-A')).toBe(true);
    // Prove the tick actually evicted the naming entries: the seeded ages are
    // hardcoded mirrors of REPLY_MSG_ID_TTL_MS and the 60s interval, so if
    // either drifts the test would otherwise pass vacuously (nothing evicted,
    // nothing to protect) instead of exercising the in-flight registration.
    // 日本語
    // 掃除ティックが実際に名前の参照エントリを退去させたことを証明する: 事前に設定した経過時間は
    // REPLY_MSG_ID_TTL_MS と 60 秒間隔をハードコードで写したものなので、どちらかがずれると、このテストは
    // 送信中の登録を実行する代わりに空振りで通ってしまう（何も退去されず、守るべきものもない）。
    expect(sessionAnchors.has('s1')).toBe(false);
    expect(contexts.has('msg-A')).toBe(false);
    expect((chp['replyMsgId'] as Map<string, unknown>).has('test-chat')).toBe(
      false,
    );

    // The retry then succeeds and continues the counter instead of restarting
    // at 1, which QQ would dedupe against the accepted (msg-A, 1).
    // 日本語訳: その後再試行は成功し、1 からやり直すのではなくカウンターを続ける。1 だと QQ は受理済みの (msg-A, 1) と
    // 重複とみなして捨ててしまう。
    mockSendQQMessage.mockResolvedValue(mockResponse(true));
    await vi.advanceTimersByTimeAsync(5_000);
    await delivery;
    const stashAttempts = sentBodies().filter((b) =>
      String(
        (b['markdown'] as { content?: string } | undefined)?.content ?? '',
      ).includes('STASHED-HEAD'),
    );
    expect(stashAttempts.length).toBeGreaterThan(1);
    expect(stashAttempts.at(-1)!['msg_seq']).toBe(2);
  });
});

// 【補足】過去に検証済みの修正（Fix 1〜4）が退行しないよう固定するテスト群。
describe('verified fix regressions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSendQQMessage.mockResolvedValue(mockResponse(true));
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // 【補足】アンカー付きの最終セグメントにも [送信者 · タスク] ラベルが残ることを確認（Fix 1）。
  it('keeps the [sender · task] label on the anchored final segment (Fix 1)', async () => {
    const ch = makeChannel();

    // The labeled chunk is flushed by the idle timer and its state entry is
    // torn down; the later residual creates a fresh entry with no label of
    // its own, so the label can only come from the completion segment.
    // 日本語
    // ラベル付きのチャンクはアイドルタイマーでフラッシュされ、その状態エントリは破棄される。後の残余はラベルを
    // 持たない新しいエントリを作るので、ラベルは完了セグメントからしか得られない。
    onPromptStart(ch, 'test-chat', 'sess-A', 'msg-A');
    onResponseChunk(
      ch,
      'test-chat',
      'part-1 ',
      'sess-A',
      undefined,
      '[Alice · fix]',
    );
    vi.advanceTimersByTime(2000);
    await drain();
    expect(mockSendQQMessage).toHaveBeenCalledTimes(1);

    onResponseChunk(ch, 'test-chat', 'part-2', 'sess-A');
    await (
      ch as unknown as {
        onResponseComplete: (
          c: string,
          f: string,
          s: string,
          seg?: { sourceLabel?: string },
        ) => Promise<void>;
      }
    ).onResponseComplete('test-chat', 'ignored', 'sess-A', {
      sourceLabel: '[Alice · fix]',
    });

    expect(mockSendQQMessage).toHaveBeenCalledTimes(2);
    const body = mockSendQQMessage.mock.calls[1][3] as {
      markdown: { content: string };
      msg_id?: string;
    };
    expect(body.markdown.content.startsWith('\\[Alice · fix\\]\n')).toBe(true);
    // The anchored final segment stayed under the session's own msg_id.
    // 日本語訳: アンカー付きの最終セグメントはセッション自身の msg_id のままだった。
    expect(body.msg_id).toBe('msg-A');
  });

  // 【補足】ターン実行中のフラッシュの恒久失敗では、msg_seq カウンターが保持されることを確認（Fix 2）。
  it('a permanent flush failure while the turn is live keeps the msg_seq counter (Fix 2)', async () => {
    const ch = makeChannel();
    mockSendQQMessage
      .mockResolvedValueOnce(mockResponse(true))
      .mockRejectedValueOnce(
        new DeliveryError('FALLBACK_FAILED', 'permanent failure'),
      )
      .mockResolvedValueOnce(mockResponse(true));

    const chp = ch as unknown as Record<string, unknown>;
    const seqMap = chp['msgSeqMap'] as Map<string, number>;
    const sessionAnchors = chp['sessionReplyMsgId'] as Map<
      string,
      { msgId: string; timestamp: number }
    >;

    // Flush 1 succeeds under msg-A (seq counter 1), then a concurrent message
    // moves the chat-level entry on to msg-B.
    // 日本語訳: フラッシュ 1 が msg-A の下で成功し（seq カウンター 1）、その後並行メッセージがチャット単位の
    // エントリを msg-B に移す。
    onPromptStart(ch, 'test-chat', 'sess-A', 'msg-A');
    onResponseChunk(ch, 'test-chat', 'part-1 ', 'sess-A');
    vi.advanceTimersByTime(2000);
    await drain();
    expect(seqMap.get('msg-A')).toBe(1);
    setReplyMsgId(ch, 'test-chat', 'msg-B');

    // Flush 2 fails permanently while the turn is still live. The anchor must
    // survive so the counter is not cascaded away.
    // 日本語訳: ターンがまだ生きている間にフラッシュ 2 が恒久的に失敗する。カウンターが連鎖削除されないよう、
    // アンカーは生き残らなければならない。
    onResponseChunk(ch, 'test-chat', 'will-fail', 'sess-A');
    vi.advanceTimersByTime(2000);
    await drain();
    expect(sessionAnchors.has('sess-A')).toBe(true);
    expect(seqMap.get('msg-A')).toBe(1);

    // Flush 3 continues the counter: (msg-A, 2), not a deduped (msg-A, 1).
    // 日本語訳: フラッシュ 3 はカウンターを続ける: (msg-A, 2)。重複排除される (msg-A, 1) ではない。
    onResponseChunk(ch, 'test-chat', 'next', 'sess-A');
    vi.advanceTimersByTime(2000);
    await drain();

    expect(mockSendQQMessage).toHaveBeenCalledTimes(3);
    const body = mockSendQQMessage.mock.calls[2][3] as Record<string, unknown>;
    expect(body['msg_id']).toBe('msg-A');
    expect(body['msg_seq']).toBe(2);
  });

  // 【補足】通常の完了経路が保留中のセッションを引き継いでも、次のターンの返信を重複送信しないことを確認（Fix 4）。
  it('a parked session taken over by the normal completion path does not duplicate the next turn (Fix 4)', async () => {
    const ch = makeChannel();
    let resolveSend: (v: MockResponse) => void;
    const sendPromise = new Promise<MockResponse>((r) => {
      resolveSend = r;
    });
    mockSendQQMessage.mockReturnValue(sendPromise);

    const chp = ch as unknown as Record<string, unknown>;
    const pendingStreamDelete = chp['pendingStreamDelete'] as Set<string>;

    // Turn 1: the first flush is in flight when onResponseComplete parks the
    // session for the deferred teardown.
    // 日本語訳: ターン 1: 最初のフラッシュが送信中に onResponseComplete が来て、延期された後始末のために
    // セッションを保留にする。
    onPromptStart(ch, 'test-chat', 'sess-A', 'msg-A');
    onResponseChunk(ch, 'test-chat', 'head', 'sess-A');
    vi.advanceTimersByTime(2000);
    await drain();
    await onResponseComplete(ch, 'test-chat', 'head tail', 'sess-A');
    expect(pendingStreamDelete.has('sess-A')).toBe(true);

    // A residual arrives behind the in-flight send, so the settle re-arms the
    // park and reschedules the flush. Invalidating the scheduled retry's
    // reconnect generation makes idleFlush take the parked-residual re-arm
    // branch (not the discard branch), so the park flag and the residual entry
    // survive for the completion path below to take over — the state this test
    // exercises.
    // 日本語
    // 送信中の送信の後ろに残余が届くので、決着時に保留が再設定され、フラッシュが再スケジュールされる。
    // スケジュール済みリトライの再接続世代を無効にすると、idleFlush は（破棄分岐ではなく）保留中の残余を再設定する
    // 分岐を通るので、保留フラグと残余エントリは下の完了経路が引き継ぐまで生き残る — それがこのテストで扱う状態。
    onResponseChunk(ch, 'test-chat', 'tail', 'sess-A');
    resolveSend!(mockResponse(true));
    await drain();
    chp['_reconnectId'] = (chp['_reconnectId'] as number) + 1;
    vi.advanceTimersByTime(2000);
    await drain();
    expect(pendingStreamDelete.has('sess-A')).toBe(true);
    expect(streamState(ch).get('sess-A')!.buffer).toBe('tail');

    // The normal completion path takes over the parked residual and delivers
    // it itself — and must clear the park flag along with the entry.
    // 日本語訳: 通常の完了経路が保留中の残余を引き継いで自分で配信する — そしてエントリと一緒に保留フラグも
    // クリアしなければならない。
    await onResponseComplete(ch, 'test-chat', 'head tail', 'sess-A');
    expect(pendingStreamDelete.has('sess-A')).toBe(false);

    // Turn 2: its idle flush delivers its text once; the completion must not
    // deliver it a second time (a stale park made that flush's settle clear
    // flushedSessions mid-turn, so onResponseComplete re-sent the text).
    // 日本語
    // ターン 2: そのアイドルフラッシュがテキストを 1 回配信する。完了処理はそれを 2 回目に配信してはならない
    // （古い保留があると、そのフラッシュの決着がターン途中で flushedSessions をクリアしてしまい、
    // onResponseComplete がテキストを再送していた）。
    onPromptStart(ch, 'test-chat', 'sess-A', 'msg-B');
    onResponseChunk(ch, 'test-chat', 'turn2', 'sess-A');
    vi.advanceTimersByTime(2000);
    await drain();
    await onResponseComplete(ch, 'test-chat', 'turn2', 'sess-A');

    const delivered = mockSendQQMessage.mock.calls
      .map(
        (c) =>
          (c[3] as Record<string, unknown>)['markdown'] as {
            content: string;
          },
      )
      .filter((m) => m.content === 'turn2');
    expect(delivered).toHaveLength(1);
  });

  // 【補足】ターン途中の応答境界が、ターン終了用の後始末を設定しないことを確認（Fix 3）。
  it('a mid-turn response boundary does not arm the turn-ending teardown (Fix 3)', async () => {
    const ch = makeChannel();
    let resolveSend: (v: MockResponse) => void;
    const sendPromise = new Promise<MockResponse>((r) => {
      resolveSend = r;
    });
    mockSendQQMessage.mockReturnValue(sendPromise);

    const chp = ch as unknown as Record<string, unknown>;
    const pendingStreamDelete = chp['pendingStreamDelete'] as Set<string>;

    // part1 is in flight when part2 buffers behind it.
    // 日本語訳: part2 が後ろにバッファされるとき、part1 は送信中。
    onPromptStart(ch, 'test-chat', 'sess-A', 'msg-A');
    onResponseChunk(ch, 'test-chat', 'part1 ', 'sess-A');
    vi.advanceTimersByTime(2000);
    await drain();
    onResponseChunk(ch, 'test-chat', 'part2', 'sess-A');

    // A mid-turn boundary (tool call / plan update) must not park the session
    // for teardown; it hands the residual to the idle timer instead.
    // 日本語訳: ターン途中の境界（ツール呼び出し / プラン更新）はセッションを後始末のために保留にしてはならない。
    // 代わりに残余をアイドルタイマーに引き渡す。
    onResponseBoundary(ch, 'test-chat', 'sess-A');
    expect(pendingStreamDelete.has('sess-A')).toBe(false);

    resolveSend!(mockResponse(true));
    await drain();
    vi.advanceTimersByTime(2000);
    await drain();

    // The post-boundary segment went out exactly once, and completing the
    // turn does not re-send it.
    // 日本語訳: 境界後のセグメントはちょうど 1 回送信され、ターンを完了しても再送されない。
    await onResponseComplete(ch, 'test-chat', 'part2', 'sess-A');

    const delivered = mockSendQQMessage.mock.calls
      .map(
        (c) =>
          (c[3] as Record<string, unknown>)['markdown'] as {
            content: string;
          },
      )
      .filter((m) => m.content === 'part2');
    expect(delivered).toHaveLength(1);
  });
});

// ════════════════════════════════════════════════════════════════
// Stash ownership + flush-marker ownership regressions
// ════════════════════════════════════════════════════════════════
// 日本語訳: スタッシュの所有権 + フラッシュマーカーの所有権に関する退行テスト
// 【補足】ここから下は、streamOrphanBuffer（スタッシュ）と封印済みヘッド（sealedPre / pre）、フラッシュマーカーの
// 所有権をめぐる競合を扱う。用語: スタッシュ = 前ターンのチェーンがエントリを使用中に届いたチャンクの退避先、
// 封印（seal）= 応答境界の時点でスタッシュの先頭部分を pre として確定させること、ヘッド = 返信の先頭部分。

// 【補足】QQChannel の onPromptEnd（ChannelBase がプロンプト処理の finally で呼ぶフック）を直接呼ぶラッパー。
function onPromptEnd(ch: QQChannelClass, chatId: string, sessionId: string) {
  (
    ch as unknown as { onPromptEnd: (c: string, s: string) => void }
  ).onPromptEnd(chatId, sessionId);
}

/** Raw `markdown.content` of every send, in call order. （各送信の生の `markdown.content` を呼び出し順に並べたもの） */
function sentContents(): string[] {
  return mockSendQQMessage.mock.calls.map((c) => {
    const body = c[3] as Record<string, unknown> | undefined;
    const markdown = body?.['markdown'] as { content?: string } | undefined;
    return markdown?.content ?? '';
  });
}

/** Raw request body of every send, in call order. （各送信の生のリクエスト本文を呼び出し順に並べたもの） */
function sentBodies(): Array<Record<string, unknown>> {
  return mockSendQQMessage.mock.calls.map(
    (c) => c[3] as Record<string, unknown>,
  );
}

/**
 * Drive a session to the state where a live turn's reply HEAD sits in the
 * orphan side buffer: turn 1's tail send is suspended, turn 1 is parked for
 * teardown, turn 2 starts and its first chunk is diverted to the side buffer,
 * then turn 1's chain settles and frees the shared streamState entry.
 *
 * 日本語
 * 実行中のターンの返信ヘッドが孤立サイドバッファにある状態までセッションを進める: ターン 1 の末尾の送信が一時停止し、
 * ターン 1 が後始末のために保留され、ターン 2 が始まってその最初のチャンクがサイドバッファへ迂回され、
 * その後ターン 1 のチェーンが決着して共有の streamState エントリを解放する。
 */
async function reachStashedOrphan(ch: QQChannelClass) {
  const chp = ch as unknown as Record<string, unknown>;
  const pendingStreamDelete = chp['pendingStreamDelete'] as Set<string>;
  const orphanBuffer = chp['streamOrphanBuffer'] as Map<
    string,
    { turn: number; text: string; pre?: string }
  >;

  setReplyMsgId(ch, 'test-chat', 'msg-A');
  onPromptStart(ch, 'test-chat', 's1', 'msg-A');
  onResponseChunk(ch, 'test-chat', 'T1-head ', 's1');
  vi.advanceTimersByTime(2000);
  await drain();
  expect(mockSendQQMessage).toHaveBeenCalledTimes(1);

  // Turn 1's tail send suspends; a residual buffers behind it.
  // 日本語訳: ターン 1 の末尾の送信が一時停止し、その後ろに残余がバッファされる。
  let resolveSend!: (v: MockResponse) => void;
  const sendPromise = new Promise<MockResponse>((r) => {
    resolveSend = r;
  });
  mockSendQQMessage.mockReturnValue(sendPromise);
  onResponseChunk(ch, 'test-chat', 'T1-tail ', 's1');
  vi.advanceTimersByTime(2000);
  await drain();
  onResponseChunk(ch, 'test-chat', 'T1-resid ', 's1');
  onPromptEnd(ch, 'test-chat', 's1');
  expect(pendingStreamDelete.has('s1')).toBe(true);

  // Turn 2 starts; the parked entry still owns the session, so its first
  // chunk is diverted to the side buffer under turn 2's ownership.
  // 日本語訳: ターン 2 が始まる。保留中のエントリがまだセッションを所有しているので、最初のチャンクは
  // ターン 2 の所有としてサイドバッファへ迂回される。
  setReplyMsgId(ch, 'test-chat', 'msg-B');
  onPromptStart(ch, 'test-chat', 's1', 'msg-B');
  onResponseChunk(ch, 'test-chat', 'T2-HEAD ', 's1');
  expect(orphanBuffer.get('s1')).toEqual({
    turn: 2,
    text: 'T2-HEAD ',
  });

  // Turn 1 settles: its residual goes out and the chain frees the entry,
  // leaving only turn 2's stashed head.
  // 日本語訳: ターン 1 が決着する: その残余が送られ、チェーンがエントリを解放し、ターン 2 のスタッシュ済みヘッドだけが残る。
  resolveSend(mockResponse(true));
  await vi.advanceTimersByTimeAsync(20_000);
  await drain();
  expect(pendingStreamDelete.has('s1')).toBe(false);
  expect(streamState(ch).has('s1')).toBe(false);

  return { chp, pendingStreamDelete, orphanBuffer };
}

/**
 * Drive a session to the stale-completion state: turn 1's tail send is
 * suspended and turn 1 is parked for teardown, turn 2 starts and its first
 * chunk is diverted to the side buffer, and turn 1's chain is still live so
 * streamState still holds turn 1's entry (the stale branch's precondition).
 *
 * 日本語
 * 古い完了（stale-completion）状態までセッションを進める: ターン 1 の末尾の送信が一時停止し、ターン 1 が
 * 後始末のために保留され、ターン 2 が始まってその最初のチャンクがサイドバッファへ迂回され、ターン 1 のチェーンは
 * まだ生きているので streamState はまだターン 1 のエントリを持っている（古い分岐の前提条件）。
 * 【補足】reachStashedOrphan との違い: こちらはターン 1 の送信を決着させず、resolveSend / rejectSend を返して
 * テスト側で成功・失敗を選べるようにしている。
 */
async function reachStaleStash(ch: QQChannelClass) {
  const chp = ch as unknown as Record<string, unknown>;
  const orphanBuffer = chp['streamOrphanBuffer'] as Map<
    string,
    { turn: number; text: string; pre?: string }
  >;
  let resolveSend!: (v: MockResponse) => void;
  let rejectSend!: (e: unknown) => void;
  const sendPromise = new Promise<MockResponse>((res, rej) => {
    resolveSend = res;
    rejectSend = rej;
  });

  setReplyMsgId(ch, 'test-chat', 'msg-A');
  onPromptStart(ch, 'test-chat', 's1', 'msg-A');
  onResponseChunk(ch, 'test-chat', 'T1-head ', 's1');
  vi.advanceTimersByTime(2000);
  await drain();

  mockSendQQMessage.mockReturnValueOnce(sendPromise);
  onResponseChunk(ch, 'test-chat', 'T1-tail ', 's1');
  vi.advanceTimersByTime(2000);
  await drain();
  onResponseChunk(ch, 'test-chat', 'T1-resid ', 's1');
  onPromptEnd(ch, 'test-chat', 's1');

  setReplyMsgId(ch, 'test-chat', 'msg-B');
  onPromptStart(ch, 'test-chat', 's1', 'msg-B');
  onResponseChunk(ch, 'test-chat', 'T2-HEAD ', 's1');
  expect(orphanBuffer.get('s1')).toEqual({
    turn: 2,
    text: 'T2-HEAD ',
  });

  return { chp, resolveSend, rejectSend, orphanBuffer };
}

// 【補足】スタッシュ（streamOrphanBuffer）の所有権に関する退行テスト。どのターンのテキストかを正しく判定し、
// 実行中ターンのヘッドは必ず 1 回だけ配信し、置き換え済みターンの残り物は捨てる、という規則を検証する。
describe('stash ownership regressions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSendQQMessage.mockResolvedValue(mockResponse(true));
    responseSourceLabelRef.current = undefined;
    vi.useFakeTimers();
  });

  afterEach(() => {
    responseSourceLabelRef.current = undefined;
    vi.useRealTimers();
  });

  // 【補足】ターン途中の境界が、実行中ターンのスタッシュ済みヘッドを捨てない（封印する）ことを確認。
  it("a mid-turn boundary keeps a live turn's stashed head", async () => {
    const ch = makeChannel();
    const { orphanBuffer } = await reachStashedOrphan(ch);
    expect(orphanBuffer.get('s1')).toEqual({
      turn: 2,
      text: 'T2-HEAD ',
    });

    onResponseBoundary(ch, 'test-chat', 's1');
    // Preserved, and now sealed as the pre-boundary portion: the bridge's
    // collection was cleared, so the head can only come from the stash.
    // 日本語訳: 保持され、さらに境界前の部分として封印された: ブリッジの収集はクリアされたので、
    // ヘッドはスタッシュからしか得られない。
    expect(orphanBuffer.get('s1')).toEqual({
      turn: 2,
      text: 'T2-HEAD ',
      pre: 'T2-HEAD ',
    });

    onResponseChunk(ch, 'test-chat', 'T2-TAIL', 's1');
    vi.advanceTimersByTime(2000);
    await drain();

    expect(sentContents()).toContain('T2-HEAD T2-TAIL');
  });

  // 【補足】キャンセルされたターンでも、onPromptEnd でスタッシュ済みヘッドが配信されることを確認。
  it('a cancelled turn still delivers its stashed head at onPromptEnd', async () => {
    const ch = makeChannel();
    const { orphanBuffer, pendingStreamDelete } = await reachStashedOrphan(ch);
    expect(orphanBuffer.get('s1')).toEqual({
      turn: 2,
      text: 'T2-HEAD ',
    });
    const before = mockSendQQMessage.mock.calls.length;

    // ChannelBase skips onResponseComplete on cancel, so onPromptEnd is the
    // only teardown — it must deliver the stashed head, not delete it.
    // 日本語訳: キャンセル時 ChannelBase は onResponseComplete をスキップするので、後始末は onPromptEnd だけ —
    // それはスタッシュ済みヘッドを削除せずに配信しなければならない。
    onPromptEnd(ch, 'test-chat', 's1');
    expect(orphanBuffer.has('s1')).toBe(false);
    expect(pendingStreamDelete.has('s1')).toBe(true);
    vi.advanceTimersByTime(2000);
    await drain();

    expect(mockSendQQMessage.mock.calls.length).toBe(before + 1);
    expect(sentContents().at(-1)).toBe('T2-HEAD ');
  });

  // 【補足】fullText に既にヘッドが含まれている場合、実行中ターンのスタッシュ済みヘッドを重複して前置しないことを確認。
  it("does not duplicate the live turn's stashed head when fullText already has it", async () => {
    const ch = makeChannel();
    const { resolveSend } = await reachStaleStash(ch);

    // The bridge accumulates every textChunk and only a responseBoundary
    // clears that collection, so a stash taken after the last boundary is
    // already part of fullText. Prepending it here would send the head twice.
    // 日本語
    // ブリッジはすべての textChunk を蓄積し、その収集をクリアするのは responseBoundary だけなので、最後の境界の後に
    // 取られたスタッシュは既に fullText の一部。ここで前置するとヘッドが 2 回送られる。
    await onResponseComplete(ch, 'test-chat', 'T2-HEAD T2-REST', 's1');

    const contents = sentContents();
    expect(contents.filter((c) => c === 'T2-HEAD T2-REST')).toHaveLength(1);
    expect(contents.some((c) => c.includes('T2-HEAD T2-HEAD'))).toBe(false);

    resolveSend(mockResponse(true));
    await drain();
  });

  // 【補足】応答境界が fullText をクリアした場合は、スタッシュ済みヘッドを前置することを確認。
  it('prepends the stashed head when a response boundary cleared fullText', async () => {
    const ch = makeChannel();
    const { resolveSend, orphanBuffer } = await reachStaleStash(ch);

    onResponseBoundary(ch, 'test-chat', 's1');
    expect(orphanBuffer.get('s1')!.pre).toBe('T2-HEAD ');

    // The boundary cleared the bridge's collection: production's fullText
    // carries only the post-boundary text, so the head must come from the
    // stash.
    // 日本語訳: 境界がブリッジの収集をクリアした: 本番の fullText は境界後のテキストしか持たないので、
    // ヘッドはスタッシュから得なければならない。
    await onResponseComplete(ch, 'test-chat', 'T2-REST', 's1');
    expect(sentContents()).toContain('T2-HEAD T2-REST');

    resolveSend(mockResponse(true));
    await drain();
  });

  // 【補足】スタッシュが境界をまたぐとき、境界後のテキストを重複させないことを確認。
  it('does not duplicate post-boundary text when the stash spans a boundary', async () => {
    const ch = makeChannel();
    const { resolveSend, orphanBuffer } = await reachStaleStash(ch);
    // Turn 1's chain is still parked, so turn 2's first chunk is stashed in
    // the side buffer under turn 2's ownership.
    // 日本語訳: ターン 1 のチェーンはまだ保留中なので、ターン 2 の最初のチャンクはターン 2 の所有として
    // サイドバッファにスタッシュされる。
    expect(orphanBuffer.get('s1')).toEqual({ turn: 2, text: 'T2-HEAD ' });

    onResponseBoundary(ch, 'test-chat', 's1');
    // The boundary seals the head as the pre-boundary portion — the only text
    // the bridge's cleared collection will no longer re-deliver.
    // 日本語訳: 境界がヘッドを境界前の部分として封印する — クリアされたブリッジの収集が二度と再配信しない唯一のテキスト。
    onResponseChunk(ch, 'test-chat', 'T2-POST', 's1');
    // The post-boundary chunk lands in the SAME entry (the parked chain still
    // owns the streamState slot), but it is already part of fullText.
    // 日本語訳: 境界後のチャンクは「同じ」エントリに入る（保留中のチェーンがまだ streamState のスロットを所有している）が、
    // それは既に fullText の一部。
    expect(orphanBuffer.get('s1')).toEqual({
      turn: 2,
      text: 'T2-HEAD T2-POST',
      pre: 'T2-HEAD ',
    });

    // Production-shaped completion: fullText carries only the post-boundary
    // text, so the head comes from the sealed portion while the tail is
    // already in fullText and must not be prepended a second time.
    // 日本語訳: 本番と同じ形の完了: fullText は境界後のテキストしか持たないので、ヘッドは封印部分から得て、
    // 末尾は既に fullText にあるので 2 回目の前置をしてはならない。
    await onResponseComplete(ch, 'test-chat', 'T2-POST', 's1');

    const contents = sentContents();
    expect(contents.filter((c) => c === 'T2-HEAD T2-POST')).toHaveLength(1);
    expect(contents.some((c) => c.includes('T2-POSTT2-POST'))).toBe(false);

    resolveSend(mockResponse(true));
    await drain();
  });

  // 【補足】通常の完了経路では、スタッシュを前置せずに消費することを確認（fullText に既に含まれるため）。
  it('consumes the stash without prepending on the normal completion path', async () => {
    const ch = makeChannel();
    const { rejectSend } = await reachStaleStash(ch);
    const chp = ch as unknown as Record<string, unknown>;
    const pendingStreamDelete = chp['pendingStreamDelete'] as Set<string>;

    // Turn 1's parked send fails permanently: the entry and its park are
    // dropped while turn 2's head stays in the side buffer, so completion
    // falls through to the normal path with fullText as the turn's text.
    // 日本語
    // ターン 1 の保留中の送信が恒久的に失敗する: エントリとその保留は破棄され、ターン 2 のヘッドはサイドバッファに
    // 残るので、完了処理は fullText をそのターンのテキストとして通常経路にフォールスルーする。
    rejectSend(new DeliveryError('FALLBACK_FAILED', 'permanent failure'));
    await drain();
    expect(streamState(ch).has('s1')).toBe(false);
    expect(pendingStreamDelete.has('s1')).toBe(false);

    await onResponseComplete(ch, 'test-chat', 'T2-HEAD T2-REST', 's1');

    const contents = sentContents();
    expect(contents.filter((c) => c === 'T2-HEAD T2-REST')).toHaveLength(1);
    expect(contents.some((c) => c.includes('T2-HEAD T2-HEAD'))).toBe(false);
  });

  // 【補足】境界が fullText をクリアしていれば、通常の完了経路でもスタッシュを前置することを確認。
  it('prepends the stash on the normal completion path when a boundary cleared fullText', async () => {
    const ch = makeChannel();
    const { rejectSend } = await reachStaleStash(ch);

    onResponseBoundary(ch, 'test-chat', 's1');
    rejectSend(new DeliveryError('FALLBACK_FAILED', 'permanent failure'));
    await drain();

    await onResponseComplete(ch, 'test-chat', 'T2-REST', 's1');
    expect(sentContents()).toContain('T2-HEAD T2-REST');
  });

  // 【補足】取り出したスタッシュの送信が恒久失敗したとき、封印済みヘッドが再スタッシュされることを確認。
  it('re-stashes the sealed head when the drained stash send fails permanently', async () => {
    const ch = makeChannel();
    const { orphanBuffer } = await reachStashedOrphan(ch);

    // Seal the head at a response boundary: the bridge cleared its collection,
    // so this sealed portion has no other copy.
    // 日本語訳: 応答境界でヘッドを封印する: ブリッジは収集をクリアしたので、この封印部分には他にコピーがない。
    onResponseBoundary(ch, 'test-chat', 's1');
    expect(orphanBuffer.get('s1')!.pre).toBe('T2-HEAD ');

    // The next chunk drains the stash into a fresh entry; that drained send
    // fails permanently, so the buffer (and the sealed head in it) is dropped.
    // 日本語訳: 次のチャンクがスタッシュを新しいエントリへ取り出す。その取り出した送信は恒久的に失敗するので、
    // バッファ（とその中の封印済みヘッド）は破棄される。
    mockSendQQMessage.mockRejectedValueOnce(
      new DeliveryError('FALLBACK_FAILED', 'permanent failure'),
    );
    onResponseChunk(ch, 'test-chat', 'T2-REST', 's1');
    vi.advanceTimersByTime(2000);
    await drain();
    expect(streamState(ch).has('s1')).toBe(false);
    // The failed attempt itself already carries the drained text, so only a
    // send issued AFTER it can prove the sealed head was recovered.
    // 日本語訳: 失敗した試行自体が取り出したテキストを運んでいるので、封印済みヘッドが回復されたことを証明できるのは
    // その「後」に発行された送信だけ。
    const failedAttempts = mockSendQQMessage.mock.calls.length;

    // Completion must still recover the sealed head from the re-stash.
    // 日本語訳: 完了処理はそれでも再スタッシュから封印済みヘッドを回復しなければならない。
    await onResponseComplete(ch, 'test-chat', 'T2-REST', 's1');
    expect(sentContents().slice(failedAttempts)).toContain('T2-HEAD T2-REST');
  });

  // 【補足】取り出した送信が恒久失敗したとき、封印済みヘッドが後継のスタッシュに統合されることを確認（A2-1）。
  it('merges the sealed head into a successor stash when the drained send fails permanently (A2-1)', async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const orphanBuffer = chp['streamOrphanBuffer'] as Map<
      string,
      { turn: number; text: string; pre?: string }
    >;
    const pendingStreamDelete = chp['pendingStreamDelete'] as Set<string>;
    const { resolveSend } = await reachStaleStash(ch);

    // Turn 1's chain settles and frees the entry; turn 2's stash remains.
    // 日本語訳: ターン 1 のチェーンが決着してエントリを解放する。ターン 2 のスタッシュは残る。
    resolveSend(mockResponse(true));
    await vi.advanceTimersByTimeAsync(20_000);
    await drain();
    expect(streamState(ch).has('s1')).toBe(false);
    expect(orphanBuffer.get('s1')).toEqual({ turn: 2, text: 'T2-HEAD ' });

    // Seal turn 2's head at a boundary, then drain it into a fresh entry.
    // 日本語訳: ターン 2 のヘッドを境界で封印し、それを新しいエントリへ取り出す。
    onResponseBoundary(ch, 'test-chat', 's1');
    expect(orphanBuffer.get('s1')!.pre).toBe('T2-HEAD ');
    let rejectDrain!: (e: unknown) => void;
    const drainPromise = new Promise<MockResponse>((_r, rej) => {
      rejectDrain = rej;
    });
    mockSendQQMessage.mockReturnValueOnce(drainPromise);
    onResponseChunk(ch, 'test-chat', 'T2-REST', 's1');
    vi.advanceTimersByTime(2000);
    await drain();
    const drainedState = (
      chp['streamState'] as Map<string, { sealedPre?: string }>
    ).get('s1')!;
    expect(drainedState.sealedPre).toBe('T2-HEAD ');

    // A residual buffers behind the in-flight drained send; turn 2 parks.
    // 日本語訳: 取り出した送信の進行中にその後ろに残余がバッファされる。ターン 2 は保留になる。
    onResponseChunk(ch, 'test-chat', 'T2-RESID', 's1');
    onPromptEnd(ch, 'test-chat', 's1');
    expect(pendingStreamDelete.has('s1')).toBe(true);

    // Turn 3 starts and stashes its own head, occupying the stash slot.
    // 日本語訳: ターン 3 が始まり、自分のヘッドをスタッシュしてスタッシュの枠を占める。
    setReplyMsgId(ch, 'test-chat', 'msg-C');
    onPromptStart(ch, 'test-chat', 's1', 'msg-C');
    onResponseChunk(ch, 'test-chat', 'T3-HEAD', 's1');
    expect(orphanBuffer.get('s1')).toEqual({ turn: 3, text: 'T3-HEAD' });

    // The drained send carrying turn 2's sealed head fails permanently. The
    // re-stash must merge into turn 3's stash rather than skip it: skipping
    // drops the sealed head with no other copy (the boundary cleared the
    // bridge's collection, so it is absent from fullText).
    // 日本語
    // ターン 2 の封印済みヘッドを運ぶ取り出し送信が恒久的に失敗する。再スタッシュはターン 3 のスタッシュをスキップせず
    // そこへ統合しなければならない: スキップすると、他にコピーのない封印済みヘッドが捨てられる
    // （境界がブリッジの収集をクリアしたので fullText にもない）。
    const beforeFailure = sentContents().length;
    rejectDrain(new DeliveryError('FALLBACK_FAILED', 'permanent failure'));
    await drain();
    expect(streamState(ch).has('s1')).toBe(false);
    // The re-stash must have merged into turn 3's stash rather than skipped.
    // 日本語訳: 再スタッシュはスキップされずにターン 3 のスタッシュへ統合されているはず。
    const mergedStash = orphanBuffer.get('s1');

    // Drive turn 3 to completion: the sealed head must be recovered by a send
    // issued after the failed attempt.
    // 日本語訳: ターン 3 を完了まで進める: 封印済みヘッドは、失敗した試行の後に発行された送信によって回復されなければならない。
    onResponseChunk(ch, 'test-chat', 'T3-REST', 's1');
    await onResponseComplete(ch, 'test-chat', 'T3-HEADT3-REST', 's1');
    onPromptEnd(ch, 'test-chat', 's1');
    await drain();
    await vi.advanceTimersByTimeAsync(20_000);
    await drain();

    // Count-sensitive: exactly one post-failure send carries the sealed head,
    // and with the failed attempt's single copy that is two overall — so a
    // double delivery cannot pass.
    // 日本語
    // 件数に敏感な検証: 失敗後の送信のうちちょうど 1 回が封印済みヘッドを運び、失敗した試行の 1 コピーと合わせて
    // 全体で 2 回 — よって二重配信は通らない。
    const afterFailure = sentContents().slice(beforeFailure);
    expect(afterFailure.some((c) => c.includes('T2-HEAD '))).toBe(true);
    expect(afterFailure.filter((c) => c.includes('T2-HEAD '))).toHaveLength(1);
    expect(sentContents().filter((c) => c.includes('T2-HEAD '))).toHaveLength(
      2,
    );
    expect(mergedStash).toEqual({
      turn: 3,
      text: 'T2-HEAD T3-HEAD',
      pre: 'T2-HEAD ',
    });
  });

  // 【補足】再スタッシュされた封印済みヘッドに実行中ターンのタグが付き、後継が消費できることを確認。
  it('tags a re-stashed sealed head with the live turn so a successor can consume it', async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const orphanBuffer = chp['streamOrphanBuffer'] as Map<
      string,
      { turn: number; text: string; pre?: string }
    >;
    const pendingStreamDelete = chp['pendingStreamDelete'] as Set<string>;
    const { resolveSend } = await reachStaleStash(ch);

    resolveSend(mockResponse(true));
    await vi.advanceTimersByTimeAsync(20_000);
    await drain();
    expect(streamState(ch).has('s1')).toBe(false);
    expect(orphanBuffer.get('s1')).toEqual({ turn: 2, text: 'T2-HEAD ' });

    // Seal turn 2's head at a boundary, then drain it into a fresh entry.
    // 日本語訳: ターン 2 のヘッドを境界で封印し、それを新しいエントリへ取り出す。
    onResponseBoundary(ch, 'test-chat', 's1');
    let rejectDrain!: (e: unknown) => void;
    const drainPromise = new Promise<MockResponse>((_r, rej) => {
      rejectDrain = rej;
    });
    mockSendQQMessage.mockReturnValueOnce(drainPromise);
    onResponseChunk(ch, 'test-chat', 'T2-REST', 's1');
    vi.advanceTimersByTime(2000);
    await drain();

    // Turn 2 parks; turn 3 starts and bumps the counter WITHOUT emitting a
    // chunk, so it holds no stash of its own.
    // 日本語訳: ターン 2 が保留になる。ターン 3 はチャンクを出さずに始まってカウンターを進めるので、
    // 自分のスタッシュを持たない。
    onPromptEnd(ch, 'test-chat', 's1');
    expect(pendingStreamDelete.has('s1')).toBe(true);
    setReplyMsgId(ch, 'test-chat', 'msg-C');
    onPromptStart(ch, 'test-chat', 's1', 'msg-C');

    // Turn 2's send fails permanently. The re-stash must be tagged with the
    // turn that owns the counter (3): every consumer gates on the entry turn
    // matching the live turn, so a doomed tag (2) is dropped as superseded by
    // turn 3's first chunk and the head is lost with no other copy.
    // 日本語
    // ターン 2 の送信が恒久的に失敗する。再スタッシュにはカウンターを所有するターン（3）のタグを付けなければならない:
    // すべての消費者は「エントリのターン == 実行中ターン」でゲートしているので、終わったターンのタグ（2）だと
    // ターン 3 の最初のチャンクで置き換え済みとして捨てられ、他にコピーのないヘッドが失われる。
    rejectDrain(new DeliveryError('FALLBACK_FAILED', 'permanent failure'));
    await drain();
    expect(streamState(ch).has('s1')).toBe(false);
    expect(orphanBuffer.get('s1')).toEqual({
      turn: 3,
      text: 'T2-HEAD ',
      pre: 'T2-HEAD ',
    });

    // Turn 3's first chunk drains the stash, so its completion delivers the
    // recovered head alongside its own text.
    // 日本語訳: ターン 3 の最初のチャンクがスタッシュを取り出すので、その完了処理は回復したヘッドを自分のテキストと一緒に配信する。
    const before = sentContents().length;
    onResponseChunk(ch, 'test-chat', 'T3-HEAD', 's1');
    await onResponseComplete(ch, 'test-chat', 'T3-HEADT3-REST', 's1');
    onPromptEnd(ch, 'test-chat', 's1');
    await drain();
    await vi.advanceTimersByTimeAsync(20_000);
    await drain();
    expect(
      sentContents()
        .slice(before)
        .some((c) => c.includes('T2-HEAD ')),
    ).toBe(true);
  });

  // 【補足】置き換え済みターンの封印済みヘッドは、その送信中フラッシュの所有者（チェーン）に任されることを確認。
  it("keeps the superseded turn's sealed head with its in-flight flush owner", async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const orphanBuffer = chp['streamOrphanBuffer'] as Map<
      string,
      { turn: number; text: string; pre?: string }
    >;
    await reachStashedOrphan(ch);

    // Seal turn 2's head and drain it into a fresh entry whose send is still
    // in flight, so the entry holds the seal with an empty buffer — and the
    // in-flight payload already carries the sealed head.
    // 日本語
    // ターン 2 のヘッドを封印して新しいエントリへ取り出し、その送信はまだ進行中。よってエントリは空バッファで封印を
    // 持ち — 送信中のペイロードは既に封印済みヘッドを運んでいる。
    onResponseBoundary(ch, 'test-chat', 's1');
    let settleDrain!: (v: MockResponse) => void;
    const drainPromise = new Promise<MockResponse>((r) => {
      settleDrain = r;
    });
    mockSendQQMessage.mockReturnValueOnce(drainPromise);
    onResponseChunk(ch, 'test-chat', 'T2-REST', 's1');
    vi.advanceTimersByTime(2000);
    await drain();
    const drained = (
      chp['streamState'] as Map<string, { sealedPre?: string; buffer: string }>
    ).get('s1')!;
    expect(drained.sealedPre).toBe('T2-HEAD ');
    expect(drained.buffer).toBe('');
    expect(sentContents().at(-1)).toContain('T2-HEAD ');

    // Turn 3 starts and its first chunk finds turn 2's entry superseded. That
    // entry is the session's in-flight flush owner, so the branch must NOT
    // hand the head off again: the flush chain's settle arms decide —
    // its success path clears the seal, its permanent-failure arm re-stashes
    // it — and a second copy in the successor would deliver the head twice.
    // 日本語
    // ターン 3 が始まり、その最初のチャンクがターン 2 のエントリを置き換え済みと判定する。そのエントリはセッションの
    // 送信中フラッシュの所有者なので、この分岐はヘッドを再び引き渡してはならない: 判断するのはフラッシュチェーンの
    // 決着分岐 — 成功経路は封印をクリアし、恒久失敗の分岐は再スタッシュする — 後継に 2 つ目のコピーがあると
    // ヘッドが 2 回配信される。
    setReplyMsgId(ch, 'test-chat', 'msg-C');
    onPromptStart(ch, 'test-chat', 's1', 'msg-C');
    onResponseChunk(ch, 'test-chat', 'T3-HEAD', 's1');

    const successor = (
      chp['streamState'] as Map<string, { buffer: string; sealedPre?: string }>
    ).get('s1')!;
    expect(successor.buffer).toBe('T3-HEAD');
    expect(successor.sealedPre).toBeUndefined();
    expect(orphanBuffer.has('s1')).toBe(false);

    mockSendQQMessage.mockResolvedValue(mockResponse(true));
    settleDrain(mockResponse(true));
    await drain();
    await onResponseComplete(ch, 'test-chat', 'T3-HEADT3-REST', 's1');
    onPromptEnd(ch, 'test-chat', 's1');
    await drain();
    await vi.advanceTimersByTimeAsync(20_000);
    await drain();

    // Single delivery end-to-end: the in-flight turn-2 payload was the one
    // send that carried the head, and the successor must not re-carry it.
    // 日本語訳: 端から端まで配信は 1 回: 送信中のターン 2 のペイロードがヘッドを運んだ唯一の送信であり、
    // 後継がそれを再び運んではならない。
    expect(sentContents().filter((c) => c.includes('T2-HEAD '))).toHaveLength(
      1,
    );
  });

  // 【補足】置き換え済みの送信中の送信が恒久失敗した場合、封印済みヘッドが再スタッシュされることを確認。
  it('re-stashes the sealed head when a superseded in-flight send fails permanently', async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const orphanBuffer = chp['streamOrphanBuffer'] as Map<
      string,
      { turn: number; text: string; pre?: string }
    >;
    await reachStashedOrphan(ch);

    // Same shape as the duplicate case: the drained send is in flight
    // with the sealed head in its payload.
    // 日本語訳: 重複ケースと同じ形: 取り出した送信が、ペイロードに封印済みヘッドを入れて送信中。
    onResponseBoundary(ch, 'test-chat', 's1');
    let rejectDrain!: (e: unknown) => void;
    const drainPromise = new Promise<MockResponse>((_r, rej) => {
      rejectDrain = rej;
    });
    mockSendQQMessage.mockReturnValueOnce(drainPromise);
    onResponseChunk(ch, 'test-chat', 'T2-REST', 's1');
    vi.advanceTimersByTime(2000);
    await drain();

    // Turn 3 supersedes turn 2 while its flush is in flight, so the superseded
    // branch leaves the head with that chain and the successor starts
    // without it.
    // 日本語訳: ターン 2 のフラッシュが送信中にターン 3 がそれを置き換えるので、置き換え済み分岐はヘッドをそのチェーンに残し、
    // 後継はヘッドなしで始まる。
    setReplyMsgId(ch, 'test-chat', 'msg-C');
    onPromptStart(ch, 'test-chat', 's1', 'msg-C');
    onResponseChunk(ch, 'test-chat', 'T3-HEAD', 's1');
    expect(streamState(ch).get('s1')!.buffer).toBe('T3-HEAD');

    // The in-flight send then fails permanently, so the head never went out.
    // The permanent-failure arm must hand it off even though this state is no
    // longer the session's current entry: the guard alone would leave
    // the head to a chain that can no longer deliver it, and it is lost.
    // 日本語
    // その後、送信中の送信が恒久的に失敗するので、ヘッドは一度も送られていない。この状態がもはやセッションの現在の
    // エントリでなくても、恒久失敗の分岐はそれを引き渡さなければならない: ガードだけだと、もう配信できない
    // チェーンにヘッドが残され、失われてしまう。
    rejectDrain(new DeliveryError('FALLBACK_FAILED', 'permanent failure'));
    await drain();
    expect(orphanBuffer.get('s1')).toEqual({
      turn: 3,
      text: 'T2-HEAD ',
      pre: 'T2-HEAD ',
    });

    // The successor consumes the re-stash and delivers the head exactly once.
    // 日本語訳: 後継が再スタッシュを消費し、ヘッドをちょうど 1 回配信する。
    const failedAttempts = mockSendQQMessage.mock.calls.length;
    mockSendQQMessage.mockResolvedValue(mockResponse(true));
    await onResponseComplete(ch, 'test-chat', 'T3-HEADT3-REST', 's1');
    onPromptEnd(ch, 'test-chat', 's1');
    await drain();
    await vi.advanceTimersByTimeAsync(20_000);
    await drain();

    expect(
      sentContents()
        .slice(failedAttempts)
        .filter((c) => c.includes('T2-HEAD ')),
    ).toHaveLength(1);
  });

  // 【補足】置き換え済みの送信中の送信が一時的に失敗した場合も、封印済みヘッドが再スタッシュされることを確認。
  it('re-stashes the sealed head when a superseded in-flight send fails transiently', async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const orphanBuffer = chp['streamOrphanBuffer'] as Map<
      string,
      { turn: number; text: string; pre?: string }
    >;
    await reachStashedOrphan(ch);

    // Same shape as the permanent case: the drained send is in flight
    // carrying the sealed head in its payload.
    // 日本語訳: 恒久ケースと同じ形: 取り出した送信が、ペイロードに封印済みヘッドを入れて送信中。
    onResponseBoundary(ch, 'test-chat', 's1');
    let rejectDrain!: (e: unknown) => void;
    const drainPromise = new Promise<MockResponse>((_r, rej) => {
      rejectDrain = rej;
    });
    mockSendQQMessage.mockReturnValueOnce(drainPromise);
    onResponseChunk(ch, 'test-chat', 'T2-REST', 's1');
    vi.advanceTimersByTime(2000);
    await drain();

    // Turn 3 supersedes turn 2 while its flush is in flight, so the superseded
    // branch leaves the head with that chain and the successor starts
    // without it.
    // 日本語訳: ターン 2 のフラッシュが送信中にターン 3 がそれを置き換えるので、置き換え済み分岐はヘッドをそのチェーンに残し、
    // 後継はヘッドなしで始まる。
    setReplyMsgId(ch, 'test-chat', 'msg-C');
    onPromptStart(ch, 'test-chat', 's1', 'msg-C');
    onResponseChunk(ch, 'test-chat', 'T3-HEAD', 's1');
    expect(streamState(ch).get('s1')!.buffer).toBe('T3-HEAD');

    // The in-flight send then fails TRANSIENTLY, so it takes the retry arm's
    // superseded branch rather than the permanent arm: no retry is scheduled
    // for turn 2's state and nothing will ever settle for it, so that branch
    // must hand the sealed head off or it is silently lost.
    // 日本語
    // その後、送信中の送信が「一時的に」失敗するので、恒久分岐ではなくリトライ分岐の置き換え済み経路を通る:
    // ターン 2 の状態にはリトライが予定されず、それに対して何も決着しないので、その経路がヘッドを引き渡さないと
    // 黙って失われる。
    rejectDrain(new Error('transient'));
    await drain();
    expect(orphanBuffer.get('s1')).toEqual({
      turn: 3,
      text: 'T2-HEAD ',
      pre: 'T2-HEAD ',
    });

    // The successor consumes the re-stash and delivers the head exactly once.
    // 日本語訳: 後継が再スタッシュを消費し、ヘッドをちょうど 1 回配信する。
    const failedAttempts = mockSendQQMessage.mock.calls.length;
    mockSendQQMessage.mockResolvedValue(mockResponse(true));
    await onResponseComplete(ch, 'test-chat', 'T3-HEADT3-REST', 's1');
    onPromptEnd(ch, 'test-chat', 's1');
    await drain();
    await vi.advanceTimersByTimeAsync(20_000);
    await drain();

    expect(
      sentContents()
        .slice(failedAttempts)
        .filter((c) => c.includes('T2-HEAD ')),
    ).toHaveLength(1);
  });

  // 【補足】置き換え済みの送信中状態が msgId を持たない場合でも、封印済みヘッドが再スタッシュされることを確認。
  it('re-stashes the sealed head when a superseded in-flight state has no msgId', async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const orphanBuffer = chp['streamOrphanBuffer'] as Map<
      string,
      { turn: number; text: string; pre?: string }
    >;
    await reachStashedOrphan(ch);

    // Turn 2's session anchor ages past its 5-minute TTL while the turn is
    // parked, so the fresh entry that drains the sealed head is built without
    // one (createStreamState's TTL fallback); a proactive turn reaches the
    // same shape. The head is still sealed on that entry.
    // 日本語
    // ターン 2 が保留中の間にそのセッションアンカーが 5 分の TTL を超えるので、封印済みヘッドを取り出す新しいエントリは
    // アンカーなしで作られる（createStreamState の TTL フォールバック）。能動ターンも同じ形になる。
    // ヘッドはそのエントリ上でまだ封印されている。
    const ttl = (QQChannel as unknown as { REPLY_MSG_ID_TTL_MS: number })
      .REPLY_MSG_ID_TTL_MS;
    const anchors = chp['sessionReplyMsgId'] as Map<
      string,
      { msgId: string; timestamp: number }
    >;
    anchors.get('s1')!.timestamp = Date.now() - ttl - 1000;

    onResponseBoundary(ch, 'test-chat', 's1');
    let rejectDrain!: (e: unknown) => void;
    const drainPromise = new Promise<MockResponse>((_r, rej) => {
      rejectDrain = rej;
    });
    mockSendQQMessage.mockReturnValueOnce(drainPromise);
    onResponseChunk(ch, 'test-chat', 'T2-REST', 's1');
    vi.advanceTimersByTime(2000);
    await drain();
    const drained = (
      chp['streamState'] as Map<
        string,
        { sealedPre?: string; msgId?: string; buffer: string }
      >
    ).get('s1')!;
    expect(drained.sealedPre).toBe('T2-HEAD ');
    expect(drained.msgId).toBeUndefined();
    expect(sentContents().at(-1)).toContain('T2-HEAD ');

    // Turn 3 supersedes turn 2 while that send is in flight, so the superseded
    // branch leaves the head with its in-flight owner.
    // 日本語訳: その送信中にターン 3 がターン 2 を置き換えるので、置き換え済み分岐はヘッドを送信中の所有者に残す。
    setReplyMsgId(ch, 'test-chat', 'msg-C');
    onPromptStart(ch, 'test-chat', 's1', 'msg-C');
    onResponseChunk(ch, 'test-chat', 'T3-HEAD', 's1');
    expect(streamState(ch).get('s1')!.buffer).toBe('T3-HEAD');

    // The send then fails transiently with no retry scheduled for turn 2's
    // state. The head must still be handed off even though that state carries
    // no msgId: gating the handoff on msgId drops it silently.
    // 日本語訳: その後、送信が一時的に失敗し、ターン 2 の状態にはリトライが予定されない。その状態が msgId を持たなくても
    // ヘッドは引き渡されなければならない: 引き渡しを msgId でゲートすると黙って捨てられる。
    rejectDrain(new Error('transient'));
    await drain();
    expect(orphanBuffer.get('s1')).toEqual({
      turn: 3,
      text: 'T2-HEAD ',
      pre: 'T2-HEAD ',
    });

    // The successor consumes the re-stash and delivers the head exactly once.
    // 日本語訳: 後継が再スタッシュを消費し、ヘッドをちょうど 1 回配信する。
    const failedAttempts = mockSendQQMessage.mock.calls.length;
    mockSendQQMessage.mockResolvedValue(mockResponse(true));
    await onResponseComplete(ch, 'test-chat', 'T3-HEADT3-REST', 's1');
    onPromptEnd(ch, 'test-chat', 's1');
    await drain();
    await vi.advanceTimersByTimeAsync(20_000);
    await drain();

    expect(
      sentContents()
        .slice(failedAttempts)
        .filter((c) => c.includes('T2-HEAD ')),
    ).toHaveLength(1);
  });

  // 【補足】ヘッドを引き継ぐはずの後継ターンがキャンセルで終わった場合も、封印済みヘッドが配信されることを確認。
  it('delivers the sealed head when the superseded successor ended by cancel', async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const orphanBuffer = chp['streamOrphanBuffer'] as Map<
      string,
      { turn: number; text: string; pre?: string }
    >;
    const pendingStreamDelete = chp['pendingStreamDelete'] as Set<string>;
    await reachStashedOrphan(ch);

    // Turn 2's drained send is in flight carrying the sealed head.
    // 日本語訳: ターン 2 の取り出し送信が封印済みヘッドを運んで送信中。
    onResponseBoundary(ch, 'test-chat', 's1');
    let rejectDrain!: (e: unknown) => void;
    const drainPromise = new Promise<MockResponse>((_r, rej) => {
      rejectDrain = rej;
    });
    mockSendQQMessage.mockReturnValueOnce(drainPromise);
    onResponseChunk(ch, 'test-chat', 'T2-REST', 's1');
    vi.advanceTimersByTime(2000);
    await drain();

    // Turn 3 supersedes turn 2 while that send is in flight, so the superseded
    // branch leaves the head with its in-flight owner.
    // 日本語訳: その送信中にターン 3 がターン 2 を置き換えるので、置き換え済み分岐はヘッドを送信中の所有者に残す。
    setReplyMsgId(ch, 'test-chat', 'msg-C');
    onPromptStart(ch, 'test-chat', 's1', 'msg-C');
    onResponseChunk(ch, 'test-chat', 'T3-HEAD', 's1');
    expect(streamState(ch).get('s1')!.buffer).toBe('T3-HEAD');

    // Turn 3 then ends by CANCEL: onPromptEnd parks the session while the marker
    // is live, and no onResponseComplete ever runs for turn 3, so a re-stash
    // tagged with turn 3 has no reader — the next onPromptStart drops it.
    // 日本語
    // その後ターン 3 はキャンセルで終わる: マーカーが生きている間に onPromptEnd がセッションを保留にし、ターン 3 の
    // onResponseComplete は一度も実行されないので、ターン 3 のタグ付きの再スタッシュには読み手がいない —
    // 次の onPromptStart がそれを捨てる。
    onPromptEnd(ch, 'test-chat', 's1');
    expect(pendingStreamDelete.has('s1')).toBe(true);
    expect(streamState(ch).get('s1')!.turn).toBe(3);

    // The in-flight send now fails TRANSIENTLY. The head must be delivered on
    // turn 2's own anchor instead of being re-stashed under the dead turn.
    // 日本語訳: ここで送信中の送信が「一時的に」失敗する。ヘッドは、終わったターンの下に再スタッシュされるのではなく、
    // ターン 2 自身のアンカーで配信されなければならない。
    const failedAttempts = mockSendQQMessage.mock.calls.length;
    mockSendQQMessage.mockResolvedValue(mockResponse(true));
    rejectDrain(new Error('transient'));
    await drain();
    await vi.advanceTimersByTimeAsync(20_000);
    await drain();

    expect(
      sentContents()
        .slice(failedAttempts)
        .filter((c) => c.includes('T2-HEAD ')),
    ).toHaveLength(1);
    expect(orphanBuffer.has('s1')).toBe(false);
  });

  // 【補足】成功したフラッシュが既に運んだ封印済みヘッドを、再配信しないことを確認。
  it('does not re-deliver a sealed head a successful flush already carried', async () => {
    const ch = makeChannel();
    const { orphanBuffer } = await reachStashedOrphan(ch);

    // Seal the head at a boundary, then drain it into a fresh entry.
    // 日本語訳: 境界でヘッドを封印し、それを新しいエントリへ取り出す。
    onResponseBoundary(ch, 'test-chat', 's1');
    expect(orphanBuffer.get('s1')!.pre).toBe('T2-HEAD ');
    let resolveS1!: (v: MockResponse) => void;
    const s1 = new Promise<MockResponse>((r) => {
      resolveS1 = r;
    });
    mockSendQQMessage.mockReturnValueOnce(s1);
    onResponseChunk(ch, 'test-chat', 'T2-REST', 's1');
    vi.advanceTimersByTime(2000);
    await drain();

    // A residual arrives while S1 is in flight; S1 then SUCCEEDS, delivering
    // 'T2-HEAD T2-REST' — the sealed head is now on the user's screen.
    // 日本語訳: S1 の送信中に残余が届く。その後 S1 は「成功」して 'T2-HEAD T2-REST' を配信する —
    // 封印済みヘッドはもうユーザーの画面にある。
    onResponseChunk(ch, 'test-chat', 'T2-TAIL', 's1');
    resolveS1(mockResponse(true));
    await drain();
    expect(sentContents()).toContain('T2-HEAD T2-REST');
    expect(sentContents().filter((c) => c.includes('T2-HEAD'))).toHaveLength(1);

    // The residual flush now fails permanently. The sealed head was already
    // delivered by S1, so the re-stash must not re-seal it.
    // 日本語訳: ここで残余のフラッシュが恒久的に失敗する。封印済みヘッドは既に S1 が配信したので、再スタッシュは
    // それを再封印してはならない。
    mockSendQQMessage.mockRejectedValueOnce(
      new DeliveryError('FALLBACK_FAILED', 'permanent failure'),
    );
    vi.advanceTimersByTime(2000);
    await drain();

    // Completion: with the head already delivered, it must not be prepended
    // again and sent as a second, standalone copy.
    // 日本語訳: 完了: ヘッドは既に配信済みなので、再び前置して 2 つ目の独立したコピーとして送ってはならない。
    await onResponseComplete(ch, 'test-chat', 'T2-RESTT2-TAIL', 's1');

    expect(sentContents().filter((c) => c.includes('T2-HEAD'))).toEqual([
      'T2-HEAD T2-REST',
    ]);
  });

  // 【補足】一時的失敗の送信がリトライ上限に達したとき、封印済みヘッドが再スタッシュされることを確認（exhaustion）。
  it('re-stashes the sealed head when a transient send exhausts its retries (exhaustion)', async () => {
    const ch = makeChannel();
    await reachStashedOrphan(ch);
    onResponseBoundary(ch, 'test-chat', 's1');
    onResponseChunk(ch, 'test-chat', 'T2-REST', 's1');

    // The drained send and both retries (2000 ms, then the 4000 ms backoff)
    // fail transiently, exhausting maxFlushRetries. No park flag is armed, so
    // no successor exists and the head must be re-stashed for completion.
    // 日本語
    // 取り出した送信と両方のリトライ（2000 ms、次に 4000 ms のバックオフ）が一時的に失敗し、maxFlushRetries を使い切る。
    // 保留フラグは設定されていないので後継は存在せず、ヘッドは完了処理のために再スタッシュされなければならない。
    mockSendQQMessage.mockRejectedValue(new Error('transient'));
    vi.advanceTimersByTime(2000);
    await drain();
    vi.advanceTimersByTime(2000);
    await drain();
    vi.advanceTimersByTime(4000);
    await drain();
    expect(streamState(ch).has('s1')).toBe(false);

    const failedAttempts = mockSendQQMessage.mock.calls.length;
    mockSendQQMessage.mockResolvedValue(mockResponse(true));
    await onResponseComplete(ch, 'test-chat', 'T2-REST', 's1');
    expect(sentContents().slice(failedAttempts)).toContain('T2-HEAD T2-REST');
  });

  // 【補足】上限超えの一時的失敗の送信がリトライ上限に達したときも、封印済みヘッドが再スタッシュされることを確認。
  it('re-stashes the sealed head when an over-limit transient send exhausts its retries (exhaustion)', async () => {
    const ch = makeChannel({ bufferFlushLength: 15 });
    await reachStashedOrphan(ch);
    onResponseBoundary(ch, 'test-chat', 's1');
    // The 15-char limit leaves the 8-char stashed head intact but makes the
    // drained 15-char text flush immediately, and each failure re-buffers it
    // at the limit to reach the over-limit branch.
    // 日本語
    // 15 文字の上限は 8 文字のスタッシュ済みヘッドはそのまま残すが、取り出した 15 文字のテキストは即時フラッシュされ、
    // 失敗するたびに上限ちょうどで再バッファされて上限超えの分岐に到達する。
    onResponseChunk(ch, 'test-chat', 'T2-REST', 's1');

    mockSendQQMessage.mockRejectedValue(new Error('transient'));
    for (let i = 0; i < 6; i++) {
      vi.advanceTimersByTime(8000);
      await drain();
    }
    expect(streamState(ch).has('s1')).toBe(false);

    const failedAttempts = mockSendQQMessage.mock.calls.length;
    mockSendQQMessage.mockResolvedValue(mockResponse(true));
    await onResponseComplete(ch, 'test-chat', 'T2-REST', 's1');
    expect(sentContents().slice(failedAttempts)).toContain('T2-HEAD T2-REST');
  });

  // 【補足】消費できる後継がいない場合、保留中のターン上で封印済みヘッドが配信されることを確認（parked terminal）。
  it('delivers the sealed head on the parked turn when no successor can consume it (parked terminal)', async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const pendingStreamDelete = chp['pendingStreamDelete'] as Set<string>;
    await reachStashedOrphan(ch);
    onResponseBoundary(ch, 'test-chat', 's1');

    // Production shape: the drained send is still in flight when completion
    // arrives, so onResponseComplete parks the session and returns; onPromptEnd
    // then returns on the park flag, handing the teardown to this chain.
    // 日本語
    // 本番と同じ形: 完了処理が来たとき取り出し送信はまだ送信中なので、onResponseComplete はセッションを保留にして return し、
    // その後 onPromptEnd は保留フラグを見て return し、後始末をこのチェーンに引き渡す。
    let rejectDrain!: (e: unknown) => void;
    const drainPromise = new Promise<MockResponse>((_r, rej) => {
      rejectDrain = rej;
    });
    mockSendQQMessage.mockReturnValueOnce(drainPromise);
    onResponseChunk(ch, 'test-chat', 'T2-REST', 's1');
    vi.advanceTimersByTime(2000);
    await drain();
    await onResponseComplete(ch, 'test-chat', 'T2-REST', 's1');
    onPromptEnd(ch, 'test-chat', 's1');
    expect(pendingStreamDelete.has('s1')).toBe(true);

    // The parked turn still owns the counter and no successor exists, so a
    // re-stash would be discarded as superseded by the same block that clears
    // the park flag and the turn counter. The failure must therefore deliver
    // the sealed head on this turn's own anchor (the direct-delivery arm).
    // 日本語
    // 保留中のターンはまだカウンターを所有し、後継は存在しないので、再スタッシュは保留フラグとターンカウンターを
    // クリアする同じブロックによって置き換え済みとして捨てられてしまう。よって失敗時は封印済みヘッドを
    // このターン自身のアンカーで配信しなければならない（直接配信の分岐）。
    const before = mockSendQQMessage.mock.calls.length;
    mockSendQQMessage.mockResolvedValue(mockResponse(true));
    rejectDrain(new DeliveryError('FALLBACK_FAILED', 'permanent failure'));
    await drain();
    expect(streamState(ch).has('s1')).toBe(false);

    expect(sentContents().slice(before)).toContain('T2-HEAD ');
  });

  // 【補足】保留中のターンが一時的失敗のリトライを使い切った場合も、封印済みヘッドが配信されることを確認（parked exhaustion）。
  it('delivers the sealed head when a parked turn exhausts its transient retries (parked exhaustion)', async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const pendingStreamDelete = chp['pendingStreamDelete'] as Set<string>;
    const completedTurns = chp['completedTurns'] as Map<string, number>;
    await reachStashedOrphan(ch);
    onResponseBoundary(ch, 'test-chat', 's1');

    // Same production shape as the parked-permanent case: the drained send is
    // still in flight when completion arrives, so the session parks and
    // onPromptEnd hands the teardown to this chain.
    // 日本語訳: 保留＋恒久失敗のケースと同じ本番の形: 完了処理が来たとき取り出し送信はまだ送信中なので、
    // セッションは保留になり、onPromptEnd は後始末をこのチェーンに引き渡す。
    let rejectDrain!: (e: unknown) => void;
    const drainPromise = new Promise<MockResponse>((_r, rej) => {
      rejectDrain = rej;
    });
    mockSendQQMessage.mockReturnValueOnce(drainPromise);
    onResponseChunk(ch, 'test-chat', 'T2-REST', 's1');
    vi.advanceTimersByTime(2000);
    await drain();
    await onResponseComplete(ch, 'test-chat', 'T2-REST', 's1');
    onPromptEnd(ch, 'test-chat', 's1');
    expect(pendingStreamDelete.has('s1')).toBe(true);

    // A transient failure retries rather than settling, and this branch clears
    // the park flag before it can exhaust — so the handoff has to be told the
    // turn is over explicitly, or it would re-stash into the turn counter this
    // same block drops and the head would be discarded as superseded. The two
    // retries fail; the direct delivery that follows the exhaustion succeeds.
    // 日本語
    // 一時的失敗は決着せずに再試行し、この分岐は上限到達前に保留フラグをクリアする — よって引き渡し処理には
    // ターンが終わったことを明示的に伝えなければならない。さもないと、この同じブロックが削除するターンカウンターに
    // 再スタッシュしてしまい、ヘッドは置き換え済みとして捨てられる。2 回のリトライは失敗し、上限到達後の直接配信は成功する。
    let transientFailures = 0;
    mockSendQQMessage.mockImplementation(() => {
      transientFailures++;
      return transientFailures <= 2
        ? Promise.reject(new Error('transient network failure'))
        : Promise.resolve(mockResponse(true));
    });
    const before = mockSendQQMessage.mock.calls.length;
    rejectDrain(new Error('transient network failure'));
    for (let i = 0; i < 6; i++) {
      vi.advanceTimersByTime(8000);
      await drain();
    }
    expect(streamState(ch).has('s1')).toBe(false);

    expect(sentContents().slice(before)).toContain('T2-HEAD ');
    // Retry exhaustion abandons the turn, so its completion record must go
    // with the counter; a later turn reusing the number must not alias it.
    // 日本語訳: リトライ上限到達でターンは放棄されるので、その完了記録もカウンターと一緒に消えなければならない。
    // 同じ番号を再利用する後のターンがそれと取り違えられてはならない。
    expect(completedTurns.has('s1')).toBe(false);
  });

  // 【補足】キャンセルされたターンのスタッシュ済みヘッドが、保留による早期 return の前に配信されることを確認。
  it("delivers a cancelled turn's stashed head before the park early-return", async () => {
    const ch = makeChannel();
    const { resolveSend, orphanBuffer, chp } = await reachStaleStash(ch);
    const pendingStreamDelete = chp['pendingStreamDelete'] as Set<string>;

    expect(orphanBuffer.get('s1')).toEqual({
      turn: 2,
      text: 'T2-HEAD ',
    });
    expect(pendingStreamDelete.has('s1')).toBe(true);

    // ChannelBase skips onResponseComplete on cancel, so onPromptEnd is the
    // only teardown — it must service turn 2's stash before the park
    // early-return hands the session to turn 1's deferred chain.
    // 日本語
    // キャンセル時 ChannelBase は onResponseComplete をスキップするので、後始末は onPromptEnd だけ — 保留による
    // 早期 return がセッションをターン 1 の延期チェーンに引き渡す前に、ターン 2 のスタッシュを処理しなければならない。
    onPromptEnd(ch, 'test-chat', 's1');
    expect(orphanBuffer.has('s1')).toBe(false);

    resolveSend(mockResponse(true));
    await vi.advanceTimersByTimeAsync(20_000);
    await drain();

    // Count-sensitive: the cancelled turn's head goes out exactly once as its
    // own message, so a double delivery cannot pass.
    // 日本語訳: 件数に敏感な検証: キャンセルされたターンのヘッドは独立したメッセージとしてちょうど 1 回送られるので、
    // 二重配信は通らない。
    expect(sentContents().filter((c) => c === 'T2-HEAD ')).toHaveLength(1);
  });

  // 【補足】deliverCancelledStash のアンカー付き送信が、送信中ガード（inFlightMsgSeqSends）で守られることを確認。
  it("deliverCancelledStash's anchored send is protected by the in-flight guard", async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const seqMap = chp['msgSeqMap'] as Map<string, number>;
    const { resolveSend } = await reachStaleStash(ch);

    // Make the counter observably non-default so a reset is visible.
    // 日本語訳: リセットが見えるよう、カウンターを観測可能なデフォルト以外の値にしておく。
    seqMap.set('msg-B', 4);

    // Expire the token: the cancelled-stash send suspends in resolveRoute.
    // 日本語訳: トークンを期限切れにする: キャンセルされたスタッシュの送信は resolveRoute で一時停止する。
    let releaseToken!: () => void;
    const gate = new Promise<void>((r) => {
      releaseToken = r;
    });
    chp['tokenExpiresAt'] = Date.now() - 1;
    mockFetchAccessToken.mockImplementation(async () => {
      await gate;
      return { accessToken: 'test-token', expiresIn: 7200 };
    });

    // Cancel turn 2: the pre-park block fires deliverCancelledStash.
    // 日本語訳: ターン 2 をキャンセル: 保留前のブロックが deliverCancelledStash を実行する。
    onPromptEnd(ch, 'test-chat', 's1');
    await drain();
    expect(seqMap.has('msg-B')).toBe(true);

    // Successor turn starts on the same session; chat-level entry moved on.
    // 日本語訳: 同じセッションで後継ターンが始まる。チャット単位のエントリは移っている。
    setReplyMsgId(ch, 'test-chat', 'msg-C');
    onPromptStart(ch, 'test-chat', 's1', 'msg-C');

    // The in-flight send's counter must still be protected.
    // 日本語訳: 送信中の送信のカウンターは引き続き守られていなければならない。
    expect(seqMap.has('msg-B')).toBe(true);

    releaseToken();
    await drain();
    const stashBody = sentBodies().find(
      (b) =>
        (b['markdown'] as { content?: string } | undefined)?.content ===
        'T2-HEAD ',
    )!;
    // The suspended send keeps the sequence it would have had (4 + 1), rather
    // than resetting to 1.
    // 日本語訳: 一時停止中の送信は、1 にリセットされるのではなく、本来持つはずだった連番（4 + 1）を保つ。
    expect(stashBody['msg_seq']).toBe(5);
    // Anchor correctness: the cancelled turn's own anchor (msg-B), not the
    // predecessor's (msg-A).
    // 日本語訳: アンカーの正しさ: 前任（msg-A）ではなく、キャンセルされたターン自身のアンカー（msg-B）。
    expect(stashBody['msg_id']).toBe('msg-B');

    resolveSend(mockResponse(true));
    await vi.advanceTimersByTimeAsync(20_000);
    await drain();
  });

  // 【補足】置き換え済みチェーンのマーカーに対して設定された後継の保留が、そのチェーンの決着時に処理されることを確認。
  it("services a successor's park armed against a superseded chain's marker", async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const flushingSessions = chp['flushingSessions'] as Map<string, unknown>;
    const pendingStreamDelete = chp['pendingStreamDelete'] as Set<string>;

    // Turn 1's first flush is live and owns the session's flush marker.
    // 日本語訳: ターン 1 の最初のフラッシュが生きていて、セッションのフラッシュマーカーを所有している。
    setReplyMsgId(ch, 'test-chat', 'msg-A');
    onPromptStart(ch, 'test-chat', 's1', 'msg-A');
    let resolveSend!: (v: MockResponse) => void;
    const sendPromise = new Promise<MockResponse>((r) => {
      resolveSend = r;
    });
    mockSendQQMessage.mockReturnValueOnce(sendPromise);
    onResponseChunk(ch, 'test-chat', 'T1-head ', 's1');
    vi.advanceTimersByTime(2000);
    await drain();
    expect(flushingSessions.has('s1')).toBe(true);

    // Turn 2 supersedes turn 1's entry and ends with a buffered residual
    // while turn 1's marker is still live, so onPromptEnd parks it against
    // that foreign marker.
    // 日本語訳: ターン 2 がターン 1 のエントリを置き換え、ターン 1 のマーカーがまだ生きている間にバッファ済みの残余を持って
    // 終わるので、onPromptEnd はその他人のマーカーに対して保留を設定する。
    setReplyMsgId(ch, 'test-chat', 'msg-B');
    onPromptStart(ch, 'test-chat', 's1', 'msg-B');
    onResponseChunk(ch, 'test-chat', 'T2-RESID', 's1');
    onPromptEnd(ch, 'test-chat', 's1');
    expect(pendingStreamDelete.has('s1')).toBe(true);
    expect(streamState(ch).get('s1')!.buffer).toBe('T2-RESID');

    // A reconnect retires the generation turn 2's idle timer was armed under,
    // so only turn 1's settle can deliver the residual.
    // 日本語訳: 再接続がターン 2 のアイドルタイマーが設定された世代を無効にするので、残余を配信できるのはターン 1 の決着だけ。
    chp['_reconnectId'] = (chp['_reconnectId'] as number) + 1;

    resolveSend(mockResponse(true));
    await drain();
    expect(flushingSessions.has('s1')).toBe(false);

    // The foreign chain's .finally() must hand the parked residual to a fresh
    // idle timer, keeping the park armed for the re-flush's own settle.
    // 日本語訳: 他人のチェーンの .finally() は、保留中の残余を新しいアイドルタイマーに引き渡し、再フラッシュ自身の決着のために
    // 保留を設定したままにしなければならない。
    expect(pendingStreamDelete.has('s1')).toBe(true);
    vi.advanceTimersByTime(2000);
    await drain();
    expect(sentContents()).toContain('T2-RESID');
  });

  // 【補足】空バッファの引き渡し後始末で、保留中のアンカーが回収されることを確認。
  it('reclaims the parked anchor in the empty-buffer hand-off teardown', async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const flushingSessions = chp['flushingSessions'] as Map<string, unknown>;
    const pendingStreamDelete = chp['pendingStreamDelete'] as Set<string>;
    const completedTurns = chp['completedTurns'] as Map<string, number>;
    const sessionAnchors = chp['sessionReplyMsgId'] as Map<
      string,
      { msgId: string; timestamp: number }
    >;
    const seqMap = chp['msgSeqMap'] as Map<string, number>;

    // Turn 1's tail send is suspended and owns the session's flush marker.
    // 日本語訳: ターン 1 の末尾の送信が一時停止し、セッションのフラッシュマーカーを所有している。
    setReplyMsgId(ch, 'test-chat', 'msg-A');
    onPromptStart(ch, 'test-chat', 's1', 'msg-A');
    let resolveSend!: (v: MockResponse) => void;
    const sendPromise = new Promise<MockResponse>((r) => {
      resolveSend = r;
    });
    mockSendQQMessage.mockReturnValueOnce(sendPromise);
    onResponseChunk(ch, 'test-chat', 'T1-head ', 's1');
    vi.advanceTimersByTime(2000);
    await drain();
    expect(flushingSessions.has('s1')).toBe(true);

    // Turn 1's prompt has not ended, so nothing is parked yet. Turn 2
    // supersedes the entry with an empty-buffer one (the only public-API shape
    // that reaches this defensive branch), then parks it by ending while turn
    // 1's marker is still live. No chat-level reply anchor is set for turn 2,
    // so the msg_seq cascade is observable.
    // 日本語
    // ターン 1 のプロンプトはまだ終わっていないので、まだ何も保留されていない。ターン 2 は空バッファのエントリで
    // それを置き換え（この防御的な分岐に到達する唯一の公開 API の形）、ターン 1 のマーカーがまだ生きている間に
    // 終了して保留にする。ターン 2 にはチャット単位の返信アンカーを設定しないので、msg_seq の連鎖削除が観測できる。
    onPromptStart(ch, 'test-chat', 's1', 'msg-B');
    onResponseChunk(ch, 'test-chat', '', 's1');
    // Turn 2's completion has run and recorded its turn; onPromptStart already
    // cleared the record for the turn bump, so re-seed it to model the
    // completed turn whose empty-buffer teardown the chain must settle.
    // 日本語訳: ターン 2 の完了処理は実行されてターンを記録した。onPromptStart はターンを進めるために既に記録を
    // クリアしたので、チェーンが決着させるべき空バッファ後始末を持つ「完了済みターン」を再現するため再設定する。
    completedTurns.set('s1', 2);
    onPromptEnd(ch, 'test-chat', 's1');
    expect(pendingStreamDelete.has('s1')).toBe(true);
    expect(streamState(ch).get('s1')!.buffer).toBe('');
    seqMap.set('msg-B', 3);

    // Turn 1 settles: the hand-off sees a parked entry with no residual and
    // runs the terminal teardown, which owes the parked turn an
    // identity-gated anchor release.
    // 日本語訳: ターン 1 が決着する: 引き渡しは残余のない保留エントリを見て最終後始末を実行し、それは保留中のターンに
    // 同一性でゲートされたアンカー解放を行う義務がある。
    resolveSend(mockResponse(true));
    await drain();

    expect(streamState(ch).has('s1')).toBe(false);
    expect(pendingStreamDelete.has('s1')).toBe(false);
    expect(sessionAnchors.has('s1')).toBe(false);
    // The release ran after the timer was cleared: had the armed idle timer
    // still been visible, the release guard would have kept the counter.
    // 日本語訳: 解放はタイマーがクリアされた後に実行された: 設定済みのアイドルタイマーがまだ見えていたら、
    // 解放ガードはカウンターを保持していたはず。
    expect(seqMap.has('msg-B')).toBe(false);
    // The empty-buffer parked settle drops the completed turn's record too.
    // 日本語訳: 空バッファの保留決着は、完了済みターンの記録も削除する。
    expect(completedTurns.has('s1')).toBe(false);
  });

  // 【補足】保留状態の自己修復（self-heal）が、生きているアイドルタイマーの期限を先延ばしにしないことを確認。
  it('the parked self-heal does not postpone a live idle timer', async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const pendingStreamDelete = chp['pendingStreamDelete'] as Set<string>;

    setReplyMsgId(ch, 'test-chat', 'msg-A');
    onPromptStart(ch, 'test-chat', 's1', 'msg-A');
    let resolveSend!: (v: MockResponse) => void;
    const sendPromise = new Promise<MockResponse>((r) => {
      resolveSend = r;
    });
    mockSendQQMessage.mockReturnValueOnce(sendPromise);
    onResponseChunk(ch, 'test-chat', 'T1-head ', 's1');
    vi.advanceTimersByTime(2000);
    await drain();

    onResponseChunk(ch, 'test-chat', 'T1-resid ', 's1');
    await onResponseComplete(ch, 'test-chat', 'T1-head T1-resid', 's1');
    resolveSend(mockResponse(true));
    await drain();

    // The settle re-armed a live idle timer for the parked residual.
    // 日本語訳: 決着処理が、保留中の残余のために生きたアイドルタイマーを再設定した。
    const parked = streamState(ch).get('s1')!;
    expect(pendingStreamDelete.has('s1')).toBe(true);
    expect(parked.buffer).toBe('T1-resid ');
    expect(parked.timer).not.toBeNull();

    // A successor streams inside that window: the self-heal must leave the
    // live handle alone, or the residual's deadline is pushed out for as long
    // as the successor keeps producing chunks.
    // 日本語
    // その期間内に後継がストリーミングする: 自己修復は生きたハンドルに手を出してはならない。さもないと後継がチャンクを
    // 出し続ける限り、残余の期限が先延ばしされ続ける。
    setReplyMsgId(ch, 'test-chat', 'msg-B');
    onPromptStart(ch, 'test-chat', 's1', 'msg-B');
    vi.advanceTimersByTime(1000);
    onResponseChunk(ch, 'test-chat', 'T2-1', 's1');
    vi.advanceTimersByTime(1000);
    await drain();

    expect(sentContents()).toContain('T1-resid ');
  });

  // 【補足】応答境界が、保留中の残余を破棄せずに保持することを確認。
  it('a response boundary preserves a parked residual instead of destroying it', async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const pendingStreamDelete = chp['pendingStreamDelete'] as Set<string>;

    setReplyMsgId(ch, 'test-chat', 'msg-A');
    onPromptStart(ch, 'test-chat', 's1', 'msg-A');
    let resolveSend!: (v: MockResponse) => void;
    const sendPromise = new Promise<MockResponse>((r) => {
      resolveSend = r;
    });
    mockSendQQMessage.mockReturnValueOnce(sendPromise);
    onResponseChunk(ch, 'test-chat', 'T1-head ', 's1');
    vi.advanceTimersByTime(2000);
    await drain();

    onResponseChunk(ch, 'test-chat', 'T1-resid ', 's1');
    await onResponseComplete(ch, 'test-chat', 'T1-head T1-resid', 's1');
    resolveSend(mockResponse(true));
    await drain();

    // Parked for teardown, residual buffered, live idle timer, marker free.
    // 日本語訳: 後始末のために保留中、残余はバッファ済み、アイドルタイマーは生きていて、マーカーは空いている。
    expect(pendingStreamDelete.has('s1')).toBe(true);
    expect(streamState(ch).get('s1')!.buffer).toBe('T1-resid ');

    // The successor's head is diverted to the side buffer.
    // 日本語訳: 後継のヘッドはサイドバッファへ迂回される。
    setReplyMsgId(ch, 'test-chat', 'msg-B');
    onPromptStart(ch, 'test-chat', 's1', 'msg-B');
    onResponseChunk(ch, 'test-chat', 'T2-1', 's1');

    // A mid-turn boundary arrives while the turn is parked: it must keep the
    // entry and its park (and re-arm the idle timer), not delete the residual
    // that no other path can re-deliver.
    // 日本語
    // ターンの保留中にターン途中の境界が届く: エントリとその保留を保持（そしてアイドルタイマーを再設定）しなければならず、
    // 他のどの経路も再配信できない残余を削除してはならない。
    onResponseBoundary(ch, 'test-chat', 's1');
    expect(streamState(ch).has('s1')).toBe(true);
    expect(pendingStreamDelete.has('s1')).toBe(true);

    vi.advanceTimersByTime(2000);
    await drain();
    expect(sentContents()).toContain('T1-resid ');
  });

  // 【補足】再接続でアイドルタイマーが無効化された保留中の残余が、再設定されて配信されることを確認（Fix D）。
  it('re-arms a parked residual whose idle timer a reconnect retired (Fix D)', async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const pendingStreamDelete = chp['pendingStreamDelete'] as Set<string>;

    // Park a residual with a live idle timer: the head send is suspended,
    // onResponseComplete parks the turn, and the residual arrives behind it.
    // 日本語訳: 生きたアイドルタイマー付きの残余を保留にする: ヘッドの送信が一時停止し、onResponseComplete がターンを保留にし、
    // 残余がその後ろに届く。
    setReplyMsgId(ch, 'test-chat', 'msg-A');
    onPromptStart(ch, 'test-chat', 's1', 'msg-A');
    let resolveSend!: (v: MockResponse) => void;
    const sendPromise = new Promise<MockResponse>((r) => {
      resolveSend = r;
    });
    mockSendQQMessage.mockReturnValueOnce(sendPromise);
    onResponseChunk(ch, 'test-chat', 'T1-head ', 's1');
    vi.advanceTimersByTime(2000);
    await drain();
    onResponseChunk(ch, 'test-chat', 'T1-resid ', 's1');
    await onResponseComplete(ch, 'test-chat', 'T1-head T1-resid', 's1');
    resolveSend(mockResponse(true));
    await drain();

    const parked = streamState(ch).get('s1')!;
    expect(pendingStreamDelete.has('s1')).toBe(true);
    expect(parked.buffer).toBe('T1-resid ');
    expect(parked.timer).not.toBeNull();
    expect(
      (parked as unknown as { timerReconnectId?: number }).timerReconnectId,
    ).toBe(chp['_reconnectId']);

    // A state-preserving generation bump (re-entrant connect) retires that
    // timer. No further chunk arrives, so without the re-arm the residual is
    // stranded and the park stays armed forever.
    // 日本語
    // 状態を保ったままの世代更新（再入した connect）がそのタイマーを無効にする。それ以上チャンクは来ないので、
    // 再設定がなければ残余は取り残され、保留は永久に設定されたままになる。
    chp['_reconnectId'] = (chp['_reconnectId'] as number) + 1;

    vi.advanceTimersByTime(2000); // the old-generation timer fires （日本語訳: 古い世代のタイマーが発火する）
    await drain();
    // Exactly one live timer — the re-armed one. The retired generation's
    // handle is gone, so a leak or a missing re-arm would change this count.
    // 日本語訳: 生きたタイマーはちょうど 1 つ — 再設定されたもの。無効になった世代のハンドルは消えているので、
    // リークや再設定漏れがあればこの数が変わる。
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(2000); // the re-armed timer fires （日本語訳: 再設定されたタイマーが発火する）
    await drain();

    expect(sentContents()).toContain('T1-resid ');
    expect(pendingStreamDelete.has('s1')).toBe(false);
    expect(streamState(ch).has('s1')).toBe(false);
  });

  // 【補足】古い状態の破棄が送信中フラッシュのマーカーを解放しないので、2 本目の並行送信が始まらないことを確認。
  it('a stale-drop does not release the in-flight flush marker, so no second send starts', async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const pendingStreamDelete = chp['pendingStreamDelete'] as Set<string>;

    setReplyMsgId(ch, 'test-chat', 'msg-A');
    onPromptStart(ch, 'test-chat', 's1', 'msg-A');
    onResponseChunk(ch, 'test-chat', 'T1-head ', 's1');
    vi.advanceTimersByTime(2000);
    await drain();
    expect(mockSendQQMessage).toHaveBeenCalledTimes(1);

    let resolveSend!: (v: MockResponse) => void;
    const sendPromise = new Promise<MockResponse>((r) => {
      resolveSend = r;
    });
    mockSendQQMessage.mockReturnValueOnce(sendPromise);
    onResponseChunk(ch, 'test-chat', 'T1-tail ', 's1');
    vi.advanceTimersByTime(2000);
    await drain();
    expect(mockSendQQMessage).toHaveBeenCalledTimes(2); // tail send live （日本語訳: 末尾の送信が生きている）
    onPromptEnd(ch, 'test-chat', 's1');
    expect(pendingStreamDelete.has('s1')).toBe(true);

    // Turn 2 starts; its first chunk supersedes turn 1's parked entry.
    // 日本語訳: ターン 2 が始まり、その最初のチャンクがターン 1 の保留中のエントリを置き換える。
    mockSendQQMessage.mockResolvedValue(mockResponse(true));
    setReplyMsgId(ch, 'test-chat', 'msg-B');
    onPromptStart(ch, 'test-chat', 's1', 'msg-B');
    onResponseChunk(ch, 'test-chat', 'T2-head ', 's1');

    // Turn 2's idle window elapses while turn 1's tail is still unresolved:
    // the ownership-keyed marker must block a second concurrent send.
    // 日本語訳: ターン 1 の末尾がまだ未決着の間にターン 2 のアイドル期間が経過する: 所有者キー付きのマーカーが
    // 2 本目の並行送信を阻止しなければならない。
    vi.advanceTimersByTime(2000);
    await drain();
    expect(mockSendQQMessage).toHaveBeenCalledTimes(2);

    resolveSend(mockResponse(true));
    await drain();
    vi.advanceTimersByTime(2000);
    await drain();
  });

  // 【補足】置き換え済みターンの恒久失敗が、後継の保留フラグを消さないことを確認。
  it("a superseded turn's permanent failure leaves the successor's park flag intact", async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const pendingStreamDelete = chp['pendingStreamDelete'] as Set<string>;

    // Turn 1 head delivers; its tail send is suspended and will fail
    // permanently.
    // 日本語訳: ターン 1 のヘッドが配信される。その末尾の送信は一時停止し、後で恒久的に失敗する。
    setReplyMsgId(ch, 'test-chat', 'msg-A');
    onPromptStart(ch, 'test-chat', 's1', 'msg-A');
    onResponseChunk(ch, 'test-chat', 'T1-head ', 's1');
    vi.advanceTimersByTime(2000);
    await drain();

    let rejectSend!: (e: unknown) => void;
    const sendPromise = new Promise<MockResponse>((_r, rej) => {
      rejectSend = rej;
    });
    mockSendQQMessage.mockReturnValueOnce(sendPromise);
    onResponseChunk(ch, 'test-chat', 'T1-tail ', 's1');
    vi.advanceTimersByTime(2000);
    await drain();
    expect(mockSendQQMessage).toHaveBeenCalledTimes(2);
    onPromptEnd(ch, 'test-chat', 's1'); // parks turn 1 （日本語訳: ターン 1 を保留にする）
    expect(pendingStreamDelete.has('s1')).toBe(true);

    // Turn 2 supersedes turn 1's entry, then parks its own residual while
    // turn 1's tail is still in flight.
    // 日本語訳: ターン 2 がターン 1 のエントリを置き換え、ターン 1 の末尾がまだ送信中の間に自分の残余を保留にする。
    mockSendQQMessage.mockResolvedValue(mockResponse(true));
    setReplyMsgId(ch, 'test-chat', 'msg-B');
    onPromptStart(ch, 'test-chat', 's1', 'msg-B');
    onResponseChunk(ch, 'test-chat', 'T2-text', 's1');
    await onResponseComplete(ch, 'test-chat', 'T2-text', 's1');
    expect(pendingStreamDelete.has('s1')).toBe(true); // turn 2's park （日本語訳: ターン 2 の保留）

    // Turn 1's tail now fails permanently. Its .catch() must not consume
    // turn 2's park flag.
    // 日本語訳: ここでターン 1 の末尾が恒久的に失敗する。その .catch() はターン 2 の保留フラグを消費してはならない。
    rejectSend(new DeliveryError('FALLBACK_FAILED', 'permanent failure'));
    await drain();

    expect(pendingStreamDelete.has('s1')).toBe(true);
  });

  // 【補足】置き換え済みターンの一時的失敗が、後継の保留フラグと配信を壊さないことを確認。
  it("a superseded turn's transient failure leaves the successor's park flag and delivery intact", async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const pendingStreamDelete = chp['pendingStreamDelete'] as Set<string>;

    // Turn 1 head delivers; its tail send is suspended and will reject with a
    // TRANSIENT DeliveryError (RATE_LIMITED is not one of the permanent
    // codes), so this exercises the non-permanent .catch() settle block.
    // 日本語
    // ターン 1 のヘッドが配信される。その末尾の送信は一時停止し、後で「一時的な」DeliveryError で reject される
    // （RATE_LIMITED は恒久的なコードに含まれない）ので、恒久でない .catch() の決着ブロックを実行することになる。
    setReplyMsgId(ch, 'test-chat', 'msg-A');
    onPromptStart(ch, 'test-chat', 's1', 'msg-A');
    onResponseChunk(ch, 'test-chat', 'T1-head ', 's1');
    vi.advanceTimersByTime(2000);
    await drain();

    let rejectSend!: (e: unknown) => void;
    const sendPromise = new Promise<MockResponse>((_r, rej) => {
      rejectSend = rej;
    });
    mockSendQQMessage.mockReturnValueOnce(sendPromise);
    onResponseChunk(ch, 'test-chat', 'T1-tail ', 's1');
    vi.advanceTimersByTime(2000);
    await drain();
    expect(mockSendQQMessage).toHaveBeenCalledTimes(2);
    onPromptEnd(ch, 'test-chat', 's1'); // parks turn 1 （日本語訳: ターン 1 を保留にする）

    // Turn 2 supersedes turn 1's entry, then ends with a buffered residual
    // while turn 1's tail is still in flight: its park flag is armed and its
    // idle timer stays scheduled, so it can deliver once the marker clears.
    // 日本語
    // ターン 2 がターン 1 のエントリを置き換え、ターン 1 の末尾がまだ送信中の間にバッファ済みの残余を持って終わる:
    // その保留フラグは設定され、アイドルタイマーもスケジュールされたままなので、マーカーが空けば配信できる。
    mockSendQQMessage.mockResolvedValue(mockResponse(true));
    setReplyMsgId(ch, 'test-chat', 'msg-B');
    onPromptStart(ch, 'test-chat', 's1', 'msg-B');
    onResponseChunk(ch, 'test-chat', 'T2-TAIL', 's1');
    onPromptEnd(ch, 'test-chat', 's1');
    expect(pendingStreamDelete.has('s1')).toBe(true); // turn 2's park （日本語訳: ターン 2 の保留）

    // Turn 1's tail fails transiently. The transient settle must not consume
    // turn 2's park flag before the ownership check.
    // 日本語訳: ターン 1 の末尾が一時的に失敗する。一時的失敗の決着処理は、所有権チェックの前にターン 2 の保留フラグを
    // 消費してはならない。
    rejectSend(new DeliveryError('RATE_LIMITED', 'rate limited'));
    await drain();
    expect(pendingStreamDelete.has('s1')).toBe(true);

    // Turn 2's residual is still delivered once its timers elapse.
    // 日本語訳: ターン 2 の残余は、そのタイマーが経過すればやはり配信される。
    await vi.advanceTimersByTimeAsync(120_000);
    await drain();
    expect(sentContents()).toContain('T2-TAIL');
  });

  // 【補足】新たな再スタッシュでも、終わったターンの帰属ラベル（[送信者 · タスク]）が保たれることを確認。
  it("keeps the doomed seal's attribution label on a fresh re-stash", async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const orphanBuffer = chp['streamOrphanBuffer'] as Map<
      string,
      { turn: number; text: string; pre?: string; sourceLabel?: string }
    >;
    const pendingStreamDelete = chp['pendingStreamDelete'] as Set<string>;
    const { resolveSend } = await reachStaleStash(ch);

    // Turn 1's chain settles and frees the entry; turn 2's stash remains.
    // 日本語訳: ターン 1 のチェーンが決着してエントリを解放する。ターン 2 のスタッシュは残る。
    resolveSend(mockResponse(true));
    await vi.advanceTimersByTimeAsync(20_000);
    await drain();
    expect(streamState(ch).has('s1')).toBe(false);

    // Seal turn 2's head at a boundary, then drain it into a fresh entry whose
    // chunk carries the sub-agent label the doomed turn wrote under.
    // 日本語訳: ターン 2 のヘッドを境界で封印し、それを新しいエントリへ取り出す。そのチャンクには、終わる運命のターンが
    // 書き込んだときのサブエージェントのラベルが付いている。
    onResponseBoundary(ch, 'test-chat', 's1');
    let rejectDrain!: (e: unknown) => void;
    const drainPromise = new Promise<MockResponse>((_r, rej) => {
      rejectDrain = rej;
    });
    mockSendQQMessage.mockReturnValueOnce(drainPromise);
    onResponseChunk(ch, 'test-chat', 'T2-REST', 's1', undefined, 'SUB-1');
    vi.advanceTimersByTime(2000);
    await drain();
    const drainedState = (
      chp['streamState'] as Map<
        string,
        { sealedPre?: string; sourceLabel?: string }
      >
    ).get('s1')!;
    expect(drainedState.sealedPre).toBe('T2-HEAD ');
    expect(drainedState.sourceLabel).toBe('SUB-1');

    // Turn 2 parks; turn 3 starts WITHOUT emitting a chunk, so it holds no
    // stash of its own and the handoff must take the fresh re-stash arm.
    // 日本語訳: ターン 2 が保留になる。ターン 3 はチャンクを出さずに始まるので自分のスタッシュを持たず、
    // 引き渡しは新規の再スタッシュ分岐を通る。
    onPromptEnd(ch, 'test-chat', 's1');
    expect(pendingStreamDelete.has('s1')).toBe(true);
    setReplyMsgId(ch, 'test-chat', 'msg-C');
    onPromptStart(ch, 'test-chat', 's1', 'msg-C');

    // Turn 2's send fails permanently, so its sealed head is re-stashed for
    // the successor.
    // 日本語訳: ターン 2 の送信が恒久的に失敗するので、その封印済みヘッドは後継のために再スタッシュされる。
    rejectDrain(new DeliveryError('FALLBACK_FAILED', 'permanent failure'));
    await drain();
    expect(streamState(ch).has('s1')).toBe(false);

    // The re-stash must keep the doomed turn's [sender · task] label: the
    // successor's completion reads the identity off the stash, and dropping it
    // would deliver this head as the main agent.
    // 日本語
    // 再スタッシュは終わったターンの [送信者 · タスク] ラベルを保たなければならない: 後継の完了処理はスタッシュから
    // 帰属情報を読むので、それを捨てるとこのヘッドがメインエージェントの発言として配信されてしまう。
    expect(orphanBuffer.get('s1')).toEqual({
      turn: 3,
      text: 'T2-HEAD ',
      pre: 'T2-HEAD ',
      sourceLabel: 'SUB-1',
    });

    // Turn 3 drains the stash and completes: the recovered head must go out
    // under turn 2's label, not the successor's.
    // 日本語訳: ターン 3 がスタッシュを取り出して完了する: 回復したヘッドは後継ではなくターン 2 のラベルで送られなければならない。
    onResponseChunk(ch, 'test-chat', 'T3-HEAD', 's1');
    await onResponseComplete(ch, 'test-chat', 'T3-HEADT3-REST', 's1');
    onPromptEnd(ch, 'test-chat', 's1');
    await drain();
    await vi.advanceTimersByTimeAsync(20_000);
    await drain();
    expect(sentContents().some((c) => c.includes('SUB\\-1'))).toBe(true);
  });
});

// The boundary must seal the live turn's buffer-resident prefix, not
// only the text diverted through streamOrphanBuffer.
// 日本語訳: 境界は、streamOrphanBuffer 経由で迂回されたテキストだけでなく、実行中ターンのバッファ内にある先頭部分も
// 封印しなければならない。
describe('boundary seal for buffer-resident text', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSendQQMessage.mockResolvedValue(mockResponse(true));
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // 【補足】境界の後にフラッシュが恒久失敗しても、境界前の先頭部分が配信されることを確認。
  it('a permanent flush failure after a boundary still delivers the pre-boundary prefix', async () => {
    const ch = makeChannel();
    setReplyMsgId(ch, 'test-chat', 'msg-A');
    onPromptStart(ch, 'test-chat', 's1', 'msg-A');

    // Text enters state.buffer straight from onResponseChunk (NOT via the
    // orphan stash), then a mid-turn boundary clears the bridge's collection.
    // 日本語訳: テキストは（孤立スタッシュ経由ではなく）onResponseChunk から直接 state.buffer に入り、その後ターン途中の
    // 境界がブリッジの収集をクリアする。
    onResponseChunk(ch, 'test-chat', 'PRE-', 's1');
    onResponseBoundary(ch, 'test-chat', 's1');

    // The re-armed idle flush fails permanently.
    // 日本語訳: 再設定されたアイドルフラッシュが恒久的に失敗する。
    mockSendQQMessage.mockRejectedValueOnce(
      new DeliveryError('RETRY_EXHAUSTED', 'permanent failure'),
    );
    vi.advanceTimersByTime(2000);
    await drain();

    // The turn continues and completes with only the post-boundary text in
    // fullText, so the prefix has no other copy.
    // 日本語訳: ターンは続いて完了し、fullText には境界後のテキストしかないので、先頭部分には他にコピーがない。
    onResponseChunk(ch, 'test-chat', 'POST', 's1');
    await onResponseComplete(ch, 'test-chat', 'POST', 's1');
    await drain();

    // Delivered final body must still carry the pre-boundary prefix.
    // 日本語訳: 配信された最終本文は、それでも境界前の先頭部分を含んでいなければならない。
    expect(sentContents().at(-1)).toBe('PRE-POST');
  });
});

// 【補足】送信中のフラッシュが、それより新しい封印（送信開始後の境界で作られたもの）を消してはならないことを検証する。
// 送信は「送信開始時に運んだ封印（carriedSeal）」だけをクリアでき、その後の封印は残余のものだから。
describe('an in-flight flush must not clear a newer seal', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSendQQMessage.mockResolvedValue(mockResponse(true));
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // 【補足】古いフラッシュの送信中に書かれた境界の封印が、再配信されることを確認。
  it('re-delivers a boundary seal written while an older flush was in flight', async () => {
    const ch = makeChannel();
    setReplyMsgId(ch, 'test-chat', 'msg-A');
    onPromptStart(ch, 'test-chat', 's1', 'msg-A');

    // HEAD goes out under a send that stays pending.
    // 日本語訳: HEAD が保留のままの送信で送られる。
    let resolveHead!: (v: MockResponse) => void;
    mockSendQQMessage.mockReturnValueOnce(
      new Promise<MockResponse>((resolve) => {
        resolveHead = resolve;
      }),
    );
    onResponseChunk(ch, 'test-chat', 'HEAD', 's1');
    vi.advanceTimersByTime(2000);
    await drain();

    // More text arrives while HEAD is in flight, and a mid-turn boundary seals
    // it: this seal describes the RESIDUAL, not the payload already in the air.
    // 日本語訳: HEAD の送信中にさらにテキストが届き、ターン途中の境界がそれを封印する: この封印が表すのは残余であって、
    // 既に送信中のペイロードではない。
    onResponseChunk(ch, 'test-chat', 'B', 's1');
    onResponseBoundary(ch, 'test-chat', 's1');

    // HEAD succeeds. Its success path may only clear the seal it carried.
    // 日本語訳: HEAD が成功する。その成功経路がクリアしてよいのは、自分が運んだ封印だけ。
    resolveHead(mockResponse(true));
    await drain();

    // The residual's own flush now fails permanently. The seal is the only
    // copy (the boundary cleared the bridge's collection), so it must be
    // re-stashed and re-delivered rather than dropped with the entry.
    // 日本語
    // 残余自身のフラッシュがここで恒久的に失敗する。封印が唯一のコピー（境界がブリッジの収集をクリアした）なので、
    // エントリと一緒に捨てずに、再スタッシュして再配信しなければならない。
    mockSendQQMessage.mockRejectedValueOnce(
      new DeliveryError('RETRY_EXHAUSTED', 'permanent failure'),
    );
    vi.advanceTimersByTime(2000);
    await drain();
    await onResponseComplete(ch, 'test-chat', 'B', 's1');
    await drain();

    // Three attempts: HEAD, the residual that was rejected, and the re-stash
    // that delivers it. Two would mean the sealed residual was silently lost.
    // 日本語訳: 試行は 3 回: HEAD、拒否された残余、それを配信する再スタッシュ。2 回なら封印済みの残余が黙って失われたことになる。
    expect(sentContents()).toEqual(['HEAD', 'B', 'B']);
  });

  // 【補足】送信中の送信が運んだヘッドを、後の境界が再封印した場合でも回復できることを確認。
  it('recovers a head an in-flight send carried when a later boundary re-sealed', async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const stateMap = chp['streamState'] as Map<string, { sealedPre?: string }>;
    setReplyMsgId(ch, 'test-chat', 'msg-A');
    onPromptStart(ch, 'test-chat', 's1', 'msg-A');

    // HEAD buffers and boundary 1 seals it before the idle flush takes it.
    // 日本語訳: HEAD がバッファされ、アイドルフラッシュが取る前に境界 1 がそれを封印する。
    onResponseChunk(ch, 'test-chat', 'HEAD', 's1');
    onResponseBoundary(ch, 'test-chat', 's1');
    expect(stateMap.get('s1')!.sealedPre).toBe('HEAD');

    // The idle flush sends HEAD with that seal and stays pending.
    // 日本語訳: アイドルフラッシュがその封印付きで HEAD を送り、保留のままになる。
    let rejectHead!: (e: unknown) => void;
    mockSendQQMessage.mockReturnValueOnce(
      new Promise<MockResponse>((_resolve, reject) => {
        rejectHead = reject;
      }),
    );
    vi.advanceTimersByTime(2000);
    await drain();
    expect(stateMap.get('s1')!.sealedPre).toBe('HEAD');

    // New text buffers while HEAD is in flight and boundary 2 seals it: the
    // state's seal now describes the residual 'B', but the seal HEAD actually
    // carried is still the only copy of the opening.
    // 日本語
    // HEAD の送信中に新しいテキストがバッファされ、境界 2 がそれを封印する: 状態の封印はいまや残余 'B' を表すが、
    // HEAD が実際に運んだ封印が依然として冒頭部分の唯一のコピー。
    onResponseChunk(ch, 'test-chat', 'B', 's1');
    onResponseBoundary(ch, 'test-chat', 's1');
    expect(stateMap.get('s1')!.sealedPre).toBe('B');

    // The in-flight HEAD send fails permanently and the entry is dropped.
    // 日本語訳: 送信中の HEAD の送信が恒久的に失敗し、エントリは破棄される。
    rejectHead(new DeliveryError('RETRY_EXHAUSTED', 'permanent failure'));
    await drain();
    expect(stateMap.has('s1')).toBe(false);

    // Both seals have no other copy: the next send must carry the opening too.
    // 日本語訳: どちらの封印にも他のコピーはない: 次の送信は冒頭部分も運ばなければならない。
    await onResponseComplete(ch, 'test-chat', '', 's1');
    expect(sentContents().at(-1)).toBe('HEADB');
  });

  // 【補足】一時的失敗でペイロードが再バッファされたとき、運んだ封印が広げられる（widen）ことを確認。
  it('widens the carried seal when a transient failure re-buffers the payload', async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const stateMap = chp['streamState'] as Map<string, { sealedPre?: string }>;
    setReplyMsgId(ch, 'test-chat', 'msg-A');
    onPromptStart(ch, 'test-chat', 's1', 'msg-A');

    // HEAD buffers and boundary 1 seals it before the idle flush takes it.
    // 日本語訳: HEAD がバッファされ、アイドルフラッシュが取る前に境界 1 がそれを封印する。
    onResponseChunk(ch, 'test-chat', 'HEAD', 's1');
    onResponseBoundary(ch, 'test-chat', 's1');

    // The idle flush sends HEAD with that seal and stays pending.
    // 日本語訳: アイドルフラッシュがその封印付きで HEAD を送り、保留のままになる。
    let rejectHead!: (e: unknown) => void;
    mockSendQQMessage.mockReturnValueOnce(
      new Promise<MockResponse>((_resolve, reject) => {
        rejectHead = reject;
      }),
    );
    vi.advanceTimersByTime(2000);
    await drain();

    // New text buffers while HEAD is in flight and boundary 2 re-seals it.
    // 日本語訳: HEAD の送信中に新しいテキストがバッファされ、境界 2 がそれを再封印する。
    onResponseChunk(ch, 'test-chat', 'B', 's1');
    onResponseBoundary(ch, 'test-chat', 's1');
    expect(stateMap.get('s1')!.sealedPre).toBe('B');

    // A TRANSIENT failure re-buffers 'HEAD' in front of 'B'. Every later
    // give-up site is called without a carried seal, so the seal itself must
    // widen to cover the payload again or the retry exhausts carrying only 'B'.
    // 日本語
    // 「一時的な」失敗で 'HEAD' が 'B' の前に再バッファされる。後で諦めるどの箇所も運んだ封印なしで呼ばれるので、
    // 封印自体をペイロードを再びカバーするよう広げなければならない。さもないとリトライは 'B' だけを運んで上限に達する。
    mockSendQQMessage.mockRejectedValue(new Error('transient'));
    rejectHead(new Error('transient'));
    await drain();
    expect(stateMap.get('s1')!.sealedPre).toBe('HEADB');

    // Retries exhaust; the re-stash then carries the widened seal.
    // 日本語訳: リトライが上限に達する。その後、再スタッシュは広げられた封印を運ぶ。
    await vi.advanceTimersByTimeAsync(60_000);
    await drain();
    mockSendQQMessage.mockResolvedValue(mockResponse(true));
    await onResponseComplete(ch, 'test-chat', '', 's1');
    await drain();
    expect(sentContents().at(-1)).toBe('HEADB');
  });

  // 【補足】保留中のターンが一時的失敗を再バッファする場合も、運んだ封印が広げられることを確認。
  it('widens the carried seal when a parked turn re-buffers a transient failure', async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const pendingStreamDelete = chp['pendingStreamDelete'] as Set<string>;
    setReplyMsgId(ch, 'test-chat', 'msg-A');
    onPromptStart(ch, 'test-chat', 's1', 'msg-A');

    onResponseChunk(ch, 'test-chat', 'HEAD', 's1');
    onResponseBoundary(ch, 'test-chat', 's1');
    let rejectHead!: (e: unknown) => void;
    mockSendQQMessage.mockReturnValueOnce(
      new Promise<MockResponse>((_resolve, reject) => {
        rejectHead = reject;
      }),
    );
    vi.advanceTimersByTime(2000);
    await drain();

    onResponseChunk(ch, 'test-chat', 'B', 's1');
    onResponseBoundary(ch, 'test-chat', 's1');

    // The turn ends while HEAD is in flight, so the rejection takes the
    // parked-branch re-buffer.
    // 日本語訳: HEAD の送信中にターンが終わるので、拒否は保留分岐の再バッファを通る。
    onPromptEnd(ch, 'test-chat', 's1');
    expect(pendingStreamDelete.has('s1')).toBe(true);

    // The retries fail transiently; exhaustion hands the seal off with no
    // carried seal, so only the widened value can still deliver the head.
    // 日本語訳: リトライは一時的に失敗する。上限到達は運んだ封印なしで封印を引き渡すので、ヘッドをまだ配信できるのは
    // 広げられた値だけ。
    let failures = 0;
    mockSendQQMessage.mockImplementation(() => {
      failures++;
      return failures <= 2
        ? Promise.reject(new Error('transient'))
        : Promise.resolve(mockResponse(true));
    });
    rejectHead(new Error('transient'));
    for (let i = 0; i < 6; i++) {
      await vi.advanceTimersByTimeAsync(8000);
      await drain();
    }
    expect(sentContents().at(-1)).toBe('HEADB');
  });

  // The reachable producer of a widened seal is handOffSealedPre: a doomed
  // predecessor's sealed head is re-stashed tagged with the LIVE turn, and the
  // live turn's own flush is in flight when its onPromptEnd merges that stash.
  // The stash head is the OLDER text — handOffSealedPre documents "the older
  // first, since the seal always covers a later buffer window" — so the merge
  // prepends it to `sealedPre` and to `state.buffer`, and the live send's
  // carriedSeal becomes the widened seal's SUFFIX. These scenarios drive that
  // path through the public hooks only.
  // 日本語
  // 広げられた封印（widened seal）を実際に生み出すのは handOffSealedPre: 終わる運命の前任の封印済みヘッドが
  // 実行中ターンのタグ付きで再スタッシュされ、実行中ターン自身のフラッシュが送信中のときにその onPromptEnd が
  // そのスタッシュを統合する。スタッシュのヘッドは「古い」テキスト — handOffSealedPre の説明どおり「封印は常に
  // 後のバッファ区間をカバーするので古いほうが先」— なので、統合はそれを `sealedPre` と `state.buffer` の前に付け、
  // 実行中の送信の carriedSeal は広げられた封印の「末尾（SUFFIX）」になる。これらのシナリオは公開フックだけで
  // その経路を進める。
  // 【補足】下の describe 内の widenedController は sendQQMessage のモックを差し替え、呼び出しごとに
  // 'pending'（保留）/'ok'/'transient'（一時的失敗）/'permanent'（恒久失敗）の結果を順に返す小さな制御器。
  describe('a widened in-flight seal keeps one order and one copy', () => {
    beforeEach(() => {
      vi.clearAllMocks();
      vi.useFakeTimers();
      vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    });

    afterEach(() => {
      vi.restoreAllMocks();
      vi.useRealTimers();
    });

    type WidenedMode = 'pending' | 'ok' | 'transient' | 'permanent';
    type WidenedPending = {
      resolve: (v: MockResponse) => void;
      reject: (e: unknown) => void;
    };

    function widenedController() {
      const attempts: Array<{ n: number; text: string; outcome: string }> = [];
      const pending: WidenedPending[] = [];
      let seq: WidenedMode[] = [];
      let i = 0;
      mockSendQQMessage.mockImplementation((...args: unknown[]) => {
        const body = args[3] as { markdown?: { content?: string } } | undefined;
        const text = body?.markdown?.content ?? '';
        const mode: WidenedMode = seq[i] ?? 'ok';
        i++;
        attempts.push({ n: i, text, outcome: mode });
        if (mode === 'pending') {
          return new Promise<MockResponse>((resolve, reject) => {
            pending.push({ resolve, reject });
          });
        }
        if (mode === 'ok') return Promise.resolve(mockResponse(true));
        if (mode === 'transient') return Promise.reject(new Error('transient'));
        return Promise.reject(
          new DeliveryError('RETRY_EXHAUSTED', 'permanent failure'),
        );
      });
      return {
        attempts,
        pending,
        setSeq(...s: WidenedMode[]) {
          seq = s;
          i = 0;
        },
      };
    }

    async function settle(steps = 8) {
      for (let k = 0; k < steps; k++) {
        await vi.advanceTimersByTimeAsync(2000);
        await drain();
      }
    }

    /**
     * Reach the widening: turn 1's sealed head 'A' is re-stashed by its permanent
     * failure tagged with turn 2, whose own sealed head 'P' is already on the
     * wire; onPromptEnd's merge then widens the live entry to `sealedPre` 'AP'
     * with `buffer` 'A'.
     *
     * 日本語
     * 封印の拡大（widening）まで進める: ターン 1 の封印済みヘッド 'A' がその恒久失敗によってターン 2 のタグ付きで
     * 再スタッシュされる。ターン 2 自身の封印済みヘッド 'P' は既に送信中。その後 onPromptEnd の統合が実行中のエントリを
     * `sealedPre` 'AP'、`buffer` 'A' に広げる。
     */
    async function scheduleWidening(
      c: ReturnType<typeof widenedController>,
      opts: {
        /** Text that arrives while the widened send is still in flight. （広げられた送信がまだ送信中に届くテキスト） */
        duringFlight?: string;
        /** Fire the boundary hook while that send is still in flight. （その送信がまだ送信中に境界フックを発火させる） */
        boundaryDuringFlight?: boolean;
      } = {},
    ) {
      const ch = makeChannel({ maxFlushRetries: 2 });
      const chp = ch as unknown as Record<string, unknown>;
      const stateMap = chp['streamState'] as Map<
        string,
        {
          turn: number;
          buffer: string;
          sealedPre?: string;
          sealWidenedInFlight?: boolean;
          staleStashPrefix?: number;
          boundaryClearedInFlight?: string;
        }
      >;
      const orphanBuffer = chp['streamOrphanBuffer'] as Map<
        string,
        { turn: number; text: string; pre?: string }
      >;

      setReplyMsgId(ch, 'test-chat', 'msg-A');
      onPromptStart(ch, 'test-chat', 's1', 'msg-A'); // turn 1 （ターン 1）
      onResponseChunk(ch, 'test-chat', 'A', 's1');
      onResponseBoundary(ch, 'test-chat', 's1'); // turn-1 seal 'A' （ターン 1 の封印 'A'）
      await vi.advanceTimersByTimeAsync(2000); // send 1 'A' stays in flight （送信 1 'A' は送信中のまま）
      await drain();

      onResponseChunk(ch, 'test-chat', 'B', 's1'); // buffers during that flight （その送信中にバッファされる）
      c.pending[0].reject(new Error('transient')); // re-buffer 'AB', retry armed （'AB' を再バッファし、リトライを設定）
      await drain();
      await vi.advanceTimersByTimeAsync(2000); // send 2 'AB' stays in flight （送信 2 'AB' は送信中のまま）
      await drain();

      onPromptStart(ch, 'test-chat', 's1', 'msg-A'); // turn 2 supersedes （ターン 2 が置き換える）
      onResponseChunk(ch, 'test-chat', 'P', 's1');
      onResponseBoundary(ch, 'test-chat', 's1'); // turn-2 seal 'P' （ターン 2 の封印 'P'）
      c.pending[1].reject(new DeliveryError('RETRY_EXHAUSTED', 'permanent'));
      await settle(2); // handoff: stash {turn 2, 'A'} in front of turn 2's 'P' （引き渡し: スタッシュ {turn 2, 'A'} をターン 2 の 'P' の前に置く）
      await vi.advanceTimersByTimeAsync(2000); // send 3 'P' stays in flight （送信 3 'P' は送信中のまま）
      await drain();

      if (opts.duringFlight) {
        onResponseChunk(ch, 'test-chat', opts.duringFlight, 's1');
      }
      if (opts.boundaryDuringFlight) {
        onResponseBoundary(ch, 'test-chat', 's1');
      }
      onPromptEnd(ch, 'test-chat', 's1'); // merge widens the live entry （統合が実行中のエントリを広げる）
      return { ch, chp, stateMap, orphanBuffer };
    }

    // 【補足】広げられた送信が恒久失敗したとき、古い前任のヘッドがちょうど 1 回だけ配信されることを確認。
    it('delivers the older predecessor head exactly once when the widened send fails permanently', async () => {
      const c = widenedController();
      c.setSeq('pending', 'pending', 'pending', 'ok', 'ok', 'ok');
      const { stateMap } = await scheduleWidening(c);

      // The merge prepended the older head: the seal reads 'A' then the payload
      // 'P' it already delivered, and the buffer keeps the same A-before-P order.
      // 日本語訳: 統合は古いヘッドを前置した: 封印は 'A' の後に既に配信したペイロード 'P' と読め、
      // バッファも同じ A→P の順序を保つ。
      const state = stateMap.get('s1')!;
      expect(state.sealedPre).toBe('AP');
      expect(state.buffer).toBe('A');
      expect(state.sealWidenedInFlight).toBe(true);
      // Explicit marker for where the prepended head ends: the failed payload's
      // re-buffer has to slot in after it, and no text comparison can find it.
      // 日本語訳: 前置したヘッドがどこで終わるかを示す明示的な目印: 失敗したペイロードの再バッファはその後ろに
      // 入らなければならず、テキスト比較ではその位置を見つけられない。
      expect(state.staleStashPrefix).toBe('A'.length);

      // The widened payload fails PERMANENTLY. The carried 'P' is already the
      // widened seal's suffix, so the permanent arm must not hand it off again:
      // doing so makes handOffSealedPre prepend it a second time and the operator
      // reads 'PAP' (head duplicated) instead of 'AP'.
      // 日本語
      // 広げられたペイロードが「恒久的に」失敗する。運んだ 'P' は既に広げられた封印の末尾なので、恒久分岐はそれを
      // 再び引き渡してはならない: そうすると handOffSealedPre がそれを 2 回目に前置し、運用者は 'AP' ではなく
      // 'PAP'（ヘッドの重複）を読むことになる。
      c.pending[2].reject(new DeliveryError('RETRY_EXHAUSTED', 'permanent'));
      await settle();

      // The predecessor head rides the handoff exactly once: the duplicate the
      // flag gate prevents ('PAP'/'APA') appears in no attempt.
      // 日本語訳: 前任のヘッドは引き渡しにちょうど 1 回だけ乗る: フラグのゲートが防ぐ重複（'PAP' / 'APA'）は
      // どの試行にも現れない。
      expect(c.attempts.map((a) => a.text)).toEqual(['A', 'AB', 'P', 'AP']);
      // The head left the entry with the handoff: the exact sequence above is
      // the whole story, and nothing stays parked to be delivered a second time.
      // 日本語訳: ヘッドは引き渡しとともにエントリを離れた: 上の正確な順序がすべてであり、2 回目に配信されるために
      // 保留されて残るものは何もない。
      expect(stateMap.has('s1')).toBe(false);
    });

    // 【補足】広げられた送信の一時的失敗が封印の順序どおりに再バッファされ、ヘッドが 1 回だけ配信されることを確認。
    it('re-buffers a widened transient failure in the seal order and delivers the head once', async () => {
      const c = widenedController();
      c.setSeq('pending', 'pending', 'pending', 'transient', 'ok', 'ok', 'ok');
      const { stateMap } = await scheduleWidening(c);
      expect(stateMap.get('s1')!.sealedPre).toBe('AP');

      // A TRANSIENT failure re-buffers the widened payload. The prepended head
      // 'A' is the OLDER text and the failed payload 'P' is newer than it, so
      // the buffer must read 'AP' — the seal's order — not the 'PA' a blanket
      // prepend produces. (Read before the retry timer fires: the retry flush
      // empties the buffer again.)
      // 日本語
      // 「一時的な」失敗が広げられたペイロードを再バッファする。前置されたヘッド 'A' は古いテキストで、失敗した
      // ペイロード 'P' はそれより新しいので、バッファは封印の順序どおり 'AP' でなければならない — 一律に前置すると
      // できる 'PA' ではない。（リトライタイマーが発火する前に読む: リトライのフラッシュはバッファを再び空にする。）
      c.pending[2].reject(new Error('transient'));
      await vi.advanceTimersByTimeAsync(0);
      await drain();
      expect(stateMap.get('s1')!.buffer).toBe('AP');
      expect(stateMap.get('s1')!.sealedPre).toBe('AP');

      // The retry then delivers the seal's order: buffer and seal agree, so the
      // predecessor head 'A' rides the payload exactly once and 'PA' — the
      // transposed reading — never appears. (The retry's own attempts are the
      // 'AP' pair: one rejected transiently, one delivered.)
      // 日本語
      // その後、リトライが封印の順序で配信する: バッファと封印が一致するので、前任のヘッド 'A' はペイロードに
      // ちょうど 1 回だけ乗り、転置された読み 'PA' は決して現れない。（リトライ自身の試行は 'AP' の 2 回:
      // 1 回は一時的に拒否され、1 回は配信される。）
      await settle();
      expect(c.attempts.map((a) => a.text)).toEqual([
        'A',
        'AB',
        'P',
        'AP',
        'AP',
      ]);
      // The delivered retry leaves no entry behind: the exactly-once reading of
      // 'A' above is the whole story.
      // 日本語訳: 配信されたリトライはエントリを残さない: 上の 'A' がちょうど 1 回という読みがすべて。
      expect(stateMap.has('s1')).toBe(false);
    });

    // 【補足】広げられた送信の成功時の除去（strip）が残したヘッドを、再配信せずに保持することを確認。
    it('keeps the head the widened success strip leaves instead of re-delivering it', async () => {
      const c = widenedController();
      c.setSeq('pending', 'permanent', 'ok', 'ok', 'ok');
      const ch = makeChannel({ maxFlushRetries: 2 });
      const chp = ch as unknown as Record<string, unknown>;
      const stateMap = chp['streamState'] as Map<
        string,
        {
          buffer: string;
          sealedPre?: string;
          sealWidenedInFlight?: boolean;
          boundaryClearedInFlight?: string;
        }
      >;
      const orphanBuffer = chp['streamOrphanBuffer'] as Map<
        string,
        { turn: number; text: string; pre?: string }
      >;
      setReplyMsgId(ch, 'test-chat', 'msg-A');
      onPromptStart(ch, 'test-chat', 's1', 'msg-A');

      // The live entry buffers 'R' and a boundary fires while no flush is in
      // flight, so the buffer is sealed without any in-flight marker.
      // 日本語訳: 実行中のエントリが 'R' をバッファし、フラッシュが送信中でないときに境界が発火するので、
      // バッファは送信中マーカーなしで封印される。
      onResponseChunk(ch, 'test-chat', 'R', 's1');
      onResponseBoundary(ch, 'test-chat', 's1');
      expect(stateMap.get('s1')!.sealedPre).toBe('R');

      // The idle flush sends 'R' carrying that seal and stays in flight.
      // 日本語訳: アイドルフラッシュがその封印付きで 'R' を送り、送信中のままになる。
      await vi.advanceTimersByTimeAsync(2000);
      await drain();
      expect(c.pending).toHaveLength(1);

      // While that send is in flight, a doomed head 'P' is merged by
      // onPromptEnd's stash drain. The merge PREPENDS the older head, so the
      // entry reads 'PR': the carried 'R' is the widened seal's suffix.
      // 日本語
      // その送信中に、終わる運命のヘッド 'P' が onPromptEnd のスタッシュ取り出しで統合される。統合は古いヘッドを
      // 「前置」するので、エントリは 'PR' と読める: 運んだ 'R' は広げられた封印の末尾。
      orphanBuffer.set('s1', { turn: 1, text: 'P', pre: 'P' });
      onPromptEnd(ch, 'test-chat', 's1');
      expect(stateMap.get('s1')!.sealedPre).toBe('PR');
      expect(stateMap.get('s1')!.sealWidenedInFlight).toBe(true);

      // The in-flight send SUCCEEDS, so 'R' is on the wire. The success arm
      // must strip the delivered suffix and keep only 'P' — its only copy.
      // Leaving 'PR' sealed makes the residual's give-up site deliver the
      // already-delivered 'R' a second time.
      // 日本語
      // 送信中の送信が「成功」するので、'R' は送信済み。成功分岐は配信済みの末尾を除去し、'P'（唯一のコピー）だけを
      // 残さなければならない。'PR' を封印したままにすると、残余の諦め箇所が配信済みの 'R' を 2 回目に配信してしまう。
      c.pending[0].resolve(mockResponse(true));
      await drain();

      // The residual 'P' is flushed, rejected PERMANENTLY, and handed off: the
      // delivered head reaches the wire exactly once across the sequence.
      // 日本語訳: 残余 'P' はフラッシュされ、「恒久的に」拒否され、引き渡される: 配信済みのヘッドは一連の流れ全体で
      // ちょうど 1 回だけ送信される。
      await settle(4);
      expect(c.attempts.map((a) => a.text)).toEqual(['R', 'P', 'P']);
      // The residual was flushed out of the entry, so 'R' cannot be delivered
      // again from a stash left parked behind the sequence.
      // 日本語訳: 残余はエントリからフラッシュされたので、流れの後ろに保留されて残ったスタッシュから 'R' が
      // 再び配信されることはない。
      expect(orphanBuffer.has('s1')).toBe(false);
    });

    // 【補足】広げられた成功時の除去が、残余の封印を狭めて（narrow）捨ててしまわないことを確認。
    it('never narrows a residual seal the widened success strip would otherwise drop', async () => {
      // This state IS reachable through the public hooks: a chunk that arrives
      // during the widened flight and a boundary that captures it record
      // 'residual' while the seal is widened (see the boundary test below). The
      // test pins the widened success arm's 'residual' guard by setting the
      // marker directly, so the assertion is immune to hook ordering. The guard
      // is load-bearing: without it the success arm strips the residual away and
      // the give-up site drops its only copy.
      // 日本語
      // この状態は公開フックを通じて「到達可能」: 広げられた送信中に届いたチャンクと、それを取り込む境界が、封印が
      // 広げられている間に 'residual' を記録する（下の境界テスト参照）。このテストはマーカーを直接設定することで
      // 広げられた成功分岐の 'residual' ガードを固定し、アサーションがフックの順序に左右されないようにしている。
      // このガードは重要（load-bearing）: これがないと成功分岐が残余を除去してしまい、諦め箇所がその唯一のコピーを捨てる。
      const c = widenedController();
      c.setSeq('pending', 'pending', 'pending', 'transient', 'transient', 'ok');
      const { chp, stateMap } = await scheduleWidening(c);
      const state = stateMap.get('s1')!;
      expect(state.sealedPre).toBe('AP');
      expect(state.sealWidenedInFlight).toBe(true);
      expect(state.buffer).toBe('A');

      // The cell: a widened seal AND a residual marker on the same flight. The
      // sealed value is the residual's only copy.
      // 日本語訳: このセル: 同じ送信で、広げられた封印「と」残余マーカーの両方がある。封印された値が残余の唯一のコピー。
      state.boundaryClearedInFlight = 'residual';
      state.sealedPre = 'AP';

      c.pending[2].resolve(mockResponse(true));
      await drain();
      // The guard keeps it: narrowed here, the residual would be dropped.
      // 日本語訳: ガードがそれを保持する: ここで狭めると残余は捨てられてしまう。
      expect(state.sealedPre).toBe('AP');

      // The kept seal is delivered, once, as the only resolved send — and the
      // entry leaves nothing parked behind it.
      // 日本語訳: 保持された封印は唯一の resolve された送信として 1 回だけ配信され、エントリは後ろに何も保留を残さない。
      await settle(8);
      expect(
        c.attempts.filter((a) => a.outcome === 'ok').map((a) => a.text),
      ).toEqual(['AP']);
      expect(stateMap.has('s1')).toBe(false);
      expect(
        (chp['streamOrphanBuffer'] as Map<string, unknown>).has('s1'),
      ).toBe(false);

      // The same widened state WITHOUT the residual marker is where the strip
      // does its own work: the delivered suffix 'P' goes and the prepended head
      // 'A' — its only copy — stays, then reaches the wire once. This cell is
      // what makes the test a witness for the widened strip itself: on a tree
      // without it the 'residual' cell above also reads 'AP', for the wrong
      // reason (nothing ever narrows), so neither cell may be dropped.
      // 日本語
      // 残余マーカーが「ない」同じ広げられた状態こそ、除去が本来の仕事をする場面: 配信済みの末尾 'P' は消え、
      // 前置されたヘッド 'A'（唯一のコピー）は残り、その後 1 回送信される。このセルがあることで、このテストは
      // 広げられた除去そのものの証人（witness）になる: 除去がないツリーでは上の 'residual' セルも 'AP' と読めるが、
      // それは間違った理由（何も狭めない）によるので、どちらのセルも削ってはならない。
      const c2 = widenedController();
      c2.setSeq('pending', 'pending', 'pending', 'ok', 'ok', 'ok');
      const second = await scheduleWidening(c2);
      const plain = second.stateMap.get('s1')!;
      expect(plain.sealedPre).toBe('AP');
      expect(plain.sealWidenedInFlight).toBe(true);

      c2.pending[2].resolve(mockResponse(true));
      await drain();
      expect(plain.sealedPre).toBe('A');

      await settle(8);
      expect(
        c2.attempts.filter((a) => a.outcome === 'ok').map((a) => a.text),
      ).toEqual(['A']);
      expect(second.stateMap.has('s1')).toBe(false);
    });

    // 【補足】広げられた送信の一時的失敗が、送信中に届いた新しいチャンクをはさんで封印の順序どおりに再バッファされることを確認。
    it('re-buffers a widened transient failure in the seal order around a newer in-flight chunk', async () => {
      const c = widenedController();
      c.setSeq('pending', 'pending', 'pending', 'ok', 'ok', 'ok');
      // 'C' arrives while the widened 'P' send is still in flight, so the
      // buffer holds the OLDER stashed head 'A' followed by the newer 'C'.
      // 日本語訳: 広げられた 'P' の送信がまだ送信中に 'C' が届くので、バッファは古いスタッシュ済みヘッド 'A' の後に
      // 新しい 'C' を持つ。
      const { stateMap } = await scheduleWidening(c, { duringFlight: 'C' });
      expect(stateMap.get('s1')!.sealedPre).toBe('AP');

      // The transient failure re-buffers the payload BETWEEN the two portions,
      // exactly as the seal reads: 'A' + 'P' + 'C'. A blanket append would give
      // 'CAP'; the previous bug gave 'ACP'. Neither is the seal's order.
      // 日本語
      // 一時的失敗はペイロードを 2 つの部分の「間」に再バッファする。封印の読みどおり 'A' + 'P' + 'C'。
      // 一律の追記だと 'CAP'、以前のバグでは 'ACP' になっていた。どちらも封印の順序ではない。
      c.pending[2].reject(new Error('transient'));
      await vi.advanceTimersByTimeAsync(0);
      await drain();
      expect(stateMap.get('s1')!.buffer).toBe('APC');
      // And the reconstruction consumes the length marker: it has served its
      // one purpose and the retry must not reorder against it again.
      // 日本語訳: そして再構築は長さの目印を消費する: それは唯一の目的を果たしたので、リトライが再びそれに基づいて
      // 並べ替えてはならない。
      expect(stateMap.get('s1')!.staleStashPrefix).toBeUndefined();

      // The retry delivers the seal's order, head first, exactly once.
      // 日本語訳: リトライは封印の順序で、ヘッドを先頭にちょうど 1 回配信する。
      await settle();
      expect(c.attempts.map((a) => a.text)).toEqual(['A', 'AB', 'P', 'APC']);
      expect(
        c.attempts.filter((a) => a.outcome === 'ok').map((a) => a.text),
      ).toEqual(['APC']);
      expect(stateMap.has('s1')).toBe(false);
    });

    // 【補足】送信中に届いた新しいチャンクが失敗したペイロードと同じ文字で始まっていても、1 文字も落とさないことを確認。
    it('does not drop a character when the newer in-flight chunk starts with the failed payload', async () => {
      const c = widenedController();
      c.setSeq('pending', 'pending', 'pending', 'ok', 'ok', 'ok');
      // The newer chunk 'PZ' begins with the failed payload's own text 'P'.
      // 日本語訳: 新しいチャンク 'PZ' は失敗したペイロード自身のテキスト 'P' で始まる。
      const { stateMap } = await scheduleWidening(c, { duringFlight: 'PZ' });
      expect(stateMap.get('s1')!.sealedPre).toBe('AP');

      c.pending[2].reject(new Error('transient'));
      await vi.advanceTimersByTimeAsync(0);
      await drain();
      // 'A' + 'P' + 'PZ': the 'P' inside the newer chunk is real text, not a
      // second copy of the payload. Stripping it (a startsWith/dedup test on
      // the buffer) loses one character and yields 'AZP'.
      // 日本語訳: 'A' + 'P' + 'PZ': 新しいチャンク内の 'P' は本物のテキストで、ペイロードの 2 つ目のコピーではない。
      // それを除去する（バッファに対する startsWith / 重複排除の判定）と 1 文字失われて 'AZP' になる。
      expect(stateMap.get('s1')!.buffer).toBe('APPZ');

      await settle();
      expect(c.attempts.map((a) => a.text)).toEqual(['A', 'AB', 'P', 'APPZ']);
      expect(
        c.attempts.filter((a) => a.outcome === 'ok').map((a) => a.text),
      ).toEqual(['APPZ']);
      expect(stateMap.has('s1')).toBe(false);
    });

    // 【補足】広げられた送信中に届いたチャンクの前に、スタッシュ済みヘッドが前置されることを確認。
    it('prepends the stashed head in front of chunks that arrived during the widened flight', async () => {
      // The in-flight chunk makes the merge target non-empty, which is the only
      // way the merge DIRECTION is observable: prepending the OLDER stashed head
      // gives 'AC' (matching the widened seal 'AP'), appending it gives 'CA'.
      // 日本語
      // 送信中のチャンクが統合先を空でなくする。それが統合の「方向」を観測できる唯一の方法: 古いスタッシュ済みヘッドを
      // 前置すると 'AC'（広げられた封印 'AP' と一致）、追記すると 'CA' になる。
      const c = widenedController();
      c.setSeq('pending', 'pending', 'pending', 'ok', 'ok', 'ok');
      const { stateMap } = await scheduleWidening(c, { duringFlight: 'C' });
      const state = stateMap.get('s1')!;
      expect(state.sealedPre).toBe('AP');
      expect(state.buffer).toBe('AC');
      expect(state.staleStashPrefix).toBe('A'.length);
      expect(state.sealWidenedInFlight).toBe(true);

      // The recorded marker and the merge direction then agree with the helper:
      // the failed payload lands between the head and the newer chunk.
      // 日本語訳: 記録されたマーカーと統合の方向が、ヘルパーと一致する: 失敗したペイロードはヘッドと新しいチャンクの間に入る。
      c.pending[2].reject(new Error('transient'));
      await vi.advanceTimersByTimeAsync(0);
      await drain();
      expect(stateMap.get('s1')!.buffer).toBe('APC');
    });

    // 【補足】送信中に境界が再封印した場合、広げられた区間が封印の順序で再封印されることを確認。
    it('re-seals the widened window in seal order when a boundary re-sealed during the flight', async () => {
      const c = widenedController();
      c.setSeq('pending', 'pending', 'pending', 'transient', 'ok', 'ok');
      // The chunk 'C' arrives during the widened flight and the boundary then
      // captures it as a residual: the boundary overwrites the seal with the
      // buffer it saw ('C'), and onPromptEnd's later merge prepends the OLDER
      // stashed head 'A', so the entry reads 'AC' — but the in-flight payload
      // 'P' is in neither portion.
      // 日本語
      // 広げられた送信中にチャンク 'C' が届き、その後境界がそれを残余として取り込む: 境界は封印を自分が見たバッファ（'C'）で
      // 上書きし、その後 onPromptEnd の統合が古いスタッシュ済みヘッド 'A' を前置するので、エントリは 'AC' と読める —
      // しかし送信中のペイロード 'P' はどちらの部分にもない。
      const { stateMap } = await scheduleWidening(c, {
        duringFlight: 'C',
        boundaryDuringFlight: true,
      });
      const state = stateMap.get('s1')!;
      expect(state.boundaryClearedInFlight).toBe('residual');
      expect(state.sealedPre).toBe('AC');
      expect(state.buffer).toBe('AC');

      // The boundary did NOT order the whole window: its residual 'AC' holds
      // only the head 'A' and the newer 'C', so a plain prepend reproduces
      // 'P' + 'AC' = 'PAC' — the transposition. The reconstruction must slot
      // the payload between the head and the residual ('A' + 'P' + 'C'), and
      // the boundary arm must extend the seal to that same window rather than
      // overwrite the widened head.
      // 日本語
      // 境界は区間全体を順序付けたわけでは「ない」: その残余 'AC' はヘッド 'A' と新しい 'C' しか持たないので、
      // 素朴な前置は 'P' + 'AC' = 'PAC' — 転置 — を再現してしまう。再構築はペイロードをヘッドと残余の間に入れ
      // （'A' + 'P' + 'C'）、境界分岐は広げられたヘッドを上書きするのではなく、封印を同じ区間まで広げなければならない。
      c.pending[2].reject(new Error('transient'));
      await vi.advanceTimersByTimeAsync(0);
      await drain();
      expect(stateMap.get('s1')!.buffer).toBe('APC');
      expect(stateMap.get('s1')!.sealedPre).toBe('APC');

      await settle();
      expect(c.attempts.map((a) => a.text)).toEqual([
        'A',
        'AB',
        'P',
        'APC',
        'APC',
      ]);
      // The whole window reaches the wire once, in order.
      // 日本語訳: 区間全体が順序どおりに 1 回だけ送信される。
      expect(
        c.attempts.filter((a) => a.outcome === 'ok').map((a) => a.text),
      ).toEqual(['APC']);
      expect(stateMap.has('s1')).toBe(false);
    });

    // 【補足】広げられた統合の前に境界が発火した場合でも、前置されたヘッドが保たれることを確認。
    it('keeps the prepended head when a boundary fires before the widened merge', async () => {
      const c = widenedController();
      c.setSeq('pending', 'pending', 'pending', 'transient', 'ok', 'ok');
      // The boundary fires while the widened send is in flight and the entry's
      // buffer is empty (the flush took it), so it captures no residual and
      // records only the 'payload' marker. onPromptEnd's merge then prepends
      // the OLDER stashed head 'A' in front of the widened seal 'AP' and the
      // buffer 'A'.
      // 日本語
      // 広げられた送信の送信中にエントリのバッファが空の状態（フラッシュが取った）で境界が発火するので、残余は取り込まれず
      // 'payload' マーカーだけが記録される。その後 onPromptEnd の統合が、古いスタッシュ済みヘッド 'A' を広げられた封印
      // 'AP' とバッファ 'A' の前に置く。
      const { stateMap } = await scheduleWidening(c, {
        boundaryDuringFlight: true,
      });
      const state = stateMap.get('s1')!;
      expect(state.boundaryClearedInFlight).toBe('payload');
      expect(state.sealedPre).toBe('AP');
      expect(state.buffer).toBe('A');
      expect(state.sealWidenedInFlight).toBe(true);
      expect(state.staleStashPrefix).toBe('A'.length);

      // The widened send fails transiently. The boundary branch must not read
      // the undelivered window as the payload alone (which overwrites the
      // widened seal with 'P') nor drop the re-buffered head: the whole 'A' +
      // 'P' window is restored and re-sealed in order.
      // 日本語
      // 広げられた送信が一時的に失敗する。境界分岐は、未配信の区間をペイロードだけと読んで（広げられた封印を 'P' で
      // 上書きする）はならず、再バッファしたヘッドを捨ててもならない: 'A' + 'P' の区間全体が復元され、順序どおりに再封印される。
      c.pending[2].reject(new Error('transient'));
      await vi.advanceTimersByTimeAsync(0);
      await drain();
      expect(stateMap.get('s1')!.buffer).toBe('AP');
      expect(stateMap.get('s1')!.sealedPre).toBe('AP');

      // The retry's own failure exhausts the bound and hands the seal off. The
      // prepended head 'A' reaches the wire exactly once, ahead of 'P'. The
      // loss this pins delivered 'P' alone (wire 'P') and dropped 'A' with the
      // buffer.
      // 日本語
      // リトライ自身の失敗で上限に達し、封印が引き渡される。前置されたヘッド 'A' は 'P' より前に、ちょうど 1 回送信される。
      // このテストが固定する損失は、'P' だけを配信し（送信 'P'）、'A' をバッファと一緒に捨てていたもの。
      await settle();
      expect(
        c.attempts
          .filter((a) => a.outcome === 'ok')
          .map((a) => a.text)
          .join(''),
      ).toBe('AP');
      expect(
        c.attempts
          .filter((a) => a.outcome === 'ok')
          .map((a) => a.text)
          .join('')
          .split('')
          .filter((ch) => ch === 'A'),
      ).toHaveLength(1);
      expect(c.attempts.some((a) => a.text === 'PA')).toBe(false);
    });

    // 【補足】広げられた統合前に境界が発火し、その後送信が恒久失敗しても、前置されたヘッドがちょうど 1 回配信されることを確認。
    it('delivers the prepended head exactly once when a boundary fires before the widened merge then the send fails permanently', async () => {
      const c = widenedController();
      c.setSeq('pending', 'pending', 'pending', 'ok', 'ok', 'ok');
      // The boundary fires while the widened 'P' send is in flight and the
      // flush already took the buffer, so it captures no residual and records
      // only the 'payload' marker. onPromptEnd's merge then prepends the OLDER
      // stashed head 'A' in front of the widened seal 'AP' and the buffer 'A'.
      // 日本語
      // 広げられた 'P' の送信中に、フラッシュが既にバッファを取った状態で境界が発火するので、残余は取り込まれず
      // 'payload' マーカーだけが記録される。その後 onPromptEnd の統合が、古いスタッシュ済みヘッド 'A' を
      // 広げられた封印 'AP' とバッファ 'A' の前に置く。
      const { stateMap } = await scheduleWidening(c, {
        boundaryDuringFlight: true,
      });
      const state = stateMap.get('s1')!;
      expect(state.boundaryClearedInFlight).toBe('payload');
      expect(state.sealedPre).toBe('AP');
      expect(state.buffer).toBe('A');

      // The widened send fails PERMANENTLY. The empty residual means the plain
      // payload-plus-residual seal would be 'P' alone, and the head 'A' — the
      // entry buffer's only copy — would be dropped with the entry: the
      // operator reads 'P'. The permanent handoff must seal the same
      // reconstruction the transient arm re-buffers: head + payload + newer.
      // 日本語
      // 広げられた送信が「恒久的に」失敗する。残余が空なので、素朴な「ペイロード + 残余」の封印は 'P' だけになり、
      // ヘッド 'A'（エントリのバッファにある唯一のコピー）はエントリと一緒に捨てられる: 運用者は 'P' を読む。
      // 恒久的な引き渡しは、一時的分岐が再バッファするのと同じ再構築を封印しなければならない: ヘッド + ペイロード + 新しいもの。
      c.pending[2].reject(new DeliveryError('RETRY_EXHAUSTED', 'permanent'));
      await settle();

      // The RESOLVED sends are the wire: the head and the payload each reach it
      // exactly once, head first. Before the fix this read 'P' and 'A' was
      // logged as dropped buffered text.
      // 日本語訳: resolve された送信が実際の送信: ヘッドとペイロードはそれぞれちょうど 1 回、ヘッドが先に届く。
      // 修正前は 'P' と読め、'A' はバッファ済みテキストの破棄としてログに出ていた。
      const wire = c.attempts
        .filter((a) => a.outcome === 'ok')
        .map((a) => a.text)
        .join('');
      expect(wire).toBe('AP');
      expect(wire.split('').filter((ch) => ch === 'A')).toHaveLength(1);
      expect(c.attempts.some((a) => a.outcome === 'ok' && a.text === 'P')).toBe(
        false,
      );
    });

    // 【補足】広げられた統合前に境界が発火し、その後送信が恒久失敗しても、広げられた順序が保たれることを確認。
    it('keeps the widened order when a boundary fires before the widened merge then the send fails permanently', async () => {
      const c = widenedController();
      c.setSeq('pending', 'pending', 'pending', 'ok', 'ok', 'ok');
      // The chunk 'C' arrives during the widened flight and the boundary then
      // captures it as a residual, so the merge reads 'AC' in both the seal and
      // the buffer while the in-flight payload 'P' is in neither portion.
      // 日本語訳: 広げられた送信中にチャンク 'C' が届き、その後境界がそれを残余として取り込むので、統合は封印とバッファの
      // 両方で 'AC' と読め、送信中のペイロード 'P' はどちらの部分にもない。
      const { stateMap } = await scheduleWidening(c, {
        duringFlight: 'C',
        boundaryDuringFlight: true,
      });
      const state = stateMap.get('s1')!;
      expect(state.boundaryClearedInFlight).toBe('residual');
      expect(state.sealedPre).toBe('AC');
      expect(state.buffer).toBe('AC');

      // The widened send fails PERMANENTLY. Sealing payload + residual gives
      // 'PAC': the same characters once each, but the payload transposed in
      // front of the OLDER head. The reconstruction slots the payload between
      // the head and the residual, matching the transient arm — whose order the
      // T4 sibling above pins for this same window.
      // 日本語
      // 広げられた送信が「恒久的に」失敗する。ペイロード + 残余を封印すると 'PAC': 同じ文字が 1 回ずつだが、ペイロードが
      // 古いヘッドの前に転置されている。再構築はペイロードをヘッドと残余の間に入れ、一時的分岐と一致させる —
      // その順序は上の兄弟テスト T4 がこの同じ区間について固定している。
      c.pending[2].reject(new DeliveryError('RETRY_EXHAUSTED', 'permanent'));
      await settle();

      const wire = c.attempts
        .filter((a) => a.outcome === 'ok')
        .map((a) => a.text)
        .join('');
      expect(wire).toBe('APC');
      expect(c.attempts.some((a) => a.text === 'PAC')).toBe(false);
    });

    // 【補足】境界の残余の後に置き換え済みの広げられた送信が失敗しても、1 コピー・1 つの順序が保たれることを確認。
    it('keeps one copy and one order when a superseded widened send fails after a boundary residual', async () => {
      const c = widenedController();
      c.setSeq('pending', 'pending', 'pending', 'ok', 'ok', 'ok');
      // 'C' arrives during the widened 'P' flight and the boundary then captures
      // it as a residual, overwriting the widened seal with 'C'; onPromptEnd's
      // merge prepends the OLDER stashed head, so the entry reads 'AC' for both
      // seal and buffer while the in-flight payload 'P' is in NEITHER portion.
      // 日本語
      // 広げられた 'P' の送信中に 'C' が届き、その後境界がそれを残余として取り込み、広げられた封印を 'C' で上書きする。
      // onPromptEnd の統合が古いスタッシュ済みヘッドを前置するので、エントリは封印・バッファとも 'AC' と読め、
      // 送信中のペイロード 'P' はどちらの部分にも「ない」。
      const { ch, stateMap, orphanBuffer } = await scheduleWidening(c, {
        duringFlight: 'C',
        boundaryDuringFlight: true,
      });
      const state = stateMap.get('s1')!;
      expect(state.boundaryClearedInFlight).toBe('residual');
      expect(state.sealedPre).toBe('AC');
      expect(state.buffer).toBe('AC');
      expect(state.sealWidenedInFlight).toBe(true);

      // A SUCCESSOR supersedes the entry while its widened send is still in
      // flight, so ownsLiveTurn is now false and the permanent failure takes the
      // else branch (the folded-into-seal arm is gated on the live turn). Before
      // the fix that branch suppressed the carried seal and dropped 'P' with the
      // entry: the re-stash read 'AC' and no wire ever carried it.
      // 日本語
      // 広げられた送信がまだ送信中に「後継」がエントリを置き換えるので、ownsLiveTurn は false になり、恒久失敗は
      // else 分岐を通る（封印に織り込む分岐は実行中ターンでゲートされている）。修正前はその分岐が運んだ封印を抑止し、
      // 'P' をエントリと一緒に捨てていた: 再スタッシュは 'AC' と読め、どの送信もそれを運ばなかった。
      onPromptStart(ch, 'test-chat', 's1', 'msg-A'); // turn 3 supersedes （ターン 3 が置き換える）
      c.pending[2].reject(new DeliveryError('RETRY_EXHAUSTED', 'permanent'));
      await settle();

      // The reconstruction slots the payload between the older head 'A' and the
      // residual 'C': one copy of each, in the seal's order. A plain prepend
      // would transpose it ('PAC') and the suppression alone drops it.
      // 日本語訳: 再構築はペイロードを古いヘッド 'A' と残余 'C' の間に入れる: それぞれ 1 コピー、封印の順序で。
      // 素朴な前置だと転置（'PAC'）になり、抑止だけだとそれが捨てられる。
      const stash = orphanBuffer.get('s1')!;
      expect(stash.text).toBe('APC');
      expect(stash.pre).toBe('APC');
      expect(stash.text.split('').filter((ch) => ch === 'P')).toHaveLength(1);
      expect(stash.text).not.toContain('PAC');
      // The superseded entry's payload reached no wire of its own: the only
      // attempts are the three pre-supersede sends.
      // 日本語訳: 置き換え済みエントリのペイロードは、自分の送信としてはどこにも届いていない: 試行は置き換え前の 3 回の送信だけ。
      expect(c.attempts.map((a) => a.text)).toEqual(['A', 'AB', 'P']);
    });

    // 【補足】境界が封印を上書きした後に置き換え済みの広げられた送信が失敗しても、そのペイロードを回復することを確認。
    it('recovers the payload a superseded widened send fails after the boundary overwrote the seal', async () => {
      const c = widenedController();
      c.setSeq('pending', 'pending', 'pending', 'ok', 'ok', 'ok');
      // No chunk arrives during the widened 'P' flight, so onPromptEnd's merge
      // widens the seal to 'AP' with the buffer 'A'. The boundary then fires
      // while that send is still in flight: it captures the buffer as its
      // residual, OVERWRITING the widened seal with 'A' and marking 'residual'.
      // The in-flight payload 'P' is now in neither the seal nor the buffer.
      // 日本語
      // 広げられた 'P' の送信中にチャンクは届かないので、onPromptEnd の統合は封印を 'AP'、バッファを 'A' に広げる。
      // その後、送信がまだ送信中に境界が発火する: バッファを残余として取り込み、広げられた封印を 'A' で「上書き」して
      // 'residual' を記録する。送信中のペイロード 'P' は、いまや封印にもバッファにもない。
      const { ch, stateMap, orphanBuffer } = await scheduleWidening(c);
      const state = stateMap.get('s1')!;
      expect(state.sealedPre).toBe('AP');
      expect(state.buffer).toBe('A');
      expect(state.sealWidenedInFlight).toBe(true);

      onResponseBoundary(ch, 'test-chat', 's1');
      const overwritten = stateMap.get('s1')!;
      expect(overwritten.boundaryClearedInFlight).toBe('residual');
      expect(overwritten.sealedPre).toBe('A');

      // A successor supersedes before the widened send settles, so the permanent
      // failure takes the else branch. Suppressing the carried seal there drops
      // 'P' (the pre-fix re-stash read 'A'); the boundary's residual must be
      // combined with the payload, not replace it.
      // 日本語
      // 広げられた送信が決着する前に後継が置き換えるので、恒久失敗は else 分岐を通る。そこで運んだ封印を抑止すると
      // 'P' が捨てられる（修正前の再スタッシュは 'A' と読めた）。境界の残余はペイロードを置き換えるのではなく、
      // ペイロードと組み合わせなければならない。
      onPromptStart(ch, 'test-chat', 's1', 'msg-A'); // turn 3 supersedes （ターン 3 が置き換える）
      c.pending[2].reject(new DeliveryError('RETRY_EXHAUSTED', 'permanent'));
      await settle();

      const stash = orphanBuffer.get('s1')!;
      expect(stash.text).toBe('AP');
      expect(stash.pre).toBe('AP');
      expect(stash.text.split('').filter((ch) => ch === 'P')).toHaveLength(1);
      expect(stash.text).not.toContain('PAC');
      expect(c.attempts.map((a) => a.text)).toEqual(['A', 'AB', 'P']);
    });

    // 【補足】境界がない場合、置き換え済みの広げられた送信の失敗で封印を作り直さない（重複させない）ことを確認。
    it('does not rebuild a widened seal a superseded send fails with no boundary', async () => {
      const c = widenedController();
      c.setSeq('pending', 'pending', 'pending', 'ok', 'ok', 'ok');
      // 'C' arrives during the widened 'P' flight and NO boundary fires, so the
      // widened seal still ends with the delivered payload ('AP') and the merge
      // leaves the buffer reading 'AC'. The residual marker stays unset.
      // 日本語訳: 広げられた 'P' の送信中に 'C' が届き、境界は発火しないので、広げられた封印は配信済みのペイロードで終わったまま
      // （'AP'）で、統合はバッファを 'AC' のままにする。残余マーカーは未設定のまま。
      const { ch, stateMap, orphanBuffer } = await scheduleWidening(c, {
        duringFlight: 'C',
      });
      const state = stateMap.get('s1')!;
      expect(state.boundaryClearedInFlight).toBeUndefined();
      expect(state.sealedPre).toBe('AP');
      expect(state.buffer).toBe('AC');
      expect(state.sealWidenedInFlight).toBe(true);

      onPromptStart(ch, 'test-chat', 's1', 'msg-A'); // turn 3 supersedes （ターン 3 が置き換える）
      c.pending[2].reject(new DeliveryError('RETRY_EXHAUSTED', 'permanent'));
      await settle();

      // No boundary cleared the collection, so the live seal was not overwritten
      // and already holds the carried head as its suffix. It is handed off
      // untouched: rebuilding the window here would fold in the newer 'C' that
      // the bridge still holds and hand it off a second time. The marker check
      // is what separates this arm from the residual arm above; both cells pin
      // it, so neither may be dropped.
      // 日本語
      // どの境界も収集をクリアしていないので、実行中の封印は上書きされておらず、運んだヘッドを既に末尾として持っている。
      // それはそのまま引き渡される: ここで区間を作り直すと、ブリッジがまだ持っている新しい 'C' を織り込み、2 回目に
      // 引き渡してしまう。マーカーの確認が、この分岐と上の残余分岐を分けるもの。両方のセルがそれを固定しているので、
      // どちらも削ってはならない。
      const stash = orphanBuffer.get('s1')!;
      expect(stash.text).toBe('AP');
      expect(stash.pre).toBe('AP');
      expect(stash.text.split('').filter((ch) => ch === 'P')).toHaveLength(1);
      expect(stash.text).not.toContain('PAC');
    });

    // 【補足】広げられた恒久失敗が「送信中にバッファされて破棄」ではなく「保持」として報告されることを確認。
    it('reports a widened permanent failure as preserved, not buffered in flight', async () => {
      const c = widenedController();
      c.setSeq('pending', 'pending', 'pending', 'ok', 'ok', 'ok');
      // The boundary fires while the widened 'P' send is in flight and the flush
      // already took the buffer, so the entry keeps the widened seal 'AP' and
      // the re-buffered head 'A' — the whole buffer is folded into the handoff.
      // 日本語訳: 広げられた 'P' の送信中に、フラッシュが既にバッファを取った状態で境界が発火するので、エントリは広げられた
      // 封印 'AP' と再バッファされたヘッド 'A' を保つ — バッファ全体が引き渡しに織り込まれる。
      const { stateMap } = await scheduleWidening(c, {
        boundaryDuringFlight: true,
      });
      const state = stateMap.get('s1')!;
      expect(state.sealWidenedInFlight).toBe(true);
      expect(state.boundaryClearedInFlight).toBe('payload');
      expect(state.buffer).toBe('A');

      // Isolate this failure's log line from the earlier handoff's.
      // 日本語訳: この失敗のログ行を、先の引き渡しのログから切り離す。
      vi.mocked(process.stderr.write).mockClear();
      c.pending[2].reject(new DeliveryError('RETRY_EXHAUSTED', 'permanent'));
      await settle();

      const logged = capturedStderr();
      // The widened reconstruction folds the whole buffer into the seal that is
      // delivered below, so nothing in it is lost in flight. The pre-fix
      // arithmetic subtracted only the captured residual and reported this as
      // 'dropping 1 chars buffered in flight' while 'AP' reached the wire.
      // 日本語
      // 広げられた再構築はバッファ全体を下で配信される封印に織り込むので、その中で送信中に失われるものはない。
      // 修正前の計算は取り込んだ残余だけを差し引き、'AP' が送信されているのに 'dropping 1 chars buffered in flight'
      // と報告していた。
      expect(logged).not.toContain('buffered in flight');
      // Qualitative only: the handoff seal in this cell is the two-character
      // 'AP' (three with a residual), while the reported count is the flight
      // payload alone. That 'N chars preserved' arithmetic predates this
      // sequence and under-counts the seal, so pinning the number would
      // enshrine the under-count and break the moment it is corrected.
      // 日本語
      // 定性的な確認のみ: このセルの引き渡し封印は 2 文字の 'AP'（残余があれば 3 文字）だが、報告される数は送信中の
      // ペイロードだけ。その「N chars preserved」の計算はこの流れより前からあり、封印を少なく数えるので、数値を固定すると
      // その過少計上を固定化し、修正した瞬間に壊れてしまう。
      expect(logged).toContain('preserved in the handoff seal');
    });

    // ── Exhaustive enumeration of the widened-window family ──────────────
    //
    // Every reachable combination of boundary marker, entry ownership and
    // flight outcome, for the first widened flight, a retry after a transient
    // failure, and a second retry. `wire` is the concatenated RESOLVED-send
    // text (an attempt that never resolves ok is not on the wire); `stash` is
    // the final handoff seal. On every failure arm the two together must read
    // the window head → payload → newer with each character exactly once.
    // 日本語
    // ── 広げられた区間ファミリーの網羅的な列挙 ──
    // 境界マーカー・エントリの所有・送信結果の到達可能なすべての組み合わせを、最初の広げられた送信、一時的失敗後の
    // リトライ、2 回目のリトライについて列挙する。`wire` は resolve された送信のテキストを連結したもの（ok で resolve
    // しない試行は送信されていない扱い）、`stash` は最終的な引き渡し封印。どの失敗分岐でも、両者を合わせると
    // 区間「ヘッド → ペイロード → 新しいもの」が各文字ちょうど 1 回で読めなければならない。
    // 【補足】it.each にテーブル（行の配列）を渡すと、行ごとに同じテストが実行される（JUnit の @ParameterizedTest に相当）。
    // $label はテスト名に各行の label を埋め込むプレースホルダー。
    describe('enumerates the full widened-window state space', () => {
      type EnumMode = 'pending' | 'ok' | 'transient' | 'permanent';
      type EnumBoundary = 'none' | 'payload' | 'residual';
      type EnumRow = {
        label: string;
        marker: EnumBoundary;
        superseded: boolean;
        outcomes: EnumMode[];
        wire: string[];
        stash: string;
        /** Ideal head → payload → newer reading of wire + stash. （wire + stash の理想的な「ヘッド → ペイロード → 新しいもの」の読み） */
        window: string;
        /**
         * false for a cell whose successful flight already put the payload on
         * the wire before the older head was merged: the head can then only
         * be delivered afterwards, so the reading is 'PA'/'PAC' by
         * construction. Pre-existing on 0b17510ae7 and not a loss — the
         * exactly-once check still applies.
         *
         * 日本語
         * 成功した送信が、古いヘッドが統合される前に既にペイロードを送信してしまったセルでは false: そのとき
         * ヘッドは後からしか配信できないので、読みは構造上 'PA' / 'PAC' になる。0b17510ae7 から既存の挙動で損失ではない —
         * 「ちょうど 1 回」の検査は引き続き適用される。
         */
        ordered?: boolean;
        /** Omit the turn-2 boundary so the widened flight starts seal-less. （ターン 2 の境界を省き、広げられた送信が封印なしで始まるようにする） */
        carrySeal?: boolean;
        /** A chunk that arrives with NO boundary, so it stays in fullText. （境界「なし」で届くチャンク。よって fullText に残る） */
        newer?: string;
        maxFlushRetries?: number;
        /** Clear captured stderr just before the widened flight settles. （広げられた送信が決着する直前に、取り込んだ stderr をクリアする） */
        clearStderrBeforeSettle?: boolean;
      };

      // 【補足】enumController: sendQQMessage のモックを、seq で指定した結果（pending/ok/transient/permanent）を
      // 順に返すものに差し替える。ok で resolve された送信のテキストだけを wire に記録し、「実際に届いた内容」を再現する。
      function enumController(seq: EnumMode[]) {
        const attempts: Array<{ n: number; text: string; mode: EnumMode }> = [];
        const pending: Array<{
          text: string;
          resolve: (v: MockResponse) => void;
          reject: (e: unknown) => void;
        }> = [];
        const wire: string[] = [];
        let i = 0;
        mockSendQQMessage.mockImplementation((...args: unknown[]) => {
          const body = args[3] as
            | { markdown?: { content?: string } }
            | undefined;
          const text = body?.markdown?.content ?? '';
          const mode: EnumMode = seq[i] ?? 'ok';
          i++;
          attempts.push({ n: i, text, mode });
          if (mode === 'pending') {
            return new Promise<MockResponse>((resolve, reject) => {
              pending.push({
                text,
                resolve: (v) => {
                  wire.push(text);
                  resolve(v);
                },
                reject,
              });
            });
          }
          if (mode === 'ok') {
            wire.push(text);
            return Promise.resolve(mockResponse(true));
          }
          if (mode === 'transient') {
            return Promise.reject(new Error('transient'));
          }
          return Promise.reject(
            new DeliveryError('RETRY_EXHAUSTED', 'permanent failure'),
          );
        });
        return { attempts, pending, wire };
      }

      /**
       * Drive the DEEP-RETRY shape to its settle. Turn 1's sealed head 'A' is
       * re-stashed by a permanent failure and merged into turn 2's reply, whose
       * payload 'P' is on the widened flight. The marker shapes what a boundary
       * cleared during that flight; 'residual' adds the newer 'C'.
       *
       * 日本語
       * DEEP-RETRY の形を決着まで進める。ターン 1 の封印済みヘッド 'A' が恒久失敗で再スタッシュされ、ターン 2 の返信に
       * 統合される。その返信のペイロード 'P' は広げられた送信中。マーカーは、その送信中に境界が何をクリアしたかを形づくる。
       * 'residual' なら新しい 'C' が加わる。
       */
      async function enumCell(row: EnumRow) {
        const carrySeal = row.carrySeal ?? true;
        const newer = row.newer ?? (row.marker === 'residual' ? 'C' : '');
        const c = enumController([
          'pending',
          'pending',
          'pending',
          ...row.outcomes.slice(1),
        ]);
        const ch = makeChannel({ maxFlushRetries: row.maxFlushRetries ?? 2 });
        const chp = ch as unknown as Record<string, unknown>;
        const orphanBuffer = chp['streamOrphanBuffer'] as Map<
          string,
          { text: string; pre?: string }
        >;
        setReplyMsgId(ch, 'test-chat', 'msg-A');

        onPromptStart(ch, 'test-chat', 's1', 'msg-A'); // turn 1 （ターン 1）
        onResponseChunk(ch, 'test-chat', 'A', 's1');
        onResponseBoundary(ch, 'test-chat', 's1'); // turn-1 seal 'A' （ターン 1 の封印 'A'）
        await vi.advanceTimersByTimeAsync(2000);
        await drain(); // send 1 'A' in flight （送信 1 'A' は送信中）
        onResponseChunk(ch, 'test-chat', 'B', 's1');
        c.pending[0].reject(new Error('transient')); // re-buffer, retry armed （再バッファし、リトライを設定）
        await drain();
        await vi.advanceTimersByTimeAsync(2000);
        await drain(); // send 2 'AB' in flight （送信 2 'AB' は送信中）
        onPromptStart(ch, 'test-chat', 's1', 'msg-A'); // turn 2 supersedes （ターン 2 が置き換える）
        onResponseChunk(ch, 'test-chat', 'P', 's1');
        if (carrySeal) onResponseBoundary(ch, 'test-chat', 's1'); // seal 'P' （封印 'P'）
        c.pending[1].reject(new DeliveryError('RETRY_EXHAUSTED', 'permanent'));
        await drain(); // handoff: stash {turn 2, 'A'} in front of 'P' （引き渡し: スタッシュ {turn 2, 'A'} を 'P' の前に置く）
        await vi.advanceTimersByTimeAsync(2000);
        await drain(); // send 3 'P' — the widened flight — in flight （送信 3 'P' — 広げられた送信 — は送信中）

        if (row.marker === 'payload') {
          onResponseBoundary(ch, 'test-chat', 's1'); // '' -> marker 'payload' （'' -> マーカー 'payload'）
        } else if (row.marker === 'residual') {
          onResponseChunk(ch, 'test-chat', newer || 'C', 's1');
          onResponseBoundary(ch, 'test-chat', 's1'); // -> marker 'residual' （-> マーカー 'residual'）
        } else if (newer) {
          onResponseChunk(ch, 'test-chat', newer, 's1'); // stays in fullText （fullText に残る）
        }
        onPromptEnd(ch, 'test-chat', 's1'); // merge widens the live entry （統合が実行中のエントリを広げる）

        if (row.superseded) {
          onPromptStart(ch, 'test-chat', 's1', 'msg-A'); // turn 3 （ターン 3）
        }

        const first = row.outcomes[0] ?? 'ok';
        if (row.clearStderrBeforeSettle) {
          vi.mocked(process.stderr.write).mockClear();
        }
        if (first === 'ok') {
          c.pending[2].resolve(mockResponse(true));
        } else if (first === 'permanent') {
          c.pending[2].reject(
            new DeliveryError('RETRY_EXHAUSTED', 'permanent'),
          );
        } else {
          c.pending[2].reject(new Error('transient'));
        }
        for (let k = 0; k < 14; k++) {
          await vi.advanceTimersByTimeAsync(2000);
          await drain();
        }
        const stash = orphanBuffer.get('s1')?.text ?? '';
        return {
          wire: [...c.wire],
          stash,
          // Observables the wire/stash readings do not cover: the entry's
          // teardown, and every attempt the wire never resolved (a transposed
          // re-buffer that a later rebuild corrects is invisible in the wire).
          // 日本語訳: wire / stash の読みではカバーできない観測点: エントリの後始末と、送信が一度も resolve しなかった
          // すべての試行（後の再構築が直す転置された再バッファは wire には見えない）。
          stateHas: (chp['streamState'] as Map<string, unknown>).has('s1'),
          attempts: c.attempts.map((a) => a.text),
          combined: c.wire.join('') + stash,
        };
      }

      async function expectEnumCell(row: EnumRow) {
        const r = await enumCell(row);
        expect(r.wire, row.label).toEqual(row.wire);
        expect(r.stash, row.label).toBe(row.stash);
        // Independent of both readings: the window leaves no entry behind, and
        // the widened reconstruction never charges the ledger for text it kept
        // in the seal (the pre-reconstruction arithmetic did).
        // 日本語訳: どちらの読みとも独立: 区間はエントリを残さず、広げられた再構築は封印に保持したテキストを損失として
        // 計上しない（再構築前の計算は計上していた）。
        expect(r.stateHas, row.label).toBe(false);
        expect(capturedStderr(), row.label).not.toContain('buffered in flight');
        // Each character of the ideal window reaches the operator exactly
        // once, whether it came from the wire or from the stash.
        // 日本語訳: 理想的な区間の各文字は、wire からでも stash からでも、運用者にちょうど 1 回届く。
        expect([...r.combined].sort().join(''), row.label).toBe(
          [...row.window].sort().join(''),
        );
        if (row.ordered !== false) {
          expect(r.combined, row.label).toBe(row.window);
          // Stronger than the resolved reading: no attempt at all — discarded
          // or delivered — ever asked the wire to carry the transposition.
          // 日本語訳: resolve された読みより強い条件: 破棄されたものも配信されたものも含め、どの試行も転置を送信させようとはしていない。
          expect(
            r.attempts.filter((t) => t.includes('PA') || t.includes('PAC')),
            row.label,
          ).toEqual([]);
        }
        return r;
      }

      // 3 markers x {live, superseded} x {permanent, success} — the first
      // widened flight. `none`/`payload` reconstruct 'A' + 'P'; `residual`
      // adds the cleared 'C'. The successful cells are the two readings the
      // merge cannot reorder (the payload is already resolved).
      // 日本語
      // 3 マーカー x {実行中, 置き換え済み} x {恒久失敗, 成功} — 最初の広げられた送信。`none`/`payload` は 'A' + 'P' を
      // 再構築し、`residual` はクリアされた 'C' を加える。成功セルは、統合が並べ替えられない 2 つの読み（ペイロードは既に resolve 済み）。
      const firstFlightRows: EnumRow[] = [];
      for (const marker of ['none', 'payload', 'residual'] as EnumBoundary[]) {
        const window = marker === 'residual' ? 'APC' : 'AP';
        for (const superseded of [false, true]) {
          firstFlightRows.push({
            label: `${marker}/superseded=${superseded}/permanent`,
            marker,
            superseded,
            outcomes: ['permanent'],
            wire: superseded ? [] : [window],
            stash: superseded ? window : '',
            window,
          });
          firstFlightRows.push({
            label: `${marker}/superseded=${superseded}/success`,
            marker,
            superseded,
            outcomes: ['ok'],
            wire: marker === 'residual' ? ['P', 'AC'] : ['P', 'A'],
            stash: '',
            window,
            ordered: false,
          });
        }
      }

      // 3 markers x {live, superseded} x retry {ok, permanent, exhausted}.
      // 日本語訳: 3 マーカー x {実行中, 置き換え済み} x リトライ {ok, 恒久失敗, 上限到達}。
      const retryRows: EnumRow[] = [];
      for (const marker of ['none', 'payload', 'residual'] as EnumBoundary[]) {
        const window = marker === 'residual' ? 'APC' : 'AP';
        for (const superseded of [false, true]) {
          for (const retry of ['ok', 'permanent', 'transient'] as EnumMode[]) {
            const deliveredHere = !superseded || retry === 'ok';
            retryRows.push({
              label: `${marker}/superseded=${superseded}/transient->${retry}`,
              marker,
              superseded,
              outcomes: ['transient', retry],
              wire: deliveredHere ? [window] : [],
              stash: deliveredHere ? '' : window,
              window,
            });
          }
        }
      }

      // 3 markers x {live, superseded} x a second retry after two transients.
      // 日本語訳: 3 マーカー x {実行中, 置き換え済み} x 一時的失敗 2 回後の 2 回目のリトライ。
      const secondRetryRows: EnumRow[] = [];
      for (const marker of ['none', 'payload', 'residual'] as EnumBoundary[]) {
        const window = marker === 'residual' ? 'APC' : 'AP';
        for (const superseded of [false, true]) {
          for (const second of ['ok', 'permanent'] as EnumMode[]) {
            const deliveredHere = !superseded || second === 'ok';
            secondRetryRows.push({
              label: `${marker}/superseded=${superseded}/transient->transient->${second}`,
              marker,
              superseded,
              outcomes: ['transient', 'transient', second],
              maxFlushRetries: 3,
              wire: deliveredHere ? [window] : [],
              stash: deliveredHere ? '' : window,
              window,
            });
          }
        }
      }

      // 3 markers x {live, superseded} with no turn-2 seal at all: the widened
      // flight starts `carriedSeal === undefined`, which is the synthesis'
      // third-guard cell. With no boundary (`none`) the payload stays in
      // fullText, so only the head is observable here.
      // 日本語
      // ターン 2 の封印がまったくない 3 マーカー x {実行中, 置き換え済み}: 広げられた送信は `carriedSeal === undefined` で始まり、
      // これは合成処理の 3 つ目のガードのセル。境界なし（`none`）ではペイロードは fullText に残るので、ここで観測できるのはヘッドだけ。
      const noCarrierRows: EnumRow[] = [];
      for (const marker of ['none', 'payload', 'residual'] as EnumBoundary[]) {
        const window =
          marker === 'residual' ? 'APC' : marker === 'payload' ? 'AP' : 'A';
        for (const superseded of [false, true]) {
          for (const mode of [
            ['permanent'],
            ['transient', 'permanent'],
          ] as EnumMode[][]) {
            noCarrierRows.push({
              label: `${marker}/superseded=${superseded}/carrier=undefined/${mode.join(',')}`,
              marker,
              superseded,
              carrySeal: false,
              outcomes: mode,
              wire: superseded ? [] : [window],
              stash: superseded ? window : '',
              window,
            });
          }
        }
      }

      // A newer chunk with NO boundary: the bridge's collection still holds
      // it, so the seal must not weld it in and the final stash must exclude
      // it. (The transient re-buffer of the same shape legitimately re-sends
      // it on the retry, pinned by the 'around a newer in-flight chunk' test
      // above.)
      // 日本語
      // 境界「なし」の新しいチャンク: ブリッジの収集がまだそれを持っているので、封印はそれを溶接してはならず、最終スタッシュも
      // それを除外しなければならない。（同じ形の一時的再バッファでは、リトライ時にそれを正当に再送する。これは上の
      // 'around a newer in-flight chunk' テストで固定されている。）
      const noBoundaryNewerRows: EnumRow[] = [
        {
          label: 'none/newer/first-permanent',
          marker: 'none',
          superseded: false,
          newer: 'C',
          outcomes: ['permanent'],
          wire: ['AP'],
          stash: '',
          window: 'AP',
        },
        {
          label: 'none/newer/superseded/first-permanent',
          marker: 'none',
          superseded: true,
          newer: 'C',
          outcomes: ['permanent'],
          wire: [],
          stash: 'AP',
          window: 'AP',
        },
        {
          label: 'none/newer/retry-permanent',
          marker: 'none',
          superseded: false,
          newer: 'C',
          outcomes: ['transient', 'permanent'],
          wire: ['AP'],
          stash: '',
          window: 'AP',
        },
        {
          label: 'none/newer/superseded/retry-permanent',
          marker: 'none',
          superseded: true,
          newer: 'C',
          outcomes: ['transient', 'permanent'],
          wire: [],
          stash: 'AP',
          window: 'AP',
        },
      ];

      // 【補足】以下の it.each は、上で定義した各行テーブルを expectEnumCell で 1 行ずつ検証する。
      it.each(firstFlightRows)('first flight: $label', async (row: EnumRow) => {
        await expectEnumCell(row);
      });

      it.each(retryRows)('retry flight: $label', async (row: EnumRow) => {
        await expectEnumCell(row);
      });

      it.each(secondRetryRows)('second retry: $label', async (row: EnumRow) => {
        await expectEnumCell(row);
      });

      it.each(noCarrierRows)(
        'no carried seal: $label',
        async (row: EnumRow) => {
          await expectEnumCell(row);
        },
      );

      it.each(noBoundaryNewerRows)(
        'no boundary, newer chunk stays in fullText: $label',
        async (row: EnumRow) => {
          const r = await expectEnumCell(row);
          // Explicit: the newer 'C' is neither on this cell's wire nor in the
          // handoff seal — it is still in the bridge's fullText, which
          // onResponseComplete is the reader for.
          // 日本語訳: 明示的な確認: 新しい 'C' はこのセルの wire にも引き渡し封印にもない — まだブリッジの fullText にあり、
          // それを読むのは onResponseComplete。
          expect(r.wire.join(''), row.label).not.toContain('C');
          expect(r.stash, row.label).not.toContain('C');
        },
      );

      // 【補足】再構築された置き換え済み区間が「破棄」ではなく「保持」として報告されることを確認。
      it('reports the reconstructed superseded window as preserved, not dropped', async () => {
        // The DEEP-NOCARRIER shape: the widened flight starts with no seal at
        // all, a boundary captures the residual 'C', and the successor
        // supersedes before the send fails permanently. The reconstruction
        // re-stashes the whole 'APC' window, so the loss log must not charge
        // the payload as dropped — it is on no wire but it is in the seal.
        // 日本語
        // DEEP-NOCARRIER の形: 広げられた送信は封印なしで始まり、境界が残余 'C' を取り込み、後継が送信の恒久失敗前に
        // 置き換える。再構築は 'APC' 区間全体を再スタッシュするので、損失ログはペイロードを破棄として計上してはならない —
        // それはどの送信にも乗っていないが封印の中にある。
        await expectEnumCell({
          label: 'residual/superseded/carrier=undefined/permanent (log)',
          marker: 'residual',
          superseded: true,
          carrySeal: false,
          outcomes: ['permanent'],
          wire: [],
          stash: 'APC',
          window: 'APC',
          clearStderrBeforeSettle: true,
        });
        const logged = capturedStderr();
        expect(logged).not.toContain('buffered in flight');
        expect(logged).not.toContain('dropping 1 chars');
        expect(logged).toContain('preserved in the handoff seal');
      });
    });
  });

  // 【補足】一時的失敗の送信中に境界がクリアしたペイロード全体が、再封印されることを確認。
  it('re-seals the whole payload a boundary cleared while a transient send was in flight', async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const stateMap = chp['streamState'] as Map<string, { sealedPre?: string }>;
    setReplyMsgId(ch, 'test-chat', 'msg-A');
    onPromptStart(ch, 'test-chat', 's1', 'msg-A');

    // 'HEAD' buffers and boundary 1 seals it.
    // 日本語訳: 'HEAD' がバッファされ、境界 1 がそれを封印する。
    onResponseChunk(ch, 'test-chat', 'HEAD', 's1');
    onResponseBoundary(ch, 'test-chat', 's1');

    // 'B' arrives AFTER the boundary, so the idle drain sends the WIDER payload
    // 'HEADB' while carrying only the seal 'HEAD'.
    // 日本語訳: 'B' は境界の「後」に届くので、アイドルの取り出しは封印 'HEAD' だけを運びながら、より広いペイロード
    // 'HEADB' を送る。
    onResponseChunk(ch, 'test-chat', 'B', 's1');
    let rejectHead!: (e: unknown) => void;
    mockSendQQMessage.mockReturnValueOnce(
      new Promise<MockResponse>((_resolve, reject) => {
        rejectHead = reject;
      }),
    );
    vi.advanceTimersByTime(2000);
    await drain();

    // 'C' arrives and boundary 2 clears the collection, so 'B' — which rode
    // the in-flight payload — is absent from fullText too, not just 'HEAD'.
    // 日本語訳: 'C' が届き、境界 2 が収集をクリアするので、送信中のペイロードに乗っていた 'B' も、'HEAD' だけでなく
    // fullText から消える。
    onResponseChunk(ch, 'test-chat', 'C', 's1');
    onResponseBoundary(ch, 'test-chat', 's1');
    expect(stateMap.get('s1')!.sealedPre).toBe('C');

    mockSendQQMessage.mockRejectedValue(new Error('transient'));
    rejectHead(new Error('transient'));
    await drain();
    expect(stateMap.get('s1')!.sealedPre).toBe('HEADBC');

    // Retries exhaust; the re-stash must carry the whole payload exactly once.
    // 日本語訳: リトライが上限に達する。再スタッシュはペイロード全体をちょうど 1 回運ばなければならない。
    await vi.advanceTimersByTimeAsync(60_000);
    await drain();
    mockSendQQMessage.mockResolvedValue(mockResponse(true));
    await onResponseComplete(ch, 'test-chat', '', 's1');
    await drain();
    // The full sequence, not just the last send: a duplicate completion
    // delivery would append another 'HEADBC' and pass an .at(-1) check.
    // 日本語訳: 最後の送信だけでなく全体の並びを確認する: 完了時の重複配信があると 'HEADBC' がもう 1 つ追加され、
    // .at(-1) のチェックは通ってしまう。
    expect(sentContents()).toEqual(['HEADB', 'HEADBC', 'HEADBC', 'HEADBC']);
  });

  // 【補足】運んだ封印と同じ文字列を繰り返す残余も、再封印されることを確認。
  it('re-seals a residual whose text repeats the carried seal', async () => {
    const ch = makeChannel({ maxFlushRetries: 2 });
    const chp = ch as unknown as Record<string, unknown>;
    const stateMap = chp['streamState'] as Map<string, { sealedPre?: string }>;
    setReplyMsgId(ch, 'test-chat', 'msg-A');
    onPromptStart(ch, 'test-chat', 's1', 'msg-A');

    // 'HEAD' buffers and boundary 1 seals it.
    // 日本語訳: 'HEAD' がバッファされ、境界 1 がそれを封印する。
    onResponseChunk(ch, 'test-chat', 'HEAD', 's1');
    onResponseBoundary(ch, 'test-chat', 's1');

    // The idle drain sends 'HEAD' carrying the seal 'HEAD' and stays pending.
    // 日本語訳: アイドルの取り出しが封印 'HEAD' を運んで 'HEAD' を送り、保留のままになる。
    let rejectHead!: (e: unknown) => void;
    mockSendQQMessage.mockReturnValueOnce(
      new Promise<MockResponse>((_resolve, reject) => {
        rejectHead = reject;
      }),
    );
    vi.advanceTimersByTime(2000);
    await drain();

    // A residual that repeats the head text EXACTLY, sealed by boundary 2. The
    // residual is new text, so a string comparison against the carried seal
    // must not be what decides whether it is appended.
    // 日本語
    // 先頭のテキストを「正確に」繰り返す残余が、境界 2 によって封印される。残余は新しいテキストなので、追記するかどうかを
    // 運んだ封印との文字列比較で決めてはならない。
    onResponseChunk(ch, 'test-chat', 'HEAD', 's1');
    onResponseBoundary(ch, 'test-chat', 's1');
    expect(stateMap.get('s1')!.sealedPre).toBe('HEAD');

    mockSendQQMessage.mockRejectedValue(new Error('transient'));
    rejectHead(new Error('transient'));
    await drain();
    expect(stateMap.get('s1')!.sealedPre).toBe('HEADHEAD');

    await vi.advanceTimersByTimeAsync(60_000);
    await drain();
    mockSendQQMessage.mockResolvedValue(mockResponse(true));
    await onResponseComplete(ch, 'test-chat', '', 's1');
    await drain();
    // The whole collected text, exactly once — not just the failed payload.
    // The full sequence, not just the last send: a duplicated completion
    // delivery would append another 'HEADHEAD' and pass an .at(-1) check.
    // 日本語
    // 収集されたテキスト全体を、ちょうど 1 回 — 失敗したペイロードだけではない。最後の送信だけでなく全体の並びを確認する:
    // 完了時の重複配信があると 'HEADHEAD' がもう 1 つ追加され、.at(-1) のチェックは通ってしまう。
    expect(sentContents()).toEqual(['HEAD', 'HEADHEAD', 'HEADHEAD']);
  });

  // 【補足】ヘッドの送信が成功した場合でも、運んだ封印と同じ文字列の残余の封印が保持されることを確認。
  it('keeps a residual seal that repeats the carried seal when the head send succeeds', async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const stateMap = chp['streamState'] as Map<
      string,
      { sealedPre?: string; boundaryClearedInFlight?: string; buffer?: string }
    >;
    const orphanBuffer = chp['streamOrphanBuffer'] as Map<
      string,
      { turn: number; text: string; pre?: string }
    >;
    setReplyMsgId(ch, 'test-chat', 'msg-A');
    onPromptStart(ch, 'test-chat', 's1', 'msg-A');

    // 'HEAD' buffers, boundary 1 seals it, and the idle drain sends 'HEAD'
    // carrying that seal while the send stays unresolved.
    // 日本語訳: 'HEAD' がバッファされ、境界 1 がそれを封印し、アイドルの取り出しがその封印を運んで 'HEAD' を送り、
    // 送信は未決着のまま。
    onResponseChunk(ch, 'test-chat', 'HEAD', 's1');
    onResponseBoundary(ch, 'test-chat', 's1');
    let resolveHead!: (v: MockResponse) => void;
    mockSendQQMessage.mockReturnValueOnce(
      new Promise<MockResponse>((resolve) => {
        resolveHead = resolve;
      }),
    );
    vi.advanceTimersByTime(2000);
    await drain();

    // The same segment repeats across boundary 2, which re-seals the residual
    // and marks this flight's seal as the residual's — with text that
    // coincides with the carried seal byte for byte.
    // 日本語
    // 同じセグメントが境界 2 をまたいで繰り返され、境界 2 が残余を再封印し、この送信の封印を残余のものとして印を付ける —
    // テキストは運んだ封印とバイト単位で一致する。
    onResponseChunk(ch, 'test-chat', 'HEAD', 's1');
    onResponseBoundary(ch, 'test-chat', 's1');
    const state = stateMap.get('s1')!;
    expect(state.boundaryClearedInFlight).toBe('residual');
    expect(state.sealedPre).toBe('HEAD');

    // The head send SUCCEEDS. The seal now on the state is the residual's only
    // copy, so the success arm must not clear it by string equality.
    // 日本語訳: ヘッドの送信が「成功」する。いま状態にある封印は残余の唯一のコピーなので、成功分岐はそれを
    // 文字列の等価性でクリアしてはならない。
    mockSendQQMessage.mockRejectedValue(new Error('transient'));
    resolveHead(mockResponse(true));
    await drain();
    expect(stateMap.get('s1')!.sealedPre).toBe('HEAD');

    // The residual's own flush then exhausts its retries: its text must still
    // be re-stashed rather than dropped with the entry.
    // 日本語訳: その後、残余自身のフラッシュがリトライを使い切る: そのテキストはエントリと一緒に捨てられずに、
    // 再スタッシュされなければならない。
    await vi.advanceTimersByTimeAsync(60_000);
    await drain();
    expect(orphanBuffer.get('s1')).toEqual({
      turn: 1,
      text: 'HEAD',
      pre: 'HEAD',
    });

    // And completion delivers it, so the repeated segment reaches the wire.
    // 日本語訳: そして完了処理がそれを配信するので、繰り返されたセグメントも送信される。
    mockSendQQMessage.mockResolvedValue(mockResponse(true));
    await onResponseComplete(ch, 'test-chat', '', 's1');
    await drain();
    expect(sentContents().at(-1)).toBe('HEAD');
  });

  // 【補足】恒久失敗の前に境界がクリアしたペイロード全体が、再封印されることを確認。
  it('re-seals the whole payload a boundary cleared before a permanent failure', async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const stateMap = chp['streamState'] as Map<string, { sealedPre?: string }>;
    setReplyMsgId(ch, 'test-chat', 'msg-A');
    onPromptStart(ch, 'test-chat', 's1', 'msg-A');

    onResponseChunk(ch, 'test-chat', 'HEAD', 's1');
    onResponseBoundary(ch, 'test-chat', 's1');
    onResponseChunk(ch, 'test-chat', 'B', 's1');
    let rejectHead!: (e: unknown) => void;
    mockSendQQMessage.mockReturnValueOnce(
      new Promise<MockResponse>((_resolve, reject) => {
        rejectHead = reject;
      }),
    );
    vi.advanceTimersByTime(2000);
    await drain();
    onResponseChunk(ch, 'test-chat', 'C', 's1');
    onResponseBoundary(ch, 'test-chat', 's1');
    expect(stateMap.get('s1')!.sealedPre).toBe('C');

    // The permanent arm re-stashes the seal directly: it must cover the whole
    // payload, not just the seal the send carried.
    // 日本語訳: 恒久分岐は封印を直接再スタッシュする: それは送信が運んだ封印だけでなく、ペイロード全体をカバーしなければならない。
    mockSendQQMessage.mockResolvedValue(mockResponse(true));
    rejectHead(new DeliveryError('RETRY_EXHAUSTED', 'permanent failure'));
    await drain();
    expect(stateMap.has('s1')).toBe(false);

    await onResponseComplete(ch, 'test-chat', '', 's1');
    await drain();
    expect(sentContents().at(-1)).toBe('HEADBC');
  });

  // 【補足】残余がない状態で境界が収集をクリアした場合でも、ペイロードが再封印されることを確認。
  it('re-seals the payload when a boundary cleared the collection with no residual', async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const stateMap = chp['streamState'] as Map<string, { sealedPre?: string }>;
    setReplyMsgId(ch, 'test-chat', 'msg-A');
    onPromptStart(ch, 'test-chat', 's1', 'msg-A');

    onResponseChunk(ch, 'test-chat', 'HEAD', 's1');
    onResponseBoundary(ch, 'test-chat', 's1');
    onResponseChunk(ch, 'test-chat', 'B', 's1');
    let rejectHead!: (e: unknown) => void;
    mockSendQQMessage.mockReturnValueOnce(
      new Promise<MockResponse>((_resolve, reject) => {
        rejectHead = reject;
      }),
    );
    vi.advanceTimersByTime(2000);
    await drain();

    // Boundary 2 fires with an EMPTY residual: no new seal is written, but the
    // collection clear still strips the whole in-flight payload from fullText.
    // 日本語訳: 境界 2 は「空の」残余で発火する: 新しい封印は書かれないが、収集のクリアは送信中のペイロード全体を
    // fullText から取り除く。
    onResponseBoundary(ch, 'test-chat', 's1');
    expect(stateMap.get('s1')!.sealedPre).toBe('HEAD');

    mockSendQQMessage.mockRejectedValue(new Error('transient'));
    rejectHead(new Error('transient'));
    await drain();
    expect(stateMap.get('s1')!.sealedPre).toBe('HEADB');

    await vi.advanceTimersByTimeAsync(60_000);
    await drain();
    mockSendQQMessage.mockResolvedValue(mockResponse(true));
    await onResponseComplete(ch, 'test-chat', '', 's1');
    await drain();
    expect(sentContents().at(-1)).toBe('HEADB');
  });

  // 【補足】境界の後で保留中のターンがペイロードを再バッファする場合も、ペイロード全体が再封印されることを確認。
  it('re-seals the whole payload when a parked turn re-buffers it after a boundary', async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const stateMap = chp['streamState'] as Map<string, { sealedPre?: string }>;
    const pendingStreamDelete = chp['pendingStreamDelete'] as Set<string>;
    setReplyMsgId(ch, 'test-chat', 'msg-A');
    onPromptStart(ch, 'test-chat', 's1', 'msg-A');

    onResponseChunk(ch, 'test-chat', 'HEAD', 's1');
    onResponseBoundary(ch, 'test-chat', 's1');
    onResponseChunk(ch, 'test-chat', 'B', 's1');
    let rejectHead!: (e: unknown) => void;
    mockSendQQMessage.mockReturnValueOnce(
      new Promise<MockResponse>((_resolve, reject) => {
        rejectHead = reject;
      }),
    );
    vi.advanceTimersByTime(2000);
    await drain();

    // The turn ends while 'HEADB' is in flight, so the failure takes the
    // parked-branch re-buffer.
    // 日本語訳: 'HEADB' の送信中にターンが終わるので、失敗は保留分岐の再バッファを通る。
    onPromptEnd(ch, 'test-chat', 's1');
    expect(pendingStreamDelete.has('s1')).toBe(true);

    onResponseChunk(ch, 'test-chat', 'C', 's1');
    onResponseBoundary(ch, 'test-chat', 's1');
    expect(stateMap.get('s1')!.sealedPre).toBe('C');

    let failures = 0;
    mockSendQQMessage.mockImplementation(() => {
      failures++;
      return failures <= 2
        ? Promise.reject(new Error('transient'))
        : Promise.resolve(mockResponse(true));
    });
    rejectHead(new Error('transient'));
    for (let i = 0; i < 6; i++) {
      await vi.advanceTimersByTimeAsync(8000);
      await drain();
    }
    expect(sentContents().at(-1)).toBe('HEADBC');
  });

  // 【補足】古い境界マーカーから、後のペイロードを再封印しないことを確認。
  it('does not re-seal a later payload from a stale boundary marker', async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const stateMap = chp['streamState'] as Map<
      string,
      { sealedPre?: string; buffer: string }
    >;
    setReplyMsgId(ch, 'test-chat', 'msg-A');
    onPromptStart(ch, 'test-chat', 's1', 'msg-A');

    onResponseChunk(ch, 'test-chat', 'HEAD', 's1');
    onResponseBoundary(ch, 'test-chat', 's1');
    onResponseChunk(ch, 'test-chat', 'B', 's1');
    let resolveHead!: (v: MockResponse) => void;
    mockSendQQMessage.mockReturnValueOnce(
      new Promise<MockResponse>((resolve) => {
        resolveHead = resolve;
      }),
    );
    vi.advanceTimersByTime(2000);
    await drain();

    // A residual 'D' arrives and a boundary seals it while 'HEADB' is in
    // flight; that send SUCCEEDS, so the residual seal must survive.
    // 日本語訳: 'HEADB' の送信中に残余 'D' が届き、境界がそれを封印する。その送信は「成功」するので、残余の封印は生き残らなければならない。
    onResponseChunk(ch, 'test-chat', 'D', 's1');
    onResponseBoundary(ch, 'test-chat', 's1');
    expect(stateMap.get('s1')!.sealedPre).toBe('D');
    resolveHead(mockResponse(true));
    await drain();
    expect(stateMap.get('s1')!.sealedPre).toBe('D');

    // 'E' arrives (so it is in fullText) and the residual drain sends the wider
    // 'DE' carrying only 'D', then fails transiently with NO boundary during
    // its flight: the first flight's marker must not re-seal 'E'.
    // 日本語
    // 'E' が届き（よって fullText にある）、残余の取り出しが 'D' だけを運びながらより広い 'DE' を送り、その送信中に
    // 境界が「ない」まま一時的に失敗する: 最初の送信のマーカーが 'E' を再封印してはならない。
    onResponseChunk(ch, 'test-chat', 'E', 's1');
    let rejectTail!: (e: unknown) => void;
    mockSendQQMessage.mockReturnValueOnce(
      new Promise<MockResponse>((_resolve, reject) => {
        rejectTail = reject;
      }),
    );
    vi.advanceTimersByTime(2000);
    await drain();
    mockSendQQMessage.mockRejectedValue(new Error('transient'));
    rejectTail(new Error('transient'));
    await vi.advanceTimersByTimeAsync(60_000);
    await drain();

    mockSendQQMessage.mockResolvedValue(mockResponse(true));
    await onResponseComplete(ch, 'test-chat', 'E', 's1');
    await drain();
    expect(sentContents().at(-1)).toBe('DE');
  });

  // 【補足】再封印マーカーを見逃した場合でも、運んだ封印が広げられることを確認（バックストップ）。
  it('widens the carried seal when a re-seal marker was missed', async () => {
    const ch = makeChannel({ maxFlushRetries: 2 });
    const chp = ch as unknown as Record<string, unknown>;
    const stateMap = chp['streamState'] as Map<
      string,
      { sealedPre?: string; boundaryClearedInFlight?: string; buffer?: string }
    >;
    setReplyMsgId(ch, 'test-chat', 'msg-A');
    onPromptStart(ch, 'test-chat', 's1', 'msg-A');

    // 'HEAD' buffers, a boundary seals it, and the drain takes it with the send
    // still unresolved.
    // 日本語訳: 'HEAD' がバッファされ、境界がそれを封印し、送信が未決着のまま取り出しがそれを持っていく。
    onResponseChunk(ch, 'test-chat', 'HEAD', 's1');
    onResponseBoundary(ch, 'test-chat', 's1');
    let rejectSend!: (e: unknown) => void;
    mockSendQQMessage.mockReturnValueOnce(
      new Promise<MockResponse>((_resolve, reject) => {
        rejectSend = reject;
      }),
    );
    vi.advanceTimersByTime(2000);
    await drain();

    // Direct state for a boundary re-seal whose marker was missed: every live
    // boundary sets boundaryClearedInFlight, so no public path produces this
    // pair. It pins the carried-seal backstop at the re-buffer arms.
    // 日本語
    // マーカーを見逃した境界の再封印を直接状態として作る: 生きた境界はすべて boundaryClearedInFlight を設定するので、
    // この組み合わせを生む公開経路はない。これは再バッファ分岐における「運んだ封印」のバックストップを固定する。
    const state = stateMap.get('s1')!;
    expect(state.boundaryClearedInFlight).toBeUndefined();
    state.sealedPre = 'RESID';
    state.buffer = 'RESID';

    mockSendQQMessage.mockRejectedValue(new Error('transient'));
    rejectSend(new Error('transient'));
    await drain();
    // The carried head is widened onto the seal written during the flight.
    // 日本語訳: 運んだヘッドは、送信中に書かれた封印の上に広げられる。
    expect(state.sealedPre).toBe('HEADRESID');

    await vi.advanceTimersByTimeAsync(60_000);
    await drain();
    mockSendQQMessage.mockResolvedValue(mockResponse(true));
    await onResponseComplete(ch, 'test-chat', '', 's1');
    await drain();
    // And the head rides that payload exactly once. The full sequence, not
    // just the last send: a duplicate completion delivery would append another
    // 'HEADRESID' and pass an .at(-1) check.
    // 日本語
    // そしてヘッドはそのペイロードにちょうど 1 回乗る。最後の送信だけでなく全体の並びを確認する: 完了時の重複配信が
    // あると 'HEADRESID' がもう 1 つ追加され、.at(-1) のチェックは通ってしまう。
    expect(sentContents()).toEqual(['HEAD', 'HEADRESID', 'HEADRESID']);
  });

  // 【補足】恒久失敗で再封印マーカーを見逃した場合でも、運んだ封印を回復することを確認。
  it('recovers the carried seal when a permanent re-seal marker was missed', async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const stateMap = chp['streamState'] as Map<
      string,
      { sealedPre?: string; boundaryClearedInFlight?: string; buffer?: string }
    >;
    const orphanBuffer = chp['streamOrphanBuffer'] as Map<
      string,
      { turn: number; text: string; pre?: string }
    >;
    setReplyMsgId(ch, 'test-chat', 'msg-A');
    onPromptStart(ch, 'test-chat', 's1', 'msg-A');

    // 'HEAD' buffers, a boundary seals it, and the drain takes it with the send
    // still unresolved.
    // 日本語訳: 'HEAD' がバッファされ、境界がそれを封印し、送信が未決着のまま取り出しがそれを持っていく。
    onResponseChunk(ch, 'test-chat', 'HEAD', 's1');
    onResponseBoundary(ch, 'test-chat', 's1');
    let rejectSend!: (e: unknown) => void;
    mockSendQQMessage.mockReturnValueOnce(
      new Promise<MockResponse>((_resolve, reject) => {
        rejectSend = reject;
      }),
    );
    vi.advanceTimersByTime(2000);
    await drain();

    // Direct state for a boundary re-seal whose marker was missed: every live
    // boundary sets boundaryClearedInFlight, so no public path produces this
    // pair. It pins the carried-seal argument the permanent arm passes to
    // handOffSealedPre.
    // 日本語
    // マーカーを見逃した境界の再封印を直接状態として作る: 生きた境界はすべて boundaryClearedInFlight を設定するので、
    // この組み合わせを生む公開経路はない。これは恒久分岐が handOffSealedPre に渡す「運んだ封印」引数を固定する。
    const state = stateMap.get('s1')!;
    expect(state.boundaryClearedInFlight).toBeUndefined();
    state.sealedPre = 'RESID';
    state.buffer = 'RESID';

    rejectSend(new DeliveryError('RETRY_EXHAUSTED', 'permanent failure'));
    await drain();
    // The permanent arm hands the carried head and the live seal off together,
    // head first: the merged stash is the only copy left.
    // 日本語訳: 恒久分岐は運んだヘッドと生きた封印を、ヘッドを先にしてまとめて引き渡す: 統合されたスタッシュが唯一残るコピー。
    expect(state.sealedPre).toBeUndefined();
    expect(orphanBuffer.get('s1')).toEqual({
      turn: 1,
      text: 'HEADRESID',
      pre: 'HEADRESID',
    });

    mockSendQQMessage.mockResolvedValue(mockResponse(true));
    await onResponseComplete(ch, 'test-chat', '', 's1');
    await drain();
    // The recovered head is delivered exactly once, not duplicated. The full
    // sequence, not just the last send: a duplicate delivery would append
    // another 'HEADRESID' and pass an .at(-1) check.
    // 日本語
    // 回復したヘッドは重複せずちょうど 1 回配信される。最後の送信だけでなく全体の並びを確認する: 重複配信があると
    // 'HEADRESID' がもう 1 つ追加され、.at(-1) のチェックは通ってしまう。
    expect(sentContents()).toEqual(['HEAD', 'HEADRESID']);
  });

  // 【補足】フックが抑止された境界が送信中のフラッシュから取り除いた残余を、封印することを確認。
  it('seals the residual a hook-suppressed boundary stripped from a flush in flight', async () => {
    // ChannelBase suppresses onResponseBoundary while a cancel is pending, but
    // the bridge still clears its chunk collection and emits the boundary, so
    // the ungated observer is the only signal and must seal what it stripped.
    // 日本語
    // キャンセル保留中は ChannelBase が onResponseBoundary を抑止するが、ブリッジはそれでもチャンク収集をクリアして
    // 境界を発行するので、ゲートなしの監視者（_bridgeBoundarySeal）が唯一のシグナルとなり、取り除いたものを封印しなければならない。
    const bridge = new EventEmitter();
    const ch = makeChannel(
      { maxFlushRetries: 2 },
      bridge as unknown as Record<string, unknown>,
    );
    const chp = ch as unknown as Record<string, unknown>;
    const stateMap = chp['streamState'] as Map<
      string,
      { sealedPre?: string; boundaryClearedInFlight?: string; buffer?: string }
    >;
    setReplyMsgId(ch, 'test-chat', 'msg-A');
    onPromptStart(ch, 'test-chat', 's1', 'msg-A');

    onResponseChunk(ch, 'test-chat', 'HEAD', 's1');
    onResponseBoundary(ch, 'test-chat', 's1');
    let rejectHead!: (e: unknown) => void;
    mockSendQQMessage.mockReturnValueOnce(
      new Promise<MockResponse>((_resolve, reject) => {
        rejectHead = reject;
      }),
    );
    vi.advanceTimersByTime(2000);
    await drain();

    onResponseChunk(ch, 'test-chat', 'TAIL', 's1');
    bridge.emit('responseBoundary', 's1');
    expect(stateMap.get('s1')!.boundaryClearedInFlight).toBe('residual');
    expect(stateMap.get('s1')!.sealedPre).toBe('TAIL');

    mockSendQQMessage.mockRejectedValue(new Error('transient'));
    rejectHead(new Error('transient'));
    await drain();
    await vi.advanceTimersByTimeAsync(60_000);
    await drain();
    mockSendQQMessage.mockResolvedValue(mockResponse(true));
    await onResponseComplete(ch, 'test-chat', '', 's1');
    await drain();
    expect(sentContents().at(-1)).toBe('HEADTAIL');
  });

  // 【補足】後継の境界の残余を、前任のフラッシュに取り込まないことを確認。
  it('does not capture a successor boundary residual into a predecessor flush', async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const stateMap = chp['streamState'] as Map<
      string,
      { sealedPre?: string; boundaryClearedInFlight?: string; buffer?: string }
    >;
    const flushing = chp['flushingSessions'] as Map<
      string,
      { sealedPre?: string; boundaryClearedInFlight?: string; buffer?: string }
    >;
    setReplyMsgId(ch, 'test-chat', 'msg-A');
    onPromptStart(ch, 'test-chat', 's1', 'msg-A');

    onResponseChunk(ch, 'test-chat', 'HEAD', 's1');
    onResponseBoundary(ch, 'test-chat', 's1');
    onResponseChunk(ch, 'test-chat', 'B', 's1');
    let rejectHead!: (e: unknown) => void;
    mockSendQQMessage.mockReturnValueOnce(
      new Promise<MockResponse>((_resolve, reject) => {
        rejectHead = reject;
      }),
    );
    vi.advanceTimersByTime(2000);
    await drain();

    // A successor turn replaces the stream entry; its boundary must not be
    // captured as the in-flight predecessor's residual.
    // 日本語訳: 後継ターンがストリームエントリを置き換える。その境界を、送信中の前任の残余として取り込んではならない。
    setReplyMsgId(ch, 'test-chat', 'msg-B');
    onPromptStart(ch, 'test-chat', 's1', 'msg-B');
    onResponseChunk(ch, 'test-chat', 'T2', 's1');
    onResponseBoundary(ch, 'test-chat', 's1');
    expect(stateMap.get('s1')!.sealedPre).toBe('T2');
    expect(flushing.get('s1')!.boundaryClearedInFlight).toBe('payload');
    expect(flushing.get('s1')!.sealedPre).toBe('HEAD');

    // The predecessor's permanent failure hands off its own head only, never
    // its payload merged with the successor's residual.
    // 日本語訳: 前任の恒久失敗は自分自身のヘッドだけを引き渡し、後継の残余と統合したペイロードを引き渡すことはない。
    rejectHead(new DeliveryError('RETRY_EXHAUSTED', 'permanent failure'));
    await drain();
    const orphan = (
      chp['streamOrphanBuffer'] as Map<string, { text: string; pre?: string }>
    ).get('s1');
    expect(orphan?.text).toBe('HEAD');
    expect(orphan?.text).not.toContain('HBHEAD');
  });
});

// A settling flush chain must not write shared per-session state once it no
// longer owns the session (onSessionDied tore it down) or the turn (a
// successor replaced it): the dead or superseded text would be prepended to
// an unrelated successor reply.
// 日本語
// 決着中のフラッシュチェーンは、もはやセッション（onSessionDied が破棄した）やターン（後継が置き換えた）を
// 所有していないなら、セッション単位の共有状態に書き込んではならない: 死んだ / 置き換え済みのテキストが、
// 無関係な後継の返信の先頭に付けられてしまうから。
// 【補足】決着するフラッシュチェーンの所有権ゲート（セッション・ターンを今も所有しているか）を検証する。
describe('ownership gates for a settling flush chain', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSendQQMessage.mockResolvedValue(mockResponse(true));
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // 【補足】onSessionDied が破棄したセッションには、封印済みヘッドを再スタッシュしないことを確認。
  it('does not re-stash a sealed head for a session onSessionDied tore down', async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const stateMap = chp['streamState'] as Map<string, { sealedPre?: string }>;
    const orphanBuffer = chp['streamOrphanBuffer'] as Map<string, unknown>;
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    setReplyMsgId(ch, 'test-chat', 'msg-A');
    onPromptStart(ch, 'test-chat', 's1', 'msg-A');

    // A chunk streams, a boundary seals it, and the idle flush takes it with
    // the send still unresolved.
    // 日本語訳: チャンクがストリーミングされ、境界がそれを封印し、送信が未決着のままアイドルフラッシュがそれを持っていく。
    onResponseChunk(ch, 'test-chat', 'DEAD-TURN-HEAD', 's1');
    onResponseBoundary(ch, 'test-chat', 's1');
    let rejectSend!: (e: unknown) => void;
    mockSendQQMessage.mockReturnValueOnce(
      new Promise<MockResponse>((_resolve, reject) => {
        rejectSend = reject;
      }),
    );
    vi.advanceTimersByTime(2000);
    await drain();
    expect(stateMap.get('s1')!.sealedPre).toBe('DEAD-TURN-HEAD');

    // The session dies while that send is in flight: every map the handoff
    // consults is torn down, but the chain still holds the seal.
    // 日本語訳: その送信中にセッションが死ぬ: 引き渡しが参照するマップはすべて破棄されるが、チェーンはまだ封印を持っている。
    ch.onSessionDied('s1');
    expect(orphanBuffer.size).toBe(0);

    mockSendQQMessage.mockRejectedValue(new Error('transient'));
    rejectSend(new Error('transient'));
    await drain();
    await vi.advanceTimersByTimeAsync(60_000);
    await drain();

    // Nothing may be stashed for the dead session: a successor turn would
    // drain it and prepend the dead head to its reply.
    // 日本語訳: 死んだセッションには何もスタッシュしてはならない: 後継ターンがそれを取り出し、死んだヘッドを自分の返信の先頭に付けてしまう。
    expect(orphanBuffer.size).toBe(0);
    // The drop is observable, like every other loss in this file.
    // 日本語訳: この破棄は、このファイルの他のすべての損失と同様に観測可能。
    expect(stderrSpy.mock.calls.map((c) => String(c[0])).join('')).toContain(
      'dropping 14 chars of sealed head for unowned session s1',
    );
    stderrSpy.mockRestore();
  });

  // 【補足】置き換え済みのペイロードを、後継のスタッシュに再封印しないことを確認。
  it('does not re-seal a superseded payload into a successor stash', async () => {
    const ch = makeChannel({ maxFlushRetries: 2 });
    const chp = ch as unknown as Record<string, unknown>;
    const stateMap = chp['streamState'] as Map<
      string,
      { turn: number; sealedPre?: string }
    >;
    const orphanBuffer = chp['streamOrphanBuffer'] as Map<
      string,
      { turn: number; text: string; pre?: string }
    >;
    setReplyMsgId(ch, 'test-chat', 'msg-A');
    onPromptStart(ch, 'test-chat', 's1', 'msg-A');

    // Turn 1 streams 'P' and the drain takes it with the send unresolved.
    // 日本語訳: ターン 1 が 'P' をストリーミングし、送信が未決着のまま取り出しがそれを持っていく。
    onResponseChunk(ch, 'test-chat', 'P', 's1');
    let rejectSend!: (e: unknown) => void;
    mockSendQQMessage.mockReturnValueOnce(
      new Promise<MockResponse>((_resolve, reject) => {
        rejectSend = reject;
      }),
    );
    vi.advanceTimersByTime(2000);
    await drain();

    // 'Q' buffers during the flight, completion parks turn 1, and turn 2
    // starts: its chunks divert into the stash under turn 2.
    // 日本語訳: 送信中に 'Q' がバッファされ、完了処理がターン 1 を保留にし、ターン 2 が始まる: そのチャンクは
    // ターン 2 の所有としてスタッシュに迂回される。
    onResponseChunk(ch, 'test-chat', 'Q', 's1');
    await onResponseComplete(ch, 'test-chat', 'P', 's1');
    setReplyMsgId(ch, 'test-chat', 'msg-B');
    onPromptStart(ch, 'test-chat', 's1', 'msg-B');
    onResponseChunk(ch, 'test-chat', 'T2', 's1');
    expect(orphanBuffer.get('s1')!.text).toBe('T2');

    // A boundary during turn 1's flight marks that superseded entry 'payload',
    // but must not seal anything: a superseded turn's payload is abandoned.
    // 日本語訳: ターン 1 の送信中の境界は、その置き換え済みエントリに 'payload' の印を付けるが、何も封印してはならない:
    // 置き換え済みターンのペイロードは放棄される。
    onResponseBoundary(ch, 'test-chat', 's1');
    const superseded = stateMap.get('s1')!;
    expect(superseded.turn).toBe(1);

    // Turn 1's send now fails transiently: the re-seal must not touch a
    // superseded entry, and on exhaustion nothing of it may reach turn 2's
    // stash.
    // 日本語訳: ここでターン 1 の送信が一時的に失敗する: 再封印は置き換え済みエントリに触れてはならず、上限到達時にも
    // その何もターン 2 のスタッシュに届いてはならない。
    mockSendQQMessage.mockRejectedValue(new Error('transient'));
    rejectSend(new Error('transient'));
    await drain();
    expect(superseded.sealedPre).toBeUndefined();

    await vi.advanceTimersByTimeAsync(60_000);
    await drain();

    expect(orphanBuffer.get('s1')).toEqual({
      turn: 2,
      text: 'T2',
      pre: 'T2',
    });

    // Completion then delivers turn 2's text alone: the superseded 'P' payload
    // must never reach the wire.
    // 日本語訳: その後、完了処理はターン 2 のテキストだけを配信する: 置き換え済みの 'P' ペイロードは決して送信されてはならない。
    mockSendQQMessage.mockResolvedValue(mockResponse(true));
    await onResponseComplete(ch, 'test-chat', '', 's1');
    await drain();
    expect(sentContents().at(-1)).toBe('T2');
  });

  // 【補足】保留していない分岐（non-parked arm）でも、置き換え済みのペイロードを再封印しないことを確認。
  it('does not re-seal a superseded payload in the non-parked arm either', async () => {
    const ch = makeChannel({ maxFlushRetries: 2 });
    const chp = ch as unknown as Record<string, unknown>;
    const stateMap = chp['streamState'] as Map<
      string,
      { turn: number; sealedPre?: string; boundaryClearedInFlight?: string }
    >;
    const orphanBuffer = chp['streamOrphanBuffer'] as Map<string, unknown>;
    setReplyMsgId(ch, 'test-chat', 'msg-A');
    onPromptStart(ch, 'test-chat', 's1', 'msg-A');

    onResponseChunk(ch, 'test-chat', 'P', 's1');
    let rejectSend!: (e: unknown) => void;
    mockSendQQMessage.mockReturnValueOnce(
      new Promise<MockResponse>((_resolve, reject) => {
        rejectSend = reject;
      }),
    );
    vi.advanceTimersByTime(2000);
    await drain();

    onResponseChunk(ch, 'test-chat', 'Q', 's1');
    // Turn 2 starts without a chunk of its own, so turn 1's entry stays in
    // streamState (no park flag): its settlement takes the non-parked arm.
    // 日本語訳: ターン 2 は自分のチャンクなしで始まるので、ターン 1 のエントリは streamState に残る（保留フラグなし）:
    // その決着は保留していない分岐を通る。
    setReplyMsgId(ch, 'test-chat', 'msg-B');
    onPromptStart(ch, 'test-chat', 's1', 'msg-B');
    onResponseBoundary(ch, 'test-chat', 's1');
    const superseded = stateMap.get('s1')!;
    expect(superseded.turn).toBe(1);
    expect(superseded.boundaryClearedInFlight).toBe('payload');

    mockSendQQMessage.mockRejectedValue(new Error('transient'));
    rejectSend(new Error('transient'));
    await drain();

    // A superseded entry must not be re-sealed even when its own chain
    // re-buffers it instead of parking.
    // 日本語訳: 置き換え済みエントリは、その自身のチェーンが保留せずに再バッファする場合でも、再封印されてはならない。
    expect(superseded.sealedPre).toBeUndefined();

    await vi.advanceTimersByTimeAsync(60_000);
    await drain();
    // Exhaustion leaves nothing of the superseded turn behind.
    // 日本語訳: 上限到達後、置き換え済みターンのものは何も残らない。
    expect(stateMap.has('s1')).toBe(false);
    expect(orphanBuffer.size).toBe(0);
  });
});

// 【補足】末尾の引き渡し（tail hand-off）は、既に終わったターンの下にスタッシュしてはならない（読み手がいないため）ことを検証する。
describe('tail hand-off must not stash under an ended turn', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSendQQMessage.mockResolvedValue(mockResponse(true));
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // 【補足】終わった後継の下に再スタッシュする代わりに、封印済みヘッドを直接配信することを確認。
  it('delivers the sealed head instead of re-stashing it under a finished successor', async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const pendingStreamDelete = chp['pendingStreamDelete'] as Set<string>;
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    await reachStashedOrphan(ch);

    // Turn 2's drained send goes out carrying the sealed head and stays in
    // flight.
    // 日本語訳: ターン 2 の取り出し送信が封印済みヘッドを運んで送られ、送信中のままになる。
    onResponseBoundary(ch, 'test-chat', 's1');
    let rejectDrain!: (e: unknown) => void;
    mockSendQQMessage.mockReturnValueOnce(
      new Promise<MockResponse>((_resolve, reject) => {
        rejectDrain = reject;
      }),
    );
    onResponseChunk(ch, 'test-chat', 'T2-REST', 's1');
    vi.advanceTimersByTime(2000);
    await drain();

    // Turn 3 supersedes turn 2, then runs to completion AND ends while turn 2's
    // send is still in flight: completion defers onto the park flag and
    // onPromptEnd early-returns on it. Turn 3 is over.
    // 日本語
    // ターン 3 がターン 2 を置き換え、ターン 2 の送信がまだ送信中の間に完了「かつ」終了まで進む: 完了処理は保留フラグに
    // 延期され、onPromptEnd はそれを見て早期 return する。ターン 3 は終わった。
    setReplyMsgId(ch, 'test-chat', 'msg-C');
    onPromptStart(ch, 'test-chat', 's1', 'msg-C');
    onResponseChunk(ch, 'test-chat', 'T3-HEAD', 's1');
    mockSendQQMessage.mockResolvedValue(mockResponse(true));
    await onResponseComplete(ch, 'test-chat', 'T3-HEADT3-REST', 's1');
    onPromptEnd(ch, 'test-chat', 's1');
    expect(pendingStreamDelete.has('s1')).toBe(true);
    const sendsBeforeFailure = mockSendQQMessage.mock.calls.length;

    // Only now does turn 2's in-flight send fail transiently. Turn 3 has
    // already run the completion that consumes a stash tagged turn 3, so
    // re-stashing under it would be a write nothing can ever read.
    // 日本語
    // ここで初めてターン 2 の送信中の送信が一時的に失敗する。ターン 3 はターン 3 のタグ付きスタッシュを消費する完了処理を
    // 既に実行したので、その下に再スタッシュしても誰も読めない書き込みになる。
    rejectDrain(new Error('transient'));
    await drain();
    await vi.advanceTimersByTimeAsync(20_000);
    await drain();

    // The sealed opening must reach the user exactly once after the failure.
    // 日本語訳: 封印された冒頭部分は、失敗の後にちょうど 1 回ユーザーに届かなければならない。
    const sendsSince = sentContents().slice(sendsBeforeFailure);
    expect(sendsSince.filter((c) => c.includes('T2-HEAD '))).toHaveLength(1);

    // And a next turn must not find it parked as a superseded stash: the text
    // is delivered rather than dropped with a misattributed log line.
    // 日本語訳: そして次のターンがそれを置き換え済みスタッシュとして保留されているのを見つけてはならない: テキストは、
    // 誤った帰属のログ行とともに捨てられるのではなく、配信される。
    setReplyMsgId(ch, 'test-chat', 'msg-D');
    onPromptStart(ch, 'test-chat', 's1', 'msg-D');
    expect(
      stderrSpy.mock.calls
        .map((c) => String(c[0]))
        .filter((line) => line.includes('dropping')),
    ).toHaveLength(0);
    stderrSpy.mockRestore();
  });

  // 【補足】ターン終了時に完了済みターンの記録を削除し、再利用されたターン番号と取り違えないことを確認。
  it('drops a finished turn record at turn end so a reused turn number cannot alias it', async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const completedTurns = chp['completedTurns'] as Map<string, number>;
    setReplyMsgId(ch, 'test-chat', 'msg-A');
    onPromptStart(ch, 'test-chat', 's1', 'msg-A');

    // Turn 1 completes and ends. Nothing can consult the record afterwards —
    // the completion that consumes a stash tagged turn 1 has already run — so
    // the teardown must drop it rather than leave one entry per session seen.
    // 日本語
    // ターン 1 が完了して終了する。その後この記録を参照できるものはない — ターン 1 のタグ付きスタッシュを消費する
    // 完了処理は既に実行された — ので、後始末は、見たセッションごとに 1 エントリを残すのではなく、それを削除しなければならない。
    onResponseChunk(ch, 'test-chat', 'H', 's1');
    mockSendQQMessage.mockResolvedValue(mockResponse(true));
    await onResponseComplete(ch, 'test-chat', 'H', 's1');
    onPromptEnd(ch, 'test-chat', 's1');
    expect(completedTurns.has('s1')).toBe(false);

    // The turn counter is gone, so the next prompt is turn 1 again. A record
    // left over from the finished turn 1 would alias it and make a later
    // hand-off treat a turn whose completion never ran as already completed.
    // 日本語
    // ターンカウンターは消えたので、次のプロンプトは再びターン 1 になる。終わったターン 1 の記録が残っていると取り違えが起き、
    // 後の引き渡しが、完了処理を一度も実行していないターンを完了済みとして扱ってしまう。
    setReplyMsgId(ch, 'test-chat', 'msg-B');
    onPromptStart(ch, 'test-chat', 's1', 'msg-B');
    expect(completedTurns.has('s1')).toBe(false);
  });
});

// 【補足】置き換え済みターンのヘッドは、後継のアンカーではなく、自分自身の返信アンカー（msg_id）で配信されなければならないことを検証する。
describe('a superseded head must keep its own reply anchor', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSendQQMessage.mockResolvedValue(mockResponse(true));
    vi.useFakeTimers();
  });

  afterEach(() => {
    responseMessageIdRef.current = undefined;
    vi.useRealTimers();
  });

  // 【補足】置き換え済みターンのヘッドが、後継のアンカーではなく自分のアンカーで配信されることを確認。
  it("delivers a superseded turn's head on its own anchor, not the successor's", async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const completedTurns = chp['completedTurns'] as Map<string, number>;
    setReplyMsgId(ch, 'test-chat', 'msg-A');
    onPromptStart(ch, 'test-chat', 's1', 'msg-A');

    // Turn 1's HEAD is sealed at a boundary and sent under msg-A; that send
    // stays in flight.
    // 日本語訳: ターン 1 の HEAD が境界で封印され、msg-A の下で送られる。その送信は送信中のままになる。
    onResponseChunk(ch, 'test-chat', 'HEAD', 's1');
    onResponseBoundary(ch, 'test-chat', 's1');
    let rejectHead!: (e: unknown) => void;
    mockSendQQMessage.mockReturnValueOnce(
      new Promise<MockResponse>((_resolve, reject) => {
        rejectHead = reject;
      }),
    );
    vi.advanceTimersByTime(2000);
    await drain();

    // Turn 2 re-anchors the session to msg-B, then completes while turn 1's
    // send is still in flight. Completion defers onto the park flag, so msg-B
    // stays the session anchor and completedTurns records turn 2.
    // 日本語
    // ターン 2 はセッションを msg-B に再アンカーし、ターン 1 の送信がまだ送信中の間に完了する。完了処理は保留フラグに
    // 延期されるので、msg-B はセッションアンカーのままで、completedTurns にはターン 2 が記録される。
    setReplyMsgId(ch, 'test-chat', 'msg-B');
    onPromptStart(ch, 'test-chat', 's1', 'msg-B');
    onResponseChunk(ch, 'test-chat', 'T2', 's1');
    await onResponseComplete(ch, 'test-chat', 'T2', 's1');
    expect(completedTurns.get('s1')).toBe(2);

    // Turn 1's send fails permanently. Turn 2 already ran the completion that
    // could have consumed a stash tagged turn 2, so turn 1's sealed head is
    // delivered directly — and must go out on msg-A, the anchor it was written
    // under, not the successor's msg-B. Only sends after the failed attempt
    // can prove where the recovered head went.
    // 日本語
    // ターン 1 の送信が恒久的に失敗する。ターン 2 は、ターン 2 のタグ付きスタッシュを消費できたはずの完了処理を既に
    // 実行したので、ターン 1 の封印済みヘッドは直接配信される — そしてそれは後継の msg-B ではなく、書かれたときのアンカー
    // msg-A で送られなければならない。回復したヘッドがどこへ行ったかを証明できるのは、失敗した試行の後の送信だけ。
    const beforeFailure = mockSendQQMessage.mock.calls.length;
    rejectHead(new DeliveryError('RETRY_EXHAUSTED', 'permanent failure'));
    await drain();

    const headBodies = sentBodies()
      .slice(beforeFailure)
      .filter(
        (b) =>
          (b['markdown'] as { content?: string } | undefined)?.content ===
          'HEAD',
      );
    expect(headBodies).toHaveLength(1);
    expect(headBodies[0]!['msg_id']).toBe('msg-A');
  });

  // 【補足】自分のターンにアンカーがなかった場合、置き換え済みのヘッドはアンカーなしで配信されることを確認。
  it('delivers a superseded head unanchored when its own turn had no anchor', async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const sessionAnchors = chp['sessionReplyMsgId'] as Map<
      string,
      { timestamp: number }
    >;
    const ttl = (QQChannel as unknown as { REPLY_MSG_ID_TTL_MS: number })
      .REPLY_MSG_ID_TTL_MS;
    setReplyMsgId(ch, 'test-chat', 'msg-A');
    onPromptStart(ch, 'test-chat', 's1', 'msg-A');
    // Turn 1's anchor is already past its TTL, so its stream entry is built
    // without one and its HEAD is sent as an active message.
    // 日本語訳: ターン 1 のアンカーは既に TTL を過ぎているので、そのストリームエントリはアンカーなしで作られ、
    // HEAD は能動メッセージとして送られる。
    sessionAnchors.get('s1')!.timestamp = Date.now() - ttl - 1000;

    onResponseChunk(ch, 'test-chat', 'HEAD', 's1');
    onResponseBoundary(ch, 'test-chat', 's1');
    let rejectHead!: (e: unknown) => void;
    mockSendQQMessage.mockReturnValueOnce(
      new Promise<MockResponse>((_resolve, reject) => {
        rejectHead = reject;
      }),
    );
    vi.advanceTimersByTime(2000);
    await drain();

    // Turn 2 owns the session anchor when turn 1's send fails permanently.
    // Turn 1's head has no anchor of its own, so it must go out unanchored
    // rather than be re-parented onto the successor's msg-B.
    // 日本語
    // ターン 1 の送信が恒久的に失敗するとき、セッションアンカーはターン 2 が所有している。ターン 1 のヘッドは自分のアンカーを
    // 持たないので、後継の msg-B に付け替えられるのではなく、アンカーなしで送られなければならない。
    setReplyMsgId(ch, 'test-chat', 'msg-B');
    onPromptStart(ch, 'test-chat', 's1', 'msg-B');
    onResponseChunk(ch, 'test-chat', 'T2', 's1');
    await onResponseComplete(ch, 'test-chat', 'T2', 's1');

    const beforeFailure = mockSendQQMessage.mock.calls.length;
    rejectHead(new DeliveryError('RETRY_EXHAUSTED', 'permanent failure'));
    await drain();

    const headBodies = sentBodies()
      .slice(beforeFailure)
      .filter(
        (b) =>
          (b['markdown'] as { content?: string } | undefined)?.content ===
          'HEAD',
      );
    expect(headBodies).toHaveLength(1);
    expect(headBodies[0]!['msg_id']).toBeUndefined();
  });

  // 【補足】後継の返信コンテキストが生きていても、置き換え済みのヘッドはアンカーなしのままであることを確認。
  it('leaves a superseded head unanchored even with a live successor reply context', async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const sessionAnchors = chp['sessionReplyMsgId'] as Map<
      string,
      { timestamp: number }
    >;
    const ttl = (QQChannel as unknown as { REPLY_MSG_ID_TTL_MS: number })
      .REPLY_MSG_ID_TTL_MS;
    setReplyMsgId(ch, 'test-chat', 'msg-A');
    onPromptStart(ch, 'test-chat', 's1', 'msg-A');
    // Turn 1's anchor is already past its TTL, so its stream entry carries no
    // msgId and the cancelled-stash handoff passes the `null` sentinel.
    // 日本語訳: ターン 1 のアンカーは既に TTL を過ぎているので、そのストリームエントリは msgId を持たず、キャンセルされた
    // スタッシュの引き渡しは `null` という番兵値（sentinel）を渡す。
    sessionAnchors.get('s1')!.timestamp = Date.now() - ttl - 1000;

    onResponseChunk(ch, 'test-chat', 'HEAD', 's1');
    onResponseBoundary(ch, 'test-chat', 's1');
    let rejectHead!: (e: unknown) => void;
    mockSendQQMessage.mockReturnValueOnce(
      new Promise<MockResponse>((_resolve, reject) => {
        rejectHead = reject;
      }),
    );
    vi.advanceTimersByTime(2000);
    await drain();

    // Turn 2 completes while turn 1's send is in flight, and its reply context
    // stays live: getResponseMessageId still names msg-B, as it does in the
    // window before ChannelBase drops the active prompt.
    // 日本語
    // ターン 1 の送信中にターン 2 が完了し、その返信コンテキストは生きたまま: ChannelBase がアクティブなプロンプトを
    // 破棄する前の期間と同様、getResponseMessageId はまだ msg-B を指している。
    setReplyMsgId(ch, 'test-chat', 'msg-B');
    onPromptStart(ch, 'test-chat', 's1', 'msg-B');
    responseMessageIdRef.current = 'msg-B';
    (chp['replyContextByMessageId'] as Map<string, unknown>).set('msg-B', {
      chatId: 'test-chat',
      msgId: 'msg-B',
      timestamp: Date.now(),
    });
    onResponseChunk(ch, 'test-chat', 'T2', 's1');
    await onResponseComplete(ch, 'test-chat', 'T2', 's1');

    const beforeFailure = mockSendQQMessage.mock.calls.length;
    rejectHead(new DeliveryError('RETRY_EXHAUSTED', 'permanent failure'));
    await drain();

    // The `null` sentinel means unanchored: the delivery must not re-derive a
    // msg_id from the live successor reply context.
    // 日本語訳: `null` という番兵値はアンカーなしを意味する: 配信は生きている後継の返信コンテキストから msg_id を
    // 導き直してはならない。
    const headBodies = sentBodies()
      .slice(beforeFailure)
      .filter(
        (b) =>
          (b['markdown'] as { content?: string } | undefined)?.content ===
          'HEAD',
      );
    expect(headBodies).toHaveLength(1);
    expect(headBodies[0]!['msg_id']).toBeUndefined();
  });

  // 【補足】引き渡しが古い置き換え済みヘッドを配信するとき、その自分のアンカーを TTL で失効させることを確認。
  it("expires a stale superseded head's own anchor when the handoff delivers it", async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const sessionAnchors = chp['sessionReplyMsgId'] as Map<
      string,
      { msgId: string; timestamp: number }
    >;
    const stale = Date.now() - (300_000 + 1000);
    const state = {
      chatId: 'test-chat',
      buffer: '',
      timer: null,
      retryCount: 0,
      msgId: 'msg-STALE',
      msgIdTimestamp: stale,
      turn: 1,
      sealedPre: 'SEALED-HEAD ',
    };
    streamState(ch).set('sess-1', state as never);
    (chp['turnCounter'] as Map<string, number>).set('sess-1', 1);
    sessionAnchors.set('sess-1', { msgId: 'msg-STALE', timestamp: stale });

    // No prompt is active, so no completion can consume a re-stash: the handoff
    // delivers the seal on this turn's own anchor. That anchor outlived the
    // TTL, so the delivery must expire it to an unanchored active send instead
    // of putting the expired msg_id back on the wire.
    // 日本語
    // アクティブなプロンプトがないので、再スタッシュを消費できる完了処理はない: 引き渡しはこのターン自身のアンカーで
    // 封印を配信する。そのアンカーは TTL を過ぎているので、配信は期限切れの msg_id を再び送信するのではなく、
    // アンカーなしの能動送信に失効させなければならない。
    (
      ch as unknown as {
        handOffSealedPre: (st: unknown, s: string) => void;
      }
    ).handOffSealedPre(state, 'sess-1');
    await drain();

    const bodies = sentBodies().filter(
      (b) =>
        (b['markdown'] as { content?: string } | undefined)?.content ===
        'SEALED-HEAD ',
    );
    expect(bodies).toHaveLength(1);
    expect(bodies[0]!['msg_id']).toBeUndefined();
  });
});

// 【補足】completedTurns（完了処理が既に走ったターンの記録）の寿命を検証する。早すぎる削除も、リークもさせない。
describe('completedTurns lifetime', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSendQQMessage.mockResolvedValue(mockResponse(true));
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // 【補足】送信中のチェーンがまだ読む可能性がある間は、完了記録が保持されることを確認。
  it('keeps the completion record while an in-flight chain can still read it', () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const completedTurns = chp['completedTurns'] as Map<string, number>;
    const flushingSessions = chp['flushingSessions'] as Map<
      string,
      FlushMarkerState
    >;
    // A chain still owns the session marker with no streamState entry of its
    // own (a settle path deleted the entry a microtask before clearing the
    // marker). Its handOffSealedPre can still run, so the teardown must keep
    // the record for it rather than drop it with the absent entry.
    // 日本語
    // チェーンがまだセッションのマーカーを所有しているが、自分の streamState エントリはない（決着経路がマーカーをクリアする
    // 1 マイクロタスク前にエントリを削除した）。その handOffSealedPre はまだ実行され得るので、後始末はエントリがないことを
    // 理由に記録を捨てず、そのために残しておかなければならない。
    flushingSessions.set('s1', flushMarkerState());
    completedTurns.set('s1', 1);
    onPromptEnd(ch, 'test-chat', 's1');
    expect(completedTurns.get('s1')).toBe(1);

    // Once the chain releases the marker nothing can read the record, so the
    // next teardown drops it instead of leaking it for the session's lifetime.
    // 日本語訳: チェーンがマーカーを解放すれば記録を読めるものはなくなるので、次の後始末はセッションの生存期間中ずっと
    // リークさせるのではなく、それを削除する。
    flushingSessions.delete('s1');
    onPromptEnd(ch, 'test-chat', 's1');
    expect(completedTurns.has('s1')).toBe(false);
  });

  // 【補足】保留中のチェーンが決着したとき、完了記録が削除されることを確認。
  it('drops the completion record when a parked chain settles', async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const completedTurns = chp['completedTurns'] as Map<string, number>;
    const pendingStreamDelete = chp['pendingStreamDelete'] as Set<string>;
    setReplyMsgId(ch, 'test-chat', 'msg-A');
    onPromptStart(ch, 'test-chat', 's1', 'msg-A');

    // Turn 1's send stays in flight, so completion parks onto its chain.
    // 日本語訳: ターン 1 の送信は送信中のままなので、完了処理はそのチェーンに保留される。
    let resolveSend!: (v: MockResponse) => void;
    mockSendQQMessage.mockReturnValueOnce(
      new Promise<MockResponse>((resolve) => {
        resolveSend = resolve;
      }),
    );
    onResponseChunk(ch, 'test-chat', 'HEAD', 's1');
    vi.advanceTimersByTime(2000);
    await drain();

    // onPromptEnd early-returns on the park flag, so only the chain's own
    // terminal settle can drop the record.
    // 日本語訳: onPromptEnd は保留フラグを見て早期 return するので、記録を削除できるのはチェーン自身の最終決着だけ。
    await onResponseComplete(ch, 'test-chat', 'HEAD', 's1');
    onPromptEnd(ch, 'test-chat', 's1');
    expect(pendingStreamDelete.has('s1')).toBe(true);
    expect(completedTurns.get('s1')).toBe(1);

    resolveSend(mockResponse(true));
    await drain();

    expect(pendingStreamDelete.has('s1')).toBe(false);
    expect(completedTurns.has('s1')).toBe(false);
  });
});

// 【補足】アダプターのフック（onResponseBoundary）が抑止された境界でも、ブリッジ側の監視者がスタッシュを封印することを検証する。
describe('boundary suppressed from the adapter hook still seals the stash', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSendQQMessage.mockResolvedValue(mockResponse(true));
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // 【補足】フックが見なかったブリッジの境界でスタッシュが封印されることを確認（古いエントリを読む経路）。
  it('seals the stash on the bridge boundary the hook never saw (stale-entry reader)', async () => {
    const bridge = new EventEmitter();
    const ch = makeChannel({}, bridge as unknown as Record<string, unknown>);
    const { resolveSend, orphanBuffer } = await reachStaleStash(ch);
    expect(orphanBuffer.get('s1')).toEqual({ turn: 2, text: 'T2-HEAD ' });

    // ChannelBase's own responseBoundary listener returns early while a cancel
    // is pending, so ch.onResponseBoundary never runs. The bridge's emit — and
    // its own clearChunks — still happen, dropping 'T2-HEAD ' from fullText.
    // 日本語
    // キャンセル保留中は ChannelBase 自身の responseBoundary リスナーが早期 return するので、ch.onResponseBoundary は
    // 実行されない。ブリッジの emit — と、ブリッジ自身の clearChunks — はそれでも起こり、'T2-HEAD ' が fullText から落ちる。
    bridge.emit('responseBoundary', 's1');

    // The cancel loses the race; the turn completes normally with only the
    // post-boundary text in fullText.
    // 日本語訳: キャンセルは競争に負ける。ターンは fullText に境界後のテキストだけを持って通常どおり完了する。
    mockSendQQMessage.mockResolvedValue(mockResponse(true));
    await onResponseComplete(ch, 'test-chat', 'T2-REST', 's1');
    expect(sentContents().at(-1)).toBe('T2-HEAD T2-REST');
    resolveSend(mockResponse(true));
    await drain();
  });

  // 【補足】フックが見なかったブリッジの境界でスタッシュが封印されることを確認（通常の読み手の経路）。
  it('seals the stash on the bridge boundary the hook never saw (normal reader)', async () => {
    const bridge = new EventEmitter();
    const ch = makeChannel({}, bridge as unknown as Record<string, unknown>);
    const { orphanBuffer } = await reachStashedOrphan(ch);
    expect(orphanBuffer.get('s1')).toEqual({ turn: 2, text: 'T2-HEAD ' });

    bridge.emit('responseBoundary', 's1');

    await onResponseComplete(ch, 'test-chat', 'T2-REST', 's1');
    expect(sentContents().at(-1)).toBe('T2-HEAD T2-REST');
  });

  // 【補足】境界が収集をクリアしていなければ前置しないことを確認（古いエントリを読む経路）。
  it('does not prepend when no boundary cleared the collection (stale-entry reader)', async () => {
    const bridge = new EventEmitter();
    const ch = makeChannel({}, bridge as unknown as Record<string, unknown>);
    const { resolveSend, orphanBuffer } = await reachStaleStash(ch);
    expect(orphanBuffer.get('s1')).toEqual({ turn: 2, text: 'T2-HEAD ' });
    expect(orphanBuffer.get('s1')!.pre).toBeUndefined();

    await onResponseComplete(ch, 'test-chat', 'T2-HEAD T2-REST', 's1');
    const contents = sentContents();
    expect(contents.filter((c) => c === 'T2-HEAD T2-REST')).toHaveLength(1);
    expect(contents.some((c) => c.includes('T2-HEAD T2-HEAD'))).toBe(false);
    resolveSend(mockResponse(true));
    await drain();
  });

  // 【補足】境界が収集をクリアしていなければ前置しないことを確認（通常の読み手の経路）。
  it('does not prepend when no boundary cleared the collection (normal reader)', async () => {
    const bridge = new EventEmitter();
    const ch = makeChannel({}, bridge as unknown as Record<string, unknown>);
    const { orphanBuffer } = await reachStashedOrphan(ch);
    expect(orphanBuffer.get('s1')).toEqual({ turn: 2, text: 'T2-HEAD ' });

    await onResponseComplete(ch, 'test-chat', 'T2-HEAD T2-REST', 's1');
    const contents = sentContents();
    expect(contents.filter((c) => c === 'T2-HEAD T2-REST')).toHaveLength(1);
    expect(contents.some((c) => c.includes('T2-HEAD T2-HEAD'))).toBe(false);
  });

  // 【補足】境界後のチャンクがスタッシュに加わっても、回復するのは封印済みヘッドだけであることを確認。
  it('recovers only the sealed head when post-boundary chunks joined the stash', async () => {
    const bridge = new EventEmitter();
    const ch = makeChannel({}, bridge as unknown as Record<string, unknown>);
    const { resolveSend, orphanBuffer } = await reachStaleStash(ch);
    expect(orphanBuffer.get('s1')).toEqual({ turn: 2, text: 'T2-HEAD ' });

    // The suppressed hook misses the boundary, but the bridge still cleared
    // its collection at that point.
    // 日本語訳: 抑止されたフックは境界を見逃すが、ブリッジはその時点で収集をクリアした。
    bridge.emit('responseBoundary', 's1');
    // A post-boundary chunk arrives while the predecessor is still parked: it
    // joins the stash AND the bridge's fresh collection (so it is in fullText).
    // 日本語訳: 前任がまだ保留中の間に境界後のチャンクが届く: それはスタッシュ「と」ブリッジの新しい収集の両方に入る
    // （よって fullText にある）。
    onResponseChunk(ch, 'test-chat', 'T2-POST', 's1');

    mockSendQQMessage.mockResolvedValue(mockResponse(true));
    // fullText carries only the post-boundary text; the sealed head is the
    // only part that must be recovered. Prepending the whole stash (or a
    // fullText-comparison guard) would repeat T2-POST.
    // 日本語
    // fullText は境界後のテキストしか持たない。回復しなければならないのは封印済みヘッドだけ。スタッシュ全体を前置する
    // （あるいは fullText との比較によるガード）と T2-POST が繰り返されてしまう。
    await onResponseComplete(ch, 'test-chat', 'T2-POST', 's1');
    expect(sentContents().at(-1)).toBe('T2-HEAD T2-POST');
    resolveSend(mockResponse(true));
    await drain();
  });
});

// onPromptEnd deletes the cancelled turn's stash from streamOrphanBuffer before
// handing it to deliverCancelledStash (and handOffSealedPre clears sealedPre
// before the same call), so that text has no second copy anywhere. RATE_LIMITED
// is the code the flush path treats as transient, so the cancelled-stash
// delivery must re-attempt it under the existing maxFlushRetries bound instead
// of dropping it; the permanent codes must still drop.
// 日本語
// onPromptEnd は、キャンセルされたターンのスタッシュを deliverCancelledStash に渡す前に streamOrphanBuffer から削除する
// （そして handOffSealedPre は同じ呼び出しの前に sealedPre をクリアする）ので、そのテキストにはどこにも 2 つ目のコピーがない。
// RATE_LIMITED はフラッシュ経路が一時的として扱うコードなので、キャンセルされたスタッシュの配信は、それを捨てずに既存の
// maxFlushRetries の範囲で再試行しなければならない。恒久的なコードはやはり捨てる。
// 【補足】キャンセルされたスタッシュ配信（deliverCancelledStash）の失敗分類を検証する。RATE_LIMITED（429）は一時的として
// 再試行し、RETRY_EXHAUSTED などの恒久コードは再試行せずに捨てる。
describe('cancelled-stash delivery failure classification', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSendQQMessage.mockResolvedValue(mockResponse(true));
    responseMessageIdRef.current = undefined;
    vi.useFakeTimers();
  });

  afterEach(() => {
    responseMessageIdRef.current = undefined;
    vi.useRealTimers();
  });

  // 【補足】callsCarrying / attemptsCarrying / msgIdsCarrying: 指定テキストを本文に持つ送信呼び出し・その回数・その msg_id を取り出す小ヘルパー。
  const callsCarrying = (text: string) =>
    mockSendQQMessage.mock.calls.filter((c) => {
      const markdown = (c[3] as Record<string, unknown>)['markdown'] as
        | { content?: string }
        | undefined;
      return markdown?.content === text;
    });

  const attemptsCarrying = (text: string) => callsCarrying(text).length;

  const msgIdsCarrying = (text: string) =>
    callsCarrying(text).map((c) => (c[3] as Record<string, unknown>)['msg_id']);

  // 【補足】429 で拒否されたキャンセル済みスタッシュが再送されることを確認。
  it('re-sends a cancelled stash that a 429 rejected (RATE_LIMITED is transient)', async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const sessionAnchors = chp['sessionReplyMsgId'] as Map<string, unknown>;
    const inFlight = chp['inFlightMsgSeqSends'] as Map<string, number>;
    const { resolveSend } = await reachStaleStash(ch);

    // Only the stash delivery is rate-limited; the re-attempt succeeds.
    // 日本語訳: レート制限されるのはスタッシュの配信だけ。再試行は成功する。
    mockSendQQMessage.mockReturnValueOnce(mockResponse(false, 429));
    onPromptEnd(ch, 'test-chat', 's1');
    await drain();

    // The 429 is the only attempt so far, and it failed: the anchor is still
    // held, because only the success path releases it.
    // 日本語訳: これまでの試行は 429 の 1 回だけで、それは失敗した: アンカーはまだ保持されている。解放するのは成功経路だけだから。
    expect(attemptsCarrying('T2-HEAD ')).toBe(1);
    expect(sessionAnchors.has('s1')).toBe(true);
    // The in-flight guard now spans the whole delivery, backoff sleeps
    // included, so the pending re-attempt keeps the counter registered exactly
    // once — the release-guard cannot drop it mid-retry.
    // 日本語訳: 送信中ガードは今やバックオフの待機も含めて配信全体をカバーするので、保留中の再試行はカウンターをちょうど 1 回
    // 登録したままにする — 解放ガードが再試行の途中でそれを捨てることはできない。
    expect(inFlight.size).toBe(1);

    // The re-attempt is armed off the idle-flush cadence.
    // 日本語訳: 再試行はアイドルフラッシュの間隔に基づいて設定される。
    await vi.advanceTimersByTimeAsync(10_000);
    await drain();

    // Exactly one more attempt, and it was accepted: the anchor is released
    // only on success, so the stash reached the API exactly once.
    // 日本語訳: ちょうど 1 回だけ追加の試行があり、それは受理された: アンカーは成功時にのみ解放されるので、
    // スタッシュはちょうど 1 回 API に届いた。
    expect(attemptsCarrying('T2-HEAD ')).toBe(2);
    expect(sessionAnchors.has('s1')).toBe(false);
    expect(inFlight.size).toBe(0);

    resolveSend(mockResponse(true));
    await vi.advanceTimersByTimeAsync(20_000);
    await drain();
  });

  // 【補足】恒久的なエラーコード（%s に各コードが入る）では再試行しないことを確認。
  it.each([
    'RETRY_EXHAUSTED',
    'ACTIVE_MSG_DISABLED',
    'FALLBACK_FAILED',
  ] as const)('does not retry a %s rejection (permanent)', async (code) => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const sessionAnchors = chp['sessionReplyMsgId'] as Map<string, unknown>;
    const { resolveSend } = await reachStaleStash(ch);

    mockSendQQMessage.mockRejectedValueOnce(
      new DeliveryError(code, 'permanent failure'),
    );
    onPromptEnd(ch, 'test-chat', 's1');
    await drain();
    expect(attemptsCarrying('T2-HEAD ')).toBe(1);

    // A permanent code arms no re-attempt.
    // 日本語訳: 恒久的なコードは再試行を設定しない。
    await vi.advanceTimersByTimeAsync(60_000);
    await drain();
    expect(attemptsCarrying('T2-HEAD ')).toBe(1);
    expect(sessionAnchors.has('s1')).toBe(true);

    resolveSend(mockResponse(true));
    await vi.advanceTimersByTimeAsync(20_000);
    await drain();
  });

  // 【補足】デフォルトの maxFlushRetries で再試行を使い切ることを確認。
  it('exhausts the re-attempts at the default maxFlushRetries', async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const sessionAnchors = chp['sessionReplyMsgId'] as Map<string, unknown>;
    const { resolveSend } = await reachStaleStash(ch);

    // The default bound is 3: the first attempt plus two re-attempts.
    // 日本語訳: デフォルトの上限は 3: 最初の試行 + 2 回の再試行。
    mockSendQQMessage
      .mockReturnValueOnce(mockResponse(false, 429))
      .mockReturnValueOnce(mockResponse(false, 429))
      .mockReturnValueOnce(mockResponse(false, 429));
    onPromptEnd(ch, 'test-chat', 's1');
    await drain();
    expect(attemptsCarrying('T2-HEAD ')).toBe(1);

    await vi.advanceTimersByTimeAsync(2_000);
    await drain();
    expect(attemptsCarrying('T2-HEAD ')).toBe(2);

    await vi.advanceTimersByTimeAsync(4_000);
    await drain();
    expect(attemptsCarrying('T2-HEAD ')).toBe(3);

    // Exhausted: the text is dropped, and the anchor stays held because no
    // attempt succeeded.
    // 日本語訳: 使い切った: テキストは捨てられ、成功した試行がないのでアンカーは保持されたまま。
    await vi.advanceTimersByTimeAsync(60_000);
    await drain();
    expect(attemptsCarrying('T2-HEAD ')).toBe(3);
    expect(sessionAnchors.has('s1')).toBe(true);

    resolveSend(mockResponse(true));
    await vi.advanceTimersByTimeAsync(20_000);
    await drain();
  });

  // 【補足】再試行が後継ターンにまたがっても、最初に取り込んだ返信コンテキストを再利用することを確認。
  it('reuses the captured reply context when a re-attempt crosses into a successor turn', async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const { resolveSend } = await reachStaleStash(ch);
    // No session anchor within TTL: the delivery takes the entry-less branch,
    // whose reply context is what a successor turn can change underneath it.
    // 日本語訳: TTL 内のセッションアンカーはない: 配信はエントリなしの分岐を通り、その返信コンテキストは
    // 後継ターンが裏で変更し得るもの。
    (chp['sessionReplyMsgId'] as Map<string, unknown>).clear();
    responseMessageIdRef.current = 'msg-B';
    (chp['replyContextByMessageId'] as Map<string, unknown>).set('msg-B', {
      chatId: 'test-chat',
      msgId: 'msg-B',
      timestamp: Date.now(),
    });

    mockSendQQMessage.mockReturnValueOnce(mockResponse(false, 429));
    onPromptEnd(ch, 'test-chat', 's1');
    await drain();
    expect(msgIdsCarrying('T2-HEAD ')).toEqual(['msg-B']);

    // A successor turn now owns the slot, so a re-derived reply context would
    // be the successor's (or absent). The re-attempt must stay on msg-B.
    // 日本語訳: いまは後継ターンがスロットを所有しているので、導き直した返信コンテキストは後継のもの（または存在しない）になる。
    // 再試行は msg-B のままでなければならない。
    responseMessageIdRef.current = 'msg-successor';
    await vi.advanceTimersByTimeAsync(10_000);
    await drain();
    expect(msgIdsCarrying('T2-HEAD ')).toEqual(['msg-B', 'msg-B']);

    resolveSend(mockResponse(true));
    await vi.advanceTimersByTimeAsync(20_000);
    await drain();
  });

  // 【補足】再試行の回数が maxFlushRetries で制限されることを確認。
  it('bounds the re-attempts by maxFlushRetries', async () => {
    const ch = makeChannel({ maxFlushRetries: 1 });
    const { resolveSend } = await reachStaleStash(ch);

    mockSendQQMessage.mockReturnValueOnce(mockResponse(false, 429));
    onPromptEnd(ch, 'test-chat', 's1');
    await drain();
    expect(attemptsCarrying('T2-HEAD ')).toBe(1);

    // maxFlushRetries: 1 means the single attempt is already the bound.
    // 日本語訳: maxFlushRetries: 1 は、最初の 1 回の試行で既に上限という意味。
    await vi.advanceTimersByTimeAsync(60_000);
    await drain();
    expect(attemptsCarrying('T2-HEAD ')).toBe(1);

    resolveSend(mockResponse(true));
    await vi.advanceTimersByTimeAsync(20_000);
    await drain();
  });
});

// Guards a single-edit mutant run over the flush chain left unpinned: each test
// below fails when its guard is removed and passes on this head. The test names
// state the guard under test.
// 日本語
// フラッシュチェーンに対して 1 箇所だけ書き換えるミュータント（mutant）を実行したときに固定されていなかったガードを
// 守る: 以下の各テストは、そのガードを外すと失敗し、この版では通る。テスト名が検証対象のガードを表す。
// 【補足】ミューテーションテスト: コードを意図的に壊して、テストがそれを検出できるか確かめる手法。
describe('flush-chain guards pinned by witness tests', () => {
  // 【補足】deferred(): 外から resolve できる Promise を作るヘルパー（Java の CompletableFuture に近い使い方）。
  function deferred<T>() {
    let resolve!: (v: T) => void;
    const promise = new Promise<T>((r) => (resolve = r));
    return { promise, resolve };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockSendQQMessage.mockResolvedValue(mockResponse(true));
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // 【補足】ターンカウンターのリセット後に残った死んだスタッシュを、onPromptStart が捨てることを確認。
  it('onPromptStart drops a dead orphan stash left behind a turn-counter reset', async () => {
    const ch = makeChannel();
    // State a settled deferred chain leaves: a stash tagged with the turn the
    // counter is about to restart at, which nothing else clears.
    // 日本語訳: 決着した延期チェーンが残す状態: カウンターがこれから再開するターンのタグが付いたスタッシュで、他に誰もクリアしない。
    (
      (ch as unknown as Record<string, unknown>)['streamOrphanBuffer'] as Map<
        string,
        { turn: number; text: string; pre?: string }
      >
    ).set('sess-1', { turn: 1, text: 'STALE-HEAD ', pre: 'STALE-HEAD ' });

    onPromptStart(ch, 'test-chat', 'sess-1', 'msg-B'); // counter restarts at 1 （カウンターは 1 から再開する）
    onResponseChunk(ch, 'test-chat', 'fresh answer', 'sess-1');
    await onResponseComplete(ch, 'test-chat', 'fresh answer', 'sess-1');
    await vi.advanceTimersByTimeAsync(2100);
    await drain();

    const delivered = sentContents().join('|');
    expect(delivered).toContain('fresh answer');
    expect(delivered).not.toContain('STALE-HEAD');
  });

  // 【補足】一時停止中のキャンセル済みスタッシュ送信が、isMsgSeqStillInUse によってカウンターを保持されることを確認。
  it('isMsgSeqStillInUse holds a suspended cancelled-stash send on its counter', async () => {
    const ch = makeChannel();
    onPromptStart(ch, 'test-chat', 'sess-1', 'msg-A');
    onResponseChunk(ch, 'test-chat', 'part-1 ', 'sess-1');
    await vi.advanceTimersByTimeAsync(2100); // idle flush -> (msg-A, seq 1) （アイドルフラッシュ -> (msg-A, seq 1)）
    await drain();
    expect(sentBodies().map((b) => b['msg_seq'])).toEqual([1]);

    // The next send must refresh the token: hold it so the send stays suspended
    // inside the route resolution while a successor turn starts.
    // 日本語訳: 次の送信はトークンを更新しなければならない: それを止めておき、後継ターンが始まる間、送信がルート解決の
    // 中で一時停止したままになるようにする。
    const tok = deferred<{ accessToken: string; expiresIn: number }>();
    mockFetchAccessToken.mockReturnValueOnce(tok.promise);
    (ch as unknown as Record<string, unknown>)['tokenExpiresAt'] = 0;
    const delivery = (
      ch as unknown as {
        deliverCancelledStash: (
          c: string,
          s: string,
          t: string,
          a?: string | null,
          ts?: number,
        ) => Promise<void>;
      }
    ).deliverCancelledStash(
      'test-chat',
      'sess-1',
      'STASHED-HEAD',
      'msg-A',
      Date.now(),
    );
    await drain();

    // A successor turn starts on the same session and releases msg-A's anchor.
    // 日本語訳: 同じセッションで後継ターンが始まり、msg-A のアンカーを解放する。
    onPromptStart(ch, 'test-chat', 'sess-1', 'msg-B');
    tok.resolve({ accessToken: 'test-token-2', expiresIn: 7200 });
    await drain();
    await vi.advanceTimersByTimeAsync(10);
    await delivery;

    const stash = sentBodies().find((b) =>
      String(
        (b['markdown'] as { content?: string } | undefined)?.content ?? '',
      ).includes('STASHED-HEAD'),
    )!;
    expect(stash['msg_id']).toBe('msg-A');
    // QQ dedupes on (msg_id, msg_seq): a reclaimed counter resolves 1 again.
    // 日本語訳: QQ は (msg_id, msg_seq) で重複排除する: 回収されたカウンターだと再び 1 を解決してしまう。
    expect(stash['msg_seq']).toBe(2);
  });

  // 【補足】フラッシュチェーンの .finally が flushingSessions を解放するのは、自分の状態のときだけであることを確認。
  it("the flush chain's .finally releases flushingSessions only for its own state", async () => {
    const ch = makeChannel();
    const sendA = deferred<MockResponse>();
    const sendB = deferred<MockResponse>();
    mockSendQQMessage
      .mockReturnValueOnce(sendA.promise)
      .mockReturnValueOnce(sendB.promise);
    onPromptStart(ch, 'test-chat', 'sess-1', 'msg-A');
    onResponseChunk(ch, 'test-chat', 'a-1 ', 'sess-1');
    await vi.advanceTimersByTimeAsync(2100); // chain A in flight, marker = A （チェーン A が送信中、マーカー = A）
    await drain();

    // The session is replaced outright while A's send is still pending.
    // 日本語訳: A の送信がまだ保留中に、セッションが丸ごと置き換えられる。
    ch.onSessionDied('sess-1');
    onPromptStart(ch, 'test-chat', 'sess-1', 'msg-B');
    onResponseChunk(ch, 'test-chat', 'b-1 ', 'sess-1');
    await vi.advanceTimersByTimeAsync(2100); // chain B in flight, marker = B （チェーン B が送信中、マーカー = B）
    await drain();
    const flushing = (ch as unknown as Record<string, unknown>)[
      'flushingSessions'
    ] as Map<string, unknown>;
    const markerB = flushing.get('sess-1');
    expect(markerB).toBeDefined();

    sendA.resolve(mockResponse(true)); // the superseded chain settles （置き換え済みのチェーンが決着する）
    await drain();
    await vi.advanceTimersByTimeAsync(10);

    // B's send is still in flight: its marker must survive A's settle.
    // 日本語訳: B の送信はまだ送信中: そのマーカーは A の決着を生き延びなければならない。
    expect(flushing.get('sess-1')).toBe(markerB);

    sendB.resolve(mockResponse(true));
    await drain();
  });

  // 【補足】onPromptStart が completedTurns をクリアし、再開したターンと取り違えないことを確認。
  it('onPromptStart clears completedTurns so a restarted turn cannot alias it', async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    // A teardown keeps the completion record while the turn counter restarts;
    // without the clear the record names the restarted turn 1 again.
    // 日本語訳: ターンカウンターが再開する間も後始末は完了記録を保持する。クリアしないと、その記録は再開したターン 1 を再び指してしまう。
    (chp['completedTurns'] as Map<string, number>).set('sess-1', 1);

    onPromptStart(ch, 'test-chat', 'sess-1', 'msg-B'); // turn 1 again （再びターン 1）
    const state = {
      chatId: 'test-chat',
      buffer: '',
      timer: null,
      retryCount: 0,
      msgId: 'msg-B',
      turn: 1,
      sealedPre: 'SEALED-HEAD ',
    };
    streamState(ch).set('sess-1', state as never);
    (
      ch as unknown as {
        handOffSealedPre: (st: unknown, s: string) => void;
      }
    ).handOffSealedPre(state, 'sess-1');
    await drain();

    // This turn's completion has not run: the head must wait in the stash for
    // it, not go out on its own ahead of the reply.
    // 日本語訳: このターンの完了処理はまだ実行されていない: ヘッドは返信より先に単独で送られるのではなく、
    // スタッシュの中で完了処理を待たなければならない。
    expect(mockSendQQMessage).not.toHaveBeenCalled();
    expect(
      (chp['streamOrphanBuffer'] as Map<string, { text: string }>).get('sess-1')
        ?.text,
    ).toBe('SEALED-HEAD ');
  });

  // 【補足】最終決着がターンカウンターを削除することで取り残されるはずだったヘッドが、配信されることを確認。
  it('delivers the head a terminal settle would strand by dropping the turn counter', async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const orphanBuffer = chp['streamOrphanBuffer'] as Map<
      string,
      { turn: number; text: string; pre?: string }
    >;
    const pendingStreamDelete = chp['pendingStreamDelete'] as Set<string>;

    // Turn 1 seals its head at a boundary and flushes it as the payload of a
    // send that stays in flight.
    // 日本語訳: ターン 1 がヘッドを境界で封印し、送信中のままになる送信のペイロードとしてフラッシュする。
    setReplyMsgId(ch, 'test-chat', 'msg-A');
    onPromptStart(ch, 'test-chat', 's1', 'msg-A');
    onResponseChunk(ch, 'test-chat', 'T1-HD', 's1');
    onResponseBoundary(ch, 'test-chat', 's1');
    let rejectTurn1!: (e: unknown) => void;
    mockSendQQMessage.mockReturnValueOnce(
      new Promise<MockResponse>((_resolve, reject) => {
        rejectTurn1 = reject;
      }),
    );
    vi.advanceTimersByTime(2000);
    await drain();

    // Turn 2 starts while that send is still in flight and its first chunk
    // replaces the entry. The superseded branch cannot hand the seal off yet —
    // the in-flight chain still owns the marker and the head it carries — so
    // the seal survives on the orphaned entry.
    // 日本語
    // その送信がまだ送信中にターン 2 が始まり、その最初のチャンクがエントリを置き換える。置き換え済み分岐はまだ封印を
    // 引き渡せない — 送信中のチェーンがマーカーと運んでいるヘッドを所有している — ので、封印は孤立したエントリ上に残る。
    setReplyMsgId(ch, 'test-chat', 'msg-B');
    onPromptStart(ch, 'test-chat', 's1', 'msg-B');
    onResponseChunk(ch, 'test-chat', 'T2-BODY ', 's1');

    // Turn 1's send fails transiently. No retry can be armed for a superseded
    // entry, so its chain hands the sealed head off and it is re-stashed under
    // the live turn 2 for that turn's own teardown to deliver.
    // 日本語
    // ターン 1 の送信が一時的に失敗する。置き換え済みエントリにはリトライを設定できないので、そのチェーンは封印済みヘッドを
    // 引き渡し、それは実行中のターン 2 の下に再スタッシュされ、そのターン自身の後始末が配信する。
    rejectTurn1(new Error('transient network failure'));
    await drain();
    expect(orphanBuffer.get('s1')).toEqual({
      turn: 2,
      text: 'T1-HD',
      pre: 'T1-HD',
    });

    // Turn 2's send takes the entry and stays in flight, so completion parks
    // the session on that chain before ChannelBase reaches onPromptEnd.
    // 日本語訳: ターン 2 の送信がエントリを取って送信中のままになるので、ChannelBase が onPromptEnd に到達する前に、
    // 完了処理はセッションをそのチェーンに保留する。
    let resolveTurn2!: (v: MockResponse) => void;
    mockSendQQMessage.mockReturnValueOnce(
      new Promise<MockResponse>((resolve) => {
        resolveTurn2 = resolve;
      }),
    );
    vi.advanceTimersByTime(2000);
    await drain();
    await onResponseComplete(ch, 'test-chat', 'T2-BODY ', 's1');
    expect(pendingStreamDelete.has('s1')).toBe(true);

    // The parked chain's send succeeds. Its terminal settle runs in the
    // microtask window before onPromptEnd and drops the flush record, the
    // stream entry and the turn generation. The counter is this turn's only
    // handle on the head it re-stashed above: without it onPromptEnd reads the
    // stash's turn against 0 and discards the head as superseded, so the
    // reply's opening reaches no wire, no buffer and no stash.
    // 日本語
    // 保留中のチェーンの送信が成功する。その最終決着は onPromptEnd より前のマイクロタスクの隙間で実行され、フラッシュ記録・
    // ストリームエントリ・ターン世代を削除する。カウンターは、上で再スタッシュしたヘッドに対するこのターンの唯一の手がかり:
    // それがないと onPromptEnd はスタッシュのターンを 0 と比べ、ヘッドを置き換え済みとして捨ててしまうので、返信の冒頭は
    // どの送信にも、バッファにも、スタッシュにも届かない。
    const sendsBefore = mockSendQQMessage.mock.calls.length;
    resolveTurn2(mockResponse(true));
    await drain();
    expect(pendingStreamDelete.has('s1')).toBe(false);

    // onPromptEnd now runs with the stash still parked: it must deliver the
    // head, exactly once. The spy covers only this window — the gate logs the
    // drop here — and is restored before any assertion, so a failure cannot
    // leave it swallowing the tests that follow.
    // 日本語
    // onPromptEnd はスタッシュが保留されたまま実行される: ヘッドをちょうど 1 回配信しなければならない。スパイが
    // カバーするのはこの区間だけ — ゲートはここで破棄をログに出す — で、どのアサーションより前に元に戻すので、
    // 失敗しても後続のテストの出力を飲み込んだままにはならない。
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    onPromptEnd(ch, 'test-chat', 's1');
    await drain();
    const dropLines = stderrSpy.mock.calls
      .map((c) => String(c[0]))
      .filter((line) => line.includes('superseded turn 2'));
    stderrSpy.mockRestore();

    // The reported shape first: the mutant discards the head as a superseded
    // stash and says so, so the failure names the defect rather than only a
    // missing delivery.
    // 日本語訳: まず報告される形を確認する: ミュータントはヘッドを置き換え済みスタッシュとして捨ててそう報告するので、
    // 失敗時には配信がないことだけでなく、欠陥そのものが名指しされる。
    expect(dropLines.join('')).toBe('');
    expect(
      sentContents()
        .slice(sendsBefore)
        .filter((c) => c.includes('T1-HD')),
    ).toHaveLength(1);
    expect(orphanBuffer.has('s1')).toBe(false);
  });
});

// Round-1 robustness pins.
// 日本語訳: 第 1 ラウンドの堅牢性の固定（ピン留め）テスト。
// 【補足】レビュー第 1 ラウンドで見つかった堅牢性の問題（帰属ラベルの保持、損失の計上、切断時の掃除、ブリッジ差し替え時の
// 監視者の付け替え、ルート解決のブロックなど）を退行させないためのテスト群。
describe('round-1 robustness pins', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSendQQMessage.mockResolvedValue(mockResponse(true));
    // Per-turn label state another test in this file installs; reset it so a
    // test's delivery content does not inherit a successor's label.
    // 日本語訳: このファイルの他のテストが設定するターン単位のラベル状態。テストの配信内容が後継のラベルを引き継がないようリセットする。
    responseSourceLabelRef.current = undefined;
    vi.useFakeTimers();
  });

  afterEach(() => {
    responseSourceLabelRef.current = undefined;
    vi.useRealTimers();
  });

  // 【補足】stash(): streamOrphanBuffer にセッション 's1' のスタッシュを直接設定するヘルパー（状態を直接作って特定分岐を検証する）。
  function stash(
    ch: QQChannelClass,
    held: {
      turn: number;
      text: string;
      pre?: string;
      sourceLabel?: string;
    },
  ): void {
    (
      (ch as unknown as Record<string, unknown>)['streamOrphanBuffer'] as Map<
        string,
        typeof held
      >
    ).set('s1', held);
  }

  // 【補足】キャンセルされたターンがスタッシュを統合しても、迂回されたスタッシュの封印済み pre が保たれることを確認。
  it("keeps a diverted stash's sealed pre when a cancelled turn merges it", () => {
    const ch = makeChannel();
    setReplyMsgId(ch, 'test-chat', 'msg-A');
    onPromptStart(ch, 'test-chat', 's1', 'msg-A');
    // State a cancelled turn leaves: chunks diverted to the side buffer and
    // sealed by a boundary, with no streamState entry of its own.
    // 日本語訳: キャンセルされたターンが残す状態: サイドバッファに迂回され境界で封印されたチャンクがあり、自分の streamState エントリはない。
    stash(ch, { turn: 1, text: 'STALE-HEAD ', pre: 'STALE-HEAD ' });
    onPromptEnd(ch, 'test-chat', 's1');
    const state = streamState(ch).get('s1')!;
    // The flush took the buffer into the send (state.buffer is cleared
    // synchronously), but the seal must stay on the entry: it is the only copy
    // the bridge cleared at the boundary, and a permanent failure of this flush
    // has nothing to hand off without it.
    // 日本語
    // フラッシュはバッファを送信に取り込んだ（state.buffer は同期的にクリアされる）が、封印はエントリに残らなければならない:
    // それはブリッジが境界でクリアした唯一のコピーであり、このフラッシュが恒久的に失敗したとき、それがなければ引き渡すものがない。
    expect((state as { sealedPre?: string }).sealedPre).toBe('STALE-HEAD ');
  });

  // 【補足】キャンセルされたターンがスタッシュを統合しても、迂回されたターンの帰属ラベルが保たれることを確認。
  it("keeps the diverted turn's attribution label when a cancelled turn merges its stash", () => {
    const ch = makeChannel();
    setReplyMsgId(ch, 'test-chat', 'msg-A');
    onPromptStart(ch, 'test-chat', 's1', 'msg-A');
    stash(ch, {
      turn: 1,
      text: 'LABELLED-HEAD ',
      sourceLabel: 'SUB-1',
    });
    onPromptEnd(ch, 'test-chat', 's1');
    // The label was captured when the chunks were diverted; the merged flush
    // must not go out unattributed.
    // 日本語訳: ラベルはチャンクが迂回されたときに取り込まれた。統合されたフラッシュが帰属なしで送られてはならない。
    expect(streamState(ch).get('s1')!.sourceLabel).toBe('SUB-1');
  });

  // 【補足】次のチャンクが新規エントリを作るとき、取り出したスタッシュの帰属ラベルが保たれることを確認。
  it("keeps a drained stash's attribution label when the next chunk starts a fresh entry", async () => {
    const ch = makeChannel();
    setReplyMsgId(ch, 'test-chat', 'msg-A');
    onPromptStart(ch, 'test-chat', 's1', 'msg-A');
    // State a diverted turn leaves while a parked predecessor still owns the
    // stream entry: its HEAD, with the sub-agent label captured at divert
    // time, waits in the side buffer.
    // 日本語訳: 保留中の前任がまだストリームエントリを所有している間に、迂回されたターンが残す状態: そのヘッドが、
    // 迂回時に取り込んだサブエージェントのラベル付きでサイドバッファで待っている。
    stash(ch, {
      turn: 1,
      text: 'LABELLED-HEAD ',
      sourceLabel: 'SUB-1',
    });
    // The predecessor's chain settles and frees the entry, so this chunk
    // takes the fresh-entry path and drains the stash into its buffer. No
    // segment rides the draining chunk: the label can only come from the
    // stash.
    // 日本語
    // 前任のチェーンが決着してエントリを解放するので、このチャンクは新規エントリの経路を通り、スタッシュを自分のバッファに
    // 取り出す。取り出すチャンクにはセグメント情報が乗っていない: ラベルはスタッシュからしか得られない。
    onResponseChunk(ch, 'test-chat', 'TAIL', 's1');
    expect(streamState(ch).get('s1')!.sourceLabel).toBe('SUB-1');

    vi.advanceTimersByTime(2000);
    await drain();
    // The drained buffer must flush under the stash's own label.
    // 日本語訳: 取り出したバッファは、スタッシュ自身のラベルでフラッシュされなければならない。
    expect(sentContents().at(-1)).toBe('SUB\\-1\nLABELLED-HEAD TAIL');
  });

  // 【補足】キャンセルされたターンのスタッシュが、そのターン自身の帰属ラベルで送られることを確認。
  it("sends a cancelled turn's stash under its own attribution label", async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    setReplyMsgId(ch, 'test-chat', 'msg-A');
    onPromptStart(ch, 'test-chat', 's1', 'msg-A');
    // State a cancelled turn leaves: its head diverted to the side buffer
    // while the predecessor's chain still owns the stream entry.
    // 日本語訳: キャンセルされたターンが残す状態: 前任のチェーンがまだストリームエントリを所有している間に、
    // そのヘッドがサイドバッファに迂回された。
    stash(ch, {
      turn: 1,
      text: 'LABELLED-HEAD ',
      sourceLabel: 'SUB-1',
    });
    (chp['pendingStreamDelete'] as Set<string>).add('s1');
    // The successor turn now owns the per-turn state the label lookup reads.
    // 日本語訳: 後継ターンが、ラベル検索が読むターン単位の状態を今は所有している。
    responseSourceLabelRef.current = 'SUB-2';
    onPromptEnd(ch, 'test-chat', 's1');
    await drain();

    // onPromptEnd deletes the stash and delivers its text directly, so the
    // label cannot come from the lookup — that one describes the successor.
    // 日本語訳: onPromptEnd はスタッシュを削除してそのテキストを直接配信するので、ラベルは検索からは得られない —
    // 検索結果は後継のものだから。
    expect(mockSendQQMessage).toHaveBeenCalledTimes(1);
    expect(sentContents().at(-1)).toBe('SUB\\-1\nLABELLED-HEAD ');
  });

  // 【補足】後継のいないターンのために配信される封印済みヘッドにも、ラベルが付くことを確認。
  it('labels a sealed head delivered for a turn that has no successor', async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    setReplyMsgId(ch, 'test-chat', 'msg-A');
    onPromptStart(ch, 'test-chat', 's1', 'msg-A');
    // A labelled chunk streams, the boundary seals it, and the idle flush
    // takes it with the send still unresolved.
    // 日本語訳: ラベル付きのチャンクがストリーミングされ、境界がそれを封印し、送信が未決着のままアイドルフラッシュがそれを持っていく。
    onResponseChunk(ch, 'test-chat', 'SEALED-HEAD ', 's1', undefined, 'SUB-1');
    onResponseBoundary(ch, 'test-chat', 's1');
    let rejectSend!: (e: unknown) => void;
    mockSendQQMessage.mockReturnValueOnce(
      new Promise<MockResponse>((_resolve, reject) => {
        rejectSend = reject;
      }),
    );
    vi.advanceTimersByTime(2000);
    await drain();

    // No prompt is active for the session, so no successor completion can
    // consume a re-stash: handOffSealedPre must deliver the sealed head
    // directly. The lookup would now resolve to the successor's label.
    // 日本語
    // このセッションにはアクティブなプロンプトがないので、後継の完了処理が再スタッシュを消費することはない: handOffSealedPre は
    // 封印済みヘッドを直接配信しなければならない。検索はいまや後継のラベルを返す。
    (chp['activePromptSessions'] as Set<string>).delete('s1');
    responseSourceLabelRef.current = 'SUB-2';
    const before = mockSendQQMessage.mock.calls.length;
    rejectSend(new DeliveryError('FALLBACK_FAILED', 'permanent failure'));
    await drain();

    expect(streamState(ch).get('s1')?.sealedPre).toBeUndefined();
    expect(mockSendQQMessage.mock.calls.length).toBe(before + 1);
    // Delivered under the sealed turn's own label, not the successor's.
    // 日本語訳: 後継のラベルではなく、封印されたターン自身のラベルで配信される。
    expect(sentContents().at(-1)).toBe('SUB\\-1\nSEALED-HEAD ');
  });

  // 【補足】運んだ封印が引き渡さないペイロード部分だけが「破棄」として計上されることを確認。
  it('counts only the payload a carried seal does not hand off as dropped', async () => {
    const ch = makeChannel();
    setReplyMsgId(ch, 'test-chat', 'msg-A');
    onPromptStart(ch, 'test-chat', 's1', 'msg-A');
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);

    // A normal production sequence: the chunk is buffered, the boundary seals
    // exactly that buffer, and the idle flush then sends it as its payload.
    // The permanent failure hands that seal to handOffSealedPre, which
    // re-stashes it for onResponseComplete to deliver — so none of the payload
    // is lost and the loss line must not charge it.
    // 日本語
    // 通常の本番の流れ: チャンクがバッファされ、境界がちょうどそのバッファを封印し、その後アイドルフラッシュがそれをペイロードとして
    // 送る。恒久失敗はその封印を handOffSealedPre に渡し、それは onResponseComplete が配信するよう再スタッシュする —
    // よってペイロードは何も失われず、損失の行はそれを計上してはならない。
    onResponseChunk(ch, 'test-chat', 'HEAD', 's1');
    onResponseBoundary(ch, 'test-chat', 's1');
    let rejectSend!: (e: unknown) => void;
    mockSendQQMessage.mockReturnValueOnce(
      new Promise<MockResponse>((_resolve, reject) => {
        rejectSend = reject;
      }),
    );
    vi.advanceTimersByTime(2000);
    await drain();

    rejectSend(new DeliveryError('RETRY_EXHAUSTED', 'permanent failure'));
    await drain();

    const logged = stderrSpy.mock.calls.map((c) => String(c[0])).join('');
    expect(logged).not.toContain('dropping 4 chars');
    expect(logged).toContain(
      'dropping nothing (4 chars preserved in the handoff seal)',
    );
    expect(streamState(ch).get('s1')?.sealedPre).toBeUndefined();

    // And the text really is preserved, not merely uncounted: completing the
    // turn delivers the stashed head.
    // 日本語訳: そしてテキストは単に数えられていないのではなく本当に保持されている: ターンを完了するとスタッシュ済みヘッドが配信される。
    await onResponseComplete(ch, 'test-chat', '', 's1');
    expect(sentContents().at(-1)).toBe('HEAD');

    stderrSpy.mockRestore();
  });

  // 【補足】部分的な運んだ封印が保持できないペイロードの末尾だけが損失として計上されることを確認。
  it('charges only the payload tail a partial carried seal cannot preserve', async () => {
    const ch = makeChannel();
    setReplyMsgId(ch, 'test-chat', 'msg-A');
    onPromptStart(ch, 'test-chat', 's1', 'msg-A');
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);

    // The boundary seals the 4-char head, then a second chunk arrives before
    // the idle flush: the payload is 'HEADtail' and the carried seal only
    // 'HEAD'. The head is preserved by the handoff, the tail really is lost,
    // so the loss is 4 characters — not the whole 8-char payload.
    // 日本語
    // 境界が 4 文字のヘッドを封印し、その後アイドルフラッシュの前に 2 つ目のチャンクが届く: ペイロードは 'HEADtail' で、
    // 運んだ封印は 'HEAD' だけ。ヘッドは引き渡しで保持され、末尾は本当に失われるので、損失は 8 文字のペイロード全体ではなく 4 文字。
    onResponseChunk(ch, 'test-chat', 'HEAD', 's1');
    onResponseBoundary(ch, 'test-chat', 's1');
    onResponseChunk(ch, 'test-chat', 'tail', 's1');
    let rejectSend!: (e: unknown) => void;
    mockSendQQMessage.mockReturnValueOnce(
      new Promise<MockResponse>((_resolve, reject) => {
        rejectSend = reject;
      }),
    );
    vi.advanceTimersByTime(2000);
    await drain();

    rejectSend(new DeliveryError('RETRY_EXHAUSTED', 'permanent failure'));
    await drain();

    const logged = stderrSpy.mock.calls.map((c) => String(c[0])).join('');
    expect(logged).toContain('dropping 4 chars');
    expect(logged).not.toContain('dropping 8 chars');

    // The preserved head is the stash the completion prepends; the tail is gone.
    // 日本語訳: 保持されたヘッドは完了処理が前置するスタッシュ。末尾は失われた。
    await onResponseComplete(ch, 'test-chat', '', 's1');
    expect(sentContents().at(-1)).toBe('HEAD');

    stderrSpy.mockRestore();
  });

  // 【補足】所有者のいない（死んだ）セッションでは、引き渡せないペイロード全体が損失として計上されることを確認。
  it('charges an unowned session the whole payload it cannot hand off', async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    setReplyMsgId(ch, 'test-chat', 'msg-A');
    onPromptStart(ch, 'test-chat', 's1', 'msg-A');
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);

    // A chunk is sealed by a boundary and then sent by the idle flush, whose
    // send is left in flight. A second boundary clears that payload from the
    // bridge's collection while it is in the air, so the entry records the
    // payload itself as cleared in flight.
    // 日本語
    // チャンクが境界で封印され、その後アイドルフラッシュによって送られ、その送信は送信中のままにされる。2 つ目の境界が、
    // そのペイロードが送信中の間にブリッジの収集からそれをクリアするので、エントリはペイロード自体を「送信中にクリアされた」と記録する。
    onResponseChunk(ch, 'test-chat', 'HEAD', 's1');
    onResponseBoundary(ch, 'test-chat', 's1');
    const deadTurn = (chp['streamState'] as Map<string, { turn: number }>).get(
      's1',
    )!.turn;
    let rejectSend!: (e: unknown) => void;
    mockSendQQMessage.mockReturnValueOnce(
      new Promise<MockResponse>((_resolve, reject) => {
        rejectSend = reject;
      }),
    );
    vi.advanceTimersByTime(2000);
    await drain();
    onResponseBoundary(ch, 'test-chat', 's1');

    // The session dies while that send is in flight, and a fresh prompt
    // restarts the turn counter at the same number — so the dead entry still
    // passes the live-turn check while owning no session at all.
    // 日本語
    // その送信中にセッションが死に、新しいプロンプトがターンカウンターを同じ番号で再開する — よって死んだエントリは、
    // どのセッションも所有していないのに、実行中ターンのチェックには合格してしまう。
    ch.onSessionDied('s1');
    onPromptStart(ch, 'test-chat', 's1', 'msg-A');
    expect((chp['turnCounter'] as Map<string, number>).get('s1')).toBe(
      deadTurn,
    );

    rejectSend(new DeliveryError('RETRY_EXHAUSTED', 'permanent failure'));
    await drain();

    const calls = stderrSpy.mock.calls.map((c) => String(c[0]));
    const logged = calls.join('');
    const failureLine = calls.find((line) =>
      line.includes('delivery failed (RETRY_EXHAUSTED)'),
    );
    // Nothing can consume the seal an unowned session carries, so all 4 chars
    // are a real loss. The accounting line must charge them and must not claim
    // the handoff preserves them: the seal is dropped on the line after.
    // 日本語
    // 所有者のいないセッションが運ぶ封印を消費できるものはないので、4 文字すべてが本当の損失。計上の行はそれを計上し、
    // 引き渡しが保持するとは主張してはならない: 封印は次の行で捨てられる。
    expect(failureLine).toMatch(/dropping 4 chars\n$/);
    expect(failureLine).not.toContain('preserved in the handoff seal');
    expect(logged).not.toContain('chars preserved in the handoff seal');
    // The dead entry's buffer was empty, so the in-flight term stays zero: the
    // same characters are not charged twice inside the line.
    // 日本語訳: 死んだエントリのバッファは空だったので、送信中の項はゼロのまま: 同じ文字が行の中で二重に計上されることはない。
    expect(failureLine).not.toContain('buffered in flight');
    expect(logged).toContain(
      'dropping 4 chars of sealed head for unowned session s1',
    );

    stderrSpy.mockRestore();
  });

  // 【補足】応答境界で、生きているアイドルタイマーを再設定しないことを確認。
  it('does not re-arm a live idle timer on a response boundary', () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const states = chp['streamState'] as Map<string, Record<string, unknown>>;
    const armed = setTimeout(() => {}, 9999);
    const state = {
      chatId: 'test-chat',
      buffer: 'RESID',
      timer: armed,
      timerReconnectId: chp['_reconnectId'],
      retryCount: 0,
      turn: 1,
    };
    states.set('s1', state);
    (chp['turnCounter'] as Map<string, number>).set('s1', 1);

    onResponseBoundary(ch, 'test-chat', 's1');
    // The handle was already going to deliver this residual (a parked retry's
    // backoff): re-arming at the shorter idle cadence would collapse that tier.
    // 日本語訳: そのハンドルは既にこの残余を配信する予定だった（保留中のリトライのバックオフ）: より短いアイドル間隔で
    // 再設定するとその段階が潰れてしまう。
    expect(states.get('s1')!['timer']).toBe(armed);
    clearTimeout(armed);
  });

  // 【補足】切断時にスタッシュされた孤立テキストが破棄されることを確認。
  it('drops stashed orphan text on disconnect', () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    stash(ch, { turn: 1, text: 'STALE-AT-DISCONNECT ' });
    const buffer = chp['streamOrphanBuffer'] as Map<string, unknown>;
    expect(buffer.has('s1')).toBe(true);

    ch.disconnect();

    // resetRoutingState clears the side buffer: without that, every session
    // that had stashed text keeps it for the process lifetime.
    // 日本語訳: resetRoutingState がサイドバッファをクリアする: それがないと、テキストをスタッシュしたセッションはすべて、
    // プロセスの生存期間中ずっとそれを持ち続ける。
    expect(buffer.has('s1')).toBe(false);
  });

  // 【補足】ブリッジが差し替えられたとき、responseBoundary の監視者が新しいブリッジへ移ることを確認。
  // （EventEmitter でブリッジを模し、listenerCount で登録数を検証する）
  it('moves the responseBoundary observer to a swapped bridge', () => {
    const bridgeA = new EventEmitter();
    const bridgeB = new EventEmitter();
    const ch = makeChannel({}, bridgeA as unknown as Record<string, unknown>);
    const chp = ch as unknown as Record<string, unknown>;

    // The constructor observed the first bridge.
    // 日本語訳: コンストラクターは最初のブリッジを監視した。
    expect(bridgeA.listenerCount('responseBoundary')).toBe(1);
    expect(chp['bridgeBoundarySealAttached']).toBe(true);

    ch.setBridge(bridgeB as never);

    // The observer must move with the bridge. Left on A it would never see the
    // live bridge's boundaries, and because attachBridgeBoundarySeal
    // early-returns on the still-true flag it could never re-attach.
    // 日本語訳: 監視者はブリッジと一緒に移らなければならない。A に残ると生きたブリッジの境界を決して見られず、
    // attachBridgeBoundarySeal はまだ true のフラグを見て早期 return するので、二度と付け直せない。
    expect(bridgeA.listenerCount('responseBoundary')).toBe(0);
    expect(bridgeB.listenerCount('responseBoundary')).toBe(1);
    expect(chp['bridgeBoundarySealAttached']).toBe(true);

    // Behavioural pin: a boundary on the live bridge still seals the stash.
    // 日本語訳: 振る舞いの固定: 生きたブリッジの境界は今もスタッシュを封印する。
    stash(ch, { turn: 1, text: 'HEAD ' });
    bridgeB.emit('responseBoundary', 's1');
    expect(
      (chp['streamOrphanBuffer'] as Map<string, { pre?: string }>).get('s1')!
        .pre,
    ).toBe('HEAD ');
  });

  // 【補足】切断後、次の READY（接続完了）で responseBoundary の監視者が付け直されることを確認。
  it('re-attaches the responseBoundary observer after disconnect, on the next READY', () => {
    const bridge = new EventEmitter();
    const ch = makeChannel({}, bridge as unknown as Record<string, unknown>);
    const chp = ch as unknown as Record<string, unknown>;
    expect(bridge.listenerCount('responseBoundary')).toBe(1);

    ch.disconnect();
    // resetRoutingState detaches the observer; only finalizeReady re-attaches
    // it, so the flag must be false here for the re-attach to do anything.
    // 日本語訳: resetRoutingState は監視者を外す。付け直すのは finalizeReady だけなので、付け直しが効くにはここでフラグが false である必要がある。
    expect(bridge.listenerCount('responseBoundary')).toBe(0);
    expect(chp['bridgeBoundarySealAttached']).toBe(false);

    // finalizeReady early-returns without a socket, so give it one.
    // 日本語訳: finalizeReady はソケットがないと早期 return するので、ソケットを与える。
    chp['ws'] = {};
    chp['disposed'] = false;
    (chp['finalizeReady'] as () => void).call(ch);

    expect(bridge.listenerCount('responseBoundary')).toBe(1);
    expect(chp['bridgeBoundarySealAttached']).toBe(true);
    // And the re-attached observer is live, not merely counted.
    // 日本語訳: そして付け直された監視者は、数が合っているだけでなく実際に生きている。
    stash(ch, { turn: 1, text: 'HEAD ' });
    bridge.emit('responseBoundary', 's1');
    expect(
      (chp['streamOrphanBuffer'] as Map<string, { pre?: string }>).get('s1')!
        .pre,
    ).toBe('HEAD ');
  });

  // 【補足】最終配信の失敗で捨てられる封印済みヘッドが、ログに記録されることを確認。
  it('logs the sealed head a failed final delivery discards', async () => {
    const ch = makeChannel();
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    setReplyMsgId(ch, 'test-chat', 'msg-A');
    onPromptStart(ch, 'test-chat', 's1', 'msg-A');
    // A boundary-sealed head waiting in the side buffer for this turn.
    // 日本語訳: このターンのために、境界で封印されたヘッドがサイドバッファで待っている。
    stash(ch, { turn: 1, text: 'HEAD-BODY', pre: 'HEAD-BODY' });
    mockSendQQMessage.mockRejectedValue(new Error('429 rate limited'));

    await expect(onResponseComplete(ch, 'test-chat', '', 's1')).rejects.toThrow(
      '429',
    );

    // The head has no other copy, so the failed delivery must say what was
    // dropped and why (delete-before-send stays; there is no redelivery).
    // 日本語訳: ヘッドには他にコピーがないので、失敗した配信は何をなぜ捨てたかを伝えなければならない（送信前の削除は維持し、再配信はない）。
    const logged = stderrSpy.mock.calls.map((c) => String(c[0])).join('');
    expect(logged).toContain('dropping 9 chars of sealed head');
    expect(logged).toContain('429 rate limited');
    stderrSpy.mockRestore();
  });

  // 【補足】一時的にブロックされた最終セグメントを、封印済みヘッドの損失として報告する前に再試行することを確認。
  it('re-attempts a transiently blocked final segment before reporting the sealed-head loss', async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    setReplyMsgId(ch, 'test-chat', 'msg-A');
    onPromptStart(ch, 'test-chat', 's1', 'msg-A');
    stash(ch, { turn: 1, text: 'HEAD-BODY', pre: 'HEAD-BODY' });
    // The route can resolve on a later attempt (token refresh), so the
    // completion must re-attempt instead of ending the turn as if the segment
    // had been delivered.
    // 日本語訳: ルートは後の試行（トークン更新）で解決できるかもしれないので、完了処理はセグメントが配信されたかのようにターンを
    // 終えるのではなく、再試行しなければならない。
    let routeCalls = 0;
    chp['resolveRoute'] = async () => {
      routeCalls++;
      return { block: 'transient' };
    };

    const completion = onResponseComplete(ch, 'test-chat', '', 's1');
    for (let i = 0; i < 5; i++) {
      await vi.advanceTimersByTimeAsync(4000);
      await drain();
    }
    await completion;

    expect(routeCalls).toBeGreaterThan(1);
    expect(mockSendQQMessage).not.toHaveBeenCalled();
    expect(stderrSpy.mock.calls.map((c) => String(c[0])).join('')).toContain(
      'dropping 9 chars of sealed head',
    );
    stderrSpy.mockRestore();
  });

  // 【補足】一時的にブロックされたアイドルフラッシュが再バッファされ、リトライで配信されることを確認。
  it('re-buffers a transiently blocked idle flush and delivers it on the retry', async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const flushedSessions = chp['flushedSessions'] as Set<string>;
    const realResolveRoute = chp['resolveRoute'] as (
      chatId: string,
    ) => Promise<unknown>;
    // The first idle flush hits a route that a later token refresh can clear;
    // it resolves to a block instead of throwing (resolveRoute's transient
    // class). The retry then resolves a usable route.
    // 日本語訳: 最初のアイドルフラッシュは、後のトークン更新で解消し得るルートに当たる。それは例外を投げずにブロック（resolveRoute の
    // 一時的クラス）として解決される。その後リトライが使えるルートを解決する。
    let routeCalls = 0;
    chp['resolveRoute'] = async (chatId: string) => {
      routeCalls++;
      if (routeCalls === 1) return { block: 'transient' };
      return realResolveRoute.call(ch, chatId);
    };

    onResponseChunk(ch, 'test-chat', 'blocked payload', 's1');
    vi.advanceTimersByTime(2000);
    await drain();

    // The blocked flush never reached the wire, so it must not be recorded as
    // delivered; the payload stays buffered for the retry.
    // 日本語訳: ブロックされたフラッシュは送信に届いていないので、配信済みとして記録してはならない。ペイロードはリトライのためにバッファに残る。
    expect(routeCalls).toBe(1);
    expect(flushedSessions.has('s1')).toBe(false);
    expect(mockSendQQMessage).not.toHaveBeenCalled();
    const state = streamState(ch).get('s1');
    expect(state?.buffer).toBe('blocked payload');
    expect((state as unknown as { retryCount: number }).retryCount).toBe(1);

    // The retry's route resolves, so the text reaches the wire.
    // 日本語訳: リトライのルートは解決するので、テキストが送信される。
    vi.advanceTimersByTime(2000);
    await drain();

    expect(mockSendQQMessage).toHaveBeenCalledTimes(1);
    expect(mockSendQQMessage).toHaveBeenCalledWith(
      'https://api.sgroup.qq.com',
      '/v2/users/test-chat/messages',
      'test-token',
      { msg_type: 2, markdown: { content: 'blocked payload' } },
    );
  });

  // 【補足】maxFlushRetries が無制限（0）でも、完了時の送信は独自の上限（FINAL_SEGMENT_ROUTE_ATTEMPTS）で打ち切られることを確認。
  it('bounds a completion send by its own ceiling when maxFlushRetries is unlimited', async () => {
    const ch = makeChannel({ maxFlushRetries: 0 });
    const chp = ch as unknown as Record<string, unknown>;
    const sessionAnchors = chp['sessionReplyMsgId'] as Map<string, unknown>;
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    setReplyMsgId(ch, 'test-chat', 'msg-A');
    onPromptStart(ch, 'test-chat', 's1', 'msg-A');
    stash(ch, { turn: 1, text: 'HEAD-BODY', pre: 'HEAD-BODY' });
    // maxFlushRetries: 0 is documented "unlimited" and the fire-and-forget
    // flush paths rely on that. This send is awaited inside the turn, so
    // honoring "unlimited" here means a route that never clears keeps the
    // turn — and the shared session's turn lock — open forever.
    // 日本語
    // maxFlushRetries: 0 は「無制限」と文書化されており、投げっぱなし（fire-and-forget）のフラッシュ経路はそれに依存している。
    // この送信はターンの中で await されるので、ここで「無制限」を守ると、解消しないルートがターン — と共有セッションの
    // ターンロック — を永久に開いたままにしてしまう。
    let routeCalls = 0;
    chp['resolveRoute'] = async () => {
      routeCalls++;
      return { block: 'transient' };
    };

    const completion = onResponseComplete(ch, 'test-chat', '', 's1');
    // Settlement is observed through a flag, never by awaiting the promise: if
    // the foreground ceiling is dropped the retry loop never ends, and awaiting
    // it here would hang the suite instead of failing it.
    // 日本語
    // 決着はフラグで観測し、Promise を await することはしない: フォアグラウンドの上限が外されるとリトライのループは終わらず、
    // ここで await するとテストが失敗せずにスイートがハングしてしまう。
    let settled = false;
    void completion.finally(() => {
      settled = true;
    });

    await vi.advanceTimersByTimeAsync(600_000);
    await drain();

    expect(settled).toBe(true);
    // The ceiling, not maxFlushRetries: attempts 1 and 2 back off, attempt 3 is
    // the bound and reports the loss.
    // 日本語訳: 上限は maxFlushRetries ではなく固有の上限: 試行 1 と 2 はバックオフし、試行 3 が上限で損失を報告する。
    expect(routeCalls).toBe(3);
    expect(mockSendQQMessage).not.toHaveBeenCalled();
    expect(stderrSpy.mock.calls.map((c) => String(c[0])).join('')).toContain(
      'dropping 9 chars of sealed head',
    );
    // The caller releases the anchor only after the helper returns, so a
    // settled completion must have done it.
    // 日本語訳: 呼び出し側はヘルパーが return した後にだけアンカーを解放するので、決着した完了処理はそれを済ませていなければならない。
    expect(sessionAnchors.has('s1')).toBe(false);
    stderrSpy.mockRestore();
  });

  // 【補足】恒久的にブロックされた最終セグメントが配信できない封印済みヘッドを、報告することを確認。
  it('reports the sealed head a permanently blocked final segment cannot deliver', async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    setReplyMsgId(ch, 'test-chat', 'msg-A');
    onPromptStart(ch, 'test-chat', 's1', 'msg-A');
    stash(ch, { turn: 1, text: 'HEAD-BODY', pre: 'HEAD-BODY' });
    // A permanently unavailable route resolves to a block instead of throwing,
    // so only an explicit loss log can make the dropped sealed head observable.
    // 日本語訳: 恒久的に利用できないルートは例外を投げずにブロックとして解決されるので、捨てられた封印済みヘッドを観測可能にできるのは明示的な損失ログだけ。
    chp['resolveRoute'] = async () => ({ block: 'permanent' });

    await onResponseComplete(ch, 'test-chat', '', 's1');

    expect(mockSendQQMessage).not.toHaveBeenCalled();
    expect(stderrSpy.mock.calls.map((c) => String(c[0])).join('')).toContain(
      'dropping 9 chars of sealed head',
    );
    stderrSpy.mockRestore();
  });

  // 【補足】返信アンカーが期限切れの古い完了処理が恒久的にブロックされた場合も、配信できない封印済みヘッドを報告することを確認。
  it('reports the sealed head a permanently blocked stale completion with an expired reply anchor cannot deliver', async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    // The reachable anchorless-stale route: an inbound turn whose own reply
    // anchor is past REPLY_MSG_ID_TTL_MS (an inbound QQ envelope always carries
    // a messageId, so TTL expiry is how the anchor goes missing) while a
    // predecessor's deferred flush still owns the stale streamState entry, so
    // onResponseComplete takes its anchorless fallback.
    // 日本語
    // 到達可能な「アンカーなし・古い状態」の経路: 自分の返信アンカーが REPLY_MSG_ID_TTL_MS を過ぎた受信ターン（QQ の受信
    // エンベロープは常に messageId を持つので、アンカーがなくなるのは TTL 失効による）があり、前任の延期フラッシュがまだ
    // 古い streamState エントリを所有しているので、onResponseComplete はアンカーなしのフォールバックを通る。
    (
      chp['sessionReplyMsgId'] as Map<
        string,
        { msgId: string; timestamp: number }
      >
    ).set('s1', { msgId: 'msg-A', timestamp: Date.now() - (300_000 + 1000) });
    streamState(ch).set('s1', {
      chatId: 'test-chat',
      buffer: '',
      timer: null,
      retryCount: 0,
      turn: 0,
    });
    (chp['turnCounter'] as Map<string, number>).set('s1', 1);
    stash(ch, { turn: 1, text: 'HEAD-BODY', pre: 'HEAD-BODY' });
    chp['resolveRoute'] = async () => ({ block: 'permanent' });
    // Branch pin: the anchored-stale path claims the msgId through
    // beginMsgSeqSend, the anchorless fallback never does. Without this the
    // test still passes if the fixture drifts to a live anchor, because both
    // branches route through sendFinalSegmentChecked and neither reaches the
    // wire.
    // 日本語
    // 分岐の固定: アンカー付きの古い経路は beginMsgSeqSend で msgId を確保するが、アンカーなしのフォールバックは決してしない。
    // これがないと、フィクスチャが生きたアンカーにずれてもテストは通ってしまう。両分岐とも sendFinalSegmentChecked を通り、
    // どちらも送信に届かないから。
    const beginSpy = vi.spyOn(
      ch as unknown as { beginMsgSeqSend: (msgId: string) => void },
      'beginMsgSeqSend',
    );

    await onResponseComplete(ch, 'test-chat', '', 's1');

    // The fallback used to reach the SendBlock-discarding base path, so a
    // permanent block looked delivered and the sealed head vanished silently.
    // 日本語訳: フォールバックは以前、SendBlock を捨てる基底経路に到達していたので、恒久的なブロックが配信済みに見え、
    // 封印済みヘッドが黙って消えていた。
    expect(mockSendQQMessage).not.toHaveBeenCalled();
    expect(beginSpy).not.toHaveBeenCalled();
    // The expired anchor is still this turn's, so it is released.
    // 日本語訳: 期限切れのアンカーはまだこのターンのものなので、解放される。
    expect((chp['sessionReplyMsgId'] as Map<string, unknown>).has('s1')).toBe(
      false,
    );
    expect(stderrSpy.mock.calls.map((c) => String(c[0])).join('')).toContain(
      'dropping 9 chars of sealed head',
    );
    stderrSpy.mockRestore();
  });

  // 【補足】置き換え済みのスタッシュは 1 回だけ報告され、封印済みヘッドの損失として二重に報告されないことを確認。
  it('reports a superseded stash once instead of also as a lost sealed head', async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    // The reachable anchorless-stale route: this inbound turn (1) has no reply
    // anchor of its own left (past REPLY_MSG_ID_TTL_MS), while a predecessor's
    // deferred flush still owns the stale streamState entry (turn 0), so
    // onResponseComplete takes its stale-state branch.
    // 日本語
    // 到達可能な「アンカーなし・古い状態」の経路: この受信ターン（1）には自分の返信アンカーがもう残っていない
    // （REPLY_MSG_ID_TTL_MS を過ぎた）一方、前任の延期フラッシュがまだ古い streamState エントリ（ターン 0）を所有しているので、
    // onResponseComplete は古い状態の分岐を通る。
    (
      chp['sessionReplyMsgId'] as Map<
        string,
        { msgId: string; timestamp: number }
      >
    ).set('s1', { msgId: 'msg-A', timestamp: Date.now() - (300_000 + 1000) });
    streamState(ch).set('s1', {
      chatId: 'test-chat',
      buffer: '',
      timer: null,
      retryCount: 0,
      turn: 0,
    });
    (chp['turnCounter'] as Map<string, number>).set('s1', 1);
    // The stash belongs to the SUPERSEDED turn 0: this completion never carries
    // it, so it is dropped rather than delivered.
    // 日本語訳: スタッシュは置き換え済みのターン 0 のもの: この完了処理がそれを運ぶことはないので、配信されずに捨てられる。
    stash(ch, { turn: 0, text: 'HEAD-BODY!', pre: 'HEAD-BODY!' });
    chp['resolveRoute'] = async () => ({ block: 'permanent' });

    await onResponseComplete(ch, 'test-chat', '', 's1');

    const logged = stderrSpy.mock.calls.map((c) => String(c[0])).join('');
    // The superseded stash is dropped with its own log...
    // 日本語訳: 置き換え済みのスタッシュは自分のログとともに捨てられる…
    expect(logged).toContain('dropping 10 chars of superseded turn 0 for s1');
    // ...but the same characters must not be reported AGAIN as a sealed-head
    // loss caused by a delivery that never carried them.
    // 日本語訳: …しかし同じ文字を、それを運んでもいない配信による封印済みヘッドの損失として「再び」報告してはならない。
    expect(logged).not.toContain('sealed head');
    stderrSpy.mockRestore();
  });

  // 【補足】アンカーなしの古い完了処理の送信中に後継が設定したアンカーが、消されないことを確認。
  it('keeps a successor anchor installed mid-send by an anchorless-stale completion', async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    // No session anchor of this turn's at all, plus a stale streamState entry
    // owned by an earlier turn: onResponseComplete takes its anchorless
    // fallback.
    // 日本語訳: このターンのセッションアンカーがまったくなく、さらに以前のターンが所有する古い streamState エントリがある:
    // onResponseComplete はアンカーなしのフォールバックを通る。
    streamState(ch).set('s1', {
      chatId: 'test-chat',
      buffer: '',
      timer: null,
      retryCount: 0,
      turn: 0,
    });
    (chp['turnCounter'] as Map<string, number>).set('s1', 1);
    stash(ch, { turn: 1, text: 'HEAD-BODY', pre: 'HEAD-BODY' });
    const anchors = chp['sessionReplyMsgId'] as Map<
      string,
      { msgId: string; timestamp: number }
    >;
    chp['resolveRoute'] = async () => {
      // /clear deletes the session queue, so a successor turn can start while
      // this wedged final send is still in flight and install its own anchor.
      // 日本語訳: /clear はセッションのキューを削除するので、この詰まった最終送信がまだ送信中の間に後継ターンが始まり、
      // 自分のアンカーを設定し得る。
      onPromptStart(ch, 'test-chat', 's1', 'msg-SUCCESSOR');
      return { block: 'permanent' };
    };

    await onResponseComplete(ch, 'test-chat', '', 's1');

    // The unguarded release by sessionId alone deleted the successor's anchor.
    // 日本語訳: sessionId だけによるガードなしの解放が、後継のアンカーを消していた。
    expect(anchors.get('s1')?.msgId).toBe('msg-SUCCESSOR');
    stderrSpy.mockRestore();
  });

  // 【補足】通常の完了処理の送信中に後継が設定したアンカーが、消されないことを確認。
  it('keeps a successor anchor installed mid-send by a normal completion', async () => {
    const ch = makeChannel();
    const chp = ch as unknown as Record<string, unknown>;
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    setReplyMsgId(ch, 'test-chat', 'msg-A');
    onPromptStart(ch, 'test-chat', 's1', 'msg-A');
    // This turn owns a live streamState entry with a buffered final segment.
    // 日本語訳: このターンは、バッファ済みの最終セグメントを持つ生きた streamState エントリを所有している。
    streamState(ch).set('s1', {
      chatId: 'test-chat',
      buffer: 'HEAD-BODY',
      timer: null,
      retryCount: 0,
      turn: 1,
    });
    const anchors = chp['sessionReplyMsgId'] as Map<
      string,
      { msgId: string; timestamp: number }
    >;
    chp['resolveRoute'] = async () => {
      onPromptStart(ch, 'test-chat', 's1', 'msg-SUCCESSOR');
      return { block: 'permanent' };
    };

    await onResponseComplete(ch, 'test-chat', '', 's1');

    // The unguarded release at the main completion path deleted the
    // successor's anchor.
    // 日本語訳: メインの完了経路でのガードなしの解放が、後継のアンカーを消していた。
    expect(anchors.get('s1')?.msgId).toBe('msg-SUCCESSOR');
    stderrSpy.mockRestore();
  });

  // 【補足】セッション消滅時にサイドバッファから捨てられるヘッドが、ログに記録されることを確認。
  it('logs the head a session death discards from the side buffer', () => {
    const ch = makeChannel();
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    stash(ch, { turn: 1, text: 'DEAD-HEAD ' });
    ch.onSessionDied('s1');
    // Head text the bridge already cleared must not vanish silently.
    // 日本語訳: ブリッジが既にクリアしたヘッドのテキストが、黙って消えてはならない。
    expect(stderrSpy.mock.calls.map((c) => String(c[0])).join('')).toContain(
      'dropping 10 chars',
    );
    stderrSpy.mockRestore();
  });

  it('logs the sealed head a session death discards with the entry', () => {
    const ch = makeChannel();
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    // A boundary-sealed head sits on the live streamState entry — the only copy
    // of the opening the bridge cleared from its collection.
    // 日本語訳: 境界で封印されたヘッドが生きた streamState エントリにある — ブリッジが収集からクリアした冒頭部分の唯一のコピー。
    streamState(ch).set('s1', {
      chatId: 'test-chat',
      buffer: '',
      timer: null,
      retryCount: 0,
      turn: 1,
      sealedPre: 'SEALED-HEAD-TEXT',
    });

    ch.onSessionDied('s1');

    // A died session has no owner left to hand the seal to, so its loss must be
    // observable like every other drop (and the entry must still be gone).
    // 日本語訳: 死んだセッションにはもう封印を引き渡す所有者がいないので、その損失は他のすべての破棄と同様に観測可能でなければならない
    // （そしてエントリは消えていなければならない）。
    expect(stderrSpy.mock.calls.map((c) => String(c[0])).join('')).toContain(
      'dropping 16 chars of sealed head for unowned session s1',
    );
    expect(streamState(ch).has('s1')).toBe(false);
    stderrSpy.mockRestore();
  });
});

// 【補足】テストダブル（モックした @qwen-code/channel-base）が、サニタイザー類を手書きの模造品ではなく実際の出荷実装のまま
// 公開していることを確認する。冒頭の vi.mock ファクトリで `actual.xxx` を渡していることの固定。
describe('channel-base test double', () => {
  it('sanitizer exports are the shipped implementations, not mirrors', async () => {
    const actual = await vi.importActual<
      typeof import('@qwen-code/channel-base')
    >('@qwen-code/channel-base');
    const mocked = await import('@qwen-code/channel-base');
    expect(mocked.sanitizeLogText).toBe(actual.sanitizeLogText);
    expect(mocked.sanitizeSenderName).toBe(actual.sanitizeSenderName);
    expect(mocked.sanitizePromptText).toBe(actual.sanitizePromptText);
    expect(mocked.truncateCodePoints).toBe(actual.truncateCodePoints);
  });
});
