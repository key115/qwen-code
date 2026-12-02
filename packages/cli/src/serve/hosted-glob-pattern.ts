/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import { braceExpand, unescape } from 'minimatch';

// 【補足】このファイルの役割: Hosted（ホスト型）ワークスペースで、モデル（LLM）が Glob ツールに渡した
// glob パターンを「展開する前に」安価に分類するチェッカー。
//   - 'too-complex': 長すぎる / 波括弧（brace）の展開候補が多すぎる・上限を見積もれない
//   - 'escapes': 展開候補のどれかが絶対パスか '..' セグメントを含み、ワークスペース外を指しうる
//   - 'ok': 問題なし
// 呼び出し元: packages/cli/src/serve/managed-runtime-tool-executor.ts と hosted-workspace-tool-turn.ts の Glob 処理。
// 'too-complex' の時は HOSTED_GLOB_TOO_COMPLEX をエラー文としてモデルに返し、パターンの分割を促す。
// 例: `src/{a,b}/*.ts` は候補 2 個で 'ok'、`{1..100000}` は候補が 64 を超えるので 'too-complex'、
//     `../secret/*` は 'escapes'。

/** The longest Hosted glob pattern, matching the `path` argument's cap. （Hosted glob パターンの最大文字数。`path` 引数の上限に合わせている） */
export const HOSTED_GLOB_PATTERN_MAX_LENGTH = 1024;

/** glob searches every brace alternative, so their number is bounded. （glob は波括弧展開の全候補を検索するので、候補数に上限を設ける） */
export const HOSTED_GLOB_MAX_ALTERNATIVES = 64;

// brace-expansion recurses once per nesting level and its output caps do not
// bound the depth, so a deeply nested pattern overflows the stack.
// brace-expansion ライブラリはネスト 1 段ごとに再帰し、出力数の上限はネストの深さを制限しないため、
// 深くネストしたパターンはスタックオーバーフローを起こす。そこで深さを 8 段までに制限する。
const MAX_BRACE_DEPTH = 8;

// 【補足】波括弧内のシーケンス（範囲）記法 `{x..y}` / `{x..y..step}` にマッチする正規表現。
// キャプチャ: [1][2] = 数値範囲の両端、[3][4] = 1 文字の英字範囲の両端、[5] = 省略可能な刻み幅（step）。
const SEQUENCE =
  /^(?:(-?\d+)\.\.(-?\d+)|([a-zA-Z])\.\.([a-zA-Z]))(?:\.\.(-?\d+))?$/;

export const HOSTED_GLOB_TOO_COMPLEX = `Hosted glob patterns are limited to ${HOSTED_GLOB_PATTERN_MAX_LENGTH} characters, balanced braces and ${HOSTED_GLOB_MAX_ALTERNATIVES} brace alternatives. Split the search into simpler patterns and retry.`;

export type HostedGlobPatternCheck = 'ok' | 'escapes' | 'too-complex';

/**
 * Classifies a model-supplied glob pattern before anything expands it.
 * brace-expansion's output cap exceeds the Hosted search budget, and glob
 * expands the same pattern again, so the size is bounded from the pattern's
 * structure first; only a pattern proven small is
 * expanded, and its alternatives must stay relative and free of `..`
 * segments. The walk itself is contained too (GlobTool's
 * `containmentRoot`); this check is the cheap, model-correctable fast path.
 *
 * 日本語
 * モデルが渡した glob パターンを、何かが展開する前に分類する。brace-expansion の出力上限は
 * Hosted の検索予算を超えており、さらに glob も同じパターンを再展開するので、まずパターンの構造から
 * サイズの上限を求める。小さいと証明できたパターンだけを展開し、その各候補は相対パスで `..` セグメントを
 * 含まないことを要求する。走査自体も別途封じ込められている（GlobTool の `containmentRoot`）ので、
 * このチェックはモデルが自分で修正できる、安価な早期判定（fast path）という位置付け。
 * 【補足】判定順序: (1) 長さと候補数の上限 → 'too-complex'、(2) braceExpand で展開し、unescape したうえで
 * 絶対パスか、スラッシュまたはバックスラッシュで区切ったセグメントに '..' がある候補があれば 'escapes'、(3) それ以外は 'ok'。
 */
export function checkHostedGlobPattern(
  pattern: string,
): HostedGlobPatternCheck {
  if (
    pattern.length > HOSTED_GLOB_PATTERN_MAX_LENGTH ||
    alternativesBound(pattern) > HOSTED_GLOB_MAX_ALTERNATIVES
  )
    return 'too-complex';
  // Segment equality, so a literal `a/..b/*.ts` stays usable.
  // 部分文字列ではなくセグメントの完全一致で判定するので、`a/..b/*.ts` のようなリテラルは引き続き使える。
  return braceExpand(pattern).some((alternative) => {
    const shape = unescape(alternative);
    return path.isAbsolute(shape) || shape.split(/[\\/]/).includes('..');
  })
    ? 'escapes'
    : 'ok';
}

