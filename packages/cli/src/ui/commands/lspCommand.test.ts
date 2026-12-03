/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /lsp コマンド（lspCommand.ts）の単体テスト。
// /lsp は LSP（Language Server Protocol。clangd や pyright などの言語サーバー）の接続状態を表示するコマンド。
// LSP 機能は実験的で、--experimental-lsp で有効化する。実行モードごとに出力先が異なる:
// - 非対話 / ACP モード: 状態を Markdown の表にして戻り値のメッセージで返す（絵文字は使わない）
// - 対話モード: 戻り値は undefined で、表を履歴（ui.addItem）に追加する
import { describe, expect, it, vi } from 'vitest';
import type { LspClient } from '@qwen-code/qwen-code-core';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';
import { MessageType } from '../types.js';
import { lspCommand } from './lspCommand.js';

// 【補足】LSP の有効／無効と LSP クライアントを差し替えられる Config のモックを作るヘルパー。
// Partial<LspClient> により、getServerStatus を持たないクライアントも表現できる。
const createConfig = ({
  enabled = true,
  client,
}: {
  enabled?: boolean;
  client?: Partial<LspClient>;
}) => ({
  isLspEnabled: vi.fn().mockReturnValue(enabled),
  getLspClient: vi.fn().mockReturnValue(client),
});

