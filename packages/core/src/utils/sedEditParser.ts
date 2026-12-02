/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import { parse } from 'shell-quote';
import { getErrorMessage } from './errors.js';
import { hasByteValuedAnsiCEscape } from './shell-utils.js';

// 【補足】このファイルの役割: モデルがシェルツールで実行しようとした `sed -i 's/…/…/g' file` 形式の
// 単純な置換コマンドを解析し、実際の sed を起動せずに JavaScript の正規表現で「シミュレーション」する。
// シミュレーションにより、通常の編集ツールと同様に差分プレビュー・承認・事前読み込みチェック
// （ファイルを読まずに書き換えるのを防ぐ）を適用できる。
// 呼び出し元: packages/core/src/tools/shell.ts の getSedEditInfo()（parseSedEditCommand）と
// prepareSedEdit()（applySedSubstitution）。
// 設計方針: sed と JS 正規表現で意味が食い違う可能性がある構文は、すべて null を返して「シミュレーション
// しない」＝本物の sed にそのまま実行させる（誤ってファイルを書き換えるより、高速経路を諦める方が安全）。

// 【補足】BRE（基本正規表現）では `\+` `\?` `\|` `\(` `\)` `\{` `\}` のようにエスケープして初めて演算子になり、
// エスケープなしだとリテラル文字になる。JS 正規表現とは逆なので変換時に入れ替える。
const BRE_OPERATORS = new Set(['+', '?', '|', '(', ')', '{', '}']);
const SIMPLE_REGEX_QUANTIFIERS = new Set(['*', '+', '?']);

// 【補足】解析済みの sed 置換編集の情報。
// - filePath: 編集対象ファイル（コマンドに書かれたまま。相対パスは shell.ts 側で cwd から解決）
// - pattern / replacement / flags: `s/pattern/replacement/flags` の各部分（sed の表記のまま）
// - extendedRegex: -E / -r 指定（ERE: 拡張正規表現）か
export interface SedEditInfo {
  filePath: string;
  pattern: string;
  replacement: string;
  flags: string;
  extendedRegex: boolean;
}

