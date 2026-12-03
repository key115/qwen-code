// 【補足】このファイルの役割: QQChannel（QQChannel.ts）の「状態の永続化」まわりの単体テスト。
// QQ ボットはプロセス再起動（デーモン再起動など）をまたいで返信を続けるために、次の情報をファイルに保存する:
//  - <name>-state.json: chatTypeMap（c2c/group の別）、replyMsgId（返信先メッセージ ID）、
//    msgSeqMap（返信の連番）、groupActiveMsgEnabled、botOpenIdByGroup など
//  - <name>-sessions.json とそのバックアップ: 会話セッションの対応表
// 対象メソッド: saveQQState（デバウンス保存）/ flushQQState（即時保存）/ restoreQQState（読み込み）/
// backupGlobalSessions・restoreGlobalSessions / fixRestoredSessions（旧形式の修復）/
// fetchToken（資格情報ファイルの採用可否、QR ログインへのフォールバック条件）。
// node:fs をメモリ上の連想配列（fsStore）に差し替えているので、実ファイルには一切書き込まない。
import { writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// 【補足】vi.mock() のファクトリから参照するモック関数は vi.hoisted() で作る必要がある
// （vi.mock() はファイル先頭へ巻き上げられ、通常の const より先に評価されるため）。
const { mockSendQQMessage, mockFetchAccessToken } = vi.hoisted(() => ({
  mockSendQQMessage: vi.fn(),
  mockFetchAccessToken: vi.fn(),
}));

// 【補足】仮想ファイルシステム。fsStore はパス → ファイル内容、fsExists は内容なしで
// 「存在するだけ」のパスを表す。beforeEach で毎回空に戻す。
// これらは let 変数なので、vi.mock() のファクトリ内の関数から（呼び出し時に）参照できる。
let fsStore: Record<string, string> = {};
let fsExists: Record<string, boolean> = {};

// 【補足】node:fs を仮想ファイルシステムに差し替える。QQChannel が使う関数だけを用意している:
//  - readFileSync: 無いパスは実物同様に例外（ENOENT 相当）を投げる
//  - writeFileSync / renameSync: fsStore を書き換える（tmp ファイルに書いて rename する原子的書き込みを再現）
//  - existsSync: fsExists か fsStore にあれば true
vi.mock('node:fs', () => ({
  mkdirSync: vi.fn(),
  readFileSync: vi.fn((path: string) => {
    const content = fsStore[path];
    if (content === undefined) throw new Error('ENOENT');
    return content;
  }),
  writeFileSync: vi.fn((path: string, data: string) => {
    fsStore[path] = data;
  }),
  existsSync: vi.fn((path: string) => !!fsExists[path] || path in fsStore),
  renameSync: vi.fn((src: string, dst: string) => {
    fsStore[dst] = fsStore[src];
    delete fsStore[src];
  }),
}));

// 【補足】QQ の HTTP API（api.ts）をモック化する。メッセージ送信やアクセストークン取得で
// 実際の QQ サーバーへ通信しないようにし、fetchAccessToken の呼ばれ方をテストで確認する。
vi.mock('./api.js', () => ({
  sendQQMessage: mockSendQQMessage,
  getApiBase: () => 'https://api.sgroup.qq.com',
  fetchAccessToken: mockFetchAccessToken,
  fetchGatewayUrl: vi.fn(),
}));

// 【補足】保存済み資格情報ファイルの読み込み（accounts.ts の loadCredentials）のモック。
// 既定では null（ファイル無し）を返す。`vi.fn<() => ...>` のジェネリクスで戻り値の型を指定している。
const { mockLoadCredentials } = vi.hoisted(() => ({
  mockLoadCredentials: vi.fn<() => { appId: string; appSecret: string } | null>(
    () => null,
  ),
}));

// 【補足】accounts.ts（資格情報ファイルの場所・読み書き）をモック化する。
vi.mock('./accounts.js', () => ({
  getCredsFilePath: () => '/tmp/test-creds.json',
  loadCredentials: mockLoadCredentials,
  saveCredentials: vi.fn(),
}));

// 【補足】QR ログイン（login.ts）のモック。実際に QR を表示してユーザーのスキャンを待つ代わりに、
// 即座に固定の資格情報を返す。
const { mockQrCodeLogin } = vi.hoisted(() => ({
  mockQrCodeLogin: vi.fn(async () => ({
    appId: 'qr-app',
    appSecret: 'qr-secret',
  })),
}));

vi.mock('./login.js', () => ({
  qrCodeLogin: mockQrCodeLogin,
  startQrLogin: vi.fn(),
}));

// The pure channel-base helpers stay the shipped implementations rather than
// hand-written mirrors, so a test that drives one cannot diverge from what
// production imports. Every helper QQChannel imports from
// `@qwen-code/channel-base` is aliased here and pinned to the real module by
// the test double suite at the bottom of this file.
// 日本語
// channel-base の純粋な（副作用のない）ヘルパー関数は、手書きの似せた実装ではなく
// 出荷される実装そのものを使う。こうすることで、ヘルパーを通るテストが本番の import と
// 食い違うことがない。QQChannel が `@qwen-code/channel-base` から import するヘルパーは
// すべてここで別名として取り込み、このファイル末尾の「test double」スイートで本物の
// モジュールと同一であることを固定している。
// 【補足】vi.importActual() はモックを無視して本物のモジュールを読み込む。トップレベル await を使っている。
const realChannelBase = await vi.importActual<
  typeof import('@qwen-code/channel-base')
>('@qwen-code/channel-base');

// 【補足】channel-base 全体をモックに差し替える。ChannelBase（QQChannel の親クラス）と
// SessionRouter は最小限の偽物にし、ファイルパスの基点 getGlobalQwenDir() は '/tmp/test-qwen' に固定する。
// ChannelBase の偽物はコンストラクタ引数を保存するだけ。options.router が渡されればそれを使う
// （fixRestoredSessions のテストで router の中身を差し込むため）。
vi.mock('@qwen-code/channel-base', () => ({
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
  },
  SessionRouter: class {
    restoreSessions(): Promise<void> {
      return Promise.resolve();
    }
  },
  getGlobalQwenDir: () => '/tmp/test-qwen',
  sanitizeSenderName: realChannelBase.sanitizeSenderName,
  sanitizePromptText: realChannelBase.sanitizePromptText,
  sanitizeLogText: realChannelBase.sanitizeLogText,
  singleScopeRoutingKey: realChannelBase.singleScopeRoutingKey,
  truncateCodePoints: realChannelBase.truncateCodePoints,
  truncateUtf16Units: realChannelBase.truncateUtf16Units,
  unwrapMessageRoutingKey: realChannelBase.unwrapMessageRoutingKey,
}));