/**
 * An upper bound on the alternatives brace-expansion yields for `text`,
 * without expanding it: a comma group sums its items, a `{x..y[..step]}`
 * sequence counts its span, adjacent groups multiply. Anything it cannot
 * bound (unbalanced braces, nesting inside a single-item group, excessive
 * nesting) is unbounded.
 *
 * 日本語
 * `text` を実際に展開せずに、brace-expansion が生成する候補数の上限を求める。カンマ区切りのグループは
 * 各項目の合計、`{x..y[..step]}` シーケンスは範囲の幅、隣接するグループは積になる。上限を見積もれないもの
 * （波括弧の不一致、1 項目だけのグループ内のネスト、深すぎるネスト）は無限大（Infinity）とする。
 * 【補足】実装は小さな再帰下降パーサー。sequence() と group() が相互再帰し、共有変数 index で読み位置を進める。
 * 値は limit（上限 + 1）で頭打ちにして、巨大な積で数値があふれないようにしている。
 * 例: `{a,b}{c,d,e}` → 2 × 3 = 6、`{a,{b,c}}` → 1 + 2 = 3、`{1..10..2}` → floor(9/2)+1 = 5。
 */
function alternativesBound(text: string): number {
  let index = 0;
  const limit = HOSTED_GLOB_MAX_ALTERNATIVES + 1;

  // A run of literals and groups, up to an unmatched `,` or `}` at `depth`.
  // リテラルとグループの並び。深さ `depth` で対応の取れない `,` か `}` に出会うまで読む。
  // 【補足】バックスラッシュはエスケープ文字なので次の文字ごと読み飛ばす。トップレベル（depth 0）で文字列末尾に達したら積を返し、
  // ネストの途中で末尾に達したら（閉じ括弧が無い）Infinity を返す。
  const sequence = (depth: number): number => {
    let product = 1;
    while (index < text.length) {
      const char = text[index];
      if (char === '\\') {
        index += 2;
      } else if (char === '{') {
        if (depth >= MAX_BRACE_DEPTH) return Infinity;
        index++;
        product = Math.min(product * group(depth + 1), limit);
      } else if ((char === ',' || char === '}') && depth > 0) {
        return product;
      } else if (char === '}') {
        // brace-expansion re-reads a literal group before a stray `}` as a
        // comma group (`{x},y}`), so an unmatched `}` cannot be bounded.
        // brace-expansion は、迷子の `}` の前にあるリテラルのグループをカンマグループとして読み直す
        // （`{x},y}` のように）ので、対応の無い `}` があると上限を見積もれない。
        return Infinity;
      } else {
        index++;
      }
    }
    return depth > 0 ? Infinity : product;
  };

  // The body of one `{...}`, consuming its closing brace.
  // 1 つの `{...}` の中身を読み、閉じ括弧まで消費する。
  // 【補足】項目が 2 つ以上ならカンマグループとして合計を返す。1 項目ならシーケンス記法かどうかを調べ、
  // シーケンスなら (幅 / 刻み) + 1、ただの文字列（例 `{abc}`）なら 1 を返す。
  const group = (depth: number): number => {
    const start = index;
    const items: number[] = [sequence(depth)];
    while (text[index] === ',') {
      index++;
      items.push(sequence(depth));
    }
    if (text[index] !== '}') return Infinity;
    const body = text.slice(start, index);
    index++;
    if (items.length > 1)
      return Math.min(
        items.reduce((sum, item) => sum + item, 0),
        limit,
      );
    // A single-item group re-braces each inner alternative, which can
    // assemble a new sequence (`{1..{,9999}}`), so nesting inside one is
    // not bounded.
    // 1 項目だけのグループは内側の各候補を再び波括弧で囲み直すため、新たなシーケンスを組み立てうる
    // （`{1..{,9999}}` → `{1..}` と `{1..9999}`）。よってその内部のネストは上限を見積もれない。
    if (items[0] > 1 || body.includes('{')) return Infinity;
    const range = SEQUENCE.exec(body);
    if (!range) return 1;
    // 【補足】数値が安全な整数範囲（Number.isSafeInteger）を超える場合は、精度が落ちて幅を正しく計算できないので Infinity。
    if (
      [range[1], range[2], range[5]].some(
        (value) => value !== undefined && !Number.isSafeInteger(Number(value)),
      )
    )
      return Infinity;
    const step = Math.max(Math.abs(Number(range[5] ?? 1)), 1);
    const span =
      range[1] !== undefined
        ? Math.abs(Number(range[2]) - Number(range[1]))
        : Math.abs(range[4].charCodeAt(0) - range[3].charCodeAt(0));
    if (!Number.isSafeInteger(span)) return Infinity;
    return Math.min(Math.floor(span / step) + 1, limit);
  };

  return sequence(0);
}
