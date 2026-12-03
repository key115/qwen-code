/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import {
  parseToolListFromCLI,
  parseToolListString,
  parseAgentToolsFromFrontmatter,
  parseSlashCommandToolsFromFrontmatter,
  parseEffortValue,
  parsePositiveIntFromFrontmatter,
  coerceDescriptionToString,
  parseBooleanFrontmatter,
  effortToThinkingBudget,
  resolveAgentReasoning,
} from './frontmatterParsers.js';

// 【補足】このファイルの役割: frontmatterParsers.ts の単体テスト。
// フロントマター（frontmatter）とは、Markdown ファイル先頭の `---` で囲まれた YAML 部分のこと。
// エージェント定義（.qwen/agents/*.md）やスキル・スラッシュコマンド定義では、ここに
// tools / effort / description などを書く。YAML は書き方の自由度が高く、同じ意味でも
// 文字列・配列・数値・真偽値など型がばらつくため、これらの関数で「ゆるく受け取り、厳密な型に正規化」する。
// 主な呼び出し元: agents/registry/agentLoader.ts（エージェント定義の読み込み）、スキルローダー、
// CLI の --tools 系オプション解析など。
// 各テストは純粋関数に値を渡して戻り値を確認するだけで、モックは使っていない。

// 【補足】CLI 引数やフロントマターのツール一覧文字列を分割する。区切りはカンマと空白の両方。
// 'Agent(worker, researcher)' のような括弧付きの指定（使える子エージェントの限定）は、
// 括弧内にカンマや空白があっても 1 項目として扱う必要がある点が肝。
describe('parseToolListFromCLI', () => {
  it('splits by comma', () => {
    expect(parseToolListFromCLI(['Read,Write,Edit'])).toEqual([
      'Read',
      'Write',
      'Edit',
    ]);
  });

  it('splits by space', () => {
    expect(parseToolListFromCLI(['Read Write Edit'])).toEqual([
      'Read',
      'Write',
      'Edit',
    ]);
  });

  it('splits by comma and space mixed', () => {
    expect(parseToolListFromCLI(['Read, Write Edit'])).toEqual([
      'Read',
      'Write',
      'Edit',
    ]);
  });

  it('preserves parenthesized expressions', () => {
    expect(parseToolListFromCLI(['Agent(worker, researcher), Read'])).toEqual([
      'Agent(worker, researcher)',
      'Read',
    ]);
  });

  it('handles nested parentheses', () => {
    expect(parseToolListFromCLI(['Agent(a(b, c)), Read'])).toEqual([
      'Agent(a(b, c))',
      'Read',
    ]);
  });

  it('handles multiple input strings', () => {
    expect(parseToolListFromCLI(['Read', 'Write'])).toEqual(['Read', 'Write']);
  });

  it('trims whitespace', () => {
    expect(parseToolListFromCLI(['  Read , Write  '])).toEqual([
      'Read',
      'Write',
    ]);
  });

  it('filters empty items', () => {
    expect(parseToolListFromCLI(['Read,,Write'])).toEqual(['Read', 'Write']);
  });

  it('returns empty for empty input', () => {
    expect(parseToolListFromCLI([])).toEqual([]);
    expect(parseToolListFromCLI([''])).toEqual([]);
  });

  it('handles wildcard', () => {
    expect(parseToolListFromCLI(['*'])).toEqual(['*']);
  });

  it('handles MCP tool names with underscores', () => {
    expect(parseToolListFromCLI(['mcp__server__tool, Read'])).toEqual([
      'mcp__server__tool',
      'Read',
    ]);
  });
});

