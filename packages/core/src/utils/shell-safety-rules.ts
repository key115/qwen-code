/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: シェルコマンドの安全性（読み取り専用か / ファイルに書き込むか）を
// 判定するための規則集。特に `sed` と `awk` は、スクリプトの中身次第で読み取りにも書き込みにもなる
// （例: `sed -n 1p` は読み取り専用、`sed -i` や `s/a/b/w out` は書き込み）ので、引数とスクリプトを
// 簡易的に字句解析して 3 値で分類する。
// 呼び出し元: packages/core/src/utils/shellReadOnlyChecker.ts（読み取り専用コマンドの自動許可判定）と
// packages/core/src/utils/shellAstParser.ts（AST ベースの安全性判定）。
// 設計方針: 確実に判断できないものはすべて 'unknown' に倒す（安全側＝権限確認をユーザーに求める）。

// 【補足】判定結果の 3 値:
// - 'read-only': 確実にファイルを変更しない
// - 'write': 確実にファイルへ書き込む
// - 'unknown': 判断できない（外部コマンド実行・別ファイル読み込み・未知のオプション等を含む）
export type SedScriptSafety = 'read-only' | 'write' | 'unknown';
export type AwkScriptSafety = SedScriptSafety;

// 【補足】正規表現定数:
// - SED_ADDRESS / SED_ADDRESS_AT: sed のアドレス部（`5`、`1,$`、`/pattern/`）にマッチ。
//   `_AT` は sticky フラグ `y` 付きで、lastIndex の位置から照合する（スクリプト途中の各コマンド用）。
// - SAFE_SED_COMMAND: 読み取り専用とみなせる sed の 1 文字コマンド（d, p, n, q, = など）。
// - SAFE_SUBSTITUTION_FLAGS: `s///` の安全なフラグ（数値・g・I・p・M のみ）。
// - SAFE_SED_OPTION: 安全な sed オプション（-n, -E 等）。SED_VALUE_OPTIONS: 値を取るオプション。
// - AWK_STATIC_WRITE: `print ... > "file"` のように固定ファイル名へリダイレクトする文。
// - AWK_UNKNOWN_OPERATION: system() / close() / getline（外部コマンド実行やファイル読み込みが可能）。
// - AWK_PRINT: print / printf の出現。
const SED_ADDRESS =
  /^\s*(?:(?:\d+|\$)(?:\s*,\s*(?:\d+|\$))?|\/(?:\\[\s\S]|[^/\\])*\/)?\s*/;
const SED_ADDRESS_AT =
  /\s*(?:(?:\d+|\$)(?:\s*,\s*(?:\d+|\$))?|\/(?:\\[\s\S]|[^/\\])*\/)?\s*/y;
const SAFE_SED_COMMAND = /^[dDgGhHlnNpPqQxz=]$/;
const SAFE_SUBSTITUTION_FLAGS = /^[0-9gIpM]*$/;
const SAFE_SED_OPTION =
  /^(?:-[nElrsuz]|--(?:quiet|silent|line-length(?:=.*)?))$/;
const SED_VALUE_OPTIONS = '-f --file -e --expression -l --line-length'.split(
  ' ',
);
const AWK_STATIC_WRITE =
  /^\s*(?:print|printf)\b(?!\s*\()(?:(?:"(?:\\[\s\S]|[^"\\])*")|[^">|])*>>?\s*"[^"]*"\s*$/;
