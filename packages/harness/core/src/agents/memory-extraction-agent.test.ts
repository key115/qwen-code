/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  buildIndependentIncrementalMemoryDirective,
  buildMemoryExtractionDirective,
} from './memory-extraction-agent.js';

// 【補足】このファイルの役割: 自動メモリ抽出（会話から「覚えておくべき事項」を取り出してメモリファイルに
// 保存する機能）でサブエージェントに渡す指示文を組み立てる関数（memory-extraction-agent.ts）のテスト。
// 呼び出し元は src/services/autoMemoryExtractionService.ts や
// src/services/auto-memory-generation/independent-model-incremental-agent.ts。
// 指示文の内容がそのままエージェントの行動を決めるので、重要な文言が含まれるかを toContain で確認している。

// 【補足】ルートとして USER スコープ（ユーザー全体のメモリ）だけを渡した場合、
// 指示文が「有効なスコープは USER」と明示し、PROJECT 用のメモリを保存しないよう指示することを確認する。
// 第 2 引数 4 は「直近の新しいメッセージ数」（抽出の根拠にする範囲）。
describe('buildMemoryExtractionDirective', () => {
  it('restricts extraction to USER memory when PROJECT scope is disabled', () => {
    const prompt = buildMemoryExtractionDirective(
      [
        {
          scope: 'user',
          dir: '/tmp/user-memory',
          files: [],
          index: '',
        },
      ],
      4,
    );

    expect(prompt).toContain('## Active memory scope: USER');
    expect(prompt).toContain(
      'Do not save `type: project` memories while the PROJECT scope is disabled.',
    );
  });
});

// 【補足】独立モデルによる増分抽出用の指示文の検証。前回生成したメモリ（previous content）、
// 既存ファイル一覧（current.md）、現在の MEMORY.md 索引が含まれること、そして実行を最短にするための指示
// （変更が無ければツールを呼ばず終了 / 新規ファイルだけなら Read を省く / Read は 1 回の並列バッチで行う /
// MEMORY.md は読まない）が入っていることを確認する。ツール呼び出し回数＝ターン数・コストに直結するため。
// また、使えるツールは Read と Edit/Write だけで、Grep/Glob は案内しないこと、
// 冗長なメモリ種別の詳細（<types> タグ）を含めない「コンパクト版」であることも確認している。
describe('buildIndependentIncrementalMemoryDirective', () => {
  it('provides a compact prompt with explicit shortest execution paths', () => {
    const prompt = buildIndependentIncrementalMemoryDirective(
      [
        {
          scope: 'project',
          dir: '/tmp/project-memory',
          files: ['current.md'],
          index: '- [Current](current.md) — current project memory',
        },
      ],
      7,
      [
        {
          filePath: '/tmp/project-memory/preference.md',
          content: 'previous content',
        },
      ],
    );

    expect(prompt).toContain('exactly 7 raw transcript messages');
    expect(prompt).toContain('assistant tool calls and their tool results');
    expect(prompt).toContain('previous content');
    expect(prompt).toContain('current.md');
    expect(prompt).toContain('## Current MEMORY.md');
    expect(prompt).toContain(
      'No durable change: call no tools and finish immediately.',
    );
    expect(prompt).toContain(
      'Only new memory files or index-only changes: skip Read',
    );
    expect(prompt).toContain(
      'issue every necessary Read in one parallel tool batch',
    );
    expect(prompt).toContain(
      'Never Read MEMORY.md.',
    );
    expect(prompt).toContain(
      'whether tests, builds, and typechecks passed',
    );
    expect(prompt).toContain('Available tools: Read and Edit/Write');
    expect(prompt).not.toContain('Available tools: Read, Grep, Glob');
    expect(prompt).not.toContain('<types>');
  });
});
