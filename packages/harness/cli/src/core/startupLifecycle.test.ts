/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '@qwen-code/core';
import { runAfterConfigInitializedStartup } from './startupLifecycle.js';
import {
  AuthType,
  getSystemContext,
  createConfigStartupRuntime,
  prewarmShellProvider,
  runLogger,
} from '@qwen-code/core';
import { registerCleanup } from '../utils/cleanup.js';

// 【補足】このファイルの役割: ./startupLifecycle.ts の runAfterConfigInitializedStartup() のテスト。
// この関数は Config 初期化後に 1 度だけ、(1) bash シェルの事前ウォームアップ（prewarmShellProvider）と
// (2) システムプロンプト用 git 状態の事前取得（getSystemContext）を「待たずに」開始し、
// 終了時のクリーンアップ（registerCleanup）で中断シグナル（AbortSignal）を発火させる。
// 呼び出し元は startup/startupCoordinator.ts。
// 以下を検証する:
// - 未初期化なら何もせず false、初期化後は true
// - Bash ツールが無い / 未信頼フォルダーでは対応する事前処理をしない
// - 事前処理の完了を待たない（永遠に解決しない Promise でも即座に true が返る）
// - クリーンアップ関数を呼ぶと進行中の処理が abort される

// 【補足】重い外部処理（git 実行・シェル起動）とログを vi.fn() に差し替え、
// 呼ばれ方（引数・回数）だけを観測する。...actual で残りは本物を使う。
vi.mock('@qwen-code/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@qwen-code/core')>();
  return {
    ...actual,
    getSystemContext: vi.fn(async () => ({ gitStatus: 'on branch main' })),
    prewarmShellProvider: vi.fn(async () => {}),
    runLogger: {
      log: vi.fn(),
      debug: vi.fn(),
      warn: vi.fn(),
    },
  };
});

vi.mock('../utils/cleanup.js', () => ({
  registerCleanup: vi.fn(),
}));

