/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { cdCommand } from './cdCommand.js';
import {
  CommandKind,
  type CommandContext,
  type ConfirmActionReturn,
  type MessageActionReturn,
} from './types.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';
import type { Config } from '@qwen-code/qwen-code-core';
import type { AgentTask } from '@qwen-code/qwen-code-core/agents/background-tasks.js';
import {
  loadTrustedFolders,
  resetTrustedFoldersForTesting,
} from '../../config/trustedFolders.js';
// 【補足】このファイルの役割: `/cd <path>` スラッシュコマンド（cdCommand.ts）のテスト。
// /cd は実行中のセッションの作業ディレクトリを別フォルダーへ移すコマンド。ここでは一時ディレクトリに
// 本物のフォルダー（current / next）を作り、パス解決（相対パス・~\ 形式・空白のエスケープ・引用符）、
// 各種ガード（応答中・中断・バックグラウンドエージェント実行中・制限付きサンドボックス）、
// 移動後の付随処理（モデルへの文脈通知・メモリ/MCP の再読み込み）の失敗時の警告、
// 信頼済みフォルダー（Folder Trust）の確認フローを検証する。
// 実際の移動処理 Config.relocateWorkingDirectory() はモックで、「どのパスで呼ばれたか」だけを確認する。

// 【補足】シンボリックリンクを解決した実パスを返す。macOS の /tmp → /private/tmp のように
// 一時ディレクトリ自体がリンクの場合があるので、期待値は常に実パスで比較する。
async function realpath(filePath: string): Promise<string> {
  return fs.promises.realpath(filePath);
}