// 【補足】`string | string[]`（YAML で "Read, Write" とも [Read, Write] とも書ける）を統一的に扱う。
// 未指定（undefined/null）や不正な型・空配列は null を返し、「既定値をどうするか」は呼び出し側に任せる。
describe('parseToolListString', () => {
  it('returns null for undefined', () => {
    expect(parseToolListString(undefined)).toBeNull();
  });

  it('returns null for null', () => {
    expect(parseToolListString(null)).toBeNull();
  });

  it('handles string input', () => {
    expect(parseToolListString('Read, Write')).toEqual(['Read', 'Write']);
  });

  it('handles string array input', () => {
    expect(parseToolListString(['Read', 'Write'])).toEqual(['Read', 'Write']);
  });

  it('handles wildcard string', () => {
    expect(parseToolListString('*')).toEqual(['*']);
  });

  it('handles wildcard with whitespace', () => {
    expect(parseToolListString('  *  ')).toEqual(['*']);
  });

  it('filters non-string array items', () => {
    expect(parseToolListString([123, 'Read', null, 'Write'])).toEqual([
      'Read',
      'Write',
    ]);
  });

  it('returns null for empty array', () => {
    expect(parseToolListString([])).toBeNull();
  });

  it('returns null for non-string/non-array types', () => {
    expect(parseToolListString(123)).toBeNull();
    expect(parseToolListString(true)).toBeNull();
    expect(parseToolListString({})).toBeNull();
  });

  it('handles YAML array with comma-separated items', () => {
    expect(parseToolListString(['Read, Write', 'Edit'])).toEqual([
      'Read',
      'Write',
      'Edit',
    ]);
  });
});

// 【補足】エージェント定義の tools。未指定なら undefined ＝「親のツールをすべて継承する」という意味になる。
// 次の parseSlashCommandToolsFromFrontmatter（未指定 → [] ＝ツールなし）と既定値の意味が逆な点に注意。
describe('parseAgentToolsFromFrontmatter', () => {
  it('returns undefined for undefined (inherit all tools)', () => {
    expect(parseAgentToolsFromFrontmatter(undefined)).toBeUndefined();
  });

  it('returns undefined for null', () => {
    expect(parseAgentToolsFromFrontmatter(null)).toBeUndefined();
  });

  it('parses string tools', () => {
    expect(parseAgentToolsFromFrontmatter('Read, Write')).toEqual([
      'Read',
      'Write',
    ]);
  });

  it('parses array tools', () => {
    expect(parseAgentToolsFromFrontmatter(['Read', 'Write'])).toEqual([
      'Read',
      'Write',
    ]);
  });
});

// 【補足】スキル／スラッシュコマンド定義の allowed-tools / tools。未指定なら空配列（追加で許可するツールなし）。
describe('parseSlashCommandToolsFromFrontmatter', () => {
  it('returns empty array for undefined (no tools)', () => {
    expect(parseSlashCommandToolsFromFrontmatter(undefined)).toEqual([]);
  });

  it('returns empty array for null', () => {
    expect(parseSlashCommandToolsFromFrontmatter(null)).toEqual([]);
  });

  it('parses string tools', () => {
    expect(parseSlashCommandToolsFromFrontmatter('Read, Write')).toEqual([
      'Read',
      'Write',
    ]);
  });

  it('parses array tools', () => {
    expect(parseSlashCommandToolsFromFrontmatter(['Read', 'Write'])).toEqual([
      'Read',
      'Write',
    ]);
  });
});

// 【補足】effort（モデルの推論にかける労力）の解析。'low' 〜 'max' の名前付きレベル（大文字小文字を区別しない、
// 'off'/'disabled' は 'none' の別名）か、正の整数（thinkingBudget＝思考に使うトークン数として直接使う）を受け付ける。
// 0 以下・小数・不正な文字列・その他の型は undefined（＝指定なし扱い）。
describe('parseEffortValue', () => {
  it('returns undefined for undefined', () => {
    expect(parseEffortValue(undefined)).toBeUndefined();
  });

  it('returns undefined for null', () => {
    expect(parseEffortValue(null)).toBeUndefined();
  });

  it('parses named levels', () => {
    expect(parseEffortValue('low')).toBe('low');
    expect(parseEffortValue('medium')).toBe('medium');
    expect(parseEffortValue('high')).toBe('high');
    expect(parseEffortValue('max')).toBe('max');
  });

  it('parses named levels case-insensitively', () => {
    expect(parseEffortValue('Low')).toBe('low');
    expect(parseEffortValue('HIGH')).toBe('high');
    expect(parseEffortValue('  Max  ')).toBe('max');
  });

  it('parses the none level and aliases', () => {
    expect(parseEffortValue('none')).toBe('none');
    expect(parseEffortValue('NONE')).toBe('none');
    expect(parseEffortValue('off')).toBe('none');
    expect(parseEffortValue('disabled')).toBe('none');
    expect(parseEffortValue('  Off  ')).toBe('none');
  });

  it('parses numeric values', () => {
    expect(parseEffortValue(3)).toBe(3);
    expect(parseEffortValue(1024)).toBe(1024);
  });

  it('parses numeric strings', () => {
    expect(parseEffortValue('3')).toBe(3);
    expect(parseEffortValue('1024')).toBe(1024);
  });

  it('rejects non-positive or non-integer numbers', () => {
    expect(parseEffortValue(0)).toBeUndefined();
    expect(parseEffortValue(-1)).toBeUndefined();
    expect(parseEffortValue(1.5)).toBeUndefined();
  });

  it('rejects invalid strings', () => {
    expect(parseEffortValue('invalid')).toBeUndefined();
    expect(parseEffortValue('')).toBeUndefined();
    expect(parseEffortValue('1.5')).toBeUndefined();
  });

  it('rejects other types', () => {
    expect(parseEffortValue(true)).toBeUndefined();
    expect(parseEffortValue([])).toBeUndefined();
    expect(parseEffortValue({})).toBeUndefined();
  });
});

