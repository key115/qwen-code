/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: メモリインポート（外部メモリを Qwen のネイティブメモリへ取り込む機能）の
// 予算計算 ./import-budget.ts を検証する。packMemoryImportSections() はセクションを LLM 呼び出し単位の
// バッチに分割し、estimateMemoryImport() は実行前の呼び出し回数などを見積もる（CLI 側の
// packages/cli/src/memory-import/source.ts のプレビューから使われる）。
import { describe, expect, it } from 'vitest';
import {
  estimateMemoryImport,
  packMemoryImportSections,
} from './import-budget.js';

// 【補足】同じ groupId を持つ 8 個の小さなセクション。8 は MEMORY_IMPORT_BUDGET.batchSections と同数なので、
// スコープ分割なしなら 1 バッチに収まる。Array.from({ length: n }, fn) は長さ n の配列を fn で生成する定番の書き方。
const sections = Array.from({ length: 8 }, (_, index) => ({
  id: `section-${index}`,
  content: `Independent durable fact ${index}.`,
  groupId: 'group',
}));

describe('memory import estimate', () => {
  // 【補足】プレビュー上の 1 グループを user / project の 2 スコープに分けて選択すると、実行時はスコープごとに
  // 別バッチになり 2 回の呼び出しが必要になる。見積もり（estimateMemoryImport）がスコープ情報を持たない
  // sections から計算しても modelCalls=2（分割前バッチ数 1 × 2）となり、実際のバッチ数（2）を下回らない
  // ＝見積もりが上限として安全であることを検証する。
  it('bounds the calls a scope split can add for one preview group', () => {
    const selection = sections.map((section, index) => ({
      ...section,
      scope: index < 4 ? 'user' : 'project',
    }));
    expect(packMemoryImportSections(selection)).toHaveLength(2);
    expect(estimateMemoryImport(sections).modelCalls).toBe(2);
  });
});