// 【補足】コマンド文字列がシミュレーション可能な `sed` のインプレース置換なら SedEditInfo を、
// そうでなければ null を返す（null の場合、呼び出し元は通常どおりシェルで実行する）。
// 対応する形: `sed [-E|-r] -i[空のバックアップ接尾辞] [-e] 's/pat/rep/[g][N]' <ファイル 1 つ>`
// 手順:
// 1. 先頭が `sed ` でなければ対象外。ANSI-C エスケープ（$'\x..'）を含むものも対象外。
// 2. shell-quote でトークン化する（変数は `$名前` の文字列のまま残す）。演算子（| ; > 等）が
//    含まれると文字列以外のトークンになるので対象外。
// 3. オプションを走査し、-i の有無・ERE 指定・式・ファイルパスを取り出す。
//    バックアップ接尾辞付き（-i.bak 等）や未知のオプション、複数の式/ファイルは対象外。
// 4. 式やパスにシェル変数・`~` が含まれれば対象外（展開後の値が分からないため）。
// 5. 置換式を分解し（parseSubstitution）、JS 正規表現として忠実に再現できるか確認する（canCompileSedPattern）。
// 呼び出し元: packages/core/src/tools/shell.ts の getSedEditInfo()。
export function parseSedEditCommand(command: string): SedEditInfo | null {
  const trimmed = command.trim();
  const sedMatch = trimmed.match(/^\s*sed\s+/);
  if (!sedMatch) return null;

  // ANSI-C byte and Unicode escapes can parse to different path bytes than
  // bash passes to sed. Fall back to the original shell command instead.
  //
  // 日本語
  // ANSI-C のバイト/Unicode エスケープは、bash が sed に渡すものとは異なるパスのバイト列に
  // 解析される可能性がある。その場合は元のシェルコマンドの実行にフォールバックする。
  if (hasByteValuedAnsiCEscape(trimmed)) return null;

  // 【補足】ReturnType<typeof parse> は「parse 関数の戻り値の型」を取り出す型演算子（Java には無い）。
  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse(trimmed.slice(sedMatch[0].length), (key) => `$${key}`);
  } catch {
    return null;
  }

  const args: string[] = [];
  for (const token of parsed) {
    if (typeof token !== 'string') {
      return null;
    }
    args.push(token);
  }

  let hasInPlaceFlag = false;
  let extendedRegex = false;
  let expression: string | null = null;
  let filePath: string | null = null;

  let i = 0;
  while (i < args.length) {
    const arg = args[i]!;

    if (isSafeCombinedFlagArg(arg)) {
      for (const flag of arg.slice(1)) {
        if (flag === 'i') {
          hasInPlaceFlag = true;
        } else {
          extendedRegex = true;
        }
      }
      i++;
      continue;
    }

    // 【補足】`-i ''`（macOS/BSD sed の「バックアップなし」の書き方）に対応するため、
    // -i の直後が空文字の引数ならそれも読み飛ばす。
    if (arg === '-i') {
      hasInPlaceFlag = true;
      i++;
      if (i < args.length) {
        const nextArg = args[i]!;
        if (nextArg === '') {
          i++;
        }
      }
      continue;
    }
    if (arg === '--in-place') {
      hasInPlaceFlag = true;
      i++;
      continue;
    }
    if (arg === '--in-place=') {
      hasInPlaceFlag = true;
      i++;
      continue;
    }
    // 【補足】`-i.bak` / `--in-place=.bak` などバックアップ付きは対象外（シミュレーションでは
    // バックアップを作らないため、ユーザーの意図と異なる結果になる）。
    if (arg.startsWith('-i') || arg.startsWith('--in-place=')) {
      return null;
    }

    if (arg === '-E' || arg === '-r' || arg === '--regexp-extended') {
      extendedRegex = true;
      i++;
      continue;
    }

    if (arg === '-e' || arg === '--expression') {
      if (expression !== null || i + 1 >= args.length) {
        return null;
      }
      expression = args[i + 1]!;
      i += 2;
      continue;
    }
    if (arg.startsWith('--expression=')) {
      if (expression !== null) {
        return null;
      }
      expression = arg.slice('--expression='.length);
      i++;
      continue;
    }

    if (arg.startsWith('-')) {
      return null;
    }

    // 【補足】位置引数: 最初が式（-e で未指定の場合）、次がファイル。それ以上あれば対象外。
    if (expression === null) {
      expression = arg;
    } else if (filePath === null) {
      filePath = arg;
    } else {
      return null;
    }
    i++;
  }

  if (!hasInPlaceFlag || !expression || !filePath) {
    return null;
  }
  if (hasShellVariableReference(expression)) {
    return null;
  }
  if (filePath.startsWith('~') || filePath.includes('$')) {
    return null;
  }

  const substitution = parseSubstitution(expression);
  if (substitution === null) {
    return null;
  }

  // 【補足】`...substitution` はスプレッド構文で pattern / replacement / flags を展開して合成する。
  const sedInfo = {
    filePath,
    ...substitution,
    extendedRegex,
  };
  if (!canCompileSedPattern(sedInfo)) {
    return null;
  }
  return sedInfo;
}

// 【補足】`-Ei` のような結合フラグ（-E / -r / -i の組み合わせ）として安全に解釈できるかを判定する。
function isSafeCombinedFlagArg(arg: string): boolean {
  if (!arg.startsWith('-') || arg.startsWith('--') || arg.length <= 2) {
    return false;
  }
  const flags = arg.slice(1);
  // sed treats everything after -i in a combined flag as the backup suffix:
  // -iE means in-place with an .E backup, not -i + -E. Only forms with i last
  // (for example, -Ei/-ri) are safe.
  //
  // Testing `startsWith('i')` only rejected i FIRST, not i anywhere but last,
  // so -Eir and -riE were accepted. Real sed reads those as -E plus in-place
  // with the backup suffix `r` / `E`, writing an f.txtr or f.txtE alongside
  // the edit. The simulation creates no backup, so the user asked for one and
  // silently did not get it -- the same reason `-i.bak` is already declined a
  // few lines up, just spelled as a combined flag.
  //
  // 日本語
  // sed は結合フラグ中の -i 以降をすべてバックアップの接尾辞として扱う:
  // -iE は「-i + -E」ではなく「.E という接尾辞のバックアップ付きインプレース編集」を意味する。
  // 安全なのは i が最後にある形（例: -Ei / -ri）だけである。
  //
  // 以前の `startsWith('i')` によるテストは i が「先頭」の場合しか弾けず、「最後以外」を弾けなかったため、
  // -Eir や -riE が受け入れられていた。本物の sed はこれらを -E と「接尾辞 `r` / `E` のバックアップ付き
  // インプレース編集」として読み、編集と同時に f.txtr や f.txtE を書き出す。シミュレーションは
  // バックアップを作らないので、ユーザーが求めたバックアップが黙って作られないことになる ——
  // 数行上で `-i.bak` をすでに拒否しているのと同じ理由で、それが結合フラグとして書かれただけである。
  // 【補足】正規表現 /^[Er]*i?$/u は「E と r が任意個、最後に i が 0 か 1 個」だけを許す。
  if (!/^[Er]*i?$/u.test(flags)) {
    return false;
  }
  return true;
}

