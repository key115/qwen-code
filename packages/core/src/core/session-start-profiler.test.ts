/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionStartSource } from '../hooks/types.js';
import {
  SESSION_START_PROFILE_ENV,
  createSessionStartProfiler,
  type SessionStartProfileRecord,
} from './session-start-profiler.js';

// 【補足】このファイルの役割: session-start-profiler.ts（セッション開始処理の段階ごとの所要時間を計測し、
// 環境変数で有効化したときだけ JSONL ファイルへ追記する診断用プロファイラー）のユニットテスト。
// 本体は packages/core/src/core/client.ts の startChat() から使われる。検証の観点は次の 3 つ:
// 1. 計測の正しさ（同期/非同期段階、丸め、累積、失敗段階の記録、finish の二重呼び出し）
// 2. 失敗に強いこと（書き込み・ログ・時刻取得が失敗してもセッション開始を妨げない＝例外を外へ出さない）
// 3. ファイル出力の安全性（権限 0700/0600、機密情報を含めない、シンボリックリンク経由の書き込み拒否）
// 時刻は注入した偽の時計（clockFrom）で決定的にし、実ファイル書き込みは一時ディレクトリで行う。

// 【補足】デバッグロガーのモック。vi.mock() のファクトリは import より前に巻き上げられるため、
// そこで参照するオブジェクトは vi.hoisted() で先に作る必要がある。
const debugLoggerMock = vi.hoisted(() => ({
  debug: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  isEnabled: vi.fn(() => true),
  warn: vi.fn(),
}));

vi.mock('../utils/debugLogger.js', () => ({
  createDebugLogger: vi.fn(() => debugLoggerMock),
}));

// 【補足】台本どおりの時刻を返す偽の時計。呼ばれるたびに values の先頭から 1 つずつ返し、
// 尽きた後は最後の値を返し続ける。例: [10, 12, 15] → 10, 12, 15, 15, …
// プロファイラーは生成時・各段階の開始/終了時・finish 時に now() を呼ぶので、差分が期待する所要時間になる。
function clockFrom(values: number[]) {
  let last = values[values.length - 1] ?? 0;
  return vi.fn(() => {
    const next = values.shift();
    if (next !== undefined) {
      last = next;
    }
    return last;
  });
}

// 【補足】createSessionStartProfiler の第 2 引数（オプション）の型を取り出す。
// `Parameters<typeof f>[1]` は f の第 2 引数の型、`NonNullable<T>` は T から undefined/null を除いた型。
type ProfilerOptions = NonNullable<
  Parameters<typeof createSessionStartProfiler>[1]
>;
const T0 = () => new Date('2026-07-06T00:00:00.000Z');
const T1 = () => new Date('2026-07-06T12:34:56.789Z');

/** Enabled profiler on a scripted clock that collects its records in memory. （台本どおりの時計で動き、記録をメモリ上に集める有効状態のプロファイラーを作る。） */
function profile(
  source: SessionStartSource,
  now: number[],
  opts: ProfilerOptions = {},
) {
  const records: SessionStartProfileRecord[] = [];
  const profiler = createSessionStartProfiler(source, {
    enabled: true,
    now: clockFrom(now),
    writeRecord: (record) => records.push(record),
    getTimestamp: T0,
    ...opts,
  });
  return { profiler, records };
}

// 【補足】「書き込み失敗」がデバッグログに出たことを検証するヘルパー。
// 既定では、Error 由来のオブジェクト（name: 'Error'）がペイロードとして渡されたことを部分一致で確認する。
const expectWriteFailed = (
  payload: unknown = expect.objectContaining({ name: 'Error' }),
) =>
  expect(debugLoggerMock.debug).toHaveBeenCalledWith(
    'session-start-profiler write failed',
    payload,
  );

