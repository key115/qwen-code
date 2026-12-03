import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import type {
  ChannelAgentBridge,
  ChannelConfig,
  Envelope,
} from '@qwen-code/channel-base';

// 【補足】このファイルの役割: GitlabAdapter.ts の GitlabChannel（GitLab の To-Do リスト API を定期ポーリングし、
// ボット宛てのメンション等をエージェントへの入力に変換して、応答を Issue/MR のコメントとして投稿する
// チャネル）の単体テスト。主な検証観点:
//   - connect(): ボットのユーザー名取得、API クライアントの構築、許可ユーザー名の小文字正規化
//   - pollOnce(): To-Do の取得・フィルタ・カーソル（処理済み位置）の更新・To-Do の完了処理
//   - Envelope（チャネル共通の受信メッセージ形式）の組み立てとテンプレート展開
//   - 応答・エラー通知のコメント投稿と 👀 リアクションの付け外し
// モック方針: GitLab API クライアント（@gitbeaker/rest の Gitlab）を丸ごと偽物に差し替え、ネットワークに
// 出ないようにする。カーソルの保存先は QWEN_HOME を一時ディレクトリに向けて実ファイルで扱う。

// 【補足】vi.mock() は import より先に実行されるよう巻き上げられるため、下の `import { Gitlab }` は
// この偽物（vi.fn()）を受け取る。各テストの beforeEach で mockApi を返すよう設定する。
vi.mock('@gitbeaker/rest', () => ({
  Gitlab: vi.fn(),
}));

import { Gitlab } from '@gitbeaker/rest';
import { GitlabChannel } from './GitlabAdapter.js';

// 【補足】テストデータを作るファクトリ関数群（overrides で一部だけ上書きできる）:
//   makeConfig(): チャネル設定。ポリシーはすべて open、'mentioned' 用のプロンプトテンプレートは
//     展開結果を検証しやすいよう全プレースホルダー（%project% 等）を並べたもの
//   makeBridge(): エージェントとの橋渡し（ChannelAgentBridge）のモック
//   makeTodo(): GitLab の To-Do API が返す 1 件分（Issue #42 で alice が @test-bot をメンション）
//   makeNote(): Issue/MR のコメント（note）1 件分
function makeConfig(
  overrides: Record<string, unknown> = {},
): ChannelConfig & Record<string, unknown> {
  return {
    type: 'gitlab',
    token: 'test-token',
    senderPolicy: 'open',
    allowedUsers: [],
    sessionScope: 'chat_thread',
    cwd: '/tmp/test',
    groupPolicy: 'open',
    dmPolicy: 'open',
    groups: { '*': {} },
    action_prompt_template: {
      mentioned:
        'Project: %project% | URL: %project_url% | Author: %author% | Type: %target_type% | IID: %iid% | Title: %title% | TodoID: %todo_id%',
    },
    ...overrides,
  };
}

function makeBridge(): ChannelAgentBridge {
  return {
    newSession: vi.fn().mockResolvedValue('session-1'),
    loadSession: vi.fn(),
    prompt: vi.fn().mockResolvedValue('response'),
    cancelSession: vi.fn(),
    on: vi.fn(),
    off: vi.fn(),
    emit: vi.fn(),
  } as unknown as ChannelAgentBridge;
}

function makeTodo(overrides: Record<string, unknown> = {}) {
  return {
    id: 100,
    action_name: 'mentioned',
    target_type: 'Issue',
    target_url: 'https://gitlab.com/owner/repo/-/issues/42#note_1001',
    body: '@test-bot please fix this',
    state: 'pending',
    created_at: '2026-07-02T09:00:00.000Z',
    updated_at: '2026-07-02T10:00:00.000Z',
    project: {
      id: 1,
      path_with_namespace: 'owner/repo',
    },
    author: { id: 10, username: 'alice', name: 'Alice' },
    target: { id: 200, iid: 42, title: 'Test Issue' },
    ...overrides,
  };
}

function makeNote(overrides: Record<string, unknown> = {}) {
  return {
    id: 1001,
    body: '@test-bot please fix this',
    system: false,
    confidential: false,
    created_at: '2026-07-02T09:30:00.000Z',
    updated_at: '2026-07-02T09:30:00.000Z',
    author: { id: 10, username: 'alice', name: 'Alice' },
    ...overrides,
  };
}

/** Subclass that captures envelopes instead of running the full ChannelBase pipeline. （ChannelBase の処理パイプライン全体を動かさず、Envelope を記録するだけのサブクラス） */
// 【補足】テスト用サブクラスの工夫:
//   - handleInbound(): エージェントに渡す代わりに inboundEnvelopes に溜める（handleInboundError で失敗も再現可）
//   - startPollLoop(): タイマーでの自動ポーリングを止め、テストから pollOnce() を手動で呼ぶ
//   - getInboundErrorSourceLabel(): エラー通知に付くラベルをテストから指定できるようにする
//   - testSendThreadMessage(): protected な sendThreadMessage() を外から呼ぶための公開ラッパー
// `override` は親クラスのメソッドを上書きしていることを明示するキーワード（Java の @Override 相当だが、
// 親に該当メソッドがなければコンパイルエラーになる）。
class TestableGitlabChannel extends GitlabChannel {
  inboundEnvelopes: Envelope[] = [];
  handleInboundError: Error | null = null;
  inboundErrorSourceLabel: string | undefined;

  override async handleInbound(envelope: Envelope): Promise<void> {
    if (this.handleInboundError) throw this.handleInboundError;
    this.inboundEnvelopes.push(envelope);
  }

  protected override startPollLoop(): void {
    // no-op: tests call pollOnce() manually
    // 何もしない: テストは pollOnce() を手動で呼ぶ
  }

  protected override getInboundErrorSourceLabel(
    _envelope: Envelope,
  ): string | undefined {
    return this.inboundErrorSourceLabel;
  }

  async testSendThreadMessage(
    chatId: string,
    threadId: string,
    text: string,
    sourceLabel?: string,
  ): Promise<void> {
    return this.sendThreadMessage(chatId, threadId, text, sourceLabel);
  }
}

