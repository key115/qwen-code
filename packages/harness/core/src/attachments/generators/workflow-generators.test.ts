/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: workflow-generators.ts のユニットテスト。
// ユーザーのプロンプトに単独の「ultracode」というキーワードが書かれていて Workflow ツールが有効なら、
// workflow_keyword_request 添付でモデルにワークフロー（多段の自動作業）の利用を促す。
// 誤発動を防ぐため、スラッシュコマンド・コード片（バッククォート）・引用符や括弧の中・パスや識別子の一部は
// キーワードとみなさないことを、多数の入力例で検証する。
// containsStandaloneUltracode() は判定のみ、findStandaloneUltracodeRanges() は TUI の強調表示用に位置を返す。
//
import { describe, expect, it } from 'vitest';
import { WORKFLOW_TOOL_NAME } from '../../tools/tool-names.js';
import type { AttachmentExternalContext } from '../types.js';
import {
  containsStandaloneUltracode,
  findStandaloneUltracodeRanges,
  getWorkflowKeywordReminderAttachments,
} from './workflow-generators.js';

// 【補足】Workflow ツールの有効/無効だけを切り替えられるツールレジストリのスタブを持つ外部コンテキストを作る。
function externalContext(enabled: boolean): AttachmentExternalContext {
  return {
    toolRegistry: {
      hasToolEnabled: (name: string) =>
        name === WORKFLOW_TOOL_NAME ? enabled : false,
    },
  };
}

describe('getWorkflowKeywordReminderAttachments', () => {
  // 【補足】文中に単独で書かれた UltraCode（大文字小文字は問わない）なら専用の添付を 1 件出すこと。
  it('emits a dedicated attachment for a standalone UltraCode keyword', () => {
    expect(
      getWorkflowKeywordReminderAttachments(
        'Use UltraCode to audit this repository.',
        externalContext(true),
      ),
    ).toEqual([{ type: 'workflow_keyword_request' }]);
  });

  // 【補足】スラッシュコマンド（/ultracode）、バッククォート・引用符・各種括弧・タグの中、
  // パス（foo/ultracode）、ハイフンやドットでつながった識別子、別の単語の一部（superultracode）は対象外であること。
  it('does not emit for slash commands, ignored regions, or path-like forms', () => {
    for (const input of [
      '/ultracode audit',
      'Please inspect `ultracode` usage in docs.',
      'The word "ultracode" is just quoted.',
      "The word 'ultracode' is just quoted.",
      'Ignore (ultracode) in parenthetical examples.',
      'Ignore {ultracode} in object examples.',
      'Ignore [ultracode] in array examples.',
      '<tag ultracode>',
      'foo/ultracode',
      'foo\\ultracode',
      'foo-ultracode',
      'ultracode/path',
      'ultracode-question',
      'ultracode?',
      'ultracode.enabled',
      'superultracode',
    ]) {
      expect(
        getWorkflowKeywordReminderAttachments(input, externalContext(true)),
      ).toEqual([]);
    }
  });

  // 【補足】Workflow ツールが無効なら、キーワードがあっても促さない（使えないツールを勧めない）。
  it('does not emit when the Workflow tool is disabled', () => {
    expect(
      getWorkflowKeywordReminderAttachments(
        'Use ultracode to audit this repository.',
        externalContext(false),
      ),
    ).toEqual([]);
  });

  // 【補足】「マルチエージェント」「workflows」といった一般的な言い回しはキーワード扱いしないこと。
  it('does not treat generic Workflow wording as the UltraCode keyword', () => {
    for (const input of [
      'Use multi-agent orchestration for this task.',
      'Use workflows to audit these packages.',
    ]) {
      expect(
        getWorkflowKeywordReminderAttachments(input, externalContext(true)),
      ).toEqual([]);
    }
  });

  // 【補足】キーワードを含まない通常のプロンプトでは何も出さないこと。
  it('does not emit for ordinary prompts', () => {
    expect(
      getWorkflowKeywordReminderAttachments(
        'Please inspect the repository.',
        externalContext(true),
      ),
    ).toEqual([]);
  });
});

describe('containsStandaloneUltracode', () => {
  // 【補足】一致すべき例: 大文字、文中、中国語に隣接（'用ultracode帮我'）、アポストロフィの後、先頭空白、
  // 文末のピリオド、不等号の間など。%j は値を JSON 形式でテスト名に埋め込む書式。
  it.each([
    'ultracode',
    'ULTRACODE review this',
    'please ultracode this',
    '用ultracode帮我',
    "don't skip ultracode",
    "don't ultracode'",
    ' ultracode after leading space',
    'ultracode.',
    '1 < ultracode > 0',
  ])('matches %j', (input) => {
    expect(containsStandaloneUltracode(input)).toBe(true);
  });

  // 【補足】一致してはならない例: コマンド、コード片、引用符、入れ子の括弧、タグ、パスや識別子の一部。
  it.each([
    '/ultracode',
    '`ultracode`',
    '"ultracode"',
    "'ultracode'",
    '(nested (ultracode))',
    '{ nested: [ultracode] }',
    '<tag ultracode>',
    '</tag ultracode>',
    'foo-ultracode',
    'ultracode/path',
    'ultracode.enabled',
  ])('rejects %j', (input) => {
    expect(containsStandaloneUltracode(input)).toBe(false);
  });

  // 【補足】TUI での強調表示のため、位置を UTF-16 単位ではなく Unicode のコードポイント単位で返すこと。
  // 😀 は UTF-16 では 2 単位だがコードポイントでは 1 文字なので、'ultracode' の開始位置は 2 になる。
  it('returns Unicode code-point offsets for TUI highlighting', () => {
    expect(findStandaloneUltracodeRanges('😀 ultracode now')).toEqual([
      { start: 2, end: 11 },
    ]);
  });
});
