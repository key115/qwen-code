/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: subagent-result.ts の toModelVisibleSubagentResult の単体テスト。
// サブエージェントは最終出力に <analysis>（作業メモ・思考の下書き）と <summary>（親に見せる要約）を
// 含めることがある。成功時は <analysis> を除去し <summary> のタグだけ外して、親モデルのコンテキストに
// 余計なトークンや内部の推論を流し込まないようにする。
// 本体の呼び出し元: packages/core/src/agents/runtime/workflow-orchestrator.ts、forkedAgent.ts、
// background-agent-resume.ts など、サブエージェントの結果を親へ返す箇所。
import { describe, expect, it } from 'vitest';
import { AgentTerminateMode } from './runtime/agent-types.js';
import { toModelVisibleSubagentResult } from './subagent-result.js';

describe('toModelVisibleSubagentResult', () => {
  // 【補足】`it.each([[入力, 期待値], ...])` はテーブル駆動テスト（JUnit の @ParameterizedTest に相当）。
  // テスト名の `%j` には各行の入力が JSON 形式で埋め込まれる。
  // 主な検証ケース:
  // - タグなしの文字列はそのまま、<summary> だけならタグを外して中身を返す
  // - <analysis> 内に入れ子の <summary> があっても、それは隠したまま外側の <summary> を採用する
  // - 属性付きタグ (type="...") や閉じタグ欠落の <analysis> にも対応する
  // - <summary> の前後の地の文は残し、空白 1 つで連結する
  // - <summary> 本文中に文字列として現れる "<analysis>"（説明文の一部）は消さない
  // - 入れ子の <analysis> の内側だけ閉じて外側の残り (LEAKED) が漏れないこと
  // - 自己終了タグ <analysis/> や対応しない </analysis> は単なる文字列として扱う
  it.each([
    ['', ''],
    ['plain text', 'plain text'],
    ['<summary>just summary</summary>', 'just summary'],
    ['<analysis>scratch</analysis><summary>visible</summary>', 'visible'],
    [
      '<analysis>scratch <summary>hidden</summary></analysis><summary>visible</summary>',
      'visible',
    ],
    [
      '<analysis type="scratch">scratch</analysis><summary kind="final">visible</summary>',
      'visible',
    ],
    ['<analysis>scratch\n<summary>visible</summary>', 'visible'],
    ['a<analysis>one</analysis>b<analysis>two</analysis>', 'ab'],
    ['prefix <summary>visible</summary> suffix', 'prefix visible suffix'],
    [
      'important context<summary>additional info</summary>',
      'important context additional info',
    ],
    [
      '<summary>part1</summary> middle <summary>part2</summary>',
      'part1 middle part2',
    ],
    [
      '<analysis>scratch</analysis><summary>Fix: replace <analysis> tag in src/app.tsx line 42</summary>',
      'Fix: replace <analysis> tag in src/app.tsx line 42',
    ],
    [
      '<summary>visible <analysis>hidden scratch</analysis></summary>',
      'visible',
    ],
    ['<analysis>outer<analysis>inner</analysis>LEAKED</analysis>', ''],
    [
      '<summary>visible <analysis>outer<analysis>inner</analysis>LEAKED</analysis></summary>',
      'visible',
    ],
    ['<summary>Done<analysis/>leaked</summary>', 'Done leaked'],
    ['literal </analysis> marker', 'literal </analysis> marker'],
  ])('returns model-visible text for %j', (input, expected) => {
    expect(toModelVisibleSubagentResult(input)).toBe(expected);
  });

  // 【補足】検証内容: 終了理由がゴール達成以外（ERROR 等）のときは、タグを除去せず生の出力を返すこと。
  // 失敗時は <analysis> 内の情報が原因調査の手がかりになるため、親に全部見せる。
  it('preserves raw diagnostics for non-goal terminations', () => {
    const raw = '<analysis>debug</analysis><summary>partial</summary>';

    expect(toModelVisibleSubagentResult(raw, AgentTerminateMode.ERROR)).toBe(
      raw,
    );
  });
});
