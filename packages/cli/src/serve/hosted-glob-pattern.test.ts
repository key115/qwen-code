/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { braceExpand } from 'minimatch';
import { describe, expect, it } from 'vitest';
import {
  HOSTED_GLOB_MAX_ALTERNATIVES,
  checkHostedGlobPattern,
} from './hosted-glob-pattern.js';

// 【補足】このファイルの役割: hosted-glob-pattern.ts の checkHostedGlobPattern のテスト。
// Hosted ワークスペースでモデル（LLM）が Glob ツールに渡すパターンを、展開前に
// 'ok' / 'escapes'（ワークスペース外を指しうる）/ 'too-complex'（展開候補が多すぎる・見積もれない）に
// 分類する関数で、ここが緩いと「ワークスペース外の探索」や「巨大な波括弧展開による CPU・メモリ枯渇（DoS）」を許してしまう。
// テストは 4 種類:
//   1. 通常のパターンを許可すること（誤検知しない）
//   2. 絶対パス・'..' で外へ出るパターンを拒否すること
//   3. 爆発的な展開をするパターンを「展開する前に」1 秒以内で拒否すること
//   4. 乱数で大量生成したパターンで、許可されたものは必ず上限以内に収まること（ファジング）
// minimatch の braceExpand は実際の展開結果を得るための比較対象（オラクル）として使う。

