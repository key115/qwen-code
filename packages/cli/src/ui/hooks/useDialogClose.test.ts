/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom
import { renderHook } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';
import { useDialogClose, type DialogCloseOptions } from './useDialogClose.js';

// 【補足】このファイルの役割: useDialogClose フック（./useDialogClose.ts）の単体テスト。
// useDialogClose は「Ctrl+C などで、いま開いているダイアログを 1 つ閉じる」処理
// closeAnyOpenDialog() を提供する。開いているダイアログの種類ごとに閉じ方が異なるため、
// 特殊な閉じ方をするダイアログについて正しいコールバックが呼ばれるかを検証する。
// 【補足】`as unknown as DialogCloseOptions` は、テストに必要なプロパティだけを持つ
// オブジェクトを型チェックを迂回して渡すための二段キャスト（Java の無理なダウンキャストに近い）。

describe('useDialogClose', () => {
  // 【補足】スキルレビュー用ダイアログは単に閉じるのではなく dismiss（見送り）扱いにする必要がある。
  it('Ctrl+C on the skill-review dialog defers it (dismiss, not plain close)', () => {
    const dismiss = vi.fn();
    const { result } = renderHook(() =>
      useDialogClose({
        // arena guard uses `!== null`, so it must be explicitly null.
        // （arena ダイアログの判定は `!== null` なので、undefined ではなく明示的に null にする必要がある）
        activeArenaDialog: null,
        isSkillReviewDialogOpen: true,
        dismissSkillReviewDialog: dismiss,
      } as unknown as DialogCloseOptions),
    );
    const handled = result.current.closeAnyOpenDialog();
    expect(handled).toBe(true);
    // Must route through dismiss so the batch is recorded as dismissed and the
    // idle effect doesn't immediately reopen it.
    //
    // 日本語
    // 必ず dismiss 経由で閉じること。そうすればそのバッチが「見送り済み」として記録され、
    // アイドル時に動く effect がすぐにダイアログを開き直すことを防げる。
    expect(dismiss).toHaveBeenCalledTimes(1);
  });

  // 【補足】出力スタイル選択ダイアログは handleOutputStyleSelect(undefined) を呼ぶことで
  // 「選択なし＝スタイル変更なし」としてキャンセルされることを確認する。
  it('Ctrl+C on the output-style dialog cancels without changing the style', () => {
    const handleOutputStyleSelect = vi.fn();
    const { result } = renderHook(() =>
      useDialogClose({
        activeArenaDialog: null,
        isOutputStyleDialogOpen: true,
        handleOutputStyleSelect,
      } as unknown as DialogCloseOptions),
    );

    expect(result.current.closeAnyOpenDialog()).toBe(true);
    expect(handleOutputStyleSelect).toHaveBeenCalledWith(undefined);
  });
});