// 【補足】シェル変数参照・コマンド置換（`$VAR`、`${…}`、`$(…)`、`$1`、`$?` 等、バッククォート）を含むか。
// shell-quote は変数を展開しないので、これらが残っていると実際に sed へ渡る値が分からない。
function hasShellVariableReference(value: string): boolean {
  return (
    value.includes('`') ||
    /\$(?:[A-Za-z_][A-Za-z0-9_]*|\{|\(|\d|[#?@$!*])/u.test(value)
  );
}

// 【補足】sed のパターンを JS 正規表現へ忠実に変換・コンパイルできるかを判定する。
// 次のいずれかに当たれば false（＝本物の sed に任せる）:
// - POSIX 文字クラス（`[[:alpha:]]` 等）、先頭の `]` リテラル、sed と JS で意味の異なるエスケープ、
//   ブラケット内の文字エスケープ（`[\t]`）
// - JS としてコンパイルできない（例外）
// - 置換文字列の後方参照 `\N` がキャプチャグループ数を超える
// - 量指定子付きのグループが入れ子・選択を含む（壊滅的バックトラック（ReDoS）の危険）
function canCompileSedPattern(sedInfo: SedEditInfo): boolean {
  try {
    const jsPattern = toJavascriptPattern(sedInfo);
    if (
      hasPosixBracketExpression(sedInfo.pattern) ||
      hasLeadingBracketLiteral(jsPattern) ||
      hasSedJavascriptDivergentEscape(jsPattern) ||
      hasBracketCharacterEscape(sedInfo.pattern)
    ) {
      return false;
    }
    new RegExp(jsPattern, 'su');
    if (
      hasReplacementBackrefBeyondCaptures(
        sedInfo.replacement,
        countCapturingGroups(jsPattern),
      )
    ) {
      return false;
    }
    return !hasUnsafeQuantifiedGroup(jsPattern);
  } catch {
    return false;
  }
}

function hasPosixBracketExpression(pattern: string): boolean {
  // A character class, collating symbol or equivalence class opens with `[:`,
  // `[.` or `[=` only *inside* a bracket expression (`[[:alpha:]]`, `[[.ch.]]`,
  // `[[=a=]]`). Matching the byte sequence anywhere also rejected plain classes
  // such as `[.]`, a common literal-dot idiom the translator handles correctly.
  //
  // 日本語
  // 文字クラス・照合シンボル・同値クラスが `[:`、`[.`、`[=` で始まるのは、ブラケット表現の「内側」
  // （`[[:alpha:]]`、`[[.ch.]]`、`[[=a=]]`）だけである。このバイト列をどこでも一致させると、
  // `[.]` のような通常のクラス（変換器が正しく扱える、ドットをリテラルにする一般的な書き方）まで拒否していた。
  let inBracketExpression = false;
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i]!;
    if (char === '\\') {
      // An escaped `[` outside a bracket expression is a literal, so
      // `\[[:alpha:]]` is a literal `[` followed by an ordinary `[:alpha:]`
      // class to BSD sed. GNU sed rejects the whole pattern as a malformed
      // bracket expression, so the simulation cannot match both; declining
      // lets the real sed decide. Only the POSIX-shaped lookalike is declined
      // — a plain `\[` is a literal in every sed and keeps its fast path —
      // and an escaped `[` inside a class is just a member.
      //
      // 日本語
      // ブラケット表現の外でエスケープされた `[` はリテラルなので、BSD sed にとって `\[[:alpha:]]` は
      // リテラルの `[` に続く通常の `[:alpha:]` クラスである。GNU sed はパターン全体を不正なブラケット表現
      // として拒否するので、シミュレーションは両方に合わせることができない。拒否して本物の sed に判断させる。
      // 拒否するのは POSIX 形に見えるものだけ —— 単なる `\[` はどの sed でもリテラルなので高速経路を保つ ——
      // また、クラス内でエスケープされた `[` は単なるメンバーである。
      if (
        !inBracketExpression &&
        pattern[i + 1] === '[' &&
        pattern[i + 2] === '[' &&
        /[:.=]/u.test(pattern[i + 3] ?? '')
      ) {
        return true;
      }
      i++;
      continue;
    }
    if (char === '[') {
      if (inBracketExpression && /[:.=]/u.test(pattern[i + 1] ?? '')) {
        return true;
      }
      inBracketExpression = true;
      continue;
    }
    if (char === ']') {
      inBracketExpression = false;
    }
  }
  return false;
}

/**
 * `]` immediately after `[` or `[^` is a literal member of a POSIX bracket
 * expression, but means something else entirely in JavaScript: `[]` is an
 * empty class that matches nothing, and `[^]` matches ANY character. So
 * `s/[]a]/X/g` silently does nothing, and `s/[^]]/X/g` on `a]b` writes `Xb`
 * where sed writes `X]X` -- a byte deleted from the user's file.
 *
 * Since these edits are simulated and written to disk rather than handed to
 * sed, declining is the safe answer: the command then runs as the real sed
 * and behaves exactly as asked. That is already what this parser does for
 * the other constructs it cannot translate faithfully -- see
 * `hasPosixBracketExpression` above.
 *
 * The test is deliberately blunt and matches the byte sequence anywhere, so
 * a pattern such as `[a[]]` (a class containing `[`, which would in fact
 * translate correctly) is declined too. Erring toward the real sed costs
 * nothing but a fast path; erring the other way rewrites a file wrongly.
 *
 * 日本語
 * `[` または `[^` の直後の `]` は POSIX のブラケット表現ではリテラルのメンバーだが、JavaScript では
 * まったく別の意味になる: `[]` は何にも一致しない空クラス、`[^]` は「任意の」文字に一致する。
 * そのため `s/[]a]/X/g` は黙って何もせず、`s/[^]]/X/g` を `a]b` に適用すると sed なら `X]X` になるところ
 * `Xb` を書き出す —— ユーザーのファイルから 1 バイトが消える。
 *
 * これらの編集は sed に渡されるのではなくシミュレーションされてディスクに書き込まれるので、
 * 拒否するのが安全な答えである: その場合コマンドは本物の sed として実行され、求められたとおりに動く。
 * 忠実に変換できない他の構文に対しても、このパーサーはすでに同じことをしている ——
 * 上の `hasPosixBracketExpression` を参照。
 *
 * テストは意図的に大雑把で、このバイト列をどこにあっても一致させる。そのため `[a[]]`（`[` を含むクラスで、
 * 実際には正しく変換できる）のようなパターンも拒否される。本物の sed 側に倒しても失うのは高速経路だけだが、
 * 逆に倒すとファイルを誤って書き換えてしまう。
 */
function hasLeadingBracketLiteral(pattern: string): boolean {
  return /\[\^?\]/u.test(pattern);
}

// `\p{…}`, `\P{…}` and `\u{…}` are literals to sed but Unicode property and
// code-point escapes to an ES regex with the `u` flag, so the simulation would
// rewrite a file that real sed rejects or leaves alone. `\0` is the mirror
// case: NUL to an ES regex, a literal `0` to sed. Declining falls back to real
// sed, which is the module's documented policy for divergent constructs.
//
// 日本語
// `\p{…}`、`\P{…}`、`\u{…}` は sed にとってはリテラルだが、`u` フラグ付きの ES 正規表現では Unicode
// プロパティ/コードポイントのエスケープになる。そのためシミュレーションは、本物の sed なら拒否するか
// 変更しないファイルを書き換えてしまう。`\0` は逆のケースで、ES 正規表現では NUL、sed ではリテラルの `0`。
// 拒否すれば本物の sed にフォールバックする。これは意味が食い違う構文に対するこのモジュールの方針である。
// 【補足】正規表現は \< \> \d \D \w \W \s \S も拒否する。これらは sed の実装（GNU / BSD）によって
// 意味が異なるか JS と一致しない（例: GNU sed の \< \> は単語境界で JS の u フラグ付き正規表現では構文エラー、
// GNU sed の \d は 10 進の文字コード指定 `\dNNN` で JS の数字クラスとは別物）。
function hasSedJavascriptDivergentEscape(pattern: string): boolean {
  return /\\[0<>dDwWsSpPu]/u.test(pattern);
}

/**
 * True when a bracket expression holds a character escape such as `\t`,
 * `\n` or `\x41`. GNU sed expands these, so `[ \t]` is a space or a TAB;
 * POSIX reads a backslash and a `t`, as the translation does. The seds
 * disagree, so the caller declines the pattern and real sed runs it.
 *
 * 日本語
 * ブラケット表現内に `\t`、`\n`、`\x41` のような文字エスケープがあれば true。GNU sed はこれらを展開するので
 * `[ \t]` は空白またはタブになるが、POSIX はバックスラッシュと `t` として読む（変換もそう扱う）。
 * sed の実装間で解釈が分かれるので、呼び出し元はこのパターンを拒否し、本物の sed に実行させる。
 */
function hasBracketCharacterEscape(pattern: string): boolean {
  let inCharacterClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i]!;
    if (char === '\\') {
      const next = pattern[i + 1] ?? '';
      if (inCharacterClass && /[ntrfvadoxc]/u.test(next)) {
        return true;
      }
      // Inside a bracket only `\\` pairs up, so `[\\t]` ends in a plain `t`.
      // ブラケット内で 2 文字の組になるのは `\\` だけなので、`[\\t]` の最後は普通の `t` になる。
      if (!inCharacterClass || next === '\\') {
        i++;
      }
      continue;
    }
    if (char === '[') {
      inCharacterClass = true;
    } else if (char === ']') {
      inCharacterClass = false;
    }
  }
  return false;
}