// 【補足】すべてのモック設定が終わった後で QQChannel を動的 import する。
const { QQChannel } = await import('./QQChannel.js');

// 【補足】InstanceType<typeof QQChannel> は「QQChannel クラスのインスタンスの型」を取り出す型演算。
// QQChannel を動的 import しているため、クラス名をそのまま型として書けないので使っている。
type QQChannelClass = InstanceType<typeof QQChannel>;

// 【補足】テスト用に、外部ルーターを渡さない「単体動作モード」の QQChannel を作る。
// 単体動作モードでは、セッションファイルとしてチャネル専用の test-bot-sessions.json を使う。
function makeChannel(): QQChannelClass {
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
      groups: {},
      appID: 'test-app-id',
      appSecret: 'test-secret',
    },
    {} as unknown as import('@qwen-code/channel-base').AcpBridge,
  );
  return ch;
}

// 【補足】QQChannel が使う各ファイルのパス（getGlobalQwenDir() = '/tmp/test-qwen' 配下）。
//  - statePath: QQ 固有の状態ファイル
//  - sessionsPath: 単体動作モードのセッションファイル
//  - globalSessionsPath: 外部ルーター（デーモン）を渡したときに使う共有 sessions.json
//  - sessionsBackupPath: 切断時に取るセッションファイルのバックアップ
const statePath = join('/tmp/test-qwen', 'channels', 'test-bot-state.json');
const sessionsPath = join(
  '/tmp/test-qwen',
  'channels',
  'test-bot-sessions.json',
);
const globalSessionsPath = join('/tmp/test-qwen', 'channels', 'sessions.json');
const sessionsBackupPath = join(
  '/tmp/test-qwen',
  'channels',
  'test-bot-sessions-backup.json',
);

// 【補足】各テストの前に偽タイマー（fake timers）を有効にし、仮想ファイルシステムとモック履歴を初期化する。
// 偽タイマーを使うと setTimeout を vi.advanceTimersByTime() で任意に進められ、
// 500ms のデバウンスを実時間を待たずに検証できる。
beforeEach(() => {
  vi.useFakeTimers();
  fsStore = {};
  fsExists = {};
  vi.clearAllMocks();
});

afterEach(() => {
  vi.useRealTimers();
});

// 【補足】saveQQState: 状態をファイルへ保存する。頻繁に呼ばれるため、500ms のデバウンス
// （短時間の連続呼び出しを最後の 1 回にまとめる）で同期 I/O によるイベントループのブロックを減らす。
// ─── saveQQState ─────────────────────────────────────────────────

