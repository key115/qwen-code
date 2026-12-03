/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  countOccurrences,
  findLineBasedMatchOffsets,
  maybeAugmentOldStringForDeletion,
  normalizeEditStrings,
} from './editHelper.js';

// 【補足】このファイルの役割: editHelper.ts の単体テスト。Edit ツール（packages/core/src/tools/edit.ts）は
// LLM が指定した old_string をファイル中で探して new_string に置換するが、LLM の出力はファイルと
// 微妙に食い違うことが多い（スマートクォート、ダッシュの種類、ノーブレークスペース、行末空白、
// 日本語・中国語などが `你` のような Unicode エスケープで書かれているか否か、など）。
// normalizeEditStrings はこの食い違いを吸収し、ファイル上の実際の文字列（canonical slice）を oldString として、
// ファイルの表記に合わせた newString を返す。見つからなければ元の文字列をそのまま返す（＝通常の「不一致」）。
// テストの主な観点:
// 1. Unicode エスケープの回復: 表記を揃える一方、曖昧・危険なケース（エスケープの途中、バックスラッシュとの融合、
//    上限を超える長さ）では回復しない
// 2. 記号の正規化（クォート・ダッシュ・空白）と行単位のあいまい一致
// 3. 一致範囲を勝手に広げない（後続の空行を食わない）、行末空白は newString 側で保持する
// 4. findLineBasedMatchOffsets / countOccurrences / maybeAugmentOldStringForDeletion の補助関数
describe('normalizeEditStrings', () => {
  const file = `const one = 1;
const two = 2;
`;

  // 【補足】完全一致する場合は何も変えない（newString の先頭空白なども保持）。
  it('returns literal matches unchanged', () => {
    const result = normalizeEditStrings(
      file,
      'const two = 2;',
      '  const two = 42;',
    );
    expect(result).toEqual({
      oldString: 'const two = 2;',
      newString: '  const two = 42;',
    });
  });

  // 【補足】Unicode エスケープの回復: ファイルが「你好」なのに LLM が `\u4f60\u597d` と書いた（またはその逆）
  // 場合に、ファイル側の表記で一致させ、newString もファイルと同じ表記に変換する。
  // String.raw`...` はバックスラッシュをエスケープとして解釈しない生の文字列（`你` が 6 文字のまま）。
  describe('Unicode escape recovery', () => {
    // 【補足】各行は [ファイルの内容, LLM の old, LLM の new, 期待される newString]。
    // 大文字の 16 進表記や、サロゲートペア（絵文字 😀 = 😀）でも表記が揃うことを確認する。
    it.each([
      ['你好', String.raw`\u4f60\u597d`, String.raw`\u518d\u89c1`, '再见'],
      [String.raw`\u4f60\u597d`, '你好', '再见', String.raw`\u518d\u89c1`],
      [String.raw`\u4F60\u597D`, '你好', '你们', String.raw`\u4F60\u4EEC`],
      ['😀', String.raw`\ud83d\ude00`, String.raw`\ud83d\ude01`, '😁'],
      [String.raw`\ud83d\ude00`, '😀', '😁', String.raw`\ud83d\ude01`],
    ])('preserves the representation in %j', (disk, old, next, expected) => {
      expect(normalizeEditStrings(disk, old, next)).toEqual({
        oldString: disk,
        newString: expected,
      });
    });

    // 【補足】ファイルに両方の表記があり old がそのまま完全一致するなら、回復処理を行わず入力どおりにする。
    it.each(['你好', String.raw`\u4f60\u597d`])(
      'keeps an exact %j match and replacement unchanged',
      (old) => {
        const next = String.raw`\u518d\u89c1`;
        expect(
          normalizeEditStrings(`你好\n${String.raw`\u4f60\u597d`}`, old, next),
        ).toEqual({ oldString: old, newString: next });
      },
    );

    // 【補足】回復してはいけないケースの一覧（[ファイル, old]）。例:
    // - 大文字/小文字違いの候補が複数あり曖昧、二重バックスラッシュ（`\\u4f60` は文字としての「\u4f60」）
    // - 一致がエスケープシーケンスの途中から始まる・途中で終わる（'60你'、'f60}你好' など）
    // - 不完全なエスケープ（`\u4f6`）、`\u{...}` 形式、ASCII 文字のエスケープ（`\u0061`）
    // - クォートの種類まで違う（“你好” と "\u4f60\u597d"）
    // どれも誤った位置を置換する危険があるため、入力をそのまま返して通常の不一致として扱わせる。
    it.each([
      ['你好\n' + String.raw`\u4F60\u597D`, String.raw`\u4f60\u597d`],
      [String.raw`\u4f60\u597d` + '\n' + String.raw`\u4F60\u597D`, '你好'],
      [String.raw`\u4f60好`, '你好'],
      ['你好', String.raw`\\u4f60\\u597d`],
      [String.raw`\\u4f60\\u597d`, '你好'],
      [String.raw`\u4f60\u597d` + '\n' + String.raw`\\u4f60\u597d`, '你好'],
      [String.raw`\\u4f60\u4f60\u4f60`, '你你'],
      [String.raw`\u4f60\u597d\u518d`, '你好\\'],
      [String.raw`\u4f60\u4f60`, '60你'],
      [String.raw`a\x41\u4f60\u597d`, '41你好'],
      [String.raw`a\x41\u4f60\u597d`, '1你好'],
      [String.raw`a\u{4f60}\u4f60\u597d`, 'f60}你好'],
      [String.raw`x\u{1F600}\u4f60`, '1F600}你'],
      [String.raw`a\u{4f60}\u4f60\u597d`, '}你好'],
      ['你好\\\\', String.raw`\u4f60\u597d` + '\\'],
      ['你好', String.raw`\u4f6\u597d`],
      ['你好', String.raw`\u{4f60}\u{597d}`],
      ['a\n', String.raw`\u0061\u000a`],
      ['label = “你好”;', String.raw`label = "\u4f60\u597d";`],
    ])('leaves unsupported or ambiguous %j matches unchanged', (disk, old) => {
      expect(normalizeEditStrings(disk, old, 'replacement')).toEqual({
        oldString: old,
        newString: 'replacement',
      });
    });

    // 【補足】回復後の oldString がファイル中に複数回出現する場合でも、その oldString を返すことで
    // 呼び出し側（edit.ts）が出現件数を数え、「複数一致」として正しく扱えることを確認する。
    it('keeps identical recovered occurrences visible to the caller', () => {
      const result = normalizeEditStrings(
        '你好\n你好',
        String.raw`\u4f60\u597d`,
        String.raw`\u518d\u89c1`,
      );
      expect(result).toEqual({ oldString: '你好', newString: '再见' });
      expect(countOccurrences('你好\n你好', result.oldString)).toBe(2);
    });

    // 【補足】偶数個のバックスラッシュ（`C:\\` のようなパス）が完結した後のエスケープは正しく回復できる。
    // 偶数個なら直後の `\u` を打ち消さないため。
    it.each([2, 4, 10])(
      'recovers text after a completed run of %i backslashes',
      (length) => {
        const prefix = 'C:' + '\\'.repeat(length);
        expect(
          normalizeEditStrings(
            prefix + String.raw`share\u4f60\u597d`,
            'share你好',
            'client你好',
          ),
        ).toEqual({
          oldString: String.raw`share\u4f60\u597d`,
          newString: String.raw`client\u4f60\u597d`,
        });
      },
    );

    // 【補足】`\n` や `\x` など別のエスケープの直後・直前の位置で回復しようとすると、エスケープを分断してしまう。
    // そうした位置では回復を拒否することを、さまざまなエスケープ文字について確認する。
    it.each([
      'n',
      't',
      'r',
      'b',
      'f',
      'v',
      '0',
      '"',
      "'",
      '/',
      '\\',
      'x',
      's',
      'd',
      'w',
      'q',
    ])('refuses recovery inside a backslash-%s escape', (escape) => {
      for (const [disk, old] of [
        [`a\\${escape}${String.raw`\u4f60\u597d`}`, `${escape}你好`],
        [`${String.raw`\u4f60\u597d`}\\${escape}`, '你好\\'],
      ]) {
        expect(normalizeEditStrings(disk, old, 'X')).toEqual({
          oldString: old,
          newString: 'X',
        });
      }
    });

    // 【補足】newString 末尾のバックスラッシュや、newString 中の非 ASCII 文字をエスケープ化した結果が、
    // 置換後にファイル側の後続文字（`"`、`\n`、英字など）とくっついて別のエスケープに化ける（escape fusion）
    // 危険がある場合は、回復を拒否して入力のまま返す。
    it.each([
      [String.raw`p = "\u4f60\u597d";`, '你好', 'C:\\路径'],
      [String.raw`{"a": "\u4f60\u597d\n"}`, '你好', 'X\\'],
      [String.raw`\u4f60\u597d`, '你', 'C:\\'],
      [String.raw`\u4f60;\u4f60\n`, '你', 'X\\'],
      [String.raw`{"a": "\u4f60"}`, '你', 'C:\\'],
      [String.raw`x = \u4f60north;`, '你', 'X\\'],
      [String.raw`\u4f60test`, '你', 'X\\'],
      ['你north', String.raw`\u4f60`, 'X\\'],
    ])('refuses replacement escape fusion in %j', (disk, old, next) => {
      expect(normalizeEditStrings(disk, old, next)).toEqual({
        oldString: old,
        newString: next,
      });
    });

    // 【補足】一方、newString 内でバックスラッシュの対応が取れている（`\\` や既存の `\n`、`\u0022`、`$&`）場合は
    // 安全なので、それらを崩さずに非 ASCII 文字だけをエスケープ表記に変換する。
    // `$&` は String.replace で特別な意味を持つ置換パターンだが、ここでは文字どおりに保持されることも確認している。
    it.each([
      [String.raw`C:\\路径`, String.raw`C:\\\u8def\u5f84`],
      [String.raw`X\\`, String.raw`X\\`],
      [String.raw`\n\t\u0022 $&`, String.raw`\n\t\u0022 $&`],
    ])('preserves balanced replacement escapes in %j', (next, expected) => {
      const disk = String.raw`\u4f60\u597d\n`;
      expect(normalizeEditStrings(disk, '你好', next)).toEqual({
        oldString: String.raw`\u4f60\u597d`,
        newString: expected,
      });
    });

    // 【補足】回復した一致範囲の前に完全なエスケープトークン（`\s`、`\x41`、`\u{4f60}`）があっても、
    // トークンを丸ごと含めて正しく一致・置換できることを確認する。
    it.each([
      [String.raw`\s`, String.raw`\d`],
      [String.raw`\x41`, String.raw`\x42`],
      [String.raw`\u{4f60}`, String.raw`\u{597d}`],
    ])('preserves complete %j tokens in recovered slices', (before, after) => {
      const disk = before + String.raw`\u4f60\u597d`;
      expect(
        normalizeEditStrings(disk, before + '你好', after + '再见'),
      ).toEqual({
        oldString: disk,
        newString: after + String.raw`\u518d\u89c1`,
      });
    });

    it('allows a trailing replacement backslash at end of file', () => {
      const disk = String.raw`\u4f60`;
      expect(normalizeEditStrings(disk, '你', 'X\\')).toEqual({
        oldString: disk,
        newString: 'X\\',
      });
    });

    it('preserves other escapes and regex characters in recovered text', () => {
      const disk = 'label = "你好"; // [a-z]+ ($&)';
      const old = String.raw`label = "\u4f60\u597d"; // [a-z]+ ($&)`;
      const next = String.raw`label = "\u518d\u89c1"; // \\u4f60 \n \t \u0022 $&`;
      expect(normalizeEditStrings(disk, old, next)).toEqual({
        oldString: disk,
        newString: String.raw`label = "再见"; // \\u4f60 \n \t \u0022 $&`,
      });
    });

    // 【補足】対になっていないサロゲート（`\ud800` 単独）は有効な文字ではないので、デコードしない。
    it('does not decode an unpaired surrogate in replacement text', () => {
      expect(
        normalizeEditStrings(
          '你好',
          String.raw`\u4f60\u597d`,
          String.raw`\ud800`,
        ),
      ).toEqual({ oldString: '你好', newString: String.raw`\ud800` });
    });

    // 【補足】回復処理には計算量の上限（予算）がある。デコード後 256 コード単位までは回復し、
    // 257 以上は回復しない。巨大な入力で正規表現や探索が遅くなりすぎるのを防ぐため。
    // 以下の 3 テストも同様に、上限を超えた入力が「通常の不一致」または「通常の完全一致」として扱われることを確認する。
    it.each([256, 257])(
      'bounds recovery at %i decoded code units',
      (length) => {
        const old = '你'.repeat(length);
        const disk = String.raw`\u4f60`.repeat(length);

        expect(normalizeEditStrings(disk, old, '好')).toEqual(
          length === 256
            ? { oldString: disk, newString: String.raw`\u597d` }
            : { oldString: old, newString: '好' },
        );
      },
    );

    it('keeps large escaped arguments outside the recovery budget', () => {
      const old = String.raw`\u4f60`.repeat(4_000);

      expect(normalizeEditStrings('你'.repeat(4_000), old, '好')).toEqual({
        oldString: old,
        newString: '好',
      });
    });

    it('returns a normal miss for an engine-sized Unicode needle', () => {
      const old = '你'.repeat(64_000) + '好';
      expect(normalizeEditStrings(String.raw`\u4f60`, old, 'new')).toEqual({
        oldString: old,
        newString: 'new',
      });
    });

    it('preserves exact matching above the recovery budget', () => {
      const old = '你'.repeat(4_000);
      expect(normalizeEditStrings(old, old, '好')).toEqual({
        oldString: old,
        newString: '好',
      });
    });
  });

  // 【補足】ここからは記号の正規化。LLM が出力しがちな曲がった引用符（‘ ’）・en ダッシュ（\u2013）・
  // ノーブレークスペース（\u00a0）をファイル側の ASCII 文字と同一視して一致させる。
  // ただし newString は LLM の指定どおりに保持する（勝手に書き換えない）。
  it('normalizes smart quotes to match on-disk text', () => {
    const result = normalizeEditStrings(
      "const greeting = 'Don't';\n",
      'const greeting = ‘Don’t’;',
      'const greeting = "Hello";',
    );
    expect(result).toEqual({
      oldString: "const greeting = 'Don't';",
      newString: 'const greeting = "Hello";',
    });
  });

  it('falls back to original strings when no match is found', () => {
    const result = normalizeEditStrings(file, 'missing text', 'replacement');
    expect(result).toEqual({
      oldString: 'missing text',
      newString: 'replacement',
    });
  });

  it('matches unicode dash variants and preserves newString', () => {
    const result = normalizeEditStrings(
      'const range = "1-2";\n',
      'const range = "1\u20132";',
      'const range = "3\u20135";   ',
    );
    expect(result).toEqual({
      oldString: 'const range = "1-2";',
      newString: 'const range = "3\u20135";   ',
    });
  });

  it('treats non-breaking spaces as regular spaces', () => {
    const result = normalizeEditStrings(
      'const label = "hello world";\n',
      'const label = "hello\u00a0world";',
      'const label = "hi\u00a0world";',
    );
    expect(result).toEqual({
      oldString: 'const label = "hello world";',
      newString: 'const label = "hi\u00a0world";',
    });
  });

  // 【補足】ファイル末尾に改行がないのに old/new が改行付きで指定された場合、行単位一致（lineBasedMatch: true）
  // として扱い、newString 側の末尾改行も取り除いて整合させる（置換後に余計な改行が増えないように）。
  it('drops trailing newline from new content when the file lacks it', () => {
    const result = normalizeEditStrings(
      'console.log("hi")',
      'console.log("hi")\n',
      'console.log("bye")\n',
    );
    expect(result).toEqual({
      oldString: 'console.log("hi")',
      newString: 'console.log("bye")',
      lineBasedMatch: true,
    });
  });

  // 【補足】あいまい一致（行末空白の差を無視）した場合でも、一致範囲（canonical: ファイル上の実際の切り出し）を
  // 後続の空行や空白だけの行まで広げないことを確認する。広げてしまうと、削除・置換で無関係な空行まで消えてしまう。
  // 各ケースはオブジェクトで定義し、テスト名の $name にその name が埋め込まれる。
  // 完全一致できる場合（'preserving a literal match ...'）は lineBasedMatch が付かない。
  it.each([
    {
      name: 'deleting a fuzzy line before a blank line',
      content: 'before\nremove-me \n\nafter\n',
      oldString: 'remove-me\n',
      newString: '',
      canonical: 'remove-me \n',
      lineBasedMatch: true,
    },
    {
      name: 'replacing a fuzzy line before a blank line',
      content: 'before\nremove-me \n\nafter\n',
      oldString: 'remove-me\n',
      newString: 'replacement\n',
      canonical: 'remove-me \n',
      lineBasedMatch: true,
    },
    {
      name: 'matching a multiline string before a blank line',
      content: 'before\nconst value = `first \nsecond`;\n\nafter\n',
      oldString: 'const value = `first\nsecond`;\n',
      newString: 'const value = `replacement`;\n',
      canonical: 'const value = `first \nsecond`;\n',
      lineBasedMatch: true,
    },
    {
      name: 'consuming only the requested multiple newlines',
      content: 'before\nremove-me \n\n\nafter\n',
      oldString: 'remove-me\n\n',
      newString: '',
      canonical: 'remove-me \n\n',
      lineBasedMatch: true,
    },
    {
      name: 'preserving a following whitespace-only line',
      content: 'before\nremove-me \n \nafter\n',
      oldString: 'remove-me\n',
      newString: '',
      canonical: 'remove-me \n',
      lineBasedMatch: true,
    },
    {
      name: 'matching a fuzzy line at EOF with a newline',
      content: 'before\nremove-me \n',
      oldString: 'remove-me\n',
      newString: '',
      canonical: 'remove-me \n',
      lineBasedMatch: true,
    },
    {
      name: 'preserving a literal match before a blank line',
      content: 'before\nremove-me\n\nafter\n',
      oldString: 'remove-me\n',
      newString: '',
      canonical: 'remove-me\n',
      lineBasedMatch: false,
    },
    {
      name: 'matching without a requested final newline',
      content: 'before\nremove-me \n\nafter\n',
      oldString: 'remove-me  ',
      newString: '',
      canonical: 'remove-me ',
      lineBasedMatch: true,
    },
  ])('does not extend the matched slice when $name', (testCase) => {
    expect(
      normalizeEditStrings(
        testCase.content,
        testCase.oldString,
        testCase.newString,
      ),
    ).toEqual({
      oldString: testCase.canonical,
      newString: testCase.newString,
      ...(testCase.lineBasedMatch ? { lineBasedMatch: true } : {}),
    });
  });

  // 【補足】ファイル末尾（EOF）で改行なしの行にあいまい一致した場合、newString の末尾改行を落とす調整が維持されること。
  it('keeps the fuzzy EOF fallback newline adjustment', () => {
    expect(
      normalizeEditStrings(
        'before\nremove-me ',
        'remove-me\n',
        'replacement\n',
      ),
    ).toEqual({
      oldString: 'remove-me ',
      newString: 'replacement',
      lineBasedMatch: true,
    });
  });

  // 【補足】あいまい一致した行が複数あるとき、返した oldString で countOccurrences が 2 件と数えられ、
  // findLineBasedMatchOffsets がそれぞれの行頭位置（0 と 4）を返すこと。edit.ts が「一意でない」ことを検出できるようにするため。
  it('keeps repeated fuzzy lines visible to occurrence counting', () => {
    const content = 'a \n\na \nb\n';
    const normalized = normalizeEditStrings(content, 'a\n', 'replacement\n');

    expect(normalized).toEqual({
      oldString: 'a \n',
      newString: 'replacement\n',
      lineBasedMatch: true,
    });
    expect(countOccurrences(content, normalized.oldString)).toBe(2);
    expect(findLineBasedMatchOffsets(content, normalized.oldString)).toEqual([
      0, 4,
    ]);
  });

  // Tests for issue #1618: Preserve trailing whitespace in newString
  // （issue #1618 のテスト: newString の行末空白を保持する）
  // 【補足】oldString の一致はあいまいに行っても、newString の行末空白（タブ・スペース）は LLM が意図して
  // 書いたものとして削らない。以前は削っていたため、意図的な行末空白の追加ができなかった。
  describe('trailing whitespace preservation in newString', () => {
    it('preserves trailing whitespace when intentionally adding to end of line', () => {
      // Test with tab
      // （タブで確認）
      const result1 = normalizeEditStrings(
        'value = 1;\n',
        'value = 1;\n',
        'value = 1;\t\n',
      );
      expect(result1.newString).toBe('value = 1;\t\n');

      // Test with spaces (same behavior, just different whitespace char)
      // （スペースで確認。空白文字の種類が違うだけで挙動は同じ）
      const result2 = normalizeEditStrings('text\n', 'text\n', 'text   \n');
      expect(result2.newString).toBe('text   \n');
    });

    it('preserves newString trailing whitespace even when oldString is fuzzy matched', () => {
      const result = normalizeEditStrings(
        'value = 1;\n', // File has no trailing spaces （ファイルには行末空白がない）
        'value = 1;   \n', // LLM copied with extra spaces (will be fuzzy matched) （LLM が余分な空白付きで写した。あいまい一致になる）
        'value = 2;   \n', // LLM replacement also has spaces （LLM の置換後文字列にも空白がある）
      );
      expect(result).toEqual({
        oldString: 'value = 1;\n', // Canonical from file （ファイル上の実際の文字列）
        newString: 'value = 2;   \n', // Preserved as LLM intended （LLM の意図どおり保持）
        lineBasedMatch: true,
      });
    });

    it('preserves trailing whitespace in multi-line template literals', () => {
      const file = 'const s = "";\n';
      const result = normalizeEditStrings(
        file,
        'const s = "";',
        'const s = `line1  \nline2`;', // Trailing spaces after line1 are significant （テンプレートリテラル内なので line1 の後の空白には意味がある）
      );
      expect(result.newString).toBe('const s = `line1  \nline2`;');
    });

    // 【補足】ファイルが存在しない（currentContent が null）＝新規作成のときも newString はそのまま。
    it('preserves trailing whitespace when creating new file', () => {
      const result = normalizeEditStrings(
        null,
        '',
        'content with trailing tab\t\n',
      );
      expect(result).toEqual({
        oldString: '',
        newString: 'content with trailing tab\t\n',
      });
    });

    it('still supports fuzzy matching after trailing whitespace was added in previous edit', () => {
      // Round 1: Add trailing spaces to a line
      // （1 回目: ある行に行末空白を追加する）
      let fileContent = 'value = 1;\n';
      const round1 = normalizeEditStrings(
        fileContent,
        'value = 1;\n',
        'value = 1;   \n', // Adding trailing spaces （行末空白を追加）
      );
      expect(round1.newString).toBe('value = 1;   \n');

      // Simulate the edit being applied
      // （編集が適用されたことを模擬する）
      fileContent = fileContent.replace(round1.oldString, round1.newString);
      expect(fileContent).toBe('value = 1;   \n'); // File now has trailing spaces （ファイルに行末空白が入った）

      // Round 2: LLM tries to edit again, but its oldString doesn't have trailing spaces
      // (because LLM context may not preserve exact whitespace)
      // （2 回目: LLM が再度編集しようとするが、その oldString には行末空白がない
      // （LLM のコンテキストは空白を正確に保持しないことがあるため））
      const round2 = normalizeEditStrings(
        fileContent,
        'value = 1;\n', // LLM thinks there's no trailing spaces （LLM は行末空白がないと思っている）
        'value = 2;\n',
      );
      // Fuzzy matching should still find the line and return canonical slice WITH trailing spaces
      // （あいまい一致によりその行を見つけ、行末空白「込み」のファイル上の文字列を返すはず）
      expect(round2.oldString).toBe('value = 1;   \n');
      expect(round2.newString).toBe('value = 2;\n');
    });
  });
});

