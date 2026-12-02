/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Config（packages/core/src/config/config.ts）が保持する「実行環境（ExecutionEnvironment）」の
// 所有権と後始末（shutdown）を検証するテスト。実行環境はツールをコンテナ等で実行するための抽象
// （packages/core/src/services/execution-environment.ts）で、サブエージェント起動時に
// packages/core/src/tools/agent/agent.ts が registerExecutionEnvironment() で起動中の Promise を登録する。
// Config.shutdown() / shutdownExecutionEnvironments() は登録された環境をすべて dispose（コンテナ削除等）し、
// CLI の終了期限に間に合うよう 1 秒で打ち切って報告する。主な観点:
//   - シャットダウン開始後は新しい環境を作らせない（ファクトリを返さない）、起動中の環境は中断する
//   - 起動が止まった環境の後始末を、タイムアウト後も見える形で保持し続ける
//   - 派生 Config（deriveConfig 等）でも登録・設定は親（ルート）の Config に集約される
//   - コンテナの後始末が失敗したらワークスペース側のランタイム（arena / team）を消さずに残す

import { describe, expect, it, vi } from 'vitest';
import {
  Config,
  ApprovalMode,
  deriveConfig,
  deriveApprovalModeConfig,
  deriveWorktreeConfig,
} from './config.js';
import { ToolNames } from '../tools/tool-names.js';
import type { DebugLogger } from '../utils/debugLogger.js';
import {
  ExecutionCleanupError,
  type ExecutionEnvironment,
} from '../services/execution-environment.js';

const params = {
  targetDir: '/tmp',
  cwd: '/tmp',
  debugMode: false,
  model: 'test',
};
// 【補足】テレメトリ停止やセッション書き込みを省き、strictResourceCleanup: true（後始末の失敗を例外として返す）で
// シャットダウンする既定オプション。テストごとに strict を上書きする場合がある。
const shutdownOptions = {
  shutdownTelemetry: false,
  skipSessionWriter: true,
  strictResourceCleanup: true,
};

