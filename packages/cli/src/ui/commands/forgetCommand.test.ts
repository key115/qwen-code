/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { forgetCommand } from './forgetCommand.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';

// 【補足】このファイルの役割: スラッシュコマンド `/forget <テキスト>`（forgetCommand.ts）の単体テスト。
// `/forget` は自動メモリー（managed auto-memory）から指定テキストに一致するエントリを削除するコマンド。
// 実処理は config.getMemoryManager() が返す MemoryManager に委譲されるため、ここではそれを vi.fn() のモックで置き換え、
// 「引数なし / Config 未ロード / 削除成功 / 一致なし / 例外」の各分岐で返るメッセージを検証する。
// `forgetCommand.action?.(...)` の `?.` はオプショナルチェーン。action が undefined なら呼ばずに undefined を返す。
describe('forgetCommand', () => {
  // 【補足】引数が空のときは使い方（Usage: /forget ...）をエラーとして返すことを確認する。
  it('returns error when no argument is given', async () => {
    const context = createMockCommandContext();
    const result = await forgetCommand.action?.(context, '');
    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: expect.stringContaining('/forget'),
    });
  });

  // 【補足】Config（services.config）が null の場合、例外にせずエラーメッセージを返すことを確認する。
  it('returns error when config is not loaded', async () => {
    const context = createMockCommandContext({ services: { config: null } });
    const result = await forgetCommand.action?.(context, 'something');
    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: expect.stringContaining('Config'),
    });
  });

  // 【補足】正常系。selectForgetCandidates() で候補が 1 件選ばれ、forgetMatches() が返した
  // systemMessage（'Forgot 1 entry.'）がそのまま info メッセージになることを確認する。
  // mockResolvedValue は「その値で resolve される Promise を返す」モック設定（async 関数の戻り値の代用）。
  it('returns info message on successful forget', async () => {
    const context = createMockCommandContext({
      services: {
        config: {
          getProjectRoot: vi.fn().mockReturnValue('/tmp/test-project'),
          getMemoryManager: vi.fn().mockReturnValue({
            selectForgetCandidates: vi
              .fn()
              .mockResolvedValue({ matches: [{ id: '1' }] }),
            forgetMatches: vi
              .fn()
              .mockResolvedValue({ systemMessage: 'Forgot 1 entry.' }),
          }),
        },
      },
    });
    const result = await forgetCommand.action?.(context, 'old preference');
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Forgot 1 entry.',
    });
  });

  // 【補足】一致するエントリが無く systemMessage が null の場合、`??` によるフォールバックで
  // 「一致なし（検索語を含む）」メッセージが返ることを確認する。
  it('returns fallback message when no entries match', async () => {
    const context = createMockCommandContext({
      services: {
        config: {
          getProjectRoot: vi.fn().mockReturnValue('/tmp/test-project'),
          getMemoryManager: vi.fn().mockReturnValue({
            selectForgetCandidates: vi.fn().mockResolvedValue({ matches: [] }),
            forgetMatches: vi.fn().mockResolvedValue({ systemMessage: null }),
          }),
        },
      },
    });
    const result = await forgetCommand.action?.(context, 'nonexistent');
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: expect.stringContaining('nonexistent'),
    });
  });

  // 【補足】MemoryManager が例外（ここではファイル権限エラー EACCES）を投げても、コマンドは
  // 例外を外へ投げず、エラー内容を含むエラーメッセージとして返すことを確認する（UI を落とさないため）。
  // mockRejectedValue は「その Error で reject される Promise を返す」設定。
  it('returns error message when memory manager throws', async () => {
    const context = createMockCommandContext({
      services: {
        config: {
          getProjectRoot: vi.fn().mockReturnValue('/tmp/test-project'),
          getMemoryManager: vi.fn().mockReturnValue({
            selectForgetCandidates: vi
              .fn()
              .mockRejectedValue(new Error('EACCES: permission denied')),
          }),
        },
      },
    });
    const result = await forgetCommand.action?.(context, 'something');
    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: expect.stringContaining('EACCES: permission denied'),
    });
  });

  // 【補足】ACP（Agent Client Protocol。エディター等の外部クライアント連携）モードでも使えるよう
  // supportedModes に 'acp' が含まれることを確認する。
  it('declares acp in supportedModes', () => {
    expect(forgetCommand.supportedModes).toEqual(['interactive', 'acp']);
  });
});
