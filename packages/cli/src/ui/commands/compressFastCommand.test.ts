/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  CompressionStatus,
  type ChatCompressionInfo,
  type LlmClient,
} from '@qwen-code/qwen-code-core';
import { vi, describe, it, expect, beforeEach } from 'vitest';
import { compressFastCommand } from './compressFastCommand.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';
import { MessageType } from '../types.js';

// 【補足】このファイルの役割: `/compress-fast` スラッシュコマンド（compressFastCommand.ts）の単体テスト。
// `/compress-fast` は LLM に要約を頼まず、ルールベース（古いツール結果の削除など）で
// 素早く履歴を縮めるコマンド。実処理は packages/core/src/core/client.ts の
// tryCompressChatFast()（内部で packages/core/src/core/llm-chat.ts の compressFast() を呼ぶ）。
// LLM を使わないので引数（カスタム指示）を取らない点が `/compress` との大きな違い。
// テストでは tryCompressChatFast をモック化し、二重実行防止・引数の拒否・実行モード
// （interactive / non_interactive / acp）ごとの結果表示・推定値フラグの受け渡しを検証する。
// 対になるテスト: compressCommand.test.ts（LLM 要約版の /compress）。

describe('compressFastCommand', () => {
  let context: ReturnType<typeof createMockCommandContext>;
  // 【補足】LlmClient.tryCompressChatFast の代わりのモック。結果や例外を各テストで差し込む。
  let mockTryCompressChatFast: ReturnType<typeof vi.fn>;

  // 【補足】config.getLlmClient() がモックを持つオブジェクトを返す interactive モードの
  // コンテキストを毎テスト前に作る（executionMode 未指定時は interactive 扱い）。
  beforeEach(() => {
    mockTryCompressChatFast = vi.fn();
    context = createMockCommandContext({
      services: {
        config: {
          getLlmClient: () =>
            ({
              tryCompressChatFast: mockTryCompressChatFast,
            }) as unknown as LlmClient,
        },
      },
    });
  });

  // 【補足】既に圧縮中（pendingItem が COMPRESSION かつ isPending）なら、エラーを出して
  // 圧縮処理を呼ばないこと。/compress と同じ二重実行防止。
  it('should do nothing if a compression is already pending', async () => {
    context.ui.pendingItem = {
      type: MessageType.COMPRESSION,
      compression: {
        isPending: true,
        originalTokenCount: null,
        newTokenCount: null,
        compressionStatus: null,
      },
    };
    await compressFastCommand.action!(context, '');
    expect(context.ui.addItem).toHaveBeenCalledWith(
      expect.objectContaining({
        type: MessageType.ERROR,
        text: 'Already compressing, wait for previous request to complete',
      }),
      expect.any(Number),
    );
    expect(mockTryCompressChatFast).not.toHaveBeenCalled();
  });

  // 【補足】tryCompressChatFast は引数なしで呼ばれること（toHaveBeenCalledWith() は
  // 「引数ゼロで呼ばれた」ことの検証）。
  it('should call tryCompressChatFast without arguments', async () => {
    mockTryCompressChatFast.mockResolvedValue({
      originalTokenCount: 200,
      newTokenCount: 100,
      compressionStatus: CompressionStatus.COMPRESSED,
    } satisfies ChatCompressionInfo);

    await compressFastCommand.action!(context, '');

    expect(mockTryCompressChatFast).toHaveBeenCalledWith();
  });

  // 【補足】ACP モードで `/compress-fast continue investigating` のように余分な文字列が
  // 付いていたら、圧縮せずに「引数は受け付けない」旨のメッセージを返すこと。
  // 【推測】ユーザーが /compress のつもりで指示を書いた場合に、指示が黙って無視されるのを防ぐため。
  it('should reject trailing text in ACP mode', async () => {
    const ctx = createMockCommandContext({
      executionMode: 'acp',
      invocation: {
        raw: '/compress-fast continue investigating',
        name: 'compress-fast',
        args: 'continue investigating',
      },
      services: {
        config: {
          getLlmClient: () =>
            ({
              tryCompressChatFast: mockTryCompressChatFast,
            }) as unknown as LlmClient,
        },
      },
    });

    const result = await compressFastCommand.action!(ctx, '');

    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'The /compress-fast command does not accept arguments.',
    });
    expect(mockTryCompressChatFast).not.toHaveBeenCalled();
  });

  // 【補足】空白だけの引数は「引数なし」とみなして通常どおり圧縮すること。ACP では
  // stream_messages として「進捗（progress）」→「完了（done）」の 2 メッセージが流れる。
  it('should accept whitespace-only arguments in ACP mode', async () => {
    mockTryCompressChatFast.mockResolvedValue({
      originalTokenCount: 200,
      newTokenCount: 100,
      compressionStatus: CompressionStatus.COMPRESSED,
    } satisfies ChatCompressionInfo);
    const ctx = createMockCommandContext({
      executionMode: 'acp',
      invocation: {
        raw: '/compress-fast   ',
        name: 'compress-fast',
        args: '   ',
      },
      services: {
        config: {
          getLlmClient: () =>
            ({
              tryCompressChatFast: mockTryCompressChatFast,
            }) as unknown as LlmClient,
        },
      },
    });

    const result = await compressFastCommand.action!(ctx, '');
    expect(result?.type).toBe('stream_messages');
    const messages = [];
    if (result?.type === 'stream_messages') {
      for await (const message of result.messages) {
        messages.push(message);
      }
    }

    expect(messages).toEqual([
      {
        messageType: 'info',
        content: 'Compressing context (fast)...',
        contextCompression: { phase: 'progress' },
      },
      {
        messageType: 'info',
        content: 'Context compressed (200 -> 100).',
        contextCompression: {
          phase: 'done',
          originalTokenCount: 200,
          newTokenCount: 100,
          originalTokenCountIsEstimated: false,
          newTokenCountIsEstimated: false,
        },
      },
    ]);
    expect(mockTryCompressChatFast).toHaveBeenCalledWith();
  });

  // 【補足】圧縮する余地がなかった（NOOP）場合、ACP の 2 つ目のメッセージは
  // phase: 'noop' を持つこと。'noop' は「終端（terminal）」フェーズで、クライアントが
  // 処理中の行をこのメッセージで置き換えて表示を確定させるために使う。
  it('should mark the ACP no-op result as terminal', async () => {
    mockTryCompressChatFast.mockResolvedValue({
      originalTokenCount: 100,
      newTokenCount: 100,
      compressionStatus: CompressionStatus.NOOP,
    } satisfies ChatCompressionInfo);

    const ctx = createMockCommandContext({
      executionMode: 'acp',
      services: {
        config: {
          getLlmClient: () =>
            ({
              tryCompressChatFast: mockTryCompressChatFast,
            }) as unknown as LlmClient,
        },
      },
    });

    const result = await compressFastCommand.action!(ctx, '');
    expect(result?.type).toBe('stream_messages');
    const messages = [];
    if (result?.type === 'stream_messages') {
      for await (const message of result.messages) {
        messages.push(message);
      }
    }

    expect(messages).toEqual([
      {
        messageType: 'info',
        content: 'Compressing context (fast)...',
        contextCompression: { phase: 'progress' },
      },
      {
        messageType: 'info',
        content: 'No compression needed.',
        // Terminal, so a client replaces its pending row in place instead of
        // merging this frame into it and losing the sentence.
        // 終端フェーズなので、クライアントは処理中の行にこのフレームをマージする
        // （そして文章が失われる）のではなく、その場で置き換える。
        contextCompression: { phase: 'noop' },
      },
    ]);
  });

  // 【補足】interactive モードの成功時は compressionKind: 'fast' の COMPRESSION アイテムを
  // 履歴に追加し、最後に pendingItem をクリアすること（'fast' により UI が要約版と区別して描画する）。
  it('should display compression result on success (interactive)', async () => {
    mockTryCompressChatFast.mockResolvedValue({
      originalTokenCount: 200,
      newTokenCount: 100,
      compressionStatus: CompressionStatus.COMPRESSED,
    } satisfies ChatCompressionInfo);

    await compressFastCommand.action!(context, '');

    expect(context.ui.addItem).toHaveBeenCalledWith(
      {
        type: MessageType.COMPRESSION,
        compression: {
          isPending: false,
          originalTokenCount: 200,
          newTokenCount: 100,
          compressionStatus: CompressionStatus.COMPRESSED,
          compressionKind: 'fast',
        },
      },
      expect.any(Number),
    );
    expect(context.ui.setPendingItem).toHaveBeenLastCalledWith(null);
  });

  // 【補足】NOOP（トークン数が変わらない）の場合は COMPRESSION アイテムではなく
  // 「No compression needed.」という INFO を表示すること。
  it('should show "No compression needed" when tokens unchanged', async () => {
    mockTryCompressChatFast.mockResolvedValue({
      originalTokenCount: 100,
      newTokenCount: 100,
      compressionStatus: CompressionStatus.NOOP,
    } satisfies ChatCompressionInfo);

    await compressFastCommand.action!(context, '');

    expect(context.ui.addItem).toHaveBeenCalledWith(
      expect.objectContaining({
        type: MessageType.INFO,
        text: 'No compression needed.',
      }),
      expect.any(Number),
    );
  });

  // Issue #9309: the fast-compression banner mixes an API-reported baseline
  // with a locally adjusted count, so the UI item must carry per-side
  // provenance for the renderer to mark estimated numbers.
  //
  // 日本語
  // Issue #9309: 高速圧縮のバナーは、API が報告した基準値（圧縮前）と、ローカルで
  // 補正した値（圧縮後）を混在させて表示する。そのため UI アイテムには前後それぞれの
  // 出所情報（provenance = 推定値かどうか）を持たせ、描画側が推定値に印を付けられるようにする。
  // 【補足】ここでは /compress とは逆に「圧縮後だけが推定値」になる点に注意。
  it('should pass token-count provenance to the compression item (interactive)', async () => {
    mockTryCompressChatFast.mockResolvedValue({
      originalTokenCount: 200,
      newTokenCount: 100,
      originalTokenCountIsEstimated: false,
      newTokenCountIsEstimated: true,
      compressionStatus: CompressionStatus.COMPRESSED,
    } satisfies ChatCompressionInfo);

    await compressFastCommand.action!(context, '');

    expect(context.ui.addItem).toHaveBeenCalledWith(
      {
        type: MessageType.COMPRESSION,
        compression: {
          isPending: false,
          originalTokenCount: 200,
          newTokenCount: 100,
          compressionStatus: CompressionStatus.COMPRESSED,
          compressionKind: 'fast',
          originalTokenCountIsEstimated: false,
          newTokenCountIsEstimated: true,
        },
      },
      expect.any(Number),
    );
  });

  // 【補足】non_interactive の結果文では推定値側（圧縮後）に「~」が付くこと（"200 -> ~100"）。
  it('should mark estimated counts in the non-interactive message', async () => {
    mockTryCompressChatFast.mockResolvedValue({
      originalTokenCount: 200,
      newTokenCount: 100,
      originalTokenCountIsEstimated: false,
      newTokenCountIsEstimated: true,
      compressionStatus: CompressionStatus.COMPRESSED,
    } satisfies ChatCompressionInfo);

    const ctx = createMockCommandContext({
      executionMode: 'non_interactive',
      services: {
        config: {
          getLlmClient: () =>
            ({
              tryCompressChatFast: mockTryCompressChatFast,
            }) as unknown as LlmClient,
        },
      },
    });

    const result = await compressFastCommand.action!(ctx, '');

    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Context compressed (200 -> ~100).',
    });
  });

  // 【補足】以下 3 件はエラー時・成功時のモード別の返し方の検証:
  //   - interactive で例外 → ERROR アイテムを表示し pendingItem をクリア
  //   - non_interactive で例外 → messageType: 'error' のメッセージを戻り値で返す
  //   - non_interactive で成功 → messageType: 'info' の結果文を戻り値で返す
  it('should handle errors gracefully', async () => {
    const error = new Error('Compression failed');
    mockTryCompressChatFast.mockRejectedValue(error);

    await compressFastCommand.action!(context, '');

    expect(context.ui.addItem).toHaveBeenCalledWith(
      expect.objectContaining({
        type: MessageType.ERROR,
        text: `Failed to compress chat history: ${error.message}`,
      }),
      expect.any(Number),
    );
    expect(context.ui.setPendingItem).toHaveBeenCalledWith(null);
  });

  it('should return error message in non-interactive mode', async () => {
    const error = new Error('Compression failed');
    mockTryCompressChatFast.mockRejectedValue(error);

    const ctx = createMockCommandContext({
      executionMode: 'non_interactive',
      services: {
        config: {
          getLlmClient: () =>
            ({
              tryCompressChatFast: mockTryCompressChatFast,
            }) as unknown as LlmClient,
        },
      },
    });

    const result = await compressFastCommand.action!(ctx, '');

    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: `Failed to compress chat history: ${error.message}`,
    });
  });

  it('should return info message in non-interactive mode on success', async () => {
    mockTryCompressChatFast.mockResolvedValue({
      originalTokenCount: 200,
      newTokenCount: 100,
      compressionStatus: CompressionStatus.COMPRESSED,
    } satisfies ChatCompressionInfo);

    const ctx = createMockCommandContext({
      executionMode: 'non_interactive',
      services: {
        config: {
          getLlmClient: () =>
            ({
              tryCompressChatFast: mockTryCompressChatFast,
            }) as unknown as LlmClient,
        },
      },
    });

    const result = await compressFastCommand.action!(ctx, '');

    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Context compressed (200 -> 100).',
    });
  });
});
