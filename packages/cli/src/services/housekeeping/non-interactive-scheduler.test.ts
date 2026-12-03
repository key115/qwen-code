/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { sessionIdContext, type Config } from '@qwen-code/qwen-code-core';
import type { LoadedSettings } from '../../config/settings.js';

// 【補足】このファイルの役割: ./scheduler.ts のうち、非対話（ヘッドレス `qwen -p` など）/ ACP モード向けの
// 「OpenAI API ログの古いファイル削除（housekeeping）」部分の単体テスト。
// 対象は startNonInteractiveOpenAILogHousekeeping()（llm.tsx や acp-integration/acpAgent.ts から呼ばれる）と
// stopNonInteractiveOpenAILogHousekeeping()（終了時に呼ばれる）。
// 検証の観点: 同じログディレクトリの重複排除、異なるディレクトリの直列実行（FIFO）、ログ出力先の決め方、
// 結果ごとの再実行間隔（ロック中 1 分・失敗 10 分・完了 24 時間など）、停止時の中断と待ち時間の上限。
//
// 【補足】モック: 実際の削除処理 cleanupOldOpenAILogs と、プロセス間の重複実行を防ぐ runThrottledOnce を
// 差し替える。cleanup.js は importOriginal で本物を読み込み、cleanupOldOpenAILogs だけ置き換える（部分モック）。
// vi.mock は巻き上げられるので、その後の `import ... from './scheduler.js'` はモック済みの依存を使う。

const mocks = vi.hoisted(() => ({
  cleanupOldOpenAILogs: vi.fn(),
  runThrottledOnce: vi.fn(),
}));

vi.mock('../../utils/housekeeping/cleanup.js', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('../../utils/housekeeping/cleanup.js')
    >();
  return {
    ...actual,
    cleanupOldOpenAILogs: mocks.cleanupOldOpenAILogs,
  };
});

vi.mock('../../utils/housekeeping/throttledOnce.js', () => ({
  runThrottledOnce: mocks.runThrottledOnce,
}));

import {
  _resetNonInteractiveForTesting,
  startNonInteractiveOpenAILogHousekeeping,
  stopNonInteractiveOpenAILogHousekeeping,
} from './scheduler.js';

const MS_PER_MINUTE = 60 * 1000;
const MS_PER_HOUR = 60 * MS_PER_MINUTE;

// 【補足】テスト用 Config。getContentGeneratorConfig().openAILoggingDir でログの出力先を指定する。
function makeConfig(
  logDir: string,
  sessionId = 'housekeeping-session',
): Config {
  return {
    getContentGeneratorConfig: () => ({ openAILoggingDir: logDir }),
    getModelsConfig: () => ({ getGenerationConfig: () => ({}) }),
    getWorkingDir: () => process.cwd(),
    getSessionId: () => sessionId,
  } as unknown as Config;
}

// 【補足】テスト用の設定。OpenAI ログの保持日数（openAILogRetentionDays）は 7 日。
function makeSettings(): LoadedSettings {
  return {
    merged: { model: { openAILogRetentionDays: 7 } },
    isTrusted: true,
    system: { settings: {} },
    systemDefaults: { settings: {} },
    user: { settings: { model: { openAILogRetentionDays: 7 } } },
    workspace: { settings: {} },
  } as unknown as LoadedSettings;
}