// 【補足】gitbeaker の Gitlab クライアントの偽物。GitlabChannel が使う API だけを用意している:
//   Users.showCurrentUser: ボット自身のユーザー名取得（メンション判定に使う）
//   TodoLists.all / done: 未処理 To-Do の取得と完了化
//   IssueNotes / MergeRequestNotes: コメントの取得・投稿
//   Issues.show / MergeRequests.show: 本文（description）の取得
//   *NoteAwardEmojis: コメントへの絵文字リアクション（👀）の付与・削除
function createMockApi() {
  return {
    Users: {
      showCurrentUser: vi.fn().mockResolvedValue({
        id: 99999,
        username: 'test-bot',
        name: 'Test Bot',
      }),
    },
    TodoLists: {
      all: vi.fn().mockResolvedValue([]),
      done: vi.fn().mockResolvedValue(undefined),
    },
    IssueNotes: {
      all: vi.fn().mockResolvedValue([]),
      create: vi.fn().mockResolvedValue({}),
    },
    MergeRequestNotes: {
      all: vi.fn().mockResolvedValue([]),
      create: vi.fn().mockResolvedValue({}),
    },
    Issues: {
      show: vi.fn().mockResolvedValue({ description: 'Issue description' }),
    },
    MergeRequests: {
      show: vi.fn().mockResolvedValue({ description: 'MR description' }),
    },
    IssueNoteAwardEmojis: {
      award: vi.fn().mockResolvedValue({ id: 9000 }),
      remove: vi.fn().mockResolvedValue(undefined),
    },
    MergeRequestNoteAwardEmojis: {
      award: vi.fn().mockResolvedValue({ id: 9000 }),
      remove: vi.fn().mockResolvedValue(undefined),
    },
  };
}