// 【補足】置換文字列中の後方参照 `\1`〜`\9` が、パターンのキャプチャグループ数を超えていれば true。
// sed は「無効な参照」としてエラーにするが、シミュレーションでは空文字になってしまうため拒否する。
function hasReplacementBackrefBeyondCaptures(
  replacement: string,
  captureCount: number,
): boolean {
  for (let i = 0; i < replacement.length; i++) {
    if (replacement[i] !== '\\') {
      continue;
    }
    const next = replacement[i + 1];
    if (
      next !== undefined &&
      next >= '1' &&
      next <= '9' &&
      Number(next) > captureCount
    ) {
      return true;
    }
    i++;
  }
  return false;
}

// 【補足】JS 正規表現（変換後）のキャプチャグループ数を数える。エスケープ文字と文字クラス内は無視し、
// `(?` で始まる非キャプチャ/先読み等のグループは数えない。
function countCapturingGroups(pattern: string): number {
  let count = 0;

  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i]!;
    if (char === '\\') {
      i++;
      continue;
    }
    if (char === '[') {
      i = skipCharacterClass(pattern, i);
      continue;
    }
    if (char === '(' && pattern[i + 1] !== '?') {
      count++;
    }
  }

  return count;
}

// 【補足】壊滅的バックトラック（catastrophic backtracking / ReDoS）を起こし得るパターンを検出する。
// 量指定子（* + ? {n,m}）が付いたグループの中に、さらに量指定子か選択（|）があれば true
// （例: `(a+)+`、`(a|aa)*`）。JS の正規表現エンジンはバックトラック型で、これらは入力長に対して
// 指数的に遅くなり得るため、シミュレーションせず sed に任せる。
// グループをスタックで管理し、閉じ括弧の時点で子の情報を親へ伝播させる。
function hasUnsafeQuantifiedGroup(pattern: string): boolean {
  const groups: Array<{ hasAlternation: boolean; hasQuantifier: boolean }> = [];

  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i]!;
    if (char === '\\') {
      i++;
      continue;
    }
    if (char === '[') {
      i = skipCharacterClass(pattern, i);
      continue;
    }
    if (char === '(') {
      groups.push({ hasAlternation: false, hasQuantifier: false });
      continue;
    }
    if (char === '|' && groups.length > 0) {
      groups[groups.length - 1]!.hasAlternation = true;
      continue;
    }
    if (char === ')') {
      const group = groups.pop();
      if (group === undefined) {
        continue;
      }
      const quantifierEnd = getRegexQuantifierEnd(pattern, i + 1);
      if (quantifierEnd !== null) {
        if (group.hasAlternation || group.hasQuantifier) {
          return true;
        }
        if (groups.length > 0) {
          groups[groups.length - 1]!.hasQuantifier = true;
        }
        i = quantifierEnd - 1;
      }
      if (groups.length > 0) {
        const parent = groups[groups.length - 1]!;
        parent.hasAlternation ||= group.hasAlternation;
        parent.hasQuantifier ||= group.hasQuantifier;
      }
      continue;
    }

    const quantifierEnd = getRegexQuantifierEnd(pattern, i);
    if (quantifierEnd !== null) {
      if (groups.length > 0) {
        groups[groups.length - 1]!.hasQuantifier = true;
      }
      i = quantifierEnd - 1;
    }
  }

  return false;
}

