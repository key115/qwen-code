// 【補足】このファイルの役割: PollingChannelBase（Webhook ではなく定期ポーリングで外部サービスを監視するチャネルの
// 抽象基底クラス）の単体テスト。GitHub / GitLab / Aone / DWS の各アダプタ（packages/channels/*/src/*Adapter.ts 等）が
// これを継承し、pollOnce() だけを実装する。基底クラスは次を担う:
//   1. ポーリングループ（startPollLoop / stopPollLoop、AbortController による中断可能な sleep）
//   2. エラー時の指数バックオフ（2 秒から倍々、最大 30 秒）と stderr へのサニタイズ済みログ
//   3. カーソル（どこまで処理したかの位置）のディスク永続化: <qwen-home>/channels/<workspace-scope>/ に
//      一時ファイル＋rename で原子的に書き、権限は 0o700/0o600。旧グローバル配置のカーソルは読み取り専用で引き継ぐ。
//   4. ポーリング結果をチャネルイベントジャーナル（channel-events.ts）に記録
// ここでは最小実装のサブクラス TestPoller を作り、これらの振る舞いを検証する。
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import * as nodeFs from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { PollingChannelBase } from './PollingChannelBase.js';
import { channelEventFilePath } from './channel-events.js';
import { getWorkspaceScopeDirName } from './paths.js';
import type { ChannelAgentBridge } from './ChannelAgentBridge.js';
import type { ChannelConfig } from './types.js';

// 【補足】このテストファイル全体で使う一時的な Qwen ホーム。下の vi.mock で getGlobalQwenDir() がここを返すようにする。
const testHome = mkdtempSync(join(tmpdir(), 'poll-test-'));

// The mock namespace (unlike the raw ESM builtin) is configurable, so a test
// can spyOn chmodSync to inject a permission fault and restore it afterwards.
//
// 日本語
// モック化した名前空間は（素の ESM 組み込みモジュールと違って）再定義可能なので、テストから
// chmodSync を spyOn して権限エラーを注入し、後で元に戻せる。
// 【補足】ESM の名前空間オブジェクトは読み取り専用で vi.spyOn できないため、実体をそのまま返すモックで包んでいる。
// vi.mock はファイル先頭へ巻き上げ（hoist）られ、import より前に適用される。
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual };
});

// 【補足】paths.js のうち getGlobalQwenDir だけを差し替え、カーソルやイベントの書き込み先を testHome に閉じ込める。
// 他の関数（getWorkspaceScopeDirName など）は本物を使う。
vi.mock('./paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./paths.js')>();
  return { ...actual, getGlobalQwenDir: () => testHome };
});

afterAll(() => {
  rmSync(testHome, { recursive: true, force: true });
});

// 【補足】テスト用カーソルの型。PollingChannelBase<Cursor> のジェネリクス型引数に渡す
// （Java のジェネリクスと同様、アダプタごとにカーソルの形を自由に決められる）。
interface TestCursor {
  ts: string;
  count: number;
}

// 【補足】最小限のチャネル設定。cwd: '/tmp' がワークスペーススコープの算出に使われる。
function makeConfig(): ChannelConfig {
  return {
    type: 'test',
    token: 'x',
    senderPolicy: 'open',
    allowedUsers: [],
    sessionScope: 'user',
    cwd: '/tmp',
    groupPolicy: 'open',
    dmPolicy: 'open',
    groups: { '*': {} },
  };
}

// 【補足】エージェントとの橋渡し（ChannelAgentBridge）のモック。このテストではエージェントに問い合わせないため中身はダミー。
function makeBridge(): ChannelAgentBridge {
  return {
    newSession: vi.fn().mockResolvedValue('s1'),
    loadSession: vi.fn(),
    prompt: vi.fn().mockResolvedValue('ok'),
    cancelSession: vi.fn(),
    on: vi.fn(),
    off: vi.fn(),
    emit: vi.fn(),
  } as unknown as ChannelAgentBridge;
}

// 【補足】テスト用の最小サブクラス。pollOnce() が呼ばれた回数を数え、shouldThrow が true なら例外を投げる。
// pollInterval を 10ms に上書きしてループを高速に回し、protected な saveCursor() を save() として公開する。
class TestPoller extends PollingChannelBase<TestCursor> {
  pollCount = 0;
  shouldThrow = false;
  errorMessage = 'poll failed';