// 【補足】findLineBasedMatchOffsets(本文, canonical) は、canonical が「行頭から始まる」位置だけを
// 重ならないように集めて返す。行の途中にある一致（' a ' の中の 'a '）は除外される。空文字なら [] を返す。
describe('findLineBasedMatchOffsets', () => {
  it.each([
    [' a \na \n', 'a \n', [4]],
    ['a extra\na \n', 'a ', [8]],
    [' a \na ', 'a ', [4]],
    [' a\na\na', 'a\na', [3]],
    ['x\n\n\n', '\n\n', [2]],
    ['abc', '', []],
  ])(
    'keeps whole-line canonical matches in %j',
    (source, canonical, expected) => {
      expect(findLineBasedMatchOffsets(source, canonical)).toEqual(expected);
    },
  );
});

// 【補足】countOccurrences は重ならない出現回数を数える（'aaaa' 中の 'aa' は 3 ではなく 2）。空文字は 0 件。
describe('countOccurrences', () => {
  it('returns zero when substring empty or missing', () => {
    expect(countOccurrences('abc', '')).toBe(0);
    expect(countOccurrences('abc', 'z')).toBe(0);
  });

  it('counts non-overlapping occurrences', () => {
    expect(countOccurrences('aaaa', 'aa')).toBe(2);
  });
});

