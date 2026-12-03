/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  CompressionStatus,
  type ChatCompressionInfo,
  type LlmClient,
} from '@qwen-code/qwen-code-core';
import { vi, describe, it, expect, beforeEach } from 'vitest';
import { compressCommand } from './compressCommand.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';
import { MessageType } from '../types.js';

// 【補足】このファイルの役割: `/compress` スラッシュコマンド（compressCommand.ts）の単体テスト。
// `/compress` は会話履歴を LLM に要約させてコンテキストウィンドウ（context window）の
// トークン使用量を減らすコマンドで、実処理は packages/core/src/core/client.ts の
// tryCompressChat(prompt_id, force, signal, customInstructions) が担う。
// ここではその LLM 呼び出しをモックに差し替え、コマンド側の振る舞いだけを検証する:
//   1. 二重実行の防止（圧縮中なら弾く）
//   2. 実行モード別の結果の返し方（interactive=UI 履歴に追加 / non_interactive=message を返す /
//      acp=stream_messages で進捗と結果を順に流す）
//   3. 引数（カスタム指示）の trim・2000 文字上限・切り詰め通知
//   4. トークン数が「推定値」かどうかのフラグ（provenance）の受け渡し
// createMockCommandContext（test-utils/mockCommandContext.ts）は CommandContext の
// 全フィールドを vi.fn() 等で埋めたダミーを作り、必要な部分だけ上書きできるヘルパー。