describe('saveQQState', () => {
  // 【補足】呼んだ直後には書き込まない（タイマー待ち）ことを確認する。
  // `ch as unknown as { saveQQState: () => void }` は private メソッドをテストから呼ぶための型の付け替え。
  it('debounces writes — does not write immediately', () => {
    const ch = makeChannel();
    (ch as unknown as { saveQQState: () => void }).saveQQState();
    expect(writeFileSync).not.toHaveBeenCalled();
  });

  // 【補足】500ms 経過後に「.tmp ファイルへ書き込み → 本来のパスへ rename」の順で保存すること、
  // パーミッションが 0o600（所有者のみ読み書き可）であることを確認する。
  // tmp + rename は、書き込み途中でクラッシュしても壊れたファイルが残らないようにする定石。
  it('writes to tmp file then renames after 500ms debounce', () => {
    const ch = makeChannel();
    (ch as unknown as { saveQQState: () => void }).saveQQState();
    vi.advanceTimersByTime(500);

    const tmpPath = statePath + '.tmp';
    expect(writeFileSync).toHaveBeenCalledWith(tmpPath, expect.any(String), {
      mode: 0o600,
    });
    expect(renameSync).toHaveBeenCalledWith(tmpPath, statePath);
  });

  // 【補足】保存対象の各 Map がすべて JSON に含まれることを確認する。
  // Map はそのまま JSON にできないため、[key, value] の配列の配列（Map の entries）として保存される。
  it('persists chatTypeMap, replyMsgId, msgSeqMap, groupActiveMsgEnabled', () => {
    const ch = makeChannel();
    const chatTypeMap = (
      ch as unknown as { chatTypeMap: Map<string, 'c2c' | 'group'> }
    ).chatTypeMap;
    const replyMsgId = (
      ch as unknown as {
        replyMsgId: Map<string, { msgId: string; timestamp: number }>;
      }
    ).replyMsgId;
    const msgSeqMap = (ch as unknown as { msgSeqMap: Map<string, number> })
      .msgSeqMap;
    const groupActiveMsgEnabled = (
      ch as unknown as { groupActiveMsgEnabled: Map<string, boolean> }
    ).groupActiveMsgEnabled;

    chatTypeMap.set('u1', 'c2c');
    chatTypeMap.set('g1', 'group');
    replyMsgId.set('u1', { msgId: 'msg_abc', timestamp: 1000 });
    msgSeqMap.set('msg_abc', 3);
    groupActiveMsgEnabled.set('g1', true);
    const botOpenIdByGroup = (
      ch as unknown as { botOpenIdByGroup: Map<string, string> }
    ).botOpenIdByGroup;
    botOpenIdByGroup.set('g1', 'abc123def456abc123def456abc123de');

    (ch as unknown as { saveQQState: () => void }).saveQQState();
    vi.advanceTimersByTime(500);

    const written = fsStore[statePath];
    const parsed = JSON.parse(written);
    expect(parsed.chatTypeMap).toEqual([
      ['u1', 'c2c'],
      ['g1', 'group'],
    ]);
    expect(parsed.replyMsgId).toEqual([
      ['u1', { msgId: 'msg_abc', timestamp: 1000 }],
    ]);
    expect(parsed.msgSeqMap).toEqual([['msg_abc', 3]]);
    expect(parsed.groupActiveMsgEnabled).toEqual([['g1', true]]);
    expect(parsed.botOpenIdByGroup).toEqual([
      ['g1', 'abc123def456abc123def456abc123de'],
    ]);
  });

  // 【補足】500ms 以内に 3 回呼んでも書き込みは 1 回だけ（デバウンスが効いている）ことを確認する。
  it('debounces multiple calls within 500ms into a single write', () => {
    const ch = makeChannel();
    (ch as unknown as { saveQQState: () => void }).saveQQState();
    (ch as unknown as { saveQQState: () => void }).saveQQState();
    (ch as unknown as { saveQQState: () => void }).saveQQState();
    vi.advanceTimersByTime(500);
    expect(writeFileSync).toHaveBeenCalledTimes(1);
  });
});

// 【補足】flushQQState: デバウンスを待たずに即座に保存する。切断・終了時に未保存分を確実に書き出すために使う。
// ─── flushQQState ────────────────────────────────────────────────

describe('flushQQState', () => {
  // 【補足】タイマーを進めなくても即時に書き込むことを確認する。
  it('writes immediately (skips debounce)', () => {
    const ch = makeChannel();
    (ch as unknown as { flushQQState: () => void }).flushQQState();
    expect(writeFileSync).toHaveBeenCalledWith(
      statePath + '.tmp',
      expect.any(String),
      { mode: 0o600 },
    );
  });

  // 【補足】保留中のデバウンス保存がある状態で flush した場合、flush の 1 回だけで済み、
  // 後からデバウンスのタイマーが発火して二重に書かないことを確認する。
  it('cancels pending debounce when flushing', () => {
    const ch = makeChannel();
    (ch as unknown as { saveQQState: () => void }).saveQQState();
    (ch as unknown as { flushQQState: () => void }).flushQQState();
    vi.advanceTimersByTime(500);
    expect(writeFileSync).toHaveBeenCalledTimes(1);
  });

  // 【補足】disconnect() の中で flushQQState が呼ばれ、終了時に状態が保存されることを確認する。
  it('called during disconnect()', () => {
    const ch = makeChannel();
    ch.disconnect();
    expect(writeFileSync).toHaveBeenCalledWith(
      statePath + '.tmp',
      expect.any(String),
      { mode: 0o600 },
    );
  });
});

// 【補足】restoreQQState: 起動時に状態ファイルを読み込んで各 Map を復元する。戻り値は「復元できたか」。
// ファイルは手で編集されたり古い形式だったりし得るので、不正値の除外や旧形式の変換も検証する。
// ─── restoreQQState ──────────────────────────────────────────────