// 【補足】maybeAugmentOldStringForDeletion は、行を削除する（newString が空）とき、oldString の直後の改行も
// 一緒に消せるよう oldString に '\n' を付け足す。付け足さないと削除後に空行が残ってしまう。
// 削除でない場合・ファイルに「改行付き」の形がない場合・すでに改行で終わる場合は何もしない。
describe('maybeAugmentOldStringForDeletion', () => {
  const file = 'console.log("hi")\nconsole.log("bye")\n';

  it('appends newline when deleting text followed by newline', () => {
    expect(
      maybeAugmentOldStringForDeletion(file, 'console.log("hi")', ''),
    ).toBe('console.log("hi")\n');
  });

  it('leaves strings untouched when not deleting', () => {
    expect(
      maybeAugmentOldStringForDeletion(
        file,
        'console.log("hi")',
        'replacement',
      ),
    ).toBe('console.log("hi")');
  });

  it('does not append newline when file lacks the variant', () => {
    expect(
      maybeAugmentOldStringForDeletion(
        'console.log("hi")',
        'console.log("hi")',
        '',
      ),
    ).toBe('console.log("hi")');
  });

  it('no-ops when the old string already ends with a newline', () => {
    expect(
      maybeAugmentOldStringForDeletion(file, 'console.log("bye")\n', ''),
    ).toBe('console.log("bye")\n');
  });
});