describe('GitlabChannel', () => {
  let channel: TestableGitlabChannel;
  let mockApi: ReturnType<typeof createMockApi>;
  let savedQwenHome: string | undefined;
  let tempDir: string;

  // 【補足】各テストの前に QWEN_HOME を一時ディレクトリへ向け（カーソルファイル等が実環境の ~/.qwen に
  // 書かれないように）、Gitlab コンストラクタが mockApi を返すよう設定してチャネルを作る。
  // afterEach で QWEN_HOME を元に戻し、一時ディレクトリを削除する。
  beforeEach(() => {
    savedQwenHome = process.env.QWEN_HOME;
    tempDir = mkdtempSync(join(tmpdir(), 'qwen-gl-test-'));
    process.env.QWEN_HOME = tempDir;
    vi.clearAllMocks();

    mockApi = createMockApi();
    vi.mocked(Gitlab).mockImplementation(() => mockApi as never);

    channel = new TestableGitlabChannel(
      'test-gitlab',
      makeConfig(),
      makeBridge(),
    );
  });

  afterEach(() => {
    if (savedQwenHome === undefined) delete process.env.QWEN_HOME;
    else process.env.QWEN_HOME = savedQwenHome;
    rmSync(tempDir, { recursive: true, force: true });
  });

  // 【補足】connect() でボット名の取得などの初期化だけを済ませ、すぐ disconnect() してループを止めたうえで、
  // カーソルを「初期化済み・処理済み ID 0」にする。これで次の pollOnce() は初回の読み捨てを経ずに
  // すべての To-Do を新規として処理する。pollOnce() は protected なので型キャストして呼ぶ。
  async function initWithoutLoop() {
    await channel.connect();
    channel.disconnect();
    channel.cursor = {
      lastProcessedId: 0,
      initialized: true,
      repo: {},
    };
  }

  async function pollOnce() {
    await (channel as unknown as { pollOnce: () => Promise<void> }).pollOnce();
  }

  // 【補足】接続処理の検証: ボット名の取得、baseUrl 末尾スラッシュの除去、ボット名取得失敗時の例外、
  // 許可ユーザー名・グループ（プロジェクトパス）の大文字小文字を区別しない照合。
  // GitLab のユーザー名やパスは大文字小文字を区別せずにルーティングされるため、正規化しないと
  // 'Alice' と設定したユーザーが 'alice' として届いたときに拒否されてしまう。
  describe('connect', () => {
    it('resolves bot username via gitbeaker', async () => {
      await channel.connect();
      expect(mockApi.Users.showCurrentUser).toHaveBeenCalledOnce();
      channel.disconnect();
    });

    it('constructs Gitlab client with correct host', async () => {
      const config = makeConfig({ baseUrl: 'https://gitlab.example.com/' });
      const ch = new TestableGitlabChannel('test-gl', config, makeBridge());
      await ch.connect();
      expect(Gitlab).toHaveBeenCalledWith(
        expect.objectContaining({
          host: 'https://gitlab.example.com',
          token: 'test-token',
        }),
      );
      ch.disconnect();
    });

    it('throws when bot identity fails', async () => {
      mockApi.Users.showCurrentUser.mockRejectedValue(
        new Error('network error'),
      );
      await expect(channel.connect()).rejects.toThrow('network error');
    });

    it('normalizes allowedUsers to lowercase', async () => {
      const config = makeConfig({
        senderPolicy: 'allowlist',
        allowedUsers: ['Alice'],
      });
      const ch = new TestableGitlabChannel('test-gl', config, makeBridge());
      await ch.connect();
      expect(ch.config.allowedUsers).toEqual(['alice']);
      ch.disconnect();
    });

    it('normalizes per-group allowedUsers to lowercase for the group sender gate', async () => {
      const config = makeConfig({
        groups: { '*': { senders: 'allowlist', allowedUsers: ['Alice'] } },
      });
      const ch = new TestableGitlabChannel('test-gl', config, makeBridge());
      await ch.connect();

      const groupGate = (
        ch as unknown as {
          senderGateFor(target: { isGroup: boolean; chatId: string }): {
            isAllowed: (senderId: string) => boolean;
          };
        }
      ).senderGateFor({ isGroup: true, chatId: 'owner/repo' });
      expect(groupGate.isAllowed('alice')).toBe(true);
      expect(groupGate.isAllowed('bob')).toBe(false);
      expect(ch.config.groups['*']?.allowedUsers).toEqual(['alice']);
      ch.disconnect();
    });

    it('matches a mixed-case project path case-insensitively for the sender policy', async () => {
      // GitLab routing is case-insensitive but path_with_namespace preserves
      // case (e.g. CalcProgrammer1/OpenRGB). A lower-case chatId must still
      // resolve the mixed-case group's sender allowlist instead of falling
      // back to the open default.
      // 日本語
      // GitLab のルーティングは大文字小文字を区別しないが、path_with_namespace は大文字小文字を保持する
      // （例: CalcProgrammer1/OpenRGB）。小文字の chatId でも、大文字混じりのグループに設定した
      // 送信者許可リストを解決できなければならない（既定の open に落ちてはいけない）。
      const config = makeConfig({
        groupPolicy: 'allowlist',
        groups: {
          'CalcProgrammer1/OpenRGB': {
            senders: 'allowlist',
            allowedUsers: ['Alice'],
          },
        },
      });
      const ch = new TestableGitlabChannel('test-gl', config, makeBridge());
      await ch.connect();

      const groupGate = (
        ch as unknown as {
          senderGateFor(target: { isGroup: boolean; chatId: string }): {
            isAllowed: (senderId: string) => boolean;
          };
        }
      ).senderGateFor({ isGroup: true, chatId: 'calcprogrammer1/openrgb' });
      expect(groupGate.isAllowed('alice')).toBe(true);
      expect(groupGate.isAllowed('bob')).toBe(false);
      ch.disconnect();
    });

    it('admits a mixed-case project path through the allowlist case-insensitively', async () => {
      // The allowlist admission path (GroupGate) resolves the group through the
      // same normalizer; a lower-case chatId must admit the mixed-case key.
      // 許可リストによる受け入れ判定（GroupGate）も同じ正規化関数でグループを解決する。
      // 小文字の chatId でも、大文字混じりのキーで登録したグループとして受け入れられなければならない。
      const config = makeConfig({
        groupPolicy: 'allowlist',
        groups: { 'CalcProgrammer1/OpenRGB': { requireMention: false } },
      });
      const ch = new TestableGitlabChannel('test-gl', config, makeBridge());
      await ch.connect();

      const gate = (
        ch as unknown as {
          groupGate: {
            check(
              envelope: Envelope,
              options?: { createPairingRequest?: boolean },
            ): { allowed: boolean; reason?: string };
          };
        }
      ).groupGate;
      const envelope = {
        channelName: 'test-gl',
        senderId: 'alice',
        senderName: 'alice',
        chatId: 'calcprogrammer1/openrgb',
        text: 'hello',
        isGroup: true,
        isMentioned: true,
        isReplyToBot: false,
      } as Envelope;
      expect(
        gate.check(envelope, { createPairingRequest: false }).allowed,
      ).toBe(true);
      ch.disconnect();
    });

    // 【補足】operators（共有セッションの管理コマンドを実行できるユーザー）も小文字に正規化される。
    it('normalizes operators to lowercase for shared-session commands', async () => {
      const config = makeConfig({ operators: ['Alice'] });
      const ch = new TestableGitlabChannel('test-gl', config, makeBridge());
      await ch.connect();
      expect(ch.config.operators).toEqual(['alice']);
      ch.disconnect();
    });

    // 【補足】GitLab の To-Do はすべてグループ（プロジェクト）扱いなので、groupPolicy が 'disabled' だと
    // 何も処理できない。その設定ミスを connect 時に stderr へ 1 回だけ警告し（'pairing' を勧める）、
    // 'pairing' なら警告しないことを確認する。process.stderr.write を spyOn で差し替えて出力を捕まえ、
    // finally で mockRestore() して元に戻している。
    it('does not warn about groupPolicy when pairing is configured', async () => {
      const stderr = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);
      try {
        const config = makeConfig({ groupPolicy: 'pairing' });
        const ch = new TestableGitlabChannel('test-gl', config, makeBridge());
        await ch.connect();
        ch.disconnect();
        expect(
          stderr.mock.calls.some((call) =>
            String(call[0]).includes('groupPolicy is'),
          ),
        ).toBe(false);
      } finally {
        stderr.mockRestore();
      }
    });

    it('warns on connect when groupPolicy cannot dispatch todos', async () => {
      const stderr = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);
      try {
        const config = makeConfig({ groupPolicy: 'disabled' });
        const ch = new TestableGitlabChannel('test-gl', config, makeBridge());
        await ch.connect();
        ch.disconnect();
        const warnings = stderr.mock.calls
          .map((call) => String(call[0]))
          .filter((text) => text.includes('groupPolicy is "disabled"'));
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toContain('"pairing"');
      } finally {
        stderr.mockRestore();
      }
    });
  });

  // 【補足】1 回分のポーリング処理（pollOnce）の検証。GitlabChannel は概ね次の順で動く:
  //   1. action_prompt_template が無ければ何もしない（処理できる To-Do の種類が無いため）
  //   2. pending の To-Do を取得し、初回は既存分を処理せず完了にしてカーソルを進める（読み捨て）
  //   3. 2 回目以降は lastProcessedId より新しい To-Do を ID 順に処理し、Envelope にして handleInbound() へ
  //   4. ボット自身の To-Do・未設定の action・Issue/MR 以外・空本文はスキップ（完了にしてカーソルは進める）
  //   5. 成否にかかわらず To-Do を完了にし、カーソルを最大 ID まで進める
  describe('pollOnce', () => {
    it('skips polling when action_prompt_template is empty', async () => {
      const config = makeConfig({ action_prompt_template: {} });
      const ch = new TestableGitlabChannel('test-gl', config, makeBridge());
      await ch.connect();
      ch.disconnect();
      ch.cursor = { lastProcessedId: 0, initialized: true };

      mockApi.TodoLists.all.mockClear();
      await (ch as unknown as { pollOnce: () => Promise<void> }).pollOnce();
      expect(mockApi.TodoLists.all).not.toHaveBeenCalled();
    });

    it('skips polling when action_prompt_template is missing', async () => {
      const config = makeConfig();
      delete (config as Record<string, unknown>).action_prompt_template;
      const ch = new TestableGitlabChannel('test-gl', config, makeBridge());
      await ch.connect();
      ch.disconnect();
      ch.cursor = { lastProcessedId: 0, initialized: true };

      mockApi.TodoLists.all.mockClear();
      await (ch as unknown as { pollOnce: () => Promise<void> }).pollOnce();
      expect(mockApi.TodoLists.all).not.toHaveBeenCalled();
    });

    // 【補足】初回ポーリングでは、ボット導入前から溜まっていた To-Do に一斉に反応しないよう、
    // 既存分をエージェントに渡さず完了にしてカーソルだけ進める（drain = 読み捨て）。
    it('drains pre-existing todos on first poll without dispatching', async () => {
      await channel.connect();
      channel.disconnect();
      // cursor starts as { lastProcessedId: 0, initialized: false }
      // カーソルは { lastProcessedId: 0, initialized: false } から始まる

      const todo1 = makeTodo({ id: 10 });
      const todo2 = makeTodo({ id: 20 });
      mockApi.TodoLists.all.mockResolvedValueOnce([todo1, todo2]);

      await pollOnce();

      expect(channel.inboundEnvelopes).toHaveLength(0);
      expect(mockApi.TodoLists.done).toHaveBeenCalledWith({ todoId: 10 });
      expect(mockApi.TodoLists.done).toHaveBeenCalledWith({ todoId: 20 });
      expect(channel.cursor.lastProcessedId).toBe(20);
      expect(channel.cursor.initialized).toBe(true);
    });

    // 【補足】15 万件のような大量の未処理分でも読み捨てが完了すること（スタックあふれ等を起こさないこと）。
    // 【推測】Math.max(...array) のようなスプレッドで引数上限を超える実装への回帰を防ぐためのテスト。
    it('drains a very large backlog without dispatching', async () => {
      await channel.connect();
      channel.disconnect();

      const many = Array.from({ length: 150_000 }, (_, i) =>
        makeTodo({ id: i + 1 }),
      );
      mockApi.TodoLists.all.mockResolvedValueOnce(many);

      await pollOnce();

      expect(channel.inboundEnvelopes).toHaveLength(0);
      expect(channel.cursor.lastProcessedId).toBe(150_000);
      expect(channel.cursor.initialized).toBe(true);
    });

    // 【補足】読み捨て中に例外が出たら initialized を true にしない（次回のポーリングで読み捨てをやり直す）。
    // 途中で初期化済みにすると、残りの古い To-Do が新規として処理されてしまうため。
    it('leaves the cursor uninitialized when the first-poll drain throws', async () => {
      await channel.connect();
      channel.disconnect();

      mockApi.TodoLists.done.mockImplementationOnce(() => {
        throw new Error('drain boom');
      });
      mockApi.TodoLists.all.mockResolvedValueOnce([makeTodo({ id: 10 })]);

      await expect(pollOnce()).rejects.toThrow('drain boom');
      expect(channel.cursor.initialized).toBe(false);
    });

    it('processes new todos after first poll drain', async () => {
      await channel.connect();
      channel.disconnect();

      // First poll: drain
      // 1 回目のポーリング: 読み捨て
      const old = makeTodo({ id: 10 });
      mockApi.TodoLists.all.mockResolvedValueOnce([old]);
      await pollOnce();
      expect(channel.inboundEnvelopes).toHaveLength(0);

      // Second poll: new todo arrives
      // 2 回目のポーリング: 新しい To-Do が届く
      const fresh = makeTodo({ id: 30 });
      mockApi.TodoLists.all.mockResolvedValueOnce([fresh]);
      await pollOnce();

      expect(channel.inboundEnvelopes).toHaveLength(1);
      expect(channel.inboundEnvelopes[0]!.text).toContain('please fix this');
      expect(channel.cursor.lastProcessedId).toBe(30);
    });

    // 【補足】To-Do から作る Envelope の中身: chatId はプロジェクトパス、threadId は 'issue:<iid>'、
    // 送信者はユーザー名、本文は To-Do の body、metadata はテンプレートを展開した文字列。
    it('dispatches todo body as envelope', async () => {
      await initWithoutLoop();

      const todo = makeTodo();
      mockApi.TodoLists.all.mockResolvedValueOnce([todo]);

      await pollOnce();

      expect(channel.inboundEnvelopes).toHaveLength(1);
      const env = channel.inboundEnvelopes[0]!;
      expect(env.chatId).toBe('owner/repo');
      expect(env.threadId).toBe('issue:42');
      expect(env.senderId).toBe('alice');
      expect(env.isMentioned).toBe(true);
      expect(env.text).toContain('please fix this');
      expect(env.metadata).toContain('Project: owner/repo');
    });

    // 【補足】target_url に #note_<id> が無い = コメントではなく Issue 本文でのメンション。このとき To-Do の
    // body はタイトル程度しか持たないため、Issues.show() で本文全体を取得して Envelope の本文にする。
    it('fetches description for non-note mention (no #note_ anchor)', async () => {
      await initWithoutLoop();

      const todo = makeTodo({
        target_url: 'https://gitlab.com/owner/repo/-/issues/42',
        body: 'Test Issue',
      });
      mockApi.TodoLists.all.mockResolvedValueOnce([todo]);
      mockApi.Issues.show.mockResolvedValueOnce({
        description: 'Full issue description with @test-bot',
      });

      await pollOnce();

      expect(channel.inboundEnvelopes).toHaveLength(1);
      expect(channel.inboundEnvelopes[0]!.text).toContain(
        'Full issue description',
      );
      expect(mockApi.Issues.show).toHaveBeenCalled();
    });

    // 【補足】メンション以外に GitLab が自動生成する To-Do（ここでは Issue へのアサイン 'assigned'）も、
    // テンプレートが設定されていれば処理され、%description% に Issue 本文が入ることを確認する。
    it('dispatches provider-generated assignment todos', async () => {
      const configured = makeConfig({
        action_prompt_template: {
          mentioned: 'Mentioned: %description%',
          assigned: 'Assigned: %description%',
        },
      });
      channel = new TestableGitlabChannel(
        'test-gitlab',
        configured,
        makeBridge(),
      );
      await initWithoutLoop();

      const todo = makeTodo({
        action_name: 'assigned',
        target_url: 'https://gitlab.com/owner/repo/-/issues/42',
      });
      mockApi.TodoLists.all.mockResolvedValueOnce([todo]);
      mockApi.Issues.show.mockResolvedValueOnce({
        description: 'Please fix this',
      });

      await pollOnce();

      expect(channel.inboundEnvelopes[0]!.text).toContain('Please fix this');
    });

    // 【補足】以下 3 件はスキップ条件: ボット自身が作成した To-Do（自己ループ防止）、テンプレート未設定の
    // action、Issue/MR 以外の対象（Epic 等）。いずれも完了にしてカーソルを進め、次回再び拾わないようにする。
    it('skips todo authored by bot', async () => {
      await initWithoutLoop();

      const todo = makeTodo({ author: { id: 99999, username: 'test-bot' } });
      mockApi.TodoLists.all.mockResolvedValueOnce([todo]);

      await pollOnce();

      expect(channel.inboundEnvelopes).toHaveLength(0);
      expect(mockApi.TodoLists.done).toHaveBeenCalledWith({ todoId: 100 });
    });

    it('skips todos with unconfigured action_name', async () => {
      await initWithoutLoop();

      const todo = makeTodo({ action_name: 'assigned' });
      mockApi.TodoLists.all.mockResolvedValueOnce([todo]);

      await pollOnce();

      expect(channel.inboundEnvelopes).toHaveLength(0);
      expect(mockApi.TodoLists.done).toHaveBeenCalledWith({ todoId: 100 });
      expect(channel.cursor.lastProcessedId).toBe(100);
    });

    it('skips non-issue/MR target types', async () => {
      await initWithoutLoop();

      const todo = makeTodo({ target_type: 'Epic' });
      mockApi.TodoLists.all.mockResolvedValueOnce([todo]);

      await pollOnce();

      expect(channel.inboundEnvelopes).toHaveLength(0);
      expect(mockApi.TodoLists.done).toHaveBeenCalledWith({ todoId: 100 });
      expect(channel.cursor.lastProcessedId).toBe(100);
    });

    // 【補足】'directly_addressed'（コメント冒頭で @bot と直接呼びかけた場合に GitLab が付ける action）は
    // 専用テンプレートが無くても 'mentioned' のテンプレートで処理される。
    it('handles directly_addressed via mentioned template fallback', async () => {
      await initWithoutLoop();

      const todo = makeTodo({ action_name: 'directly_addressed' });
      mockApi.TodoLists.all.mockResolvedValueOnce([todo]);

      await pollOnce();

      expect(channel.inboundEnvelopes).toHaveLength(1);
      expect(channel.inboundEnvelopes[0]!.text).toContain('please fix this');
    });

    it('marks todo as done after successful processing', async () => {
      await initWithoutLoop();

      const todo = makeTodo();
      const note = makeNote();

      mockApi.TodoLists.all.mockResolvedValueOnce([todo]);
      mockApi.IssueNotes.all.mockResolvedValueOnce([note]);

      await pollOnce();

      expect(mockApi.TodoLists.done).toHaveBeenCalledWith({ todoId: 100 });
    });

    // 【補足】エージェント処理（handleInbound）が失敗しても To-Do は完了にしてカーソルを進め、Issue に
    // 「処理に失敗したので再メンションしてほしい」旨をコメントする。先頭のラベル '[review_*]' は
    // Markdown の特殊文字（[ ] _ *）がバックスラッシュでエスケープされて投稿されることも確認している。
    it('attributes failures while marking the todo done and advancing', async () => {
      await initWithoutLoop();
      channel.handleInboundError = new Error('agent failed');
      channel.inboundErrorSourceLabel = '[review_*]';

      const todo = makeTodo();
      mockApi.TodoLists.all.mockResolvedValueOnce([todo]);

      await pollOnce();

      expect(mockApi.TodoLists.done).toHaveBeenCalledWith({ todoId: 100 });
      expect(channel.cursor.lastProcessedId).toBe(100);
      expect(mockApi.IssueNotes.create).toHaveBeenCalledWith(
        'owner/repo',
        42,
        '\\[review\\_\\*\\]\n⚠️ Failed to process this request. Please re-mention the bot to retry.',
      );
    });

    // 【補足】以下 3 件は順序とカーソルの検証: カーソルは最大の To-Do ID になる、updated_at が同じでも
    // 両方処理される（時刻をカーソルにすると取りこぼす）、updated_at の順ではなく ID 順に処理される。
    it('advances cursor to max todo id', async () => {
      await initWithoutLoop();

      const todo1 = makeTodo({ id: 1, updated_at: '2026-07-02T10:00:00.000Z' });
      const todo2 = makeTodo({ id: 2, updated_at: '2026-07-02T12:00:00.000Z' });

      mockApi.TodoLists.all.mockResolvedValueOnce([todo1, todo2]);
      mockApi.IssueNotes.all.mockResolvedValue([]);

      await pollOnce();

      expect(channel.cursor.lastProcessedId).toBe(2);
    });

    it('delivers both todos when updated_at is identical', async () => {
      await initWithoutLoop();

      mockApi.TodoLists.all.mockResolvedValueOnce([
        makeTodo({ id: 1, updated_at: '2026-07-02T10:00:00.000Z' }),
        makeTodo({ id: 2, updated_at: '2026-07-02T10:00:00.000Z' }),
      ]);
      mockApi.IssueNotes.all.mockResolvedValue([]);

      await pollOnce();

      expect(channel.inboundEnvelopes).toHaveLength(2);
      expect(channel.cursor.lastProcessedId).toBe(2);
    });

    it('orders by todo id even when updated_at disagrees', async () => {
      await initWithoutLoop();

      mockApi.TodoLists.all.mockResolvedValueOnce([
        makeTodo({
          id: 1,
          body: 'first',
          updated_at: '2026-07-02T12:00:00.000Z',
        }),
        makeTodo({
          id: 2,
          body: 'second',
          updated_at: '2026-07-02T10:00:00.000Z',
        }),
      ]);
      mockApi.IssueNotes.all.mockResolvedValue([]);

      await pollOnce();

      expect(channel.inboundEnvelopes).toHaveLength(2);
      expect(channel.inboundEnvelopes[0]!.text).toContain('first');
      expect(channel.inboundEnvelopes[1]!.text).toContain('second');
    });

    // 【補足】Merge Request の To-Do では threadId が 'mr:<iid>' になる（応答の投稿先 API を選ぶのに使う）。
    it('handles MR todos with correct threadId', async () => {
      await initWithoutLoop();

      const todo = makeTodo({
        target_type: 'MergeRequest',
        target: { id: 300, iid: 99, title: 'Test MR' },
      });

      mockApi.TodoLists.all.mockResolvedValueOnce([todo]);

      await pollOnce();

      expect(channel.inboundEnvelopes).toHaveLength(1);
      expect(channel.inboundEnvelopes[0]!.threadId).toBe('mr:99');
    });

    it('fetches pending todos', async () => {
      await initWithoutLoop();
      mockApi.TodoLists.all.mockResolvedValueOnce([]);

      await pollOnce();

      expect(mockApi.TodoLists.all).toHaveBeenCalledWith(
        expect.objectContaining({ state: 'pending' }),
      );
    });

    it('skips todo with empty body', async () => {
      await initWithoutLoop();

      const todo = makeTodo({ body: '' });
      mockApi.TodoLists.all.mockResolvedValueOnce([todo]);

      await pollOnce();

      expect(channel.inboundEnvelopes).toHaveLength(0);
      expect(mockApi.TodoLists.done).toHaveBeenCalledWith({ todoId: 100 });
    });
  });

  // 【補足】応答の投稿処理。threadId（'issue:42' / 'mr:7'）を解析して IssueNotes / MergeRequestNotes の
  // どちらで投稿するかを選ぶ。形式が不正・未指定なら例外（投稿先が決められないため）。
  describe('sendThreadMessage', () => {
    it('posts a note to an issue', async () => {
      await initWithoutLoop();

      await channel.testSendThreadMessage('owner/repo', 'issue:42', 'reply');

      expect(mockApi.IssueNotes.create).toHaveBeenCalledWith(
        'owner/repo',
        42,
        'reply',
      );
    });

    // 【補足】発信元ラベル（sourceLabel）は本文の前の行に付くが、Markdown の特殊文字（[ ] _ ~ *）を
    // エスケープしてから付ける。エスケープしないとリンクや取り消し線などとして誤って描画されるため。
    it('escapes the source label before posting a note', async () => {
      await initWithoutLoop();

      await channel.testSendThreadMessage(
        'owner/repo',
        'issue:42',
        'reply',
        '[review_~~*]',
      );

      expect(mockApi.IssueNotes.create).toHaveBeenCalledWith(
        'owner/repo',
        42,
        '\\[review\\_\\~\\~\\*\\]\nreply',
      );
    });

    it('posts a note to a merge request', async () => {
      await initWithoutLoop();

      await channel.testSendThreadMessage('owner/repo', 'mr:99', 'reply');

      expect(mockApi.MergeRequestNotes.create).toHaveBeenCalledWith(
        'owner/repo',
        99,
        'reply',
      );
    });

    it('throws on invalid threadId format', async () => {
      await initWithoutLoop();
      await expect(
        channel.testSendThreadMessage('owner/repo', 'invalid', 'reply'),
      ).rejects.toThrow('invalid threadId format');
    });

    it('throws on undefined threadId', async () => {
      await initWithoutLoop();
      await expect(
        channel.testSendThreadMessage('owner/repo', undefined as never, 'x'),
      ).rejects.toThrow('requires a threadId');
    });
  });

  // 【補足】ディスクから読んだカーソル JSON の検証（validateCursor、zod スキーマによる実行時チェック）。
  // 壊れたファイルや古い形式なら null を返し、基底クラス（PollingChannelBase）が初期カーソルで再開する。
  // ファイルは外部から書き換えられ得るので、TypeScript の型だけでは安全性を保証できないことに注意。
  describe('cursor validation', () => {
    it('accepts valid cursor', () => {
      const result = (
        channel as unknown as {
          validateCursor: (p: unknown) => unknown;
        }
      ).validateCursor({ lastProcessedId: 42, initialized: true });
      expect(result).toEqual({ lastProcessedId: 42, initialized: true });
    });

    it('rejects cursor with invalid lastProcessedId', () => {
      const result = (
        channel as unknown as {
          validateCursor: (p: unknown) => unknown;
        }
      ).validateCursor({ lastProcessedId: 'not-a-number', initialized: true });
      expect(result).toBeNull();
    });

    it('rejects cursor with missing fields', () => {
      const result = (
        channel as unknown as {
          validateCursor: (p: unknown) => unknown;
        }
      ).validateCursor({});
      expect(result).toBeNull();
    });
  });

  // 【補足】action_prompt_template の展開（Envelope.metadata = エージェントへ渡す補足情報）の検証。
  // 既知の %変数% はすべて値に置換され、未知の %変数% はそのまま残る（誤って空文字にしない）。
  describe('template rendering', () => {
    it('replaces all known variables', async () => {
      await initWithoutLoop();

      const todo = makeTodo();
      mockApi.TodoLists.all.mockResolvedValueOnce([todo]);

      await pollOnce();

      const env = channel.inboundEnvelopes[0]!;
      expect(env.metadata).toBe(
        'Project: owner/repo | URL: https://gitlab.com/owner/repo | Author: alice | Type: Issue | IID: 42 | Title: Test Issue | TodoID: 100',
      );
    });

    it('preserves unknown variables as-is', async () => {
      await initWithoutLoop();
      (channel.config as Record<string, unknown>).action_prompt_template = {
        mentioned: 'Known: %project% Unknown: %nonexistent%',
      };

      const todo = makeTodo();
      mockApi.TodoLists.all.mockResolvedValueOnce([todo]);

      await pollOnce();

      expect(channel.inboundEnvelopes[0]!.metadata).toBe(
        'Known: owner/repo Unknown: %nonexistent%',
      );
    });
  });

  // 【補足】1 件目の処理が失敗しても 2 件目以降を処理し続け、全 To-Do を完了にしてカーソルを進める
  // （失敗した To-Do を何度も再試行して無限ループにしない設計）。
  describe('error handling', () => {
    it('continues processing after failure, advances cursor for all todos', async () => {
      await initWithoutLoop();
      channel.handleInboundError = new Error('agent failed');

      const todo1 = makeTodo({
        id: 1,
        updated_at: '2026-07-02T10:00:00.000Z',
        target: { id: 200, iid: 1, title: 'A' },
      });
      const todo2 = makeTodo({
        id: 2,
        updated_at: '2026-07-02T12:00:00.000Z',
        target: { id: 201, iid: 2, title: 'B' },
      });

      mockApi.TodoLists.all.mockResolvedValueOnce([todo1, todo2]);

      await pollOnce();

      expect(channel.inboundEnvelopes).toHaveLength(0);
      expect(mockApi.TodoLists.done).toHaveBeenCalledWith({ todoId: 1 });
      expect(mockApi.TodoLists.done).toHaveBeenCalledWith({ todoId: 2 });
      expect(channel.cursor.lastProcessedId).toBe(2);
    });
  });

  // 【補足】「作業中」リアクションの検証。コメント（note）でメンションされた場合、エージェントが処理を始めたら
  // そのコメントに 👀（'eyes'）を付け、終わったら外す。ユーザーに「ボットが受け付けた」ことを知らせるため。
  // 2 種類のテスト用サブクラスを使う:
  //   ReactingGitlabChannel: handleInbound() で onPromptStart → onPromptEnd を呼び、本物の pollOnce 経路を通す
  //   LiveGitlabChannel: 内部の reactions マップに直接登録し、onPromptStart/onPromptEnd を個別に呼べるようにする
  // リアクションの付け外しは補助的な機能（best-effort）なので、API が失敗しても処理全体は止めない。
  describe('working reaction', () => {
    class ReactingGitlabChannel extends GitlabChannel {
      override async handleInbound(envelope: Envelope): Promise<void> {
        this.onPromptStart(envelope.chatId, 'session-1', envelope.messageId);
        await Promise.resolve();
        this.onPromptEnd(envelope.chatId, 'session-1', envelope.messageId);
      }

      protected override startPollLoop(): void {}
    }

    class LiveGitlabChannel extends GitlabChannel {
      setReactionForTest(
        messageId: string,
        entry: {
          target: { iid: number; title: string; isMr: boolean };
          noteId: number;
        },
      ): void {
        (
          this as unknown as {
            reactions: Map<
              string,
              {
                target: { iid: number; title: string; isMr: boolean };
                noteId: number;
                award?: Promise<{ awardId: number }>;
              }
            >;
          }
        ).reactions.set(messageId, entry);
      }

      startPromptForTest(
        chatId: string,
        sessionId: string,
        messageId: string,
      ): void {
        this.onPromptStart(chatId, sessionId, messageId);
      }

      endPromptForTest(
        chatId: string,
        sessionId: string,
        messageId: string,
      ): void {
        this.onPromptEnd(chatId, sessionId, messageId);
      }
    }

    // 【補足】コメント（#note_1001）でのメンションなら、pollOnce 経由で 👀 が付き（award）、処理後に
    // award API が返した ID（9000）で外される（remove）。次のテストは Issue 本文でのメンションの場合で、
    // 対象のコメントが無いのでリアクションを付けない。
    it('drives award/remove through real pollOnce path for note mention', async () => {
      const channel = new ReactingGitlabChannel(
        'test-gitlab',
        makeConfig(),
        makeBridge(),
      );
      await channel.connect();
      channel.disconnect();
      (
        channel as unknown as {
          cursor: { lastProcessedId: number; initialized: boolean };
        }
      ).cursor = {
        lastProcessedId: 0,
        initialized: true,
      };
      mockApi.TodoLists.all.mockResolvedValueOnce([makeTodo()]);

      await (
        channel as unknown as { pollOnce: () => Promise<void> }
      ).pollOnce();

      expect(mockApi.IssueNoteAwardEmojis.award).toHaveBeenCalledWith(
        'owner/repo',
        42,
        1001,
        'eyes',
      );
      await vi.waitFor(() =>
        expect(mockApi.IssueNoteAwardEmojis.remove).toHaveBeenCalledWith(
          'owner/repo',
          42,
          1001,
          9000,
        ),
      );
    });

    it('does not award emoji for description mention via real path', async () => {
      const channel = new ReactingGitlabChannel(
        'test-gitlab',
        makeConfig(),
        makeBridge(),
      );
      await channel.connect();
      channel.disconnect();
      (
        channel as unknown as {
          cursor: { lastProcessedId: number; initialized: boolean };
        }
      ).cursor = {
        lastProcessedId: 0,
        initialized: true,
      };
      mockApi.TodoLists.all.mockResolvedValueOnce([
        makeTodo({
          target_url: 'https://gitlab.com/owner/repo/-/issues/42',
          body: 'Test Issue',
        }),
      ]);

      await (
        channel as unknown as { pollOnce: () => Promise<void> }
      ).pollOnce();

      expect(mockApi.IssueNoteAwardEmojis.award).not.toHaveBeenCalled();
    });

    it('acknowledges a note mention with an eyes award emoji', async () => {
      const liveChannel = new LiveGitlabChannel(
        'test-gitlab',
        makeConfig(),
        makeBridge(),
      );
      await liveChannel.connect();
      liveChannel.disconnect();
      liveChannel.setReactionForTest('100', {
        target: { iid: 42, title: '', isMr: false },
        noteId: 1001,
      });

      liveChannel.startPromptForTest('owner/repo', 'session-1', '100');

      expect(mockApi.IssueNoteAwardEmojis.award).toHaveBeenCalledWith(
        'owner/repo',
        42,
        1001,
        'eyes',
      );
    });

    it('removes the award emoji when the prompt finishes', async () => {
      const liveChannel = new LiveGitlabChannel(
        'test-gitlab',
        makeConfig(),
        makeBridge(),
      );
      await liveChannel.connect();
      liveChannel.disconnect();
      liveChannel.setReactionForTest('100', {
        target: { iid: 42, title: '', isMr: false },
        noteId: 1001,
      });

      liveChannel.startPromptForTest('owner/repo', 'session-1', '100');
      await Promise.resolve();
      liveChannel.endPromptForTest('owner/repo', 'session-1', '100');

      await vi.waitFor(() =>
        expect(mockApi.IssueNoteAwardEmojis.remove).toHaveBeenCalledWith(
          'owner/repo',
          42,
          1001,
          9000,
        ),
      );
    });

    it('uses MergeRequestNoteAwardEmojis for MR note mentions', async () => {
      const liveChannel = new LiveGitlabChannel(
        'test-gitlab',
        makeConfig(),
        makeBridge(),
      );
      await liveChannel.connect();
      liveChannel.disconnect();
      liveChannel.setReactionForTest('100', {
        target: { iid: 99, title: '', isMr: true },
        noteId: 2001,
      });

      liveChannel.startPromptForTest('owner/repo', 'session-1', '100');

      expect(mockApi.MergeRequestNoteAwardEmojis.award).toHaveBeenCalledWith(
        'owner/repo',
        99,
        2001,
        'eyes',
      );
    });

    // 【補足】同じメッセージで onPromptStart が 2 回呼ばれても（例: 再開・再試行）リアクションは 1 回だけ付ける。
    it('does not award twice when onPromptStart is called again', async () => {
      const liveChannel = new LiveGitlabChannel(
        'test-gitlab',
        makeConfig(),
        makeBridge(),
      );
      await liveChannel.connect();
      liveChannel.disconnect();
      liveChannel.setReactionForTest('100', {
        target: { iid: 42, title: '', isMr: false },
        noteId: 1001,
      });

      liveChannel.startPromptForTest('owner/repo', 'session-1', '100');
      liveChannel.startPromptForTest('owner/repo', 'session-1', '100');

      expect(mockApi.IssueNoteAwardEmojis.award).toHaveBeenCalledTimes(1);
    });

    // 【補足】付与（award）が失敗したら（例: 権限不足の 403）、外すべき ID が無いので remove も呼ばない。
    // 次のテストは remove の失敗でも例外が外へ漏れない（未処理の Promise 拒否にならない）ことを確認する。
    it('handles award failure as best-effort', async () => {
      mockApi.IssueNoteAwardEmojis.award.mockRejectedValueOnce(
        new Error('403'),
      );
      const liveChannel = new LiveGitlabChannel(
        'test-gitlab',
        makeConfig(),
        makeBridge(),
      );
      await liveChannel.connect();
      liveChannel.disconnect();
      liveChannel.setReactionForTest('100', {
        target: { iid: 42, title: '', isMr: false },
        noteId: 1001,
      });

      liveChannel.startPromptForTest('owner/repo', 'session-1', '100');

      await vi.waitFor(() =>
        expect(mockApi.IssueNoteAwardEmojis.award).toHaveBeenCalled(),
      );
      liveChannel.endPromptForTest('owner/repo', 'session-1', '100');
      await Promise.resolve();
      expect(mockApi.IssueNoteAwardEmojis.remove).not.toHaveBeenCalled();
    });

    it('handles remove failure as best-effort', async () => {
      mockApi.IssueNoteAwardEmojis.remove.mockRejectedValueOnce(
        new Error('403'),
      );
      const liveChannel = new LiveGitlabChannel(
        'test-gitlab',
        makeConfig(),
        makeBridge(),
      );
      await liveChannel.connect();
      liveChannel.disconnect();
      liveChannel.setReactionForTest('100', {
        target: { iid: 42, title: '', isMr: false },
        noteId: 1001,
      });

      liveChannel.startPromptForTest('owner/repo', 'session-1', '100');
      await Promise.resolve();
      liveChannel.endPromptForTest('owner/repo', 'session-1', '100');

      await vi.waitFor(() =>
        expect(mockApi.IssueNoteAwardEmojis.remove).toHaveBeenCalled(),
      );
    });

    // 【補足】処理がすぐ終わり、award の応答が返る前に onPromptEnd が呼ばれた場合の競合（race condition）。
    // award の Promise を待ってから、その結果の ID（9001）で remove する（ID 不明のまま外し損ねない）。
    // Promise.withResolvers() は Promise と resolve/reject 関数を一度に得る比較的新しい標準 API。
    it('waits for pending award before removing', async () => {
      const { promise: awardPending, resolve: resolveAward } =
        Promise.withResolvers<{ id: number }>();
      mockApi.IssueNoteAwardEmojis.award.mockReturnValueOnce(awardPending);
      const liveChannel = new LiveGitlabChannel(
        'test-gitlab',
        makeConfig(),
        makeBridge(),
      );
      await liveChannel.connect();
      liveChannel.disconnect();
      liveChannel.setReactionForTest('100', {
        target: { iid: 42, title: '', isMr: false },
        noteId: 1001,
      });

      liveChannel.startPromptForTest('owner/repo', 'session-1', '100');
      liveChannel.endPromptForTest('owner/repo', 'session-1', '100');
      expect(mockApi.IssueNoteAwardEmojis.remove).not.toHaveBeenCalled();

      resolveAward({ id: 9001 });
      await awardPending;
      await vi.waitFor(() =>
        expect(mockApi.IssueNoteAwardEmojis.remove).toHaveBeenCalledWith(
          'owner/repo',
          42,
          1001,
          9001,
        ),
      );
    });
  });
});
