/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: tuiPromptSuggestion.ts の buildTuiPromptSuggestionSystemPrompt() の単体テスト。
// この関数は、入力欄の下に出す「次にやりそうな指示の候補（prompt suggestion）」を LLM に生成させるための
// システムプロンプトを組み立てる（呼び出し元: hooks/useLocalTuiSessionOrchestrator.ts）。
// プロンプト文言は LLM の振る舞いを直接左右するので、重要な指示文が消えたり順序が崩れたりしていないかを固定している。

import { describe, expect, it } from 'vitest';
import { buildTuiPromptSuggestionSystemPrompt } from './tuiPromptSuggestion.js';

// 【補足】CJK（漢字・ひらがな・カタカナ・ハングル）を検出する正規表現。
// プロンプトは英語で書く方針で、中国語などが混入していないことを確認するために使う。
const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/u;

describe('buildTuiPromptSuggestionSystemPrompt', () => {
  // 【補足】プラグインが追加する指示（contribution）は、汎用の指針（## Select suggestions）の後、
  // 出力形式の約束（## Output）の前に挿入されること。出力形式の指示を最後に置くことで、
  // プラグインの文言が出力形式を上書きしてしまうのを防ぐ【推測】。
  it('places plugin contributions between the generic guidance and output contract', () => {
    const prompt = buildTuiPromptSuggestionSystemPrompt([
      { id: 'example', prompt: '## Example\n\nExample guidance.' },
    ]);

    expect(prompt).toContain('## Example\n\nExample guidance.');
    expect(prompt.indexOf('## Example')).toBeGreaterThan(
      prompt.indexOf('## Select suggestions'),
    );
    expect(prompt.indexOf('## Example')).toBeLessThan(
      prompt.indexOf('## Output'),
    );
    expect(prompt).not.toMatch(CJK_RE);
  });

  // 【補足】プラグイン無しの既定プロンプトに、従来の重要な指示がすべて含まれていること。
  // 例: 新しい情報を優先する／自動通知はユーザーの意図とみなさない／アシスタントが選択肢を提示中なら
  // 候補を出さない（ユーザーの判断を誘導しない）／コード以外の作業でコーディング操作を勧めない／
  // 候補は最大 3 件で件数を固定しない／ユーザーの言語に合わせる。
  // not.toContain で、廃止した古い文言が残っていないことも確認している。
  it('preserves the legacy TUI next-action guidance and output contract', () => {
    const prompt = buildTuiPromptSuggestionSystemPrompt();

    expect(prompt).toContain('Newer evidence overrides older plans');
    expect(prompt).toContain(
      'Treat automated task notifications as system events',
    );
    expect(prompt).toContain(
      'already asks the user to choose, confirm, approve, authorize, or reply using explicit options',
    );
    expect(prompt).toContain(
      "do not duplicate its options, predict the user's choice, or bias the decision",
    );
    expect(prompt).not.toContain('choosing an offered path');
    expect(prompt).toContain(
      'A completed task may still have a natural next step',
    );
    expect(prompt).toContain(
      'do not favor coding actions for documentation, research, analysis, or other non-code work',
    );
    expect(prompt).toContain('Return up to 3 short, distinct instructions');
    expect(prompt).toContain(
      'no numbering, quotes, or explanation',
    );
    expect(prompt).toContain('Do not target a fixed count');
    expect(prompt).not.toContain('Return exactly one');
    expect(prompt).toContain("Match the latest actual user's language");
  });
});