describe('lspCommand', () => {
  // 状態表示のみを行うので、ACP を含む 3 つのモードすべてに対応していること。
  it('declares ACP support for the status-only path', () => {
    expect(lspCommand.supportedModes).toEqual([
      'interactive',
      'non_interactive',
      'acp',
    ]);
  });

  // ストリーミング中（モデル応答中）でも実行できること。
  it('opts in to running during streaming', () => {
    expect(lspCommand.canRunDuringStreaming).toBe(true);
  });

  // 非対話モードで Config が無ければエラーを返し、履歴には追加しないこと。
  it('returns an error when config is unavailable in non-interactive mode', async () => {
    if (!lspCommand.action) {
      throw new Error('lspCommand must have an action');
    }
    const context = createMockCommandContext({
      executionMode: 'non_interactive',
      services: { config: null },
    });

    const result = await lspCommand.action(context, '');

    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: 'Config not available.',
    });
    expect(context.ui.addItem).not.toHaveBeenCalled();
  });

  // LSP が無効なら、有効化の方法（--experimental-lsp）を案内すること。
  it('returns disabled guidance in non-interactive mode', async () => {
    if (!lspCommand.action) {
      throw new Error('lspCommand must have an action');
    }
    const context = createMockCommandContext({
      executionMode: 'non_interactive',
      services: {
        config: createConfig({ enabled: false }) as unknown as never,
      },
    });

    const result = await lspCommand.action(context, '');

    expect(result).toMatchObject({
      type: 'message',
      messageType: 'info',
      content: expect.stringContaining('--experimental-lsp'),
    });
    expect(context.ui.addItem).not.toHaveBeenCalled();
  });

  // 【補足】LSP は有効だがクライアントが接続されていない場合、調査のヒント（QWEN_RUNTIME_DIR）を含む案内を返すこと。
  it('returns guidance when LSP is enabled but no client is connected', async () => {
    if (!lspCommand.action) {
      throw new Error('lspCommand must have an action');
    }
    const context = createMockCommandContext({
      executionMode: 'non_interactive',
      services: {
        config: createConfig({ client: undefined }) as unknown as never,
      },
    });

    const result = await lspCommand.action(context, '');

    expect(result).toMatchObject({
      type: 'message',
      messageType: 'info',
      content: expect.stringContaining('QWEN_RUNTIME_DIR'),
    });
    expect(context.ui.addItem).not.toHaveBeenCalled();
  });

  // サーバー状態を取得する getServerStatus を持たないクライアントでも落ちずに案内を返すこと。
  it('handles clients that do not expose server status', async () => {
    if (!lspCommand.action) {
      throw new Error('lspCommand must have an action');
    }
    const context = createMockCommandContext({
      executionMode: 'non_interactive',
      services: {
        config: createConfig({ client: {} }) as unknown as never,
      },
    });

    const result = await lspCommand.action(context, '');

    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'LSP is enabled, but server status is unavailable.',
    });
    expect(context.ui.addItem).not.toHaveBeenCalled();
  });

  // LSP サーバーが 1 つも設定されていなければ、その旨を伝えること。
  it('reports when no LSP servers are configured', async () => {
    if (!lspCommand.action) {
      throw new Error('lspCommand must have an action');
    }
    const context = createMockCommandContext({
      executionMode: 'non_interactive',
      services: {
        config: createConfig({
          client: { getServerStatus: vi.fn().mockReturnValue([]) },
        }) as unknown as never,
      },
    });

    const result = await lspCommand.action(context, '');

    expect(result).toMatchObject({
      type: 'message',
      messageType: 'info',
      content: expect.stringContaining('No LSP servers configured'),
    });
    expect(context.ui.addItem).not.toHaveBeenCalled();
  });

  // 【補足】正常なサーバーと起動失敗したサーバーが混在する場合の表示。名前・コマンド・言語・状態の表になり、
  // 失敗時は理由（startup failed）も併記する。非対話モードでは絵文字（✅ 等）を含めないことも確認する。
  it('renders mixed server status without emoji in non-interactive mode', async () => {
    if (!lspCommand.action) {
      throw new Error('lspCommand must have an action');
    }
    const context = createMockCommandContext({
      executionMode: 'non_interactive',
      services: {
        config: createConfig({
          client: {
            getServerStatus: vi.fn().mockReturnValue([
              {
                name: 'clangd',
                status: 'READY',
                command: 'clangd',
                languages: ['c', 'cpp'],
              },
              {
                name: 'pyright',
                status: 'FAILED',
                command: 'pyright-langserver',
                languages: ['python'],
                error: 'startup failed',
              },
            ]),
          },
        }) as unknown as never,
      },
    });

    const result = await lspCommand.action(context, '');

    expect(result).toMatchObject({
      type: 'message',
      messageType: 'info',
      content: expect.stringContaining('**LSP Server Status**'),
    });
    if (!result || result.type !== 'message') {
      throw new Error('Expected message result');
    }
    expect(result.content).toContain('| clangd | `clangd` | c, cpp | READY |');
    expect(result.content).toContain(
      '| pyright | `pyright-langserver` | python | FAILED - startup failed |',
    );
    expect(result.content).not.toMatch(/[✅⏳❌✓◌✗⚪❓]/u);
    expect(context.ui.addItem).not.toHaveBeenCalled();
  });

  // ACP モードでも状態の表をメッセージとして返すこと。
  it('returns server status as a message in ACP mode', async () => {
    if (!lspCommand.action) {
      throw new Error('lspCommand must have an action');
    }
    const context = createMockCommandContext({
      executionMode: 'acp',
      services: {
        config: createConfig({
          client: {
            getServerStatus: vi.fn().mockReturnValue([
              {
                name: 'tsserver',
                status: 'READY',
                command: 'typescript-language-server',
                languages: ['typescript'],
              },
            ]),
          },
        }) as unknown as never,
      },
    });

    const result = await lspCommand.action(context, '');

    expect(result).toMatchObject({
      type: 'message',
      messageType: 'info',
      content: expect.stringContaining(
        '| tsserver | `typescript-language-server` | typescript | READY |',
      ),
    });
    expect(context.ui.addItem).not.toHaveBeenCalled();
  });

  // 対話モードでは表を履歴に追加し、戻り値は返さないこと。
  it('adds the rendered status to history in interactive mode', async () => {
    if (!lspCommand.action) {
      throw new Error('lspCommand must have an action');
    }
    const context = createMockCommandContext({
      services: {
        config: createConfig({
          client: {
            getServerStatus: vi.fn().mockReturnValue([
              {
                name: 'clangd',
                status: 'READY',
                command: 'clangd',
                languages: ['cpp'],
              },
            ]),
          },
        }) as unknown as never,
      },
    });

    const result = await lspCommand.action(context, '');

    expect(result).toBeUndefined();
    expect(context.ui.addItem).toHaveBeenCalledWith(
      {
        type: MessageType.INFO,
        text: expect.stringContaining('| clangd | `clangd` | cpp | READY |'),
      },
      expect.any(Number),
    );
  });
});