const AWK_UNKNOWN_OPERATION = /(?:system|close)\s*\(|getline\b/;
const AWK_PRINT = /\b(?:print|printf)\b/;

// 【補足】start から区切り文字 delimiter までを走査し（バックスラッシュによるエスケープを考慮）、
// 区切り文字の直後の位置を返す。見つからなければ -1。`s/pat/rep/flags` の各区間の境界を求めるのに使う。
function scanDelimitedSection(
  script: string,
  start: number,
  delimiter: string,
): number {
  let escaped = false;
  for (let i = start; i < script.length; i++) {
    const char = script[i]!;
    if (escaped) {
      escaped = false;
    } else if (char === '\\') {
      escaped = true;
    } else if (char === delimiter) {
      return i + 1;
    }
  }
  return -1;
}

// 【補足】sed の「1 コマンド分」（`;` や改行で区切られた 1 つ）を分類する。
// 手順:
// 1. compatibilityUnknown: エスケープされていない `e` / `w` / `r` の直後に空白があるか。
//    GNU sed ではこれらがコマンドやフラグとして解釈され得る（e=コマンド実行, w=書き込み, r=読み込み）
//    ため、他の判定が安全でも最終的に 'unknown' にする保守的なチェック。
// 2. アドレス部を読み飛ばし、コマンド文字を取り出す（アドレスのみなら読み取り専用）。
// 3. w / W（ファイル書き込み）はファイル名があれば 'write'、e / E / r / R は 'unknown'。
// 4. s（置換）は区切り文字で pattern / replacement / flags に分け、フラグに w があれば 'write'、
//    e（実行）等が含まれる・未知のフラグなら 'unknown'。
// 5. それ以外は安全なコマンド一覧に含まれるかどうかで判定する。
function classifySingleSedCommandSafety(script: string): SedScriptSafety {
  const compatibilityUnknown = /(?:^|[^\\])[ewr]\s/.test(script);
  const commandOffset = SED_ADDRESS.exec(script)?.[0].length ?? 0;
  if (commandOffset === script.length) return 'read-only';

  const command = script[commandOffset]!;
  if (command === 'w' || command === 'W')
    return script.slice(commandOffset + 1).trim() ? 'write' : 'unknown';
  if (/[eErR]/.test(command)) return 'unknown';

  if (command === 's') {
    const delimiter = script[commandOffset + 1];
    if (!delimiter || delimiter === '\\' || /\s/.test(delimiter))
      return 'unknown';
    const replacementStart = scanDelimitedSection(
      script,
      commandOffset + 2,
      delimiter,
    );
    if (replacementStart < 0) return 'unknown';
    const flagsStart = scanDelimitedSection(
      script,
      replacementStart,
      delimiter,
    );
    if (flagsStart < 0) return 'unknown';

    const flags = script.slice(flagsStart).trim();
    if (/[;\n{}]/.test(flags)) return 'unknown';
    const writeFlag = flags.indexOf('w');
    if (writeFlag >= 0)
      return flags.slice(writeFlag + 1).trim() ? 'write' : 'unknown';
    if (/[eErRwW]/.test(flags)) return 'unknown';
    if (!SAFE_SUBSTITUTION_FLAGS.test(flags)) return 'unknown';
    return compatibilityUnknown ? 'unknown' : 'read-only';
  }

  if (/[;\n{}]/.test(script.slice(commandOffset + 1))) return 'unknown';
  if (!SAFE_SED_COMMAND.test(command)) return 'unknown';
  return compatibilityUnknown ? 'unknown' : 'read-only';
}

// 【補足】start 以降で最初のコマンド区切り（`;` または改行）の位置を返す。無ければ末尾。
function nextSedSeparator(script: string, start: number): number {
  for (let i = start; i < script.length; i++) {
    if (script[i] === ';' || script[i] === '\n') return i;
  }
  return script.length;
}

// 【補足】複数コマンドを含む sed スクリプト全体を分類する。
// 先頭から 1 コマンドずつ切り出して classifySingleSedCommandSafety() で判定し、
// 1 つでも 'write' があれば即 'write'、'unknown' があれば最終結果を 'unknown' に格下げする。
// `s` コマンドは置換文字列中に `;` を含み得るので、区切り文字の区間を飛ばしてから区切りを探す。
// w / W はファイル名が行末まで続く（`;` を含められる）ため、残り全体を 1 コマンドとして判定する。
export function classifySedScriptSafety(script: string): SedScriptSafety {
  let result: SedScriptSafety = 'read-only';
  let start = 0;
  while (start < script.length) {
    SED_ADDRESS_AT.lastIndex = start;
    const address = SED_ADDRESS_AT.exec(script);
    if (!address) return 'unknown';
    const commandOffset = SED_ADDRESS_AT.lastIndex;
    if (commandOffset === script.length) return result;
    const command = script[commandOffset]!;

    if (command === 'w' || command === 'W') {
      const writer = classifySingleSedCommandSafety(script.slice(start));
      return writer === 'write' ? 'write' : 'unknown';
    }
    if (/[eErR]/.test(command)) return 'unknown';
    if (command !== 's' && !SAFE_SED_COMMAND.test(command)) return 'unknown';

    let separator: number;
    if (command === 's') {
      const delimiter = script[commandOffset + 1];
      if (!delimiter || delimiter === '\\' || /\s/.test(delimiter))
        return 'unknown';
      const replacementStart = scanDelimitedSection(
        script,
        commandOffset + 2,
        delimiter,
      );
      if (replacementStart < 0) return 'unknown';
      const flagsStart = scanDelimitedSection(
        script,
        replacementStart,
        delimiter,
      );
      if (flagsStart < 0) return 'unknown';
      separator = nextSedSeparator(script, flagsStart);
    } else {
      separator = nextSedSeparator(script, commandOffset + 1);
    }

    const current = classifySingleSedCommandSafety(
      script.slice(start, separator),
    );
    if (current === 'write') return 'write';
    if (current === 'unknown') result = 'unknown';
    if (separator === script.length) return result;
    start = separator + 1;
  }
  return result;
}

// 【補足】`sed` コマンドの引数配列（コマンド名 `sed` 自体は除く）全体を分類する。
// 手順:
// 1. `--help` / `--version` があれば 'unknown'（他オプションの値として現れた場合を除く）。
// 2. `-i` / `--in-place`（ファイルをその場で書き換え）があれば即 'write'。
// 3. スクリプトを収集する: `-e`/`--expression` の値、または最初の非オプション引数。
//    `-f`（スクリプトファイル読み込み）や未知のオプションは中身を確認できないので 'unknown'。
// 4. 各スクリプトを classifySedScriptSafety() で判定する。
// 5. 残りの引数（ファイル名等）にも `e `/`w `/`r ` 風の並びがあれば保守的に 'unknown'。
// 呼び出し元: packages/core/src/utils/shellReadOnlyChecker.ts、shellAstParser.ts。
export function classifySedCommandSafety(args: string[]): SedScriptSafety {
  const terminator = args.indexOf('--');
  const options = args.slice(0, terminator < 0 ? args.length : terminator);
  if (
    options.some(
      (arg, index) =>
        /^(?:--help|--version)$/i.test(arg) &&
        !SED_VALUE_OPTIONS.includes(options[index - 1]!),
    )
  )
    return 'unknown';

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--') break;
    if (SED_VALUE_OPTIONS.includes(arg)) i++;
    else if (/^-[nErsuz]*e.+/.test(arg)) continue;
    else if (/^(?:-[nErsuz]*[iI]|--in-place(?:=|$))/.test(arg)) return 'write';
  }

  const scripts: string[] = [];
  const scriptArguments = new Set<number>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--') {
      if (scripts.length === 0) {
        const script = args[i + 1];
        if (script === undefined || script.startsWith('-')) return 'unknown';
        scripts.push(script);
        scriptArguments.add(i + 1);
      }
      break;
    }
    if (/^(?:-l|--line-length)$/.test(arg) && !args[++i]) return 'unknown';
    if (/^(?:-f|--file(?:=|$))/.test(arg)) return 'unknown';
    if (arg === '-e' || arg === '--expression') {
      const script = args[++i];
      if (!script || script.startsWith('-')) return 'unknown';
      scripts.push(script);
      scriptArguments.add(i);
    } else if (/^(?:-e.+|--expression=)/.test(arg)) {
      const script = arg.slice(arg.startsWith('-e') ? 2 : 13);
      if (script.startsWith('-')) return 'unknown';
      scripts.push(script);
      scriptArguments.add(i);
    } else if (arg.startsWith('-') && !SAFE_SED_OPTION.test(arg)) {
      return 'unknown';
    } else if (!arg.startsWith('-') && scripts.length === 0) {
      scripts.push(arg);
      scriptArguments.add(i);
    }
  }

  let result: SedScriptSafety = 'read-only';
  for (const script of scripts) {
    const current = classifySedScriptSafety(script);
    if (current === 'write') return 'write';
    if (current === 'unknown') result = 'unknown';
  }
  const remainingArgs = args.filter((_, index) => !scriptArguments.has(index));
  return /(?:^|[^\\])[ewr]\s/.test(remainingArgs.join(' '))
    ? 'unknown'
    : result;
}

