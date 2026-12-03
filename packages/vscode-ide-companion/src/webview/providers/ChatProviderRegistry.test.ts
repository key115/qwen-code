/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { ChatProviderRegistry } from './ChatProviderRegistry.js';

// 【補足】このファイルの役割: ChatProviderRegistry（providers/ChatProviderRegistry.ts）の単体テスト。
// ChatProviderRegistry は extension.ts で生成され、チャット UI のプロバイダー（WebViewProvider）を
// 「エディタータブ用」と「サイドバービュー用」に分けて保持する。権限確認（permission）の通知などは
// 両方へ配る必要があるため、結合リスト getPermissionAwareProviders() も提供している。
// 本テストでは実物の WebViewProvider の代わりに dispose() だけを持つ軽いオブジェクトを使う。
describe('ChatProviderRegistry', () => {
  // 【補足】エディター用とビュー用が別々に記録されること、結合リストが「エディター全部 → ビュー全部」の
  // 順になることを検証する。factory は mockReturnValueOnce で呼ばれるたびに別のオブジェクトを返すよう設定し、
  // 「引数なしで create*Provider() を呼ぶとファクトリーが使われる」ことも同時に確かめている。
  it('tracks editor and view providers separately while exposing a combined list', () => {
    const factory = vi
      .fn()
      .mockReturnValueOnce({ dispose: vi.fn(), kind: 'editor-1' })
      .mockReturnValueOnce({ dispose: vi.fn(), kind: 'view-1' })
      .mockReturnValueOnce({ dispose: vi.fn(), kind: 'editor-2' });

    const registry = new ChatProviderRegistry(factory);

    const editor1 = registry.createEditorProvider();
    const view1 = registry.createViewProvider();
    const editor2 = registry.createEditorProvider();

    expect(factory).toHaveBeenCalledTimes(3);
    expect(registry.getEditorProviders()).toEqual([editor1, editor2]);
    expect(registry.getPermissionAwareProviders()).toEqual([
      editor1,
      editor2,
      view1,
    ]);
  });

  // 【補足】disposeAll()（拡張の終了時に呼ばれる）が全プロバイダーの dispose() を 1 回ずつ呼び、
  // 内部の配列も空にすることを検証する。ここでは create*Provider() に既製のオブジェクトを渡し、
  // ファクトリー（デフォルト引数）を使わない経路も通している。
  // 空にし忘れると、終了後に解放済みプロバイダーへ通知が飛ぶ・二重 dispose するといった不具合になる。
  it('disposes all tracked providers and resets internal collections', () => {
    const editorDispose = vi.fn();
    const viewDispose = vi.fn();
    const registry = new ChatProviderRegistry(() => ({ dispose: vi.fn() }));

    registry.createEditorProvider({ dispose: editorDispose });
    registry.createViewProvider({ dispose: viewDispose });

    registry.disposeAll();

    expect(editorDispose).toHaveBeenCalledTimes(1);
    expect(viewDispose).toHaveBeenCalledTimes(1);
    expect(registry.getEditorProviders()).toEqual([]);
    expect(registry.getPermissionAwareProviders()).toEqual([]);
  });
});
