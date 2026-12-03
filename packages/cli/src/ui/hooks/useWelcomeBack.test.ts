/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useWelcomeBack } from './useWelcomeBack.js';

// 【補足】このファイルの役割: useWelcomeBack.ts（起動時の「おかえりなさい（Welcome Back）」ダイアログの
// 表示判定と、続きから再開 continue / 新規に開始 restart の選択処理を行うフック）の単体テスト。
// 呼び出し元は ui/AppContainer.tsx。前回会話の要約（.qwen/PROJECT_SUMMARY.md）の情報取得や
// 「restart を選んだ」記録の保存・消去は core の関数が担うため、それらをモックに差し替えて検証する。
// 要点は「同じ要約（summaryFingerprint が同じ）に対して restart 済みなら、次回起動時に
// ダイアログを再表示しない」というしつこさ防止の仕組み。
const coreMocks = vi.hoisted(() => ({
  getProjectSummaryInfo: vi.fn(),
  getWelcomeBackState: vi.fn(),
  saveWelcomeBackRestartChoice: vi.fn().mockResolvedValue(undefined),
  clearWelcomeBackState: vi.fn().mockResolvedValue(undefined),
}));

// 【補足】importOriginal で core の実物を読み込み、スプレッド（...actual）で全エクスポートを引き継いだうえで
// 4 つの関数だけをモックへ差し替える部分モック。vi.hoisted() で作った coreMocks を参照するのは、
// vi.mock() がファイル先頭へ巻き上げられて import より先に評価されるため。
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();

  return {
    ...actual,
    getProjectSummaryInfo: coreMocks.getProjectSummaryInfo,
    getWelcomeBackState: coreMocks.getWelcomeBackState,
    saveWelcomeBackRestartChoice: coreMocks.saveWelcomeBackRestartChoice,
    clearWelcomeBackState: coreMocks.clearWelcomeBackState,
  };
});

describe('useWelcomeBack', () => {
  // 【補足】フックに渡す依存（入力バッファ・Config・設定）は、使われるメンバーだけを持つ最小オブジェクト。
  // 呼び出し時に `as never` で型チェックを回避している（テストでのみ許される手抜き）。
  const buffer = {
    setText: vi.fn(),
  };
  const config = {
    getDebugLogger: () => ({
      debug: vi.fn(),
    }),
  };
  const settings = {
    ui: {},
  };

  // 【補足】既定は「要約あり（fingerprint=summary-v1）・過去の選択記録なし」。
  beforeEach(() => {
    vi.clearAllMocks();
    coreMocks.getProjectSummaryInfo.mockResolvedValue({
      hasHistory: true,
      content: 'summary',
      summaryFingerprint: 'summary-v1',
    });
    coreMocks.getWelcomeBackState.mockResolvedValue(null);
  });

  // 【補足】前回、同じ要約（summary-v1）に対して restart を選んでいれば、ダイアログは出さない。
  it('suppresses the dialog when restart was already chosen for the same summary', async () => {
    coreMocks.getWelcomeBackState.mockResolvedValue({
      lastChoice: 'restart',
      summaryFingerprint: 'summary-v1',
    });

    const { result } = renderHook(() =>
      useWelcomeBack(config as never, vi.fn(), buffer, settings as never),
    );

    await waitFor(() => {
      expect(coreMocks.getProjectSummaryInfo).toHaveBeenCalled();
    });

    expect(result.current.showWelcomeBackDialog).toBe(false);
    expect(result.current.welcomeBackInfo).toBeNull();
  });

  // 【補足】restart 済みでも、その後に要約が更新されて fingerprint が変わっていれば（v0 → v1）再び表示する。
  it('shows the dialog when the summary fingerprint changed', async () => {
    coreMocks.getWelcomeBackState.mockResolvedValue({
      lastChoice: 'restart',
      summaryFingerprint: 'summary-v0',
    });

    const { result } = renderHook(() =>
      useWelcomeBack(config as never, vi.fn(), buffer, settings as never),
    );

    await waitFor(() => {
      expect(result.current.showWelcomeBackDialog).toBe(true);
    });

    expect(result.current.welcomeBackInfo?.summaryFingerprint).toBe(
      'summary-v1',
    );
  });

  // 【補足】restart を選ぶと、現在の要約の fingerprint と一緒に選択が保存され、ダイアログが閉じる。
  it('persists the restart choice for the current summary fingerprint', async () => {
    const { result } = renderHook(() =>
      useWelcomeBack(config as never, vi.fn(), buffer, settings as never),
    );

    await waitFor(() => {
      expect(result.current.showWelcomeBackDialog).toBe(true);
    });

    act(() => {
      result.current.handleWelcomeBackSelection('restart');
    });

    expect(coreMocks.saveWelcomeBackRestartChoice).toHaveBeenCalledWith(
      'summary-v1',
    );
    expect(result.current.showWelcomeBackDialog).toBe(false);
  });

  // 【補足】continue を選ぶと、保存済みの選択記録が消去され、入力欄に「要約ファイルを参照して続きを促す」
  // プロンプト（@.qwen/PROJECT_SUMMARY.md ...）が自動入力されること。
  it('clears persisted state and fills the continue prompt when resuming', async () => {
    const { result } = renderHook(() =>
      useWelcomeBack(config as never, vi.fn(), buffer, settings as never),
    );

    await waitFor(() => {
      expect(result.current.showWelcomeBackDialog).toBe(true);
    });

    act(() => {
      result.current.handleWelcomeBackSelection('continue');
    });

    await waitFor(() => {
      expect(buffer.setText).toHaveBeenCalledWith(
        "@.qwen/PROJECT_SUMMARY.md, Based on our previous conversation,Let's continue?",
      );
    });

    expect(coreMocks.clearWelcomeBackState).toHaveBeenCalled();
  });
});
