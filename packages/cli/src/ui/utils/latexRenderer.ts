/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: LaTeX の数式を、端末で読めるプレーンテキスト（Unicode 記号）に簡易変換する。
// 本格的な組版はせず、\frac → a/b、\sqrt → √(x)、^2 → ²、_i → ᵢ、\alpha → α のような置換だけを行う。
// 呼び出し元: packages/cli/src/ui/utils/MarkdownDisplay.tsx（$$ 数式ブロック）、
// InlineMarkdownRenderer.tsx（インライン数式）、TableRenderer.tsx（表のセル内の数式）。

// 【補足】LaTeX コマンド → Unicode 記号の対応表。`Record<string, string>` は
// 「キーも値も文字列のオブジェクト」の型（Java の Map<String, String> に近いが、実体は普通のオブジェクト）。
const COMMAND_REPLACEMENTS: Record<string, string> = {
  '\\alpha': 'α',
  '\\beta': 'β',
  '\\gamma': 'γ',
  '\\delta': 'δ',
  '\\epsilon': 'ε',
  '\\varepsilon': 'ε',
  '\\theta': 'θ',
  '\\lambda': 'λ',
  '\\mu': 'μ',
  '\\pi': 'π',
  '\\rho': 'ρ',
  '\\sigma': 'σ',
  '\\tau': 'τ',
  '\\phi': 'φ',
  '\\varphi': 'φ',
  '\\omega': 'ω',
  '\\Gamma': 'Γ',
  '\\Delta': 'Δ',
  '\\Theta': 'Θ',
  '\\Lambda': 'Λ',
  '\\Pi': 'Π',
  '\\Sigma': 'Σ',
  '\\Phi': 'Φ',
  '\\Omega': 'Ω',
  '\\sum': 'Σ',
  '\\prod': '∏',
  '\\int': '∫',
  '\\infty': '∞',
  '\\partial': '∂',
  '\\sqrt': '√',
  '\\times': '×',
  '\\cdot': '·',
  '\\pm': '±',
  '\\leq': '≤',
  '\\geq': '≥',
  '\\neq': '≠',
  '\\approx': '≈',
  '\\rightarrow': '→',
  '\\to': '→',
  '\\leftarrow': '←',
  '\\Rightarrow': '⇒',
  '\\Leftarrow': '⇐',
};
// 【補足】対応表のすべてのコマンドにマッチする正規表現を組み立てる。
// 正規表現の選択（`|`）は左から順に試されるため、長いコマンドを先に並べ、短いコマンドが
// 長いコマンドの先頭部分に一致して誤置換されるのを防いでいる（将来の追加に対する安全策でもある）。
// 各コマンドの正規表現特殊文字（\ など）は `\\$&`（マッチした文字の前に \ を付ける）でエスケープしてから連結する。
const COMMAND_REPLACEMENT_REGEX = new RegExp(
  Object.keys(COMMAND_REPLACEMENTS)
    .sort((a, b) => b.length - a.length)
    .map((command) => command.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|'),
  'g',
);
// 【補足】\frac や \sqrt の入れ子を再帰的に処理する深さの上限（深すぎる入れ子での処理暴走を防ぐ）。
const MAX_RENDER_DEPTH = 10;

// 【補足】上付き文字（^）・下付き文字（_）に使える Unicode 文字の対応表。
// 対応する文字が無いものは元の文字のまま出力する（convertScript を参照）。
const SUPERSCRIPT: Record<string, string> = {
  '0': '⁰',
  '1': '¹',
  '2': '²',
  '3': '³',
  '4': '⁴',
  '5': '⁵',
  '6': '⁶',
  '7': '⁷',
  '8': '⁸',
  '9': '⁹',
  '+': '⁺',
  '-': '⁻',
  '=': '⁼',
  '(': '⁽',
  ')': '⁾',
  n: 'ⁿ',
  i: 'ⁱ',
};

const SUBSCRIPT: Record<string, string> = {
  '0': '₀',
  '1': '₁',
  '2': '₂',
  '3': '₃',
  '4': '₄',
  '5': '₅',
  '6': '₆',
  '7': '₇',
  '8': '₈',
  '9': '₉',
  '+': '₊',
  '-': '₋',
  '=': '₌',
  '(': '₍',
  ')': '₎',
  a: 'ₐ',
  e: 'ₑ',
  h: 'ₕ',
  i: 'ᵢ',
  j: 'ⱼ',
  k: 'ₖ',
  l: 'ₗ',
  m: 'ₘ',
  n: 'ₙ',
  o: 'ₒ',
  p: 'ₚ',
  r: 'ᵣ',
  s: 'ₛ',
  t: 'ₜ',
  u: 'ᵤ',
  v: 'ᵥ',
  x: 'ₓ',
};

function convertScript(value: string, map: Record<string, string>): string {
  return [...value].map((char) => map[char] ?? char).join('');
}

// 【補足】openBraceIndex の `{` に対応する `}` を、入れ子の深さを数えながら探す。
// 見つかれば中身（value）と閉じ括弧の次の位置（end）を返し、対応が取れなければ null。
// バックスラッシュの次の文字（`\{` など）は括弧として数えない。
function findBalancedGroup(
  input: string,
  openBraceIndex: number,
): { value: string; end: number } | null {
  if (input[openBraceIndex] !== '{') {
    return null;
  }

  let depth = 0;
  for (let index = openBraceIndex; index < input.length; index++) {
    const char = input[index];
    if (char === '\\') {
      index += 1;
      continue;
    }
    if (char === '{') {
      depth += 1;
      continue;
    }
    if (char !== '}') {
      continue;
    }

    depth -= 1;
    if (depth === 0) {
      return {
        value: input.slice(openBraceIndex + 1, index),
        end: index + 1,
      };
    }
  }

  return null;
}

// 【補足】`\command{...}{...}` 形式（引数 groupCount 個）を探し、render(引数配列) の結果に置き換える。
// 引数がそろわない（括弧の対応が取れない）箇所は 1 文字ずつ素通しして先へ進む。
// 例: replaceBraceCommand('\\frac{a}{b}', 'frac', 2, ([n, d]) => `${n}/${d}`) → 'a/b'
function replaceBraceCommand(
  input: string,
  command: string,
  groupCount: number,
  render: (groups: string[]) => string,
): string {
  const marker = `\\${command}`;
  let output = '';
  let index = 0;

  while (index < input.length) {
    if (!input.startsWith(marker, index)) {
      output += input[index];
      index += 1;
      continue;
    }

    const groups: string[] = [];
    let cursor = index + marker.length;
    for (let groupIndex = 0; groupIndex < groupCount; groupIndex++) {
      const group = findBalancedGroup(input, cursor);
      if (!group) {
        groups.length = 0;
        break;
      }
      groups.push(group.value);
      cursor = group.end;
    }

    if (groups.length !== groupCount) {
      output += input[index];
      index += 1;
      continue;
    }

    output += render(groups);
    index = cursor;
  }

  return output;
}

// 【補足】LaTeX 文字列をプレーンテキストに変換する公開関数。処理順:
// 1. \frac{a}{b} → a/b（分子・分母は再帰的に変換、depth で入れ子を制限）
// 2. \sqrt{x} → √(x)
// 3. ^{...} / ^x → 上付き文字、_{...} / _x → 下付き文字
// 4. ギリシャ文字や演算子のコマンド → Unicode 記号
// 5. \left \right（括弧サイズ指定）を削除、`\,`（細い空白）を空白に、連続空白を 1 つにまとめる
// 例: "\\frac{x^2}{2}" → "x²/2"
export function renderInlineLatex(input: string, depth = 0): string {
  let output = input.trim();
  if (depth > MAX_RENDER_DEPTH) {
    return output;
  }

  output = replaceBraceCommand(
    output,
    'frac',
    2,
    ([numerator, denominator]) =>
      `${renderInlineLatex(numerator ?? '', depth + 1)}/${renderInlineLatex(
        denominator ?? '',
        depth + 1,
      )}`,
  );

  output = replaceBraceCommand(
    output,
    'sqrt',
    1,
    ([radicand]) => `√(${renderInlineLatex(radicand ?? '', depth + 1)})`,
  );

  output = output.replace(
    /\^\{([^{}]+)\}|\^([A-Za-z0-9+\-=()])/g,
    (_match, braced: string | undefined, single: string | undefined) =>
      convertScript(braced ?? single ?? '', SUPERSCRIPT),
  );

  output = output.replace(
    /_\{([^{}]+)\}|_([A-Za-z0-9+\-=()])/g,
    (_match, braced: string | undefined, single: string | undefined) =>
      convertScript(braced ?? single ?? '', SUBSCRIPT),
  );

  output = output.replace(
    COMMAND_REPLACEMENT_REGEX,
    (command) => COMMAND_REPLACEMENTS[command] ?? command,
  );

  return output
    .replace(/\\(?:left|right)\./g, '')
    .replace(/\\left|\\right/g, '')
    .replace(/\\,/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
