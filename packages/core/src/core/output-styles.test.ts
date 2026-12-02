/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import {
  BUILT_IN_OUTPUT_STYLES,
  DEFAULT_OUTPUT_STYLE_TURN_REMINDER,
  applyOutputStyle,
  getBuiltInOutputStyle,
  getOutputStyleTurnReminder,
  renderOutputStyleSection,
  resolveEffectiveOutputStyle,
  type OutputStyleDefinition,
} from './output-styles.js';

// 【補足】このファイルの役割: ./output-styles.ts（組み込み出力スタイルと、それをシステムプロンプトへ
// 適用するヘルパー群）のユニットテスト。組み込みスタイルの一覧・不変条件、名前解決、
// `# Output Style:` セクションの描画、ベースプロンプトへの追記（applyOutputStyle。./prompts.ts の
// getCoreSystemPrompt 系から呼ばれる）、実行モード（interactive/headless/acp）に応じた有効スタイルの
// 決定（resolveEffectiveOutputStyle）、毎ターンのリマインダー文（./client.ts から送られる）を検証する。

// 【補足】テスト用のスタイル定義。LAYERED はコーディング指示を残す（keepCodingInstructions: true）、
// REPLACING はスプレッド構文 `...LAYERED` で複製した上で一部プロパティだけ上書きしたもの
// （Java でいうコピーコンストラクタ＋setter に近い。元オブジェクトは変更されない）。
const LAYERED: OutputStyleDefinition = {
  name: 'Layered',
  source: 'built-in',
  description: 'test style that keeps the coding instructions',
  keepCodingInstructions: true,
  prompt: 'Style body.',
};

const REPLACING: OutputStyleDefinition = {
  ...LAYERED,
  name: 'Replacing',
  keepCodingInstructions: false,
};

// 【補足】組み込みスタイル BUILT_IN_OUTPUT_STYLES の不変条件（4 種類・順序・説明/本文あり・
// コーディング指示を保持・名前重複なし）と、ターンごとのリマインダー文の組み立てを検証する。
describe('built-in output styles', () => {
  it('ships the four documented styles', () => {
    expect(BUILT_IN_OUTPUT_STYLES.map((style) => style.name)).toEqual([
      'Concise',
      'Proactive',
      'Explanatory',
      'Learning',
    ]);
  });

  it('gives every style a description and a non-empty prompt', () => {
    for (const style of BUILT_IN_OUTPUT_STYLES) {
      expect(style.description.trim()).not.toBe('');
      expect(style.prompt.trim()).not.toBe('');
      expect(style.source).toBe('built-in');
    }
  });

  it('keeps the coding instructions for every built-in style', () => {
    // A built-in style refines how coding work is reported, so none of them
    // may drop the mandates and safety sections of the base prompt.
    // （組み込みスタイルはコーディング作業の報告の仕方を調整するものなので、ベースプロンプトの
    // 必須事項（mandates）や安全性セクションを落とすものがあってはならない）
    for (const style of BUILT_IN_OUTPUT_STYLES) {
      expect(style.keepCodingInstructions).toBe(true);
    }
  });

  // 【補足】リマインダーは必ず「<名前> output style is active.」で始まり、その後に汎用または
  // スタイル固有の指針が続く（見出しだけの空リマインダーにならない）ことを確認する。
  it('gives every style a turn reminder, generic or style-specific', () => {
    for (const style of BUILT_IN_OUTPUT_STYLES) {
      const reminder = getOutputStyleTurnReminder(style);
      expect(reminder.startsWith(`${style.name} output style is active.`)).toBe(
        true,
      );
      expect(reminder.trim()).not.toBe(`${style.name} output style is active.`);
    }
  });

  it('uses the style-specific reminder when one is defined', () => {
    // 【補足】末尾の `!` は非 null アサーション演算子。undefined でないことを型チェッカーに伝えるだけで、
    // 実行時の検査は行わない（Java には無い構文）。
    const concise = getBuiltInOutputStyle('Concise')!;
    expect(concise.turnReminder).toBeDefined();
    expect(getOutputStyleTurnReminder(concise)).toBe(
      `Concise output style is active. ${concise.turnReminder}`,
    );
  });

  it('falls back to the generic reminder for a style without one', () => {
    const explanatory = getBuiltInOutputStyle('Explanatory')!;
    expect(explanatory.turnReminder).toBeUndefined();
    expect(getOutputStyleTurnReminder(explanatory)).toBe(
      `Explanatory output style is active. ${DEFAULT_OUTPUT_STYLE_TURN_REMINDER}`,
    );
  });

  it('falls back to the generic reminder for a style with an empty one', () => {
    // Style files arrive in the follow-up PR; an empty `turnReminder:` key
    // must not render a reminder with no guidance in it.
    // （スタイルファイルは後続の PR で導入される。空の `turnReminder:` キーが、指針を何も含まない
    // リマインダーを描画してはならない）
    expect(getOutputStyleTurnReminder({ ...LAYERED, turnReminder: '' })).toBe(
      `Layered output style is active. ${DEFAULT_OUTPUT_STYLE_TURN_REMINDER}`,
    );
  });

  it('has no duplicate names', () => {
    const names = BUILT_IN_OUTPUT_STYLES.map((style) =>
      style.name.toLowerCase(),
    );
    expect(new Set(names).size).toBe(names.length);
  });
});