interface RuntimeDirCtx {
  runtimeDir: string;
  perfDir: string;
  profilePath: string;
  /** Env-enabled Clear profiler with the real JSONL writer. （環境変数で有効化され、本物の JSONL 書き込み処理を使う Clear 用プロファイラー。） */
  start: (now: number[]) => ReturnType<typeof createSessionStartProfiler>;
}

/**
 * Runs `body` against a temp QWEN_RUNTIME_DIR with profiling enabled by env.
 * `noFollowless` reloads the module with O_NOFOLLOW stubbed away (the Windows
 * flag set).
 *
 * 日本語
 * 一時的な QWEN_RUNTIME_DIR を用意し、環境変数でプロファイリングを有効にした状態で `body` を実行する。
 * `noFollowless` が true なら、O_NOFOLLOW を無効化した状態（Windows のフラグ構成）でモジュールを読み込み直す。
 *
 * 【補足】手順: 1. mkdtemp で一時ディレクトリ作成 → 2. vi.stubEnv で環境変数を差し替え →
 * 3.（noFollowless 時）vi.resetModules() でモジュールキャッシュを捨て、vi.doMock で node:fs の constants を
 * 書き換えてから動的 import で読み込み直す → 4. body 実行 → 5. finally でモックを戻し一時ディレクトリを削除。
 * vi.doMock は vi.mock と違い巻き上げられないので、テスト途中で条件付きにモックできる。
 */
async function withRuntimeDir(
  body: (ctx: RuntimeDirCtx) => Promise<void>,
  noFollowless = false,
) {
  const runtimeDir = await mkdtemp(join(tmpdir(), 'session-start-profiler-'));
  vi.stubEnv('QWEN_RUNTIME_DIR', runtimeDir);
  vi.stubEnv(SESSION_START_PROFILE_ENV, '1');
  if (noFollowless) {
    vi.resetModules();
    vi.doMock('node:fs', async (importOriginal) => {
      const actual = await importOriginal<typeof import('node:fs')>();
      return {
        ...actual,
        constants: { ...actual.constants, O_NOFOLLOW: undefined },
      };
    });
  }

  try {
    const create = noFollowless
      ? (await import('./session-start-profiler.js')).createSessionStartProfiler
      : createSessionStartProfiler;
    const perfDir = join(runtimeDir, 'session-start-perf');
    await body({
      runtimeDir,
      perfDir,
      profilePath: join(perfDir, 'session-start-2026-07-06.jsonl'),
      start: (now) =>
        create(SessionStartSource.Clear, {
          now: clockFrom(now),
          getTimestamp: T1,
        }),
    });
  } finally {
    if (noFollowless) {
      vi.doUnmock('node:fs');
      vi.resetModules();
    }
    await rm(runtimeDir, { recursive: true, force: true });
  }
}

/** Plants a symlink at the profile path; finish() must not write through it. （プロファイルのパスにシンボリックリンクを仕込む。finish() はそのリンクを通して書き込んではならない。） */
// 【補足】リンク先の 'sentinel' ファイルの内容が変わらず、書き込み失敗がログされることを確認する。
// 攻撃者がリンクを仕込んで任意ファイルへ追記させる（シンボリックリンク攻撃）のを防ぐための検証。
const expectSymlinkedFileRefused = (noFollowless: boolean) =>
  withRuntimeDir(async ({ runtimeDir, perfDir, profilePath, start }) => {
    const targetPath = join(runtimeDir, 'target.jsonl');
    await mkdir(perfDir);
    await writeFile(targetPath, 'sentinel', 'utf8');
    await symlink(targetPath, profilePath);

    expect(() => start([10, 20]).finish({ ok: true })).not.toThrow();

    await expect(readFile(targetPath, 'utf8')).resolves.toBe('sentinel');
    expectWriteFailed();
  }, noFollowless);

