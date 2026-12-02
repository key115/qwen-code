/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: NativeLspClient（NativeLspService を LspClient インターフェースに
// 適合させるアダプター、packages/core/src/lsp/NativeLspClient.ts）の getServerStatus() を検証する。
// getServerStatus() は packages/cli/src/ui/commands/lspCommand.ts の /lsp コマンドから呼ばれ、
// 各 LSP サーバーの状態（名前・状態・コマンド・対応言語・エラー）を一覧表示するのに使われる。
// NativeLspService 本体は起動しないため、必要なメソッドだけを持つオブジェクトをモックとして渡す。
import { describe, expect, it, vi } from 'vitest';
import { NativeLspClient } from './NativeLspClient.js';
import type { NativeLspService } from './native-lsp-service.js';
import type { LspServerHandle } from './types.js';

// 【補足】テスト用の LspServerHandle を作るヘルパー。既定値（clangd・READY）に overrides を
// スプレッド構文で上書きする。Partial<T> は「T の全プロパティを省略可能にした型」。
// `as LspServerHandle` は実際のハンドルが持つ connection/process 等を省略するための型アサーション
// （Java のキャストに近いが、実行時の検査は行われない）。
const createHandle = (overrides: Partial<LspServerHandle>): LspServerHandle =>
  ({
    config: {
      name: 'clangd',
      languages: ['cpp'],
      command: 'clangd',
      args: [],
      transport: 'stdio',
      rootUri: 'file:///workspace',
      workspaceFolder: '/workspace',
    },
    status: 'READY',
    ...overrides,
  }) as LspServerHandle;

describe('NativeLspClient', () => {
  // 【補足】状態の取得元が getStatus()（名前→状態の Map）ではなく getServerHandles()（実際の
  // ハンドル）であることを検証する。getStatus() 側には古いサーバー 'stale-server' や異なる状態
  // 'FAILED' を仕込み、それらが結果に混ざらないこと・getStatus() が呼ばれないことを確認する。
  // ハンドルの config（languages: ['c','cpp'] など）がそのまま結果に反映されることも見る。
  it('returns status details from the current server handles', () => {
    const service = {
      getStatus: vi.fn().mockReturnValue(
        new Map([
          ['clangd', 'FAILED'],
          ['stale-server', 'READY'],
        ]),
      ),
      getServerHandles: vi.fn().mockReturnValue(
        new Map([
          [
            'clangd',
            createHandle({
              status: 'READY',
              config: {
                name: 'clangd',
                languages: ['c', 'cpp'],
                command: 'clangd',
                args: ['--background-index'],
                transport: 'stdio',
                rootUri: 'file:///workspace',
                workspaceFolder: '/workspace',
              },
            }),
          ],
        ]),
      ),
    } as unknown as NativeLspService;

    const client = new NativeLspClient(service);

    expect(client.getServerStatus()).toEqual([
      {
        name: 'clangd',
        status: 'READY',
        command: 'clangd',
        languages: ['c', 'cpp'],
      },
    ]);
    expect(service.getStatus).not.toHaveBeenCalled();
  });

  // 【補足】handle.error に Error インスタンス以外（ここでは文字列）が入っていても、
  // String() で文字列化して error フィールドに出すことを検証する。起動失敗の原因が throw された
  // 任意の値（unknown）でありうるため、表示が壊れないことを保証する。
  // `as unknown as Error` は型検査を回避して意図的に不正な値を入れるための二段階アサーション。
  it('stringifies non-Error startup failures', () => {
    const service = {
      getServerHandles: vi.fn().mockReturnValue(
        new Map([
          [
            'pyright',
            createHandle({
              status: 'FAILED',
              config: {
                name: 'pyright',
                languages: ['python'],
                command: 'pyright-langserver',
                args: ['--stdio'],
                transport: 'stdio',
                rootUri: 'file:///workspace',
                workspaceFolder: '/workspace',
              },
              error: 'startup failed' as unknown as Error,
            }),
          ],
        ]),
      ),
    } as unknown as NativeLspService;

    const client = new NativeLspClient(service);

    expect(client.getServerStatus()).toEqual([
      {
        name: 'pyright',
        status: 'FAILED',
        command: 'pyright-langserver',
        languages: ['python'],
        error: 'startup failed',
      },
    ]);
  });
});