// 【補足】awk プログラムを文（statement）単位に分割する簡易字句解析器。
// 文字列リテラル（"..."）と正規表現リテラル（/.../）の内部では区切りとみなさず、
// `;` `{` `}` 改行で文を区切り、`#` 以降の行末までのコメントは捨てる。
// `/` は直前の有意な文字から「正規表現の開始」か「除算」かを推定する。推定できない `/`（除算の可能性）
// が出たら ambiguousSlash を立て、gawk 拡張の `@`（@include 等）があれば unsupportedAt を立てる。
// これらのフラグは呼び出し元で「確実な判定ができない」根拠として使われる。
function splitAwkStatements(script: string): {
  statements: string[];
  ambiguousSlash: boolean;
  unsupportedAt: boolean;
} {
  const statements: string[] = [];
  let ambiguousSlash = false;
  let unsupportedAt = false;
  let start = 0;
  let escaped = false;
  let inString = false;
  let inRegex = false;
  let previousSignificant = '';

  for (let i = 0; i < script.length; i++) {
    const char = script[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if ((inString || inRegex) && char === '\\') {
      escaped = true;
      continue;
    }
    if (inString) {
      if (char === '"') inString = false;
      continue;
    }
    if (inRegex) {
      if (char === '/') inRegex = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (
      char === '/' &&
      (!previousSignificant || '({[=,:;!~?&|'.includes(previousSignificant))
    ) {
      inRegex = true;
      continue;
    }
    if (char === '/') ambiguousSlash = true;
    if (char === '@') unsupportedAt = true;
    if (char === '#') {
      statements.push(script.slice(start, i));
      const newline = script.indexOf('\n', i + 1);
      if (newline < 0) return { statements, ambiguousSlash, unsupportedAt };
      start = newline + 1;
      i = newline;
      previousSignificant = '\n';
      continue;
    }
    if (/[;{}\n]/.test(char)) {
      statements.push(script.slice(start, i));
      start = i + 1;
      previousSignificant = char;
      continue;
    }
    if (!/\s/.test(char)) previousSignificant = char;
  }
  statements.push(script.slice(start));
  return { statements, ambiguousSlash, unsupportedAt };
}

// 【補足】awk プログラム文字列を分類する。
// - 字句解析が曖昧でなく、`print > "file"` 形式の文があれば 'write'。
// - gawk の `@` 構文、system() / close() / getline があれば 'unknown'。
// - print と `>` / `|`（リダイレクトやパイプの可能性）が共存していれば 'unknown'。
// - それ以外は 'read-only'。
export function classifyAwkScriptSafety(script: string): AwkScriptSafety {
  const { statements, ambiguousSlash, unsupportedAt } =
    splitAwkStatements(script);
  if (
    !ambiguousSlash &&
    statements.some((statement) => AWK_STATIC_WRITE.test(statement))
  )
    return 'write';
  if (unsupportedAt || AWK_UNKNOWN_OPERATION.test(script)) return 'unknown';
  return AWK_PRINT.test(script) && /[>|]/.test(script)
    ? 'unknown'
    : 'read-only';
}

// 【補足】`awk` コマンドの引数配列全体を分類する。
// `-F`（区切り文字）/ `-v`（変数定義）とその値を読み飛ばし、最初の非オプション引数をプログラムとみなす。
// 未知のオプション（`-f` によるプログラムファイル読み込み等）は 'unknown'。プログラムが無ければ 'read-only'。
// プログラム単体が読み取り専用でも、引数全体を連結して再判定し、他の引数（`-v` の値など）に
// 危険な要素が紛れていないかを確認する（その場合は 'unknown'）。
export function classifyAwkCommandSafety(args: string[]): AwkScriptSafety {
  let programIndex = -1;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--') {
      programIndex = i + 1;
      break;
    }
    if (arg === '-F' || arg === '-v') {
      if (!args[++i]) return 'unknown';
      continue;
    }
    if (/^-[Fv].+/.test(arg)) continue;
    if (arg.startsWith('-')) return 'unknown';
    programIndex = i;
    break;
  }
  if (programIndex < 0) return 'read-only';
  const program = args[programIndex];
  if (program === undefined) return 'unknown';
  const result = classifyAwkScriptSafety(program);
  if (result !== 'read-only') return result;
  return classifyAwkScriptSafety(args.join(' ')) === 'read-only'
    ? 'read-only'
    : 'unknown';
}

// 【補足】テキストにシェルのブレース展開（`{a,b}` や `{1..3}`）が含まれ得るかを判定する。
// ブレース内にカンマ、または連続した `..` があれば true。ブレース展開は 1 つの引数を複数の引数
// （別のファイル名など）に化けさせるため、引数を静的に検査する安全性判定では危険信号になる。
// 呼び出し元: packages/core/src/utils/shellReadOnlyChecker.ts。
export function hasShellBraceExpansion(text: string): boolean {
  let braceDepth = 0;
  let previousDot = false;
  for (const char of text) {
    if (char === '{') {
      braceDepth++;
      previousDot = false;
    } else if (char === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
      previousDot = false;
    } else if (braceDepth > 0) {
      if (char === ',' || (char === '.' && previousDot)) return true;
      previousDot = char === '.';
    }
  }
  return false;
}

// 【補足】グロブ（`*` `?` `[`）またはブレース展開を含むかを判定する。
// 呼び出し元: packages/core/src/utils/shellAstParser.ts（展開後の引数が静的に分からない語の検出）。
export function hasShellPatternExpansion(text: string): boolean {
  return /[[*?]/.test(text) || hasShellBraceExpansion(text);
}
