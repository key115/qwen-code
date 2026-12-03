/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: daemon-logger.ts（`qwen serve` デーモン専用ロガー）のユニットテスト。
// - buildDaemonLogLine(): 1 行のログ文字列の整形（タイムスタンプ / レベル / 文脈キーの順序 / スタック）を純粋関数として検証。
// - initDaemonLogger(): 実際の一時ディレクトリにログファイルを書かせ、stderr への tee、pid/port の付与、
//   オプトアウト（QWEN_DAEMON_LOG_FILE=0 等）、ローテーション、書き込みキュー上限、
//   proper-lockfile によるリース（stable / fallback の所有権）、close() の挙動などを検証する。
// - fs を差し替えるオプション（options.fs）で appendFile 等の失敗を注入し、エラー時の劣化（degraded）動作を確認する。
// 本体の呼び出し元: packages/cli/src/serve/run-qwen-serve.ts（デーモン起動時に initDaemonLogger を呼ぶ）。
import * as os from 'node:os';
import * as path from 'node:path';
import {
  appendFileSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  existsSync,
  promises as fsPromises,
  writeFileSync,
  rmSync,
  realpathSync,
  lstatSync,
  lutimesSync,
  symlinkSync,
  utimesSync,
} from 'node:fs';
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { trace, TraceFlags, type Span } from '@opentelemetry/api';
import {
  buildDaemonLogLine,
  initDaemonLogger,
  type DaemonLogger,
} from './daemon-logger.js';

// 【補足】テスト中に作ったロガーを記録しておき、afterEach で必ず close() する（リースやファイルハンドルを残さないため）。
// TRACE_ID / SPAN_ID は OpenTelemetry のトレース ID（32 桁 16 進）/ スパン ID（16 桁）の形式に合わせたダミー値。
const openLoggers = new Set<DaemonLogger>();
const TRACE_ID = '1'.repeat(32);
const SPAN_ID = '2'.repeat(16);

// 【補足】OpenTelemetry の Span の偽物（テストダブル）を作る。ロガーが使う isRecording() と spanContext() だけを
// 実装し、`as unknown as Span` で型を合わせている（必要なメソッドだけ持つ部分モック）。
function fakeSpan({
  recording = true,
  traceId = TRACE_ID,
  spanId = SPAN_ID,
  traceFlags = TraceFlags.SAMPLED,
}: {
  recording?: boolean;
  traceId?: string;
  spanId?: string;
  traceFlags?: number;
} = {}): Span {
  return {
    isRecording: () => recording,
    spanContext: () => ({ traceId, spanId, traceFlags }),
  } as unknown as Span;
}

// 【補足】initDaemonLogger() を呼んでロガーを生成し、後片付け用の openLoggers に登録するヘルパー。
// `Parameters<typeof initDaemonLogger>[0]` は「initDaemonLogger の第 1 引数の型」を取り出す TypeScript のユーティリティ型。
async function createLogger(
  options: Parameters<typeof initDaemonLogger>[0],
): Promise<DaemonLogger> {
  const logger = await initDaemonLogger(options);
  openLoggers.add(logger);
  return logger;
}

afterEach(async () => {
  await Promise.all([...openLoggers].map((logger) => logger.close()));
  openLoggers.clear();
  vi.restoreAllMocks();
});

// 【補足】buildDaemonLogLine() は副作用のない純粋関数で、ログ 1 行の文字列を組み立てる。
// 形式: `<ISO 時刻> [<レベル>] [DAEMON] <pid/port> <固定順の文脈キー> <その他のキー（辞書順）> <メッセージ>\n`。
// now を固定した Date で渡すことで、出力を完全一致で比較できるようにしている。
describe('buildDaemonLogLine', () => {
  const FIXED = new Date('2026-05-26T03:14:15.926Z');

  it('formats INFO with no ctx', () => {
    expect(
      buildDaemonLogLine({
        level: 'INFO',
        message: 'daemon started',
        now: FIXED,
      }),
    ).toBe('2026-05-26T03:14:15.926Z [INFO] [DAEMON] daemon started\n');
  });

  // 【補足】既知の文脈キー（route → sessionId → clientId → childPid → channelId）は、渡した順序に関係なく
  // 決まった順で出力される（grep や目視で読みやすくするため）。
  it('renders ctx fields in fixed order', () => {
    const line = buildDaemonLogLine({
      level: 'ERROR',
      message: 'route failed',
      now: FIXED,
      ctx: {
        sessionId: 'sess-1',
        route: 'POST /session/:id/prompt',
        clientId: 'client-x',
        childPid: 4242,
        channelId: 'ch-9',
      },
    });
    expect(line).toBe(
      '2026-05-26T03:14:15.926Z [ERROR] [DAEMON] ' +
        'route=POST /session/:id/prompt sessionId=sess-1 clientId=client-x ' +
        'childPid=4242 channelId=ch-9 route failed\n',
    );
  });

  // 【補足】buildDaemonLogLine() 自体はアクティブなスパンを参照しない（純粋関数のまま）こと、
  // また呼び出し側が ctx に trace_id / span_id を入れても出力されない（偽装できない予約キー）ことを確認する。
  // トレース情報の付与はロガー本体（info/warn/error）の責務。
  it('stays pure in an active span and filters reserved trace keys', () => {
    const getActiveSpan = vi
      .spyOn(trace, 'getActiveSpan')
      .mockReturnValue(fakeSpan());

    expect(
      buildDaemonLogLine({
        level: 'INFO',
        message: 'request completed',
        now: FIXED,
        ctx: { trace_id: 'spoofed-trace', span_id: 'spoofed-span' },
      }),
    ).toBe('2026-05-26T03:14:15.926Z [INFO] [DAEMON] request completed\n');
    expect(getActiveSpan).not.toHaveBeenCalled();
  });

  // 【補足】既知キー以外の追加キーは、既知キーの後ろに辞書順で並ぶ（出力を決定的にするため）。
  it('appends extra ctx keys sorted lexicographically after fixed keys', () => {
    const line = buildDaemonLogLine({
      level: 'WARN',
      message: 'note',
      now: FIXED,
      ctx: { zeta: 1, alpha: 'a', sessionId: 's' },
    });
    expect(line).toBe(
      '2026-05-26T03:14:15.926Z [WARN] [DAEMON] sessionId=s alpha=a zeta=1 note\n',
    );
  });

  // 【補足】空白や = を含む値は JSON.stringify でダブルクォートされる（key=value の区切りが曖昧にならないように）。
  it('JSON.stringify-quotes values that contain spaces or =', () => {
    const line = buildDaemonLogLine({
      level: 'INFO',
      message: 'hi',
      now: FIXED,
      ctx: { weird: 'has space', eq: 'a=b' },
    });
    expect(line).toBe(
      '2026-05-26T03:14:15.926Z [INFO] [DAEMON] eq="a=b" weird="has space" hi\n',
    );
  });

  // 【補足】err を渡すと、スタックトレースが 2 スペースでインデントされた継続行として付く。
  it('appends error stack as indented continuation lines', () => {
    const err = new Error('boom');
    err.stack =
      'Error: boom\n    at fn (file.ts:1:1)\n    at main (file.ts:2:2)';
    const line = buildDaemonLogLine({
      level: 'ERROR',
      message: 'failed',
      now: FIXED,
      err,
    });
    expect(line).toBe(
      '2026-05-26T03:14:15.926Z [ERROR] [DAEMON] failed\n' +
        '  Error: boom\n' +
        '      at fn (file.ts:1:1)\n' +
        '      at main (file.ts:2:2)\n',
    );
  });

  // 【補足】stack が無いエラーは `<name>: <message>` を代わりに出す。
  it('falls back to err.message when stack missing', () => {
    const err: Error = { name: 'Plain', message: 'no stack' } as Error;
    const line = buildDaemonLogLine({
      level: 'ERROR',
      message: 'failed',
      now: FIXED,
      err,
    });
    expect(line).toBe(
      '2026-05-26T03:14:15.926Z [ERROR] [DAEMON] failed\n' +
        '  Plain: no stack\n',
    );
  });

  // 【補足】pid / port を渡すと、[DAEMON] の直後に識別情報として出力される（複数デーモンのログを区別するため）。
  it('renders pid and port identity when provided', () => {
    expect(
      buildDaemonLogLine({
        level: 'INFO',
        message: 'listening',
        now: FIXED,
        pid: 1234,
        port: 4170,
      }),
    ).toBe(
      '2026-05-26T03:14:15.926Z [INFO] [DAEMON] pid=1234 port=4170 listening\n',
    );
  });

  // 【補足】ポートが決まる前（listen 前）は pid だけが出る。
  it('renders pid alone when the port is not yet known', () => {
    expect(
      buildDaemonLogLine({
        level: 'INFO',
        message: 'starting',
        now: FIXED,
        pid: 1234,
      }),
    ).toBe('2026-05-26T03:14:15.926Z [INFO] [DAEMON] pid=1234 starting\n');
  });
});

