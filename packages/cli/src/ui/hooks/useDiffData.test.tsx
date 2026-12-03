/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { renderHook, waitFor } from '@testing-library/react';
import type { PropsWithChildren } from 'react';
import { describe, it, expect, vi } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core';
import { ConfigContext } from '../contexts/ConfigContext.js';
import {
  fetchGitDiff,
  fetchGitDiffHunks,
} from '@qwen-code/qwen-code-core/utils/gitDiff.js';
import { useDiffData } from './useDiffData.js';

// 【補足】このファイルの役割: useDiffData フック（./useDiffData.ts）の単体テスト。
// useDiffData は components/DiffDialog.tsx から呼ばれ、作業ディレクトリの git diff を取得する。
// ここではシェル実行がサンドボックス化されている場合に、ホスト側で git を起動しない
// （＝サンドボックスの外でコマンドを実行してしまわない）というセキュリティ上の挙動を検証する。
// 【補足】vi.mock でコアの gitDiff モジュールを差し替え、fetchGitDiff / fetchGitDiffHunks が
// 呼ばれたかどうかだけを観測できるようにしている（実際の git は実行されない）。

vi.mock('@qwen-code/qwen-code-core/utils/gitDiff.js', () => ({
  fetchGitDiff: vi.fn(),
  fetchGitDiffHunks: vi.fn(),
}));

describe('useDiffData sandbox', () => {
  // 【補足】getShellExecutionSandbox() が値を返す（＝サンドボックス有効）Config を
  // ConfigContext.Provider 経由でフックに渡し、読み込み完了後も git 取得関数が一度も
  // 呼ばれていないことを確認する。
  it('does not spawn host Git when a diff dialog is mounted directly', async () => {
    const config = {
      getShellExecutionSandbox: () => ({ network: 'closed' }),
    } as unknown as Config;
    const wrapper = ({ children }: PropsWithChildren) => (
      <ConfigContext.Provider value={config}>{children}</ConfigContext.Provider>
    );
    const { result } = renderHook(() => useDiffData('/workspace'), { wrapper });
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(fetchGitDiff).not.toHaveBeenCalled();
    expect(fetchGitDiffHunks).not.toHaveBeenCalled();
  });
});