// 【補足】getBuiltInOutputStyle(name): 組み込みスタイルを名前（大文字小文字無視・前後空白除去）で引く。
describe('getBuiltInOutputStyle', () => {
  it('resolves a style by exact name', () => {
    expect(getBuiltInOutputStyle('Concise')?.name).toBe('Concise');
  });

  it('resolves case-insensitively and ignores surrounding whitespace', () => {
    expect(getBuiltInOutputStyle('  eXpLaNaToRy ')?.name).toBe('Explanatory');
  });

  it('returns undefined for an unknown name', () => {
    expect(getBuiltInOutputStyle('nope')).toBeUndefined();
    expect(getBuiltInOutputStyle('')).toBeUndefined();
  });
});

// 【補足】renderOutputStyleSection(style): システムプロンプトに挿入する `# Output Style: <名前>` 見出し＋本文を作る。
describe('renderOutputStyleSection', () => {
  it('names the style with an Output Style heading', () => {
    expect(renderOutputStyleSection(LAYERED)).toBe(
      '# Output Style: Layered\nStyle body.',
    );
  });

  it('trims the prompt so the heading gap stays a single newline', () => {
    expect(
      renderOutputStyleSection({ ...LAYERED, prompt: '\n\nStyle body.\n\n' }),
    ).toBe('# Output Style: Layered\nStyle body.');
  });
});

// 【補足】applyOutputStyle(base, style): ベースのシステムプロンプトの末尾に空行を挟んでスタイルセクションを追記する。
// style が undefined/null（スタイル無効）ならベースをそのまま返す。
describe('applyOutputStyle', () => {
  it('returns the base prompt unchanged when no style is active', () => {
    expect(applyOutputStyle('BASE', undefined)).toBe('BASE');
    expect(applyOutputStyle('BASE', null)).toBe('BASE');
  });

  it('appends the style section to the base prompt', () => {
    expect(applyOutputStyle('BASE', LAYERED)).toBe(
      'BASE\n\n# Output Style: Layered\nStyle body.',
    );
  });

  it('still appends when the style drops the coding instructions', () => {
    // keepCodingInstructions selects which sections the base was built from;
    // it never suppresses the style section itself.
    // （keepCodingInstructions はベースプロンプトをどのセクションから組み立てるかを選ぶだけで、
    // スタイルセクション自体を抑止することはない）
    expect(applyOutputStyle('BASE', REPLACING)).toBe(
      'BASE\n\n# Output Style: Replacing\nStyle body.',
    );
  });
});

// 【補足】resolveEffectiveOutputStyle(style, mode): 実行モードを踏まえて実際に適用するスタイルを決める。
// 組み込みの Learning スタイルはユーザーの返答を待つ指示を含むため、返答が来ない headless モード
// （`qwen -p` など非対話実行）では無効化する。呼び出し元は ./prompts.ts や agents/arena/ArenaManager.ts。
describe('resolveEffectiveOutputStyle', () => {
  const learning = getBuiltInOutputStyle('Learning')!;
  const concise = getBuiltInOutputStyle('Concise')!;

  it('returns undefined when no style is active', () => {
    expect(
      resolveEffectiveOutputStyle(undefined, 'interactive'),
    ).toBeUndefined();
    expect(resolveEffectiveOutputStyle(null, 'headless')).toBeUndefined();
  });

  it('drops Learning in headless mode, where its handoff can never be answered', () => {
    expect(resolveEffectiveOutputStyle(learning, 'headless')).toBeUndefined();
  });

  it('keeps Learning where a reply can arrive', () => {
    expect(resolveEffectiveOutputStyle(learning, 'interactive')).toBe(learning);
    expect(resolveEffectiveOutputStyle(learning, 'acp')).toBe(learning);
  });

  it('keeps a custom style that took the Learning name', () => {
    // A file may shadow a built-in by name. The rule exists because the
    // built-in Learning prompt waits for a reply; a user's own Learning.md
    // carries no such instruction, and dropping it would leave a headless run
    // with no style at all and no diagnostic.
    //
    // 日本語
    // ファイルは名前によって組み込みスタイルを上書き（shadow）できる。このルールが存在するのは、
    // 組み込みの Learning プロンプトが返答を待つからである。ユーザー自身の Learning.md にそのような指示は
    // 無く、それを落とすと headless 実行がスタイル無し・診断メッセージ無しの状態になってしまう。
    // 【補足】`'user' as const` はリテラル型 'user' として扱わせる指定（string に広がらないようにする）。
    const custom = {
      ...learning,
      source: 'user' as const,
      prompt: 'Answer in rhyming couplets.',
    };
    expect(resolveEffectiveOutputStyle(custom, 'headless')).toBe(custom);
  });

  it('keeps every other style in every mode', () => {
    for (const mode of ['interactive', 'headless', 'acp'] as const) {
      expect(resolveEffectiveOutputStyle(concise, mode)).toBe(concise);
      expect(resolveEffectiveOutputStyle(LAYERED, mode)).toBe(LAYERED);
    }
  });
});