// 【補足】ログ行に「どのデーモンが書いたか」（pid / port / runId）が正しく付くかを検証する describe。
// ポートは起動後に setPort() で後から決まるので、その前後で出力が変わることを確認する。
describe('daemon log identity attribution', () => {
  let tmp: string;
  beforeEach(() => {
    tmp = mkdtempSync(path.join(os.tmpdir(), 'daemon-log-identity-'));
  });
  afterEach(() => {
    try {
      rmSync(tmp, { recursive: true, force: true });
    } catch {
      // Lease release may lag on some platforms; OS tmp cleanup owns it.
      // 日本語: プラットフォームによってはリースの解放が遅れることがあるので、失敗しても OS の一時ファイル掃除に任せる。
    }
  });

  // 【補足】stderr への tee（同時出力）では、setPort() 前は pid のみ、後は pid+port が付く。
  // options.stderr に配列へ push する関数を渡して、stderr への出力をキャプチャしている。
  it('tees pid before the port is known and pid+port after setPort', async () => {
    const stderr: string[] = [];
    const logger = await createLogger({
      boundWorkspace: '/w',
      pid: 1,
      baseDir: tmp,
      stderr: (s) => stderr.push(s),
    });
    logger.info('before listen');
    expect(stderr.at(-1)).toContain('[DAEMON] pid=1 before listen');
    expect(stderr.at(-1)).not.toContain('port=');
    logger.setPort(4170);
    logger.info('after listen');
    expect(stderr.at(-1)).toContain('[DAEMON] pid=1 port=4170 after listen');
  });

  // 【補足】ファイルに書かれるレコードには runId（32 桁 16 進の実行 ID）も付き、raw() で書いた行にも
  // setPort() 後は port が付くことを確認する。flush() で非同期の書き込み完了を待ってからファイルを読む。
  it('file records gain port only after setPort, including raw lines', async () => {
    const logger = await createLogger({
      boundWorkspace: '/w',
      pid: 1,
      baseDir: tmp,
    });
    logger.info('before listen');
    await logger.flush();
    logger.setPort(4170);
    logger.info('after listen');
    logger.raw('raw line', 'warn');
    await logger.flush();
    const lines = readFileSync(logger.getLogPath(), 'utf8').split('\n');
    const before = lines.find((line) => line.endsWith('before listen'));
    const after = lines.find((line) => line.endsWith('after listen'));
    const raw = lines.find((line) => line.endsWith('raw line'));
    expect(before).toMatch(
      /\[INFO\] \[DAEMON\] runId=[0-9a-f]{32} pid=1 before listen\n?$/,
    );
    expect(before).not.toContain('port=');
    expect(after).toMatch(
      /\[INFO\] \[DAEMON\] runId=[0-9a-f]{32} pid=1 port=4170 after listen\n?$/,
    );
    expect(raw).toMatch(
      /\[WARN\] \[DAEMON\] runId=[0-9a-f]{32} pid=1 port=4170 raw line\n?$/,
    );
  });

  // 【補足】呼び出し側が ctx に pid / port を入れても重複キーにならない（デーモン自身の pid/port が優先）。
  // ワーカープロセスの pid は childPid として渡せば両方の出力先で読める。
  it('renders one identity key per meaning and keeps the worker pid readable as childPid', async () => {
    const stderr: string[] = [];
    const logger = await createLogger({
      boundWorkspace: '/w',
      pid: 1,
      baseDir: tmp,
      stderr: (s) => stderr.push(s),
    });
    logger.setPort(4170);
    // A stray caller `pid`/`port` must not produce a second, conflicting key;
    //
    // 日本語
    // 呼び出し側がうっかり渡した `pid`/`port` で、矛盾する 2 つ目のキーを出してはならない。
    // ワーカーの pid は childPid として運ばれ、両方の出力先（stderr とファイル）で読めるまま残る。
    // the worker pid travels as childPid and stays readable in both sinks.
    logger.info('channel worker ready', {
      pid: 4242,
      port: 9999,
      childPid: 4242,
    });
    const tee = stderr.at(-1) ?? '';
    expect(tee).toContain(
      '[DAEMON] pid=1 port=4170 childPid=4242 channel worker ready',
    );
    expect(tee.match(/pid=/g)).toHaveLength(1);
    expect(tee.match(/port=/g)).toHaveLength(1);
    await logger.flush();
    const file = readFileSync(logger.getLogPath(), 'utf8')
      .split('\n')
      .find((line) => line.endsWith('channel worker ready'));
    expect(file).toContain(
      'pid=1 port=4170 childPid=4242 channel worker ready',
    );
    expect(file?.match(/pid=/g)).toHaveLength(1);
    expect(file?.match(/port=/g)).toHaveLength(1);
  });

  // 【補足】ファイル書き込み失敗時に stderr へ出す診断メッセージ（tee を経由しない素の行）にも
  // pid / port が付くこと。options.fs で appendFile を差し替え、failAppends=true の後は EIO エラーを投げさせる。
  it('carries the daemon identity on the bare write-failure diagnostic', async () => {
    const stderr: string[] = [];
    let failAppends = false;
    const logger = await createLogger({
      boundWorkspace: '/w',
      pid: 1,
      baseDir: tmp,
      stderr: (s) => stderr.push(s),
      fs: {
        ...fsPromises,
        appendFile: async (...args) => {
          if (failAppends) {
            throw Object.assign(new Error('disk gone'), { code: 'EIO' });
          }
          return fsPromises.appendFile(...args);
        },
      },
    });
    // Let the boot record land, bind the port, then fail a runtime write so the
    // diagnostic carries the late-bound port too.
    //
    // 日本語
    // 起動レコードの書き込みを済ませ、ポートを設定してから実行時の書き込みを失敗させ、
    // 診断メッセージに後から決まったポートも付くことを確かめる。
    logger.setPort(4170);
    failAppends = true;
    logger.info('trigger a write');
    await logger.flush();
    // The write-failure line bypasses the tee; it must still be attributable
    // to this daemon in a shared sink (the line an operator greps for).
    //
    // 日本語
    // 書き込み失敗の行は tee を経由しないが、それでも共有の出力先でこのデーモンのものだと特定できなければならない
    // （運用者が grep で探すのはこの行）。
    const failure = stderr.find((line) =>
      line.includes('daemon log write failed'),
    );
    expect(failure).toBeDefined();
    expect(failure).toContain('pid=1 port=4170');
  });
});