  protected createInitialCursor(): TestCursor {
    return { ts: '2026-01-01T00:00:00.000Z', count: 0 };
  }

  protected get pollInterval(): number {
    return 10;
  }

  protected async pollOnce(): Promise<void> {
    this.pollCount++;
    if (this.shouldThrow) throw new Error(this.errorMessage);
    this.cursor.count++;
    this.cursor.ts = new Date().toISOString();
  }

  async connect(): Promise<void> {
    this.startPollLoop();
  }

  disconnect(): void {
    this.stopPollLoop();
  }

  async sendMessage(): Promise<void> {}

  save(): void {
    this.saveCursor();
  }
}

// 【補足】以下は実装（PollingChannelBase.cursorPath / legacyCursorPath / cursorFileName）と同じ規則で
// 期待されるファイルパスをテスト側で組み立てるヘルパー。
// カーソルファイル名は「英数字・_・- 以外を _ に置換した名前」＋「名前の SHA-256 先頭 16 桁」＋ 固定サフィックス。
// 【補足】実装は置換後の名前を 200 文字で切り詰めるが、このヘルパーは切り詰めない（短い名前でしか使わないため差は出ない）。
function scopeDir(cwd = '/tmp'): string {
  return join(testHome, 'channels', getWorkspaceScopeDirName(cwd));
}

function cursorFileName(name: string): string {
  const encoded = name.replace(/[^a-zA-Z0-9_-]/g, '_');
  const hash = createHash('sha256').update(name).digest('hex').slice(0, 16);
  return `${encoded}-${hash}-poll-cursor.json`;
}

function cursorFile(name: string, cwd = '/tmp'): string {
  return join(scopeDir(cwd), cursorFileName(name));
}

function legacyCursorFile(name: string): string {
  return join(testHome, 'channels', cursorFileName(name));
}