describe('startupLifecycle', () => {
  let config: Config;

  // 【補足】本物の startupRuntime を作り、起動ゲート 'base' を開いておく（markReady）。
  // これにより runOnceWhenReady('base', ...) が待たずに実行される。
  // Config は必要なメソッドだけを持つスタブを `as unknown as Config` で渡す。
  // ツールレジストリは 'Bash' のときだけツールを返し、Bash 事前ウォームアップの分岐に入るようにしている。
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(prewarmShellProvider).mockResolvedValue(undefined);
    const startupRuntime = createConfigStartupRuntime();
    startupRuntime.markReady('base');
    config = {
      permission: { getRules: () => ({ allow: {}, deny: {}, ask: {} }) },
      getBuiltinPluginContributions: () => undefined,
      fakeResponses: false,
      getContentGeneratorConfig: vi.fn(() => ({
        authType: AuthType.QODER_BROWSER,
      })),
      getStartupRuntime: vi.fn(() => startupRuntime),
      getToolRegistry: vi.fn(() => ({
        tools: [],
        getTool: vi.fn((name: string) =>
          name === 'Bash' ? { name: 'Bash' } : undefined,
        ),
      })),
      getSessionId: vi.fn(() => 'session-1'),
      getWorkingDir: vi.fn(() => '/repo'),
      isTrustedFolder: vi.fn(() => true),
      isInitialized: vi.fn(() => true),
    } as unknown as Config;
  });

  // 【補足】1 回目は isInitialized が false（mockReturnValueOnce）なのでスキップして false。
  // スキップは「1 回実行済み」として記録されず、2 回目の呼び出しでは正しく実行されて true になる。
  it('skips startup work while config is not initialized', async () => {
    vi.mocked(config.isInitialized).mockReturnValueOnce(false);

    await expect(runAfterConfigInitializedStartup(config)).resolves.toBe(false);
    await expect(runAfterConfigInitializedStartup(config)).resolves.toBe(true);
  });

  // 【補足】bash の事前ウォームアップが AbortSignal 付きで 1 回呼ばれ、クリーンアップが 2 つ
  // （シェル用と git 用）登録されることを確認する。登録されたクリーンアップを全部呼ぶと
  // シグナルが aborted になる＝CLI 終了時に未完了の事前処理が残らない。
  it('prewarms Bash and aborts unfinished work during cleanup', async () => {
    await expect(runAfterConfigInitializedStartup(config)).resolves.toBe(true);

    expect(prewarmShellProvider).toHaveBeenCalledExactlyOnceWith(
      'bash',
      expect.objectContaining({
        signal: expect.any(AbortSignal),
      }),
    );
    expect(registerCleanup).toHaveBeenCalledTimes(2);

    const signal = vi.mocked(prewarmShellProvider).mock.calls[0]?.[1]?.signal;
    expect(signal?.aborted).toBe(false);

    for (const [cleanup] of vi.mocked(registerCleanup).mock.calls) {
      await cleanup();
    }

    expect(signal?.aborted).toBe(true);
  });

  // 【補足】Bash ツールが無効化されている場合はシェルを温めても無駄なので呼ばない。
  // クリーンアップは git 用の 1 つだけになる。
  it('does not prewarm when the Bash tool is unavailable', async () => {
    vi.mocked(config.getToolRegistry).mockReturnValueOnce({
      getTool: vi.fn(() => undefined),
    } as unknown as ReturnType<Config['getToolRegistry']>);

    await expect(runAfterConfigInitializedStartup(config)).resolves.toBe(true);

    expect(prewarmShellProvider).not.toHaveBeenCalled();
    expect(registerCleanup).toHaveBeenCalledOnce();
  });

  // 【補足】`new Promise(() => {})` は永遠に解決しない Promise。それでも関数が完了するので、
  // 事前処理を await していない（起動をブロックしない）ことが分かる。
  it('does not wait for shell prewarming to complete', async () => {
    vi.mocked(prewarmShellProvider).mockReturnValueOnce(
      new Promise<void>(() => {}),
    );

    await expect(runAfterConfigInitializedStartup(config)).resolves.toBe(true);

    expect(prewarmShellProvider).toHaveBeenCalledOnce();
  });

  // 【補足】git 状態の事前取得がセッション ID と作業ディレクトリで呼ばれ、
  // 開始（scheduled）と完了（completed）のログが出ることを確認する。ログは非同期なので waitFor で待つ。
  it('prewarms the git system context for the session working directory', async () => {
    await expect(runAfterConfigInitializedStartup(config)).resolves.toBe(true);

    expect(getSystemContext).toHaveBeenCalledExactlyOnceWith(
      'session-1',
      '/repo',
      {
        signal: expect.any(AbortSignal),
      },
    );
    await vi.waitFor(() => {
      expect(runLogger.log).toHaveBeenCalledWith(
        expect.stringContaining('[system-context] git prewarm scheduled'),
      );
      expect(runLogger.log).toHaveBeenCalledWith(
        expect.stringContaining('[system-context] git prewarm completed'),
      );
    });
  });

  // 【補足】abort イベントで reject する getSystemContext のモックを使い、クリーンアップ時に
  // git の事前取得が中断され 'cancelled' ログが出ることを確認する（終了時に git プロセスを残さない）。
  it('cancels the git system context prewarm during cleanup', async () => {
    vi.mocked(getSystemContext).mockImplementationOnce(
      (_sessionId, _cwd, options) => {
        const signal = options?.signal;
        return new Promise<Record<string, string>>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason), {
            once: true,
          });
        });
      },
    );

    await expect(runAfterConfigInitializedStartup(config)).resolves.toBe(true);

    const gitSignal = vi.mocked(getSystemContext).mock.calls[0]?.[2]?.signal;
    expect(gitSignal?.aborted).toBe(false);

    for (const [cleanup] of vi.mocked(registerCleanup).mock.calls) {
      await cleanup();
    }

    expect(gitSignal?.aborted).toBe(true);
    await vi.waitFor(() => {
      expect(runLogger.log).toHaveBeenCalledWith(
        expect.stringContaining('[system-context] git prewarm cancelled'),
      );
    });
  });

  // 【補足】未信頼フォルダーでは git を実行しない（悪意あるリポジトリの git 設定・フック経由で
  // コードが実行されるのを避けるため【推測】）。
  it('does not prewarm the git system context in an untrusted folder', async () => {
    vi.mocked(config.isTrustedFolder).mockReturnValue(false);

    await expect(runAfterConfigInitializedStartup(config)).resolves.toBe(true);

    expect(getSystemContext).not.toHaveBeenCalled();
  });

  it('does not wait for the git system context prewarm to complete', async () => {
    vi.mocked(getSystemContext).mockReturnValueOnce(
      new Promise<Record<string, string>>(() => {}),
    );

    await expect(runAfterConfigInitializedStartup(config)).resolves.toBe(true);

    expect(getSystemContext).toHaveBeenCalledOnce();
  });
});