describe('restoreQQState', () => {
  // 【補足】状態ファイルが無ければ false を返す（初回起動）ことを確認する。
  it('returns false when state file does not exist', () => {
    const ch = makeChannel();
    const result = (
      ch as unknown as { restoreQQState: () => boolean }
    ).restoreQQState();
    expect(result).toBe(false);
  });

  // 【補足】chatTypeMap（ID ごとの c2c/group の別）が復元され、true が返ることを確認する。
  // これが無いと再起動後に送信先 API（C2C 用 / グループ用）を選べない。
  it('restores chatTypeMap from disk', () => {
    fsStore[statePath] = JSON.stringify({
      chatTypeMap: [
        ['u1', 'c2c'],
        ['g1', 'group'],
      ],
    });
    const ch = makeChannel();
    const result = (
      ch as unknown as { restoreQQState: () => boolean }
    ).restoreQQState();
    expect(result).toBe(true);

    const chatTypeMap = (
      ch as unknown as { chatTypeMap: Map<string, 'c2c' | 'group'> }
    ).chatTypeMap;
    expect(chatTypeMap.get('u1')).toBe('c2c');
    expect(chatTypeMap.get('g1')).toBe('group');
  });

  // 【補足】replyMsgId（返信先メッセージ ID）が復元されることを確認する。
  // ファイル側は旧形式（文字列のみ）だが、復元後は { msgId, timestamp } のオブジェクトになっている。
  it('restores replyMsgId from disk', () => {
    fsStore[statePath] = JSON.stringify({
      replyMsgId: [['u1', 'msg_abc']],
    });
    const ch = makeChannel();
    (ch as unknown as { restoreQQState: () => boolean }).restoreQQState();

    const replyMsgId = (ch as unknown as { replyMsgId: Map<string, string> })
      .replyMsgId;
    expect(replyMsgId.get('u1')?.msgId).toBe('msg_abc');
  });

  // 【補足】msgSeqMap（msg_id ごとの返信連番）が復元されることを確認する。
  // QQ は同じ msg_id への返信で msg_seq が重複すると拒否するため、再起動後も続きの番号から送る必要がある。
  it('restores msgSeqMap from disk', () => {
    fsStore[statePath] = JSON.stringify({
      replyMsgId: [['u1', 'msg_abc']],
      msgSeqMap: [['msg_abc', 5]],
    });
    const ch = makeChannel();
    (ch as unknown as { restoreQQState: () => boolean }).restoreQQState();

    const msgSeqMap = (ch as unknown as { msgSeqMap: Map<string, number> })
      .msgSeqMap;
    expect(msgSeqMap.get('msg_abc')).toBe(5);
  });

  // 【補足】チャット単位の replyMsgId には無いが、セッション単位の返信アンカー（sessionReplyMsgId）が
  // まだ参照している msg_id の連番は、復元時に捨てないことを確認する。
  it('keeps a sequence counter whose msg_seq is still held by a session anchor', () => {
    fsStore[statePath] = JSON.stringify({
      replyMsgId: [['u1', 'msg-current']],
      msgSeqMap: [
        ['msg-current', 2],
        ['msg-live', 5],
      ],
    });
    const ch = makeChannel();
    // A live session is still anchored to msg-live (the chat-level entry only
    // names the newer msg-current), so restoring must not drop its counter.
    // 日本語
    // 生きているセッションがまだ msg-live に紐づいている（チャット単位のエントリは新しい
    // msg-current しか指していない）ので、復元時にそのカウンターを落としてはならない。
    const sessionReplyMsgId = (
      ch as unknown as {
        sessionReplyMsgId: Map<string, { msgId: string; timestamp: number }>;
      }
    ).sessionReplyMsgId;
    sessionReplyMsgId.set('s1', { msgId: 'msg-live', timestamp: Date.now() });
    (ch as unknown as { restoreQQState: () => boolean }).restoreQQState();

    const msgSeqMap = (ch as unknown as { msgSeqMap: Map<string, number> })
      .msgSeqMap;
    expect(msgSeqMap.get('msg-live')).toBe(5);
    expect(msgSeqMap.get('msg-current')).toBe(2);
  });

  // 【補足】どの返信文脈（replyMsgId / セッションのアンカー）からも参照されない連番は、
  // 復元時に捨てる（不要なエントリを溜め込まない）ことを確認する。
  it('discards sequence counters without a restored reply context', () => {
    fsStore[statePath] = JSON.stringify({
      replyMsgId: [['u1', 'msg-current']],
      msgSeqMap: [
        ['msg-current', 2],
        ['msg-orphan', 7],
      ],
    });
    const ch = makeChannel();
    (ch as unknown as { restoreQQState: () => boolean }).restoreQQState();

    const msgSeqMap = (ch as unknown as { msgSeqMap: Map<string, number> })
      .msgSeqMap;
    expect(msgSeqMap.get('msg-current')).toBe(2);
    expect(msgSeqMap.has('msg-orphan')).toBe(false);
  });

  // 【補足】groupActiveMsgEnabled（グループごとの能動メッセージ送信可否）が true/false とも復元されることを確認する。
  it('restores groupActiveMsgEnabled from disk', () => {
    fsStore[statePath] = JSON.stringify({
      groupActiveMsgEnabled: [
        ['g1', true],
        ['g2', false],
      ],
    });
    const ch = makeChannel();
    (ch as unknown as { restoreQQState: () => boolean }).restoreQQState();

    const groupActiveMsgEnabled = (
      ch as unknown as { groupActiveMsgEnabled: Map<string, boolean> }
    ).groupActiveMsgEnabled;
    expect(groupActiveMsgEnabled.get('g1')).toBe(true);
    expect(groupActiveMsgEnabled.get('g2')).toBe(false);
  });

  // 【補足】旧形式（値が文字列）の replyMsgId が新形式（{ msgId, timestamp }）へ正規化されることを確認する。
  it('normalizes string-format replyMsgId entries to object format', () => {
    fsStore[statePath] = JSON.stringify({
      replyMsgId: [
        ['u1', 'msg_old'],
        ['u2', 'msg_new'],
      ],
    });
    const ch = makeChannel();
    (ch as unknown as { restoreQQState: () => boolean }).restoreQQState();

    const replyMsgId = (ch as unknown as { replyMsgId: Map<string, string> })
      .replyMsgId;
    expect(replyMsgId.get('u1')?.msgId).toBe('msg_old');
    expect(replyMsgId.get('u2')?.msgId).toBe('msg_new');
  });

  // 【補足】壊れた JSON でも例外で落ちず false を返すことを確認する（起動を止めないため）。
  it('does not crash on invalid JSON', () => {
    fsStore[statePath] = 'not json {{{';
    const ch = makeChannel();
    const result = (
      ch as unknown as { restoreQQState: () => boolean }
    ).restoreQQState();
    expect(result).toBe(false);
  });

  // 【補足】chatTypeMap の値が 'c2c' / 'group' 以外のエントリは捨てることを確認する。
  it('filters invalid chatTypeMap values (only c2c/group accepted)', () => {
    fsStore[statePath] = JSON.stringify({
      chatTypeMap: [
        ['u1', 'c2c'],
        ['u2', 'invalid'],
        ['u3', 'group'],
      ],
    });
    const ch = makeChannel();
    (ch as unknown as { restoreQQState: () => boolean }).restoreQQState();

    const chatTypeMap = (
      ch as unknown as { chatTypeMap: Map<string, 'c2c' | 'group'> }
    ).chatTypeMap;
    expect(chatTypeMap.get('u1')).toBe('c2c');
    expect(chatTypeMap.has('u2')).toBe(false);
    expect(chatTypeMap.get('u3')).toBe('group');
  });

  // 【補足】msgSeqMap の値が負数や数値以外のエントリは捨てることを確認する。
  it('filters invalid msgSeqMap values (negative or non-number)', () => {
    fsStore[statePath] = JSON.stringify({
      replyMsgId: [['u1', 'a']],
      msgSeqMap: [
        ['a', 3],
        ['b', -1],
        ['c', 'notanum'],
      ],
    });
    const ch = makeChannel();
    (ch as unknown as { restoreQQState: () => boolean }).restoreQQState();

    const msgSeqMap = (ch as unknown as { msgSeqMap: Map<string, number> })
      .msgSeqMap;
    expect(msgSeqMap.get('a')).toBe(3);
    expect(msgSeqMap.has('b')).toBe(false);
    expect(msgSeqMap.has('c')).toBe(false);
  });

  // 【補足】旧形式の replyMsgId（文字列のみ）が新形式に変換されることを、1 件だけのケースでも確認する。
  it('normalizes old-format replyMsgId (string only) to new format', () => {
    fsStore[statePath] = JSON.stringify({
      replyMsgId: [['u1', 'msg_old_fmt']],
    });
    const ch = makeChannel();
    (ch as unknown as { restoreQQState: () => boolean }).restoreQQState();

    const replyMsgId = (ch as unknown as { replyMsgId: Map<string, string> })
      .replyMsgId;
    const entry = replyMsgId.get('u1');
    expect(entry?.msgId).toBe('msg_old_fmt');
  });
});

