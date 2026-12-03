/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { renderHook } from '../../test-utils/render.js';
import type { ConfirmationRequest } from '../types.js';
import { useConfirmUpdateRequests } from './useExtensionUpdates.js';

// 【補足】このファイルの役割: ./useExtensionUpdates.ts の useConfirmUpdateRequests フックの単体テスト。
// このフックは「確認ダイアログの依頼（ConfirmationRequest）」を FIFO キュー（配列）として保持する。
// add に依頼オブジェクトを渡すと末尾に積み、null を渡すと先頭（＝いま表示中の依頼）を取り除く。
// UI 側（useComposerStatus.ts など）はキューが空でなければ確認待ちとみなして表示を切り替える。

describe('useConfirmUpdateRequests', () => {
  // 【補足】2 件の依頼を積むと順番どおりに並び、null で閉じると先頭（first）だけが消えることを確認する。
  // first には confirmLabel や hideTitle などの任意項目も入れ、依頼オブジェクトが加工されずそのまま保持される
  // （toEqual で同一内容）ことも同時に見ている。
  it('queues complete confirmation requests and removes the active request', async () => {
    const first: ConfirmationRequest = {
      prompt: 'Use recommended settings?',
      confirmLabel: 'Yes, use recommended settings',
      cancelLabel: 'No, maybe later',
      hideTitle: true,
      onConfirm: vi.fn(),
    };
    const second: ConfirmationRequest = {
      prompt: 'Second request',
      onConfirm: vi.fn(),
    };
    const { result, waitUntilReady, unmount } = await renderHook(() =>
      useConfirmUpdateRequests(),
    );

    await act(async () => {
      result.current.addConfirmUpdateExtensionRequest(first);
      result.current.addConfirmUpdateExtensionRequest(second);
    });
    await waitUntilReady();

    expect(result.current.confirmUpdateExtensionRequests).toEqual([
      first,
      second,
    ]);

    await act(async () => {
      result.current.addConfirmUpdateExtensionRequest(null);
    });
    await waitUntilReady();

    expect(result.current.confirmUpdateExtensionRequests).toEqual([second]);
    unmount();
  });

  // 【補足】空のキューで null（閉じる）を送っても例外にならず空のままであることを確認する境界値テスト。
  it('stays empty when closing an empty queue', async () => {
    const { result, waitUntilReady, unmount } = await renderHook(() =>
      useConfirmUpdateRequests(),
    );

    await act(async () => {
      result.current.addConfirmUpdateExtensionRequest(null);
    });
    await waitUntilReady();

    expect(result.current.confirmUpdateExtensionRequests).toEqual([]);
    unmount();
  });
});
