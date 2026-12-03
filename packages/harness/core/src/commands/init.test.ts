/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /init コマンドの本体 performInit()（./init.ts）の単体テスト。
// performInit() は「コードベースを分析して AGENTS.md 等のコンテキストファイルを作れ」という
// プロンプト文字列を組み立て、submit_prompt アクションとして返すだけの純粋関数。
// ここでは実際に LLM へ送らず、返されたプロンプト本文に期待する文言が含まれるかを検証する。
// - quick モード（既定）: 単発の分析プロンプト
// - interactive モード: 7 フェーズ構成で、ユーザーへの質問・スキル/フック設定まで含むプロンプト
import { expect, describe, it } from 'vitest';
import { performInit } from './init.js';
import type { SubmitPromptActionReturn } from './types.js';
import { CONFIG_DIR } from '../utils/paths.js';

// 【補足】テスト用ヘルパー。戻り値の type が 'submit_prompt' であることを確認したうえで、
// プロンプト本文（content）を string として取り出す。as は Java のキャストに近いが、
// TypeScript では実行時チェックが無い（型チェッカーへの宣言だけ）点に注意。
function getPromptContent(result: { type: string }): string {
  expect(result.type).toBe('submit_prompt');

  return (result as SubmitPromptActionReturn).content as string;
}

describe('performInit', () => {
  // 【補足】mode を省略した場合は quick モードになることと、その内容を確認する。
  describe('quick mode (default)', () => {
    it('returns submit_prompt with quick analysis prompt', () => {
      const content = getPromptContent(
        performInit({ contextFileName: 'AGENTS.md' }),
      );
      expect(content).toContain('Analyze the codebase');
      expect(content).toContain('AGENTS.md');
    });

    // 【補足】quick モードに interactive 用の「## Phase」見出しや AskUserQuestion
    // （ユーザーへの質問ツール）の指示が混入していないこと＝モードの取り違え防止。
    it('does not include multi-phase workflow', () => {
      const content = getPromptContent(
        performInit({ contextFileName: 'AGENTS.md' }),
      );
      expect(content).not.toContain('## Phase');
      expect(content).not.toContain('AskUserQuestion');
    });

    // 【補足】生成先ファイル名（contextFileName）が設定どおりプロンプトに埋め込まれること。
    it('uses custom contextFileName', () => {
      const content = getPromptContent(
        performInit({ mode: 'quick', contextFileName: 'CUSTOM.md' }),
      );
      expect(content).toContain('CUSTOM.md');
    });
  });

  // 【補足】interactive モード: ユーザーと対話しながら段階的に設定を作るプロンプトの検証。
  describe('interactive mode', () => {
    // 【補足】特定のツール名（AskUserQuestion）に依存せず「現在使える質問ツール」を使うよう
    // 指示していること、および非同期の質問では回答を待ってから依存する書き込みを行うよう
    // 指示していることを確認する（環境によって質問ツールが異なるため）。
    it('returns submit_prompt with multi-phase prompt', () => {
      const content = getPromptContent(
        performInit({ mode: 'interactive', contextFileName: 'AGENTS.md' }),
      );
      expect(content).toContain('Phase 1');
      expect(content).toContain('currently available question tool');
      expect(content).not.toContain('Use AskUserQuestion');
      expect(content).toContain('wait for the user\'s choices before dependent writes');
    });

    // 【補足】configDir を指定すると、スキル置き場（<configDir>/skills/）や
    // 設定ファイル（<configDir>/settings.json）のパスがそれに合わせて変わること。
    it('uses correct context file name and config dir in prompt', () => {
      const content = getPromptContent(
        performInit({
          mode: 'interactive',
          contextFileName: 'CUSTOM.md',
          configDir: '.my-config',
        }),
      );
      expect(content).toContain('CUSTOM.md');
      expect(content).toContain('.my-config');
      expect(content).toContain('.my-config/skills/');
      expect(content).toContain('.my-config/settings.json');
    });

    // 【補足】フック（ツール実行前後に走るユーザー定義コマンド）の設定方法を LLM に教えるため、
    // PreToolUse / PostToolUse イベント名と settings.json がプロンプトに含まれること。
    it('includes hook schema in prompt', () => {
      const content = getPromptContent(
        performInit({ mode: 'interactive', contextFileName: 'AGENTS.md' }),
      );
      expect(content).toContain('PreToolUse');
      expect(content).toContain('PostToolUse');
      expect(content).toContain('settings.json');
    });

    // 【補足】configDir 省略時は既定の設定ディレクトリ CONFIG_DIR（utils/paths.ts）が使われること。
    it('defaults configDir to CONFIG_DIR', () => {
      const content = getPromptContent(
        performInit({ mode: 'interactive', contextFileName: 'AGENTS.md' }),
      );
      expect(content).toContain(`${CONFIG_DIR}/skills/`);
      expect(content).toContain(`${CONFIG_DIR}/settings.json`);
    });

    // 【補足】Phase 1〜7 の見出しがすべて揃っていること（フェーズの欠落検知）。
    it('includes all 7 phases', () => {
      const content = getPromptContent(
        performInit({ mode: 'interactive', contextFileName: 'AGENTS.md' }),
      );
      for (let i = 1; i <= 7; i++) {
        expect(content).toContain(`## Phase ${i}`);
      }
    });
  });
});