// 【補足】セッションファイルのバックアップと復元。start.ts は終了時にセッションファイルを消すことがあるため、
// disconnect() で先にバックアップを取り、次回起動時に元ファイルが無ければバックアップから戻す。
// これにより再起動後も同じ会話セッションを続けられる。
// 【補足】ここで使う makeChannel() は単体動作モードなので、対象ファイルは sessionsPath（test-bot-sessions.json）。
// ─── backupGlobalSessions / restoreGlobalSessions ────────────────

describe('backupGlobalSessions / restoreGlobalSessions', () => {
  // 【補足】disconnect() でセッションファイルの内容がバックアップパスへコピーされることを確認する。
  it('backupGlobalSessions copies sessions.json to backup path on disconnect', () => {
    fsStore[sessionsPath] = JSON.stringify({ key: 'session-data' });
    const ch = makeChannel();
    ch.disconnect();

    expect(fsStore[sessionsBackupPath]).toBe(
      JSON.stringify({ key: 'session-data' }),
    );
  });

  // 【補足】セッションファイルが無ければバックアップを作らないことを確認する。
  it('backupGlobalSessions does nothing when sessions.json does not exist', () => {
    const ch = makeChannel();
    ch.disconnect();
    expect(fsStore[sessionsBackupPath]).toBeUndefined();
  });

  // 【補足】空のセッションファイルはバックアップしない（空で正常なバックアップを上書きしない）ことを確認する。
  it('backupGlobalSessions does nothing for empty sessions.json', () => {
    fsStore[sessionsPath] = '';
    const ch = makeChannel();
    ch.disconnect();
    expect(fsStore[sessionsBackupPath]).toBeUndefined();
  });

  // 【補足】セッションファイルが無くバックアップがある場合、バックアップから書き戻すことを確認する。
  it('restoreGlobalSessions restores from backup when sessions.json missing', () => {
    fsStore[sessionsBackupPath] = JSON.stringify({ restored: true });
    const ch = makeChannel();
    (
      ch as unknown as { restoreGlobalSessions: () => void }
    ).restoreGlobalSessions();

    expect(fsStore[sessionsPath]).toBe(JSON.stringify({ restored: true }));
  });

  // 【補足】セッションファイルが既にある場合は、バックアップで上書きしない（新しい状態を守る）ことを確認する。
  it('restoreGlobalSessions does not overwrite existing sessions.json', () => {
    fsStore[sessionsPath] = JSON.stringify({ existing: true });
    fsStore[sessionsBackupPath] = JSON.stringify({ restored: true });
    const ch = makeChannel();
    (
      ch as unknown as { restoreGlobalSessions: () => void }
    ).restoreGlobalSessions();

    expect(fsStore[sessionsPath]).toBe(JSON.stringify({ existing: true }));
  });

  // 【補足】両方とも無ければ何もしないことを確認する。
  it('restoreGlobalSessions does nothing when backup is also missing', () => {
    const ch = makeChannel();
    (
      ch as unknown as { restoreGlobalSessions: () => void }
    ).restoreGlobalSessions();
    expect(fsStore[sessionsPath]).toBeUndefined();
  });

  // 【補足】ファイル書き込みが失敗しても disconnect() が例外を投げず、stderr にエラーを出すだけで済むことを確認する。
  // writeFileSync の最初の 1 回（flushQQState の状態保存）だけを失敗させ、stderr への出力はスパイで捕まえて黙らせる。
  it('backup/restore failures do not crash (caught by try/catch)', () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockReturnValue(true as never);
    vi.mocked(writeFileSync).mockImplementationOnce(() => {
      throw new Error('disk full');
    });
    fsStore[sessionsPath] = JSON.stringify({ key: 'data' });
    const ch = makeChannel();
    try {
      expect(() => ch.disconnect()).not.toThrow();
      expect(stderr).toHaveBeenCalledWith(
        expect.stringContaining('flushQQState write failed: disk full'),
      );
    } finally {
      stderr.mockRestore();
    }
  });
});