describe('execution environment ownership', () => {
  // 【補足】ファクトリは Config 内部の中断シグナル（startupSignal）を受け取って環境を起動する。shutdown() を呼ぶと
  // 同期的に（await より前に）その起動が中断され、呼び出し元自身のシグナル（caller）は中断されないこと、
  // 以後 getExecutionEnvironmentFactory() が undefined を返して新しい環境を作らせないことを確認する。
  it('aborts startup before other shutdown work and refuses new factory lookups', async () => {
    let startupSignal!: AbortSignal;
    const factory = vi.fn((_config: Config, signal: AbortSignal) => {
      startupSignal = signal;
      return new Promise<ExecutionEnvironment>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), {
          once: true,
        });
      });
    });
    const config = new Config({
      ...params,
      executionEnvironmentFactory: factory,
    });
    const caller = new AbortController();
    const pending = config.getExecutionEnvironmentFactory()!(
      config,
      caller.signal,
    );
    config.registerExecutionEnvironment(pending);
    const rejected = pending.catch((error: unknown) => error);
    const shutdown = config.shutdown(shutdownOptions);
    expect(startupSignal.aborted).toBe(true);
    expect(caller.signal.aborted).toBe(false);
    expect(config.getExecutionEnvironmentFactory()).toBeUndefined();
    expect(await rejected).toBeInstanceOf(Error);
    await shutdown;
  });

  // 【補足】起動が終わらない環境があっても shutdown は 1 秒（偽タイマーで進める）で打ち切られ、
  // strict なら 'Container execution cleanup failed' で失敗、非 strict なら成功扱いになる。どちらでも
  // console.warn にワークスペースのパスを含む警告を出す（利用者が手動で残骸を確認できるように）。
  // さらにタイムアウト後に起動が完了した場合でも、その環境は dispose される（後始末の責任を手放さない）ことを確認する。
  it.each([false, true])(
    'bounds stalled startup and visibly retains cleanup ownership (strict=%s)',
    async (strictResourceCleanup) => {
      vi.useFakeTimers();
      const warning = vi
        .spyOn(console, 'warn')
        .mockImplementation(() => undefined);
      const config = new Config(params);
      let finishStartup!: (environment: ExecutionEnvironment) => void;
      const dispose = vi.fn().mockResolvedValue(undefined);
      config.registerExecutionEnvironment(
        new Promise((resolve) => {
          finishStartup = resolve;
        }),
      );
      const shutdown = config
        .shutdown({
          ...shutdownOptions,
          strictResourceCleanup,
        })
        .catch((error: unknown) => error);
      try {
        await vi.advanceTimersByTimeAsync(1_000);
        const result = await shutdown;
        if (strictResourceCleanup) {
          expect(result).toMatchObject({
            message: expect.stringContaining(
              'Container execution cleanup failed',
            ),
          });
        } else {
          expect(result).toBeUndefined();
        }
        expect(warning).toHaveBeenCalledWith(
          expect.stringContaining('workspace /tmp'),
        );
        expect(dispose).not.toHaveBeenCalled();
        finishStartup({ dispose } as unknown as ExecutionEnvironment);
        await vi.advanceTimersByTimeAsync(0);
        expect(dispose).toHaveBeenCalledOnce();
      } finally {
        warning.mockRestore();
        vi.useRealTimers();
      }
    },
  );

  // 【補足】ツールレジストリの停止（stop）など無関係な後始末が終わるのを待たずに、コンテナの dispose を開始すること。
  // private フィールド（initialized, toolRegistry）は `as unknown as {...}` で型を外して書き換えている。
  it('does not wait for unrelated session resources before starting container disposal', async () => {
    const config = new Config(params);
    (config as unknown as { initialized: boolean }).initialized = true;
    let finishRegistry!: () => void;
    const stop = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishRegistry = resolve;
        }),
    );
    (
      config as unknown as { toolRegistry: { stop: typeof stop } }
    ).toolRegistry = { stop };
    const dispose = vi.fn().mockResolvedValue(undefined);
    config.registerExecutionEnvironment(
      Promise.resolve({ dispose } as unknown as ExecutionEnvironment),
    );
    const shutdown = config.shutdown(shutdownOptions);
    await vi.waitFor(() => expect(dispose).toHaveBeenCalledOnce());
    expect(stop).toHaveBeenCalledOnce();
    finishRegistry();
    await shutdown;
  });

  // 【補足】運用者が指定した agentExecutionBackend: 'container'（エージェントはコンテナで実行すべきという要件）が、
  // worktree 用・承認モード用・一般の派生 Config をたどっても失われず、ファクトリが無くなった（shutdown 後や上書き）後も
  // 残ることを確認する。要件が消えると、コンテナ必須のはずの処理がローカル実行に落ちてしまう危険がある【推測】。
  it('preserves the operator requirement through derivation and shutdown without a factory', async () => {
    const config = new Config({
      ...params,
      agentExecutionBackend: 'container',
      executionEnvironmentFactory: vi.fn(),
    });
    const worktree = deriveWorktreeConfig(config, '/tmp/child');
    const { config: approval, cleanup } = deriveApprovalModeConfig(
      worktree,
      ApprovalMode.PLAN,
    );
    const child = deriveConfig(approval, {
      getExecutionEnvironmentFactory: () => undefined,
    });
    for (const context of [config, worktree, approval, child]) {
      expect(context.getAgentExecutionBackend()).toBe('container');
    }
    await config.shutdown(shutdownOptions);
    expect(config.getExecutionEnvironmentFactory()).toBeUndefined();
    expect(child.getExecutionEnvironmentFactory()).toBeUndefined();
    expect(child.getAgentExecutionBackend()).toBe('container');
    expect(new Config(params).getAgentExecutionBackend()).toBeUndefined();
    cleanup();
  });

  // 【補足】実行環境付きの派生 Config でツールレジストリを作っても、LS ツールは lsToolEnabled 設定に従って
  // 登録の有無が決まり、READ_FILE は常に登録されること。
  it.each([false, true])(
    'respects the LS tool opt-in with a container registry: %s',
    async (enabled) => {
      const parent = new Config({ ...params, lsToolEnabled: enabled });
      const child = deriveConfig(parent, {
        getExecutionEnvironment: () => ({}) as ExecutionEnvironment,
      });
      const registry = await child.createToolRegistry(undefined, {
        skipDiscovery: true,
      });
      const names = registry.getAllToolNames();
      expect(names.includes(ToolNames.LS)).toBe(enabled);
      expect(names).toContain(ToolNames.READ_FILE);
    },
  );

  // 【補足】非 strict のシャットダウンでは、arena / team ランタイムの後始末が失敗しても例外にせず、
  // debugLogger.error に記録するだけで正常終了すること。
  it.each(['cleanupArenaRuntime', 'cleanupTeamRuntime'] as const)(
    'logs %s failures during non-strict shutdown',
    async (method) => {
      const config = new Config(params);
      (config as unknown as { initialized: boolean }).initialized = true;
      const failure = new Error('runtime cleanup failed');
      const log = vi
        .spyOn(
          (config as unknown as { debugLogger: DebugLogger }).debugLogger,
          'error',
        )
        .mockImplementation(() => undefined);
      vi.spyOn(config, 'cleanupArenaRuntime').mockResolvedValue(undefined);
      vi.spyOn(config, 'cleanupTeamRuntime').mockResolvedValue(undefined);
      vi.spyOn(config, method).mockRejectedValue(failure);
      try {
        await expect(
          config.shutdown({ ...shutdownOptions, strictResourceCleanup: false }),
        ).resolves.toBeUndefined();
        expect(log).toHaveBeenCalledWith(
          'Error during session runtime cleanup:',
          failure,
        );
      } finally {
        vi.restoreAllMocks();
      }
    },
  );

  // 【補足】codeModeOnly と実行環境（コンテナ）は組み合わせられないため、派生 Config でレジストリを作ると
  // 'tools.codeModeOnly' を含むエラーで拒否される。親の設定や状態は変化しない。
  it('rejects a code-mode-only container registry for direct derived Config callers', async () => {
    const parent = new Config({ ...params, codeModeOnly: true });
    const child = deriveConfig(parent, {
      getExecutionEnvironment: () => ({}) as ExecutionEnvironment,
    });
    await expect(
      child.createToolRegistry(undefined, { skipDiscovery: true }),
    ).rejects.toThrow('tools.codeModeOnly');
    expect(parent.getCodeModeOnly()).toBe(true);
    expect(parent.getExecutionEnvironment()).toBeUndefined();
  });

  // 【補足】起動済み（ready）・起動中（starting）どちらの環境も、shutdown はその dispose 完了まで待ってから終わる。
  // 派生 Config に登録しても親 Config の shutdown で後始末されること、また dispose が終わるまで
  // arena / team ランタイムの後始末を始めない（順序の保証）ことも確認する。
  it.each(['ready', 'starting'])(
    'waits for %s environments during session shutdown',
    async (state) => {
      let releaseDisposal!: () => void;
      const disposal = new Promise<void>((resolve) => {
        releaseDisposal = resolve;
      });
      const environment = {
        dispose: vi.fn().mockReturnValue(disposal),
      } as unknown as ExecutionEnvironment;
      const factory = vi.fn().mockResolvedValue(environment);
      const config = new Config({
        ...params,
        executionEnvironmentFactory: factory,
      });
      (config as unknown as { initialized: boolean }).initialized = true;
      const arenaCleanup = vi
        .spyOn(config, 'cleanupArenaRuntime')
        .mockResolvedValue(undefined);
      const teamCleanup = vi
        .spyOn(config, 'cleanupTeamRuntime')
        .mockResolvedValue(undefined);
      let finishStartup!: (environment: ExecutionEnvironment) => void;
      const startup =
        state === 'ready'
          ? Promise.resolve(environment)
          : new Promise<ExecutionEnvironment>((resolve) => {
              finishStartup = resolve;
            });
      deriveConfig(config).registerExecutionEnvironment(startup);
      let closed = false;
      const shutdown = config.shutdown(shutdownOptions).then(() => {
        closed = true;
      });
      expect(config.getExecutionEnvironmentFactory()).toBeUndefined();
      if (state === 'starting') {
        await Promise.resolve();
        expect(environment.dispose).not.toHaveBeenCalled();
        expect(closed).toBe(false);
        finishStartup(environment);
      }
      await vi.waitFor(() =>
        expect(environment.dispose).toHaveBeenCalledOnce(),
      );
      expect(closed).toBe(false);
      expect(arenaCleanup).not.toHaveBeenCalled();
      expect(teamCleanup).not.toHaveBeenCalled();
      releaseDisposal();
      await shutdown;
      expect(closed).toBe(true);
      expect(arenaCleanup).toHaveBeenCalledOnce();
      expect(teamCleanup).toHaveBeenCalledOnce();
    },
  );

  // 【補足】registerExecutionEnvironment() が返す登録解除関数を呼ぶと（所有者が自分で後始末を終えた場合）、
  // shutdown で二重に dispose しない。
  it('forgets an environment whose owner finished cleanup', async () => {
    const config = new Config(params);
    const dispose = vi.fn().mockResolvedValue(undefined);
    const unregister = config.registerExecutionEnvironment(
      Promise.resolve({ dispose } as unknown as ExecutionEnvironment),
    );
    unregister();
    await config.shutdown(shutdownOptions);
    expect(dispose).not.toHaveBeenCalled();
  });

  // 【補足】起動失敗の区別: 通常の Error（起動側で後始末済み）は shutdown を失敗させないが、
  // ExecutionCleanupError（後始末自体が失敗した）は AggregateError の errors に入れて報告する。
  it('accepts an ordinary startup failure that already cleaned up', async () => {
    const config = new Config(params);
    config.registerExecutionEnvironment(
      Promise.reject(new Error('Image unavailable')),
    );
    await expect(config.shutdown(shutdownOptions)).resolves.toBeUndefined();
  });

  it('reports a startup cleanup failure', async () => {
    const config = new Config(params);
    const error = new ExecutionCleanupError('Container is still running');
    config.registerExecutionEnvironment(Promise.reject(error));
    await expect(config.shutdown(shutdownOptions)).rejects.toMatchObject({
      errors: [error],
    });
  });

  // 【補足】retryCleanup（後始末の再試行）を持つ起動失敗について:
  //   1. 実行中の shutdownExecutionEnvironments() を複数回呼ぶと同じ Promise を共有する
  //   2. 1 秒で 'cleanup is still pending' として報告しても、実際の再試行が終わるまでは同じ Promise を返し続ける
  //   3. 再試行が完了すると共有状態が消え、次の呼び出しは成功する（retryCleanup は 1 回しか呼ばれない）
  it('shares timed-out startup recovery until cleanup actually finishes', async () => {
    vi.useFakeTimers();
    const warning = vi
      .spyOn(console, 'warn')
      .mockImplementation(() => undefined);
    let finish!: () => void;
    const retryCleanup = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const config = new Config(params);
    config.registerExecutionEnvironment(
      Promise.reject(
        new ExecutionCleanupError('startup cleanup failed', { retryCleanup }),
      ),
    );
    try {
      const first = config.shutdownExecutionEnvironments();
      const rejected = first.catch((error: unknown) => error);
      expect(config.shutdownExecutionEnvironments()).toBe(first);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await rejected).toMatchObject({
        message: expect.stringContaining('cleanup is still pending'),
      });
      expect(config.shutdownExecutionEnvironments()).toBe(first);
      expect(retryCleanup).toHaveBeenCalledOnce();
      finish();
      await vi.advanceTimersByTimeAsync(0);
      await expect(
        config.shutdownExecutionEnvironments(),
      ).resolves.toBeUndefined();
      expect(retryCleanup).toHaveBeenCalledOnce();
    } finally {
      warning.mockRestore();
      vi.useRealTimers();
    }
  });

  // 【補足】コンテナの dispose が失敗した場合は arena / team ランタイムの後始末を行わない。
  // コンテナがまだ動いている可能性があるのに、そのワークスペースを消してしまわないための安全策。
  it('preserves workspace runtimes when container cleanup fails', async () => {
    const config = new Config(params);
    (config as unknown as { initialized: boolean }).initialized = true;
    const arenaCleanup = vi.spyOn(config, 'cleanupArenaRuntime');
    const teamCleanup = vi.spyOn(config, 'cleanupTeamRuntime');
    config.registerExecutionEnvironment(
      Promise.resolve({
        dispose: vi
          .fn()
          .mockRejectedValue(
            new ExecutionCleanupError('Container still running'),
          ),
      } as unknown as ExecutionEnvironment),
    );
    await expect(config.shutdown(shutdownOptions)).rejects.toThrow(
      'Container execution cleanup failed',
    );
    expect(arenaCleanup).not.toHaveBeenCalled();
    expect(teamCleanup).not.toHaveBeenCalled();
  });

  // 【補足】シャットダウン中の別の失敗（ここでは clearSessionRestoreProjection の例外）とコンテナ後始末の失敗が
  // 両方起きた場合、後の失敗で前の失敗を上書きせず、両方を errors に順に含めて報告する。
  it('preserves an earlier shutdown failure when container cleanup also fails', async () => {
    const config = new Config(params);
    const resourceError = new Error('Resource shutdown failed');
    const cleanupError = new ExecutionCleanupError('Container removal failed');
    vi.spyOn(
      config as unknown as { clearSessionRestoreProjection(): void },
      'clearSessionRestoreProjection',
    ).mockImplementation(() => {
      throw resourceError;
    });
    config.registerExecutionEnvironment(
      Promise.resolve({
        dispose: vi.fn().mockRejectedValue(cleanupError),
      } as unknown as ExecutionEnvironment),
    );
    await expect(config.shutdown(shutdownOptions)).rejects.toMatchObject({
      errors: [resourceError, cleanupError],
    });
  });
});
