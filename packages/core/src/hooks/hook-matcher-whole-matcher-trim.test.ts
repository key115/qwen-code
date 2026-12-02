/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';

import { matchesHookPattern } from './hook-matcher.js';

// Whole-matcher edge trimming must not eat whitespace the pattern escapes:
// a whitespace char preceded by an odd number of backslashes is part of the
// regular expression, so trimming it leaves a trailing backslash that fails
// to compile and the matcher silently never matches.
//
// 日本語
// matcher 全体の前後の余白除去（trim）では、パターンがエスケープしている空白を削ってはならない:
// 奇数個のバックスラッシュが前にある空白文字は正規表現の一部であり、それを削ると末尾にバックスラッシュが残って
// 正規表現のコンパイルに失敗し、matcher が何の警告もなく一切マッチしなくなる。
//
// 【補足】このファイルの役割: hook-matcher.ts の matchesHookPattern() のうち、matcher 全体の前後 trim
// （内部関数 trimMatcherEdges()）の境界条件に絞った回帰テスト。リスト要素単位の trim は hook-matcher.test.ts 側で扱う。
// matchesHookPattern() は hookPlanner.ts などから、フック設定の matcher がツール名等に合うかの判定に使われる。
// 注意: TS の文字列リテラル内の `\\` は実際にはバックスラッシュ 1 文字。'\\.env\\ ' の実際の値は `\.env\ `。
describe('matchesHookPattern whole-matcher trim', () => {
  // 【補足】末尾の `\ `（エスケープされた空白）は正規表現の一部として残り、"a.env " に部分一致する。
  it('keeps a trailing escaped space so `\\.env\\ ` matches "a.env "', () => {
    expect(matchesHookPattern('\\.env\\ ', 'a.env ')).toBe(true);
  });

  // 【補足】空白が残っている証拠として、対象側に空白が無ければマッチしないことを確認する。
  it('still requires the escaped space to be present in the subject', () => {
    expect(matchesHookPattern('\\.env\\ ', 'a.env')).toBe(false);
  });

  it('trims a trailing space after an even number of backslashes', () => {
    // `C:\\ ` pads an escaped backslash; the space is padding, not pattern.
    // `C:\\ ` はエスケープされたバックスラッシュの後ろに余白があるだけ。空白はパターンではなく余白。
    expect(matchesHookPattern('C:\\\\ ', 'C:\\')).toBe(true);
  });

  // 【補足】通常の前後空白は従来どおり削られ、`read_.*` が "read_file" にマッチする。
  it('still trims plain padding around the whole matcher', () => {
    expect(matchesHookPattern(' read_.* ', 'read_file')).toBe(true);
  });

  // 【補足】先頭のエスケープ空白はバックスラッシュで始まるので trimStart() の対象外になることを確認する。
  it('keeps leading escaped whitespace (starts with a backslash)', () => {
    expect(matchesHookPattern('\\ read', ' read')).toBe(true);
  });
});