// 【補足】fixRestoredSessions: 古いバージョンのルーターが「セッション ID が空（undefined）」の
// エントリを残してしまう不具合への互換修復。sessions.json の内容を読み、SessionRouter の private な
// Map（toSession / toTarget / toCwd）に正しい ID を書き戻す。
// これらのテストでは options.router に Map を持つ偽ルーターを渡すため、共有の sessions.json
// （globalSessionsPath）が使われる。
// ─── fixRestoredSessions ─────────────────────────────────────────

describe('fixRestoredSessions', () => {
  // 【補足】toSession に undefined のセッション ID があり、sessions.json に正しい ID がある場合、
  // toSession / toTarget / toCwd がすべて正しい ID で埋め直され、undefined キーのエントリが残らないことを確認する。
  it('fixes undefined sessionIds in SessionRouter maps', () => {
    const toSession = new Map<string, string>();
    const toTarget = new Map<string, unknown>();
    const toCwd = new Map<string, string>();

    const entryKey = 'some_key';
    toSession.set(entryKey, undefined as unknown as string);

    const sessionsData: Record<
      string,
      { sessionId: string; target: unknown; cwd: string }
    > = {};
    sessionsData[entryKey] = {
      sessionId: 'correct-sid',
      target: { chatId: 'u1' },
      cwd: '/tmp/u1',
    };
    fsStore[globalSessionsPath] = JSON.stringify(sessionsData);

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
        groups: {},
        appID: 'test-app-id',
        appSecret: 'test-secret',
      },
      {} as unknown as import('@qwen-code/channel-base').AcpBridge,
      {
        router: {
          restoreSessions: () => Promise.resolve(),
          toSession,
          toTarget,
          toCwd,
        } as unknown as import('@qwen-code/channel-base').SessionRouter,
      },
    );

    (
      ch as unknown as { fixRestoredSessions: () => void }
    ).fixRestoredSessions();

    expect(toSession.get(entryKey)).toBe('correct-sid');
    expect(toTarget.get('correct-sid')).toEqual({ chatId: 'u1' });
    expect(toCwd.get('correct-sid')).toBe('/tmp/u1');
    expect(toTarget.has(undefined as unknown as string)).toBe(false);
  });

  // 【補足】sessions.json が無ければ何もしないことを確認する。
  it('does nothing when sessions.json does not exist', () => {
    const toSession = new Map<string, string>();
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
        groups: {},
        appID: 'test-app-id',
        appSecret: 'test-secret',
      },
      {} as unknown as import('@qwen-code/channel-base').AcpBridge,
      {
        router: {
          restoreSessions: () => Promise.resolve(),
          toSession,
          toTarget: new Map(),
        } as unknown as import('@qwen-code/channel-base').SessionRouter,
      },
    );

    (
      ch as unknown as { fixRestoredSessions: () => void }
    ).fixRestoredSessions();
    expect(toSession.size).toBe(0);
  });

  // 【補足】既に有効な ID を持つエントリは書き換えないことを確認する。
  it('skips entries that already have valid sessionIds', () => {
    const toSession = new Map<string, string>();
    const toTarget = new Map<string, unknown>();

    toSession.set('k1', 'already-valid');
    toTarget.set('already-valid', { chatId: 'existing' });

    fsStore[globalSessionsPath] = JSON.stringify({
      k1: {
        sessionId: 'already-valid',
        target: { chatId: 'existing' },
        cwd: '/tmp',
      },
    });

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
        groups: {},
        appID: 'test-app-id',
        appSecret: 'test-secret',
      },
      {} as unknown as import('@qwen-code/channel-base').AcpBridge,
      {
        router: {
          restoreSessions: () => Promise.resolve(),
          toSession,
          toTarget,
        } as unknown as import('@qwen-code/channel-base').SessionRouter,
      },
    );

    (
      ch as unknown as { fixRestoredSessions: () => void }
    ).fixRestoredSessions();

    expect(toSession.get('k1')).toBe('already-valid');
  });
});