describe('checkHostedGlobPattern', () => {
  // 【補足】許可されるべきパターン。it.each は配列の各要素で同じテストを繰り返す（JUnit の @ParameterizedTest 相当）。
  // `%s` はテスト名にパラメータを埋め込む書式。ポイントになるケース:
  //   - '{1..64}' はちょうど上限 64 個なので許可、'{a..z}' は英字範囲
  //   - '{9007199254740990..9007199254740991}' は Number.MAX_SAFE_INTEGER ぎりぎりの安全な範囲
  //   - 'a/..b/*.ts' はセグメント '..b' であって '..' ではないので許可（部分一致で誤検知しない）
  //   - '[.][.]/**/*' は文字クラスで、展開・unescape しても '..' の文字列にならないので許可
  //   - '\\{a,b\\}' や 'file\\?.txt' はエスケープされたリテラル
  it.each([
    'src/*.{ts,tsx}',
    '**/*.{ts,tsx,js,jsx}',
    '{a,b}{c,d}{e,f}',
    '{1..64}',
    '{a..z}',
    '{9007199254740990..9007199254740991}',
    'x{a,{b,c{d,e}}}y',
    'a/..b/*.ts',
    '[.][.]/**/*',
    '\\{a,b\\}',
    'file\\?.txt',
  ])('admits %s', (pattern) => {
    expect(checkHostedGlobPattern(pattern)).toBe('ok');
  });

  // 【補足】ワークスペース外へ出るので 'escapes' になるべきパターン。波括弧展開の候補の一つでも
  // 絶対パスや '..' を含めば拒否する（'{/etc,/zz}' や '{.,..}' のように展開後に初めて現れるケース）。
  // '\\.\\./**/*' のように '.' をエスケープしても unescape 後は '..' になるので拒否されることも確認する。
  it.each([
    '/etc/host*',
    '../**/*',
    '{/etc,/zz}/host*',
    '{.,..}/**/*',
    '\\.\\./**/*',
    'src/{x,\\.\\.}/**/*',
  ])('refuses the escaping %s', (pattern) => {
    expect(checkHostedGlobPattern(pattern)).toBe('escapes');
  });

  // 【補足】'too-complex' になるべき「爆弾」パターン。各要素は [テスト名, パターン] の組。
  // 実際に展開してから数えると、それ自体が CPU・メモリ・スタックを食い潰すので、
  // 構造からの見積もりだけで拒否できること（＝ 1 秒未満で返ること）も合わせて検証する。
  // 主なケース: 3400 段のネスト（スタックオーバーフロー対策）、10 万要素の範囲、安全な整数を超える端点・刻み・幅、
  // '{a,b}' の 30 連結（2^30 通りの積）、64 個をちょうど 1 つ超える範囲、波括弧の不一致、
  // グループ内でシーケンスが組み立てられる '{1..{,9999}}'、1024 文字超え。
  it.each([
    ['a nesting bomb', '{a,'.repeat(3400) + 'x' + '}'.repeat(3400)],
    ['a range bomb', '{1..100000}/passwd'],
    ['an unsafe endpoint', '{9007199254740992..9007199254740992}/*'],
    ['an unsafe negative endpoint', '{-9007199254740992..-9007199254740992}/*'],
    ['a nonfinite endpoint', `{${'9'.repeat(310)}..${'9'.repeat(310)}}/*`],
    ['a nested unsafe range', '{{9007199254740992..9007199254740992},src}/*'],
    ['an unsafe step', '{1..2..9007199254740992}'],
    [
      'an unsafe span',
      '{-9007199254740991..9007199254740991..9007199254740991}',
    ],
    ['a product bomb', '{a,b}'.repeat(30)],
    ['one alternative too many', '{1..65}'],
    ['an unbalanced brace', '{a,b'],
    ['a stray closing brace', '{x},b}'],
    ['a sequence assembled inside a group', '{1..{,9999}}'],
    ['an overlong pattern', 'x'.repeat(1025)],
    // Both endpoints overflow Number, so the span is NaN and the bound would
    // fail open; the bare shape dedupes, the composite one does not.
    // 両端が Number の範囲をあふれる（Infinity になる）ため幅が NaN になり、上限チェックが
    // 素通り（fail open）してしまいうるケース。単独の形は重複除去されるが、波括弧グループと組み合わせた形はそうならない。
    // 【補足】実装は端点を Number.isSafeInteger で検査して Infinity（見積もり不能）を返すことで、この抜け穴を塞いでいる。
    [
      'a range whose endpoints overflow',
      '{' + '9'.repeat(400) + '..' + '9'.repeat(400) + '}',
    ],
    [
      'an overflowing range prefixed onto brace groups',
      '{' +
        '9'.repeat(309) +
        '..' +
        '9'.repeat(309) +
        '}' +
        '{a,b,c,d}'.repeat(8) +
        '/*',
    ],
  ])('refuses %s before expanding it', (_name, pattern) => {
    const started = Date.now();
    expect(checkHostedGlobPattern(pattern)).toBe('too-complex');
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('never admits a pattern that expands past the bound', () => {
    // Seeded, so a failure reproduces: any admitted pattern must expand to
    // at most the bound, or glob would search more than was checked.
    // シード固定の乱数なので、失敗しても再現できる。許可されたパターンはどれも展開結果が上限以下でなければならない。
    // そうでないと、glob はチェックで確かめた以上の範囲を検索してしまう。
    // 【補足】簡易な線形合同法（LCG）で 0〜1 の乱数を作る。Math.random はシードを指定できないため自前で実装している。
    let seed = 0x2f6e2b1;
    const random = () => {
      // imul, not float multiply: seed * 1103515245 passes 2^53, loses its low
      // bits and collapses the recurrence to a ~1k-state cycle.
      // 浮動小数点の掛け算ではなく Math.imul（32 ビット整数の掛け算）を使う。seed * 1103515245 は 2^53 を超えて
      // 下位ビットが失われ、漸化式が約 1000 状態の周期に潰れてしまうため。
      seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
      return seed / 2 ** 31;
    };
    // 【補足】波括弧・カンマ・範囲記号・エスケープなど、パーサーの境界を突きやすいトークンを
    // 1〜16 個ランダムに並べたパターンを 20000 個作る。'too-complex' と判定されたものは飛ばし、
    // 許可（'ok' / 'escapes'）されたのに実展開数が上限 64 を超えたものを oversized に集める。
    const tokens = ['{', '}', ',', 'a', 'b', '1', '..', '\\', '$', '/', '3'];
    const oversized: string[] = [];
    const generated = new Set<string>();
    for (let sample = 0; sample < 20000; sample++) {
      let pattern = '';
      const length = 1 + Math.floor(random() * 16);
      for (let index = 0; index < length; index++)
        pattern += tokens[Math.floor(random() * tokens.length)];
      generated.add(pattern);
      if (checkHostedGlobPattern(pattern) === 'too-complex') continue;
      if (braceExpand(pattern).length > HOSTED_GLOB_MAX_ALTERNATIVES)
        oversized.push(pattern);
    }
    expect(oversized).toEqual([]);
    // `oversized` is empty under the collapsed cycle too, so breadth is what
    // pins the period.
    // 乱数が潰れた周期になっていても `oversized` は空になってしまうので、生成パターンの多様さ（15000 種類超）で
    // 乱数の周期が十分長いことを確かめる（テスト自体が形だけにならないようにする検査）。
    expect(generated.size).toBeGreaterThan(15000);
  });
});
