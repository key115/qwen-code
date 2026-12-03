/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { performance } from 'node:perf_hooks';
import { runLogger } from '../utils/runLogger.js';
import {
  STARTUP_SLOW_THRESHOLD_MS,
  StartupDiagnostics,
  startupPathKind,
} from './startupDiagnostics.js';

// 【補足】このファイルの役割: 起動処理の診断ログ（StartupDiagnostics）のテスト。
// StartupDiagnostics は、起動中の各処理（メモリファイル読み込み、スキル初期化、MCP 接続待ちなど）を
// phase()（常に開始/終了をログ）や operation()（遅い・失敗したときだけログ）で包み、
// 5 秒（STARTUP_SLOW_THRESHOLD_MS）以上かかったら 'still_pending' を 1 回だけ記録する。
// 本体は src/config/config.ts の起動処理から使われる。ここでは主に次を保証する:
//   - 包んだ Promise をそのまま返し、結果・例外・待ち状態を一切変えない（診断が本処理に影響しない）
//   - タイマーを必ず片付け、プロセス終了を妨げない（unref）
//   - ログにファイルパスやエラーメッセージなどの個人情報を含めない
// 【補足】runLogger をモックし、log の第 2 引数（記録されるイベントオブジェクト）を events() で取り出して検証する。
vi.mock('../utils/runLogger.js', () => ({ runLogger: { log: vi.fn() } }));

// 【補足】外から resolve / reject できる Promise を作るヘルパー（Deferred パターン）。
// 「処理がまだ終わっていない」状態をテストで自由に作り、任意のタイミングで完了させるために使う。
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const events = () => vi.mocked(runLogger.log).mock.calls.map((call) => call[1]);