// Pin the mock's pure channel-base helpers to the shipped module: dropping an
// export from the factory (as happened to `truncateUtf16Units`) reddens here
// instead of leaving a latent "No export is defined on the mock" error for the
// next test that drives QQChannel's call sites. This covers every helper
// QQChannel imports from `@qwen-code/channel-base`.
// 日本語
// モックが持つ channel-base の純粋ヘルパーが、出荷されるモジュールのものと同一であることを固定する。
// モックのファクトリから export が抜けた場合（実際に `truncateUtf16Units` で起きた）、
// 次に QQChannel の呼び出し箇所を通るテストで「No export is defined on the mock」という
// 潜在的なエラーになる代わりに、ここで失敗する。QQChannel が `@qwen-code/channel-base` から
// import するすべてのヘルパーを対象にしている。
describe('channel-base test double', () => {
  // 【補足】toBe は参照の同一性（Java の ==）で比較するので、「同じ関数オブジェクト」であることを確認している。
  it('exposes the shipped channel-base helpers by identity', async () => {
    const actual = await vi.importActual<
      typeof import('@qwen-code/channel-base')
    >('@qwen-code/channel-base');
    const mocked = await import('@qwen-code/channel-base');
    expect(mocked.sanitizeSenderName).toBe(actual.sanitizeSenderName);
    expect(mocked.sanitizePromptText).toBe(actual.sanitizePromptText);
    expect(mocked.sanitizeLogText).toBe(actual.sanitizeLogText);
    expect(mocked.singleScopeRoutingKey).toBe(actual.singleScopeRoutingKey);
    expect(mocked.truncateCodePoints).toBe(actual.truncateCodePoints);
    expect(mocked.truncateUtf16Units).toBe(actual.truncateUtf16Units);
    expect(mocked.unwrapMessageRoutingKey).toBe(actual.unwrapMessageRoutingKey);
  });
});

// 【補足】資格情報ファイルを採用するかどうかのテスト。資格情報ファイルは共有の QWEN_HOME 配下に
// チャネル名をキーとして置かれるため、デーモン（qwen serve）では別のワークスペースが QR でバインドした
// Bot の資格情報が入っている可能性がある。それを採用すると他人の Bot に接続してしまうので、
// デーモンのワーカー（環境変数 QWEN_CODE_SERVE=1）では使わない。
// FOREIGN は「別のワークスペースの資格情報」を表すダミー値。
describe('shared credentials file adoption', () => {
  const FOREIGN = { appId: 'OTHER-WORKSPACE-APPID', appSecret: 'other-secret' };
  const originalServe = process.env['QWEN_CODE_SERVE'];

  const channel = () =>
    new QQChannel(
      'qq-bot',
      {
        type: 'qq',
        token: '',
        senderPolicy: 'open' as const,
        allowedUsers: [],
        sessionScope: 'user' as const,
        cwd: '/tmp',
        groupPolicy: 'disabled' as const,
        groups: {},
      },
      {} as unknown as import('@qwen-code/channel-base').AcpBridge,
    );

  // 【補足】各テスト後に環境変数とモックを元に戻し、他のテストへ影響させない。
  afterEach(() => {
    if (originalServe === undefined) delete process.env['QWEN_CODE_SERVE'];
    else process.env['QWEN_CODE_SERVE'] = originalServe;
    mockLoadCredentials.mockReset();
    mockLoadCredentials.mockReturnValue(null);
    vi.restoreAllMocks();
  });

  // 【補足】デーモンのワーカーでは、設定に資格情報が無いとき資格情報ファイルを読まずに
  // エラー（has no appID/appSecret）にすることを確認する。QR ログインもしない（見ている人がいないため）。
  // fetchToken は private なので型を付け替えて call() で呼び出している。
  it('never adopts the name-keyed file in a daemon worker', async () => {
    process.env['QWEN_CODE_SERVE'] = '1';
    mockLoadCredentials.mockReturnValue(FOREIGN);
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const ch = channel();
    await expect(
      (ch as unknown as { fetchToken: () => Promise<void> }).fetchToken.call(
        ch,
      ),
    ).rejects.toThrow(/has no appID\/appSecret/);
    // The file holds another workspace's bot; it must not be consulted at all.
    // 日本語
    // このファイルには別のワークスペースの Bot が入っているので、そもそも参照してはならない。
    expect(mockLoadCredentials).not.toHaveBeenCalled();
    expect(mockFetchAccessToken).not.toHaveBeenCalled();
  });

  // 【補足】対話的な CLI 実行（QWEN_CODE_SERVE なし）では、従来どおり資格情報ファイルを採用し、
  // その appId / appSecret でアクセストークンを取得することを確認する。
  it('still adopts the file for an interactive CLI run', async () => {
    delete process.env['QWEN_CODE_SERVE'];
    mockLoadCredentials.mockReturnValue(FOREIGN);
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    mockFetchAccessToken.mockResolvedValue({
      accessToken: 'tok',
      expiresIn: 7200,
    });
    const ch = channel();
    await expect(
      (ch as unknown as { fetchToken: () => Promise<void> }).fetchToken.call(
        ch,
      ),
    ).resolves.toBeUndefined();
    expect(mockFetchAccessToken).toHaveBeenCalledWith(
      FOREIGN.appId,
      FOREIGN.appSecret,
    );
  });
});

