/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { PermissionRequest } from '../adapters/types';
import {
  formatAskUserQuestions,
  isAskUserPermission,
} from './askUserPermission';

// 【補足】このファイルの役割: utils/askUserPermission.ts の単体テスト。
// エージェントがユーザーに質問する ask-user 系ツールは、daemon からは「権限要求（PermissionRequest）」
// として届き、rawInput.questions に質問の配列が入っている。
// - isAskUserPermission(): その権限要求が「質問」なのか、通常のツール実行許可なのかを判定する。
// - formatAskUserQuestions(): 質問と選択肢を `[1] 質問\n- 選択肢: 説明` 形式のテキストに整形する。
// 入力は LLM が生成したツール引数で形が保証されないため、壊れた要素を読み飛ばす防御的な実装を検証する。

// 【補足】テスト用に PermissionRequest の一部だけを指定して作るヘルパー（型アサーションで残りを省略）。
const req = (r: Partial<PermissionRequest>): PermissionRequest =>
  r as PermissionRequest;

describe('isAskUserPermission', () => {
  it('is false without a questions array', () => {
    expect(isAskUserPermission(null)).toBe(false);
    expect(isAskUserPermission(req({}))).toBe(false);
    expect(isAskUserPermission(req({ rawInput: {} }))).toBe(false);
    expect(
      isAskUserPermission(req({ rawInput: { questions: 'nope' } as never })),
    ).toBe(false);
  });

  it('is true when questions are present and no tool name is given', () => {
    expect(
      isAskUserPermission(
        req({ rawInput: { questions: [{ question: 'q' }] } }),
      ),
    ).toBe(true);
  });

  it('defers to the tool name when one is present', () => {
    // A normal tool that happens to carry a questions array is NOT ask-user.
    // （訳）たまたま questions 配列を引数に持つだけの通常ツール（例: write_file）は ask-user ではない。
    // 【補足】誤判定すると、ファイル書き込みの許可ダイアログが質問 UI として表示されてしまう。
    expect(
      isAskUserPermission(
        req({ toolName: 'write_file', rawInput: { questions: [{}] } }),
      ),
    ).toBe(false);
  });
});

describe('formatAskUserQuestions', () => {
  it('formats questions with option labels and descriptions', () => {
    expect(
      formatAskUserQuestions({
        questions: [
          {
            question: 'Pick a color',
            options: [
              { label: 'Red', description: 'warm' },
              { label: 'Blue', description: 'cool' },
            ],
          },
          {
            question: 'Pick a size',
            options: [{ label: 'Small' }, { label: 'Large', description: '' }],
          },
        ],
      }),
    ).toBe(
      '[1] Pick a color\n- Red: warm\n- Blue: cool\n\n' +
        '[2] Pick a size\n- Small\n- Large',
    );
  });

  it('trims whitespace and keeps questions without options', () => {
    expect(
      formatAskUserQuestions({
        questions: [{ question: '  Why?  ' }],
      }),
    ).toBe('[1] Why?');
  });

  // 【補足】multiSelect（複数選択可）は真偽値 true のときだけ ` [multiSelect]` を付ける。
  // 'yes' のような文字列は型が違うので付けない（緩い型の値を真とみなさない）。
  it('marks multi-select questions and only when the flag is true', () => {
    expect(
      formatAskUserQuestions({
        questions: [
          { question: 'Pick any', multiSelect: true },
          { question: 'Pick one', multiSelect: false },
          { question: 'Default' },
          { question: 'Loose typing', multiSelect: 'yes' },
        ],
      }),
    ).toBe(
      '[1] Pick any [multiSelect]\n\n[2] Pick one\n\n[3] Default\n\n[4] Loose typing',
    );
  });

  // 【補足】null・文字列・空白だけの質問・質問文のない要素は捨て、残った質問に 1 から番号を振り直す。
  // 選択肢も同様に、null やラベル空のものを捨て、文字列でない description は表示しない。
  it('skips malformed entries and renumbers the survivors', () => {
    expect(
      formatAskUserQuestions({
        questions: [
          null,
          'nope',
          { question: '   ' },
          { options: [{ label: 'orphan' }] },
          {
            question: 'Real question',
            options: [null, { label: '' }, { label: 'Keep', description: 3 }],
          },
        ],
      }),
    ).toBe('[1] Real question\n- Keep');
  });

  it('returns an empty string without a questions array', () => {
    expect(formatAskUserQuestions(undefined)).toBe('');
    expect(formatAskUserQuestions({})).toBe('');
    expect(formatAskUserQuestions({ questions: 'nope' })).toBe('');
    expect(formatAskUserQuestions({ questions: [] })).toBe('');
    // A non-array object must not reach the iterator: dropping the
    // Array.isArray guard throws "questions is not iterable" here.
    // （訳）配列でないオブジェクトを反復処理に渡してはならない。Array.isArray による確認を外すと、
    // ここで "questions is not iterable" という例外が発生する。
    expect(formatAskUserQuestions({ questions: { a: 1 } })).toBe('');
  });
});