// 【補足】環境変数 QWEN_DAEMON_LOG_FILE でファイル出力をオフにした場合（stderr-only モード）の検証。
// テスト後は環境変数を元の値に戻す。
describe('initDaemonLogger opt-out', () => {
  const originalEnv = process.env['QWEN_DAEMON_LOG_FILE'];
  afterEach(() => {
    if (originalEnv === undefined) delete process.env['QWEN_DAEMON_LOG_FILE'];
    else process.env['QWEN_DAEMON_LOG_FILE'] = originalEnv;
  });

  // 【補足】'0' / 'false' / 'off' / 'no'（大文字小文字・前後空白を無視）のどれでもオプトアウトになること。
  // そのとき getLogPath() は空文字、ディレクトリは作られず、raw() は stderr にも出ない（stderr は 3 行のみ）。
  for (const val of ['0', 'false', 'off', 'no', 'False', ' OFF ']) {
    it(`returns stderr-only logger when QWEN_DAEMON_LOG_FILE=${JSON.stringify(val)}`, async () => {
      process.env['QWEN_DAEMON_LOG_FILE'] = val;
      const stderr: string[] = [];
      const root = mkdtempSync(path.join(os.tmpdir(), 'daemon-log-optout-'));
      const baseDir = path.join(root, 'must-not-exist');
      try {
        const logger = await createLogger({
          boundWorkspace: '/tmp/ws',
          baseDir,
          stderr: (s) => stderr.push(s),
        });
        logger.info('hello');
        logger.warn('there');
        logger.error('boom');
        logger.raw('raw');
        expect(stderr).toHaveLength(3);
        expect(logger.getLogPath()).toBe('');
        expect(logger.getDaemonId()).toMatch(/^daemon:\d+$/);
        expect(logger.getStatus()).toMatchObject({
          mode: 'stderr-only',
          health: 'ok',
        });
        expect(existsSync(baseDir)).toBe(false);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }

  // 【補足】stderr-only モードでも、サンプリングされ記録中のアクティブなスパンがあれば、各行に
  // `[trace_id=… span_id=…]` が付く（OpenTelemetry のトレースとログを紐付けるため）。
  it('adds sampled recording trace context in stderr-only mode', async () => {
    process.env['QWEN_DAEMON_LOG_FILE'] = 'off';
    const getActiveSpan = vi
      .spyOn(trace, 'getActiveSpan')
      .mockReturnValue(fakeSpan());
    const stderr: string[] = [];
    const logger = await createLogger({
      boundWorkspace: '/tmp/ws',
      stderr: (line) => stderr.push(line),
    });

    logger.info('info');
    logger.warn('warn');
    logger.error('error');

    expect(getActiveSpan).toHaveBeenCalledTimes(3);
    expect(stderr).toHaveLength(3);
    for (const line of stderr) {
      expect(line).toContain(`[trace_id=${TRACE_ID} span_id=${SPAN_ID}]`);
    }
  });

  // 【補足】stderr-only モードでも pid / port の識別情報が付くこと。
  it('carries pid and port identity in stderr-only mode', async () => {
    process.env['QWEN_DAEMON_LOG_FILE'] = 'off';
    const stderr: string[] = [];
    const logger = await createLogger({
      boundWorkspace: '/tmp/ws',
      pid: 7,
      stderr: (line) => stderr.push(line),
    });
    logger.info('hello');
    expect(stderr.at(-1)).toContain('[DAEMON] pid=7 hello');
    expect(stderr.at(-1)).not.toContain('port=');
    logger.setPort(4170);
    logger.warn('there');
    expect(stderr.at(-1)).toContain('[DAEMON] pid=7 port=4170 there');
  });
});

// 【補足】ファイル出力を有効にした初期化（ディレクトリ・ファイル作成、ポリシー検証、失敗時の縮退）を検証する。
describe('initDaemonLogger file init', () => {
  let tmp: string;
  beforeEach(() => {
    tmp = mkdtempSync(path.join(os.tmpdir(), 'daemon-log-'));
  });
  afterEach(() => {
    try {
      rmSync(tmp, { recursive: true, force: true });
    } catch {
      // cleanup best-effort
      // 日本語: 後片付けはベストエフォート（失敗しても無視）。
    }
  });

  // 【補足】1 レコードの最大バイト数（maxRecordBytes）が、書き込み待ちキューの上限（maxPendingBytes）を
  // 超える設定は矛盾しているので、初期化時に例外で拒否する。
  it('rejects a pending-byte budget smaller than one capped record', async () => {
    await expect(
      initDaemonLogger({
        boundWorkspace: '/workspace/foo',
        baseDir: tmp,
        policy: { maxRecordBytes: 256, maxPendingBytes: 255 },
      }),
    ).rejects.toThrow(
      'Daemon logger maxRecordBytes must not exceed maxPendingBytes',
    );
  });

  // 【補足】正常な初期化: daemonId は `daemon:<pid>`、ログは `<baseDir>/daemon/daemon.log`（stable パス）に作られ、
  // 起動レコード（runId / pid / workspace / workspaceHash / "daemon started"）が書かれる。
  // 起動レコードにはトレース情報を付けない。POSIX ではディレクトリ・ロック・archive が 0700、ログが 0600
  // （他ユーザーから読めない権限）であることも確認する。
  it('derives daemon-scoped daemon-id and creates the stable log file', async () => {
    const getActiveSpan = vi
      .spyOn(trace, 'getActiveSpan')
      .mockReturnValue(fakeSpan());
    const logger = await createLogger({
      boundWorkspace: '/workspace/foo',
      pid: 1234,
      baseDir: tmp,
      runId: '0123456789abcdef0123456789abcdef',
    });
    expect(logger.getDaemonId()).toBe('daemon:1234');
    expect(logger.getLogPath()).toBe(path.join(tmp, 'daemon', 'daemon.log'));
    expect(existsSync(logger.getLogPath())).toBe(true);
    expect(readFileSync(logger.getLogPath(), 'utf8')).toMatch(
      /\[INFO\] \[DAEMON\] runId=0123456789abcdef0123456789abcdef pid=1234 workspace=\/workspace\/foo workspaceHash=[0-9a-f]{8} daemon started/,
    );
    expect(readFileSync(logger.getLogPath(), 'utf8')).not.toContain(
      'trace_id=',
    );
    expect(getActiveSpan).not.toHaveBeenCalled();
    if (process.platform !== 'win32') {
      expect(lstatSync(path.join(tmp, 'daemon')).mode & 0o777).toBe(0o700);
      expect(
        lstatSync(path.join(tmp, 'daemon', '.stable-writer.lock')).mode & 0o777,
      ).toBe(0o700);
      expect(lstatSync(path.join(tmp, 'daemon', 'archive')).mode & 0o777).toBe(
        0o700,
      );
      expect(lstatSync(logger.getLogPath()).mode & 0o777).toBe(0o600);
    }
    expect(logger.getStatus()).toMatchObject({ mode: 'stable', health: 'ok' });
  });

  // 【補足】ディレクトリを作れない場合（同名のファイルが邪魔している）でも例外にせず、stderr-only モードに縮退し、
  // 状態は health: 'degraded' / issues: ['init_failed'] として報告される。
  it('falls back to degraded stderr-only mode when mkdir fails', async () => {
    const stderr: string[] = [];
    // Create a file where the directory should be -> mkdir EEXIST/ENOTDIR
    // 日本語: ディレクトリがあるべき場所にファイルを作る → mkdir が EEXIST / ENOTDIR で失敗する。
    const blockingFile = path.join(tmp, 'daemon');
    writeFileSync(blockingFile, 'blocker');

    const logger = await createLogger({
      boundWorkspace: '/w',
      pid: 1,
      baseDir: tmp,
      stderr: (s) => stderr.push(s),
    });
    expect(logger.getLogPath()).toBe('');
    expect(stderr.join('\n')).toMatch(/daemon log disabled/);
    expect(() => logger.info('after')).not.toThrow();
    expect(logger.getStatus()).toMatchObject({
      mode: 'stderr-only',
      health: 'degraded',
      issues: ['init_failed'],
    });
  });
});

// 【補足】raw() は子プロセスの出力などを「そのまま」ログに追記するための API。
describe('initDaemonLogger raw', () => {
  let tmp: string;
  beforeEach(() => {
    tmp = mkdtempSync(path.join(os.tmpdir(), 'daemon-log-'));
  });
  afterEach(() => {
    try {
      rmSync(tmp, { recursive: true, force: true });
    } catch {
      // cleanup best-effort
      // 日本語: 後片付けはベストエフォート（失敗しても無視）。
    }
  });

  // 【補足】raw() はファイルにだけ書き（stderr へは tee しない）、アクティブなスパンのトレース情報も付けない。
  // 第 2 引数でレベル（'warn' 等）を指定でき、省略時は INFO。
  it('appends prefixed line without ambient trace or stderr tee', async () => {
    const getActiveSpan = vi
      .spyOn(trace, 'getActiveSpan')
      .mockReturnValue(fakeSpan());
    const stderr: string[] = [];
    const logger = await createLogger({
      boundWorkspace: '/w',
      pid: 1,
      baseDir: tmp,
      stderr: (s) => stderr.push(s),
    });
    const stderrBefore = stderr.length;
    logger.raw('[serve pid=123 cwd=/x] child crashed', 'warn');
    logger.raw('[serve pid=123 cwd=/x] another');
    await logger.flush();
    const content = readFileSync(logger.getLogPath(), 'utf8');
    expect(content).toMatch(
      /\[WARN\] \[DAEMON\] runId=[0-9a-f]{32} pid=1 \[serve pid=123 cwd=\/x\] child crashed\n/,
    );
    expect(content).toMatch(
      /\[INFO\] \[DAEMON\] runId=[0-9a-f]{32} pid=1 \[serve pid=123 cwd=\/x\] another\n/,
    );
    expect(content).not.toContain('trace_id=');
    expect(getActiveSpan).not.toHaveBeenCalled();
    // No new stderr lines from raw()
    // 日本語: raw() からは stderr に新しい行が出ていないこと。
    expect(stderr.length).toBe(stderrBefore);
  });
});

// 【補足】通常のログ API（info / warn / error）と flush()、書き込み失敗時の挙動を検証する。
describe('initDaemonLogger info/warn/error', () => {
  let tmp: string;
  beforeEach(() => {
    tmp = mkdtempSync(path.join(os.tmpdir(), 'daemon-log-'));
  });
  afterEach(() => {
    try {
      rmSync(tmp, { recursive: true, force: true });
    } catch {
      // cleanup best-effort
      // 日本語: 後片付けはベストエフォート（失敗しても無視）。
    }
  });

  // 【補足】info() はファイルに追記し、同じ行を stderr にも出す（tee）。
  it('info appends to file and tees to stderr', async () => {
    const stderr: string[] = [];
    const fixed = new Date('2026-05-26T03:14:15.926Z');
    const logger = await createLogger({
      boundWorkspace: '/w',
      pid: 1,
      baseDir: tmp,
      stderr: (s) => stderr.push(s),
      now: () => fixed,
    });
    logger.info('hello', { route: 'GET /' });
    await logger.flush();
    const content = readFileSync(logger.getLogPath(), 'utf8');
    expect(content).toMatch(
      /\[INFO\] \[DAEMON\] runId=[0-9a-f]{32} pid=1 route=GET \/ hello\n/,
    );
    // Stderr saw the same line (after boot banner, which isn't teed here).
    // 日本語: stderr にも同じ行が出ている（起動バナーの後。起動バナーはここでは tee されない）。
    const teedLines = stderr.filter((s) => s.includes('[INFO] [DAEMON]'));
    expect(teedLines).toHaveLength(1);
  });

  // 【補足】1 回のログ呼び出しでアクティブなスパンを取得するのは 1 回だけで、stderr とファイルの両方に同じ
  // trace_id / span_id が付くこと（mockReturnValueOnce で 2 回目以降は別の traceId を返すようにして、
  // 2 回取得していたら食い違いで検出できるようにしている）。ctx で渡した偽の trace_id / span_id は無視される。
  it('captures one active trace context for stderr and file records', async () => {
    const getActiveSpan = vi
      .spyOn(trace, 'getActiveSpan')
      .mockReturnValueOnce(fakeSpan())
      .mockReturnValue(fakeSpan({ traceId: '3'.repeat(32) }));
    const stderr: string[] = [];
    const logger = await createLogger({
      boundWorkspace: '/w',
      pid: 1,
      baseDir: tmp,
      stderr: (s) => stderr.push(s),
    });

    logger.info('request completed', {
      route: 'GET /daemon/status',
      trace_id: 'spoofed-trace',
      span_id: 'spoofed-span',
    });
    await logger.flush();

    const tracePrefix = `[trace_id=${TRACE_ID} span_id=${SPAN_ID}]`;
    const stderrRecord = stderr.at(-1) ?? '';
    const fileRecord = readFileSync(logger.getLogPath(), 'utf8')
      .split('\n')
      .find((line) => line.endsWith('request completed'));
    expect(getActiveSpan).toHaveBeenCalledOnce();
    expect(stderrRecord).toContain(`[DAEMON] pid=1 ${tracePrefix} route=`);
    expect(fileRecord).toContain(
      `[DAEMON] runId=${logger.getStatus().runId} pid=1 ${tracePrefix} route=`,
    );
    expect(stderrRecord.match(/trace_id=/g)).toHaveLength(1);
    expect(fileRecord?.match(/trace_id=/g)).toHaveLength(1);
    expect(stderrRecord).not.toContain('spoofed');
    expect(fileRecord).not.toContain('spoofed');
  });

  // 【補足】トレース情報を付けるのは「サンプリング済み・記録中・ID が有効」なスパンだけ。
  // 記録のみ（SAMPLED フラグなし）/ 非記録 / ゼロ ID / 長さ不正 / 16 進でない ID の場合は付けずにログ自体は出す。
  it.each([
    ['record-only', fakeSpan({ traceFlags: TraceFlags.NONE })],
    ['non-recording', fakeSpan({ recording: false })],
    ['zero trace id', fakeSpan({ traceId: '0'.repeat(32) })],
    ['invalid trace id length', fakeSpan({ traceId: '1'.repeat(31) })],
    ['invalid span id characters', fakeSpan({ spanId: 'z'.repeat(16) })],
  ])('omits trace context for %s spans', async (_label, span) => {
    vi.spyOn(trace, 'getActiveSpan').mockReturnValue(span);
    const stderr: string[] = [];
    const logger = await createLogger({
      boundWorkspace: '/w',
      pid: 1,
      baseDir: tmp,
      stderr: (s) => stderr.push(s),
    });

    logger.warn('still logged');
    await logger.flush();

    expect(stderr.at(-1)).toContain('[WARN] [DAEMON] pid=1 still logged');
    expect(stderr.at(-1)).not.toContain('trace_id=');
    expect(readFileSync(logger.getLogPath(), 'utf8')).toContain(
      '[WARN] [DAEMON] runId=',
    );
  });

  // 【補足】OpenTelemetry 側の呼び出し（getActiveSpan / isRecording / spanContext / traceId の getter）が
  // 例外を投げても、ログ出力は止めずにトレース情報だけ省くこと。観測基盤の不具合でログまで失われないようにするため。
  it.each([
    [
      'active span lookup',
      () => {
        throw new Error('lookup failed');
      },
    ],
    [
      'recording check',
      () =>
        ({
          isRecording: () => {
            throw new Error('recording failed');
          },
        }) as unknown as Span,
    ],
    [
      'span context lookup',
      () =>
        ({
          isRecording: () => true,
          spanContext: () => {
            throw new Error('context failed');
          },
        }) as unknown as Span,
    ],
    [
      'span context validation',
      () =>
        ({
          isRecording: () => true,
          spanContext: () => ({
            get traceId(): string {
              throw new Error('validation failed');
            },
            spanId: SPAN_ID,
            traceFlags: TraceFlags.SAMPLED,
          }),
        }) as unknown as Span,
    ],
  ])('keeps logging when %s throws', async (_label, getSpan) => {
    vi.spyOn(trace, 'getActiveSpan').mockImplementation(getSpan);
    const stderr: string[] = [];
    const logger = await createLogger({
      boundWorkspace: '/w',
      pid: 1,
      baseDir: tmp,
      stderr: (s) => stderr.push(s),
    });

    logger.error('still logged');
    await logger.flush();

    expect(stderr.at(-1)).toContain('[ERROR] [DAEMON] pid=1 still logged');
    expect(stderr.at(-1)).not.toContain('trace_id=');
  });

  // 【補足】error(message, err, ctx) は err.stack を継続行として付ける（` {2}` は正規表現で「空白 2 個」）。
  it('error appends err.stack as continuation', async () => {
    const logger = await createLogger({
      boundWorkspace: '/w',
      pid: 1,
      baseDir: tmp,
    });
    const err = new Error('boom');
    logger.error('route failed', err, { route: 'POST /x' });
    await logger.flush();
    const content = readFileSync(logger.getLogPath(), 'utf8');
    expect(content).toMatch(
      /\[ERROR\] \[DAEMON\] runId=[0-9a-f]{32} pid=1 route=POST \/x route failed\n {2}Error: boom/,
    );
  });

  // 【補足】書き込みは非同期のキューで処理されるので、flush() がすべての保留中の追記を待つこと、
  // かつ順序が保たれることを 50 件で確認する。
  it('flush awaits all pending appends', async () => {
    const logger = await createLogger({
      boundWorkspace: '/w',
      pid: 1,
      baseDir: tmp,
    });
    for (let i = 0; i < 50; i++) logger.info(`msg-${i}`);
    await logger.flush();
    const lines = readFileSync(logger.getLogPath(), 'utf8').split('\n');
    const msgLines = lines.filter((l) => /msg-\d+$/.test(l));
    expect(msgLines).toHaveLength(50);
    for (let i = 0; i < 50; i++) {
      expect(msgLines[i]).toContain(`msg-${i}`);
    }
  });

  // 【補足】追記の結果が不明になった（書けたか分からない）後は、以降のファイル書き込みを止める（poison）。
  // 1 件目（after-rm-1）は失敗して結果不明扱い、2 件目は書き込まずに破棄され droppedRecords=1 になる（結果不明の 1 件目は「確実に失われた数」に含めない）。
  it('poisons file writes after an append result becomes unknown', async () => {
    const logger = await createLogger({
      boundWorkspace: '/w',
      pid: 1,
      baseDir: tmp,
      stderr: () => {},
    });
    // Sabotage by removing the parent directory so subsequent appendFile fails with ENOENT.
    // 日本語: 親ディレクトリを消して妨害し、以降の appendFile を ENOENT で失敗させる。
    rmSync(path.dirname(logger.getLogPath()), { recursive: true, force: true });
    logger.info('after-rm-1');
    logger.info('after-rm-2');
    await logger.flush();
    expect(logger.getStatus()).toMatchObject({
      health: 'degraded',
      issues: ['write_failed'],
      droppedRecords: 1,
    });
  });
});

// 【補足】`<baseDir>/daemon/latest` というシンボリックリンクで「今書いているログ」を指す機能のテスト。
describe('initDaemonLogger latest symlink', () => {
  let tmp: string;
  beforeEach(() => {
    tmp = mkdtempSync(path.join(os.tmpdir(), 'daemon-log-'));
  });
  afterEach(() => {
    try {
      rmSync(tmp, { recursive: true, force: true });
    } catch {
      // cleanup best-effort
      // 日本語: 後片付けはベストエフォート（失敗しても無視）。
    }
  });

  it('creates daemon/latest pointing to the current log', async () => {
    const logger = await createLogger({
      boundWorkspace: '/w',
      pid: 42,
      baseDir: tmp,
    });
    const linkPath = path.join(tmp, 'daemon', 'latest');
    expect(lstatSync(linkPath).isSymbolicLink()).toBe(true);
    expect(realpathSync(linkPath)).toBe(realpathSync(logger.getLogPath()));
  });

  // 【補足】2 つのロガー（2 つのデーモン）が同じディレクトリを使う場合、先に stable のリースを取った a が
  // daemon.log を所有し、b は待たずに（stableAcquireBudgetMs: 0）fallback の runs/run-<runId>/ に書く。
  // latest は stable（a のログ）を指したままであること。
  it('keeps latest on stable while a concurrent logger uses fallback', async () => {
    const a = await createLogger({
      boundWorkspace: '/w',
      pid: 1,
      baseDir: tmp,
      runId: '11111111111111111111111111111111',
      policy: { stableAcquireBudgetMs: 0 },
    });
    const b = await createLogger({
      boundWorkspace: '/w',
      pid: 2,
      baseDir: tmp,
      runId: '22222222222222222222222222222222',
      policy: { stableAcquireBudgetMs: 0 },
    });
    expect(realpathSync(path.join(tmp, 'daemon', 'latest'))).toBe(
      realpathSync(a.getLogPath()),
    );
    expect(b.getStatus()).toMatchObject({ mode: 'fallback', health: 'ok' });
    expect(b.getLogPath()).toContain(
      path.join('runs', 'run-22222222222222222222222222222222'),
    );
  });
});

// 【補足】ディスク使用量を抑える仕組み（サイズ上限・ローテーション・アーカイブ数上限・キュー上限・リース管理）を検証する。
describe('initDaemonLogger bounded storage', () => {
  let tmp: string;
  beforeEach(() => {
    tmp = mkdtempSync(path.join(os.tmpdir(), 'daemon-log-storage-'));
  });
  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  // 【補足】再起動しても同じ stable パス（daemon.log）に追記し続けること、各レコードの runId / pid は
  // その実行のもので固定され、呼び出し側の ctx（runId: 'spoofed', pid: 999）で上書きできないことを確認する。
  it('reuses the stable path across restarts and keeps run identity immutable', async () => {
    const stderr: string[] = [];
    const first = await createLogger({
      boundWorkspace: '/w',
      pid: 11,
      baseDir: tmp,
      runId: '11111111111111111111111111111111',
      stderr: (line) => stderr.push(line),
    });
    first.info('first run', {
      runId: 'spoofed',
      pid: 999,
    });
    await first.flush();
    await first.close();

    const second = await createLogger({
      boundWorkspace: '/w',
      pid: 22,
      baseDir: tmp,
      runId: '22222222222222222222222222222222',
      stderr: (line) => stderr.push(line),
    });
    second.info('second run');
    await second.flush();

    expect(second.getLogPath()).toBe(first.getLogPath());
    const content = readFileSync(second.getLogPath(), 'utf8');
    expect(content).toContain(
      'runId=11111111111111111111111111111111 pid=11 first run',
    );
    expect(content).toContain(
      'runId=22222222222222222222222222222222 pid=22 second run',
    );
    expect(content).not.toContain('spoofed');
    // Both sinks reserve the identity keys for the daemon prefix: a caller
    // cannot spoof runId/pid into either the file record or the tee.
    //
    // 日本語
    // 両方の出力先で、識別キーはデーモンの接頭辞用に予約されている: 呼び出し側はファイルのレコードにも
    // tee にも runId/pid を偽装して入れられない。
    expect(stderr.join('\n')).toContain('[DAEMON] pid=11 first run');
    expect(stderr.join('\n')).not.toContain('spoofed');
    expect(stderr.join('\n')).not.toContain('pid=999');
  });

  // 【補足】1 レコードが maxRecordBytes を超えるとファイル側だけ `[truncated originalBytes=…]` 付きで切り詰める。
  // マルチバイト文字（'你' は UTF-8 で 3 バイト）の途中で切らず（置換文字 � が出ない）、stderr 側は切り詰めない。
  it('truncates a file record on a UTF-8 boundary without truncating stderr', async () => {
    const stderr: string[] = [];
    const logger = await createLogger({
      boundWorkspace: '/w',
      pid: 1,
      baseDir: tmp,
      stderr: (line) => stderr.push(line),
      policy: {
        maxBytes: 512,
        maxRecordBytes: 256,
        maxPendingBytes: 1_024,
      },
    });
    vi.spyOn(trace, 'getActiveSpan').mockReturnValue(fakeSpan());
    const message = '你'.repeat(200);
    logger.info(message);
    await logger.flush();

    const content = readFileSync(logger.getLogPath(), 'utf8');
    expect(content).toContain('[truncated originalBytes=');
    expect(content).toContain(`[trace_id=${TRACE_ID} span_id=${SPAN_ID}]`);
    expect(content).not.toContain('\ufffd');
    expect(lstatSync(logger.getLogPath()).size).toBeLessThanOrEqual(512);
    expect(stderr.join('\n')).toContain(message);
  });

  // 【補足】アクティブファイルが maxBytes を超える前にローテーションし、archive/ には maxArchives（2）個までしか残さない。
  // アーカイブ名の形式は `daemon-<12 桁の世代番号>-<時刻>-<8 桁の 16 進>.log`。
  it('rotates before exceeding the active limit and keeps a strict archive cap', async () => {
    const logger = await createLogger({
      boundWorkspace: '/w',
      pid: 1,
      baseDir: tmp,
      stderr: () => {},
      policy: {
        maxBytes: 512,
        maxArchives: 2,
        maxRecordBytes: 256,
        maxPendingBytes: 8 * 1024,
      },
    });
    vi.spyOn(trace, 'getActiveSpan').mockReturnValue(fakeSpan());
    for (let i = 0; i < 12; i += 1) {
      logger.info(`record-${i}-${'x'.repeat(140)}`);
    }
    await logger.flush();

    const archiveDir = path.join(tmp, 'daemon', 'archive');
    const archives = readdirSync(archiveDir).filter((name) =>
      /^daemon-\d{12}-\d{8}T\d{9}Z-[0-9a-f]{8}\.log$/.test(name),
    );
    expect(archives).toHaveLength(2);
    expect(lstatSync(logger.getLogPath()).size).toBeLessThanOrEqual(512);
  });

  // 【補足】rename（ローテーション）が失敗したら、rotationRetryIntervalMs（1 秒）の間は再試行しない（スロットリング）。
  // その間も、上限に収まる小さなレコードは書き込める。monotonicNow で時計を差し替え、時間経過を手動で進める。
  // 流れ: 1 回目の rename 失敗 → 小さいレコードは書けるが大きいレコードは再試行せず破棄 → 1 秒後に再試行して成功。
  // 大きいレコード 2 件（first-trigger / second-trigger）が書けずに droppedRecords=2 になる【推測】。
  it('throttles failed rotation retries while allowing records that still fit', async () => {
    let monotonicMs = 0;
    let renameCalls = 0;
    const logger = await createLogger({
      boundWorkspace: '/w',
      baseDir: tmp,
      stderr: () => {},
      monotonicNow: () => monotonicMs,
      fs: {
        ...fsPromises,
        rename: async (...args) => {
          renameCalls += 1;
          if (renameCalls === 1) throw new Error('reader blocks rename');
          return fsPromises.rename(...args);
        },
      },
      policy: {
        maxBytes: 600,
        maxRecordBytes: 500,
        maxPendingBytes: 1_024,
        rotationRetryIntervalMs: 1_000,
      },
    });

    logger.info('first-trigger-' + 'x'.repeat(600));
    await logger.flush();
    expect(renameCalls).toBe(1);

    logger.info('small-' + 's'.repeat(80));
    logger.info('second-trigger-' + 'x'.repeat(600));
    await logger.flush();
    expect(renameCalls).toBe(1);

    monotonicMs = 1_000;
    logger.info('retry-after-window');
    await logger.flush();
    expect(renameCalls).toBe(2);
    const archive = readdirSync(path.join(tmp, 'daemon', 'archive'))[0];
    expect(
      readFileSync(path.join(tmp, 'daemon', 'archive', archive), 'utf8'),
    ).toContain('small');
    expect(logger.getStatus()).toMatchObject({
      issues: ['rotation_failed'],
      droppedRecords: 2,
    });
  });

  // 【補足】前回の実行が改行なしの中途半端な行（partial-tail）で終わっていた場合、次の起動レコードの前に改行を入れて
  // 行を分離し、起動レコードに previousTailIncomplete=true を付ける。
  it('separates an incomplete previous tail before writing the next boot record', async () => {
    const first = await createLogger({
      boundWorkspace: '/w',
      pid: 1,
      baseDir: tmp,
      stderr: () => {},
    });
    const logPath = first.getLogPath();
    await first.close();
    appendFileSync(logPath, 'partial-tail');

    const second = await createLogger({
      boundWorkspace: '/w',
      pid: 2,
      baseDir: tmp,
      stderr: () => {},
    });
    const content = readFileSync(second.getLogPath(), 'utf8');
    expect(content).toMatch(
      /partial-tail\n.*previousTailIncomplete=true.*daemon started\n$/s,
    );
  });

  // 【補足】中途半端な末尾を修復するレコードを書くと上限（512 バイト）を超えてしまう場合は、修復せずに
  // 古いファイルをアーカイブへローテーションし、新しいファイルの先頭から起動レコードを書く。
  it('rotates an incomplete tail when its repair record would cross the limit', async () => {
    const policy = {
      maxBytes: 512,
      maxRecordBytes: 256,
      maxPendingBytes: 1_024,
    };
    const first = await createLogger({
      boundWorkspace: '/w',
      pid: 1,
      baseDir: tmp,
      stderr: () => {},
      policy,
    });
    const logPath = first.getLogPath();
    await first.close();
    writeFileSync(logPath, 'x'.repeat(370));

    const second = await createLogger({
      boundWorkspace: '/w',
      pid: 2,
      baseDir: tmp,
      runId: '22222222222222222222222222222222',
      now: () => new Date('2026-07-15T00:00:00.000Z'),
      stderr: () => {},
      policy,
    });

    const active = readFileSync(second.getLogPath(), 'utf8');
    expect(active).toMatch(/^2026-07-15T00:00:00.000Z/);
    expect(active).not.toContain('previousTailIncomplete');
    expect(readdirSync(path.join(tmp, 'daemon', 'archive'))).toHaveLength(1);
  });

  // 【補足】書き込み待ちのキューは maxPendingBytes（400 バイト）で上限があり、超えたレコードは破棄して
  // issues に 'queue_overflow' を立て、stderr に「queue limit reached」を 1 回だけ出す（警告の連発を防ぐ）。
  // 回復後の次のレコードより前に「daemon file log records dropped」という損失サマリーを書くことも確認する。
  // テクニック: appendFile を gate（Promise）で止めておき、releaseAppend() を呼ぶまで書き込みを保留させる。
  // サマリー行にはトレース情報を付けない。getActiveSpan は info 呼び出し 6 回分（破棄分も含む）だけ呼ばれる。
  it('caps pending payload and reports recovered queue loss before the next record', async () => {
    let releaseAppend: (() => void) | undefined;
    let blockAppends = false;
    const stderr: string[] = [];
    const gate = new Promise<void>((resolve) => {
      releaseAppend = resolve;
    });
    const logger = await createLogger({
      boundWorkspace: '/w',
      pid: 1,
      baseDir: tmp,
      stderr: (line) => stderr.push(line),
      fs: {
        ...fsPromises,
        appendFile: async (...args) => {
          if (blockAppends) await gate;
          return fsPromises.appendFile(...args);
        },
      },
      policy: {
        maxBytes: 4 * 1024,
        maxRecordBytes: 256,
        maxPendingBytes: 400,
      },
    });
    const getActiveSpan = vi
      .spyOn(trace, 'getActiveSpan')
      .mockReturnValue(fakeSpan());
    blockAppends = true;
    for (let i = 0; i < 5; i += 1) {
      logger.info(`queued-${i}-${'x'.repeat(90)}`);
    }
    expect(logger.getStatus().issues).toContain('queue_overflow');
    expect(logger.getStatus().droppedRecords).toBeGreaterThan(0);
    expect(
      stderr.filter((line) => line.includes('queue limit reached')),
    ).toHaveLength(1);

    releaseAppend?.();
    await logger.flush();
    logger.info('after-recovery');
    await logger.flush();
    const content = readFileSync(logger.getLogPath(), 'utf8');
    const summaryIndex = content.indexOf('daemon file log records dropped');
    expect(summaryIndex).toBeGreaterThanOrEqual(0);
    expect(summaryIndex).toBeLessThan(content.indexOf('after-recovery'));
    const summaryLine = content
      .split('\n')
      .find((line) => line.includes('daemon file log records dropped'));
    const recoveredLine = content
      .split('\n')
      .find((line) => line.endsWith('after-recovery'));
    expect(summaryLine).not.toContain('trace_id=');
    expect(recoveredLine).toContain(
      `[trace_id=${TRACE_ID} span_id=${SPAN_ID}]`,
    );
    expect(getActiveSpan).toHaveBeenCalledTimes(6);
  });

  // 【補足】キュー損失のサマリー行にも、setPort() 後なら pid と port が付くこと。
  it('carries pid and port in the queue-loss summary after setPort', async () => {
    let releaseAppend: (() => void) | undefined;
    let blockAppends = false;
    const gate = new Promise<void>((resolve) => {
      releaseAppend = resolve;
    });
    const logger = await createLogger({
      boundWorkspace: '/w',
      pid: 1,
      baseDir: tmp,
      stderr: () => {},
      fs: {
        ...fsPromises,
        appendFile: async (...args) => {
          if (blockAppends) await gate;
          return fsPromises.appendFile(...args);
        },
      },
      policy: {
        maxBytes: 4 * 1024,
        maxRecordBytes: 256,
        maxPendingBytes: 400,
      },
    });
    logger.setPort(4170);
    blockAppends = true;
    for (let i = 0; i < 5; i += 1) {
      logger.info(`queued-${i}-${'x'.repeat(90)}`);
    }
    expect(logger.getStatus().droppedRecords).toBeGreaterThan(0);
    releaseAppend?.();
    await logger.flush();
    logger.info('after-recovery');
    await logger.flush();
    const summaryLine = readFileSync(logger.getLogPath(), 'utf8')
      .split('\n')
      .find((line) => line.includes('daemon file log records dropped'));
    expect(summaryLine).toContain('pid=1 port=4170');
  });

  // 【補足】close() の際にも、最後のキュー損失サマリーの書き込みを試みること（終了時に損失が記録されずに消えないように）。
  it('attempts the final queue-loss summary during close', async () => {
    let releaseAppend: (() => void) | undefined;
    let blockAppends = false;
    const gate = new Promise<void>((resolve) => {
      releaseAppend = resolve;
    });
    const logger = await createLogger({
      boundWorkspace: '/w',
      baseDir: tmp,
      stderr: () => {},
      fs: {
        ...fsPromises,
        appendFile: async (...args) => {
          if (blockAppends) await gate;
          return fsPromises.appendFile(...args);
        },
      },
      policy: { maxPendingBytes: 512, maxRecordBytes: 256 },
    });
    blockAppends = true;
    logger.info('accepted-' + 'a'.repeat(100));
    for (let i = 0; i < 10; i += 1) {
      logger.info(`dropped-${i}-` + 'x'.repeat(200));
    }

    const closing = logger.close();
    releaseAppend?.();
    await closing;

    expect(readFileSync(logger.getLogPath(), 'utf8')).toContain(
      'daemon file log records dropped',
    );
  });

  // 【補足】appendFile の 2 回目（1 回目は起動レコード）を失敗させる。失敗した 'unknown-result' は書けたかどうか
  // 不明なので「確実な損失数」に含めず、以降は書き込みを止めて 'skipped-after-poison' だけを droppedRecords=1 に数える。
  // appendCalls が 2 のままであることで、失敗後にファイルへ触っていないことを確認している。
  it('stops file mutation after append failure and excludes the unknown record from exact loss', async () => {
    let appendCalls = 0;
    const logger = await createLogger({
      boundWorkspace: '/w',
      pid: 1,
      baseDir: tmp,
      stderr: () => {},
      fs: {
        ...fsPromises,
        appendFile: async (...args) => {
          appendCalls += 1;
          if (appendCalls === 2) throw new Error('injected append failure');
          return fsPromises.appendFile(...args);
        },
      },
    });
    logger.info('unknown-result');
    logger.info('skipped-after-poison');
    await logger.flush();

    expect(appendCalls).toBe(2);
    expect(logger.getStatus()).toMatchObject({
      health: 'degraded',
      issues: ['write_failed'],
      droppedRecords: 1,
    });
  });

  // 【補足】stable の起動レコード書き込み（probe）に失敗したら、stable の所有権（リース）を手放して fallback に移る。
  // 手放していれば、次のロガー（next）が stable を取得できる。手放さないと、壊れたプロセスが stable を握り続けてしまう。
  it('releases stable ownership after a failed stable boot probe', async () => {
    let appendCalls = 0;
    const fallback = await createLogger({
      boundWorkspace: '/w',
      baseDir: tmp,
      runId: '11111111111111111111111111111111',
      stderr: () => {},
      fs: {
        ...fsPromises,
        appendFile: async (...args) => {
          appendCalls += 1;
          if (appendCalls === 1) throw new Error('stable boot failed');
          return fsPromises.appendFile(...args);
        },
      },
      policy: { stableAcquireBudgetMs: 0 },
    });
    expect(fallback.getStatus()).toMatchObject({
      mode: 'fallback',
      health: 'degraded',
      issues: ['init_failed', 'write_failed'],
    });

    const next = await createLogger({
      boundWorkspace: '/w',
      baseDir: tmp,
      runId: '22222222222222222222222222222222',
      stderr: () => {},
      policy: { stableAcquireBudgetMs: 0 },
    });
    expect(next.getStatus().mode).toBe('stable');
    await next.close();
    await fallback.close();
  });

  // 【補足】acquireLock（proper-lockfile の lock 相当）を差し替え、stable ロックの解放関数が例外を投げるようにする。
  // 解放に失敗しても fallback で動作を続け、stderr に「stable log lease release failed; trying fallback」を出すこと。
  // chmod を何もしない関数にしているのは、本物のロックファイルが作られない（偽の acquireLock）ため【推測】。
  it('uses fallback when releasing failed stable ownership throws', async () => {
    let appendCalls = 0;
    const stderr: string[] = [];
    const acquireLock = vi.fn(async (_target: string, options: unknown) => {
      const lockPath = (options as { lockfilePath?: string }).lockfilePath;
      return async () => {
        if (lockPath?.endsWith('.stable-writer.lock')) {
          throw new Error('stable release failed');
        }
      };
    });
    const fallback = await createLogger({
      boundWorkspace: '/w',
      baseDir: tmp,
      runId: '11111111111111111111111111111111',
      stderr: (line) => stderr.push(line),
      acquireLock: acquireLock as never,
      fs: {
        ...fsPromises,
        chmod: async () => {},
        appendFile: async (...args) => {
          appendCalls += 1;
          if (appendCalls === 1) throw new Error('stable boot failed');
          return fsPromises.appendFile(...args);
        },
      },
      policy: { stableAcquireBudgetMs: 0 },
    });

    expect(fallback.getStatus()).toMatchObject({
      mode: 'fallback',
      health: 'degraded',
      issues: ['init_failed', 'write_failed'],
    });
    expect(stderr).toContainEqual(
      expect.stringContaining(
        'stable log lease release failed; trying fallback',
      ),
    );
  });

  // 【補足】stderr への警告出力自体が例外を投げても、stable の所有権の解放は確実に行われること。
  it('releases stable ownership when the probe warning cannot reach stderr', async () => {
    let appendCalls = 0;
    const fallback = await createLogger({
      boundWorkspace: '/w',
      baseDir: tmp,
      runId: '11111111111111111111111111111111',
      stderr: () => {
        throw new Error('stderr unavailable');
      },
      fs: {
        ...fsPromises,
        appendFile: async (...args) => {
          appendCalls += 1;
          if (appendCalls === 1) throw new Error('stable boot failed');
          return fsPromises.appendFile(...args);
        },
      },
      policy: { stableAcquireBudgetMs: 0 },
    });
    expect(fallback.getStatus()).toMatchObject({
      mode: 'fallback',
      health: 'degraded',
      issues: ['init_failed', 'write_failed'],
    });

    const next = await createLogger({
      boundWorkspace: '/w',
      baseDir: tmp,
      runId: '22222222222222222222222222222222',
      stderr: () => {},
      policy: { stableAcquireBudgetMs: 0 },
    });
    expect(next.getStatus().mode).toBe('stable');
    await next.close();
    await fallback.close();
  });

  // 【補足】リースの「乗っ取られ検知（onCompromised）」コールバックの扱い。proper-lockfile はロックの更新に失敗すると
  // onCompromised を呼ぶ。ここではロックファイルのパスごとにコールバックを保存し、任意のタイミングで発火させる。
  // 1. 既に手放した stable リースの乗っ取られ通知は無視し、fallback への書き込みは続ける。
  // 2. 現在使っている fallback のリース（.owner.lock）が乗っ取られたら、以降の書き込みを止めて
  //    'lease_compromised' を報告する（別プロセスと同じファイルに書いて壊すのを防ぐ）。
  it('ignores a released stable lease compromise after switching to fallback', async () => {
    let appendCalls = 0;
    const compromiseByLockPath = new Map<string, (error: Error) => void>();
    const acquireLock = vi.fn(async (_target: string, options: unknown) => {
      const lockOptions = options as {
        lockfilePath?: string;
        onCompromised?: (error: Error) => void;
      };
      if (lockOptions.lockfilePath && lockOptions.onCompromised) {
        compromiseByLockPath.set(
          lockOptions.lockfilePath,
          lockOptions.onCompromised,
        );
      }
      return async () => {
        if (lockOptions.lockfilePath?.endsWith('.stable-writer.lock')) {
          lockOptions.onCompromised?.(
            new Error('stable compromise during release'),
          );
        }
      };
    });
    const logger = await createLogger({
      boundWorkspace: '/w',
      pid: 1,
      baseDir: tmp,
      runId: '11111111111111111111111111111111',
      stderr: () => {},
      acquireLock: acquireLock as never,
      fs: {
        ...fsPromises,
        chmod: async () => {},
        appendFile: async (...args) => {
          appendCalls += 1;
          if (appendCalls === 1) throw new Error('stable boot failed');
          return fsPromises.appendFile(...args);
        },
      },
    });
    expect(logger.getStatus().mode).toBe('fallback');

    const stableLockPath = path.join(tmp, 'daemon', '.stable-writer.lock');
    compromiseByLockPath.get(stableLockPath)?.(
      new Error('late stable compromise'),
    );
    logger.raw('fallback-remains-writable');
    await logger.flush();

    expect(readFileSync(logger.getLogPath(), 'utf8')).toContain(
      'fallback-remains-writable',
    );
    expect(logger.getStatus().issues).not.toContain('lease_compromised');
    expect(logger.getStatus().droppedRecords).toBe(0);

    const ownerLockPath = path.join(
      path.dirname(logger.getLogPath()),
      '.owner.lock',
    );
    compromiseByLockPath.get(ownerLockPath)?.(
      new Error('active fallback compromise'),
    );
    logger.raw('must-not-reach-file');
    await logger.flush();

    expect(readFileSync(logger.getLogPath(), 'utf8')).not.toContain(
      'must-not-reach-file',
    );
    expect(logger.getStatus()).toMatchObject({
      issues: expect.arrayContaining(['lease_compromised']),
      droppedRecords: 1,
    });
  });

  // 【補足】ロガーの生存期間中保持するリースが乗っ取られたら、以降のファイル変更（追記）を止める。
  // onCompromised の中で stderr が例外を投げても、コールバックは例外を外に漏らさないこと。
  it('stops new mutations when the lifetime lease is compromised', async () => {
    let compromise: ((error: Error) => void) | undefined;
    const release = vi.fn(async () => {});
    const acquireLock = vi.fn(async (_target: string, options: unknown) => {
      compromise = (options as { onCompromised?: (error: Error) => void })
        .onCompromised;
      return release;
    });
    const logger = await createLogger({
      boundWorkspace: '/w',
      pid: 1,
      baseDir: tmp,
      stderr: () => {
        throw new Error('stderr unavailable');
      },
      acquireLock: acquireLock as never,
      fs: { ...fsPromises, chmod: async () => {} },
    });
    const before = readFileSync(logger.getLogPath(), 'utf8');
    expect(() => compromise?.(new Error('lease lost'))).not.toThrow();
    logger.raw('must-not-reach-file');
    await logger.flush();

    expect(readFileSync(logger.getLogPath(), 'utf8')).toBe(before);
    expect(logger.getStatus()).toMatchObject({
      health: 'degraded',
      issues: ['lease_compromised'],
      droppedRecords: 1,
    });
  });

  // 【補足】ローテーション（rename）の最中にリースが乗っ取られた場合、新しいアクティブファイルを作り直さないこと
  // （別プロセスが所有しているかもしれない場所に書かないため）。結果としてアクティブファイルは存在せず、
  // archive に 1 つ残り、トリガーとなったレコードは破棄される。
  it('does not recreate the active file when the lease is compromised during rotation', async () => {
    let compromise: ((error: Error) => void) | undefined;
    let appendCalls = 0;
    const logger = await createLogger({
      boundWorkspace: '/w',
      pid: 1,
      baseDir: tmp,
      stderr: () => {},
      acquireLock: vi.fn(async (_target: string, options: unknown) => {
        compromise = (options as { onCompromised?: (error: Error) => void })
          .onCompromised;
        return async () => {};
      }) as never,
      fs: {
        ...fsPromises,
        chmod: async () => {},
        appendFile: async (...args) => {
          appendCalls += 1;
          return fsPromises.appendFile(...args);
        },
        rename: async (...args) => {
          await fsPromises.rename(...args);
          compromise?.(new Error('lease lost during rename'));
        },
      },
      policy: {
        maxBytes: 300,
        maxRecordBytes: 256,
        maxPendingBytes: 1_024,
      },
    });
    logger.info('rotation-trigger-' + 'x'.repeat(240));
    await logger.flush();

    expect(appendCalls).toBe(1);
    expect(existsSync(logger.getLogPath())).toBe(false);
    expect(readdirSync(path.join(tmp, 'daemon', 'archive'))).toHaveLength(1);
    expect(logger.getStatus()).toMatchObject({
      health: 'degraded',
      issues: ['lease_compromised'],
      droppedRecords: 1,
    });
  });

  // 【補足】close() は closeDrainBudgetMs（20ms）の期限で返るが、書き込みが残っている間はリースを解放しない
  // （早く解放すると、別プロセスが同じファイルを取得して書き込みが混ざるため）。書き込みが終わった後で
  // 解放されることを vi.waitFor（条件が満たされるまで再試行して待つ）で確認する。
  it('returns from close at its deadline without releasing ownership early', async () => {
    let releaseAppend: (() => void) | undefined;
    let blockAppends = false;
    const gate = new Promise<void>((resolve) => {
      releaseAppend = resolve;
    });
    const releaseLease = vi.fn(async () => {});
    const logger = await createLogger({
      boundWorkspace: '/w',
      pid: 1,
      baseDir: tmp,
      stderr: () => {},
      acquireLock: vi.fn(async () => releaseLease) as never,
      fs: {
        ...fsPromises,
        chmod: async () => {},
        appendFile: async (...args) => {
          if (blockAppends) await gate;
          return fsPromises.appendFile(...args);
        },
      },
      policy: { closeDrainBudgetMs: 20 },
    });
    blockAppends = true;
    logger.info('blocked');
    await logger.close();
    expect(releaseLease).not.toHaveBeenCalled();

    releaseAppend?.();
    await logger.flush();
    await vi.waitFor(() => expect(releaseLease).toHaveBeenCalledOnce());
  });

  // 【補足】close() は stderr もリース解放も失敗するような状況でも reject しない（デーモン終了処理を妨げないため）。
  it('keeps close non-rejecting when stderr and lease release both fail', async () => {
    const logger = await createLogger({
      boundWorkspace: '/w',
      pid: 1,
      baseDir: tmp,
      stderr: () => {
        throw new Error('stderr unavailable');
      },
      acquireLock: vi.fn(async () => async () => {
        throw new Error('release failed');
      }) as never,
      fs: { ...fsPromises, chmod: async () => {} },
    });

    await expect(logger.close()).resolves.toBeUndefined();
  });
});

// 【補足】fallback ファイル群（runs/run-<runId>/）の保持・掃除のルールを検証する describe。
describe('initDaemonLogger fallback retention', () => {
  let tmp: string;
  beforeEach(() => {
    tmp = mkdtempSync(path.join(os.tmpdir(), 'daemon-log-fallback-'));
  });
  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  // 【補足】fallback で動いているロガーの close() で、掃除用の maintenance ロックが取れなくても
  // （ELOCKED = 他プロセスが保持中）、自分の fallback ファミリーの所有権（.owner.lock）は必ず解放すること。
  // 掃除はできないのでファミリーのディレクトリは残る。acquireLock のモックはロックファイルのパスで
  // stable（常に使用中）/ maintenance / owner を振り分けている。
  it('releases fallback ownership when close cannot acquire maintenance', async () => {
    let rejectMaintenance = false;
    let rejectedMaintenanceCalls = 0;
    const ownerRelease = vi.fn(async () => {});
    const acquireLock = vi.fn(async (_target: string, options: unknown) => {
      const lockPath =
        (options as { lockfilePath?: string }).lockfilePath ?? '';
      if (lockPath.endsWith('.stable-writer.lock')) {
        throw Object.assign(new Error('stable busy'), { code: 'ELOCKED' });
      }
      if (lockPath.endsWith('.maintenance.lock')) {
        if (rejectMaintenance) {
          rejectedMaintenanceCalls += 1;
          throw Object.assign(new Error('maintenance busy'), {
            code: 'ELOCKED',
          });
        }
        return async () => {};
      }
      if (lockPath.endsWith('.owner.lock')) return ownerRelease;
      throw new Error(`Unexpected lock path: ${lockPath}`);
    });
    const logger = await createLogger({
      boundWorkspace: '/w',
      baseDir: tmp,
      runId: '11111111111111111111111111111111',
      stderr: () => {},
      acquireLock: acquireLock as never,
      fs: { ...fsPromises, chmod: async () => {} },
      policy: { stableAcquireBudgetMs: 0 },
    });
    const familyDir = path.dirname(logger.getLogPath());

    expect(logger.getStatus()).toMatchObject({
      mode: 'fallback',
      health: 'ok',
    });
    rejectMaintenance = true;
    await expect(logger.close()).resolves.toBeUndefined();

    expect(rejectedMaintenanceCalls).toBe(1);
    expect(ownerRelease).toHaveBeenCalledOnce();
    expect(existsSync(familyDir)).toBe(true);
  });

  // 【補足】fallback ファミリー（runs/run-<runId>/）の保持ルール: 稼働中（ロック保持中）のファミリーはすべて残し、
  // きれいに閉じられたファミリーは最新の 1 つだけ残す（runs/recent-fallback に記録）。
  // 1. stable が 1 つ、fallback が first / second の 2 つ稼働 → first を閉じても両方残る（second が稼働中のため掃除の対象外）。
  // 2. second を閉じると、閉じたもののうち最新の second だけが残り、first は削除される。
  it('keeps all live fallback families and only the latest cleanly closed family', async () => {
    const stable = await createLogger({
      boundWorkspace: '/w',
      baseDir: tmp,
      runId: '11111111111111111111111111111111',
      stderr: () => {},
      policy: { stableAcquireBudgetMs: 0 },
    });
    const first = await createLogger({
      boundWorkspace: '/w',
      baseDir: tmp,
      runId: '22222222222222222222222222222222',
      stderr: () => {},
      policy: { stableAcquireBudgetMs: 0 },
    });
    const second = await createLogger({
      boundWorkspace: '/w',
      baseDir: tmp,
      runId: '33333333333333333333333333333333',
      stderr: () => {},
      policy: { stableAcquireBudgetMs: 0 },
    });
    expect(first.getStatus().mode).toBe('fallback');
    expect(second.getStatus().mode).toBe('fallback');
    if (process.platform !== 'win32') {
      expect(lstatSync(path.dirname(first.getLogPath())).mode & 0o777).toBe(
        0o700,
      );
      expect(
        lstatSync(path.join(path.dirname(first.getLogPath()), '.owner.lock'))
          .mode & 0o777,
      ).toBe(0o700);
      expect(lstatSync(first.getLogPath()).mode & 0o777).toBe(0o600);
    }

    await first.close();
    const runsDir = path.join(tmp, 'daemon', 'runs');
    expect(readdirSync(runsDir)).toEqual(
      expect.arrayContaining([
        'run-22222222222222222222222222222222',
        'run-33333333333333333333333333333333',
      ]),
    );
    await second.close();
    expect(
      readdirSync(runsDir).filter((name) => name.startsWith('run-')),
    ).toEqual(['run-33333333333333333333333333333333']);
    expect(readFileSync(path.join(runsDir, 'recent-fallback'), 'utf8')).toBe(
      'run-33333333333333333333333333333333\n',
    );
    await stable.close();
  });

  // 【補足】.owner.lock の更新時刻が lockStaleMs（2 秒）より古い（10 秒前）ファミリーは、異常終了したプロセスの
  // 残骸（stale）とみなし、稼働中扱いせずに回収（ロックを削除）する。utimes で更新時刻を過去に書き換えて再現している。
  it('reclaims a stale fallback owner instead of treating it as live', async () => {
    const stable = await createLogger({
      boundWorkspace: '/w',
      baseDir: tmp,
      runId: '11111111111111111111111111111111',
      stderr: () => {},
      policy: { stableAcquireBudgetMs: 0 },
    });
    const runsDir = path.join(tmp, 'daemon', 'runs');
    const staleFamily = path.join(
      runsDir,
      'run-22222222222222222222222222222222',
    );
    const staleLock = path.join(staleFamily, '.owner.lock');
    await fsPromises.mkdir(staleLock, { recursive: true, mode: 0o700 });
    await fsPromises.writeFile(path.join(staleFamily, 'daemon.log'), 'old\n');
    const old = new Date(Date.now() - 10_000);
    await fsPromises.utimes(staleLock, old, old);

    const fallback = await createLogger({
      boundWorkspace: '/w',
      baseDir: tmp,
      runId: '33333333333333333333333333333333',
      stderr: () => {},
      policy: {
        stableAcquireBudgetMs: 0,
        lockStaleMs: 2_000,
        lockUpdateMs: 1_000,
      },
    });

    expect(fallback.getStatus().mode).toBe('fallback');
    expect(existsSync(staleLock)).toBe(false);
    await fallback.close();
    await stable.close();
  });

  // 【補足】保持するファミリーを選ぶとき、daemon.log がシンボリックリンクでもリンク先（外部ファイル）の更新時刻を
  // 使わない（lstat 系で判定する）こと。リンク先を辿ると、外部ファイルの未来の時刻で「最新」と誤判定し、
  // 本物のファミリーを消してしまう。Windows はシンボリックリンク作成に権限が要るためスキップ。
  it.skipIf(process.platform === 'win32')(
    'does not follow fallback log symlinks when selecting retained history',
    async () => {
      const stable = await createLogger({
        boundWorkspace: '/w',
        baseDir: tmp,
        runId: '11111111111111111111111111111111',
        stderr: () => {},
        policy: { stableAcquireBudgetMs: 0 },
      });
      const runsDir = path.join(tmp, 'daemon', 'runs');
      const symlinkFamily = path.join(
        runsDir,
        'run-22222222222222222222222222222222',
      );
      const regularFamily = path.join(
        runsDir,
        'run-33333333333333333333333333333333',
      );
      await fsPromises.mkdir(symlinkFamily, { recursive: true, mode: 0o700 });
      await fsPromises.mkdir(regularFamily, { mode: 0o700 });

      const externalTarget = path.join(tmp, 'external.log');
      writeFileSync(externalTarget, 'external\n');
      const symlinkLog = path.join(symlinkFamily, 'daemon.log');
      symlinkSync(externalTarget, symlinkLog);
      const regularLog = path.join(regularFamily, 'daemon.log');
      writeFileSync(regularLog, 'regular\n');
      const old = new Date('2020-01-01T00:00:00.000Z');
      const newer = new Date('2021-01-01T00:00:00.000Z');
      const externalFuture = new Date('2030-01-01T00:00:00.000Z');
      lutimesSync(symlinkLog, old, old);
      utimesSync(regularLog, newer, newer);
      utimesSync(externalTarget, externalFuture, externalFuture);

      const fallback = await createLogger({
        boundWorkspace: '/w',
        baseDir: tmp,
        runId: '44444444444444444444444444444444',
        stderr: () => {},
        policy: { stableAcquireBudgetMs: 0 },
      });

      expect(fallback.getStatus().mode).toBe('fallback');
      expect(existsSync(symlinkFamily)).toBe(false);
      expect(existsSync(regularFamily)).toBe(true);
      await fallback.close();
      await stable.close();
    },
  );

  // 【補足】古いファミリーの掃除（rm）に失敗した場合は、新しい fallback ファミリーを作らず stderr-only に縮退する
  // （掃除できないまま増やすとディスクを無制限に使ってしまうため）。
  it('refuses a new fallback family when cleanup fails', async () => {
    const stable = await createLogger({
      boundWorkspace: '/w',
      baseDir: tmp,
      runId: '11111111111111111111111111111111',
      stderr: () => {},
      policy: { stableAcquireBudgetMs: 0 },
    });
    const inactive = await createLogger({
      boundWorkspace: '/w',
      baseDir: tmp,
      runId: '22222222222222222222222222222222',
      stderr: () => {},
      policy: { stableAcquireBudgetMs: 0 },
    });
    await inactive.close();
    const extraDir = path.join(
      tmp,
      'daemon',
      'runs',
      'run-33333333333333333333333333333333',
    );
    await fsPromises.mkdir(extraDir, { mode: 0o700 });
    await fsPromises.writeFile(path.join(extraDir, 'daemon.log'), 'old\n');

    const logger = await createLogger({
      boundWorkspace: '/w',
      baseDir: tmp,
      runId: '44444444444444444444444444444444',
      stderr: () => {},
      policy: { stableAcquireBudgetMs: 0 },
      fs: {
        ...fsPromises,
        rm: async (target, options) => {
          if (String(target) === extraDir) throw new Error('cleanup failed');
          return fsPromises.rm(target, options);
        },
      },
    });
    expect(logger.getStatus()).toMatchObject({
      mode: 'stderr-only',
      health: 'degraded',
      issues: ['init_failed'],
    });
    expect(
      existsSync(
        path.join(
          tmp,
          'daemon',
          'runs',
          'run-44444444444444444444444444444444',
        ),
      ),
    ).toBe(false);
    await stable.close();
  });

  // 【補足】runId が稼働中のファミリーと衝突した場合でも、既存のファミリーを削除せず、新しいロガーは stderr-only に縮退する。
  // 既存のロガー（live）は引き続き自分のファイルに書けること。
  it('does not delete an existing live family when a run id collides', async () => {
    const stable = await createLogger({
      boundWorkspace: '/w',
      baseDir: tmp,
      runId: '11111111111111111111111111111111',
      stderr: () => {},
      policy: { stableAcquireBudgetMs: 0 },
    });
    const live = await createLogger({
      boundWorkspace: '/w',
      baseDir: tmp,
      runId: '22222222222222222222222222222222',
      stderr: () => {},
      policy: { stableAcquireBudgetMs: 0 },
    });
    const livePath = live.getLogPath();

    const collided = await createLogger({
      boundWorkspace: '/w',
      baseDir: tmp,
      runId: '22222222222222222222222222222222',
      stderr: () => {},
      policy: { stableAcquireBudgetMs: 0 },
    });

    expect(collided.getStatus()).toMatchObject({
      mode: 'stderr-only',
      health: 'degraded',
      issues: ['init_failed'],
    });
    expect(existsSync(path.dirname(livePath))).toBe(true);
    live.info('still owned');
    await live.flush();
    expect(readFileSync(livePath, 'utf8')).toContain('still owned');
    await live.close();
    await stable.close();
  });

  // 【補足】maintenance リースが取得直後に乗っ取られた（onCompromised が呼ばれた）場合は、fallback ファミリーを
  // 割り当てずに stderr-only に縮退し、maintenance リースは解放すること。
  // acquireLock の 1 回目（stable）は ELOCKED で失敗させ、2 回目（maintenance）で即座に onCompromised を発火させている。
  it('does not allocate a family after the maintenance lease is compromised', async () => {
    let acquireCalls = 0;
    const releaseMaintenance = vi.fn(async () => {});
    const logger = await createLogger({
      boundWorkspace: '/w',
      baseDir: tmp,
      runId: '11111111111111111111111111111111',
      stderr: () => {},
      policy: { stableAcquireBudgetMs: 0 },
      fs: { ...fsPromises, chmod: async () => {} },
      acquireLock: vi.fn(async (_target: string, options: unknown) => {
        acquireCalls += 1;
        if (acquireCalls === 1) {
          throw Object.assign(new Error('stable busy'), { code: 'ELOCKED' });
        }
        (options as { onCompromised: (error: Error) => void }).onCompromised(
          new Error('maintenance lost'),
        );
        return releaseMaintenance;
      }) as never,
    });

    expect(logger.getStatus()).toMatchObject({
      mode: 'stderr-only',
      health: 'degraded',
      issues: ['init_failed'],
    });
    expect(
      readdirSync(path.join(tmp, 'daemon', 'runs')).filter((name) =>
        name.startsWith('run-'),
      ),
    ).toEqual([]);
    expect(releaseMaintenance).toHaveBeenCalledOnce();
  });
});