// 【補足】start の `[` から始まる文字クラスの閉じ `]` の位置を返す（閉じが無ければ末尾）。
function skipCharacterClass(pattern: string, start: number): number {
  for (let i = start + 1; i < pattern.length; i++) {
    if (pattern[i] === '\\') {
      i++;
      continue;
    }
    if (pattern[i] === ']') {
      return i;
    }
  }
  return pattern.length - 1;
}

// 【補足】start 位置に量指定子（`*` `+` `?` または `{n}` `{n,}` `{n,m}`）があればその直後の位置を、
// 無ければ null を返す。
function getRegexQuantifierEnd(pattern: string, start: number): number | null {
  const char = pattern[start];
  if (char === undefined) {
    return null;
  }
  if (SIMPLE_REGEX_QUANTIFIERS.has(char)) {
    return start + 1;
  }
  if (char !== '{') {
    return null;
  }

  let i = start + 1;
  let hasDigit = false;
  while (isAsciiDigit(pattern[i])) {
    hasDigit = true;
    i++;
  }
  if (!hasDigit) {
    return null;
  }
  if (pattern[i] === ',') {
    i++;
    while (isAsciiDigit(pattern[i])) {
      i++;
    }
  }
  return pattern[i] === '}' ? i + 1 : null;
}

function isAsciiDigit(char: string | undefined): boolean {
  return char !== undefined && char >= '0' && char <= '9';
}

