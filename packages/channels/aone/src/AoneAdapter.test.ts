// 【補足】このファイルの役割: AoneAdapter.ts の AoneChannel（Aone Code の MR コメントをポーリングし、
// トリガー接頭辞付きコメントをエージェントに配信するチャネル）の単体テスト。
// 外部 CLI `a1` は installFakeA1() で偽物に差し替え（a1-client.ts の setA1ExecForTest）、
// ChannelBase の受信パイプラインは TestableAoneChannel で handleInbound を上書きして Envelope を捕捉する。
// 主な describe:
//   - connect: 設定検証と、groupPolicy / groups / senders の組み合わせに応じた stderr 警告
//   - baseline: 初回ポーリングで既存イベントを配信せず基準点（カーソル）を記録すること
//   - 以降: ページング・カーソル前進・配信上限・期限切れ（3 日ウィンドウ外）検出・返信投稿など
// QWEN_HOME を一時ディレクトリに向け、カーソルファイル等の永続化がテスト間で干渉しないようにしている。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  mkdtempSync,
  rmSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import type {
  ChannelAgentBridge,
  ChannelConfig,
  Envelope,
} from '@qwen-code/channel-base';
import { setA1ExecForTest } from './a1-client.js';
import { AoneChannel, validateAoneConfig } from './AoneAdapter.js';

// 【補足】テスト用のチャネル設定を作る。既定は groupPolicy 'open'・全グループ許可・監視リポジトリ
// test/repo・トリガー接頭辞 'qwen:'。overrides で一部だけ上書きできる（スプレッド構文 `...` で後勝ち）。
function makeConfig(
  overrides: Record<string, unknown> = {},
): ChannelConfig & Record<string, unknown> {
  return {
    type: 'aone',
    token: '',
    allowedUsers: [],
    sessionScope: 'chat_thread',
    cwd: '/tmp/test',
    groupPolicy: 'open',
    groups: { '*': {} },
    repos: ['test/repo'],
    triggerPrefixes: ['qwen:'],
    ...overrides,
  };
}

// 【補足】エージェントとの橋渡し（ChannelAgentBridge）の偽物。handleInbound を上書きするので実際には
// ほぼ使われないが、コンストラクタ引数として必要。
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

// 【補足】`a1 events repo --type comments` が返す 1 件分のコメントイベントを模したオブジェクトを作る。
// 既定は MR へのコメント 'qwen: do something'（トリガーに一致）、作成時刻は現在。
function makeEvent(overrides: Record<string, unknown> = {}) {
  return {
    id: 1000,
    createdAt: new Date().toISOString(),
    author: 'alice',
    user: { name: 'Alice', username: 'alice' },
    note: {
      id: 5000,
      note: 'qwen: do something',
      noteable_type: 'MergeRequest',
    },
    mergeRequest: { id: 30825167, iid: 1736615 },
    projectDetail: { path_with_namespace: 'test/repo' },
    ...overrides,
  };
}

// 【補足】偽 a1 の応答を制御するオプション: account（whoami の結果）、events（リポジトリ・ページ番号ごとの
// イベント一覧）、view（MR 詳細）、createError（コメント投稿時に投げるエラー）。
interface FakeA1Options {
  account?: string;
  events?: (repo: string, page: number) => unknown[];
  view?: (id: string, repo: string) => unknown;
  createError?: Record<string, unknown>;
}

// 【補足】偽の a1 実行関数を登録し、呼び出された argv の記録配列を返す。argv の先頭語で
// auth whoami / events repo / repo mr view / repo mr comment create を判別して応答し、
// それ以外は例外にする（想定外のコマンド呼び出しを検出するため）。
function installFakeA1(opts: FakeA1Options = {}) {
  const calls: string[][] = [];
  setA1ExecForTest(async (args) => {
    const argv = [...args];
    calls.push(argv);
    if (argv[0] === 'auth' && argv[1] === 'whoami') {
      return {
        stdout: JSON.stringify({ account: opts.account ?? 'stub-bot' }),
      };
    }
    if (argv[0] === 'events' && argv[1] === 'repo') {
      const page = Number(argv[argv.indexOf('--page') + 1]);
      const events = opts.events ? opts.events(argv[2]!, page) : [];
      return { stdout: JSON.stringify(events) };
    }
    if (argv[0] === 'repo' && argv[1] === 'mr' && argv[2] === 'view') {
      const body = opts.view
        ? opts.view(argv[3]!, argv[5]!)
        : {
            mergeRequest: {
              title: 'Stub MR title',
              detailUrl: `https://code.alibaba-inc.com/test/repo/codereview/${argv[3]}`,
            },
          };
      return { stdout: JSON.stringify(body) };
    }
    if (
      argv[0] === 'repo' &&
      argv[1] === 'mr' &&
      argv[2] === 'comment' &&
      argv[3] === 'create'
    ) {
      if (opts.createError) throw opts.createError;
      return { stdout: '{"id":999}' };
    }
    throw new Error(`unexpected a1 argv: ${JSON.stringify(argv)}`);
  });
  return calls;
}

/** Captures envelopes instead of running the full ChannelBase pipeline. */
// 【補足】（訳）ChannelBase の完全な受信パイプラインを動かす代わりに、Envelope を捕捉するだけのサブクラス。
// handleInboundError を設定すると handleInbound が例外を投げ、配信失敗時の挙動を再現できる。
// protected な pollOnce / sendThreadMessage をテストから呼べるよう公開ラッパーを用意している。
class TestableAoneChannel extends AoneChannel {
  inboundEnvelopes: Envelope[] = [];
  handleInboundError: Error | null = null;

  override async handleInbound(envelope: Envelope): Promise<void> {
    if (this.handleInboundError) throw this.handleInboundError;
    this.inboundEnvelopes.push(envelope);
  }

  protected override startPollLoop(): void {
    // no-op: tests call pollOnce() manually
    // 何もしない: テストは pollOnce() を手動で呼ぶ（タイマーによる自動ポーリングを止める）。
  }

  async testPollOnce(): Promise<void> {
    return this.pollOnce();
  }

  async testSendThreadMessage(
    chatId: string,
    threadId: string | undefined,
    text: string,
    sourceLabel?: string,
  ): Promise<void> {
    return this.sendThreadMessage(chatId, threadId, text, sourceLabel);
  }
}

/** Serve a fixed event array as descending pages of 100. */
// 【補足】（訳）固定のイベント配列を、100 件ずつのページ（新しい順を想定）として返す関数を作る。page は 1 始まり。
function pagedEvents(all: unknown[]) {
  return (_repo: string, page: number) =>
    all.slice((page - 1) * 100, page * 100);
}