// 【補足】正の整数のフィールド（例: 最大ターン数など）を、YAML で文字列 "10" と書かれても受け付けて数値化する。
describe('parsePositiveIntFromFrontmatter', () => {
  it('returns undefined for undefined/null', () => {
    expect(parsePositiveIntFromFrontmatter(undefined)).toBeUndefined();
    expect(parsePositiveIntFromFrontmatter(null)).toBeUndefined();
  });

  it('parses positive integers', () => {
    expect(parsePositiveIntFromFrontmatter(1)).toBe(1);
    expect(parsePositiveIntFromFrontmatter(100)).toBe(100);
  });

  it('parses string numbers', () => {
    expect(parsePositiveIntFromFrontmatter('5')).toBe(5);
    expect(parsePositiveIntFromFrontmatter(' 10 ')).toBe(10);
  });

  it('rejects non-positive or non-integer values', () => {
    expect(parsePositiveIntFromFrontmatter(0)).toBeUndefined();
    expect(parsePositiveIntFromFrontmatter(-1)).toBeUndefined();
    expect(parsePositiveIntFromFrontmatter(1.5)).toBeUndefined();
    expect(parsePositiveIntFromFrontmatter('0')).toBeUndefined();
    expect(parsePositiveIntFromFrontmatter('-3')).toBeUndefined();
  });

  it('rejects other types', () => {
    expect(parsePositiveIntFromFrontmatter(true)).toBeUndefined();
    expect(parsePositiveIntFromFrontmatter([])).toBeUndefined();
  });
});

// 【補足】description は文字列のはずだが、YAML では `description: 123` や `description: true` が
// 数値・真偽値として解釈されてしまう。それらを文字列に変換して受け入れ、オブジェクト・配列・空文字は null にする。
describe('coerceDescriptionToString', () => {
  it('returns null for undefined/null', () => {
    expect(coerceDescriptionToString(undefined)).toBeNull();
    expect(coerceDescriptionToString(null)).toBeNull();
  });

  it('returns string as-is (trimmed)', () => {
    expect(coerceDescriptionToString('hello')).toBe('hello');
    expect(coerceDescriptionToString('  hello  ')).toBe('hello');
  });

  it('returns null for empty string', () => {
    expect(coerceDescriptionToString('')).toBeNull();
    expect(coerceDescriptionToString('   ')).toBeNull();
  });

  it('coerces numbers', () => {
    expect(coerceDescriptionToString(42)).toBe('42');
    expect(coerceDescriptionToString(0)).toBe('0');
  });

  it('coerces booleans', () => {
    expect(coerceDescriptionToString(true)).toBe('true');
    expect(coerceDescriptionToString(false)).toBe('false');
  });

  it('returns null for objects/arrays', () => {
    expect(coerceDescriptionToString({})).toBeNull();
    expect(coerceDescriptionToString([])).toBeNull();
  });
});