describe('PollingChannelBase', () => {
  // 【補足】各テストの前に既定ワークスペース（/tmp）のスコープディレクトリを用意しておく。
  beforeEach(() => {
    mkdirSync(scopeDir(), { recursive: true });
  });

  // 【補足】カーソルファイルが無ければ createInitialCursor() の値で始まることを検証。
  it('initializes with default cursor when no file exists', () => {
    const poller = new TestPoller('fresh', makeConfig(), makeBridge());
    expect(poller.cursor).toEqual({ ts: '2026-01-01T00:00:00.000Z', count: 0 });
  });

  // 【補足】保存済みカーソルがあればコンストラクタで読み込み、再起動後も続きから処理できることを検証。
  it('loads cursor from disk', () => {
    writeFileSync(
      cursorFile('saved'),
      JSON.stringify({ ts: '2026-06-01T00:00:00.000Z', count: 5 }),
      'utf-8',
    );
    const poller = new TestPoller('saved', makeConfig(), makeBridge());
    expect(poller.cursor).toEqual({ ts: '2026-06-01T00:00:00.000Z', count: 5 });
  });

  // 【補足】JSON として壊れたカーソルファイルは無視して初期カーソルから始めることを検証（起動不能にしない）。
  it('falls back to initial cursor on corrupt file', () => {
    writeFileSync(cursorFile('corrupt'), 'not json{{{', 'utf-8');
    const poller = new TestPoller('corrupt', makeConfig(), makeBridge());
    expect(poller.cursor).toEqual({ ts: '2026-01-01T00:00:00.000Z', count: 0 });
  });

  // 【補足】同じチャネル名でも cwd（ワークスペース）が違えば別ファイルにカーソルが保存され、
  // 互いに上書きしないことを検証。
  it('keeps one cursor per workspace for channels sharing a name', () => {
    const a = new TestPoller(
      'shared',
      { ...makeConfig(), cwd: '/tmp/ws-a' },
      makeBridge(),
    );
    const b = new TestPoller(
      'shared',
      { ...makeConfig(), cwd: '/tmp/ws-b' },
      makeBridge(),
    );
    a.cursor = { ts: '2026-07-01T00:00:00.000Z', count: 1 };
    b.cursor = { ts: '2026-07-02T00:00:00.000Z', count: 2 };
    a.save();
    b.save();
    expect(cursorFile('shared', '/tmp/ws-a')).not.toBe(
      cursorFile('shared', '/tmp/ws-b'),
    );
    expect(
      new TestPoller(
        'shared',
        { ...makeConfig(), cwd: '/tmp/ws-a' },
        makeBridge(),
      ).cursor.count,
    ).toBe(1);
    expect(
      new TestPoller(
        'shared',
        { ...makeConfig(), cwd: '/tmp/ws-b' },
        makeBridge(),
      ).cursor.count,
    ).toBe(2);
  });

  // 【補足】アップグレード時の引き継ぎ: スコープ側が無ければ旧グローバル配置のカーソルを読み、
  // 保存はスコープ側にだけ行い、旧ファイルは変更しない（他のワークスペースや旧バージョンが読むため）ことを検証。
  it('reads a legacy global cursor until the scoped file exists', () => {
    writeFileSync(
      legacyCursorFile('upgraded'),
      JSON.stringify({ ts: '2026-06-01T00:00:00.000Z', count: 5 }),
      'utf-8',
    );
    const poller = new TestPoller('upgraded', makeConfig(), makeBridge());
    expect(poller.cursor.count).toBe(5);
    poller.cursor.count = 6;
    poller.save();
    expect(
      JSON.parse(readFileSync(cursorFile('upgraded'), 'utf-8')).count,
    ).toBe(6);
    expect(
      JSON.parse(readFileSync(legacyCursorFile('upgraded'), 'utf-8')).count,
    ).toBe(5);
    expect(
      new TestPoller('upgraded', makeConfig(), makeBridge()).cursor.count,
    ).toBe(6);
  });

  // 【補足】両方ある場合はスコープ側のカーソルが優先されることを検証。
  it('prefers the scoped cursor over a legacy one', () => {
    writeFileSync(
      legacyCursorFile('both'),
      JSON.stringify({ ts: '2026-06-01T00:00:00.000Z', count: 1 }),
      'utf-8',
    );
    writeFileSync(
      cursorFile('both'),
      JSON.stringify({ ts: '2026-06-02T00:00:00.000Z', count: 2 }),
      'utf-8',
    );
    const poller = new TestPoller('both', makeConfig(), makeBridge());
    expect(poller.cursor.count).toBe(2);
  });

  // 【補足】スコープ側ファイルが「存在するが空」なら旧カーソルへはフォールバックせず初期カーソルを使うことを検証。
  // 旧へのフォールバックはファイルが存在しない（ENOENT）場合だけ。古い位置に巻き戻って重複処理するのを防ぐ。
  it('does not fall back to a legacy cursor when the scoped file is empty', () => {
    writeFileSync(
      legacyCursorFile('empty-scoped'),
      JSON.stringify({ ts: '2026-06-01T00:00:00.000Z', count: 9 }),
      'utf-8',
    );
    writeFileSync(cursorFile('empty-scoped'), '', 'utf-8');
    const poller = new TestPoller('empty-scoped', makeConfig(), makeBridge());
    expect(poller.cursor).toEqual({ ts: '2026-01-01T00:00:00.000Z', count: 0 });
  });

  // 【補足】スコープ側ファイルが破損している場合も同様に旧カーソルへフォールバックしないことを検証。
  it('does not fall back to a legacy cursor when the scoped file is corrupt', () => {
    writeFileSync(
      legacyCursorFile('corrupt-scoped'),
      JSON.stringify({ ts: '2026-06-01T00:00:00.000Z', count: 9 }),
      'utf-8',
    );
    writeFileSync(cursorFile('corrupt-scoped'), 'not json{{{', 'utf-8');
    const poller = new TestPoller('corrupt-scoped', makeConfig(), makeBridge());
    expect(poller.cursor).toEqual({ ts: '2026-01-01T00:00:00.000Z', count: 0 });
  });

  // 【補足】カーソル保存時、ディレクトリを 0o700・ファイルを 0o600（所有者のみ読み書き）にすることを検証。
  // 古いビルドが 0o755 で作ったディレクトリも締め直す。Windows は Unix 権限が無いので it.skipIf でスキップする。
  it.skipIf(process.platform === 'win32')(
    'writes the cursor with private permissions',
    () => {
      const poller = new TestPoller(
        'modes',
        { ...makeConfig(), cwd: '/tmp/ws-modes' },
        makeBridge(),
      );
      const file = cursorFile('modes', '/tmp/ws-modes');
      // A scope directory left at 0o755 by an older build must be tightened.
      // 古いビルドが 0o755 のまま残したスコープディレクトリは締め直されなければならない。
      mkdirSync(dirname(file), { recursive: true });
      chmodSync(dirname(file), 0o755);
      poller.save();
      expect(statSync(dirname(file)).mode & 0o777).toBe(0o700);
      expect(statSync(file).mode & 0o777).toBe(0o600);
    },
  );

  // 【補足】一時ファイルへの chmodSync が EPERM で失敗しても（Unix 権限の無いマウント等）、
  // rename によってカーソルは正しく保存されることを検証。spy で .tmp への chmod だけに例外を注入している。
  it.skipIf(process.platform === 'win32')(
    'still publishes the cursor when the temp file mode cannot be tightened',
    () => {
      const poller = new TestPoller(
        'chmod-denied',
        { ...makeConfig(), cwd: '/tmp/ws-chmod-denied' },
        makeBridge(),
      );
      poller.cursor = { ts: '2026-07-03T00:00:00.000Z', count: 3 };
      let faults = 0;
      const realChmod = nodeFs.chmodSync;
      const spy = vi
        .spyOn(nodeFs, 'chmodSync')
        .mockImplementation((p, mode) => {
          if (String(p).endsWith('.tmp')) {
            faults++;
            const err = new Error('EPERM: operation not permitted');
            (err as NodeJS.ErrnoException).code = 'EPERM';
            throw err;
          }
          realChmod(p, mode);
        });
      try {
        poller.save();
      } finally {
        spy.mockRestore();
      }
      // A renamed temp file or a chmod call the spy cannot see would take the
      // success path and still publish the cursor, hiding a reverted guard.
      //
      // 日本語
      // 一時ファイル名が変わったり、spy から見えない chmod 呼び出しだったりすると成功経路を通っても
      // カーソルは保存されてしまい、ガード（try/catch）が外されたことを見逃す。だから故障が実際に注入されたか（faults > 0）も確認する。
      expect(faults).toBeGreaterThan(0);
      expect(
        JSON.parse(
          readFileSync(
            cursorFile('chmod-denied', '/tmp/ws-chmod-denied'),
            'utf-8',
          ),
        ),
      ).toEqual({ ts: '2026-07-03T00:00:00.000Z', count: 3 });
    },
  );

  // 【補足】前回の残骸として 0o644 の .tmp が既にある場合、writeFileSync の mode 指定は新規作成時にしか効かないため、
  // 明示的な chmodSync で 0o600 に締めてから rename していることを検証。
  it.skipIf(process.platform === 'win32')(
    'tightens a pre-existing temp file before it becomes the cursor',
    () => {
      const poller = new TestPoller(
        'stale-tmp',
        { ...makeConfig(), cwd: '/tmp/ws-stale-tmp' },
        makeBridge(),
      );
      const file = cursorFile('stale-tmp', '/tmp/ws-stale-tmp');
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(`${file}.tmp`, 'stale', { encoding: 'utf-8', mode: 0o644 });
      poller.save();
      expect(statSync(file).mode & 0o777).toBe(0o600);
    },
  );

  // 【補足】saveCursor() がカーソルを JSON としてディスクに書くことを検証。
  // protected メソッドを呼ぶため `as unknown as { saveCursor: () => void }` で型を緩めている。
  it('saveCursor persists JSON to disk', () => {
    const poller = new TestPoller('persist', makeConfig(), makeBridge());
    poller.cursor = { ts: '2026-07-01T00:00:00.000Z', count: 42 };
    (poller as unknown as { saveCursor: () => void }).saveCursor();
    const raw = readFileSync(cursorFile('persist'), 'utf-8');
    expect(JSON.parse(raw)).toEqual({
      ts: '2026-07-01T00:00:00.000Z',
      count: 42,
    });
  });

  // 【補足】ループ開始後に pollOnce() が少なくとも 1 回呼ばれることを検証。
  // vi.waitFor はコールバックの expect が通るまで繰り返し待つユーティリティ（非同期ループの完了待ち）。
  it('poll loop calls pollOnce and saves cursor', async () => {
    const poller = new TestPoller('loop', makeConfig(), makeBridge());
    poller.connect();
    await vi.waitFor(() => {
      expect(poller.pollCount).toBeGreaterThanOrEqual(1);
    });
    poller.disconnect();
    expect(poller.cursor.count).toBeGreaterThanOrEqual(1);
  });

  // 【補足】stopPollLoop() 後は AbortController により sleep が中断されてループが終わり、
  // 50ms 待っても pollOnce() がもう呼ばれないことを検証。
  it('stopPollLoop stops the loop', async () => {
    const poller = new TestPoller('stop', makeConfig(), makeBridge());
    poller.connect();
    await vi.waitFor(() => {
      expect(poller.pollCount).toBeGreaterThanOrEqual(1);
    });
    poller.disconnect();
    const countAtStop = poller.pollCount;
    await new Promise((r) => setTimeout(r, 50));
    expect(poller.pollCount).toBe(countAtStop);
  });

  // 【補足】pollOnce() が失敗するとループは止まらず、"backing off" を含むログを出してバックオフ待機に入ることを検証。
  it('backs off on poll error', async () => {
    const poller = new TestPoller('backoff', makeConfig(), makeBridge());
    poller.shouldThrow = true;
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    poller.connect();
    await vi.waitFor(() => {
      expect(stderrSpy).toHaveBeenCalledWith(
        expect.stringContaining('backing off'),
      );
    });
    poller.disconnect();
    stderrSpy.mockRestore();
  });

  // 【補足】エラーメッセージに含まれる行区切り（U+2028 等）や ANSI エスケープ（\u001b）がそのままログに出ると、
  // 偽のログ行を捏造（log-line forgery）できてしまう。sanitizeLogText により除去され、
  // ログが末尾の改行 1 つだけの 1 行に収まることを検証（R12-F3 はレビュー指摘の識別子と思われる【推測】）。
  it('sanitizes the poll-error diagnostic against log-line forgery (R12-F3)', async () => {
    const poller = new TestPoller('sanitize', makeConfig(), makeBridge());
    poller.shouldThrow = true;
    // A terminal poll error reaches the runLoop catch raw; an upstream/proxy
    // error body can carry separators/ANSI that forge extra log lines.
    //
    // 日本語
    // 最終的なポーリングエラーは加工されずに runLoop の catch に届く。上流サービスやプロキシのエラー本文には
    // 区切り文字や ANSI シーケンスが含まれうり、それが余分なログ行を捏造しうる。
    poller.errorMessage =
      'upstream boom\u2028[Channel:sanitize] preflight rejected reason=sender_denied\u001b[31mX';
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    poller.connect();
    await vi.waitFor(() => {
      expect(stderrSpy).toHaveBeenCalledWith(
        expect.stringContaining('backing off'),
      );
    });
    poller.disconnect();
    const line =
      stderrSpy.mock.calls
        .map((call) => String(call[0]))
        .find((s) => s.includes('poll error')) ?? '';
    stderrSpy.mockRestore();
    expect(line).toContain('upstream boom');
    // eslint-disable-next-line no-control-regex
    expect(line).not.toMatch(/[\u2028\u2029\u0085\u001b]/);
    expect(line.endsWith('\n')).toBe(true);
    expect(line.slice(0, -1)).not.toContain('\n');
  });

  // 【補足】設定の pollInterval が基底クラスの getter で使われることを検証。TestPoller は getter を上書きしているため、
  // Object.getOwnPropertyDescriptor で基底クラス（prototype）の getter 本体を取り出し、call(poller) で直接呼んでいる。
  it('uses configured pollInterval from config', () => {
    const poller = new TestPoller(
      'interval',
      { ...makeConfig(), pollInterval: 30_000 },
      makeBridge(),
    );
    const base = Object.getOwnPropertyDescriptor(
      PollingChannelBase.prototype,
      'pollInterval',
    )!.get!;
    expect(base.call(poller)).toBe(30_000);
  });

  // 【補足】未設定時の既定ポーリング間隔が 60 秒であることを検証（同じく基底クラスの getter を直接呼ぶ）。
  it('defaults to 60000 when pollInterval not configured', () => {
    const poller = new TestPoller(
      'default-interval',
      makeConfig(),
      makeBridge(),
    );
    const base = Object.getOwnPropertyDescriptor(
      PollingChannelBase.prototype,
      'pollInterval',
    )!.get!;
    expect(base.call(poller)).toBe(60_000);
  });

  // 【補足】300 文字のチャネル名でもカーソルファイル名がファイルシステムの上限（一般に 255 バイト）以内に収まることを検証。
  // 実装は名前部分を 200 文字に切り詰め、一意性はハッシュで担保する。
  it('keeps cursor filename within filesystem limits for long names', () => {
    const longName = 'a'.repeat(300);
    const poller = new TestPoller(longName, makeConfig(), makeBridge());
    poller.saveCursor();
    const expectedHash = createHash('sha256')
      .update(longName)
      .digest('hex')
      .slice(0, 16);
    const files = readdirSync(scopeDir());
    const cursorFile = files.find((f: string) => f.includes(expectedHash));
    expect(cursorFile).toBeDefined();
    expect(cursorFile!.length).toBeLessThanOrEqual(255);
  });

  // 【補足】先頭 250 文字が同じ長い名前同士でも、切り詰め後に衝突せず別ファイルになる（ハッシュが異なる）ことを検証。
  it('produces distinct cursor files for names sharing a long prefix', () => {
    const prefix = 'x'.repeat(250);
    const p1 = new TestPoller(`${prefix}-alpha`, makeConfig(), makeBridge());
    const p2 = new TestPoller(`${prefix}-beta`, makeConfig(), makeBridge());
    p1.saveCursor();
    p2.saveCursor();
    const files = readdirSync(scopeDir()).filter((f: string) =>
      f.endsWith('-poll-cursor.json'),
    );
    const h1 = createHash('sha256')
      .update(`${prefix}-alpha`)
      .digest('hex')
      .slice(0, 16);
    const h2 = createHash('sha256')
      .update(`${prefix}-beta`)
      .digest('hex')
      .slice(0, 16);
    expect(files.some((f: string) => f.includes(h1))).toBe(true);
    expect(files.some((f: string) => f.includes(h2))).toBe(true);
  });

  // 【補足】setPollEventDetail() で付けた付加情報（通知件数など）が、同じポーリング回のイベントとして
  // ジャーナルに記録される（前回分とずれない）ことを検証。偽タイマー（vi.useFakeTimers）で 3 回分のループを決定的に進め、
  // channel-events のジャーナル（JSON Lines 形式）から type: 'poll' のイベントを読み出して 7, 2, 11 の順を確認する。
  it('records the detail produced by the same poll, not the previous one', async () => {
    class DetailPoller extends PollingChannelBase<TestCursor> {
      private readonly counts = [7, 2, 11];
      private index = 0;

      protected createInitialCursor(): TestCursor {
        return { ts: '2026-01-01T00:00:00.000Z', count: 0 };
      }

      protected get pollInterval(): number {
        return 1;
      }

      protected async pollOnce(): Promise<void> {
        this.setPollEventDetail({
          notifications: this.counts[this.index++]!,
        });
      }

      async connect(): Promise<void> {
        this.startPollLoop();
      }

      disconnect(): void {
        this.stopPollLoop();
      }

      async sendMessage(): Promise<void> {}
    }

    vi.useFakeTimers();
    const poller = new DetailPoller(
      'detail-poller',
      makeConfig(),
      makeBridge(),
    );
    try {
      poller.connect();
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(1);
      await vi.advanceTimersByTimeAsync(1);
      poller.disconnect();
    } finally {
      vi.useRealTimers();
    }

    const journal = readFileSync(
      channelEventFilePath('detail-poller', '/tmp'),
      'utf-8',
    )
      .split('\n')
      .filter((line) => line.length > 0)
      .map(
        (line) =>
          JSON.parse(line) as {
            type: string;
            detail?: { notifications?: number };
          },
      )
      .filter((event) => event.type === 'poll');

    expect(journal.map((event) => event.detail?.notifications)).toEqual([
      7, 2, 11,
    ]);
  });
});
