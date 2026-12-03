/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: runtime-shell.ts の executeRuntimeShell()（シェルコマンド実行の入口）のテスト。
// サンドボックス設定が無ければ従来の ShellExecutionService.execute へ引数をそのまま渡し、
// あれば /bin/bash -c <command> をサンドボックス（executeSandbox）で実行する、という振り分けを検証する。
// 実プロセスは起動せず、関係モジュールをすべてモックにして「どの関数がどんな引数で呼ばれたか」だけを見る。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { executeRuntimeShell } from './runtime-shell.js';
import { executeSandbox } from './execute-sandbox.js';
import { ShellExecutionService } from '../services/shellExecutionService.js';
import { assertShellSandboxCwd } from './runtime-shell-policy.js';
import { sessionIdContext } from '../utils/sessionIdContext.js';

// 【補足】モックの意図: executeSandbox（サンドボックス実行）、assertShellSandboxCwd（cwd がワークスペース内かの検査）、
// ShellExecutionService.execute（通常実行）をすべて空関数にし、呼び出しの有無と引数を検査できるようにする。
vi.mock('./execute-sandbox.js', () => ({ executeSandbox: vi.fn() }));
vi.mock('./runtime-shell-policy.js', () => ({
  assertShellSandboxCwd: vi.fn(),
}));
vi.mock('../services/shellExecutionService.js', () => ({
  ShellExecutionService: { execute: vi.fn() },
}));

describe('runtime shell dispatch', () => {
  const policy = {
    workspace: '/workspace',
    installation: '/installation',
    state: '/state',
    filesystem: 'workspace-write' as const,
    network: 'closed' as const,
    effectiveBackend: 'bwrap' as const,
    enforcement: 'full' as const,
  };
  // 【補足】Config の偽物を作るヘルパー。enabled=false ならサンドボックス無効（getShellExecutionSandbox が undefined）。
  // セッション ID とプロジェクトディレクトリは、子プロセスの環境変数に渡る値の確認に使う。
  const runtime = (enabled = true, sessionId = 'runtime-session') =>
    ({
      getShellExecutionSandbox: () => (enabled ? policy : undefined),
      getTargetDir: () => '/workspace',
      getSessionId: () => sessionId,
      storage: { getProjectDir: () => `/state/${sessionId}` },
    }) as unknown as Config;
  const callback = vi.fn();
  const signal = new AbortController().signal;
  beforeEach(() => vi.clearAllMocks());
  // 【補足】vi.stubEnv で書き換えた process.env を各テスト後に元へ戻す。
  afterEach(() => vi.unstubAllEnvs());

  // 【補足】サンドボックス無効時は、従来の ShellExecutionService.execute に全引数（オプション含む）を
  // そのまま渡し、その戻り値（ハンドル）を同一オブジェクトのまま返すこと。既存の動作を変えない後方互換の確認。
  it('preserves the legacy service and all options without policy', async () => {
    const options = { streamStdout: true };
    const handle = { pid: 7, result: Promise.resolve({ output: 'legacy' }) };
    vi.mocked(ShellExecutionService.execute).mockResolvedValue(
      handle as Awaited<ReturnType<typeof ShellExecutionService.execute>>,
    );
    expect(
      await executeRuntimeShell(
        runtime(false),
        'echo ok',
        '/workspace',
        callback,
        signal,
        false,
        {},
        options,
      ),
    ).toBe(handle);
    expect(ShellExecutionService.execute).toHaveBeenCalledWith(
      'echo ok',
      '/workspace',
      callback,
      signal,
      false,
      {},
      options,
    );
    expect(executeSandbox).not.toHaveBeenCalled();
  });

  // 【補足】サンドボックス有効時の起動内容を確認する（PTY あり/なしの両方）。
  // - コマンド文字列は加工せず bash -c にそのまま渡す（"$HOME" などの展開はサンドボックス内の bash に任せる）
  // - プロジェクトディレクトリ（getTargetDir）と cwd の両方がワークスペース内か検査される
  // - 環境変数: QWEN_CODE=1、セッション ID・プロジェクトディレクトリ、ユーザーの環境変数（GH_TOKEN など）は引き継ぐ、
  //   TERM と PAGER（設定の pager）も設定。PTY 時は GIT_PAGER も設定される
  // - セッション ID は、呼び出し時の非同期コンテキスト（sessionIdContext.run で 'different-session' を設定）ではなく、
  //   Config（runtime）が持つ「所有者のセッション」の値を使う。別セッションの ID が混ざらないことの確認。
  // - 残りの引数（コールバック・シグナル・PTY・設定・オプション）はそのまま executeSandbox へ転送される
  it.each([false, true])(
    'uses a literal command and owning session environment (pty=%s)',
    async (pty) => {
      vi.stubEnv('GH_TOKEN', 'expected-user-value');
      const command = 'printf "%s" "$HOME"; echo literal';
      await sessionIdContext.run('different-session', () =>
        executeRuntimeShell(
          runtime(),
          command,
          '/workspace/sub',
          callback,
          signal,
          pty,
          { pager: 'less' },
          { streamStdout: true },
        ),
      );
      expect(assertShellSandboxCwd).toHaveBeenCalledWith(policy, '/workspace');
      expect(assertShellSandboxCwd).toHaveBeenCalledWith(
        policy,
        '/workspace/sub',
      );
      const args = vi.mocked(executeSandbox).mock.calls[0];
      expect(args[0]).toBe(policy);
      expect(args[1]).toMatchObject({
        executable: '/bin/bash',
        args: ['-c', command],
        cwd: '/workspace/sub',
        env: {
          QWEN_CODE: '1',
          QWEN_CODE_SESSION_ID: 'runtime-session',
          QWEN_CODE_PROJECT_DIR: '/state/runtime-session',
          GH_TOKEN: 'expected-user-value',
          TERM: 'xterm-256color',
          PAGER: 'less',
        },
      });
      if (pty) expect(args[1].env['GIT_PAGER']).toBe('less');
      expect(args.slice(2)).toEqual([
        callback,
        signal,
        pty,
        { pager: 'less' },
        { streamStdout: true },
      ]);
      expect(ShellExecutionService.execute).not.toHaveBeenCalled();
    },
  );

  // 【補足】サンドボックス有効時に失敗しても、通常実行（サンドボックスなし）へフォールバックしないこと。
  // 1. cwd 検査（admission = 実行許可判定）が失敗 → executeSandbox を呼ばずにエラー
  // 2. executeSandbox 自体が失敗（バックエンドのセットアップ失敗など）→ そのエラーをそのまま返す
  // どちらでも ShellExecutionService.execute が呼ばれないこと。フォールバックするとサンドボックスの制限を迂回できてしまう。
  it('does not fall back after admission or backend failure', async () => {
    vi.mocked(assertShellSandboxCwd).mockImplementationOnce(() => {
      throw new Error('outside');
    });
    await expect(
      executeRuntimeShell(
        runtime(),
        'touch marker',
        '/other',
        callback,
        signal,
        false,
      ),
    ).rejects.toThrow('outside');
    expect(executeSandbox).not.toHaveBeenCalled();
    vi.mocked(executeSandbox).mockRejectedValueOnce(new Error('setup failed'));
    await expect(
      executeRuntimeShell(
        runtime(),
        'touch marker',
        '/workspace',
        callback,
        signal,
        false,
      ),
    ).rejects.toThrow('setup failed');
    expect(ShellExecutionService.execute).not.toHaveBeenCalled();
  });
});