describe('session-start-profiler', () => {
  // 【補足】Windows ではシンボリックリンク作成に権限が要るため、リンクを使うテストはスキップする。
  const itNoSymlink = process.platform === 'win32' ? it.skip : it;

  beforeEach(() => {
    debugLoggerMock.debug.mockReset();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // 【補足】無効時は Null Object として振る舞うこと: 渡した関数をそのまま実行して結果・例外・Promise を
  // そのまま返し（同じ Promise オブジェクトを返す点まで確認）、時刻も読まず記録も書かない。
  it('is a no-op when disabled', async () => {
    const now = vi.fn(() => {
      throw new Error('disabled profiler should not read time');
    });
    const writeRecord = vi.fn();
    const profiler = createSessionStartProfiler(SessionStartSource.Startup, {
      enabled: false,
      now,
      writeRecord,
      getTimestamp: T0,
    });

    await expect(
      profiler.time('tool_registry_warm', async () => 'ok'),
    ).resolves.toBe('ok');
    const existingPromise = Promise.resolve('same-promise');
    expect(profiler.time('same_promise', () => existingPromise)).toBe(
      existingPromise,
    );
    const disabledError = new Error('disabled failure');
    await expect(
      profiler.time('disabled_error', () => {
        throw disabledError;
      }),
    ).rejects.toBe(disabledError);
    expect(profiler.timeSync('system_instruction', () => 42)).toBe(42);
    profiler.finish({ ok: true });

    expect(profiler.enabled).toBe(false);
    expect(now).not.toHaveBeenCalled();
    expect(writeRecord).not.toHaveBeenCalled();
  });

  // 【補足】環境変数は値がちょうど '1' のときだけ有効。'true' や '0'、空文字列では無効のままで、
  // 有効化ログ（debug）も出さないこと。
  it.each(['true', '0', ''])(
    'stays disabled when env var is set to %j',
    (envValue) => {
      vi.stubEnv(SESSION_START_PROFILE_ENV, envValue);
      const now = vi.fn(() => {
        throw new Error('disabled profiler should not read time');
      });
      const writeRecord = vi.fn();

      const profiler = createSessionStartProfiler(SessionStartSource.Startup, {
        now,
        writeRecord,
      });
      profiler.finish({ ok: true });

      expect(profiler.enabled).toBe(false);
      expect(now).not.toHaveBeenCalled();
      expect(writeRecord).not.toHaveBeenCalled();
      expect(debugLoggerMock.debug).not.toHaveBeenCalled();
    },
  );

  // 【補足】有効時、非同期段階（time）と同期段階（timeSync）の所要時間と、finish に渡した付帯情報が
  // 1 件の記録にまとまること。時計 [10,12,15,16,21,30] → 開始 10、initial_chat_history = 15-12 = 3、
  // system_instruction = 21-16 = 5、合計 totalMs = 30-10 = 20。
  it('records sync and async stages when enabled', async () => {
    const { profiler, records } = profile(
      SessionStartSource.Resume,
      [10, 12, 15, 16, 21, 30],
      { sessionId: 'session-123' },
    );

    await expect(
      profiler.time('initial_chat_history', async () => 'history'),
    ).resolves.toBe('history');
    expect(profiler.timeSync('system_instruction', () => 'system')).toBe(
      'system',
    );
    profiler.finish({
      ok: true,
      extraHistoryLength: 3,
      historyLength: 4,
      snapshotEntryCount: 2,
      deferredReminderCount: 1,
    });

    expect(records).toEqual([
      {
        timestamp: '2026-07-06T00:00:00.000Z',
        source: 'resume',
        ok: true,
        sessionId: 'session-123',
        totalMs: 20,
        stages: { initial_chat_history: 3, system_instruction: 5 },
        extraHistoryLength: 3,
        historyLength: 4,
        snapshotEntryCount: 2,
        deferredReminderCount: 1,
      },
    ]);
    expect(debugLoggerMock.debug).toHaveBeenCalledWith(
      'session-start-profiler enabled',
      { source: 'resume' },
    );
  });

  // 【補足】所要時間は小数第 2 位に丸めること（例: 100.678 - 100.222 = 0.456 → 0.46）。
  it('rounds elapsed durations to two decimal places', async () => {
    const { profiler, records } = profile(
      SessionStartSource.Resume,
      [100.111, 100.222, 100.678, 101.111, 102.345, 102.789],
    );

    await profiler.time('initial_chat_history', async () => undefined);
    profiler.timeSync('system_instruction', () => undefined);
    profiler.finish({ ok: true });

    expect(records[0]).toMatchObject({
      ok: true,
      totalMs: 2.68,
      stages: { initial_chat_history: 0.46, system_instruction: 1.23 },
    });
  });

  // 【補足】同じ段階名を複数回計測すると合計されること（(15-12) + (23-18) = 8）。
  it('accumulates repeated stage durations', () => {
    const { profiler, records } = profile(
      SessionStartSource.Clear,
      [10, 12, 15, 18, 23, 30],
    );

    expect(profiler.timeSync('system_instruction', () => 'first')).toBe(
      'first',
    );
    expect(profiler.timeSync('system_instruction', () => 'second')).toBe(
      'second',
    );
    profiler.finish({ ok: true });

    expect(records[0]).toMatchObject({
      ok: true,
      totalMs: 20,
      stages: { system_instruction: 8 },
    });
  });

  // 【補足】非同期段階で例外が起きても、同じ例外をそのまま呼び出し元へ再送出し、
  // 失敗までの所要時間と失敗段階名（failedStage）を記録すること。
  it('rethrows stage errors and preserves the failed stage', async () => {
    const { profiler, records } = profile(
      SessionStartSource.Startup,
      [100, 110, 125, 130],
    );
    const error = new Error('setTools failed');

    await expect(
      profiler.time('set_tools', async () => {
        throw error;
      }),
    ).rejects.toBe(error);
    profiler.finish({ ok: false });

    expect(records[0]).toMatchObject({
      ok: false,
      totalMs: 30,
      stages: { set_tools: 15 },
      failedStage: 'set_tools',
    });
  });

  // 【補足】複数の段階が失敗した場合、failedStage には最初に失敗した段階を残すこと（根本原因を指すため）。
  it('preserves the first failed stage', async () => {
    const { profiler, records } = profile(
      SessionStartSource.Startup,
      [100, 110, 115, 120, 130, 140],
    );

    await expect(
      profiler.time('stage_a', async () => {
        throw new Error('stage a failed');
      }),
    ).rejects.toThrow('stage a failed');
    await expect(
      profiler.time('stage_b', async () => {
        throw new Error('stage b failed');
      }),
    ).rejects.toThrow('stage b failed');
    profiler.finish({ ok: false });

    expect(records[0]).toMatchObject({
      ok: false,
      totalMs: 40,
      stages: { stage_a: 5, stage_b: 10 },
      failedStage: 'stage_a',
    });
  });

  // 【補足】同期段階（timeSync）の例外でも同様に再送出と失敗段階の記録が行われること。
  it('rethrows sync stage errors and preserves the failed stage', () => {
    const { profiler, records } = profile(
      SessionStartSource.Startup,
      [100, 110, 120, 130],
    );
    const error = new Error('system instruction failed');

    expect(() =>
      profiler.timeSync('system_instruction', () => {
        throw error;
      }),
    ).toThrow(error);
    profiler.finish({ ok: false });

    expect(records[0]).toMatchObject({
      ok: false,
      totalMs: 30,
      stages: { system_instruction: 10 },
      failedStage: 'system_instruction',
    });
  });

  // 【補足】finish() を 2 回呼んでも記録は最初の 1 件だけで、渡していない付帯情報のキーは記録に現れないこと。
  it('writes at most one record when finish is called multiple times', () => {
    const { profiler, records } = profile(SessionStartSource.Clear, [1, 2, 3]);

    profiler.finish({ ok: true });
    profiler.finish({ ok: false });

    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ ok: true, totalMs: 1 });
    for (const key of [
      'extraHistoryLength',
      'historyLength',
      'snapshotEntryCount',
      'deferredReminderCount',
      'failedStage',
    ]) {
      expect(records[0]).not.toHaveProperty(key);
    }
  });

  // 【補足】書き込み処理が失敗（ディスクフル ENOSPC）しても finish() は例外を投げず、
  // エラーの name・message・code をデバッグログに残すこと。
  // `Object.assign(new Error(...), { code })` は Node.js のシステムエラーのように code を持つ Error を作る書き方。
  it('does not throw when the output writer fails', () => {
    const { profiler } = profile(SessionStartSource.Clear, [1, 2], {
      writeRecord: () => {
        throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
      },
    });

    expect(() => profiler.finish({ ok: true })).not.toThrow();
    expectWriteFailed({ name: 'Error', message: 'disk full', code: 'ENOSPC' });
  });

  // 【補足】書き込み失敗を報告するデバッグログ自体も失敗した場合でも、例外を外に出さないこと。
  it('does not throw when recovery debug logging fails', () => {
    const { profiler } = profile(SessionStartSource.Clear, [1, 2], {
      writeRecord: () => {
        throw new Error('disk full');
      },
    });
    debugLoggerMock.debug.mockImplementation(() => {
      throw new Error('debug log failed');
    });

    expect(() => profiler.finish({ ok: true })).not.toThrow();
  });

  // 【補足】生成時の「有効化しました」ログが失敗しても、プロファイラーの生成は成功し有効のままであること。
  it('does not throw when enabled debug logging fails', () => {
    debugLoggerMock.debug.mockImplementation(() => {
      throw new Error('debug log failed');
    });
    let profiler: ReturnType<typeof createSessionStartProfiler> | undefined;

    expect(() => {
      profiler = profile(SessionStartSource.Clear, [1, 2], {
        writeRecord: vi.fn(),
      }).profiler;
    }).not.toThrow();
    expect(profiler?.enabled).toBe(true);
  });

  // 【補足】finish() で記録を組み立てる途中（タイムスタンプ取得）が失敗しても例外を出さず、何も書き込まないこと。
  it('does not throw when finish metadata collection fails', () => {
    const writeRecord = vi.fn();
    const { profiler } = profile(SessionStartSource.Clear, [1, 2], {
      writeRecord,
      getTimestamp: () => {
        throw new Error('clock failed');
      },
    });

    expect(() => profiler.finish({ ok: false })).not.toThrow();
    expect(writeRecord).not.toHaveBeenCalled();
  });

  // 【補足】本物の書き込み処理で、
  // - 日付入りのファイル名（session-start-YYYY-MM-DD.jsonl）で 1 ファイルだけ作られる
  // - （Windows 以外で）ディレクトリは 0700、ファイルは 0600 の権限（所有者のみ読み書き可）
  // - 記録にセッション ID・プロンプト・パス・フック出力・ツール名などの機密になり得る情報を含めない
  // ことを確認する。`mode & 0o777` は stat のモード値から権限ビットだけを取り出す計算。
  it('writes bounded JSONL without sensitive fields', () =>
    withRuntimeDir(async ({ perfDir, profilePath, start }) => {
      const profiler = start([10, 15, 20, 30]);
      profiler.timeSync('system_instruction', () => 'system');
      profiler.finish({
        ok: true,
        extraHistoryLength: 0,
        historyLength: 1,
        snapshotEntryCount: 0,
        deferredReminderCount: 0,
      });

      expect(await readdir(perfDir)).toEqual([
        'session-start-2026-07-06.jsonl',
      ]);
      if (process.platform !== 'win32') {
        expect((await stat(perfDir)).mode & 0o777).toBe(0o700);
        expect((await stat(profilePath)).mode & 0o777).toBe(0o600);
      }
      const raw = await readFile(profilePath, 'utf8');
      const record = JSON.parse(raw.trim()) as SessionStartProfileRecord;
      const serialized = JSON.stringify(record);

      expect(record).toMatchObject({
        timestamp: '2026-07-06T12:34:56.789Z',
        source: 'clear',
        ok: true,
        totalMs: 20,
        stages: { system_instruction: 5 },
      });
      expect(record).not.toHaveProperty('sessionId');
      for (const secret of [
        'prompt',
        '/test/',
        'test-session-id',
        'hook output',
        'tool name',
      ]) {
        expect(serialized).not.toContain(secret);
      }
    }));

  // 【補足】O_NOFOLLOW フラグが無い環境（Windows 相当）でも書き込みが成功し、エラーログが出ないこと。
  it('writes profile records when O_NOFOLLOW is unavailable', () =>
    withRuntimeDir(async ({ profilePath, start }) => {
      start([10, 20]).finish({ ok: true });

      const raw = await readFile(profilePath, 'utf8');
      expect(JSON.parse(raw.trim())).toMatchObject({ ok: true });
      expect(debugLoggerMock.error).not.toHaveBeenCalled();
    }, true));

  // 【補足】既存の JSONL ファイルがあれば上書きせず末尾に 1 行追記すること。
  it('appends to an existing JSONL file', () =>
    withRuntimeDir(async ({ perfDir, profilePath, start }) => {
      await mkdir(perfDir);
      await writeFile(profilePath, '{"existing":true}\n', 'utf8');

      const profiler = start([10, 15, 20]);
      profiler.timeSync('system_instruction', () => undefined);
      profiler.finish({ ok: true });

      const lines = (await readFile(profilePath, 'utf8')).trim().split('\n');
      expect(lines).toHaveLength(2);
      expect(JSON.parse(lines[0]!)).toEqual({ existing: true });
      expect(JSON.parse(lines[1]!)).toMatchObject({
        timestamp: '2026-07-06T12:34:56.789Z',
        source: 'clear',
        ok: true,
        stages: { system_instruction: 5 },
      });
    }));

  // 【補足】出力ファイルの位置にシンボリックリンクがある場合、リンク先へ書き込まないこと（通常環境）。
  itNoSymlink('does not write through a symlinked JSONL file', () =>
    expectSymlinkedFileRefused(false),
  );

  // The cross-product the two sibling tests miss: O_NOFOLLOW stubbed away (the
  // Windows flag set) AND a symlink planted at the profile path. On Windows the
  // lstat pre-check is the ONLY guard, so this pins that
  // assertSafeExistingProfileFile still refuses the link before the open — and
  // it runs on Linux CI, where the kernel would otherwise mask it.
  //
  // 日本語
  // 2 つの兄弟テストが見逃す組み合わせ: O_NOFOLLOW を無効化した状態（Windows のフラグ構成）かつ、
  // プロファイルのパスにシンボリックリンクを仕込んだ状態。Windows では lstat による事前チェックが「唯一の」防御なので、
  // assertSafeExistingProfileFile が open の前にリンクを拒否し続けることをこのテストで固定する。
  // また、本来ならカーネル（O_NOFOLLOW）がこの問題を隠してしまう Linux の CI 上でも、このテストは実行される。
  itNoSymlink(
    'rejects a symlinked JSONL file even when O_NOFOLLOW is unavailable',
    () => expectSymlinkedFileRefused(true),
  );

  // 【補足】出力ディレクトリ（session-start-perf）自体がシンボリックリンクの場合も、リンク先ディレクトリに
  // ファイルを作らないこと（assertSafeProfileDirectory による防御）。
  itNoSymlink('does not write through a symlinked profile directory', () =>
    withRuntimeDir(async ({ runtimeDir, perfDir, start }) => {
      const targetDir = join(runtimeDir, 'target-perf');
      await mkdir(targetDir);
      await symlink(targetDir, perfDir);

      expect(() => start([10, 20]).finish({ ok: true })).not.toThrow();

      await expect(readdir(targetDir)).resolves.toEqual([]);
      expectWriteFailed();
    }),
  );
});
