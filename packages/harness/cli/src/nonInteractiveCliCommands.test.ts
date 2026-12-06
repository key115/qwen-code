/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '@qwen-code/core';
import type { LoadedSettings } from './config/settings.js';
import { CommandService } from './services/CommandService.js';
import { CommandKind, type SlashCommand } from './ui/commands/types.js';
import { handleSlashCommand } from './nonInteractiveCliCommands.js';
import { renameCommand } from './ui/commands/renameCommand.js';

// 【補足】このファイルの役割: nonInteractiveCliCommands.ts の handleSlashCommand() の単体テスト。
// ヘッドレス実行（qwen -p）・SDK・デーモンのスレッドセッションなど非対話経路で
// スラッシュコマンドを入力したとき、結果が次のどれに分類されるかを確認する:
//   - query: モデルに送るプロンプト（コマンドが submit_prompt を返した場合）
//   - direct_output: モデルを呼ばずにそのまま出力（message / void / tool / 中断 / エラー表示）
//   - unknown_command_fallback: 未知のコマンドだが、コマンド一覧を添えてモデルに判断を任せる
//   - undefined: スラッシュコマンドではなく通常テキスト（例: '/etc/hosts ...' のようなパス）
// CommandService.create を vi.spyOn で差し替え、各テストで用意したコマンド定義だけを返させる。
// 主な呼び出し元: src/thread-manager/thread-session/turn/sessionSlashCommands.ts。

// 【補足】起動ゲート（スキル・プラグイン読み込みなどの完了待ち）を何もしない関数に置き換え、
// コマンド解決と結果変換のロジックだけを検証できるようにする。

vi.mock('./startup/startupModePolicy.js', () => ({
  waitForCommandCatalogReady: vi.fn(),
  waitForSlashCommandReady: vi.fn(),
}));

