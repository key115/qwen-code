/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { ApprovalMode } from '@qwen-code/qwen-code-core';
import {
  formatApprovalModeDescription,
  formatApprovalModeName,
} from './approvalModeDisplay.js';
import { setLanguageAsync } from '../../i18n/index.js';

// 【補足】このファイルの役割: ./approvalModeDisplay.ts の単体テスト。
// 承認モード（ApprovalMode: ツール実行時にユーザー承認をどこまで求めるか。PLAN / DEFAULT /
// AUTO_EDIT / AUTO / YOLO）を、UI に表示する名前・説明文へ変換する関数を検証する。
// これらは ../components/ApprovalModeDialog.tsx などのモード切替 UI で使われる。
// 表示文字列は i18n（多言語対応）を通るため、英語と中国語（zh）の両方で期待値を確認している。
describe('approval mode display', () => {
  describe('formatApprovalModeName', () => {
    // 【補足】全モードが英語のわかりやすい名前に変換されること（表示漏れのモードがないか）を確認。
    it('formats all modes as friendly names', () => {
      expect(formatApprovalModeName(ApprovalMode.PLAN)).toBe('plan mode');
      expect(formatApprovalModeName(ApprovalMode.DEFAULT)).toBe(
        'Ask permissions',
      );
      expect(formatApprovalModeName(ApprovalMode.AUTO_EDIT)).toBe(
        'auto-accept edits',
      );
      expect(formatApprovalModeName(ApprovalMode.AUTO)).toBe('Auto mode');
      expect(formatApprovalModeName(ApprovalMode.YOLO)).toBe('YOLO mode');
    });

    // 【補足】言語を zh に切り替えると翻訳済みの名前が返ることを確認。setLanguageAsync() は
    // プロセス全体の言語設定を変えるため、他テストへ影響しないよう finally で必ず 'en' に戻す
    // （Java の try-finally と同じ考え方）。
    it('formats mode names with the active locale', async () => {
      await setLanguageAsync('zh');
      try {
        expect(formatApprovalModeName(ApprovalMode.PLAN)).toBe('规划模式');
        expect(formatApprovalModeName(ApprovalMode.DEFAULT)).toBe('请求授权');
        expect(formatApprovalModeName(ApprovalMode.AUTO_EDIT)).toBe(
          '自动接受编辑',
        );
        expect(formatApprovalModeName(ApprovalMode.AUTO)).toBe('自动模式');
        expect(formatApprovalModeName(ApprovalMode.YOLO)).toBe('YOLO 模式');
      } finally {
        await setLanguageAsync('en');
      }
    });
  });

  describe('formatApprovalModeDescription', () => {
    // 【補足】AUTO モードは「分類器（classifier）が安全と判断したツール呼び出しだけ自動承認する」
    // 専用の説明文を持つことを確認する。
    it('uses a specific classifier description for auto mode', () => {
      expect(formatApprovalModeDescription(ApprovalMode.AUTO)).toBe(
        'Use classifier to automatically approve safe tool calls',
      );
    });

    it('describes the remaining modes', () => {
      expect(formatApprovalModeDescription(ApprovalMode.PLAN)).toBe(
        'Analyze only, do not modify files or execute commands',
      );
      expect(formatApprovalModeDescription(ApprovalMode.DEFAULT)).toBe(
        'Require approval for file edits or shell commands',
      );
      expect(formatApprovalModeDescription(ApprovalMode.AUTO_EDIT)).toBe(
        'Automatically approve file edits',
      );
      expect(formatApprovalModeDescription(ApprovalMode.YOLO)).toBe(
        'Automatically approve all tools',
      );
    });

    // 【補足】説明文も zh ロケールで翻訳されることを確認（終了時に 'en' へ戻す点は名前のテストと同じ）。
    it('formats descriptions with the active locale', async () => {
      await setLanguageAsync('zh');
      try {
        expect(formatApprovalModeDescription(ApprovalMode.PLAN)).toBe(
          '仅分析，不修改文件或执行命令',
        );
        expect(formatApprovalModeDescription(ApprovalMode.DEFAULT)).toBe(
          '需要批准文件编辑或 shell 命令',
        );
        expect(formatApprovalModeDescription(ApprovalMode.AUTO_EDIT)).toBe(
          '自动批准文件编辑',
        );
        expect(formatApprovalModeDescription(ApprovalMode.AUTO)).toBe(
          '使用分类器自动批准安全的工具调用',
        );
        expect(formatApprovalModeDescription(ApprovalMode.YOLO)).toBe(
          '自动批准所有工具',
        );
      } finally {
        await setLanguageAsync('en');
      }
    });
  });
});