// 【補足】資格情報が無いときの QR ログインへのフォールバックを、どの実行形態で許すかのテスト。
// 判定は stdout/stderr が端末（TTY）かどうかではなく、デーモンのワーカーかどうか（QWEN_CODE_SERVE=1）だけで決まる。
describe('credential-less QR fallback visibility guard', () => {
  // A stream cannot distinguish a pipe to a human-visible `tee` from a pipe to
  // a daemon worker, so the guard keys on the supervisor's explicit context.
  // Every terminal shape must keep working, including the piped ones.
  // 日本語
  // ストリームからは「人が見ている `tee` へのパイプ」と「デーモンのワーカーへのパイプ」を区別できないので、
  // ガードはスーパーバイザーが明示的に付ける文脈（環境変数）をキーにする。
  // パイプされた形も含め、端末で動かすすべての形態が動き続けなければならない。
  // 【補足】cells の各行は [説明, デーモンか, stdout が TTY か, stderr が TTY か, 例外になるべきか]。
  // デーモンなら TTY の有無に関係なく例外、端末ならパイプされていても QR ログイン（モック）で成功する。
  const cells: Array<[string, boolean, boolean, boolean, boolean]> = [
    ['daemon worker, stdout tty', true, true, true, true],
    ['daemon worker, stdout piped', true, false, false, true],
    ['terminal, both tty', false, true, true, false],
    ['terminal, stdout piped through tee', false, false, true, false],
    ['terminal, stderr redirected', false, true, false, false],
  ];

  // 【補足】process.stdout/stderr の isTTY を書き換えるので、元のプロパティ記述子（descriptor）と
  // 環境変数を保存しておき、afterEach で正確に元へ戻す。
  const original = {
    out: Object.getOwnPropertyDescriptor(process.stdout, 'isTTY'),
    err: Object.getOwnPropertyDescriptor(process.stderr, 'isTTY'),
    serve: process.env['QWEN_CODE_SERVE'],
  };
  // 【補足】Object.defineProperty で isTTY を上書きする。isTTY は通常の代入で変えられない場合があるため。
  const setTTY = (stream: NodeJS.WriteStream, value: boolean) => {
    Object.defineProperty(stream, 'isTTY', {
      value,
      configurable: true,
      writable: true,
    });
  };

  afterEach(() => {
    // 【補足】元の記述子があれば戻し、元々無かった（TTY でない環境）なら削除する。
    for (const [stream, desc] of [
      [process.stdout, original.out],
      [process.stderr, original.err],
    ] as const) {
      if (desc) Object.defineProperty(stream, 'isTTY', desc);
      else delete (stream as unknown as Record<string, unknown>)['isTTY'];
    }
    if (original.serve === undefined) delete process.env['QWEN_CODE_SERVE'];
    else process.env['QWEN_CODE_SERVE'] = original.serve;
    vi.restoreAllMocks();
  });

  // 【補足】各セル（実行形態）ごとに環境変数と TTY 状態を設定し、fetchToken が
  // 例外になるか（デーモン）、QR ログインのモック経由でトークン取得に成功するか（端末）を確認する。
  it.each(cells)(
    '%s -> throws=%s',
    async (_label, daemon, stdoutTTY, stderrTTY, shouldThrow) => {
      if (daemon) process.env['QWEN_CODE_SERVE'] = '1';
      else delete process.env['QWEN_CODE_SERVE'];
      setTTY(process.stdout, stdoutTTY);
      setTTY(process.stderr, stderrTTY);
      vi.spyOn(process.stderr, 'write').mockReturnValue(true);
      mockFetchAccessToken.mockResolvedValue({
        accessToken: 'tok',
        expiresIn: 7200,
      });
      const ch = new QQChannel(
        'guard-bot',
        {
          type: 'qq',
          token: '',
          senderPolicy: 'open' as const,
          allowedUsers: [],
          sessionScope: 'user' as const,
          cwd: '/tmp',
          groupPolicy: 'disabled' as const,
          groups: {},
        },
        {} as unknown as import('@qwen-code/channel-base').AcpBridge,
      );
      const fetchToken = (
        ch as unknown as { fetchToken: () => Promise<void> }
      ).fetchToken.bind(ch);
      if (shouldThrow) {
        await expect(fetchToken()).rejects.toThrow(/has no appID\/appSecret/);
      } else {
        await expect(fetchToken()).resolves.toBeUndefined();
      }
    },
  );
});