describe('non-interactive OpenAI log housekeeping', () => {
  let qwenHome: string;

  // 【補足】各テストの前準備:
  // 1. モジュール内に残っているジョブキュー等の状態をリセット（_resetNonInteractiveForTesting）
  // 2. 一時ディレクトリを作り、QWEN_HOME をそこに向ける（実際のホームディレクトリを触らない）
  // 3. runThrottledOnce の既定動作: 渡されたタスクをすぐ実行し、false を返せば 'incomplete'、それ以外は 'completed'
  beforeEach(async () => {
    await _resetNonInteractiveForTesting();
    qwenHome = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-noninteractive-housekeeping-'),
    );
    vi.stubEnv('QWEN_HOME', qwenHome);
    mocks.cleanupOldOpenAILogs.mockReset();
    mocks.runThrottledOnce.mockReset();
    mocks.cleanupOldOpenAILogs.mockResolvedValue({
      removed: 0,
      errors: 0,
      completed: true,
    });
    mocks.runThrottledOnce.mockImplementation(
      async (_options, task: () => Promise<void | false>) =>
        (await task()) === false
          ? { status: 'incomplete' }
          : { status: 'completed' },
    );
  });

  afterEach(async () => {
    vi.useRealTimers();
    await _resetNonInteractiveForTesting();
    vi.unstubAllEnvs();
    fs.rmSync(qwenHome, { recursive: true, force: true });
  });

  // 【補足】同じログディレクトリに対して 2 回開始しても、削除処理は 1 回だけ行うこと。
  // setTimeout(0) で 1 回イベントループを回し、遅れて 2 回目が走らないことも確かめる。
  it('deduplicates the same resolved log directory', async () => {
    const logDir = path.join(qwenHome, 'logs');

    startNonInteractiveOpenAILogHousekeeping(
      makeConfig(logDir),
      makeSettings(),
    );
    startNonInteractiveOpenAILogHousekeeping(
      makeConfig(logDir),
      makeSettings(),
    );

    await vi.waitFor(() =>
      expect(mocks.cleanupOldOpenAILogs).toHaveBeenCalledOnce(),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mocks.cleanupOldOpenAILogs).toHaveBeenCalledOnce();
  });

  // 【補足】異なるディレクトリは同時に掃除せず、登録順（FIFO: 先入れ先出し）に 1 件ずつ処理すること。
  // 1 件目（first）の完了を releaseFirst で手動で解放するまで、2 件目（second）は始まらない。
  it('serializes different directories in FIFO order', async () => {
    const firstDir = path.join(qwenHome, 'first');
    const secondDir = path.join(qwenHome, 'second');
    let releaseFirst: ((value: unknown) => void) | undefined;
    mocks.cleanupOldOpenAILogs.mockImplementation(({ logDir, signal }) => {
      if (logDir === firstDir) {
        return new Promise((resolve) => {
          releaseFirst = resolve;
          signal?.addEventListener('abort', () => {
            resolve({ removed: 0, errors: 0, completed: false });
          });
        });
      }
      return Promise.resolve({ removed: 0, errors: 0, completed: true });
    });

    startNonInteractiveOpenAILogHousekeeping(
      makeConfig(firstDir),
      makeSettings(),
    );
    startNonInteractiveOpenAILogHousekeeping(
      makeConfig(secondDir),
      makeSettings(),
    );

    await vi.waitFor(() => expect(releaseFirst).toBeDefined());
    expect(mocks.cleanupOldOpenAILogs).toHaveBeenCalledTimes(1);

    releaseFirst?.({ removed: 0, errors: 0, completed: true });
    await vi.waitFor(() =>
      expect(mocks.cleanupOldOpenAILogs).toHaveBeenCalledTimes(2),
    );
    expect(mocks.cleanupOldOpenAILogs.mock.calls[1]?.[0].logDir).toBe(
      secondDir,
    );
  });

  // 【補足】sessionIdContext は「今どのセッションの処理中か」を非同期処理越しに伝える仕組み
  // （Node.js の AsyncLocalStorage。Java の ThreadLocal に近いが、async/await をまたいで引き継がれる）。
  // ログ掃除はプロセス全体の処理なので、開始したセッションのコンテキストを引き継がず undefined で動くこと。
  // 引き継ぐと、掃除処理のデバッグログが特定セッションのログファイルに混ざってしまう。
  it('keeps process-scoped cleanup outside session contexts', async () => {
    const firstDir = path.join(qwenHome, 'first');
    const secondDir = path.join(qwenHome, 'second');
    const observedContexts: Array<string | undefined> = [];
    mocks.cleanupOldOpenAILogs.mockImplementation(async () => {
      observedContexts.push(sessionIdContext.getStore());
      return { removed: 0, errors: 0, completed: true };
    });

    sessionIdContext.run('session-a', () => {
      startNonInteractiveOpenAILogHousekeeping(
        makeConfig(firstDir, 'session-a'),
        makeSettings(),
      );
    });
    sessionIdContext.run('session-b', () => {
      startNonInteractiveOpenAILogHousekeeping(
        makeConfig(secondDir, 'session-b'),
        makeSettings(),
      );
    });

    await vi.waitFor(() => expect(observedContexts).toHaveLength(2));
    expect(observedContexts).toEqual([undefined, undefined]);
  });

  it('keeps a failing start outside the spawning session context', async () => {
    // Pins the START-side sessionIdContext.exit: production starts
    // housekeeping from inside a session's context, and a target-resolution
    // failure there logs through the module debugLogger — that error line
    // must not route into the spawning session's debug file.
    //
    // 日本語
    // 開始（START）側の sessionIdContext.exit を固定するテスト。本番ではセッションのコンテキスト内から
    // ハウスキーピングを開始するため、そこで対象（ログディレクトリ）の解決に失敗すると、モジュールの
    // debugLogger 経由でエラーが記録される。そのエラー行が、開始したセッションのデバッグファイルに
    // 書き込まれてはならない。
    const observed: Array<string | undefined> = [];
    const throwingConfig = {
      getContentGeneratorConfig: () => {
        observed.push(sessionIdContext.getStore());
        throw new Error('target resolution failed');
      },
      getModelsConfig: () => ({ getGenerationConfig: () => ({}) }),
      getWorkingDir: () => process.cwd(),
      getSessionId: () => 'session-a',
    } as unknown as Config;

    sessionIdContext.run('session-a', () => {
      startNonInteractiveOpenAILogHousekeeping(throwingConfig, makeSettings());
    });

    expect(observed).toEqual([undefined]);
    expect(mocks.cleanupOldOpenAILogs).not.toHaveBeenCalled();
  });

  // 【補足】ログ出力先の決め方（その 1）: コンテンツ生成器の設定（getContentGeneratorConfig）がまだ無い場合は、
  // ModelsConfig の生成設定（getGenerationConfig）の値を使う。settings.json の値より優先されることも確認する。
  it('uses ModelsConfig as the fallback for the CLI logging directory', async () => {
    const modelLogDir = path.join(qwenHome, 'from-models-config');
    const settingsLogDir = path.join(qwenHome, 'from-settings');
    const config = {
      getContentGeneratorConfig: () => undefined,
      getModelsConfig: () => ({
        getGenerationConfig: () => ({ openAILoggingDir: modelLogDir }),
      }),
      getWorkingDir: () => process.cwd(),
    } as unknown as Config;
    const settings = makeSettings();
    settings.merged.model = {
      ...settings.merged.model,
      openAILoggingDir: settingsLogDir,
    };

    startNonInteractiveOpenAILogHousekeeping(config, settings);

    await vi.waitFor(() =>
      expect(mocks.cleanupOldOpenAILogs).toHaveBeenCalledOnce(),
    );
    expect(mocks.cleanupOldOpenAILogs.mock.calls[0]?.[0].logDir).toBe(
      modelLogDir,
    );
  });

  // 【補足】ログ出力先の決め方（その 2）: 初期化済みのコンテンツ生成器の設定があれば、それを最優先する
  // （実際に API ログを書き込んでいる場所と一致させるため）。
  it('prefers the initialized content-generator logging directory', async () => {
    const contentGeneratorLogDir = path.join(
      qwenHome,
      'from-content-generator-config',
    );
    const modelLogDir = path.join(qwenHome, 'from-models-config');
    const config = {
      getContentGeneratorConfig: () => ({
        openAILoggingDir: contentGeneratorLogDir,
      }),
      getModelsConfig: () => ({
        getGenerationConfig: () => ({ openAILoggingDir: modelLogDir }),
      }),
      getWorkingDir: () => process.cwd(),
    } as unknown as Config;

    startNonInteractiveOpenAILogHousekeeping(config, makeSettings());

    await vi.waitFor(() =>
      expect(mocks.cleanupOldOpenAILogs).toHaveBeenCalledOnce(),
    );
    expect(mocks.cleanupOldOpenAILogs.mock.calls[0]?.[0].logDir).toBe(
      contentGeneratorLogDir,
    );
  });

  // 【補足】以降は偽タイマー（vi.useFakeTimers）で時間を進め、再実行のタイミングを検証する。
  // ここでは別プロセスがロックを持っている（'locked'）場合、ちょうど 1 分後に再試行すること。
  // advanceTimersByTimeAsync(1 分 − 1ms) ではまだ呼ばれず、さらに 1ms 進めると呼ばれる、という境界の確認。
  it('retries a held lock after one minute', async () => {
    vi.useFakeTimers();
    mocks.runThrottledOnce.mockResolvedValue({ status: 'locked' });

    startNonInteractiveOpenAILogHousekeeping(
      makeConfig(path.join(qwenHome, 'logs')),
      makeSettings(),
    );
    await vi.waitFor(() =>
      expect(mocks.runThrottledOnce).toHaveBeenCalledOnce(),
    );

    await vi.advanceTimersByTimeAsync(MS_PER_MINUTE - 1);
    expect(mocks.runThrottledOnce).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.runThrottledOnce).toHaveBeenCalledTimes(2);
  });

  // 【補足】'fresh'（他のプロセスが最近実行済みで、マーカーファイルが新しい）の場合、
  // retryAfterMs（次に実行してよくなるまでの残り時間。ここでは 30 分）後に再試行すること。
  it('retries a fresh marker after its remaining interval', async () => {
    vi.useFakeTimers();
    mocks.runThrottledOnce
      .mockResolvedValueOnce({
        status: 'fresh',
        retryAfterMs: 30 * MS_PER_MINUTE,
      })
      .mockResolvedValue({ status: 'completed' });

    startNonInteractiveOpenAILogHousekeeping(
      makeConfig(path.join(qwenHome, 'logs')),
      makeSettings(),
    );
    await vi.waitFor(() =>
      expect(mocks.runThrottledOnce).toHaveBeenCalledOnce(),
    );

    await vi.advanceTimersByTimeAsync(30 * MS_PER_MINUTE - 1);
    expect(mocks.runThrottledOnce).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.runThrottledOnce).toHaveBeenCalledTimes(2);
  });

  // 【補足】retryAfterMs が極端な値でも、再試行の間隔は最短 1 分・最長 24 時間に丸める（clamp）こと。
  // 5 秒 → 1 分、25 時間 → 24 時間。
  it.each([
    ['minimum', 5_000, MS_PER_MINUTE],
    ['maximum', 25 * MS_PER_HOUR, 24 * MS_PER_HOUR],
  ])(
    'clamps a fresh marker retry to the %s delay',
    async (_name, retryAfterMs, expectedDelayMs) => {
      vi.useFakeTimers();
      mocks.runThrottledOnce
        .mockResolvedValueOnce({ status: 'fresh', retryAfterMs })
        .mockResolvedValue({ status: 'completed' });

      startNonInteractiveOpenAILogHousekeeping(
        makeConfig(path.join(qwenHome, 'logs')),
        makeSettings(),
      );
      await vi.waitFor(() =>
        expect(mocks.runThrottledOnce).toHaveBeenCalledOnce(),
      );

      await vi.advanceTimersByTimeAsync(expectedDelayMs - 1);
      expect(mocks.runThrottledOnce).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(mocks.runThrottledOnce).toHaveBeenCalledTimes(2);
    },
  );

  // 【補足】削除処理が例外で失敗した（例: ディスクが使えない）場合は、10 分後に再試行すること。
  it('retries a failed cleanup after ten minutes', async () => {
    vi.useFakeTimers();
    mocks.runThrottledOnce
      .mockRejectedValueOnce(new Error('disk unavailable'))
      .mockResolvedValue({ status: 'completed' });

    startNonInteractiveOpenAILogHousekeeping(
      makeConfig(path.join(qwenHome, 'logs')),
      makeSettings(),
    );
    await vi.waitFor(() =>
      expect(mocks.runThrottledOnce).toHaveBeenCalledOnce(),
    );

    await vi.advanceTimersByTimeAsync(10 * MS_PER_MINUTE - 1);
    expect(mocks.runThrottledOnce).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.runThrottledOnce).toHaveBeenCalledTimes(2);
  });

  // 【補足】正常に完了したら、次は 24 時間後に実行すること（長時間動き続けるプロセス向け）。
  it('runs a completed cleanup again after twenty-four hours', async () => {
    vi.useFakeTimers();
    mocks.runThrottledOnce.mockResolvedValue({ status: 'completed' });

    startNonInteractiveOpenAILogHousekeeping(
      makeConfig(path.join(qwenHome, 'logs')),
      makeSettings(),
    );
    await vi.waitFor(() =>
      expect(mocks.runThrottledOnce).toHaveBeenCalledOnce(),
    );

    await vi.advanceTimersByTimeAsync(24 * 60 * MS_PER_MINUTE - 1);
    expect(mocks.runThrottledOnce).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.runThrottledOnce).toHaveBeenCalledTimes(2);
  });

  // 【補足】停止時の動作: 実行中のスキャンに AbortSignal で中断を伝え、待ち行列にある別ディレクトリ（queued）は
  // 実行しないこと。さらに停止後に開始を呼んでも何もしないこと（終了処理中に新しい掃除を始めない）。
  it('aborts the active scan during stop', async () => {
    let observedSignal: AbortSignal | undefined;
    mocks.cleanupOldOpenAILogs.mockImplementation(
      ({ signal }: { signal?: AbortSignal }) =>
        new Promise((resolve) => {
          observedSignal = signal;
          signal?.addEventListener('abort', () => {
            resolve({ removed: 0, errors: 0, completed: false });
          });
        }),
    );

    startNonInteractiveOpenAILogHousekeeping(
      makeConfig(path.join(qwenHome, 'logs')),
      makeSettings(),
    );
    await vi.waitFor(() => expect(observedSignal).toBeDefined());
    startNonInteractiveOpenAILogHousekeeping(
      makeConfig(path.join(qwenHome, 'queued')),
      makeSettings(),
    );

    await stopNonInteractiveOpenAILogHousekeeping();

    expect(observedSignal?.aborted).toBe(true);
    expect(mocks.cleanupOldOpenAILogs).toHaveBeenCalledOnce();
    mocks.runThrottledOnce.mockClear();
    startNonInteractiveOpenAILogHousekeeping(
      makeConfig(path.join(qwenHome, 'after-stop')),
      makeSettings(),
    );
    await Promise.resolve();
    expect(mocks.runThrottledOnce).not.toHaveBeenCalled();
  });

  // 【補足】ファイルシステムの処理がいつまでも終わらなくても、停止の待ち時間は最大 250ms で打ち切ること
  // （CLI の終了が掃除処理のせいで止まらないように）。また stop を 2 回呼ぶと同じ Promise を返す（冪等）。
  it('caps stop waiting at 250ms when a filesystem task does not settle', async () => {
    vi.useFakeTimers();
    let releaseWorker: ((value: unknown) => void) | undefined;
    mocks.runThrottledOnce.mockImplementation(
      () =>
        new Promise((resolve) => {
          releaseWorker = resolve;
        }),
    );

    startNonInteractiveOpenAILogHousekeeping(
      makeConfig(path.join(qwenHome, 'logs')),
      makeSettings(),
    );
    await vi.waitFor(() => expect(releaseWorker).toBeDefined());

    let stopped = false;
    const firstStop = stopNonInteractiveOpenAILogHousekeeping();
    expect(stopNonInteractiveOpenAILogHousekeeping()).toBe(firstStop);
    const stopPromise = firstStop.then(() => {
      stopped = true;
    });
    await vi.advanceTimersByTimeAsync(249);
    expect(stopped).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await stopPromise;
    expect(stopped).toBe(true);

    releaseWorker?.({ status: 'incomplete' });
  });
});