// 【補足】`s/pattern/replacement/flags` を 3 つの部分に分解する状態機械。
// 区切り文字は `/` のみ対応（`s|a|b|` などは対象外）。改行を含む式も対象外。
// バックスラッシュとその次の文字は組のまま各部分に保持する（後段で解釈するため）。
// フラグが g と数字以外、置換文字列に未対応のエスケープがあれば null。
// 戻り値型の Pick<SedEditInfo, ...> は「SedEditInfo から指定したプロパティだけを取り出した型」。
function parseSubstitution(
  expression: string,
): Pick<SedEditInfo, 'pattern' | 'replacement' | 'flags'> | null {
  if (/[\r\n]/.test(expression)) {
    return null;
  }
  if (!expression.startsWith('s/')) {
    return null;
  }

  const rest = expression.slice(2);
  let pattern = '';
  let replacement = '';
  let flags = '';
  let state: 'pattern' | 'replacement' | 'flags' = 'pattern';

  for (let i = 0; i < rest.length; i++) {
    const char = rest[i]!;
    if (char === '\\' && i + 1 < rest.length) {
      const escaped = char + rest[i + 1]!;
      if (state === 'pattern') {
        pattern += escaped;
      } else if (state === 'replacement') {
        replacement += escaped;
      } else {
        flags += escaped;
      }
      i++;
      continue;
    }

    if (char === '/') {
      if (state === 'pattern') {
        state = 'replacement';
      } else if (state === 'replacement') {
        state = 'flags';
      } else {
        return null;
      }
      continue;
    }

    if (state === 'pattern') {
      pattern += char;
    } else if (state === 'replacement') {
      replacement += char;
    } else {
      flags += char;
    }
  }

  if (
    !pattern ||
    state !== 'flags' ||
    !isSupportedFlags(flags) ||
    hasUnsupportedReplacementEscape(replacement)
  ) {
    return null;
  }

  return { pattern, replacement, flags };
}

