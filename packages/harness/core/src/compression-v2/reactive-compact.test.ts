/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: reactive-compact.ts の tryReactiveCompact()（API が prompt-too-long
// エラーを返した後に履歴を強制圧縮して再試行につなげる関数）の単体テスト。
// 本物の CompressionPipeline は使わず、compress() だけを vi.fn() のモックに差し替えて、
// (1) 呼び出し時に渡すオプション（force / trigger / requestPrefixMessages）、
// (2) キャンセル系エラーは再スローし、通常の失敗は null（回復不能）に変換する、という振る舞いを検証する。
// 本番の呼び出し元は packages/harness/core/src/event-bus/llm/request-preparation.ts。

import { testProviderModelResolution } from './provider-test-helpers.js';

import { describe, expect, it, vi } from 'vitest';
import type { CompressionPipeline } from './pipeline.js';
import { tryReactiveCompact } from './reactive-compact.js';
import { emptySnapshotSource } from '../test-utils/listed-model.js';
import { makeUser } from './test-helpers.js';
import type { Message } from '../protocol/transcript/message.js';

// 【補足】tryReactiveCompact() に渡す引数一式を組み立てるヘルパー。
// - compress: テストごとに差し替えるモック。パイプラインは compress だけを持つオブジェクトを
//   `as CompressionPipeline` で型アサーション（Java のキャストに近いが実行時チェックはない）して代用する。
// - abortSignal: 親リクエストの中断シグナル（AbortSignal）。省略可能（`?`）。
// - requestPrefixMessages: 親リクエストの先頭に付くメッセージ。圧縮時にそのまま引き継がれるべきもの。
// 戻り値の型 `Parameters<typeof tryReactiveCompact>[0]` は「関数の第 1 引数の型」を取り出す TypeScript の型演算。
function createParams(
  compress: CompressionPipeline['compress'],
  abortSignal?: AbortSignal,
): Parameters<typeof tryReactiveCompact>[0] {
  const requestPrefixMessages: readonly Message[] = [
    makeUser([{ type: 'text', text: 'exact parent request prefix' }]),
  ];
  return {
    history: [makeUser([{ type: 'text', text: 'compact this history' }])],
    compressionPipeline: {
      compress,
    } as CompressionPipeline,
    compressOptions: {
      modelResolution: testProviderModelResolution('test-model', {}),
      promptId: 'prompt-reactive',
      requestPrefixMessages,
      config: emptySnapshotSource,
      abortSignal,
    } as Parameters<typeof tryReactiveCompact>[0]['compressOptions'],
  };
}

// 【補足】リアクティブ圧縮のオプション受け渡しと、キャンセル／失敗時のエラー処理を検証するテスト群。
describe('tryReactiveCompact cancellation', () => {
  // 【補足】compress() が force: true / trigger: 'reactive' 付きで呼ばれ、親リクエストの
  // prefix メッセージがそのまま渡ることを確認する。prefix が崩れるとプロンプトキャッシュが効かなくなる等、
  // 親リクエストとの整合が取れなくなるため。
  it('preserves the exact parent request prefix', async () => {
    const compress = vi.fn().mockResolvedValue({
      newHistory: null,
      info: {
        originalTokenCount: 1,
        newTokenCount: 1,
        compressionStatus: 'noop',
      },
    });

    await tryReactiveCompact(createParams(compress));

    expect(compress).toHaveBeenCalledWith(
      expect.any(Array),
      expect.objectContaining({
        force: true,
        trigger: 'reactive',
        requestPrefixMessages: [expect.objectContaining({ type: 'user' })],
      }),
    );
  });

  // 【補足】it.each は同じテストを配列の各要素で繰り返す（JUnit の @ParameterizedTest 相当）。
  // name が 'AbortError' のエラーと、'Operation cancelled by user' メッセージのエラーの 2 種類を、
  // どちらもキャンセルとして扱い null に握りつぶさず同じオブジェクトのまま再スローすること（rejects.toBe）を確認する。
  // 握りつぶすとユーザーの中断操作が「圧縮失敗」として扱われ、処理が続行してしまう。
  it.each([
    Object.assign(new Error('aborted'), { name: 'AbortError' }),
    new Error('Operation cancelled by user'),
  ])('rethrows compression cancellation', async (cancellationError) => {
    const compress = vi.fn().mockRejectedValue(cancellationError);

    await expect(tryReactiveCompact(createParams(compress))).rejects.toBe(
      cancellationError,
    );
  });

  // 【補足】エラー自体はキャンセルに見えなくても、親の AbortSignal が既に中断済みなら再スローすることを確認する。
  it('rethrows when the parent signal was aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const error = new Error('pipeline stopped');
    const compress = vi.fn().mockRejectedValue(error);

    await expect(
      tryReactiveCompact(createParams(compress, controller.signal)),
    ).rejects.toBe(error);
  });

  // 【補足】通常の（キャンセルではない）圧縮失敗は例外にせず null を返すことを確認する。
  // 呼び出し側は null を「回復できなかった」と解釈して元の prompt-too-long エラーを扱う。
  it('keeps ordinary compression failures as a nullable recovery result', async () => {
    const compress = vi
      .fn()
      .mockRejectedValue(new Error('temporary compression failure'));

    await expect(
      tryReactiveCompact(createParams(compress)),
    ).resolves.toBeNull();
  });
});