describe('AoneChannel', () => {
  let channel: TestableAoneChannel;
  let savedQwenHome: string | undefined;
  let tempDir: string;

  // 【補足】各テストで QWEN_HOME を新しい一時ディレクトリに切り替え、偽 a1 を既定設定で登録し、
  // 共通のチャネルを作る。afterEach で a1 の差し替えと環境変数を元に戻し、一時ディレクトリを削除する。
  beforeEach(() => {
    savedQwenHome = process.env.QWEN_HOME;
    tempDir = mkdtempSync(join(tmpdir(), 'qwen-aone-test-'));
    process.env.QWEN_HOME = tempDir;
    installFakeA1();
    channel = new TestableAoneChannel('test-aone', makeConfig(), makeBridge());
  });

  afterEach(() => {
    setA1ExecForTest();
    if (savedQwenHome === undefined) delete process.env.QWEN_HOME;
    else process.env.QWEN_HOME = savedQwenHome;
    rmSync(tempDir, { recursive: true, force: true });
  });

  describe('connect', () => {
    // 【補足】connect() が whoami でボットのアカウントを取得し、allowedUsers を小文字に正規化すること。
    it('resolves the bot account via whoami and lowercases allowedUsers', async () => {
      installFakeA1({ account: 'Stub-Bot' });
      const ch = new TestableAoneChannel(
        'test-aone',
        makeConfig({ allowedUsers: ['Alice'] }),
        makeBridge(),
      );
      await ch.connect();
      expect(ch.config.allowedUsers).toEqual(['alice']);
      ch.disconnect();
    });

    // 【補足】repos が不正なら a1 を一度も呼ばずに失敗すること（設定検証が外部呼び出しより先）。
    it('rejects invalid repos before any a1 call', async () => {
      const calls = installFakeA1();
      const ch = new TestableAoneChannel(
        'test-aone',
        makeConfig({ repos: [] }),
        makeBridge(),
      );
      await expect(ch.connect()).rejects.toThrow(/non-empty array/);
      expect(calls).toHaveLength(0);
    });

    // 【補足】以下 3 件: 不正な triggerPrefixes・文字列でない promptTemplate・whoami 失敗（a1 未インストール）で
    // connect() が失敗すること。
    it('rejects invalid triggerPrefixes', async () => {
      const ch = new TestableAoneChannel(
        'test-aone',
        makeConfig({ triggerPrefixes: ['  '] }),
        makeBridge(),
      );
      await expect(ch.connect()).rejects.toThrow(/non-empty strings/);
    });

    it('rejects a non-string promptTemplate', async () => {
      const ch = new TestableAoneChannel(
        'test-aone',
        makeConfig({ promptTemplate: 42 }),
        makeBridge(),
      );
      await expect(ch.connect()).rejects.toThrow(/promptTemplate/);
    });

    it('fails connect when whoami fails', async () => {
      setA1ExecForTest(async () => {
        throw { code: 'ENOENT' };
      });
      await expect(channel.connect()).rejects.toThrow(/a1 auth login/);
    });

    it('lowercases repo paths for the cursor key and the a1 argv', async () => {
      // Pins the lowercasing (verify-round survivor M13): a mixed-case
      // config must route through the canonical lowercase key.
      // 小文字化を固定する（検証ラウンドで残った指摘 M13）: 大文字小文字が混在した設定でも、
      // 正規形の小文字キーを経由しなければならない。
      // 【補足】カーソルのキーと a1 に渡すリポジトリパスの両方が小文字になることを確認している。
      const calls = installFakeA1({
        events: pagedEvents([makeEvent({ id: 100 })]),
      });
      const ch = new TestableAoneChannel(
        'test-aone',
        makeConfig({ repos: ['Test/Repo'] }),
        makeBridge(),
      );
      await ch.connect();
      await ch.testPollOnce();
      ch.disconnect();
      expect(ch.cursor.repos['test/repo']).toBe(100);
      expect(ch.cursor.repos['Test/Repo']).toBeUndefined();
      const events = calls.find((argv) => argv[0] === 'events')!;
      expect(events[2]).toBe('test/repo');
    });

    // 【補足】以降の connect テストは、アクセス制御設定（groupPolicy = リポジトリ単位のゲート、
    // groups[*].senders = 投稿者単位のゲート）の組み合わせごとに、危険な設定や「何も配信されない」設定を
    // stderr で警告することを検証する。ここでは groupPolicy 'disabled' で警告が出ること。
    it('warns when groupPolicy cannot dispatch', async () => {
      const stderr = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);
      const ch = new TestableAoneChannel(
        'test-aone',
        makeConfig({ groupPolicy: 'disabled' }),
        makeBridge(),
      );
      await ch.connect();
      expect(
        stderr.mock.calls.some((c) => String(c[0]).includes('groupPolicy')),
      ).toBe(true);
      ch.disconnect();
      stderr.mockRestore();
    });

    it('warns on the fully permissive default; silent when restricted (R2-7)', async () => {
      const stderr = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);
      // makeConfig defaults: groupPolicy open, groups {'*':{}} → senders
      // fall back to open — the UI-created posture.
      // makeConfig の既定: groupPolicy は open、groups は {'*':{}} → senders は open にフォールバックする。
      // これは UI から作成したときの状態である。
      // 【補足】誰でもエージェントを動かせる最も緩い設定なので「any commenter」警告が出て、
      // senders を allowlist に絞った設定では出ないこと（R2-7）。
      const ch = new TestableAoneChannel(
        'test-aone',
        makeConfig(),
        makeBridge(),
      );
      await ch.connect();
      expect(
        stderr.mock.calls.some((c) => String(c[0]).includes('any commenter')),
      ).toBe(true);
      ch.disconnect();
      stderr.mockClear();
      const restricted = new TestableAoneChannel(
        'test-aone',
        makeConfig({
          groups: { '*': { senders: 'allowlist', allowedUsers: ['alice'] } },
        }),
        makeBridge(),
      );
      await restricted.connect();
      expect(
        stderr.mock.calls.some((c) => String(c[0]).includes('any commenter')),
      ).toBe(false);
      restricted.disconnect();
      stderr.mockRestore();
    });

    // 【補足】"*" エントリが無く、リポジトリ個別に allowlist を設定した場合は「緩すぎる」警告を出さないこと。
    it('a per-repo allowlist with no "*" entry does NOT warn (R3-4)', async () => {
      const stderr = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);
      const ch = new TestableAoneChannel(
        'test-aone',
        makeConfig({
          groups: {
            'test/repo': { senders: 'allowlist', allowedUsers: ['alice'] },
          },
        }),
        makeBridge(),
      );
      await ch.connect();
      expect(
        stderr.mock.calls.some((c) => String(c[0]).includes('any commenter')),
      ).toBe(false);
      ch.disconnect();
      stderr.mockRestore();
    });

    // 【補足】groupPolicy 'allowlist' なのに監視リポジトリのエントリが groups に無い場合、全イベントが
    // not_allowlisted で拒否される「死んだチャネル」として警告すること。
    it('allowlist with no watched-repo groups entry warns dead channel (R3-4)', async () => {
      const stderr = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);
      const ch = new TestableAoneChannel(
        'test-aone',
        makeConfig({ groupPolicy: 'allowlist', groups: { '*': {} } }),
        makeBridge(),
      );
      await ch.connect();
      expect(
        stderr.mock.calls.some((c) =>
          String(c[0]).includes(
            'every event will be rejected as not_allowlisted',
          ),
        ),
      ).toBe(true);
      // The all-dead posture must NOT also report the repos as open: nothing
      // dispatches there, so "any commenter can drive the agent" is false.
      // 全滅の状態では、リポジトリを open とも報告してはならない: そこでは何も配信されないので、
      // 「誰でもエージェントを動かせる」は誤りになる。
      expect(
        stderr.mock.calls.some((c) => String(c[0]).includes('any commenter')),
      ).toBe(false);
      // Nor may it emit the MIXED dead-repo wording — the all-dead and mixed
      // diagnostics are exclusive (else-if), pinned here (verify-r4 M17).
      // また「一部が死んでいる」場合の文言を出してもならない — 全滅と一部の診断は排他（else-if）であり、
      // それをここで固定する（verify-r4 M17）。
      expect(
        stderr.mock.calls.some((c) =>
          String(c[0]).includes('no groups entry for'),
        ),
      ).toBe(false);
      ch.disconnect();
      stderr.mockRestore();
    });

    // 【補足】allowlist に載っていて senders が "*" から open を継承する場合、「死んだ」ではなく
    // 「緩すぎる」警告を、対象リポジトリ名付きで出すこと。
    it('allowlist membership with open "*" senders warns permissive, not dead', async () => {
      const stderr = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);
      const ch = new TestableAoneChannel(
        'test-aone',
        makeConfig({
          groupPolicy: 'allowlist',
          groups: { '*': {}, 'test/repo': {} },
        }),
        makeBridge(),
      );
      await ch.connect();
      const permissive = stderr.mock.calls
        .map((c) => String(c[0]))
        .find((l) => l.includes('any commenter'));
      expect(permissive).toBeDefined();
      // The warning must NAME the open repo, not be generic.
      // 警告は汎用文ではなく、open なリポジトリを名指ししなければならない。
      expect(permissive).toContain('test/repo');
      expect(
        stderr.mock.calls.some((c) =>
          String(c[0]).includes(
            'every event will be rejected as not_allowlisted',
          ),
        ),
      ).toBe(false);
      ch.disconnect();
      stderr.mockRestore();
    });

    // 【補足】一部のリポジトリだけ groups エントリがある「混在」状態で、エントリの無いリポジトリが
    // open ではなく dead（到達不能）として報告されること。
    it('mixed allowlist: an entry-less repo is dead, not reported open (verify-r3 F1)', async () => {
      const stderr = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);
      const ch = new TestableAoneChannel(
        'test-aone',
        makeConfig({
          groupPolicy: 'allowlist',
          repos: ['test/a', 'test/b'],
          groups: {
            'test/a': { senders: 'allowlist', allowedUsers: ['alice'] },
          },
        }),
        makeBridge(),
      );
      await ch.connect();
      const lines = stderr.mock.calls.map((c) => String(c[0]));
      // test/b has no groups entry: the allowlist gate rejects it BEFORE the
      // sender gate, so its open-by-default senders are never reached. It
      // must not be reported as open.
      // test/b には groups エントリが無い: allowlist ゲートが senders ゲートより先にそれを拒否するので、
      // 既定で open な senders には決して到達しない。open と報告してはならない。
      expect(lines.some((l) => l.includes('any commenter'))).toBe(false);
      // The mixed dead-repo diagnostic names test/b instead.
      // 代わりに、混在時の dead リポジトリ診断が test/b を名指しする。
      expect(lines.some((l) => l.includes('no groups entry for test/b'))).toBe(
        true,
      );
      // Not the all-dead wording — test/a is reachable.
      // 全滅の文言ではない — test/a には到達できるため。
      expect(
        lines.some((l) =>
          l.includes('no watched repository has a groups entry'),
        ),
      ).toBe(false);
      ch.disconnect();
      stderr.mockRestore();
    });

    // 【補足】混在時、「緩すぎる」警告には到達可能かつ open なリポジトリ（test/a）だけを含め、
    // allowlist 制限付き（test/b）やエントリ無し（test/c）は含めないこと。test/c は dead として報告される。
    it('mixed allowlist names the dead repo and only the reachable open repo', async () => {
      const stderr = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);
      const ch = new TestableAoneChannel(
        'test-aone',
        makeConfig({
          groupPolicy: 'allowlist',
          repos: ['test/a', 'test/b', 'test/c'],
          groups: {
            'test/a': { senders: 'open' },
            'test/b': { senders: 'allowlist', allowedUsers: ['alice'] },
          },
        }),
        makeBridge(),
      );
      await ch.connect();
      const lines = stderr.mock.calls.map((c) => String(c[0]));
      const permissive = lines.find((l) => l.includes('any commenter'));
      expect(permissive).toBeDefined();
      expect(permissive).toContain('test/a');
      expect(permissive).not.toContain('test/b');
      expect(permissive).not.toContain('test/c');
      expect(lines.some((l) => l.includes('no groups entry for test/c'))).toBe(
        true,
      );
      ch.disconnect();
      stderr.mockRestore();
    });

    it('a case-normalized groups entry counts as reachable (no dead warning)', async () => {
      const stderr = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);
      const ch = new TestableAoneChannel(
        'test-aone',
        makeConfig({
          groupPolicy: 'allowlist',
          groups: {
            'Test/Repo': { senders: 'allowlist', allowedUsers: ['alice'] },
          },
        }),
        makeBridge(),
      );
      await ch.connect();
      const lines = stderr.mock.calls.map((c) => String(c[0]));
      // normalizeGroupId folds 'Test/Repo' onto the watched 'test/repo', so
      // the entry is found and the repo is neither dead nor open.
      // normalizeGroupId は 'Test/Repo' を監視対象の 'test/repo' に畳み込むので、エントリが見つかり、
      // そのリポジトリは dead でも open でもない。
      expect(lines.some((l) => l.includes('not_allowlisted'))).toBe(false);
      expect(lines.some((l) => l.includes('any commenter'))).toBe(false);
      ch.disconnect();
      stderr.mockRestore();
    });

    // 【補足】dead なリポジトリが複数あれば、最初の 1 つだけでなく全部を警告に含めること。
    it('mixed allowlist names EVERY dead repo, not just the first (verify-r4 M21)', async () => {
      const stderr = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);
      const ch = new TestableAoneChannel(
        'test-aone',
        makeConfig({
          groupPolicy: 'allowlist',
          repos: ['test/a', 'test/b', 'test/c'],
          groups: {
            'test/a': { senders: 'allowlist', allowedUsers: ['alice'] },
          },
        }),
        makeBridge(),
      );
      await ch.connect();
      const mixed = stderr.mock.calls
        .map((c) => String(c[0]))
        .find((l) => l.includes('no groups entry for'));
      expect(mixed).toBeDefined();
      expect(mixed).toContain('test/b');
      expect(mixed).toContain('test/c');
      ch.disconnect();
      stderr.mockRestore();
    });

    // 【補足】senders が allowlist なのに allowedUsers がどこにも無い場合、全投稿者が group_sender_denied で
    // 拒否される「投稿者ゲートが死んでいる」状態として警告すること。
    it('senders allowlist with no allowedUsers anywhere warns sender-dead (R4-2)', async () => {
      const stderr = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);
      const ch = new TestableAoneChannel(
        'test-aone',
        makeConfig({
          groupPolicy: 'open',
          groups: { 'test/repo': { senders: 'allowlist' } },
        }),
        makeBridge(),
      );
      await ch.connect();
      const lines = stderr.mock.calls.map((c) => String(c[0]));
      const senderDead = lines.find((l) => l.includes('group_sender_denied'));
      expect(senderDead).toBeDefined();
      expect(senderDead).toContain('test/repo');
      ch.disconnect();
      stderr.mockRestore();
    });

    it('senders allowlist whose list lives on "*" is NOT sender-dead (R4-2 fallback)', async () => {
      const stderr = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);
      const ch = new TestableAoneChannel(
        'test-aone',
        makeConfig({
          groupPolicy: 'open',
          groups: {
            'test/repo': { senders: 'allowlist' },
            '*': { allowedUsers: ['alice'] },
          },
        }),
        makeBridge(),
      );
      await ch.connect();
      // resolvedAllowedUsers falls back repo -> "*": the list on "*" admits
      // alice, so the repo is restricted, not dead. Reading only the repo
      // entry would falsely warn.
      // resolvedAllowedUsers はリポジトリ → "*" の順にフォールバックする: "*" 上のリストが alice を
      // 許可するので、このリポジトリは制限付きであって dead ではない。リポジトリのエントリだけを読むと
      // 誤って警告してしまう。
      expect(
        stderr.mock.calls.some((c) =>
          String(c[0]).includes('group_sender_denied'),
        ),
      ).toBe(false);
      ch.disconnect();
      stderr.mockRestore();
    });

    // 【補足】groupPolicy 'pairing'（グループごとに承認してから許可）で senders が open の場合、
    // 「承認後は誰でも動かせる」状態になることを警告すること。
    it('pairing with open senders warns the post-approval posture (R4-2)', async () => {
      const stderr = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);
      const ch = new TestableAoneChannel(
        'test-aone',
        makeConfig({
          groupPolicy: 'pairing',
          groups: { 'test/repo': { senders: 'open' } },
        }),
        makeBridge(),
      );
      await ch.connect();
      const pairing = stderr.mock.calls
        .map((c) => String(c[0]))
        .find((l) => l.includes('once a group is approved'));
      expect(pairing).toBeDefined();
      expect(pairing).toContain('test/repo');
      ch.disconnect();
      stderr.mockRestore();
    });

    it('pairing with senders allowlist and no allowedUsers warns sender-dead post-approval (R1-1)', async () => {
      const stderr = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);
      const ch = new TestableAoneChannel(
        'test-aone',
        makeConfig({
          groupPolicy: 'pairing',
          groups: { 'test/repo': { senders: 'allowlist' } },
        }),
        makeBridge(),
      );
      await ch.connect();
      // groupReachable is false under pairing, so the reachable-only
      // sender-dead filter misses this; the pairing arm must still diagnose
      // the empty allowlist (post-approval framing).
      // pairing では groupReachable が false なので、到達可能なものだけを見る sender-dead フィルターでは
      // これを見逃す。pairing 側の分岐でも空の allowlist を（承認後の状態として）診断しなければならない。
      const line = stderr.mock.calls
        .map((c) => String(c[0]))
        .find((l) => l.includes('group_sender_denied'));
      expect(line).toBeDefined();
      expect(line).toContain('test/repo');
      expect(line).toContain('once a group is approved');
      ch.disconnect();
      stderr.mockRestore();
    });
  });

  // 【補足】初回ポーリングの基準点（baseline）の扱い。チャネル作成前の過去コメントを一斉に配信しないよう、
  // 初回は最新イベント ID をカーソルとして記録するだけで何も配信しない。
  describe('baseline', () => {
    it('first poll records the max event id and dispatches nothing', async () => {
      installFakeA1({
        events: pagedEvents([makeEvent({ id: 300 }), makeEvent({ id: 200 })]),
      });
      await channel.connect();
      await channel.testPollOnce();
      expect(channel.inboundEnvelopes).toHaveLength(0);
      expect(channel.cursor.repos['test/repo']).toBe(300);
      channel.disconnect();
    });

    it('an empty first window baselines to 0 without dispatching later historical events', async () => {
      let events: unknown[] = [];
      installFakeA1({ events: () => events });
      await channel.connect();
      await channel.testPollOnce();
      expect(channel.cursor.repos['test/repo']).toBe(0);

      // A comment created BEFORE the channel existed enters the window on
      // the next poll — it must not dispatch (no historical backlog).
      // チャネルが存在する前に作成されたコメントが、次のポーリングでウィンドウに入ってくる —
      // これは配信してはならない（過去の積み残しは配信しない）。
      // 【補足】カーソル 0 の場合は、作成時刻とチャネル作成時刻（baselineAt）の比較で過去分を除外している。
      events = [makeEvent({ id: 10, createdAt: '2020-01-01T00:00:00.000Z' })];
      await channel.testPollOnce();
      expect(channel.inboundEnvelopes).toHaveLength(0);
      expect(channel.cursor.repos['test/repo']).toBe(10);

      // A comment created after creation dispatches.
      // チャネル作成後に作られたコメントは配信される。
      events = [makeEvent({ id: 20 })];
      await channel.testPollOnce();
      expect(channel.inboundEnvelopes).toHaveLength(1);
      channel.disconnect();
    });

    // 【補足】初回ウィンドウが空でカーソル 0 になった直後に新規イベントが来ても、「期限切れ（aged out）」と
    // 誤報せず普通に配信すること。
    it('an empty-window baseline (cursor 0) does not over-report aging (R4-1)', async () => {
      const stderr = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);
      let events: unknown[] = [];
      installFakeA1({ events: () => events });
      await channel.connect();
      await channel.testPollOnce(); // empty window → cursor 0 （空のウィンドウ → カーソル 0）
      expect(channel.cursor.repos['test/repo']).toBe(0);
      // The window fills with post-creation events. cursor 0 can never be
      // "reached" (no id <= 0), but the whole window was fetched — nothing
      // aged out; these events dispatch normally, not via an aging jump.
      // ウィンドウがチャネル作成後のイベントで埋まる。カーソル 0 には決して「到達」できない（ID が 0 以下の
      // イベントは無い）が、ウィンドウ全体を取得したので何も期限切れにはなっていない。これらのイベントは
      // 期限切れによるジャンプではなく、通常どおり配信される。
      events = [makeEvent({ id: 10 }), makeEvent({ id: 20 })];
      await channel.testPollOnce();
      channel.disconnect();
      expect(channel.inboundEnvelopes).toHaveLength(2);
      expect(channel.cursor.repos['test/repo']).toBe(20);
      expect(
        stderr.mock.calls.some((c) => String(c[0]).includes('aged out')),
      ).toBe(false);
      stderr.mockRestore();
    });

    // 【補足】カーソル 0 でも、前回の成功ポーリング（lastPoll）が 3 日ウィンドウより前なら本当の取りこぼしとして
    // stderr に報告し、チャネルイベントのジャーナル（*-channel-events.jsonl）に cursor_aged_out を記録すること。
    it('a stale cursor-0 repo (last poll before the window) reports genuine aging (R1-2)', async () => {
      const stderr = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);
      const ch = new TestableAoneChannel(
        'test-aone',
        makeConfig(),
        makeBridge(),
      );
      ch.cursor.baselineAt = '2020-01-01T00:00:00.000Z';
      ch.cursor.repos['test/repo'] = 0;
      // The empty baseline was polled long before the 3-day window start, so
      // post-creation events between then and the window aged out — unlike
      // the recent-empty-baseline case above, this IS genuine loss.
      // 空の基準点は 3 日ウィンドウの開始よりずっと前にポーリングされたので、その時点からウィンドウまでの間に
      // 作られたチャネル作成後のイベントは期限切れで消えた — 上の「最近の空の基準点」の場合と違い、
      // これは本当の欠落である。
      ch.cursor.lastPoll = { 'test/repo': '2020-01-01T00:00:00.000Z' };
      await ch.connect();
      installFakeA1({
        events: pagedEvents([makeEvent({ id: 10 }), makeEvent({ id: 20 })]),
      });
      await ch.testPollOnce();
      ch.disconnect();
      expect(
        stderr.mock.calls.some((c) =>
          String(c[0]).includes('cursor for test/repo aged out'),
        ),
      ).toBe(true);
      const files = readdirSync(join(tempDir, 'channels'), {
        recursive: true,
      }) as string[];
      const journal = files.find((f) =>
        String(f).endsWith('-channel-events.jsonl'),
      );
      const records = readFileSync(
        join(tempDir, 'channels', String(journal)),
        'utf8',
      )
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l));
      const aged = records.find(
        (r) => r.outcome === 'cursor_aged_out' && r.repository === 'test/repo',
      );
      expect(aged).toBeDefined();
      expect(aged.detail.cursor).toBe(0);
      expect(aged.detail.resumedFrom).toBe(10);
      stderr.mockRestore();
    });

    // 【補足】稼働中のチャネルに後から追加したリポジトリも、初回は基準点を記録するだけで過去分を配信しないこと。
    it('a repo added to the config later baselines without backlog dispatch', async () => {
      installFakeA1({ events: pagedEvents([makeEvent({ id: 500 })]) });
      await channel.connect();
      await channel.testPollOnce();
      channel.disconnect();

      const ch = new TestableAoneChannel(
        'test-aone',
        makeConfig({ repos: ['test/repo', 'other/repo'] }),
        makeBridge(),
      );
      await ch.connect();
      await ch.testPollOnce();
      expect(ch.cursor.repos['other/repo']).toBe(500);
      expect(ch.inboundEnvelopes).toHaveLength(0);
      ch.disconnect();
    });
  });

  // 【補足】配信フィルター: ボット自身のコメント・MR 以外へのコメント・MR ID 無し・接頭辞不一致・
  // 本文の無い接頭辞だけのコメントを除外すること、および Envelope の各フィールドの組み立てを検証する。
  describe('dispatch filters', () => {
    async function pollWith(events: unknown[]) {
      // Baseline on a LOW id first, then serve the test events as NEW —
      // re-serving the same fixture would sit at/below the cursor and
      // exercise no filter at all (vacuous pass).
      // まず低い ID で基準点を取り、その後テスト用イベントを「新規」として返す — 同じフィクスチャを
      // 再度返すとカーソル以下になり、フィルターを一切通らないまま通過してしまう（空虚な合格）。
      installFakeA1({ events: pagedEvents([makeEvent({ id: 1 })]) });
      await channel.connect();
      await channel.testPollOnce(); // baseline at 1 （基準点を 1 に設定）
      installFakeA1({ events: pagedEvents(events) });
      await channel.testPollOnce(); // test events are new; filters decide （テスト用イベントは新規。フィルターが判定する）
      channel.disconnect();
    }

    it('skips the bot own comments', async () => {
      await pollWith([makeEvent({ id: 1001, author: 'stub-bot' })]);
      expect(channel.inboundEnvelopes).toHaveLength(0);
    });

    it('skips non-MR notes', async () => {
      await pollWith([
        makeEvent({
          id: 1001,
          note: {
            id: 5001,
            note: 'qwen: go',
            noteable_type: 'Issue',
          },
        }),
      ]);
      expect(channel.inboundEnvelopes).toHaveLength(0);
    });

    it('skips events without a mergeRequest id', async () => {
      await pollWith([makeEvent({ id: 1001, mergeRequest: undefined })]);
      expect(channel.inboundEnvelopes).toHaveLength(0);
    });

    it('skips comments without a trigger prefix', async () => {
      await pollWith([
        makeEvent({
          id: 1001,
          note: { id: 5001, note: 'plain talk', noteable_type: 'MergeRequest' },
        }),
      ]);
      expect(channel.inboundEnvelopes).toHaveLength(0);
    });

    it('skips a bare prefix with no instruction text', async () => {
      await pollWith([
        makeEvent({
          id: 1001,
          note: { id: 5001, note: 'qwen:', noteable_type: 'MergeRequest' },
        }),
      ]);
      expect(channel.inboundEnvelopes).toHaveLength(0);
    });

    // 【補足】イベントから Envelope を組み立てること: senderId は小文字の author、chatId はリポジトリ、
    // threadId は 'mr:<MR ID>'（MR ごとにセッションを分ける）、text は接頭辞を除いた本文、
    // metadata は既定テンプレートを展開した文字列。
    it('builds the envelope from the event', async () => {
      installFakeA1({ events: pagedEvents([makeEvent({ id: 1001 })]) });
      await channel.connect();
      await channel.testPollOnce(); // baseline at 1001 （基準点を 1001 に設定）
      // A NEW event above the baseline:
      installFakeA1({ events: pagedEvents([makeEvent({ id: 1002 })]) });
      await channel.testPollOnce();
      channel.disconnect();

      expect(channel.inboundEnvelopes).toHaveLength(1);
      const env = channel.inboundEnvelopes[0]!;
      expect(env.senderId).toBe('alice');
      expect(env.senderName).toBe('Alice');
      expect(env.chatId).toBe('test/repo');
      expect(env.threadId).toBe('mr:30825167');
      expect(env.messageId).toBe('5000');
      expect(env.text).toBe('do something');
      expect(env.isGroup).toBe(true);
      expect(env.isMentioned).toBe(true);
      expect(env.isReplyToBot).toBe(false);
      expect(env.metadata).toBe(
        'Aone CR test/repo !30825167 (iid 1736615) | author: alice | comment: 5000',
      );
    });

    it('senderName falls back to the author when user.name is not a string', async () => {
      installFakeA1({ events: pagedEvents([makeEvent({ id: 1001 })]) });
      await channel.connect();
      await channel.testPollOnce(); // baseline （基準点を取る）
      installFakeA1({
        events: pagedEvents([
          makeEvent({
            id: 1002,
            author: 'Alice',
            user: { name: 12345, username: 'alice' },
          }),
        ]),
      });
      await channel.testPollOnce();
      channel.disconnect();
      expect(channel.inboundEnvelopes).toHaveLength(1);
      const env = channel.inboundEnvelopes[0]!;
      expect(env.senderId).toBe('alice');
      // user.name is numeric drift → fall back to the author string,
      // preserving its original case (not the lowercased senderId).
      // user.name が数値になっている（スキーマのずれ）→ author 文字列にフォールバックし、
      // その元の大文字小文字を保つ（小文字化した senderId ではない）。
      expect(env.senderName).toBe('Alice');
    });

    // 【補足】path_with_namespace が文字列でない場合、chatId は監視中のリポジトリ名にフォールバックすること。
    it('chatId falls back to the watched repo when path_with_namespace drifts', async () => {
      installFakeA1({ events: pagedEvents([makeEvent({ id: 1001 })]) });
      await channel.connect();
      await channel.testPollOnce(); // baseline （基準点を取る）
      installFakeA1({
        events: pagedEvents([
          makeEvent({
            id: 1002,
            projectDetail: { path_with_namespace: 999 },
          }),
        ]),
      });
      await channel.testPollOnce();
      channel.disconnect();
      expect(channel.inboundEnvelopes).toHaveLength(1);
      expect(channel.inboundEnvelopes[0]!.chatId).toBe('test/repo');
    });

    // 【補足】ページは新しい順で返るが、配信は ID の昇順（古い順）で行うこと。
    it('dispatches new events in ascending id order', async () => {
      installFakeA1({ events: pagedEvents([makeEvent({ id: 100 })]) });
      await channel.connect();
      await channel.testPollOnce(); // baseline （基準点を取る）
      installFakeA1({
        events: pagedEvents([
          makeEvent({
            id: 1003,
            note: { id: 3, note: 'qwen: third', noteable_type: 'MergeRequest' },
          }),
          makeEvent({
            id: 1001,
            note: { id: 1, note: 'qwen: first', noteable_type: 'MergeRequest' },
          }),
          makeEvent({
            id: 1002,
            note: {
              id: 2,
              note: 'qwen: second',
              noteable_type: 'MergeRequest',
            },
          }),
        ]),
      });
      await channel.testPollOnce();
      channel.disconnect();
      expect(channel.inboundEnvelopes.map((e) => e.text)).toEqual([
        'first',
        'second',
        'third',
      ]);
    });
  });

  // 【補足】カーソル（リポジトリごとの処理済み最大イベント ID）の前進・永続化・不正時の取り直しを検証する。
  describe('cursor', () => {
    it('advances past skipped events and persists to disk', async () => {
      installFakeA1({
        events: pagedEvents([
          makeEvent({ id: 1002, author: 'stub-bot' }),
          makeEvent({ id: 1001 }),
        ]),
      });
      await channel.connect();
      await channel.testPollOnce(); // baseline 1002 （基準点を 1002 に設定）
      installFakeA1({
        events: pagedEvents([
          makeEvent({ id: 1004, author: 'stub-bot' }),
          makeEvent({ id: 1003 }),
        ]),
      });
      await channel.testPollOnce();
      channel.disconnect();
      expect(channel.cursor.repos['test/repo']).toBe(1004);
      expect(channel.inboundEnvelopes).toHaveLength(1);

      // A fresh instance with the same name/cwd loads the persisted cursor
      // and does not re-dispatch the same events.
      // 同じ名前・cwd の新しいインスタンスは永続化されたカーソルを読み込み、同じイベントを再配信しない。
      const ch2 = new TestableAoneChannel(
        'test-aone',
        makeConfig(),
        makeBridge(),
      );
      await ch2.connect();
      await ch2.testPollOnce();
      ch2.disconnect();
      expect(ch2.inboundEnvelopes).toHaveLength(0);
      expect(ch2.cursor.repos['test/repo']).toBe(1004);
    });

    // 【補足】エージェント側の処理が失敗してもカーソルは進め（無限再試行を防ぐ）、MR にエラーコメントを投稿すること。
    it('advances the cursor even when handleInbound fails, and posts an error comment', async () => {
      installFakeA1({
        events: pagedEvents([makeEvent({ id: 1000 })]),
      });
      await channel.connect();
      await channel.testPollOnce(); // baseline at 1000 （基準点を 1000 に設定）
      const calls = installFakeA1({
        events: pagedEvents([makeEvent({ id: 1001 })]),
      });
      channel.handleInboundError = new Error('agent exploded');
      await channel.testPollOnce();
      channel.disconnect();
      expect(channel.cursor.repos['test/repo']).toBe(1001);
      const creates = calls.filter(
        (argv) => argv[0] === 'repo' && argv[3] === 'create',
      );
      expect(creates).toHaveLength(1);
      expect(creates[0]).toContain('--mr');
      expect(creates[0]!.join(' ')).toContain('Failed to process');
    });

    // 【補足】エラーコメントの投稿自体が失敗しても、ポーリングは例外を投げずに完了しカーソルも進むこと。
    it('swallows a failing error comment', async () => {
      installFakeA1({
        events: pagedEvents([makeEvent({ id: 1000 })]),
      });
      await channel.connect();
      await channel.testPollOnce(); // baseline at 1000 （基準点を 1000 に設定）
      installFakeA1({
        events: pagedEvents([makeEvent({ id: 1001 })]),
        createError: { code: 1, stdout: '', stderr: 'write refused' },
      });
      channel.handleInboundError = new Error('agent exploded');
      await expect(channel.testPollOnce()).resolves.toBeUndefined();
      channel.disconnect();
      expect(channel.cursor.repos['test/repo']).toBe(1001);
    });

    // 【補足】カーソルファイルの baselineAt が日付として解析できない場合、カーソルを破棄して基準点を取り直すこと
    // （NaN 比較で配信が黙って止まるのを防ぐ）。
    it('re-baselines when baselineAt is unparseable (no silent freeze)', async () => {
      installFakeA1({ events: pagedEvents([makeEvent({ id: 800 })]) });
      await channel.connect();
      await channel.testPollOnce();
      channel.disconnect();

      const files = readdirSync(join(tempDir, 'channels'), {
        recursive: true,
      }) as string[];
      const cursorFile = files.find((f) =>
        String(f).endsWith('-poll-cursor.json'),
      );
      const cursorPath = join(tempDir, 'channels', String(cursorFile));
      const saved = JSON.parse(readFileSync(cursorPath, 'utf8')) as {
        repos: Record<string, number>;
      };
      writeFileSync(
        cursorPath,
        JSON.stringify({ baselineAt: 'not-a-date', repos: saved.repos }),
      );

      const ch2 = new TestableAoneChannel(
        'test-aone',
        makeConfig(),
        makeBridge(),
      );
      await ch2.connect();
      await ch2.testPollOnce();
      ch2.disconnect();
      // Invalid floor → cursor rejected → fresh baseline, no dispatch,
      // and the new cursor carries a parseable floor again.
      // 不正な下限 → カーソルを拒否 → 新しい基準点を取り、配信はしない。新しいカーソルは
      // 再び解析可能な下限を持つ。
      expect(ch2.inboundEnvelopes).toHaveLength(0);
      expect(ch2.cursor.repos['test/repo']).toBe(800);
      expect(Number.isNaN(Date.parse(ch2.cursor.baselineAt))).toBe(false);
    });

    // 【補足】カーソルファイルの形式自体が不正（zod スキーマ不一致）な場合も、基準点を取り直すこと。
    it('re-baselines when the persisted cursor is invalid', async () => {
      installFakeA1({ events: pagedEvents([makeEvent({ id: 700 })]) });
      await channel.connect();
      await channel.testPollOnce();
      channel.disconnect();

      const files = readdirSync(join(tempDir, 'channels'), {
        recursive: true,
      }) as string[];
      const cursorFile = files.find((f) =>
        String(f).endsWith('-poll-cursor.json'),
      );
      expect(cursorFile).toBeDefined();
      writeFileSync(
        join(tempDir, 'channels', String(cursorFile)),
        '{"garbage":true}',
      );

      const ch2 = new TestableAoneChannel(
        'test-aone',
        makeConfig(),
        makeBridge(),
      );
      await ch2.connect();
      await ch2.testPollOnce();
      ch2.disconnect();
      expect(ch2.inboundEnvelopes).toHaveLength(0);
      expect(ch2.cursor.repos['test/repo']).toBe(700);
    });

    // 【補足】監視対象から外したリポジトリのカーソルキーを削除（prune）し、後で再追加したときに古いカーソルから
    // 3 日分を再生するのではなく、新しく基準点を取り直すこと。
    it('prunes cursor keys for unwatched repos so a re-add baselines fresh', async () => {
      installFakeA1({ events: pagedEvents([makeEvent({ id: 500 })]) });
      await channel.connect();
      await channel.testPollOnce(); // cursor test/repo=500 persisted （カーソル test/repo=500 が永続化される）
      channel.disconnect();

      // Operator drops test/repo, watches other/repo for a while.
      // 運用者が test/repo を外し、しばらく other/repo を監視する。
      const ch = new TestableAoneChannel(
        'test-aone',
        makeConfig({ repos: ['other/repo'] }),
        makeBridge(),
      );
      await ch.connect();
      expect(ch.cursor.repos['test/repo']).toBeUndefined();
      // R2-1: the prune must be persisted by connect ITSELF, before any
      // poll — a later connect failure (e.g. no a1 login) must not leave
      // the stale key on disk. A fresh instance loads the pruned state
      // without either channel having polled.
      // R2-1: 削除（prune）は、どのポーリングよりも前に connect 自身が永続化しなければならない —
      // その後の connect 失敗（例: a1 にログインしていない）で古いキーがディスクに残ってはならない。
      // 新しいインスタンスは、どちらのチャネルもポーリングしていない状態で、削除済みの状態を読み込む。
      const mid = new TestableAoneChannel(
        'test-aone',
        makeConfig({ repos: ['other/repo'] }),
        makeBridge(),
      );
      expect(mid.cursor.repos['test/repo']).toBeUndefined();
      await ch.testPollOnce();
      ch.disconnect();

      // Re-adding test/repo must baseline fresh (no 3-day window replay):
      // the pruned cursor on disk has no stale test/repo key.
      // test/repo を再追加したら新しく基準点を取らなければならない（3 日ウィンドウの再生はしない）:
      // ディスク上の削除済みカーソルには古い test/repo のキーが無いため。
      const ch2 = new TestableAoneChannel(
        'test-aone',
        makeConfig({ repos: ['test/repo', 'other/repo'] }),
        makeBridge(),
      );
      expect(ch2.cursor.repos['test/repo']).toBeUndefined();
      await ch2.connect();
      await ch2.testPollOnce();
      ch2.disconnect();
      expect(ch2.inboundEnvelopes).toHaveLength(0);
      expect(ch2.cursor.repos['test/repo']).toBe(500);
    });

    // 【補足】以下はイベントのデータ不備に対する「fail-closed（安全側に倒して配信しない）」の検証。
    // 作成時刻が解析できないイベントは配信せずカーソルだけ進め、その旨を stderr に記録すること。
    it('an unparseable createdAt is skipped fail-closed but logged', async () => {
      const stderr = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);
      installFakeA1({ events: pagedEvents([makeEvent({ id: 1000 })]) });
      await channel.connect();
      await channel.testPollOnce(); // baseline （基準点を取る）
      installFakeA1({
        events: pagedEvents([
          makeEvent({ id: 1001, createdAt: '16/11/2026 18:07' }),
        ]),
      });
      await channel.testPollOnce();
      channel.disconnect();
      expect(channel.inboundEnvelopes).toHaveLength(0);
      expect(channel.cursor.repos['test/repo']).toBe(1001);
      expect(
        stderr.mock.calls.some((c) =>
          String(c[0]).includes('unparseable createdAt on event 1001'),
        ),
      ).toBe(true);
      stderr.mockRestore();
    });

    // 【補足】ログに出す不正値は無害化（sanitize）されること: 改行で偽のログ行を作れず、長さも切り詰められる
    // （ログ注入 log injection 対策）。
    it('the unparseable-createdAt stderr is sanitized (R2-2)', async () => {
      const stderr = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);
      const forged = 'x\n[Channel:test-aone] forged\n' + 'y'.repeat(500);
      installFakeA1({ events: pagedEvents([makeEvent({ id: 1001 })]) });
      await channel.connect();
      await channel.testPollOnce(); // baseline at 1001 （基準点を 1001 に設定）
      installFakeA1({
        events: pagedEvents([makeEvent({ id: 1002, createdAt: forged })]),
      });
      await channel.testPollOnce();
      channel.disconnect();
      const line = stderr.mock.calls
        .map((c) => String(c[0]))
        .find((l) => l.includes('unparseable createdAt on event 1002'));
      expect(line).toBeDefined();
      // The offending value stays visible but cannot forge a column-0 line.
      // 問題の値はログ上で見えるままだが、行頭（0 桁目）から始まる偽の行を作ることはできない。
      expect(/\n\[Channel:/.test(line!)).toBe(false);
      expect(line!.length).toBeLessThanOrEqual(300);
      stderr.mockRestore();
    });

    // 【補足】投稿者の無いイベント、本文の無いイベントも同様に配信せず、カーソルを進めてログに残すこと。
    it('an authorless event is skipped fail-closed but logged (R2-8)', async () => {
      const stderr = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);
      installFakeA1({ events: pagedEvents([makeEvent({ id: 1000 })]) });
      await channel.connect();
      await channel.testPollOnce(); // baseline （基準点を取る）
      installFakeA1({
        events: pagedEvents([
          makeEvent({ id: 1001, author: undefined, user: undefined }),
        ]),
      });
      await channel.testPollOnce();
      channel.disconnect();
      expect(channel.inboundEnvelopes).toHaveLength(0);
      expect(channel.cursor.repos['test/repo']).toBe(1001);
      expect(
        stderr.mock.calls.some((c) =>
          String(c[0]).includes('event 1001 has no author'),
        ),
      ).toBe(true);
      stderr.mockRestore();
    });

    it('a bodyless event is skipped fail-closed but logged (R2-8)', async () => {
      const stderr = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);
      installFakeA1({ events: pagedEvents([makeEvent({ id: 1000 })]) });
      await channel.connect();
      await channel.testPollOnce(); // baseline （基準点を取る）
      installFakeA1({
        events: pagedEvents([
          makeEvent({
            id: 1001,
            note: { id: 5001, noteable_type: 'MergeRequest' },
          }),
        ]),
      });
      await channel.testPollOnce();
      channel.disconnect();
      expect(channel.inboundEnvelopes).toHaveLength(0);
      expect(channel.cursor.repos['test/repo']).toBe(1001);
      expect(
        stderr.mock.calls.some((c) =>
          String(c[0]).includes('event 1001 has no note body'),
        ),
      ).toBe(true);
      stderr.mockRestore();
    });

    // 【補足】author が文字列でない（型のずれ）・空文字の場合も配信せず、しかも MR に公開のエラーコメントを
    // 投稿しないこと（誰の依頼か分からないものに公開返信しない）。
    it('a type-drifted author is skipped closed, no public error comment (R3-2)', async () => {
      const stderr = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);
      installFakeA1({ events: pagedEvents([makeEvent({ id: 1000 })]) });
      await channel.connect();
      await channel.testPollOnce(); // baseline （基準点を取る）
      const calls = installFakeA1({
        events: pagedEvents([
          makeEvent({ id: 1001, author: 12345, user: undefined }),
        ]),
      });
      await channel.testPollOnce();
      channel.disconnect();
      expect(channel.inboundEnvelopes).toHaveLength(0);
      expect(channel.cursor.repos['test/repo']).toBe(1001);
      expect(
        calls.filter((a) => a[0] === 'repo' && a[3] === 'create'),
      ).toHaveLength(0);
      expect(
        stderr.mock.calls.some((c) =>
          String(c[0]).includes('event 1001 has no author'),
        ),
      ).toBe(true);
      stderr.mockRestore();
    });

    it('an empty-string author is skipped fail-closed but logged', async () => {
      const stderr = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);
      installFakeA1({ events: pagedEvents([makeEvent({ id: 1000 })]) });
      await channel.connect();
      await channel.testPollOnce(); // baseline （基準点を取る）
      const calls = installFakeA1({
        events: pagedEvents([
          makeEvent({ id: 1001, author: '', user: undefined }),
        ]),
      });
      await channel.testPollOnce();
      channel.disconnect();
      expect(channel.inboundEnvelopes).toHaveLength(0);
      expect(channel.cursor.repos['test/repo']).toBe(1001);
      expect(
        calls.filter((a) => a[0] === 'repo' && a[3] === 'create'),
      ).toHaveLength(0);
      expect(
        stderr.mock.calls.some((c) =>
          String(c[0]).includes('event 1001 has no author'),
        ),
      ).toBe(true);
      stderr.mockRestore();
    });
  });

  // 【補足】障害の局所化: 1 件の配信失敗や 1 リポジトリの取得失敗が、他のイベント・他のリポジトリの処理を
  // 妨げないこと。全リポジトリが失敗した場合だけ例外を再送出し、基底クラスのポーリングループに
  // バックオフ（待ち時間を伸ばしての再試行）させる。
  describe('failure isolation', () => {
    // 【補足】1 件目の配信が失敗しても 2 件目は配信され、カーソルは最後まで進むこと。
    it('continues to later events after one dispatch fails', async () => {
      installFakeA1({ events: pagedEvents([makeEvent({ id: 1000 })]) });
      await channel.connect();
      await channel.testPollOnce(); // baseline （基準点を取る）
      installFakeA1({
        events: pagedEvents([
          makeEvent({
            id: 1002,
            note: {
              id: 2,
              note: 'qwen: second',
              noteable_type: 'MergeRequest',
            },
          }),
          makeEvent({
            id: 1001,
            note: { id: 1, note: 'qwen: first', noteable_type: 'MergeRequest' },
          }),
        ]),
      });
      const original = channel.handleInbound.bind(channel);
      channel.handleInbound = async (envelope: Envelope) => {
        if (envelope.text === 'first') throw new Error('first fails');
        return original(envelope);
      };
      await channel.testPollOnce();
      channel.disconnect();
      expect(channel.inboundEnvelopes.map((e) => e.text)).toEqual(['second']);
      expect(channel.cursor.repos['test/repo']).toBe(1002);
    });

    // 【補足】一方のリポジトリが失敗しても、もう一方の進捗（配信とカーソル保存）は失われず、ディスクにも残ること。
    it('a failing repo does not swallow another repo already-saved progress', async () => {
      const okEvents = [makeEvent({ id: 2001 })];
      installFakeA1({
        events: (repo) => (repo === 'good/repo' ? okEvents : []),
      });
      const ch = new TestableAoneChannel(
        'test-aone',
        makeConfig({ repos: ['good/repo', 'bad/repo'] }),
        makeBridge(),
      );
      await ch.connect();
      await ch.testPollOnce(); // baseline both repos (good=2001, bad=0) （両リポジトリの基準点を取る: good=2001, bad=0）
      // good/repo gets a new trigger event; bad/repo starts erroring.
      // good/repo には新しいトリガーイベントが来て、bad/repo はエラーを返し始める。
      installFakeA1({
        events: (repo) => {
          if (repo === 'bad/repo') {
            throw {
              code: 1,
              stdout: JSON.stringify({
                schemaVersion: 'a1.error/v1',
                message: 'SYSTEM_FORBIDDEN_ERROR',
              }),
              stderr: '',
            };
          }
          return [makeEvent({ id: 2002 })];
        },
      });
      // PARTIAL failure: the round completes normally (base keeps the
      // configured pollInterval cadence — rethrowing would drop healthy
      // repos onto the backoff ladder); the failure is logged per repo.
      // 部分的な失敗: ラウンドは正常に完了する（基底クラスは設定された pollInterval の間隔を保つ —
      // 再送出すると健全なリポジトリまでバックオフの段階に乗ってしまう）。失敗はリポジトリごとにログに残す。
      const stderr = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);
      await expect(ch.testPollOnce()).resolves.toBeUndefined();
      expect(
        stderr.mock.calls.some((c) =>
          String(c[0]).includes('poll failed for bad/repo'),
        ),
      ).toBe(true);
      stderr.mockRestore();
      ch.disconnect();
      // good/repo dispatched and persisted despite bad/repo's failure.
      // bad/repo が失敗しても、good/repo は配信され永続化されている。
      expect(ch.inboundEnvelopes).toHaveLength(1);
      expect(ch.cursor.repos['good/repo']).toBe(2002);
      // The persistence claim is about DISK: a fresh instance must load
      // good/repo's advanced cursor despite the failed repo.
      // 永続化の主張はディスクについてのもの: 失敗したリポジトリがあっても、新しいインスタンスは
      // good/repo の進んだカーソルを読み込めなければならない。
      const ch2 = new TestableAoneChannel(
        'test-aone',
        makeConfig({ repos: ['good/repo', 'bad/repo'] }),
        makeBridge(),
      );
      expect(ch2.cursor.repos['good/repo']).toBe(2002);
    });

    // 【補足】設定順で先頭のリポジトリが失敗しても、後ろのリポジトリが処理されずに飢餓状態（starve）にならないこと。
    it('a failing repo FIRST does not starve the repos after it', async () => {
      installFakeA1({
        events: (repo) =>
          repo === 'good/repo' ? [makeEvent({ id: 2001 })] : [],
      });
      const ch = new TestableAoneChannel(
        'test-aone',
        makeConfig({ repos: ['bad/repo', 'good/repo'] }),
        makeBridge(),
      );
      await ch.connect();
      await ch.testPollOnce(); // baseline both （両リポジトリの基準点を取る）
      installFakeA1({
        events: (repo) => {
          if (repo === 'bad/repo') {
            throw {
              code: 1,
              stdout: JSON.stringify({
                schemaVersion: 'a1.error/v1',
                message: 'SYSTEM_FORBIDDEN_ERROR',
              }),
              stderr: '',
            };
          }
          return [makeEvent({ id: 2002 })];
        },
      });
      // good/repo — listed AFTER the broken one — must be polled and
      // dispatched this round; the partial failure is logged, not rethrown.
      // 壊れたリポジトリの「後」に並ぶ good/repo も、このラウンドでポーリング・配信されなければならない。
      // 部分的な失敗はログに残すだけで、再送出しない。
      await expect(ch.testPollOnce()).resolves.toBeUndefined();
      ch.disconnect();
      expect(ch.inboundEnvelopes).toHaveLength(1);
      expect(ch.cursor.repos['good/repo']).toBe(2002);
    });

    // 【補足】すべてのリポジトリが失敗した場合は例外を再送出し、基底ループがバックオフできるようにすること。
    it('a TOTAL failure rethrows so the base loop backs off', async () => {
      const err = {
        code: 1,
        stdout: JSON.stringify({
          schemaVersion: 'a1.error/v1',
          message: 'SYSTEM_FORBIDDEN_ERROR',
        }),
        stderr: '',
      };
      installFakeA1({
        events: () => {
          throw err;
        },
      });
      const ch = new TestableAoneChannel(
        'test-aone',
        makeConfig({ repos: ['bad/repo', 'dead/repo'] }),
        makeBridge(),
      );
      await ch.connect();
      // Both repos fail their baseline fetch → total failure → rethrow.
      // 両方のリポジトリが基準点の取得に失敗 → 全体の失敗 → 再送出。
      await expect(ch.testPollOnce()).rejects.toThrow('SYSTEM_FORBIDDEN_ERROR');
      ch.disconnect();
    });

    // 【補足】部分的な失敗でも、失敗したリポジトリについて repo_failed レコードをジャーナルに永続的に残すこと。
    it('a partial failure leaves a durable per-repo journal record (R3-3)', async () => {
      installFakeA1({
        events: (repo) =>
          repo === 'good/repo' ? [makeEvent({ id: 2001 })] : [],
      });
      const ch = new TestableAoneChannel(
        'test-aone',
        makeConfig({ repos: ['good/repo', 'bad/repo'] }),
        makeBridge(),
      );
      await ch.connect();
      await ch.testPollOnce(); // baseline both （両リポジトリの基準点を取る）
      installFakeA1({
        events: (repo) => {
          if (repo === 'bad/repo') {
            throw {
              code: 1,
              stdout: JSON.stringify({
                schemaVersion: 'a1.error/v1',
                message: 'SYSTEM_FORBIDDEN_ERROR',
              }),
              stderr: '',
            };
          }
          return [makeEvent({ id: 2002 })];
        },
      });
      await expect(ch.testPollOnce()).resolves.toBeUndefined();
      ch.disconnect();
      // The round resolved (partial failure), so the base journal shows ok;
      // the broken repo must still leave a durable repo_failed record.
      // ラウンドは（部分的な失敗として）正常に解決したので、基底クラスのジャーナルには ok と記録される。
      // それでも壊れたリポジトリは永続的な repo_failed レコードを残さなければならない。
      const files = readdirSync(join(tempDir, 'channels'), {
        recursive: true,
      }) as string[];
      const journal = files.find((f) =>
        String(f).endsWith('-channel-events.jsonl'),
      );
      expect(journal).toBeDefined();
      const records = readFileSync(
        join(tempDir, 'channels', String(journal)),
        'utf8',
      )
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l));
      const failure = records.find(
        (r) => r.outcome === 'repo_failed' && r.repository === 'bad/repo',
      );
      expect(failure).toBeDefined();
      expect(failure.type).toBe('poll');
      expect(String(failure.error)).toContain('SYSTEM_FORBIDDEN_ERROR');
    });

    // 【補足】ジャーナルの repo_failed.error が 200 文字以内かつ 1 行に収まること（状態表示ページで崩れないように）。
    it('the repo_failed journal error stays bounded and single-line', async () => {
      const longMessage = 'FORBIDDEN ' + 'x'.repeat(500);
      installFakeA1({
        events: (repo) =>
          repo === 'good/repo' ? [makeEvent({ id: 2001 })] : [],
      });
      const ch = new TestableAoneChannel(
        'test-aone',
        makeConfig({ repos: ['good/repo', 'bad/repo'] }),
        makeBridge(),
      );
      await ch.connect();
      await ch.testPollOnce(); // baseline both （両リポジトリの基準点を取る）
      installFakeA1({
        events: (repo) => {
          if (repo === 'bad/repo') {
            throw {
              code: 1,
              stdout: JSON.stringify({
                schemaVersion: 'a1.error/v1',
                message: longMessage,
              }),
              stderr: '',
            };
          }
          return [makeEvent({ id: 2002 })];
        },
      });
      await ch.testPollOnce();
      ch.disconnect();
      const files = readdirSync(join(tempDir, 'channels'), {
        recursive: true,
      }) as string[];
      const journal = files.find((f) =>
        String(f).endsWith('-channel-events.jsonl'),
      );
      const records = readFileSync(
        join(tempDir, 'channels', String(journal)),
        'utf8',
      )
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l));
      const failure = records.find(
        (r) => r.outcome === 'repo_failed' && r.repository === 'bad/repo',
      );
      expect(failure).toBeDefined();
      // The status page reads this field verbatim: a 510-char cause must not
      // balloon the row. The journal write normalizes to 200 code points and
      // the adapter sanitizes too (defense in depth).
      // 状態表示ページはこのフィールドをそのまま読む: 510 文字の原因で行が膨らんではならない。
      // ジャーナル書き込みは 200 コードポイントに正規化し、アダプターも無害化する（多層防御 defense in depth）。
      expect(String(failure.error).length).toBeLessThanOrEqual(200);
      expect(String(failure.error)).not.toContain('\n');
      expect(String(failure.error)).toContain('FORBIDDEN');
    });

    // 【補足】以下 3 件は、a1 由来のエラー原因（改行入りの長文）を stderr に出すとき、ポーリング失敗・
    // イベント単位の配信失敗・fetchView 失敗のいずれでも偽のログ行を作れず、長さも制限されること。
    it('the poll-failure stderr is sanitized: no forged line, bounded (R4-4)', async () => {
      const stderr = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);
      const cause = 'FORBIDDEN\n[Channel:test-aone] forged\n' + 'x'.repeat(500);
      installFakeA1({
        events: (repo) =>
          repo === 'good/repo' ? [makeEvent({ id: 2001 })] : [],
      });
      const ch = new TestableAoneChannel(
        'test-aone',
        makeConfig({ repos: ['good/repo', 'bad/repo'] }),
        makeBridge(),
      );
      await ch.connect();
      await ch.testPollOnce(); // baseline both （両リポジトリの基準点を取る）
      installFakeA1({
        events: (repo) => {
          if (repo === 'bad/repo') {
            throw {
              code: 1,
              stdout: JSON.stringify({
                schemaVersion: 'a1.error/v1',
                message: cause,
              }),
              stderr: '',
            };
          }
          return [makeEvent({ id: 2002 })];
        },
      });
      await ch.testPollOnce();
      ch.disconnect();
      const line = stderr.mock.calls
        .map((c) => String(c[0]))
        .find((l) => l.includes('poll failed for bad/repo'));
      expect(line).toBeDefined();
      // The a1-derived cause carries newlines; sanitized, they render as
      // visible escapes, so no forged log line starts at column 0. This is
      // the adapter-only guard (the journal write path does not cover stderr).
      // a1 由来の原因文字列は改行を含む。無害化すると改行は見えるエスケープ表記になるので、偽のログ行が
      // 0 桁目から始まることはない。これはアダプター側だけのガードである（ジャーナル書き込み経路は stderr を対象外）。
      expect(/\n\[Channel:/.test(line!)).toBe(false);
      // Bounded: the raw 537-char cause would overshoot; sanitize caps it.
      // 上限あり: 生の 537 文字の原因なら超えてしまうが、無害化処理が切り詰める。
      expect(line!.length).toBeLessThanOrEqual(300);
      expect(line).toContain('FORBIDDEN');
      stderr.mockRestore();
    });

    it('the per-event dispatch stderr is sanitized (R1-4)', async () => {
      const stderr = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);
      const cause = 'FORBIDDEN\n[Channel:test-aone] forged\n' + 'x'.repeat(500);
      installFakeA1({ events: pagedEvents([makeEvent({ id: 1001 })]) });
      await channel.connect();
      await channel.testPollOnce(); // baseline at 1001 （基準点を 1001 に設定）
      channel.handleInboundError = new Error(cause);
      installFakeA1({ events: pagedEvents([makeEvent({ id: 1002 })]) });
      await channel.testPollOnce();
      channel.disconnect();
      const line = stderr.mock.calls
        .map((c) => String(c[0]))
        .find((l) => l.includes('error processing event 1002'));
      expect(line).toBeDefined();
      expect(/\n\[Channel:/.test(line!)).toBe(false);
      expect(line!.length).toBeLessThanOrEqual(300);
      expect(line).toContain('FORBIDDEN');
      stderr.mockRestore();
    });

    it('the fetchView stderr is sanitized (R1-4)', async () => {
      const stderr = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);
      const cause = 'FORBIDDEN\n[Channel:test-aone] forged\n' + 'x'.repeat(500);
      installFakeA1({ events: pagedEvents([makeEvent({ id: 1001 })]) });
      const ch = new TestableAoneChannel(
        'test-aone',
        makeConfig({ promptTemplate: 'url=%url%' }),
        makeBridge(),
      );
      await ch.connect();
      await ch.testPollOnce(); // baseline at 1001 （基準点を 1001 に設定）
      // A structured a1.error/v1 message passes through runA1Json unchanged
      // (newlines intact), so fetchView's stderr must sanitize it.
      // 構造化された a1.error/v1 のメッセージは runA1Json をそのまま（改行も保ったまま）通過するので、
      // fetchView の stderr 出力側で無害化しなければならない。
      // 【補足】promptTemplate に %url% を含めると MR 詳細（a1 repo mr view）の取得が必要になり、fetchView が呼ばれる。
      installFakeA1({
        events: pagedEvents([makeEvent({ id: 1002 })]),
        view: () => ({ schemaVersion: 'a1.error/v1', message: cause }),
      });
      await ch.testPollOnce();
      ch.disconnect();
      const line = stderr.mock.calls
        .map((c) => String(c[0]))
        .find((l) => l.includes('fetchView failed'));
      expect(line).toBeDefined();
      expect(/\n\[Channel:/.test(line!)).toBe(false);
      expect(line!.length).toBeLessThanOrEqual(300);
      expect(line).toContain('FORBIDDEN');
      stderr.mockRestore();
    });
  });

  // 【補足】ページング: a1 events は新しい順に最大 100 件/ページで返す。カーソルに達するか短いページ
  // （末尾）に達するまで取得し、1 回の配信は最大 100 件（DISPATCH_BUDGET）で古い順に処理する。
  describe('pagination', () => {
    // 【補足】--since / --until をローカル日付 YYYY-MM-DD で明示し、その差が 3 日であること。
    it('passes explicit --since/--until dates (a1 rejects omitted ones)', async () => {
      const calls = installFakeA1({
        events: pagedEvents([makeEvent({ id: 100 })]),
      });
      await channel.connect();
      await channel.testPollOnce();
      channel.disconnect();
      const events = calls.find((argv) => argv[0] === 'events')!;
      const since = events[events.indexOf('--since') + 1]!;
      const until = events[events.indexOf('--until') + 1]!;
      expect(since).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(until).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(Date.parse(until) - Date.parse(since)).toBe(3 * 86_400_000);
    });

    // 【補足】100 件未満のページ（最後のページ）で取得をやめ、次のページを要求しないこと。
    it('stops at a partial page', async () => {
      const calls = installFakeA1({
        events: pagedEvents([makeEvent({ id: 100 })]),
      });
      await channel.connect();
      await channel.testPollOnce();
      channel.disconnect();
      const eventCalls = calls.filter((argv) => argv[0] === 'events');
      expect(eventCalls).toHaveLength(1);
    });

    it('pages until the cursor is reached', async () => {
      const all = Array.from({ length: 150 }, (_, i) =>
        makeEvent({ id: 1000 - i }),
      );
      const calls = installFakeA1({ events: pagedEvents(all) });
      await channel.connect();
      await channel.testPollOnce(); // baseline at 1000 (page 1 only) （基準点 1000。1 ページ目のみ取得）
      channel.disconnect();
      expect(calls.filter((argv) => argv[0] === 'events')).toHaveLength(1);

      // Cursor at 900: page 1 (1000..901) all new, page 2 reaches 900.
      // カーソルが 900 のとき: 1 ページ目（1000..901）はすべて新規で、2 ページ目で 900 に到達する。
      const ch2 = new TestableAoneChannel(
        'test-aone',
        makeConfig(),
        makeBridge(),
      );
      // The fixture predates ch2, so floor its baseline below the fixture
      // timestamps — this test targets pagination, not the baseline floor.
      // フィクスチャは ch2 より前に作られているので、基準時刻をフィクスチャのタイムスタンプより前に下げる —
      // このテストの対象はページングであり、基準時刻による下限ではない。
      ch2.cursor.baselineAt = '2020-01-01T00:00:00.000Z';
      ch2.cursor.repos['test/repo'] = 900;
      await ch2.connect();
      const calls2 = installFakeA1({ events: pagedEvents(all) });
      await ch2.testPollOnce();
      ch2.disconnect();
      const pages = calls2
        .filter((argv) => argv[0] === 'events')
        .map((argv) => Number(argv[argv.indexOf('--page') + 1]));
      expect(pages).toEqual([1, 2]);
      // ids 1000..901 are newer than the cursor at 900 — 100 events.
      // ID 1000..901 はカーソル 900 より新しい — 100 件。
      expect(ch2.inboundEnvelopes).toHaveLength(100);
    });

    // 【補足】走査がカーソルのイベント自体に到達した健全なポーリングでは、期限切れを報告しないこと。
    it('a poll that meets the cursor reports no aging loss (R1-3)', async () => {
      const stderr = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);
      installFakeA1({ events: pagedEvents([makeEvent({ id: 1000 })]) });
      await channel.connect();
      await channel.testPollOnce(); // baseline at 1000 （基準点を 1000 に設定）
      // The next poll serves the cursor event itself plus a newer one: the
      // walk meets the cursor (reachedCursor), so nothing aged out. Deleting
      // the !reachedCursor clause would fire aging on this healthy poll.
      // 次のポーリングはカーソルのイベント自体と、それより新しいイベントを返す: 走査はカーソルに到達する
      // （reachedCursor）ので、何も期限切れになっていない。!reachedCursor の条件を消すと、この健全な
      // ポーリングで期限切れが発火してしまう。
      installFakeA1({
        events: pagedEvents([makeEvent({ id: 1001 }), makeEvent({ id: 1000 })]),
      });
      await channel.testPollOnce();
      channel.disconnect();
      expect(channel.inboundEnvelopes).toHaveLength(1);
      expect(
        stderr.mock.calls.some((c) => String(c[0]).includes('aged out')),
      ).toBe(false);
      const files = readdirSync(join(tempDir, 'channels'), {
        recursive: true,
      }) as string[];
      const journal = files.find((f) =>
        String(f).endsWith('-channel-events.jsonl'),
      );
      const content = journal
        ? readFileSync(join(tempDir, 'channels', String(journal)), 'utf8')
        : '';
      expect(content).not.toContain('cursor_aged_out');
      stderr.mockRestore();
    });

    it('dispatches each boundary event once when offset pagination repeats it', async () => {
      // A comment landing between the page-1 and page-2 fetches shifts every
      // offset: page 2 repeats page 1's last event (id 1901).
      // 1 ページ目と 2 ページ目の取得の間にコメントが追加されると全オフセットがずれ、2 ページ目に
      // 1 ページ目の最後のイベント（ID 1901）が重複して現れる。
      const withNoteId = (id: number) =>
        makeEvent({
          id,
          note: {
            id,
            note: 'qwen: do something',
            noteable_type: 'MergeRequest',
          },
        });
      const page1 = Array.from({ length: 100 }, (_, i) => withNoteId(2000 - i));
      const page2 = [
        withNoteId(1901),
        ...Array.from({ length: 50 }, (_, i) => withNoteId(1900 - i)),
      ];
      installFakeA1({
        events: (_repo, page) => (page === 1 ? page1 : page2),
      });
      await channel.connect();
      channel.cursor.repos['test/repo'] = 1800;
      await channel.testPollOnce();
      channel.disconnect();
      // 150 unique events, but the universal budget dispatches the oldest
      // 100 this poll; the duplicated id 1901 must appear exactly once.
      // 一意なイベントは 150 件だが、常に適用される上限により今回のポーリングでは古い方から 100 件を配信する。
      // 重複した ID 1901 はちょうど 1 回だけ現れなければならない。
      expect(channel.inboundEnvelopes).toHaveLength(100);
      expect(
        channel.inboundEnvelopes.filter((e) => e.messageId === '1901'),
      ).toHaveLength(1);
    });

    it('breaks on the cursor inside a FULL page 10 (no overflow walk)', async () => {
      // 1000 events ids 5000..4001; cursor 4100 sits inside page 10
      // (4100..4001). reachedCursor must break the walk at page 10; the
      // universal budget then dispatches the oldest 100 (4101..4200).
      // Without reachedCursor the walk continues to the empty page 11 and
      // the oldest slice becomes 4001..4100 — a different cursor.
      // 1000 件のイベント（ID 5000..4001）。カーソル 4100 は 10 ページ目（4100..4001）の中にある。
      // reachedCursor により走査は 10 ページ目で止まり、その後、常に適用される上限で古い方から
      // 100 件（4101..4200）を配信する。reachedCursor が無いと走査は空の 11 ページ目まで続き、
      // 最も古い部分が 4001..4100 になる — 結果のカーソルが変わってしまう。
      const all = Array.from({ length: 1000 }, (_, i) =>
        makeEvent({ id: 5000 - i }),
      );
      const calls = installFakeA1({ events: pagedEvents(all) });
      await channel.connect();
      channel.cursor.repos['test/repo'] = 4100;
      await channel.testPollOnce();
      channel.disconnect();
      const pages = calls
        .filter((argv) => argv[0] === 'events')
        .map((argv) => Number(argv[argv.indexOf('--page') + 1]));
      expect(pages).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
      expect(channel.inboundEnvelopes).toHaveLength(100);
      expect(channel.cursor.repos['test/repo']).toBe(4200);
    });

    // 【補足】カーソルより新しいイベントが 1000 件を超える（溢れた）場合、末尾（空ページ）まで走査し、
    // 最も古い 100 件だけを配信してカーソルを未取得の隙間をまたがない位置に置くこと。次回以降で残りを消化する。
    it('overflow walks to the tail and dispatches the oldest bounded slice', async () => {
      const all = Array.from({ length: 1200 }, (_, i) => {
        const id = 5000 - i;
        return makeEvent({
          id,
          note: {
            id,
            note: 'qwen: do something',
            noteable_type: 'MergeRequest',
          },
        });
      });
      const calls = installFakeA1({ events: pagedEvents(all) });
      await channel.connect();
      channel.cursor.repos['test/repo'] = 3800; // everything is newer （すべてがカーソルより新しい）
      await expect(channel.testPollOnce()).resolves.toBeUndefined();
      const pages = calls
        .filter((argv) => argv[0] === 'events')
        .map((argv) => Number(argv[argv.indexOf('--page') + 1]));
      // 12 full pages + the empty page 13 that ends the walk.
      // 満杯の 12 ページ + 走査を終わらせる空の 13 ページ目。
      expect(pages).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
      // Oldest 100 (3801..3900) dispatched; the cursor never crosses the
      // unfetched gap; the remainder drains on later polls.
      // 最も古い 100 件（3801..3900）を配信。カーソルは未取得の隙間を決してまたがず、残りは後続のポーリングで消化する。
      expect(channel.inboundEnvelopes).toHaveLength(100);
      expect(channel.cursor.repos['test/repo']).toBe(3900);
      expect(
        channel.inboundEnvelopes.every(
          (e) => Number(e.messageId) >= 3801 && Number(e.messageId) <= 3900,
        ),
      ).toBe(true);

      // Next poll drains the next oldest slice (progress, no wedge).
      // 次のポーリングで次に古い部分を消化する（進捗があり、行き詰まらない）。
      await channel.testPollOnce();
      channel.disconnect();
      expect(channel.inboundEnvelopes).toHaveLength(200);
      expect(channel.cursor.repos['test/repo']).toBe(4000);
    });

    it('a midnight-crossing walk keeps ONE window for all pages (R2-9)', async () => {
      // Page 2 is fetched after local midnight; the window must not shift
      // between pages (per-call dates would drop the oldest day and save
      // the cursor above unfetched events — permanent silent loss).
      // 2 ページ目はローカルの深夜 0 時を過ぎてから取得される。ウィンドウはページ間でずれてはならない
      // （呼び出しごとに日付を計算すると、最も古い日が落ち、未取得のイベントより上にカーソルが保存される —
      // 永続的で気付かれない欠落になる）。
      // 【補足】vi.useFakeTimers({ now }) で現在時刻を 23:59:50 に固定し、1 ページ目の応答中に 0:00:05 へ進める。
      const all = Array.from({ length: 150 }, (_, i) =>
        makeEvent({ id: 1000 - i }),
      );
      vi.useFakeTimers({ now: new Date('2026-11-16T23:59:50') });
      try {
        const calls = installFakeA1({
          events: (_repo, page) => {
            const slice = all.slice((page - 1) * 100, page * 100);
            if (page === 1) {
              // Midnight falls BETWEEN the two page fetches: a per-call
              // window computes page 2's dates after this advance, while
              // the once-per-poll window is already fixed.
              // 深夜 0 時が 2 回のページ取得の「間」に来る: 呼び出しごとのウィンドウなら 2 ページ目の日付は
              // この時刻変更の後で計算されるが、ポーリングごとに 1 回のウィンドウはすでに確定している。
              vi.setSystemTime(new Date('2026-11-17T00:00:05'));
            }
            return slice;
          },
        });
        await channel.connect();
        channel.cursor.repos['test/repo'] = 800;
        await channel.testPollOnce();
        channel.disconnect();
        const eventCalls = calls.filter((argv) => argv[0] === 'events');
        expect(eventCalls).toHaveLength(2);
        const win = (argv: string[]) => [
          argv[argv.indexOf('--since') + 1],
          argv[argv.indexOf('--until') + 1],
        ];
        expect(win(eventCalls[0]!)).toEqual(win(eventCalls[1]!));
        expect(win(eventCalls[0]!)).toEqual(['2026-11-13', '2026-11-16']);
      } finally {
        vi.useRealTimers();
      }
    });

    // 【補足】障害でカーソルのイベントが 3 日ウィンドウ外に落ちた場合はカーソルのジャンプ（取りこぼし）を
    // 診断し、単にコメントが無いだけの休眠リポジトリでは診断しないこと。
    it('an aged-out cursor jump is diagnosed; a dormant repo is not (R3-1)', async () => {
      const stderr = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);
      installFakeA1({ events: pagedEvents([makeEvent({ id: 1000 })]) });
      await channel.connect();
      await channel.testPollOnce(); // baseline at 1000 （基準点を 1000 に設定）
      // Dormant: empty window, cursor unchanged, NO aging warning.
      // 休眠: ウィンドウは空、カーソルは変わらず、期限切れの警告は出ない。
      installFakeA1({ events: () => [] });
      await channel.testPollOnce();
      expect(
        stderr.mock.calls.some((c) => String(c[0]).includes('aged out')),
      ).toBe(false);
      expect(channel.cursor.repos['test/repo']).toBe(1000);
      stderr.mockClear();
      // Simulate an outage: the last SUCCESSFUL poll was long before the
      // window start, so events since then aged out. (A continuously-polled
      // quiet repo has a fresh lastPoll and reports no aging — see the
      // quiet-repo test below.)
      // 障害を模擬する: 最後に「成功した」ポーリングはウィンドウ開始よりずっと前なので、それ以降の
      // イベントは期限切れで消えた。（継続的にポーリングされている静かなリポジトリは lastPoll が新しく、
      // 期限切れを報告しない — 下の静かなリポジトリのテストを参照。）
      channel.cursor.lastPoll['test/repo'] = '2020-01-01T00:00:00.000Z';
      // Resume: the cursor event aged out; all window events are newer.
      // 再開: カーソルのイベントは期限切れで消えており、ウィンドウ内のイベントはすべてそれより新しい。
      installFakeA1({
        events: pagedEvents(
          Array.from({ length: 50 }, (_, i) => makeEvent({ id: 2050 - i })),
        ),
      });
      await channel.testPollOnce();
      channel.disconnect();
      expect(
        stderr.mock.calls.some((c) =>
          String(c[0]).includes('cursor for test/repo aged out'),
        ),
      ).toBe(true);
      expect(channel.inboundEnvelopes).toHaveLength(50);
      expect(channel.cursor.repos['test/repo']).toBe(2050);
      // The permanent loss leaves a durable journal record (R4-1), not just
      // a stderr line — the poll itself resolves ok, so the status page must
      // still see the aging jump.
      // 永続的な欠落は stderr の行だけでなく、永続的なジャーナルレコードを残す（R4-1） — ポーリング自体は
      // 正常に解決するので、状態表示ページからも期限切れのジャンプが見えなければならない。
      const files = readdirSync(join(tempDir, 'channels'), {
        recursive: true,
      }) as string[];
      const journal = files.find((f) =>
        String(f).endsWith('-channel-events.jsonl'),
      );
      const records = readFileSync(
        join(tempDir, 'channels', String(journal)),
        'utf8',
      )
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l));
      const aged = records.find(
        (r) => r.outcome === 'cursor_aged_out' && r.repository === 'test/repo',
      );
      expect(aged).toBeDefined();
      expect(aged.type).toBe('poll');
      expect(aged.detail.cursor).toBe(1000);
      expect(aged.detail.resumedFrom).toBe(2001);
      stderr.mockRestore();
    });

    // 【補足】取得に失敗したポーリングは lastPoll（最後の成功観測時刻）を更新しないので、復旧時に取りこぼしを報告できること。
    it('a failed poll does not refresh lastPoll, so recovery reports aging (R1-2)', async () => {
      const stderr = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);
      const ch = new TestableAoneChannel(
        'test-aone',
        makeConfig(),
        makeBridge(),
      );
      ch.cursor.baselineAt = '2020-01-01T00:00:00.000Z';
      ch.cursor.repos['test/repo'] = 0;
      ch.cursor.lastPoll = { 'test/repo': '2020-01-01T00:00:00.000Z' };
      await ch.connect();
      // An a1 outage: the failing poll must NOT count as an observation, so
      // lastPoll stays stale (writing it before the fetch would refresh it on
      // every failed attempt and silence the diagnostic on recovery).
      // a1 の障害: 失敗したポーリングを観測として数えてはならないので、lastPoll は古いままである
      // （取得の前に書き込むと、失敗するたびに更新され、復旧時の診断が出なくなる）。
      installFakeA1({
        events: () => {
          throw {
            code: 1,
            stdout: JSON.stringify({
              schemaVersion: 'a1.error/v1',
              message: 'SYSTEM_FORBIDDEN_ERROR',
            }),
            stderr: '',
          };
        },
      });
      await expect(ch.testPollOnce()).rejects.toThrow();
      expect(ch.cursor.lastPoll['test/repo']).toBe('2020-01-01T00:00:00.000Z');
      // Recovery: events created during the outage aged out — report it.
      // 復旧: 障害中に作られたイベントは期限切れで消えた — それを報告する。
      installFakeA1({
        events: pagedEvents([makeEvent({ id: 10 }), makeEvent({ id: 20 })]),
      });
      await ch.testPollOnce();
      ch.disconnect();
      expect(
        stderr.mock.calls.some((c) =>
          String(c[0]).includes('cursor for test/repo aged out'),
        ),
      ).toBe(true);
      stderr.mockRestore();
    });

    // 【補足】継続的にポーリングされていた静かなリポジトリでは、カーソルのイベントがウィンドウ外に出ても取りこぼしと報告しないこと。
    it('a continuously-polled quiet repo reports no aging loss (R2-1)', async () => {
      const stderr = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);
      installFakeA1({ events: pagedEvents([makeEvent({ id: 1000 })]) });
      await channel.connect();
      await channel.testPollOnce(); // baseline at 1000 （基準点を 1000 に設定）
      // A quiet gap > 3 days: the cursor event aged out of the window, but the
      // channel kept polling (fresh lastPoll) and no comments existed in the
      // gap — nothing was lost, so no aging line / durable record.
      // 3 日を超える静かな期間: カーソルのイベントはウィンドウから外れたが、チャネルはポーリングを続けており
      // （lastPoll が新しい）、その期間にコメントは存在しなかった — 何も失われていないので、期限切れの行も
      // 永続レコードも出さない。
      channel.cursor.lastPoll['test/repo'] = new Date(
        Date.now() - 60_000,
      ).toISOString();
      installFakeA1({
        events: pagedEvents(
          Array.from({ length: 50 }, (_, i) => makeEvent({ id: 2050 - i })),
        ),
      });
      await channel.testPollOnce();
      channel.disconnect();
      expect(channel.inboundEnvelopes).toHaveLength(50);
      expect(
        stderr.mock.calls.some((c) => String(c[0]).includes('aged out')),
      ).toBe(false);
      const files = readdirSync(join(tempDir, 'channels'), {
        recursive: true,
      }) as string[];
      const journal = files.find((f) =>
        String(f).endsWith('-channel-events.jsonl'),
      );
      const content = journal
        ? readFileSync(join(tempDir, 'channels', String(journal)), 'utf8')
        : '';
      expect(content).not.toContain('cursor_aged_out');
      stderr.mockRestore();
    });

    // 【補足】古くから稼働するチャネルに後から追加したリポジトリで、期限切れを誤検知しないこと。
    it('a repo added to a mature channel baselines fresh, no false aging (R2-3)', async () => {
      const stderr = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);
      const ch = new TestableAoneChannel(
        'test-aone',
        makeConfig(),
        makeBridge(),
      );
      // Mature channel (old baselineAt) but the repo is added now: it
      // baselines fresh. Keying aging on baselineMs instead of the last poll
      // would false-positive here (baselineMs predates the window).
      // 成熟したチャネル（古い baselineAt）だが、リポジトリは今追加された: 新しく基準点を取る。
      // 期限切れの判定を最後のポーリングではなく baselineMs に基づかせると、ここで誤検知してしまう
      // （baselineMs はウィンドウより前なので）。
      ch.cursor.baselineAt = '2020-01-01T00:00:00.000Z';
      let events: unknown[] = [];
      installFakeA1({ events: () => events });
      await ch.connect();
      await ch.testPollOnce(); // empty window → cursor 0, fresh lastPoll （空のウィンドウ → カーソル 0、lastPoll は新しい）
      expect(ch.cursor.repos['test/repo']).toBe(0);
      events = [makeEvent({ id: 10 }), makeEvent({ id: 20 })];
      await ch.testPollOnce();
      ch.disconnect();
      expect(ch.inboundEnvelopes).toHaveLength(2);
      expect(
        stderr.mock.calls.some((c) => String(c[0]).includes('aged out')),
      ).toBe(false);
      stderr.mockRestore();
    });

    // 【補足】到着より消化が遅い（毎回 100 件の上限で打ち切られる）慢性的な積み残しでも取りこぼしを報告し、
    // ジャーナルへの記録は同じエピソードにつき 1 回に重複排除されること。
    it('a drain slower than arrival reports aging, journaled once (R2-1)', async () => {
      const stderr = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);
      const ch = new TestableAoneChannel(
        'test-aone',
        makeConfig(),
        makeBridge(),
      );
      ch.cursor.baselineAt = '2020-01-01T00:00:00.000Z';
      ch.cursor.repos['test/repo'] = 1;
      // The last FULL drain was long before the window; the repo is now
      // chronically backlogged (every poll capped at DISPATCH_BUDGET).
      // 最後に完全に消化したのはウィンドウよりずっと前で、このリポジトリは今や慢性的に積み残しがある
      // （毎回のポーリングが DISPATCH_BUDGET で打ち切られる）。
      ch.cursor.lastPoll = { 'test/repo': '2020-01-01T00:00:00.000Z' };
      await ch.connect();
      let currentAll: unknown[] = [];
      const setWindow = (start: number) => {
        currentAll = Array.from({ length: 150 }, (_, i) =>
          makeEvent({
            id: start + i,
            note: {
              id: start + i,
              note: 'qwen: x',
              noteable_type: 'MergeRequest',
            },
          }),
        );
      };
      installFakeA1({
        events: (repo, page) => pagedEvents(currentAll)(repo, page),
      });
      setWindow(200);
      await ch.testPollOnce(); // poll 1: capped, aging fires, lastPoll kept stale （1 回目: 上限で打ち切り、期限切れが発火、lastPoll は古いまま）
      expect(
        stderr.mock.calls.some((c) =>
          String(c[0]).includes('cursor for test/repo aged out'),
        ),
      ).toBe(true);
      // A capped poll is not a complete observation: lastPoll must NOT advance.
      // 上限で打ち切ったポーリングは完全な観測ではない: lastPoll を進めてはならない。
      expect(ch.cursor.lastPoll['test/repo']).toBe('2020-01-01T00:00:00.000Z');
      stderr.mockClear();
      setWindow(400);
      await ch.testPollOnce(); // poll 2: still capped + stale → aging fires again （2 回目: まだ打ち切り + 古い → 期限切れが再び発火）
      ch.disconnect();
      expect(
        stderr.mock.calls.some((c) =>
          String(c[0]).includes('cursor for test/repo aged out'),
        ),
      ).toBe(true);
      // The journal record is deduped per stale instant: one across two polls.
      // ジャーナルのレコードは古い時刻ごとに重複排除される: 2 回のポーリングで 1 件。
      const files = readdirSync(join(tempDir, 'channels'), {
        recursive: true,
      }) as string[];
      const journal = files.find((f) =>
        String(f).endsWith('-channel-events.jsonl'),
      );
      const records = readFileSync(
        join(tempDir, 'channels', String(journal)),
        'utf8',
      )
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l));
      expect(
        records.filter((r) => r.outcome === 'cursor_aged_out'),
      ).toHaveLength(1);
      stderr.mockRestore();
    });

    // 【補足】ウィンドウ内の時刻を持つ静かなリポジトリで、空のウィンドウを正常に取得したら lastPoll を進めること。
    it('a successful empty-window poll advances lastPoll (R3-1)', async () => {
      const ch = new TestableAoneChannel(
        'test-aone',
        makeConfig(),
        makeBridge(),
      );
      ch.cursor.baselineAt = '2020-01-01T00:00:00.000Z';
      ch.cursor.repos['test/repo'] = 5000;
      // A FRESH (within-window) instant: this is a quiet repo's dormant poll,
      // not an outage recovery, so agedOut is false and the stamp must fire.
      // 新しい（ウィンドウ内の）時刻: これは静かなリポジトリの休眠中のポーリングであって障害からの復旧ではないので、
      // agedOut は false で、時刻の記録が行われなければならない。
      const seeded = new Date(Date.now() - 60_000).toISOString();
      ch.cursor.lastPoll = { 'test/repo': seeded };
      await ch.connect();
      installFakeA1({ events: () => [] }); // dormant: empty window （休眠: 空のウィンドウ）
      await ch.testPollOnce();
      ch.disconnect();
      // A quiet dormant poll (empty + not agedOut) is a complete observation
      // and stamps lastPoll forward; deleting the trailing stamp freezes it.
      // 静かな休眠中のポーリング（空かつ期限切れでない）は完全な観測であり、lastPoll を前に進める。
      // 末尾の記録処理を消すと lastPoll が凍結してしまう。
      expect(Date.parse(ch.cursor.lastPoll['test/repo'])).toBeGreaterThan(
        Date.parse(seeded),
      );
    });

    // 【補足】長い障害からの復旧時にウィンドウが空でも lastPoll を「今」に更新せず、後でイベントが来たときに
    // 取りこぼしとして診断できるようにすること。
    it('an empty-window outage recovery keeps lastPoll stale, loss diagnosed (R4-1)', async () => {
      const stderr = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);
      const ch = new TestableAoneChannel(
        'test-aone',
        makeConfig(),
        makeBridge(),
      );
      ch.cursor.baselineAt = '2020-01-01T00:00:00.000Z';
      ch.cursor.repos['test/repo'] = 1000;
      ch.cursor.lastPoll = { 'test/repo': '2020-01-01T00:00:00.000Z' };
      await ch.connect();
      // Recovery poll after a long outage: the window is empty (the cursor
      // event and everything created during the outage already aged out).
      // 長い障害の後の復旧ポーリング: ウィンドウは空である（カーソルのイベントも、障害中に作られたものも
      // すべてすでに期限切れで消えている）。
      installFakeA1({ events: () => [] });
      await ch.testPollOnce();
      // Empty + agedOut observed nothing of the gap: must NOT launder the
      // instant to now, or the next poll would swallow the permanent loss.
      // 空かつ期限切れの観測は、その空白期間について何も観測していない: 時刻を「今」に洗い替えてはならない。
      // さもないと次のポーリングが永続的な欠落を握りつぶしてしまう。
      expect(ch.cursor.lastPoll['test/repo']).toBe('2020-01-01T00:00:00.000Z');
      // Traffic resumes: events newer than the cursor → the loss is diagnosed.
      // 通信が再開: カーソルより新しいイベント → 欠落が診断される。
      installFakeA1({ events: pagedEvents([makeEvent({ id: 2000 })]) });
      await ch.testPollOnce();
      ch.disconnect();
      expect(
        stderr.mock.calls.some((c) =>
          String(c[0]).includes('cursor for test/repo aged out'),
        ),
      ).toBe(true);
      const files = readdirSync(join(tempDir, 'channels'), {
        recursive: true,
      }) as string[];
      const journal = files.find((f) =>
        String(f).endsWith('-channel-events.jsonl'),
      );
      const records = readFileSync(
        join(tempDir, 'channels', String(journal)),
        'utf8',
      )
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l));
      expect(records.some((r) => r.outcome === 'cursor_aged_out')).toBe(true);
      stderr.mockRestore();
    });

    // 【補足】イベントがあって完全に消化できたポーリングも lastPoll を進めること（空ウィンドウ限定にしない）。
    it('a drained poll with events advances lastPoll (R4-1 positive stamp)', async () => {
      const ch = new TestableAoneChannel(
        'test-aone',
        makeConfig(),
        makeBridge(),
      );
      ch.cursor.baselineAt = '2020-01-01T00:00:00.000Z';
      ch.cursor.repos['test/repo'] = 1000;
      const seeded = '2020-01-01T00:00:00.000Z';
      ch.cursor.lastPoll = { 'test/repo': seeded };
      await ch.connect();
      // One event, fully drained (fresh 1 <= slice 1): a complete observation
      // that must stamp. Narrowing the stamp to empty windows only reds this.
      // 1 件のイベントを完全に消化（新規 1 件 <= 配信分 1 件）: 時刻を記録すべき完全な観測である。
      // 記録を空ウィンドウの場合だけに狭めると、このテストが失敗する。
      installFakeA1({ events: pagedEvents([makeEvent({ id: 2000 })]) });
      await ch.testPollOnce();
      ch.disconnect();
      expect(Date.parse(ch.cursor.lastPoll['test/repo'])).toBeGreaterThan(
        Date.parse(seeded),
      );
    });

    // 【補足】異なる期限切れエピソード（異なる古い lastPoll）は、それぞれ別のジャーナルレコードになること。
    it('distinct aging episodes journal distinct records (R4-2)', async () => {
      const ch = new TestableAoneChannel(
        'test-aone',
        makeConfig(),
        makeBridge(),
      );
      ch.cursor.baselineAt = '2020-01-01T00:00:00.000Z';
      ch.cursor.repos['test/repo'] = 1;
      ch.cursor.lastPoll = { 'test/repo': '2020-01-01T00:00:00.000Z' };
      await ch.connect();
      let currentAll: unknown[] = [];
      const setWindow = (start: number) => {
        currentAll = Array.from({ length: 150 }, (_, i) =>
          makeEvent({
            id: start + i,
            note: {
              id: start + i,
              note: 'qwen: x',
              noteable_type: 'MergeRequest',
            },
          }),
        );
      };
      installFakeA1({
        events: (repo, page) => pagedEvents(currentAll)(repo, page),
      });
      // Episode 1: stale 2020, capped poll → record {cursor:1,...}.
      // エピソード 1: 2020 年の古い時刻、上限で打ち切られたポーリング → レコード {cursor:1,...}。
      setWindow(200);
      await ch.testPollOnce();
      // A new outage episode: a different stale instant (2021).
      // 新しい障害エピソード: 異なる古い時刻（2021 年）。
      ch.cursor.lastPoll['test/repo'] = '2021-01-01T00:00:00.000Z';
      setWindow(400);
      await ch.testPollOnce(); // episode 2021 → a second, distinct record （2021 年のエピソード → 2 件目の別レコード）
      ch.disconnect();
      const files = readdirSync(join(tempDir, 'channels'), {
        recursive: true,
      }) as string[];
      const journal = files.find((f) =>
        String(f).endsWith('-channel-events.jsonl'),
      );
      const records = readFileSync(
        join(tempDir, 'channels', String(journal)),
        'utf8',
      )
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l))
        .filter((r) => r.outcome === 'cursor_aged_out');
      // Two distinct episodes → two records (a repo-lifetime `has(repo)`
      // dedupe would collapse them to one).
      // 2 つの異なるエピソード → 2 件のレコード（リポジトリの生涯単位の `has(repo)` で重複排除すると、
      // 1 件にまとめられてしまう）。
      expect(records).toHaveLength(2);
      expect(records[0].detail.cursor).toBe(1);
      expect(records[1].detail.cursor).toBe(299);
    });

    // 【補足】配信上限は件数に対して単調: 1000 件超だけでなく 500 件の積み残しでも 1 回 100 件で頭打ちになること。
    it('the dispatch budget is monotonic: a 500-event backlog caps at 100', async () => {
      const all = Array.from({ length: 500 }, (_, i) => {
        const id = 3000 - i;
        return makeEvent({
          id,
          note: {
            id,
            note: 'qwen: do something',
            noteable_type: 'MergeRequest',
          },
        });
      });
      installFakeA1({ events: pagedEvents(all) });
      await channel.connect();
      channel.cursor.repos['test/repo'] = 2500; // everything is newer （すべてがカーソルより新しい）
      await channel.testPollOnce();
      channel.disconnect();
      expect(channel.inboundEnvelopes).toHaveLength(100);
      expect(channel.cursor.repos['test/repo']).toBe(2600);
    });

    // 【補足】a1 のページ上限（100 ページ）を満杯で使い切ってもカーソルに届かない場合だけ例外を投げ、
    // カーソルは動かさず何も配信しないこと。
    it('throws only beyond the platform window (100 full pages)', async () => {
      const calls = installFakeA1({
        events: (_repo, page) =>
          Array.from({ length: 100 }, (_, i) =>
            makeEvent({ id: 1000000 - (page - 1) * 100 - i }),
          ),
      });
      await channel.connect();
      channel.cursor.repos['test/repo'] = 0;
      await expect(channel.testPollOnce()).rejects.toThrow(
        /exceeds the platform window/,
      );
      channel.disconnect();
      expect(channel.cursor.repos['test/repo']).toBe(0);
      expect(channel.inboundEnvelopes).toHaveLength(0);
      // Pins PLATFORM_MAX_PAGES=100 (R2-5): the walk must fetch exactly
      // pages 1..100 before throwing; a smaller ceiling changes the length.
      // PLATFORM_MAX_PAGES=100 を固定する（R2-5）: 走査は例外を投げる前にちょうど 1..100 ページを
      // 取得しなければならない。上限が小さくなると配列の長さが変わる。
      const pages = calls
        .filter((argv) => argv[0] === 'events')
        .map((argv) => Number(argv[argv.indexOf('--page') + 1]));
      expect(pages).toEqual(Array.from({ length: 100 }, (_, i) => i + 1));
    });
  });

  // 【補足】promptTemplate（Envelope.metadata に入るメタデータ文字列のテンプレート）の展開を検証する。
  // %name% 変数の置換、%% エスケープ、未知の変数の扱い、MR 詳細（タイトル・URL）の取得とキャッシュなど。
  describe('metadata template', () => {
    // 【補足】%% は % 1 文字に、未知の変数（%unknown%）はそのまま残すこと。
    it('renders %% escapes and unknown variables verbatim', async () => {
      installFakeA1({
        events: pagedEvents([makeEvent({ id: 1001 })]),
      });
      const ch = new TestableAoneChannel(
        'test-aone',
        makeConfig({ promptTemplate: '100%% %repo% %unknown%' }),
        makeBridge(),
      );
      await ch.connect();
      await ch.testPollOnce(); // baseline （基準点を取る）
      installFakeA1({ events: pagedEvents([makeEvent({ id: 1002 })]) });
      await ch.testPollOnce();
      ch.disconnect();
      expect(ch.inboundEnvelopes[0]!.metadata).toBe('100% test/repo %unknown%');
    });

    // 【補足】%title% / %url% を使うテンプレートでは MR 詳細を a1 repo mr view で取得するが、同じ MR の
    // 複数イベントがあっても 1 回のポーリング中は 1 回しか取得しない（キャッシュ）こと。
    it('fetches the MR view once per MR per poll for %title%/%url%', async () => {
      installFakeA1({ events: pagedEvents([makeEvent({ id: 1000 })]) });
      const ch = new TestableAoneChannel(
        'test-aone',
        makeConfig({ promptTemplate: '%title% | %url%' }),
        makeBridge(),
      );
      await ch.connect();
      await ch.testPollOnce(); // baseline at 1000 （基準点を 1000 に設定）
      const calls = installFakeA1({
        events: pagedEvents([
          makeEvent({ id: 1002 }),
          makeEvent({
            id: 1001,
            note: {
              id: 4999,
              note: 'qwen: earlier',
              noteable_type: 'MergeRequest',
            },
          }),
        ]),
      });
      await ch.testPollOnce(); // both events dispatch, same MR （両イベントとも配信、同じ MR）
      ch.disconnect();
      const views = calls.filter(
        (argv) => argv[0] === 'repo' && argv[2] === 'view',
      );
      expect(views).toHaveLength(1);
      expect(ch.inboundEnvelopes[0]!.metadata).toBe(
        'Stub MR title | https://code.alibaba-inc.com/test/repo/codereview/30825167',
      );
    });

    // 【補足】MR 詳細の取得失敗も「失敗した」ことをキャッシュ（ネガティブキャッシュ）し、イベントごとに再試行
    // しないこと。その場合 %title% / %url% は空文字になり、配信自体は行われる。
    it('a failing view is negatively cached: one call per MR per poll, not per event', async () => {
      const stderr = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);
      installFakeA1({
        events: pagedEvents([makeEvent({ id: 1000 })]),
      });
      const ch = new TestableAoneChannel(
        'test-aone',
        makeConfig({ promptTemplate: 't=%title% u=%url%' }),
        makeBridge(),
      );
      await ch.connect();
      await ch.testPollOnce(); // baseline at 1000 （基準点を 1000 に設定）
      const calls = installFakeA1({
        events: pagedEvents([makeEvent({ id: 1002 }), makeEvent({ id: 1001 })]),
        view: () => {
          throw { code: 1, stdout: '', stderr: 'view forbidden' };
        },
      });
      await ch.testPollOnce(); // two events, same MR, view fails （2 イベント、同じ MR、view は失敗）
      ch.disconnect();
      stderr.mockRestore();
      const views = calls.filter(
        (argv) => argv[0] === 'repo' && argv[2] === 'view',
      );
      expect(views).toHaveLength(1);
      expect(ch.inboundEnvelopes).toHaveLength(2);
      expect(ch.inboundEnvelopes[0]!.metadata).toBe('t= u=');
      expect(ch.inboundEnvelopes[1]!.metadata).toBe('t= u=');
    });

    // 【補足】空文字・空白のみの promptTemplate は既定テンプレートにフォールバックすること（プラグイン記述子の契約）。
    it('an empty promptTemplate falls back to the default (descriptor contract)', async () => {
      installFakeA1({ events: pagedEvents([makeEvent({ id: 1000 })]) });
      const ch = new TestableAoneChannel(
        'test-aone',
        makeConfig({ promptTemplate: '' }),
        makeBridge(),
      );
      await ch.connect();
      await ch.testPollOnce(); // baseline （基準点を取る）
      installFakeA1({ events: pagedEvents([makeEvent({ id: 1001 })]) });
      await ch.testPollOnce();
      ch.disconnect();
      expect(ch.inboundEnvelopes[0]!.metadata).toBe(
        'Aone CR test/repo !30825167 (iid 1736615) | author: alice | comment: 5000',
      );
    });

    it('a whitespace-only promptTemplate also falls back (R2-2)', async () => {
      installFakeA1({ events: pagedEvents([makeEvent({ id: 1000 })]) });
      const ch = new TestableAoneChannel(
        'test-aone',
        makeConfig({ promptTemplate: '   ' }),
        makeBridge(),
      );
      await ch.connect();
      await ch.testPollOnce(); // baseline （基準点を取る）
      installFakeA1({ events: pagedEvents([makeEvent({ id: 1001 })]) });
      await ch.testPollOnce();
      ch.disconnect();
      expect(ch.inboundEnvelopes[0]!.metadata).toBe(
        'Aone CR test/repo !30825167 (iid 1736615) | author: alice | comment: 5000',
      );
    });

    // 【補足】ネガティブキャッシュはポーリング単位で、次のポーリングでは再試行すること（一時的な失敗が永続化しない）。
    it('the negative view cache is per-poll: a later poll retries (R2-6)', async () => {
      installFakeA1({ events: pagedEvents([makeEvent({ id: 1000 })]) });
      const ch = new TestableAoneChannel(
        'test-aone',
        makeConfig({ promptTemplate: 't=%title%' }),
        makeBridge(),
      );
      await ch.connect();
      await ch.testPollOnce(); // baseline at 1000 （基準点を 1000 に設定）
      // Poll 1: view fails → negative cache, empty title.
      // 1 回目のポーリング: view が失敗 → ネガティブキャッシュ、タイトルは空。
      const calls1 = installFakeA1({
        events: pagedEvents([makeEvent({ id: 1001 })]),
        view: () => {
          throw { code: 1, stdout: '', stderr: 'transient' };
        },
      });
      await ch.testPollOnce();
      // Poll 2: view succeeds → the negative entry must be gone.
      // 2 回目のポーリング: view が成功 → ネガティブエントリは消えていなければならない。
      const calls2 = installFakeA1({
        events: pagedEvents([makeEvent({ id: 1002 })]),
      });
      await ch.testPollOnce();
      ch.disconnect();
      expect(
        calls1.filter((a) => a[0] === 'repo' && a[2] === 'view'),
      ).toHaveLength(1);
      expect(
        calls2.filter((a) => a[0] === 'repo' && a[2] === 'view'),
      ).toHaveLength(1);
      expect(ch.inboundEnvelopes[0]!.metadata).toBe('t=');
      expect(ch.inboundEnvelopes[1]!.metadata).toBe('t=Stub MR title');
    });
  });

  // 【補足】送信側: エージェントの返信を MR コメントとして投稿する sendThreadMessage() の検証。
  // threadId 'mr:<数値>' から MR ID を取り出し、a1 repo mr comment create に渡す。書き込みは決してリトライしない。
  describe('outbound', () => {
    // 【補足】返信は正確な argv で 1 回だけ投稿されること。本文は -m の引数として渡り、execFile 経由なので
    // シェル解釈されない。
    it('posts the reply with repo/mr/message argv, exactly once', async () => {
      const calls = installFakeA1();
      await channel.connect();
      await channel.testSendThreadMessage(
        'test/repo',
        'mr:30825167',
        'the reply',
      );
      channel.disconnect();
      const creates = calls.filter(
        (argv) => argv[0] === 'repo' && argv[3] === 'create',
      );
      expect(creates).toHaveLength(1);
      expect(creates[0]).toEqual([
        'repo',
        'mr',
        'comment',
        'create',
        '--repo',
        'test/repo',
        '--mr',
        '30825167',
        '-m',
        'the reply',
        '--no-update-check',
        '--format',
        'json',
      ]);
    });

    // 【補足】投稿失敗はリトライせず（二重投稿防止）、そのまま呼び出し元に例外を伝えること。
    it('propagates a failed create without retrying', async () => {
      const calls = installFakeA1({
        createError: { code: 1, stdout: '', stderr: 'refused' },
      });
      await channel.connect();
      await expect(
        channel.testSendThreadMessage('test/repo', 'mr:1', 'x'),
      ).rejects.toThrow('refused');
      channel.disconnect();
      expect(
        calls.filter((argv) => argv[0] === 'repo' && argv[3] === 'create'),
      ).toHaveLength(1);
    });

    // 【補足】threadId が無い・'mr:' 形式でない・数字以外を含む場合は投稿前に拒否すること。
    it('rejects a missing or malformed threadId', async () => {
      await channel.connect();
      await expect(
        channel.testSendThreadMessage('test/repo', undefined, 'x'),
      ).rejects.toThrow(/threadId/);
      await expect(
        channel.testSendThreadMessage('test/repo', 'issue:42', 'x'),
      ).rejects.toThrow(/threadId/);
      // Pins the numeric-only defensive check (verify-round survivor M11:
      // widening the regex to mr:(.*) must not let a non-numeric id through).
      // 数字のみを許す防御的チェックを固定する（検証ラウンドで残った指摘 M11: 正規表現を mr:(.*) に
      // 広げても、数字以外の ID を通してはならない）。
      await expect(
        channel.testSendThreadMessage('test/repo', 'mr:abc', 'x'),
      ).rejects.toThrow(/threadId/);
      await expect(
        channel.testSendThreadMessage('test/repo', 'mr:12x', 'x'),
      ).rejects.toThrow(/threadId/);
      channel.disconnect();
    });

    // 【補足】スレッド（MR）指定の無い sendMessage は対応しておらず、sendThreadMessage を使うよう例外を投げること。
    it('sendMessage without a thread throws', async () => {
      await expect(channel.sendMessage('test/repo', 'x')).rejects.toThrow(
        /sendThreadMessage/,
      );
    });
  });

  // 【補足】validateAoneConfig()（設定画面等から呼ばれる設定検証。問題が無ければ undefined、あればエラー文字列）の検証。
  // リポジトリパスは group/project 形式（入れ子のグループも可、先頭スラッシュ不可）であること。
  describe('validateAoneConfig', () => {
    it('accepts a valid config', () => {
      expect(
        validateAoneConfig(
          { repos: ['g/p'], triggerPrefixes: ['qwen:'] },
          'aone',
        ),
      ).toBeUndefined();
    });

    it('accepts nested group paths', () => {
      expect(
        validateAoneConfig(
          { repos: ['group/sub/project'], triggerPrefixes: ['go'] },
          'aone',
        ),
      ).toBeUndefined();
    });

    it('rejects malformed repo paths', () => {
      expect(
        validateAoneConfig(
          { repos: ['no-slash'], triggerPrefixes: ['go'] },
          'aone',
        ),
      ).toMatch(/group\/project/);
      expect(
        validateAoneConfig(
          { repos: ['/leading/slash'], triggerPrefixes: ['go'] },
          'aone',
        ),
      ).toMatch(/group\/project/);
    });

    it('rejects a non-string promptTemplate', () => {
      expect(
        validateAoneConfig(
          { repos: ['g/p'], triggerPrefixes: ['go'], promptTemplate: 1 },
          'aone',
        ),
      ).toMatch(/promptTemplate/);
    });
  });
});