describe('compressCommand', () => {
  let context: ReturnType<typeof createMockCommandContext>;
  // 【補足】LlmClient.tryCompressChat の代わりに使うモック関数。各テストで
  // mockResolvedValue / mockRejectedValue により「圧縮結果」や「例外」を差し込む。
  let mockTryCompressChat: ReturnType<typeof vi.fn>;

  // 【補足】毎テスト前に、config.getLlmClient() がモックの tryCompressChat を持つ
  // オブジェクトを返すコンテキストを作り直す。`as unknown as LlmClient` は
  // 一部のメソッドしか持たないオブジェクトを型上 LlmClient とみなすための二段キャスト
  // （Java のような型チェック付きキャストではなく、コンパイラへの「信じて」宣言）。
  beforeEach(() => {
    mockTryCompressChat = vi.fn();
    context = createMockCommandContext({
      services: {
        config: {
          getLlmClient: () =>
            ({
              tryCompressChat: mockTryCompressChat,
            }) as unknown as LlmClient,
        },
      },
    });
  });

  // 【補足】UI に「圧縮中」の pendingItem が既にある状態で再度 /compress したら、
  // エラーメッセージを出すだけで LLM 呼び出しも pendingItem 更新もしないこと。
  // 二重に要約を走らせると履歴が競合して壊れるため、この防止は重要。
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
    await compressCommand.action!(context, '');
    expect(context.ui.addItem).toHaveBeenCalledWith(
      expect.objectContaining({
        type: MessageType.ERROR,
        text: 'Already compressing, wait for previous request to complete',
      }),
      expect.any(Number),
    );
    expect(context.ui.setPendingItem).not.toHaveBeenCalled();
    expect(mockTryCompressChat).not.toHaveBeenCalled();
  });

  // 【補足】正常系（interactive モード）の一連の流れを検証する:
  //   1. setPendingItem で「圧縮中」表示（isPending: true）を出す
  //   2. tryCompressChat を prompt_id="compress-<数字>"、force=true、signal=undefined、
  //      カスタム指示=undefined で呼ぶ
  //   3. 結果を COMPRESSION 型の履歴アイテムとして addItem（compressionKind は 'summarize'）
  //   4. 最後に setPendingItem(null) で「圧縮中」表示を消す
  it('should set pending item, call tryCompressChat, and add result on success', async () => {
    const compressedResult: ChatCompressionInfo = {
      originalTokenCount: 200,
      compressionStatus: CompressionStatus.COMPRESSED,
      newTokenCount: 100,
    };
    mockTryCompressChat.mockResolvedValue(compressedResult);

    await compressCommand.action!(context, '');

    expect(context.ui.setPendingItem).toHaveBeenNthCalledWith(1, {
      type: MessageType.COMPRESSION,
      compression: {
        isPending: true,
        compressionStatus: null,
        originalTokenCount: null,
        newTokenCount: null,
      },
    });

    expect(mockTryCompressChat).toHaveBeenCalledWith(
      expect.stringMatching(/^compress-\d+$/),
      true,
      undefined,
      undefined,
    );

    expect(context.ui.addItem).toHaveBeenCalledWith(
      {
        type: MessageType.COMPRESSION,
        compression: {
          isPending: false,
          compressionStatus: CompressionStatus.COMPRESSED,
          originalTokenCount: 200,
          newTokenCount: 100,
          compressionKind: 'summarize',
        },
      },
      expect.any(Number),
    );

    expect(context.ui.setPendingItem).toHaveBeenNthCalledWith(2, null);
  });

  // 【補足】圧縮用モデル（compaction model）のコンテキストが小さすぎて別モデルに
  // 差し替えられた場合など、結果に warning があれば「⚠️ 」付きの INFO として表示すること。
  it('should display warning when compaction model was swapped', async () => {
    const compressedResult: ChatCompressionInfo = {
      originalTokenCount: 200,
      compressionStatus: CompressionStatus.COMPRESSED,
      newTokenCount: 100,
      warning: 'Compaction model "small" context window too small',
    };
    mockTryCompressChat.mockResolvedValue(compressedResult);

    await compressCommand.action!(context, '');

    expect(context.ui.addItem).toHaveBeenCalledWith(
      {
        type: MessageType.INFO,
        text: '⚠️ Compaction model "small" context window too small',
      },
      expect.any(Number),
    );
  });

  // 【補足】tryCompressChat が null 等の falsy を返した（結果が得られなかった）場合、
  // エラーを表示し、pendingItem も確実にクリアすること。
  it('should add an error message if tryCompressChat returns falsy', async () => {
    mockTryCompressChat.mockResolvedValue(null);

    await compressCommand.action!(context, '');

    expect(context.ui.addItem).toHaveBeenCalledWith(
      expect.objectContaining({
        type: MessageType.ERROR,
        text: 'Failed to compress chat history.',
      }),
      expect.any(Number),
    );
    expect(context.ui.setPendingItem).toHaveBeenCalledWith(null);
  });

  // 【補足】interactive モードでは、API エラー等の失敗ステータスもエラー文に変換せず
  // COMPRESSION アイテムのまま履歴に残すこと（表示側コンポーネントがステータスに応じて描画する）。
  it('should keep compression failure statuses in the interactive history', async () => {
    const failedResult: ChatCompressionInfo = {
      originalTokenCount: 100000,
      newTokenCount: 100000,
      compressionStatus: CompressionStatus.COMPRESSION_FAILED_API_ERROR,
    };
    mockTryCompressChat.mockResolvedValue(failedResult);

    await compressCommand.action!(context, '');

    expect(context.ui.addItem).toHaveBeenCalledWith(
      {
        type: MessageType.COMPRESSION,
        compression: {
          isPending: false,
          compressionStatus: CompressionStatus.COMPRESSION_FAILED_API_ERROR,
          originalTokenCount: 100000,
          newTokenCount: 100000,
          compressionKind: 'summarize',
        },
      },
      expect.any(Number),
    );
  });

  // Issue #9309: after /compress-fast the summarize banner is measured on a
  // different scale (local history-only estimate vs the fast banner's
  // API-reported baseline), so the compression item must carry per-side
  // provenance for the renderer to mark estimated numbers.
  //
  // 日本語
  // Issue #9309: /compress-fast の後だと、要約（summarize）バナーの数値は異なる尺度で
  // 測られる（ローカルで履歴だけから推定した値 vs. fast バナーが使う API 報告の基準値）。
  // そのため圧縮アイテムには「圧縮前/圧縮後それぞれが推定値かどうか」という出所情報
  // （provenance）を持たせ、描画側が推定値に印（~）を付けられるようにする必要がある。
  it('should pass token-count provenance to the compression item (interactive)', async () => {
    // Asymmetric flags so a swapped provenance assignment is detectable.
    // 前後で異なるフラグ値にしておき、代入が入れ替わるバグを検出できるようにする。
    // 【補足】`satisfies ChatCompressionInfo` は「型に適合するかを検査するが、
    // 推論された型自体は変えない」TypeScript の構文（Java には相当機能なし）。
    mockTryCompressChat.mockResolvedValue({
      originalTokenCount: 200,
      newTokenCount: 100,
      originalTokenCountIsEstimated: true,
      newTokenCountIsEstimated: false,
      compressionStatus: CompressionStatus.COMPRESSED,
    } satisfies ChatCompressionInfo);

    await compressCommand.action!(context, '');

    expect(context.ui.addItem).toHaveBeenCalledWith(
      {
        type: MessageType.COMPRESSION,
        compression: {
          isPending: false,
          compressionStatus: CompressionStatus.COMPRESSED,
          originalTokenCount: 200,
          newTokenCount: 100,
          compressionKind: 'summarize',
          originalTokenCountIsEstimated: true,
          newTokenCountIsEstimated: false,
        },
      },
      expect.any(Number),
    );
  });

  // 【補足】non_interactive モード（`qwen -p` などのヘッドレス実行）では UI 履歴が無いため、
  // 失敗ステータスを人が読めるエラー文の `{ type: 'message', messageType: 'error' }` として返すこと。
  it('should return an error in non-interactive mode for compression failure statuses', async () => {
    const failedResult: ChatCompressionInfo = {
      originalTokenCount: 100000,
      newTokenCount: 100000,
      compressionStatus: CompressionStatus.COMPRESSION_FAILED_API_ERROR,
    };
    mockTryCompressChat.mockResolvedValue(failedResult);
    const ctx = createMockCommandContext({
      executionMode: 'non_interactive',
      services: context.services,
    });

    await expect(compressCommand.action!(ctx, '')).resolves.toEqual({
      type: 'message',
      messageType: 'error',
      content: 'Could not compress chat history due to an API error.',
    });
  });

  // 【補足】ACP（Agent Client Protocol: IDE 等の外部クライアントと通信するモード）では
  // 結果を stream_messages（非同期イテレータ）で返す。まず進捗（phase: 'progress'）を流し、
  // 失敗時は続けてエラーメッセージを流すこと。`for await ... of` は AsyncIterable を
  // 1 件ずつ await しながら取り出す構文。
  it('should yield an ACP error for compression failure statuses', async () => {
    const failedResult: ChatCompressionInfo = {
      originalTokenCount: 100000,
      newTokenCount: 100000,
      compressionStatus: CompressionStatus.COMPRESSION_FAILED_API_ERROR,
    };
    mockTryCompressChat.mockResolvedValue(failedResult);
    const ctx = createMockCommandContext({
      executionMode: 'acp',
      services: context.services,
    });

    const result = await compressCommand.action!(ctx, '');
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
        content: 'Compressing context...',
        contextCompression: { phase: 'progress' },
      },
      {
        messageType: 'error',
        content: 'Could not compress chat history due to an API error.',
      },
    ]);
  });

  // 【補足】ACP モードでカスタム指示が 2000 文字を超えて切り詰められたとき、
  // 通知メッセージを最初に流し、その構造化データは contextCompressionNotice という
  // 専用キーに入れること（進捗/結果用の contextCompression キーとは分ける）。
  it('carries the ACP truncation notice on its own key', async () => {
    const long = 'x'.repeat(3000);
    const ctx = createMockCommandContext({
      executionMode: 'acp',
      services: {
        config: {
          getLlmClient: () =>
            ({
              tryCompressChat: mockTryCompressChat,
            }) as unknown as LlmClient,
        },
      },
      invocation: { raw: `/compress ${long}`, name: 'compress', args: long },
    });

    const result = await compressCommand.action!(ctx, '');
    const messages = [];
    if (result?.type === 'stream_messages') {
      for await (const message of result.messages) {
        messages.push(message);
      }
    }

    // The notice keeps the daemon's sentence for text-only hosts, and carries
    // the payload on its own key: the result frame merges into the same block
    // and would overwrite a shared one.
    // 通知はテキストしか表示できないホスト向けにデーモンの文章をそのまま content に残し、
    // 構造化データ（payload）は専用キーに載せる。結果フレームは同じブロックにマージされるため、
    // キーを共有すると後から来た結果で通知が上書きされてしまう。
    expect(messages[0]).toEqual({
      messageType: 'info',
      content: expect.stringContaining('truncated'),
      contextCompressionNotice: {
        phase: 'notice',
        instructionsLimit: 2000,
      },
    });
    expect(messages[1]).toMatchObject({
      contextCompression: { phase: 'progress' },
    });
  });

  // 【補足】non_interactive の結果文で、推定値のトークン数には「~」が付くこと
  // （圧縮前が推定なので "~200 -> 100"）。
  it('should mark estimated counts in the non-interactive message', async () => {
    // Asymmetric flags mirror the real post-/compress-fast scenario and catch
    // a swapped flag-argument mutation at the formatTokenCount call sites.
    // 前後で非対称なフラグは /compress-fast 直後の実際の状況を再現したもので、
    // formatTokenCount 呼び出し箇所でフラグ引数が入れ替わる変異（バグ）を検出する。
    mockTryCompressChat.mockResolvedValue({
      originalTokenCount: 200,
      newTokenCount: 100,
      originalTokenCountIsEstimated: true,
      newTokenCountIsEstimated: false,
      compressionStatus: CompressionStatus.COMPRESSED,
    } satisfies ChatCompressionInfo);

    const ctx = createMockCommandContext({
      executionMode: 'non_interactive',
      services: {
        config: {
          getLlmClient: () =>
            ({
              tryCompressChat: mockTryCompressChat,
            }) as unknown as LlmClient,
        },
      },
    });

    const result = await compressCommand.action!(ctx, '');

    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Context compressed (~200 -> 100).',
    });
  });

  // 【補足】ACP の結果メッセージでも推定値に「~」が付き、さらに構造化データ
  // （contextCompression: phase 'done'）に推定フラグがそのまま載ること。
  it('should mark estimated counts in the ACP stream_messages branch', async () => {
    // Asymmetric flags mirror the real post-/compress-fast scenario and catch
    // a swapped flag-argument mutation at the ACP formatTokenCount site.
    // 非対称なフラグは /compress-fast 直後の実際の状況を再現したもので、ACP 側の
    // formatTokenCount 呼び出しでフラグ引数が入れ替わる変異を検出する。
    mockTryCompressChat.mockResolvedValue({
      originalTokenCount: 200,
      newTokenCount: 100,
      originalTokenCountIsEstimated: true,
      newTokenCountIsEstimated: false,
      compressionStatus: CompressionStatus.COMPRESSED,
    } satisfies ChatCompressionInfo);

    const ctx = createMockCommandContext({
      executionMode: 'acp',
      services: {
        config: {
          getLlmClient: () =>
            ({
              tryCompressChat: mockTryCompressChat,
            }) as unknown as LlmClient,
        },
      },
    });

    const result = await compressCommand.action!(ctx, '');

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
        content: 'Compressing context...',
        contextCompression: { phase: 'progress' },
      },
      {
        messageType: 'info',
        content: 'Context compressed (~200 -> 100).',
        contextCompression: {
          phase: 'done',
          originalTokenCount: 200,
          newTokenCount: 100,
          originalTokenCountIsEstimated: true,
          newTokenCountIsEstimated: false,
        },
      },
    ]);
  });

  it('should carry a compaction warning on the ACP result payload', async () => {
    // A host that renders the result in its own language reads the warning from
    // this payload, so one that rode only the English sentence would be lost.
    // 結果を自分の言語で描画するホストはこの構造化データから警告を読むため、
    // 警告が英語の文章（content）にしか載っていないと失われてしまう。
    mockTryCompressChat.mockResolvedValue({
      originalTokenCount: 200,
      newTokenCount: 100,
      compressionStatus: CompressionStatus.COMPRESSED,
      warning: 'Compaction model "small" context window too small',
    } satisfies ChatCompressionInfo);

    const ctx = createMockCommandContext({
      executionMode: 'acp',
      services: {
        config: {
          getLlmClient: () =>
            ({
              tryCompressChat: mockTryCompressChat,
            }) as unknown as LlmClient,
        },
      },
    });

    const result = await compressCommand.action!(ctx, '');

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
        content: 'Compressing context...',
        contextCompression: { phase: 'progress' },
      },
      {
        messageType: 'info',
        content:
          'Context compressed (200 -> 100).\n⚠️ Compaction model "small" context window too small',
        contextCompression: {
          phase: 'done',
          originalTokenCount: 200,
          newTokenCount: 100,
          originalTokenCountIsEstimated: false,
          newTokenCountIsEstimated: false,
          warning: 'Compaction model "small" context window too small',
        },
      },
    ]);
  });

  // 【補足】tryCompressChat が例外を投げた（Promise が reject された）場合、例外メッセージ付きの
  // エラーを表示し、pendingItem もクリアすること。次の 2 つ目のテストは、クリアが finally で
  // 行われる（成功・失敗どちらでも必ず実行される）ことを確認している。
  it('should add an error message if tryCompressChat throws', async () => {
    const error = new Error('Compression failed');
    mockTryCompressChat.mockRejectedValue(error);

    await compressCommand.action!(context, '');

    expect(context.ui.addItem).toHaveBeenCalledWith(
      expect.objectContaining({
        type: MessageType.ERROR,
        text: `Failed to compress chat history: ${error.message}`,
      }),
      expect.any(Number),
    );
    expect(context.ui.setPendingItem).toHaveBeenCalledWith(null);
  });

  it('should clear the pending item in a finally block', async () => {
    mockTryCompressChat.mockRejectedValue(new Error('some error'));
    await compressCommand.action!(context, '');
    expect(context.ui.setPendingItem).toHaveBeenCalledWith(null);
  });

  // 【補足】`/compress <指示>` の引数（例: "focus on auth bug"）を「要約時の重点指示」として
  // tryCompressChat の第 4 引数に渡す処理のテスト群。引数は context.invocation.args から読まれる
  // （action の第 2 引数ではない点に注意。各テストで action に '' を渡しているのはそのため）。
  describe('custom instructions argument', () => {
    beforeEach(() => {
      mockTryCompressChat.mockResolvedValue({
        originalTokenCount: 200,
        compressionStatus: CompressionStatus.COMPRESSED,
        newTokenCount: 100,
      } satisfies ChatCompressionInfo);
    });

    it('forwards trimmed instructions as the 4th argument', async () => {
      const ctx = createMockCommandContext({
        services: {
          config: {
            getLlmClient: () =>
              ({
                tryCompressChat: mockTryCompressChat,
              }) as unknown as LlmClient,
          },
        },
        invocation: {
          raw: '/compress   focus on auth bug   ',
          name: 'compress',
          args: '  focus on auth bug  ',
        },
      });
      await compressCommand.action!(ctx, '');
      expect(mockTryCompressChat).toHaveBeenCalledWith(
        expect.stringMatching(/^compress-\d+$/),
        true,
        undefined,
        'focus on auth bug',
      );
    });

    it('passes undefined when args is empty or whitespace only', async () => {
      const ctx = createMockCommandContext({
        services: {
          config: {
            getLlmClient: () =>
              ({
                tryCompressChat: mockTryCompressChat,
              }) as unknown as LlmClient,
          },
        },
        invocation: { raw: '/compress    ', name: 'compress', args: '    ' },
      });
      await compressCommand.action!(ctx, '');
      expect(mockTryCompressChat).toHaveBeenCalledWith(
        expect.stringMatching(/^compress-\d+$/),
        true,
        undefined,
        undefined,
      );
    });

    // 【補足】3000 文字の指示は先頭 2000 文字（MAX_COMPRESS_INSTRUCTIONS_CHARS）に切り詰めて渡すこと。
    // 指示が長すぎると要約プロンプト自体が肥大化して圧縮が失敗しうるため上限を設けている。
    it('caps overlong instructions at 2000 chars', async () => {
      const long = 'x'.repeat(3000);
      const ctx = createMockCommandContext({
        services: {
          config: {
            getLlmClient: () =>
              ({
                tryCompressChat: mockTryCompressChat,
              }) as unknown as LlmClient,
          },
        },
        invocation: {
          raw: `/compress ${long}`,
          name: 'compress',
          args: long,
        },
      });
      await compressCommand.action!(ctx, '');
      const call = mockTryCompressChat.mock.calls[0];
      expect(call[3]).toBeDefined();
      expect((call[3] as string).length).toBe(2000);
    });

    it('surfaces an INFO notice to the user when instructions are truncated', async () => {
      const long = 'x'.repeat(3000);
      const ctx = createMockCommandContext({
        services: {
          config: {
            getLlmClient: () =>
              ({
                tryCompressChat: mockTryCompressChat,
              }) as unknown as LlmClient,
          },
        },
        invocation: { raw: `/compress ${long}`, name: 'compress', args: long },
      });
      await compressCommand.action!(ctx, '');
      expect(ctx.ui.addItem).toHaveBeenCalledWith(
        expect.objectContaining({
          type: MessageType.INFO,
          text: expect.stringContaining('truncated'),
        }),
        expect.any(Number),
      );
    });

    // 【補足】上限内なら切り詰め通知を出さないこと。addItem の全呼び出しから
    // 「INFO 型かつ text に 'truncated' を含む」ものを抽出し、0 件であることを確認している。
    it('does NOT show a truncation notice when instructions fit under the cap', async () => {
      const ctx = createMockCommandContext({
        services: {
          config: {
            getLlmClient: () =>
              ({
                tryCompressChat: mockTryCompressChat,
              }) as unknown as LlmClient,
          },
        },
        invocation: {
          raw: '/compress short',
          name: 'compress',
          args: 'short',
        },
      });
      await compressCommand.action!(ctx, '');
      const infoCalls = (
        ctx.ui.addItem as ReturnType<typeof vi.fn>
      ).mock.calls.filter(
        (c) =>
          (c[0] as { type?: MessageType }).type === MessageType.INFO &&
          typeof (c[0] as { text?: string }).text === 'string' &&
          (c[0] as { text: string }).text.includes('truncated'),
      );
      expect(infoCalls).toHaveLength(0);
    });
  });
});