describe('cdCommand', () => {
  // 【補足】各テストで使う一時ディレクトリ、コンテキスト、検証用のモック関数。
  // getBackgroundTasks はバックグラウンドタスク一覧を返すモックで、型は AgentTask から判定に使う
  // 4 つのプロパティだけを Pick（型から指定プロパティだけを抜き出すユーティリティ型）したもの。
  let tmpDir: string;
  let currentDir: string;
  let nextDir: string;
  let context: CommandContext;
  let relocateWorkingDirectory: ReturnType<typeof vi.fn>;
  let addWorkingDirectoryChangedContext: ReturnType<typeof vi.fn>;
  let getBackgroundTasks: ReturnType<
    typeof vi.fn<
      () => Array<
        Pick<
          AgentTask,
          'isBackgrounded' | 'status' | 'subagentType' | 'workspacePinned'
        >
      >
    >
  >;

  // 【補足】各テストの前に:
  // 1. 一時ディレクトリに current（現在地）と next（移動先）を作る
  // 2. 信頼済みフォルダーの保存先を環境変数で一時ディレクトリ内に向け、実ユーザーの設定を汚さない
  // 3. 移動処理・文脈通知・バックグラウンドタスク一覧のモックを持つ Config でコンテキストを作る
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-cd-command-'));
    currentDir = path.join(tmpDir, 'current');
    nextDir = path.join(tmpDir, 'next');
    fs.mkdirSync(currentDir);
    fs.mkdirSync(nextDir);
    process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'] = path.join(
      tmpDir,
      'trustedFolders.json',
    );
    resetTrustedFoldersForTesting();

    relocateWorkingDirectory = vi.fn().mockResolvedValue({});
    addWorkingDirectoryChangedContext = vi.fn().mockResolvedValue(undefined);
    getBackgroundTasks = vi.fn(() => []);
    context = createMockCommandContext({
      services: {
        config: {
          getTargetDir: () => currentDir,
          getWorkingDir: () => currentDir,
          isRestrictiveSandbox: () => false,
          getBackgroundTaskRegistry: () => ({ getAll: getBackgroundTasks }),
          relocateWorkingDirectory,
          getLlmClient: () => ({
            addWorkingDirectoryChangedContext,
          }),
        } as unknown as Config,
      },
    });
  });

  // 【補足】環境変数と信頼済みフォルダーのキャッシュを戻し、一時ディレクトリを削除する。
  afterEach(() => {
    delete process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'];
    resetTrustedFoldersForTesting();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 【補足】コマンド名・説明・引数ヒント・種別・対話モード専用であることを確認する。
  it('has command metadata', () => {
    expect(cdCommand.name).toBe('cd');
    expect(cdCommand.description).toBe(
      'Move this session to a new working directory',
    );
    expect(cdCommand.argumentHint).toBe('<path>');
    expect(cdCommand.kind).toBe(CommandKind.BUILT_IN);
    expect(cdCommand.supportedModes).toEqual(['interactive']);
  });

  // 【補足】パスが空なら使い方を表示する。
  it('shows usage when no path is provided', async () => {
    const result = (await cdCommand.action?.(
      context,
      '   ',
    )) as MessageActionReturn;

    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Usage: /cd <path>',
    });
  });

  // 【補足】/cd の引数は 1 つのパスなので、カンマ区切りで複数パスを補完する（/directory add 流の）
  // 動作をしないこと。
  it('does not use comma-separated path completion semantics', async () => {
    const completions = await cdCommand.completion?.(
      context,
      `${currentDir}, ${nextDir.slice(0, -1)}`,
    );

    expect(completions).toEqual([]);
  });

  // 【補足】存在しないパスやファイルを指定した場合はエラーにし、移動しない。
  it('rejects a missing directory', async () => {
    const result = (await cdCommand.action?.(
      context,
      'missing',
    )) as MessageActionReturn;

    expect(result.type).toBe('message');
    expect(result.messageType).toBe('error');
    expect(result.content).toContain("Couldn't find a directory");
    expect(relocateWorkingDirectory).not.toHaveBeenCalled();
  });

  it('rejects a file target', async () => {
    const filePath = path.join(currentDir, 'file.txt');
    fs.writeFileSync(filePath, 'not a directory');

    const result = (await cdCommand.action?.(
      context,
      'file.txt',
    )) as MessageActionReturn;

    expect(result.type).toBe('message');
    expect(result.messageType).toBe('error');
    expect(result.content).toContain('is not a directory');
    expect(relocateWorkingDirectory).not.toHaveBeenCalled();
  });

  // 【補足】すでにそのディレクトリにいるなら何もしない。
  it('leaves the session unchanged when already in the target directory', async () => {
    const result = (await cdCommand.action?.(
      context,
      '.',
    )) as MessageActionReturn;

    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: `Already in ${await realpath(currentDir)}.`,
    });
    expect(relocateWorkingDirectory).not.toHaveBeenCalled();
  });

  // 【補足】応答の生成中（UI がアイドルでない）は移動を拒否する。途中でディレクトリが変わると
  // 実行中のツール呼び出しなどと食い違うため。
  it('rejects switching while a response is in progress', async () => {
    context.ui.isIdleRef.current = false;

    const result = (await cdCommand.action?.(
      context,
      nextDir,
    )) as MessageActionReturn;

    expect(result.type).toBe('message');
    expect(result.messageType).toBe('error');
    expect(result.content).toContain('Cannot change directory while');
    expect(relocateWorkingDirectory).not.toHaveBeenCalled();
  });

  // 【補足】パスの確認中（非同期処理の途中）に中断されたら、何もせずに終わる。
  it('leaves the working directory unchanged when cancelled during path lookup', async () => {
    const controller = new AbortController();
    const action = cdCommand.action!(
      { ...context, abortSignal: controller.signal },
      nextDir,
    );
    controller.abort();

    await expect(action).resolves.toBeUndefined();
    expect(relocateWorkingDirectory).not.toHaveBeenCalled();
  });

  // 【補足】作業ディレクトリを共有するバックグラウンドエージェント（fork / general-purpose）が実行中なら
  // 移動を拒否し、それが完了した後に再実行すれば移動できることを確認する。
  // バックグラウンドタスクの確認がパス解決の「後」に行われる点も検証している（action を呼んだ直後に
  // 実行中タスクを設定しても拒否される）。
  it.each(['fork', 'general-purpose'])(
    'checks for a running background %s after path lookup and allows retry after it settles',
    async (subagentType) => {
      const pendingMove = cdCommand.action!(context, nextDir);
      const agent = { isBackgrounded: true, subagentType };
      getBackgroundTasks.mockReturnValue([{ ...agent, status: 'running' }]);

      await expect(pendingMove).resolves.toMatchObject({
        type: 'message',
        messageType: 'error',
        content: expect.stringContaining('Wait for background agents'),
      });
      expect(relocateWorkingDirectory).not.toHaveBeenCalled();

      getBackgroundTasks.mockReturnValue([{ ...agent, status: 'completed' }]);
      await cdCommand.action!(context, nextDir);
      const targetDir = await realpath(nextDir);
      expect(relocateWorkingDirectory).toHaveBeenCalledExactlyOnceWith(
        targetDir,
        targetDir,
      );
    },
  );

  // 【補足】独立した worktree で動くエージェント（workspacePinned: true）は作業ディレクトリを共有しないので、
  // 実行中でも移動を許可する。
  it('allows switching while an independent worktree agent is running', async () => {
    getBackgroundTasks.mockReturnValue([
      {
        isBackgrounded: true,
        status: 'running',
        subagentType: 'general-purpose',
        workspacePinned: true,
      },
    ]);
    await cdCommand.action!(context, nextDir);
    const targetDir = await realpath(nextDir);
    expect(relocateWorkingDirectory).toHaveBeenCalledExactlyOnceWith(
      targetDir,
      targetDir,
    );
  });

  // 【補足】制限付きサンドボックス（restrictive sandbox）では、サンドボックス外への移動になり得るため拒否する。
  it('rejects restrictive sandbox sessions', async () => {
    context = createMockCommandContext({
      services: {
        config: {
          getTargetDir: () => currentDir,
          getWorkingDir: () => currentDir,
          isRestrictiveSandbox: () => true,
          relocateWorkingDirectory,
          getLlmClient: () => ({
            addWorkingDirectoryChangedContext,
          }),
        } as unknown as Config,
      },
    });

    const result = (await cdCommand.action?.(
      context,
      nextDir,
    )) as MessageActionReturn;

    expect(result.type).toBe('message');
    expect(result.messageType).toBe('error');
    expect(result.content).toContain('restrictive sandbox');
    expect(relocateWorkingDirectory).not.toHaveBeenCalled();
  });

  // 【補足】相対パスは現在のターゲットディレクトリを基準に解決し、移動後にモデルへ
  // 「作業ディレクトリが変わった」文脈（旧→新）を通知すること。
  it('moves to a relative path resolved from the current target directory', async () => {
    const result = (await cdCommand.action?.(
      context,
      '../next',
    )) as MessageActionReturn;
    const realCurrentDir = await realpath(currentDir);
    const realNextDir = await realpath(nextDir);

    expect(relocateWorkingDirectory).toHaveBeenCalledWith(
      realNextDir,
      realNextDir,
    );
    expect(addWorkingDirectoryChangedContext).toHaveBeenCalledWith(
      realCurrentDir,
      realNextDir,
    );
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: `Moved to ${realNextDir}.`,
    });
  });

  // 【補足】Windows 形式の `~\名前` もホームディレクトリ基準で解決すること（存在しない場合のエラーメッセージで確認）。
  it('resolves a Windows-style home-relative path from the home directory', async () => {
    const missingName = `qwen-cd-missing-${process.pid}-${Date.now()}`;
    const expectedPath = path.normalize(path.join(os.homedir(), missingName));

    const result = (await cdCommand.action?.(
      context,
      `~\\${missingName}`,
    )) as MessageActionReturn;

    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: `Couldn't find a directory at ${expectedPath}.`,
    });
    expect(relocateWorkingDirectory).not.toHaveBeenCalled();
  });

  // 【補足】実際にホーム直下に一時フォルダーを作って `~\名前` で移動できることを確認する（finally で必ず削除）。
  it('moves to a Windows-style home-relative directory', async () => {
    const homeSubdir = fs.mkdtempSync(
      path.join(os.homedir(), `qwen-cd-ok-${process.pid}-`),
    );

    try {
      const result = (await cdCommand.action?.(
        context,
        `~\\${path.basename(homeSubdir)}`,
      )) as MessageActionReturn;
      const realCurrentDir = await realpath(currentDir);
      const realHomeSubdir = await realpath(homeSubdir);

      expect(relocateWorkingDirectory).toHaveBeenCalledWith(
        realHomeSubdir,
        realHomeSubdir,
      );
      expect(addWorkingDirectoryChangedContext).toHaveBeenCalledWith(
        realCurrentDir,
        realHomeSubdir,
      );
      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: `Moved to ${realHomeSubdir}.`,
      });
    } finally {
      fs.rmSync(homeSubdir, { recursive: true, force: true });
    }
  });

  // 【補足】バックスラッシュでエスケープした空白（`space\ dir`）や、引用符で囲んだ連続空白入りのパスを扱えること。
  it('moves to a path with escaped spaces', async () => {
    const spacedDir = path.join(tmpDir, 'space dir');
    fs.mkdirSync(spacedDir);

    const result = (await cdCommand.action?.(
      context,
      '../space\\ dir',
    )) as MessageActionReturn;
    const realSpacedDir = await realpath(spacedDir);

    expect(relocateWorkingDirectory).toHaveBeenCalledWith(
      realSpacedDir,
      realSpacedDir,
    );
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: `Moved to ${realSpacedDir}.`,
    });
  });

  it('moves to a quoted path with repeated spaces', async () => {
    const spacedDir = path.join(tmpDir, 'space  dir');
    fs.mkdirSync(spacedDir);

    const result = (await cdCommand.action?.(
      context,
      '"../space  dir"',
    )) as MessageActionReturn;
    const realSpacedDir = await realpath(spacedDir);

    expect(relocateWorkingDirectory).toHaveBeenCalledWith(
      realSpacedDir,
      realSpacedDir,
    );
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: `Moved to ${realSpacedDir}.`,
    });
  });

  // 【補足】移動自体は成功したが、その後の付随処理（モデルへの文脈通知・メモリ再読み込み・MCP 再読み込み）が
  // 失敗した場合は、エラーではなく warning として「移動した＋何が失敗したか」を返すこと。
  it('reports a successful move when model context refresh fails afterward', async () => {
    addWorkingDirectoryChangedContext.mockRejectedValue(
      new Error('context failed'),
    );

    const result = (await cdCommand.action?.(
      context,
      '../next',
    )) as MessageActionReturn;
    const realNextDir = await realpath(nextDir);

    expect(relocateWorkingDirectory).toHaveBeenCalledWith(
      realNextDir,
      realNextDir,
    );
    expect(result).toEqual({
      type: 'message',
      messageType: 'warning',
      content: `Moved to ${realNextDir}. Model context refresh failed: context failed`,
    });
  });

  it('reports a successful move when memory refresh fails afterward', async () => {
    relocateWorkingDirectory.mockResolvedValue({
      memoryRefreshError: new Error('memory failed'),
    });

    const result = (await cdCommand.action?.(
      context,
      '../next',
    )) as MessageActionReturn;
    const realNextDir = await realpath(nextDir);

    expect(relocateWorkingDirectory).toHaveBeenCalledWith(
      realNextDir,
      realNextDir,
    );
    expect(result).toEqual({
      type: 'message',
      messageType: 'warning',
      content: `Moved to ${realNextDir}. Memory refresh failed: memory failed`,
    });
  });

  it('reports a successful move when MCP refresh fails afterward', async () => {
    relocateWorkingDirectory.mockResolvedValue({
      mcpRefreshError: new Error('MCP failed'),
    });

    const result = (await cdCommand.action?.(
      context,
      '../next',
    )) as MessageActionReturn;
    const realNextDir = await realpath(nextDir);

    expect(result).toEqual({
      type: 'message',
      messageType: 'warning',
      content: `Moved to ${realNextDir}. MCP refresh failed: MCP failed`,
    });
  });

  // 【補足】以下は信頼済みフォルダー（Folder Trust）機能が有効な場合のテスト。信頼されていないフォルダーへ
  // 移動する前に確認（confirm_action）を返し、承認されると overwriteConfirmed = true で同じコマンドが
  // 再実行される。1 回目でどのパスに確認を求めたかは、コマンド文字列をキーにモジュール内で記憶している。
  it('asks for confirmation before moving to an untrusted directory', async () => {
    context = createMockCommandContext({
      invocation: {
        raw: '/cd ../next',
        name: 'cd',
        args: '../next',
      },
      services: {
        config: context.services.config,
        settings: {
          merged: {
            security: {
              folderTrust: {
                enabled: true,
              },
            },
          },
        },
      },
    });

    const result = (await cdCommand.action?.(
      context,
      '../next',
    )) as ConfirmActionReturn;

    expect(result.type).toBe('confirm_action');
    expect(result.prompt).toContain(await realpath(nextDir));
    expect(result.prompt).toContain('trusted for future sessions');
    expect(result.originalInvocation.raw).toBe('/cd ../next');
    expect(relocateWorkingDirectory).not.toHaveBeenCalled();
  });

  // 【補足】確認待ちの記録は上限 50 件で、超えると全消去される。51 件の確認を発生させた後では、
  // 最初の pending-0 を「承認済み」として再実行しても記録が残っていないため、もう一度確認を求めること。
  it('drops stale trust confirmations after the pending cap', async () => {
    const services = {
      config: context.services.config,
      settings: {
        merged: {
          security: {
            folderTrust: {
              enabled: true,
            },
          },
        },
      },
    };

    for (let i = 0; i <= 50; i++) {
      const dir = path.join(currentDir, `pending-${i}`);
      fs.mkdirSync(dir);
      context = createMockCommandContext({
        invocation: {
          raw: `/cd pending-${i}`,
          name: 'cd',
          args: `pending-${i}`,
        },
        services,
      });

      const result = (await cdCommand.action?.(
        context,
        `pending-${i}`,
      )) as ConfirmActionReturn;

      expect(result.type).toBe('confirm_action');
    }

    context = createMockCommandContext({
      invocation: {
        raw: '/cd pending-0',
        name: 'cd',
        args: 'pending-0',
      },
      services,
    });
    context.overwriteConfirmed = true;

    const result = (await cdCommand.action?.(
      context,
      'pending-0',
    )) as ConfirmActionReturn;

    expect(result.type).toBe('confirm_action');
    expect(relocateWorkingDirectory).not.toHaveBeenCalled();
  });

  // 【補足】確認後に移動先がシンボリックリンクで別のディレクトリに差し替えられた場合（確認時と実行時でパスの実体が食い違う TOCTOU 問題への対策）、
  // 承認したのとは別の場所なので移動も信頼登録もせず、新しい実パスで改めて確認を求めること。
  it('asks again when confirmed path resolves to a different directory', async () => {
    const changedDir = path.join(tmpDir, 'changed');
    fs.mkdirSync(changedDir);
    const originalRealPath = await realpath(nextDir);
    context = createMockCommandContext({
      invocation: {
        raw: '/cd ../next',
        name: 'cd',
        args: '../next',
      },
      services: {
        config: context.services.config,
        settings: {
          merged: {
            security: {
              folderTrust: {
                enabled: true,
              },
            },
          },
        },
      },
    });

    await cdCommand.action?.(context, '../next');
    fs.rmSync(nextDir, { recursive: true, force: true });
    fs.symlinkSync(changedDir, nextDir);
    context.overwriteConfirmed = true;

    const result = (await cdCommand.action?.(
      context,
      '../next',
    )) as ConfirmActionReturn;

    expect(result.type).toBe('confirm_action');
    expect(result.prompt).not.toContain(originalRealPath);
    expect(result.prompt).toContain(await realpath(changedDir));
    expect(relocateWorkingDirectory).not.toHaveBeenCalled();
    expect(loadTrustedFolders().isPathTrusted(await realpath(changedDir))).toBe(
      undefined,
    );
  });

  // 【補足】承認後に移動し、移動が成功したら移動先を信頼済みとして保存すること（テスト名の「before moving」と違い、
  // 実装では保存は移動成功の後に行われる。いずれにせよ結果として信頼済み＋移動済みになることを確認している）。
  it('trusts the target directory after confirmation before moving', async () => {
    context = createMockCommandContext({
      invocation: {
        raw: '/cd ../next',
        name: 'cd',
        args: '../next',
      },
      services: {
        config: context.services.config,
        settings: {
          merged: {
            security: {
              folderTrust: {
                enabled: true,
              },
            },
          },
        },
      },
    });
    await cdCommand.action?.(context, '../next');
    context.overwriteConfirmed = true;

    const result = (await cdCommand.action?.(
      context,
      '../next',
    )) as MessageActionReturn;
    const realNextDir = await realpath(nextDir);

    expect(loadTrustedFolders().isPathTrusted(realNextDir)).toBe(true);
    expect(relocateWorkingDirectory).toHaveBeenCalledWith(
      realNextDir,
      realNextDir,
    );
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: `Moved to ${realNextDir}.`,
    });
  });

  // 【補足】信頼設定ファイルが壊れていて書き込みに失敗しても、移動は行い、warning で失敗を伝えること。
  it('reports a trust write failure after a confirmed move', async () => {
    context = createMockCommandContext({
      invocation: {
        raw: '/cd ../next',
        name: 'cd',
        args: '../next',
      },
      services: {
        config: context.services.config,
        settings: {
          merged: {
            security: {
              folderTrust: {
                enabled: true,
              },
            },
          },
        },
      },
    });
    await cdCommand.action?.(context, '../next');
    context.overwriteConfirmed = true;
    fs.writeFileSync(
      process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH']!,
      'invalid json',
    );

    const result = (await cdCommand.action?.(
      context,
      '../next',
    )) as MessageActionReturn;
    const realNextDir = await realpath(nextDir);

    expect(relocateWorkingDirectory).toHaveBeenCalledWith(
      realNextDir,
      realNextDir,
    );
    expect(result).toEqual({
      type: 'message',
      messageType: 'warning',
      content: expect.stringContaining(
        `Moved to ${realNextDir}. Trust setting update failed:`,
      ),
    });
  });

  // 【補足】承認後の移動自体が失敗した場合は、移動先を信頼済みとして登録しないこと。
  it('does not trust the target directory when moving after confirmation fails', async () => {
    context = createMockCommandContext({
      invocation: {
        raw: '/cd ../next',
        name: 'cd',
        args: '../next',
      },
      services: {
        config: context.services.config,
        settings: {
          merged: {
            security: {
              folderTrust: {
                enabled: true,
              },
            },
          },
        },
      },
    });
    await cdCommand.action?.(context, '../next');
    context.overwriteConfirmed = true;
    relocateWorkingDirectory.mockRejectedValue(new Error('move failed'));

    const result = (await cdCommand.action?.(
      context,
      '../next',
    )) as MessageActionReturn;
    const realNextDir = await realpath(nextDir);

    expect(result.type).toBe('message');
    expect(result.messageType).toBe('error');
    expect(result.content).toContain(`Couldn't move to ${realNextDir}`);
    expect(loadTrustedFolders().isPathTrusted(realNextDir)).toBe(undefined);
  });
});