// 【補足】対応するフラグは g と「N 番目の一致だけ置換」を表す正の整数（1 つまで、先頭 0 不可）のみ。
function isSupportedFlags(flags: string): boolean {
  if (!/^[g0-9]*$/.test(flags)) {
    return false;
  }

  const digitRuns = flags.match(/\d+/g) ?? [];
  if (digitRuns.length > 1) {
    return false;
  }
  if (digitRuns.length === 0) {
    return true;
  }
  return /^[1-9][0-9]*$/.test(digitRuns[0]!);
}

// 【補足】置換文字列で対応するエスケープは `\\` `\/` `\&` `\1`〜`\9` のみ。
// `\n`（GNU sed では改行）や `\U`（大文字化）などは buildReplacement で再現できないので拒否する。
function hasUnsupportedReplacementEscape(replacement: string): boolean {
  for (let i = 0; i < replacement.length; i++) {
    if (replacement[i] !== '\\') {
      continue;
    }
    const next = replacement[i + 1];
    if (next === undefined || !/[\\/&1-9]/.test(next)) {
      return true;
    }
    i++;
  }
  return false;
}

// 【補足】ファイル内容 content に sed の置換を適用した結果を返す（ディスクには書かない）。
// sed は行単位で処理するので、content を改行で分割し（`split(/(\n)/)` は区切りの改行も配列に残す）、
// 偶数番目（行本体）だけに replaceLine() を適用して再結合する。末尾が改行で終わる場合、
// split の最後に生じる空要素は処理対象から外す（その直前の '\n' 要素はそのまま残る）。
// フラグ 's'（dotAll）で `.` が改行にも一致するが、行ごとに処理するので行をまたぐことはない。
// 正規表現の実行時エラーは "sed pattern simulation failed" として投げ、呼び出し元
// （packages/core/src/tools/shell.ts の prepareSedEdit）で SedEditSimulationError に包まれる。
export function applySedSubstitution(
  content: string,
  sedInfo: SedEditInfo,
): string {
  if (content.length === 0) {
    return '';
  }

  const jsPattern = toJavascriptPattern(sedInfo);
  const occurrence = getOccurrence(sedInfo.flags);
  const replaceAll = sedInfo.flags.includes('g');

  try {
    const globalRegex = new RegExp(jsPattern, 'gsu');
    const parts = content.split(/(\n)/);
    const processableParts = content.endsWith('\n')
      ? parts.slice(0, -1)
      : parts;
    return processableParts
      .map((part, index) => {
        if (index % 2 === 1) {
          return part;
        }
        return replaceLine(part, globalRegex, sedInfo.replacement, {
          occurrence,
          replaceAll,
        });
      })
      .join('');
  } catch (err) {
    throw new Error(`sed pattern simulation failed: ${getErrorMessage(err)}`);
  }
}

// 【補足】sed のパターン（BRE または ERE）を JS 正規表現のソース文字列へ変換する。
// 主な変換規則:
// - `\/` は区切り文字のエスケープなので `/` に戻す（unescapeSedDelimiter）。
// - 文字クラス `[...]` 内のバックスラッシュはリテラル（`\\\\` に変換）。クラス外の単独の `]` もリテラル化。
// - ERE（-E）はほぼ JS と同じなのでエスケープ組をそのまま写す。
// - BRE では `\(` → `(` のように、エスケープ付きが演算子・エスケープなしがリテラルという規則を JS 向けに反転する。
// - BRE で先頭以外の `^`、末尾以外の `$` はリテラル扱い（`\^` / `\$` に変換）。
function toJavascriptPattern(sedInfo: SedEditInfo): string {
  const pattern = unescapeSedDelimiter(sedInfo.pattern);

  let jsPattern = '';
  let inCharacterClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i]!;
    if (inCharacterClass) {
      // A backslash inside a bracket expression is a literal member in BRE
      // and ERE alike, not an escape as in JS.
      // ブラケット表現内のバックスラッシュは BRE でも ERE でもリテラルのメンバーであり、
      // JS のようなエスケープではない。
      if (char === '\\') {
        jsPattern += '\\\\';
        continue;
      }
      if (char === ']') {
        inCharacterClass = false;
      }
      jsPattern += char;
      continue;
    }

    if (char === '[') {
      inCharacterClass = true;
      jsPattern += char;
      continue;
    }

    if (char === ']') {
      jsPattern += '\\]';
      continue;
    }

    if (sedInfo.extendedRegex) {
      if (char === '\\' && i + 1 < pattern.length) {
        jsPattern += char + pattern[i + 1]!;
        i++;
      } else {
        jsPattern += char;
      }
      continue;
    }

    if (char === '\\' && i + 1 < pattern.length) {
      const next = pattern[i + 1]!;
      if (BRE_OPERATORS.has(next)) {
        jsPattern += next;
      } else if (next === '\\') {
        jsPattern += '\\\\';
      } else {
        jsPattern += char + next;
      }
      i++;
      continue;
    }

    if (char === '^' && i !== 0) {
      jsPattern += '\\^';
      continue;
    }
    if (char === '$' && i !== pattern.length - 1) {
      jsPattern += '\\$';
      continue;
    }

    jsPattern += BRE_OPERATORS.has(char) ? `\\${char}` : char;
  }
  return jsPattern;
}