describe('handleSlashCommand', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】'/goal set demo' のような入れ子コマンドでは、action に渡る invocation の name が
  // 親（goal）ではなく末端のサブコマンド（set）、args が 'demo' になることを確認する。
  // submit_prompt の結果は query に変換され、呼び出しごとの UUID（commandInvocationId）が付く。
  it('executes a nested command with its leaf invocation identity', async () => {
    const action = vi.fn(async () => ({
      type: 'submit_prompt' as const,
      content: 'goal prompt',
    }));
    const commands: readonly SlashCommand[] = [
      {
        name: 'goal',
        description: 'Manage goals',
        kind: CommandKind.BUILT_IN,
        subCommands: [
          {
            name: 'set',
            description: 'Set a goal',
            kind: CommandKind.BUILT_IN,
            takesArgs: true,
            action,
          },
        ],
      },
    ];
    vi.spyOn(CommandService, 'create').mockResolvedValue({
      getCommands: () => commands,
    } as CommandService);
    const config = {
      getSessionId: () => 'nested-command-session',
    } as unknown as Config;

    const result = await handleSlashCommand(
      '/goal set demo',
      new AbortController(),
      config,
      {} as LoadedSettings,
    );

    expect(result).toMatchObject({ type: 'query', content: 'goal prompt' });
    expect(action).toHaveBeenCalledWith(
      expect.objectContaining({
        invocation: {
          raw: '/goal set demo',
          name: 'set',
          args: 'demo',
        },
      }),
      'demo',
    );
    expect(result).toMatchObject({
      type: 'query',
      content: 'goal prompt',
      commandInvocationId: expect.any(String),
    });
  });

  // 【補足】中断（AbortController.abort()）の扱い: action 実行中に親が中断したら、例外ではなく
  // 空の direct_output を返す。action は abortSignal の 'abort' イベントで resolve する Promise を返し、
  // started が設定される（= action が実際に始まった）のを vi.waitFor で待ってから abort() する。
  // こうしないと action が始まる前に中断してしまい、検証したい経路を通らない。
  it('returns empty direct output when the parent aborts a command action', async () => {
    let started: (() => void) | undefined;
    const action = vi.fn(
      async (context) =>
        new Promise<void>((resolve) => {
          started = () => {
            context.abortSignal?.addEventListener('abort', () => resolve(), {
              once: true,
            });
          };
          started();
        }),
    );
    const commands: readonly SlashCommand[] = [
      {
        name: 'claim',
        description: 'Run extension command',
        kind: CommandKind.DYNAMIC,
        action,
      },
    ];
    vi.spyOn(CommandService, 'create').mockResolvedValue({
      getCommands: () => commands,
    } as CommandService);
    const controller = new AbortController();
    const config = {
      getSessionId: () => 'aborted-command-session',
    } as unknown as Config;

    const resultPromise = handleSlashCommand(
      '/claim',
      controller,
      config,
      {} as LoadedSettings,
    );
    await vi.waitFor(() => expect(started).toBeTypeOf('function'));
    controller.abort();

    await expect(resultPromise).resolves.toEqual({
      type: 'direct_output',
      resultText: '',
    });
  });

  // 【補足】action が何も返さない（undefined）コマンドは「処理済み」とみなし、モデルへ問い合わせない。
  // ここで未知コマンド扱いにしてモデルに回すと、実行済みのコマンドに対して余計な応答が生成されてしまう。
  it('treats a matched void action as handled without querying the model', async () => {
    const action = vi.fn(async () => undefined);
    const commands: readonly SlashCommand[] = [
      {
        name: 'pause-local-work',
        description: 'Pause local work',
        kind: CommandKind.BUILT_IN,
        action,
      },
    ];
    vi.spyOn(CommandService, 'create').mockResolvedValue({
      getCommands: () => commands,
    } as CommandService);

    const result = await handleSlashCommand(
      '/pause-local-work',
      new AbortController(),
      { getSessionId: () => 'void-command-session' } as unknown as Config,
      {} as LoadedSettings,
    );

    expect(result).toEqual({ type: 'direct_output', resultText: '' });
    expect(action).toHaveBeenCalledOnce();
  });

  // 【補足】message 結果はテキストをそのまま出力し、messageType が 'error' なら isError: true を付ける
  // （呼び出し側で終了コードやエラー表示に反映される）。
  it('returns message actions as direct output', async () => {
    const commands: readonly SlashCommand[] = [
      {
        name: 'local-status',
        description: 'Show local status',
        kind: CommandKind.BUILT_IN,
        action: async () => ({
          type: 'message' as const,
          messageType: 'error' as const,
          content: 'Local status failed',
        }),
      },
    ];
    vi.spyOn(CommandService, 'create').mockResolvedValue({
      getCommands: () => commands,
    } as CommandService);

    const result = await handleSlashCommand(
      '/local-status',
      new AbortController(),
      { getSessionId: () => 'message-command-session' } as unknown as Config,
      {} as LoadedSettings,
    );

    expect(result).toEqual({
      type: 'direct_output',
      resultText: 'Local status failed',
      isError: true,
    });
  });

  // 【補足】tool 結果で postSubmitPrompt（続けてモデルに送るプロンプト）が無い場合は、空の direct_output。
  it('treats tool actions without a follow-up prompt as handled', async () => {
    const commands: readonly SlashCommand[] = [
      {
        name: 'local-tool',
        description: 'Run a local tool',
        kind: CommandKind.BUILT_IN,
        action: async () => ({
          type: 'tool' as const,
          toolName: 'LocalTool',
          toolArgs: {},
        }),
      },
    ];
    vi.spyOn(CommandService, 'create').mockResolvedValue({
      getCommands: () => commands,
    } as CommandService);

    const result = await handleSlashCommand(
      '/local-tool',
      new AbortController(),
      { getSessionId: () => 'tool-command-session' } as unknown as Config,
      {} as LoadedSettings,
    );

    expect(result).toEqual({ type: 'direct_output', resultText: '' });
  });

  // 【補足】action を持たずサブコマンドだけを持つ親コマンドを単独で呼んだ場合、未知コマンドとして
  // モデルへ「素通り（fall through）」させず、「サブコマンドが必要」というエラーを直接返す。
  it('does not fall through when a matched parent requires a subcommand', async () => {
    const commands: readonly SlashCommand[] = [
      {
        name: 'parent',
        description: 'Parent command',
        kind: CommandKind.BUILT_IN,
        subCommands: [
          {
            name: 'child',
            description: 'Child command',
            kind: CommandKind.BUILT_IN,
            action: async () => undefined,
          },
        ],
      },
    ];
    vi.spyOn(CommandService, 'create').mockResolvedValue({
      getCommands: () => commands,
    } as CommandService);

    const result = await handleSlashCommand(
      '/parent',
      new AbortController(),
      { getSessionId: () => 'parent-command-session' } as unknown as Config,
      {} as LoadedSettings,
    );

    expect(result).toEqual({
      type: 'direct_output',
      resultText: "Command '/parent' requires a subcommand.",
      isError: true,
    });
  });
  // 【補足】実際の組み込みコマンド renameCommand を使った結合寄りのテスト。
  // 非対話モードには「会話内容からセッション名を自動生成する」UI が無いため、引数なしはエラーになる。
  describe('/rename', () => {
    // 【補足】renameCommand は context.services.agentContext.config 経由で Config を参照するため、
    // getter `config` で自分自身を返す自己参照オブジェクトにしている。persistSessionTitle が保存処理のモック。
    function renameConfig() {
      const persistSessionTitle = vi.fn().mockResolvedValue(undefined);
      const config = {
        getSessionId: () => 'rename-session',
        persistSessionTitle,
        get config() {
          return config;
        },
      };
      return { config: config as unknown as Config, persistSessionTitle };
    }

    beforeEach(() => {
      vi.spyOn(CommandService, 'create').mockResolvedValue({
        getCommands: () => [renameCommand],
      } as unknown as CommandService);
    });

    it('renames with an explicit name', async () => {
      const { config, persistSessionTitle } = renameConfig();

      const result = await handleSlashCommand(
        '/rename foo',
        new AbortController(),
        config,
        {} as LoadedSettings,
      );

      expect(persistSessionTitle).toHaveBeenCalledWith('foo');
      expect(result).toEqual({
        type: 'direct_output',
        resultText: 'Session renamed to: foo',
      });
    });

    it('reports name generation as unavailable without an argument', async () => {
      const { config, persistSessionTitle } = renameConfig();

      const result = await handleSlashCommand(
        '/rename',
        new AbortController(),
        config,
        {} as LoadedSettings,
      );

      expect(persistSessionTitle).not.toHaveBeenCalled();
      expect(result).toEqual({
        type: 'direct_output',
        resultText:
          'Name generation is not available here. Usage: /rename <name>',
        isError: true,
      });
    });
  });

  // 【補足】一致するコマンドが無いスラッシュ入力の扱い。用意するコマンドは
  // スキル 2 つ（モデルが呼び出せる）と、hidden な組み込みコマンド compact。
  describe('unresolved slash input', () => {
    beforeEach(() => {
      vi.spyOn(CommandService, 'create').mockResolvedValue({
        getCommands: () => [
          {
            name: 'security-scan',
            description: 'Scan',
            kind: CommandKind.SKILL,
          },
          {
            name: 'simplify',
            description: 'Simplify',
            kind: CommandKind.SKILL,
          },
          {
            name: 'compact',
            description: 'Compact',
            kind: CommandKind.BUILT_IN,
            hidden: true,
          },
        ],
      } as unknown as CommandService);
    });

    // 【補足】'/16 总地址…'（数字で始まる質問文）は未知コマンドとしてモデルに回す。その際
    // availableCommandNames には組み込み以外（モデルが呼べる）のコマンド名だけ、
    // availableCommandCount には hidden を除いた表示可能なコマンド数が入る。
    // 近い候補が無いので suggestion プロパティは付かない（toEqual で厳密に確認）。
    it('falls back to the model with the visible command inventory', async () => {
      const config = {
        getSessionId: () => 'fallback-session',
      } as unknown as Config;

      const result = await handleSlashCommand(
        '/16 总地址65,536，怎么算的',
        new AbortController(),
        config,
        {} as LoadedSettings,
      );

      expect(result).toEqual({
        type: 'unknown_command_fallback',
        commandName: '16',
        availableCommandNames: ['security-scan', 'simplify'],
        availableCommandCount: 2,
      });
    });

    // 【補足】タイプミス '/simplfy' は編集距離（レーベンシュタイン距離）1 なので 'simplify' を提案する。
    it('suggests the closest command within edit distance two', async () => {
      const config = {
        getSessionId: () => 'fallback-suggestion-session',
      } as unknown as Config;

      const result = await handleSlashCommand(
        '/simplfy',
        new AbortController(),
        config,
        {} as LoadedSettings,
      );

      expect(result).toMatchObject({
        type: 'unknown_command_fallback',
        commandName: 'simplfy',
        suggestion: 'simplify',
      });
    });

    // 【補足】'/etc/hosts' のようなパスに見える入力はコマンドとして扱わず undefined を返し、
    // 呼び出し側は通常のプロンプトとしてそのままモデルに送る。
    it('still treats path-like input as plain text', async () => {
      const config = {
        getSessionId: () => 'fallback-path-session',
      } as unknown as Config;

      const result = await handleSlashCommand(
        '/etc/hosts is unreadable',
        new AbortController(),
        config,
        {} as LoadedSettings,
      );

      expect(result).toBeUndefined();
    });
  });
});
