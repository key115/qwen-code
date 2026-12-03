/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: <AutoAcceptIndicator />（AutoAcceptIndicator.tsx）のテスト。
// 入力欄の近くに表示される「現在の承認モード（ApprovalMode）」の表示部品。モードごとに表示文言が
// 正しいことを確認する: DEFAULT=Ask permissions（⏸ 記号付き）、PLAN=plan mode、
// AUTO_EDIT=auto-accept edits（編集は自動承認）、AUTO=Auto mode、YOLO=YOLO mode（全自動承認）。
import { render } from 'ink-testing-library';
import { describe, it, expect } from 'vitest';
import { AutoAcceptIndicator } from './AutoAcceptIndicator.js';
import { ApprovalMode } from '@qwen-code/qwen-code-core';
import { setLanguageAsync } from '../../i18n/index.js';

describe('<AutoAcceptIndicator />', () => {
  it('renders DEFAULT mode with pause badge and Ask permissions text', () => {
    const { lastFrame } = render(
      <AutoAcceptIndicator approvalMode={ApprovalMode.DEFAULT} />,
    );
    const frame = lastFrame()!;
    expect(frame).toContain('⏸');
    expect(frame).toContain('Ask permissions');
  });

  it('renders PLAN mode indicator', () => {
    const { lastFrame } = render(
      <AutoAcceptIndicator approvalMode={ApprovalMode.PLAN} />,
    );
    expect(lastFrame()).toContain('plan mode');
  });

  it('renders AUTO_EDIT mode indicator', () => {
    const { lastFrame } = render(
      <AutoAcceptIndicator approvalMode={ApprovalMode.AUTO_EDIT} />,
    );
    expect(lastFrame()).toContain('auto-accept edits');
  });

  // 【補足】AUTO モードでは内部的な説明（classifier-evaluated＝分類器で安全性を判定）ではなく、
  // 翻訳可能な短いラベルを表示する。
  it('renders AUTO mode indicator with the localized label', () => {
    const { lastFrame } = render(
      <AutoAcceptIndicator approvalMode={ApprovalMode.AUTO} />,
    );
    const frame = lastFrame()!;
    expect(frame).toContain('Auto mode');
    expect(frame).not.toContain('auto mode (classifier-evaluated)');
  });

  // 【補足】中国語ロケールで翻訳ラベルが使われること。finally で英語に戻し、他テストへ影響させない。
  it('renders AUTO mode indicator with the active Chinese locale', async () => {
    await setLanguageAsync('zh');
    try {
      const { lastFrame } = render(
        <AutoAcceptIndicator approvalMode={ApprovalMode.AUTO} />,
      );
      expect(lastFrame()).toContain('自动模式');
    } finally {
      await setLanguageAsync('en');
    }
  });

  it('renders YOLO mode indicator', () => {
    const { lastFrame } = render(
      <AutoAcceptIndicator approvalMode={ApprovalMode.YOLO} />,
    );
    expect(lastFrame()).toContain('YOLO mode');
  });
});