// 【補足】`\/`（区切り文字 `/` のエスケープ）を `/` に戻す。その他はそのまま。
function unescapeSedDelimiter(pattern: string): string {
  let result = '';
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i]!;
    if (char === '\\' && pattern[i + 1] === '/') {
      result += '/';
      i++;
      continue;
    }
    result += char;
  }
  return result;
}

// 【補足】フラグ中の数値（N 番目の一致だけ置換）を取り出す。無ければ null。
function getOccurrence(flags: string): number | null {
  const match = flags.match(/[1-9][0-9]*/);
  return match ? Number(match[0]) : null;
}

function replaceLine(
  line: string,
  globalRegex: RegExp,
  replacement: string,
  options: {
    occurrence: number | null;
    replaceAll: boolean;
  },
): string {
  // 【補足】1 行に対して置換を行う。String.prototype.replace の置換関数は一致ごとに呼ばれ、
  // 引数は (一致全体, キャプチャ1, ..., オフセット, 元文字列) の順（名前付きグループが無い場合）。
  // - 直前の空でない一致の直後に続く空一致は、sed と同様に数えずスキップする（例: `s/x*/-/g` の挙動合わせ）。
  // - 置換するか: N 指定なしなら g で全件 / なしで最初の 1 件、N 指定ありなら g で N 件目以降 / なしで N 件目のみ。
  // - 置換しない一致は元の文字列をそのまま返す。
  let seen = 0;
  let lastMatchWasNonEmpty = false;
  let lastMatchEnd = -1;
  globalRegex.lastIndex = 0;

  return line.replace(globalRegex, (...args: unknown[]) => {
    const match = String(args[0]);
    const offset = Number(args[args.length - 2]);
    if (
      match.length === 0 &&
      offset === lastMatchEnd &&
      seen > 0 &&
      lastMatchWasNonEmpty
    ) {
      return '';
    }

    seen++;
    lastMatchWasNonEmpty = match.length > 0;
    lastMatchEnd = offset + match.length;
    const shouldReplace =
      options.occurrence === null
        ? options.replaceAll || seen === 1
        : options.replaceAll
          ? seen >= options.occurrence
          : seen === options.occurrence;
    if (!shouldReplace) {
      return String(args[0]);
    }

    const captures = args
      .slice(1, -2)
      .map((value) => (value === undefined ? '' : String(value)));
    return buildReplacement(match, captures, replacement);
  });
}

// 【補足】sed の置換文字列を実際の文字列に展開する。
// `&` → 一致全体、`\1`〜`\9` → キャプチャ（存在しなければ空文字）、`\&` `\/` `\\` → それぞれのリテラル。
// JS の replace の `$1` 記法は使わず手作業で組み立てるので、置換文字列中の `$` もリテラルのまま扱われる。
function buildReplacement(
  match: string,
  captures: readonly string[],
  replacement: string,
): string {
  let result = '';
  for (let i = 0; i < replacement.length; i++) {
    const char = replacement[i]!;
    if (char === '\\' && i + 1 < replacement.length) {
      const next = replacement[i + 1]!;
      if (next === '/') {
        result += '/';
      } else if (next === '&') {
        result += '&';
      } else if (next === '\\') {
        result += '\\';
      } else if (next >= '1' && next <= '9') {
        result += captures[Number(next) - 1] ?? '';
      } else {
        result += char + next;
      }
      i++;
      continue;
    }

    result += char === '&' ? match : char;
  }
  return result;
}