describe('StartupDiagnostics', () => {
  const diagnostics = new StartupDiagnostics(
    'session',
    String.raw`\\server\share\project`,
  );

  // 【補足】UNC パス（Windows のネットワーク共有 \\server\share）を作業ディレクトリにした診断器を全テストで共有する。
  // ログに 'unc' という種別だけが出て、パスそのもの（server, project）は出ないことを確認するため。

  // 【補足】偽タイマー（fake timers）で時間を手動で進められるようにし、performance.now() も
  // 偽の Date.now() に連動させる。これで「120 秒経過」なども一瞬でテストできる。
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(performance, 'now').mockImplementation(() => Date.now());
    vi.mocked(runLogger.log).mockReset();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  // 【補足】phase() は action を即座に（同期的に）1 回呼び、返ってきた Promise をラップせずそのまま返すこと、
  // 開始時に 'started' を記録し、完了後に 'finished' を記録してタイマーを解除することを検証する。
  // 完了後に閾値ぶん時間を進めても still_pending が出ない（タイマーが残っていない）ことも確認する。
  it('starts immediately, returns the original promise and clears its timer', async () => {
    const task = deferred<object>();
    const action = vi.fn(() => task.promise);
    const observed = diagnostics.phase('memory.refresh', action);
    expect(action).toHaveBeenCalledOnce();
    expect(observed).toBe(task.promise);
    expect(events()).toEqual([
      expect.objectContaining({
        event: 'started',
        name: 'memory.refresh',
        workspace_path_kind: 'unc',
      }),
    ]);
    const value = {};
    task.resolve(value);
    await expect(observed).resolves.toBe(value);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(STARTUP_SLOW_THRESHOLD_MS);
    expect(events()).toHaveLength(2);
    expect(events()[1]).toMatchObject({
      event: 'finished',
      status: 'resolved',
    });
  });

  // 【補足】詰まった処理（120 秒終わらない operation）でも:
  //   - 'still_pending' は 5 秒時点で 1 回だけ出る（定期的なハートビートではない）
  //   - 診断側がタイムアウトで勝手に完了・キャンセルさせない（settled が false のまま）
  //   - 最終的に完了すると、閾値超えなので operation でも 'finished'（所要 120 秒）が記録される
  it('reports a stuck operation only once without settling or cancelling it', async () => {
    const task = deferred<void>();
    let settled = false;
    const observed = diagnostics.operation(
      'memory.discover_paths',
      () => task.promise,
    );
    void observed.then(() => {
      settled = true;
    });
    expect(events()).toEqual([]);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(settled).toBe(false);
    expect(events()).toEqual([
      expect.objectContaining({
        event: 'still_pending',
        name: 'memory.discover_paths',
        duration_ms: 5_000,
      }),
    ]);
    task.resolve();
    await observed;
    expect(events()[1]).toMatchObject({
      event: 'finished',
      status: 'resolved',
      duration_ms: 120_000,
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  // 【補足】速く終わる operation はログを一切出さない（ログ量を抑えるため）こと、
  // phase のログにも作業ディレクトリのパス文字列（server, project）が含まれないことを検証する。
  it('does not log fast sub-operations or include a private path', async () => {
    await diagnostics.operation('memory.read_contents', () =>
      Promise.resolve(),
    );
    expect(events()).toEqual([]);
    await diagnostics.phase('memory.refresh', () => Promise.resolve());
    expect(JSON.stringify(events())).not.toContain('server');
    expect(JSON.stringify(events())).not.toContain('project');
  });

  // 【補足】失敗した場合も同じ Promise・同じ Error オブジェクトがそのまま伝わること、
  // status: 'rejected' が記録されるがエラーメッセージ（ファイル名などを含みうる）はログに出ないことを検証する。
  it('preserves the exact rejection and clears the timer', async () => {
    const error = new Error('private filename');
    const promise = Promise.reject(error);
    const observed = diagnostics.phase('skills.initialize', () => promise);
    expect(observed).toBe(promise);
    await expect(observed).rejects.toBe(error);
    expect(events()[1]).toMatchObject({
      event: 'finished',
      status: 'rejected',
    });
    expect(JSON.stringify(events())).not.toContain('private filename');
    expect(vi.getTimerCount()).toBe(0);
  });

  // 【補足】action が Promise を返す前に同期的に throw した場合も、例外がそのまま呼び出し元へ投げ直され、
  // 'rejected' が記録されタイマーが残らないことを検証する。
  it('preserves synchronous exceptions and clears the timer', () => {
    const error = new Error('sync');
    expect(() =>
      diagnostics.phase('memory.refresh', () => {
        throw error;
      }),
    ).toThrow(error);
    expect(events()[1]).toMatchObject({
      event: 'finished',
      status: 'rejected',
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  // 【補足】ログ書き込み自体が例外を投げても（ディスク満杯などを想定）、本処理の成功・失敗・待機に影響しないこと。
  // 本体側は log 呼び出しを try/catch で握りつぶしている。
  it('does not let logging failures change success, failure or pending tasks', async () => {
    vi.mocked(runLogger.log).mockImplementation(() => {
      throw new Error('writer failed');
    });
    const task = deferred<void>();
    const observed = diagnostics.phase('memory.refresh', () => task.promise);
    await vi.advanceTimersByTimeAsync(STARTUP_SLOW_THRESHOLD_MS);
    task.resolve();
    await expect(observed).resolves.toBeUndefined();
    const error = new Error('original');
    await expect(
      diagnostics.phase('skills.initialize', () => Promise.reject(error)),
    ).rejects.toBe(error);
    expect(vi.getTimerCount()).toBe(0);
  });

  // 【補足】同じ処理を「実行（skills.initialize）」と、後から始めた「残りの待ち時間（skills.wait）」で別々に計測できること。
  // 例: 初期化開始から 2 秒後に待ち始め、さらに 1 秒で完了 → initialize は 3 秒、wait は 1 秒。
  // 起動のどこで時間を使ったかを、重複計上せずに切り分けるための仕様。
  it('measures execution separately from the later remaining wait', async () => {
    const task = deferred<void>();
    diagnostics.phase('skills.initialize', () => task.promise);
    await vi.advanceTimersByTimeAsync(2_000);
    diagnostics.phase('skills.wait', () => task.promise);
    await vi.advanceTimersByTimeAsync(1_000);
    task.resolve();
    await task.promise;
    expect(events()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          event: 'finished',
          name: 'skills.initialize',
          duration_ms: 3_000,
        }),
        expect.objectContaining({
          event: 'finished',
          name: 'skills.wait',
          duration_ms: 1_000,
        }),
      ]),
    );
  });

  // 【補足】診断用タイマーが unref されている（hasRef() が false）ことを確認する。
  // Node はアクティブなタイマーがあるとプロセスを終了しないため、unref しないと診断のせいで終了が遅れる。
  it('unrefs the diagnostic timer', async () => {
    const spy = vi.spyOn(globalThis, 'setTimeout');
    await diagnostics.phase('memory.refresh', () => Promise.resolve());
    const timer = spy.mock.results[0].value as NodeJS.Timeout;
    expect(timer.hasRef()).toBe(false);
  });

  // 【補足】phase() の第 3 引数 describe で、結果から属性（例: MCP 待ちの結末や残り件数）を作り、
  // 'finished' ログとオブザーバー（onObservation コールバック）の両方に付けられることを検証する。
  // describe が event: 'spoofed' を返しても、ログの event は 'finished' のまま上書きされない
  // （予約済みの項目は属性より後に設定される）。オブザーバーには describe の結果がそのまま渡る。
  it('adds described result attributes to the finished record and observation', async () => {
    const observer = vi.fn();
    const observed = new StartupDiagnostics('session', '/repo', observer);
    const result = { outcome: 'budget_exhausted', pending: 2 };
    await expect(
      observed.phase(
        'mcp.wait',
        () => Promise.resolve(result),
        (value) => ({ outcome: value.outcome, pending_after: value.pending, event: 'spoofed' }),
      ),
    ).resolves.toBe(result);
    expect(events()[1]).toMatchObject({
      event: 'finished',
      name: 'mcp.wait',
      outcome: 'budget_exhausted',
      pending_after: 2,
    });
    expect(observer).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'mcp.wait',
        status: 'resolved',
        attrs: { outcome: 'budget_exhausted', pending_after: 2, event: 'spoofed' },
      }),
    );
  });

  // 【補足】describe が例外を投げても無視され、結果と 'finished' ログは通常どおりになること。
  it('ignores describe failures', async () => {
    const value = {};
    await expect(
      diagnostics.phase('mcp.wait', () => Promise.resolve(value), () => {
        throw new Error('describe failed');
      }),
    ).resolves.toBe(value);
    expect(events()[1]).toMatchObject({ event: 'finished', status: 'resolved' });
  });

  // 【補足】失敗した処理には結果の値が無いので、describe は呼ばれないこと。
  it('does not describe a rejected task', async () => {
    const describe = vi.fn(() => ({}));
    const error = new Error('failed');
    await expect(
      diagnostics.phase('mcp.wait', () => Promise.reject(error), describe),
    ).rejects.toBe(error);
    expect(describe).not.toHaveBeenCalled();
  });
});

// 【補足】作業ディレクトリのパスを、ディスクに触れず文字列だけで（lexically）種別分けする関数のテスト。
// ネットワーク共有（unc）上での起動が遅いといった傾向を、パス自体をログに出さずに分析するために使う。
// it.each はパラメータ化テスト（JUnit の @ParameterizedTest 相当）で、%s に各行の値が入る。
//   - \\host\share, //host/share, \\?\UNC\... → 'unc'（ネットワーク共有）
//   - \\?\C:\..., Z:\... → 'windows_drive'
//   - / 始まり → 'posix'、それ以外（相対パス） → 'other'
describe('startupPathKind', () => {
  it.each([
    [String.raw`\\host\share\project`, 'unc'],
    ['//host/share/project', 'unc'],
    [String.raw`\\?\UNC\host\share\project`, 'unc'],
    [String.raw`\\?\C:\project`, 'windows_drive'],
    [String.raw`Z:\project`, 'windows_drive'],
    ['/mnt/network/project', 'posix'],
    ['relative/path', 'other'],
  ])('classifies %s lexically as %s', (value, expected) => {
    expect(startupPathKind(value)).toBe(expected);
  });
});