// 【補足】厳格な真偽値解析。true または文字列 "true"（大文字小文字・前後空白は無視）だけが true で、
// "yes" や 1 なども含めそれ以外はすべて false（誤って機能が有効になるのを防ぐ安全側の設計）。
describe('parseBooleanFrontmatter', () => {
  it('returns true for true', () => {
    expect(parseBooleanFrontmatter(true)).toBe(true);
  });

  it('returns true for "true" string', () => {
    expect(parseBooleanFrontmatter('true')).toBe(true);
    expect(parseBooleanFrontmatter('True')).toBe(true);
    expect(parseBooleanFrontmatter('TRUE')).toBe(true);
    expect(parseBooleanFrontmatter('  true  ')).toBe(true);
  });

  it('returns false for everything else', () => {
    expect(parseBooleanFrontmatter(false)).toBe(false);
    expect(parseBooleanFrontmatter('false')).toBe(false);
    expect(parseBooleanFrontmatter('yes')).toBe(false);
    expect(parseBooleanFrontmatter(1)).toBe(false);
    expect(parseBooleanFrontmatter(null)).toBe(false);
    expect(parseBooleanFrontmatter(undefined)).toBe(false);
  });
});

// 【補足】名前付き effort レベルを thinkingBudget（思考トークン数）へ変換する対応表の検証。
// none=0, low=1024, medium=8192, high=24576, xhigh=49152, max=65536。数値はそのまま通す。
describe('effortToThinkingBudget', () => {
  it('returns undefined for undefined', () => {
    expect(effortToThinkingBudget(undefined)).toBeUndefined();
  });

  it('maps named levels', () => {
    expect(effortToThinkingBudget('none')).toBe(0);
    expect(effortToThinkingBudget('low')).toBe(1024);
    expect(effortToThinkingBudget('medium')).toBe(8192);
    expect(effortToThinkingBudget('high')).toBe(24576);
    expect(effortToThinkingBudget('xhigh')).toBe(49152);
    expect(effortToThinkingBudget('max')).toBe(65536);
  });

  it('passes through numeric values', () => {
    expect(effortToThinkingBudget(3)).toBe(3);
    expect(effortToThinkingBudget(4096)).toBe(4096);
  });
});

// 【補足】エージェント実行時の最終的な推論設定（thinkingBudget と reasoningEffort の組）を決める。
// 第 1 引数はフロントマターの effort、第 2 引数は settings / modelConfig で設定された thinkingBudget。
// ルール:
//   1. 設定側の thinkingBudget があればそれを優先し、effort は budget から逆算する（両者を矛盾させない＝atomically）
//      例: 'low' + 16384 → budget 16384、effort 'high'
//   2. なければフロントマターの effort から budget を求める（数値 effort は budget として使い、レベルを逆算）
//   3. どちらもなければ undefined
//   4. 負の budget（-1 など、プロバイダー側で「動的に思考量を決める」ことを表す特別値＝sentinel）は
//      'none' と誤ってラベル付けせず、reasoningEffort を付けない
describe('resolveAgentReasoning', () => {
  it('preserves a named frontmatter effort', () => {
    expect(resolveAgentReasoning('low', undefined)).toEqual({
      thinkingBudget: 1024,
      reasoningEffort: 'low',
    });
  });

  it('maps a numeric frontmatter effort to the server effort level', () => {
    expect(resolveAgentReasoning(2056, undefined)).toEqual({
      thinkingBudget: 2056,
      reasoningEffort: 'medium',
    });
  });

  it('lets configured thinking budget override frontmatter effort atomically', () => {
    expect(resolveAgentReasoning('low', 16384)).toEqual({
      thinkingBudget: 16384,
      reasoningEffort: 'high',
    });
  });

  it('supports settings-only thinking budget', () => {
    expect(resolveAgentReasoning(undefined, 49152)).toEqual({
      thinkingBudget: 49152,
      reasoningEffort: 'xhigh',
    });
  });

  it('returns undefined when neither source is configured', () => {
    expect(resolveAgentReasoning(undefined, undefined)).toBeUndefined();
  });

  it('preserves a negative dynamic-thinking sentinel without labeling it none', () => {
    expect(resolveAgentReasoning('low', -1)).toEqual({ thinkingBudget: -1 });
  });
});
