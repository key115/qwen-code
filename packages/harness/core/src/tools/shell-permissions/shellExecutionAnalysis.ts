/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// シェルコマンドの中で「実際に実行されるコマンド」を、ラッパー（env, timeout, sudo 等）、
// インタプリタ（`bash -c '...'`）、コマンド置換（`$(...)`）、`find -exec` などを辿って再帰的に列挙する。
// 結果は ShellExecution（トークン配列）の一覧で、次の判定に使われる:
// - dangerousRemoval.ts: `rm -rf $HOME/*` のような危険な削除の検出
// - shellReadOnlyValidation.ts: 読み取り専用判定（入れ子の中まで見る）
// - dangerousCommandDetection.ts、permissions/permission-modes/auto/auto-review-policy.ts
// 変数や置換は値が静的には分からないため、私用領域（Private Use Area）の特殊文字
// （EMPTY_VAR / POSITIONAL / SUBSTITUTION）に置き換えてから解析する。
import { parse, type ParseEntry } from 'shell-quote';
import type { ShellCommandAnalysis } from './shellCommandAnalysis.js';
import { readShellSyntax, removeShellContinuations } from './shellSyntax.js';
import {
  SHELL_INTERPRETERS as SHELLS,
  SHELL_WRAPPERS as WRAPPERS,
  normalizeShellCommandName as commandName,
} from './shellStringAnalysis.js';

/** More substitutions than this and the command is refused unanalysed. （置換がこの数を超えるコマンドは、解析せずに拒否（確認要求）する） */
export const MAX_SUBSTITUTIONS = 64;
/** `sh -c` bodies and substitutions are followed this many levels deep. （`sh -c` の本体や置換は、この深さまで辿る） */
export const MAX_NESTING = 3;

// Private-use sentinels: what a token contained before static analysis
// replaced it. They survive shell-quote as literal characters.
// 私用領域の目印文字（sentinel）: 静的解析で置き換える前にトークンが何を含んでいたかを表す。
// shell-quote を通してもただの文字として残る。
// 【補足】例: `rm -rf $DIR/` は `rm -rf \uE000/` になり、「変数が空なら / を消す」危険を検出できる。
/** A variable that may expand to the empty string. （空文字列に展開されうる変数） */
export const EMPTY_VAR = '\uE000';
/** A positional parameter (`$1`, `$@`, `$*`). （位置パラメータ） */
export const POSITIONAL = '\uE001';
/** A command or process substitution. （コマンド置換またはプロセス置換） */
export const SUBSTITUTION = '\uE002';

export const REMOVAL_COMMANDS = new Set(['rm', 'rmdir']);

/** Wrappers that hand their arguments to a shell as one script. （引数をまとめて 1 つのスクリプトとしてシェルに渡すラッパー） */
const SCRIPT_WRAPPERS = new Set(['eval', 'watch', 'parallel']);

// 【補足】コマンド名の前に現れうるシェルの予約語。実行されるコマンド名を探すときに読み飛ばす。
const SHELL_KEYWORDS = new Set([
  'do',
  'then',
  'else',
  'elif',
  'if',
  'while',
  'until',
  '!',
  '{',
  '}',
  'coproc',
]);

export const DIRECTORY_CHANGERS = new Set(['cd', 'pushd', 'popd']);

// 【補足】find が別コマンドを実行する式（-exec 等）。その後ろ（`;` か `+` まで）を入れ子コマンドとして扱う。
const FIND_EXEC_PRIMARIES = new Set(['-exec', '-execdir', '-ok', '-okdir']);

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=/;

/** A named variable, with its `${NAME:-default}` default when it has one. （名前付き変数。`${NAME:-default}` の既定値があればそれも取り出す） */
const NAMED_VAR = /^([A-Za-z_][A-Za-z0-9_]*)(?::?-(.*))?$/s;
const POSITIONAL_VAR = /^(?:[0-9]+|[@*])(?::?-(.*))?$/s;

/** Occurrences of `$(` and backtick substitutions outside single quotes. （シングルクォート外の `$(` とバッククォート置換の出現数。`$((` 算術展開は数えない） */
export function countSubstitutions(text: string): number {
  let count = 0;
  let backticks = 0;
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\' && !inSingle) {
      i++;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (inSingle) continue;
    if (ch === '`') backticks++;
    if (ch === '$' && text[i + 1] === '(' && text[i + 2] !== '(') count++;
  }
  return count + Math.ceil(backticks / 2);
}

/**
 * Replace every `$(...)`, `<(...)`, `>(...)` and backtick substitution with a
 * sentinel and hand back their bodies. Quote-aware; nested parentheses are
 * matched by depth. Runs on the raw text, so it needs no parser and is the
 * same on a cold start.
 *
 * 日本語
 * すべての `$(...)`, `<(...)`, `>(...)` とバッククォート置換を目印文字（SUBSTITUTION）に置き換え、
 * それらの中身（本体）を返す。クォートを考慮し、入れ子の括弧は深さで対応を取る。
 * 生のテキストに対して動くのでパーサー不要で、コールドスタート時（tree-sitter 未ロード時）でも結果が同じ。
 * 【補足】戻り値 masked は置換を除いた外側のコマンド、inner は後で再帰解析する置換の中身。
 * 例: `rm $(cat list)` → masked = `rm \uE002`, inner = ['cat list']
 */
function maskSubstitutions(text: string): { masked: string; inner: string[] } {
  const inner: string[] = [];
  let out = '';
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\' && !inSingle) {
      out += ch + (text[i + 1] ?? '');
      i++;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      out += ch;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      out += ch;
      continue;
    }
    if (inSingle) {
      out += ch;
      continue;
    }
    if (ch === '`') {
      const end = text.indexOf('`', i + 1);
      if (end === -1) {
        out += SUBSTITUTION;
        break;
      }
      inner.push(text.slice(i + 1, end));
      out += SUBSTITUTION;
      i = end;
      continue;
    }
    const opensSubstitution =
      (ch === '$' || ch === '<' || ch === '>') &&
      text[i + 1] === '(' &&
      !(ch === '$' && text[i + 2] === '(');
    if (opensSubstitution) {
      let depth = 0;
      let j = i + 1;
      for (; j < text.length; j++) {
        if (text[j] === '(') depth++;
        else if (text[j] === ')') {
          depth--;
          if (depth === 0) break;
        }
      }
      inner.push(text.slice(i + 2, j));
      out += SUBSTITUTION;
      i = j;
      continue;
    }
    out += ch;
  }
  return { masked: out, inner };
}

/** A shell-quote token: a word, an operator (globs carry their pattern), or a comment. （shell-quote のトークン: 単語、演算子（glob はパターンを持つ）、またはコメント） */
type Token = string | { op: string; pattern?: string } | { comment: string };

/**
 * Tokenize one candidate and split it into simple commands on control
 * operators. Variables become sentinels so their presence survives quoting.
 *
 * 日本語
 * 1 つの候補文字列をトークン化し、制御演算子で単純コマンドに分割する。
 * 変数は目印文字に置き換えるので、クォートされていても「変数があった」ことが残る。
 * 【補足】リダイレクト演算子（>, < など）の直後のトークン（リダイレクト先）は skipNext でコマンド引数から除外する。
 * @param positionalMayBeEmpty 【補足】true なら $1 等を「空かもしれない」（EMPTY_VAR）として扱う。
 */
function tokenizeSimpleCommands(
  text: string,
  positionalMayBeEmpty: boolean,
): string[][] {
  // shell-quote treats a newline as part of a token; the shell treats it as
  // a separator.
  // shell-quote は改行をトークンの一部とみなすが、シェルは区切りとみなすため、先に行分割する。
  const lines = splitUnquotedNewlines(text);
  const commands: string[][] = [];
  for (const line of lines) {
    let entries: ParseEntry[];
    try {
      entries = parse(line, (key: string) =>
        substituteVariable(key, positionalMayBeEmpty),
      );
    } catch {
      // A quoting shape shell-quote refuses is one nobody can analyse.
      // shell-quote が拒否するクォート形状は解析不能とみなし、置換（中身不明）として扱う。
      commands.push([SUBSTITUTION]);
      continue;
    }
    let current: string[] = [];
    let skipNext = false;
    for (const entry of entries as Token[]) {
      if (typeof entry === 'string') {
        if (skipNext) {
          skipNext = false;
          continue;
        }
        current.push(entry);
        continue;
      }
      if ('comment' in entry) {
        break;
      }
      const op = entry.op;
      if (op === 'glob') {
        if (skipNext) {
          skipNext = false;
          continue;
        }
        current.push(entry.pattern ?? '');
        continue;
      }
      if (
        op === '>' ||
        op === '<' ||
        op === '>>' ||
        op === '>&' ||
        op === '<&' ||
        op === '<<<'
      ) {
        skipNext = true;
        continue;
      }
      // Control operator: `&&`, `||`, `;`, `;;`, `|`, `|&`, `&`, `(`, `)`.
      // 制御演算子: ここで現在のコマンドを区切る。
      if (current.length > 0) commands.push(current);
      current = [];
      skipNext = false;
    }
    if (current.length > 0) commands.push(current);
  }
  return commands;
}

// 【補足】クォート外の改行で行に分割する（空行は除く）。tokenizeSimpleCommands() の前処理。
function splitUnquotedNewlines(text: string): string[] {
  const lines: string[] = [];
  let start = 0;
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\' && !inSingle) {
      i++;
      continue;
    }
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (ch === '\n' && !inSingle && !inDouble) {
      lines.push(text.slice(start, i));
      start = i + 1;
    }
  }
  lines.push(text.slice(start));
  return lines.filter((line) => line.trim() !== '');
}

/**
 * What a `$…` expansion is worth to static analysis. A default that is a
 * literal is taken at face value; everything else may be empty.
 *
 * 日本語
 * `$…` 展開が静的解析上どう扱われるかを決める（shell-quote の env コールバックとして使う）。
 * 既定値がリテラルならそのまま採用し、それ以外はすべて空になりうるものとして扱う。
 * 【補足】例: `${DIR:-/tmp}` → '/tmp'、`$DIR` → EMPTY_VAR、`$1` → POSITIONAL または EMPTY_VAR。
 */
function substituteVariable(
  key: string,
  positionalMayBeEmpty: boolean,
): string {
  if (key === '') {
    return SUBSTITUTION;
  }
  const named = NAMED_VAR.exec(key);
  if (named) {
    const fallback = named[2];
    if (
      fallback !== undefined &&
      fallback !== '' &&
      !fallback.startsWith('$')
    ) {
      return fallback;
    }
    return EMPTY_VAR;
  }
  const positional = POSITIONAL_VAR.exec(key);
  if (positional) {
    const fallback = positional[1];
    if (
      fallback !== undefined &&
      fallback !== '' &&
      !fallback.startsWith('$')
    ) {
      return fallback;
    }
    return positionalMayBeEmpty ? EMPTY_VAR : POSITIONAL;
  }
  // `$#`, `$?`, `$$`, `$!`, arithmetic, and anything else exotic.
  // `$#`, `$?`, `$$`, `$!`、算術展開、その他特殊なものはすべて位置パラメータ扱い。
  return POSITIONAL;
}

/** `name() {` / `function name` anywhere in the command. （コマンド中のどこかで関数を定義しているか） */
// 【補足】関数定義内では $1 等に値が入りうるので、位置パラメータを「空かもしれない」とは扱わない。
function definesFunction(command: string): boolean {
  return /(?:^|[;&|(\n])[ \t]*(?:function[ \t]+[A-Za-z_][A-Za-z0-9_]*|[A-Za-z_][A-Za-z0-9_]*[ \t]*\([ \t]*\))/.test(
    command,
  );
}

/** `set -- <something non-empty>` anywhere in the command. （コマンド中のどこかで `set --` により位置パラメータに空でない値を設定しているか） */
function setsPositional(command: string): boolean {
  return /(?:^|[;&|(\n])[ \t]*set[ \t]+--[ \t]+(?!["']{2}(?:[\s;&|]|$)|["']?\$)[^\s;&|]/.test(
    command,
  );
}

/** Script bodies a simple command hands to another interpreter. （単純コマンドが別のインタプリタに渡すスクリプト本体を取り出す） */
// 【補足】対象は 3 種類: (1) eval / watch / parallel の引数全体、(2) `bash -c '...'` の本体、
// (3) `find ... -exec cmd {} ;` の cmd 部分。呼び出し元の collectShellExecutions() が再帰解析のキューに積む。
function nestedScripts(tokens: string[]): string[] {
  const scripts: string[] = [];
  // `eval "rm -rf $X/*"`: the quoted argument is a script, not an argv.
  // `eval "rm -rf $X/*"`: クォートされた引数は引数リストではなくスクリプトそのもの。
  const first = tokens.find(
    (token) =>
      !SHELL_KEYWORDS.has(token.toLowerCase()) && !ASSIGNMENT.test(token),
  );
  if (first !== undefined && SCRIPT_WRAPPERS.has(commandName(first))) {
    const body = tokens.slice(tokens.indexOf(first) + 1).join(' ');
    if (body.trim() !== '') scripts.push(body);
  }
  const head = locateHead(tokens);
  if (!head) return scripts;
  if (SHELLS.has(head.name)) {
    for (let i = 0; i < head.args.length; i++) {
      const arg = head.args[i]!;
      if (/^-[A-Za-z]*c[A-Za-z]*$/.test(arg) || arg === '--command') {
        const body = head.args[i + 1];
        if (body !== undefined) scripts.push(body);
        break;
      }
    }
  }
  if (head.name === 'find') {
    for (let i = 0; i < head.args.length; i++) {
      if (!FIND_EXEC_PRIMARIES.has(head.args[i]!)) continue;
      const body: string[] = [];
      for (let j = i + 1; j < head.args.length; j++) {
        const arg = head.args[j]!;
        if (arg === ';' || arg === '+') break;
        body.push(arg);
      }
      if (body.length > 0) scripts.push(body.join(' '));
    }
  }
  return scripts;
}

// ============================================================================
// Head location
// （実行されるコマンド名（head）の特定）
// ============================================================================

/**
 * The executable a simple command runs, after keywords, assignments and
 * wrappers. `args` are the tokens after it.
 *
 * 日本語
 * 単純コマンドが実際に実行する実行ファイルを、予約語・変数代入・ラッパーを飛ばして特定する。
 * `args` はその後ろのトークン。
 * 【補足】例: `FOO=1 timeout 10 sudo -u root rm -rf x` → { name: 'rm', args: ['-rf', 'x'] }。
 * 見つからなければ null。dangerousRemoval.ts などでも使われる。
 */
export function locateHead(
  tokens: readonly string[],
): { name: string; args: string[] } | null {
  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i]!;
    if (
      SHELL_KEYWORDS.has(token.toLowerCase()) ||
      ASSIGNMENT.test(token) ||
      token.startsWith(EMPTY_VAR) ||
      token.startsWith(POSITIONAL)
    ) {
      i++;
      continue;
    }
    break;
  }

  // Wrappers: skip the wrapper, its options (and the value an option may
  // take), numbers such as timeout's duration, and env's assignments.
  // ラッパー: ラッパー本体、そのオプション（とオプションが取りうる値）、timeout の時間のような数値、
  // env の変数代入を読み飛ばす。
  // 【補足】オプションの次のトークンが rm やシェルなどのコマンド名なら、値ではなく実行コマンドとみなして残す。
  for (;;) {
    if (i >= tokens.length) return null;
    const name = commandName(tokens[i]!);
    if (!WRAPPERS.has(name)) break;
    i++;
    while (i < tokens.length) {
      const token = tokens[i]!;
      const tokenName = commandName(token);
      if (REMOVAL_COMMANDS.has(tokenName) || WRAPPERS.has(tokenName)) break;
      if (token === '--') {
        i++;
        break;
      }
      if (token.startsWith('-')) {
        i++;
        const value = tokens[i];
        if (
          value !== undefined &&
          !value.startsWith('-') &&
          !value.includes('=') &&
          !REMOVAL_COMMANDS.has(commandName(value)) &&
          !WRAPPERS.has(commandName(value)) &&
          !SHELLS.has(commandName(value))
        ) {
          i++;
        }
        continue;
      }
      if (
        ASSIGNMENT.test(token) ||
        /^\d/.test(token) ||
        token.startsWith(EMPTY_VAR) ||
        token.startsWith(POSITIONAL)
      ) {
        i++;
        continue;
      }
      break;
    }
  }

  if (i >= tokens.length) return null;
  return { name: commandName(tokens[i]!), args: tokens.slice(i + 1) };
}

// 【補足】実行される単純コマンド 1 件分（目印文字置換済みのトークン配列）。
export interface ShellExecution {
  tokens: string[];
}

// 【補足】同じ解析結果に対する再計算を避けるキャッシュ。WeakMap なのでキー（analysis）が
// 参照されなくなれば自動的に GC される（Java の WeakHashMap に相当）。
const executionCache = new WeakMap<ShellCommandAnalysis, ShellExecution[]>();

/** Collect executable commands, following wrappers, interpreters, and substitutions recursively. （ラッパー・インタプリタ・置換を再帰的に辿り、実行されるコマンドを収集する） */
// 【補足】幅優先探索（BFS）で処理する:
// 1. キューの初期値: トップレベルセグメント（深さ 0）、パーサーが抽出したコマンドと埋め込みスクリプト（深さ 1）。
// 2. 各テキストを tree-sitter で再解析し、置換を目印に置き換え（maskSubstitutions）、中身は深さ+1 で積む。
// 3. 外側を単純コマンドに分割して executions に追加し、`bash -c` 等の本体も深さ+1 で積む。
// 4. 深さ MAX_NESTING に達したらそれ以上は辿らない。`深さ:テキスト` の組で重複を排除する。
export function collectShellExecutions(
  command: string,
  analysis: ShellCommandAnalysis,
): ShellExecution[] {
  const cached = executionCache.get(analysis);
  if (cached) return cached;
  const positionalMayBeEmpty =
    !definesFunction(command) && !setsPositional(command);
  const roots = analysis.topLevelSegments;
  const queue = [
    ...roots.map((text) => ({ text, depth: 0 })),
    ...(analysis.syntax?.commands ?? [])
      // Deduplicate complete candidates only; matching argument text does not cover an execution node.
      // 完全一致する候補だけ重複排除する。引数のテキストが一致しても、実行ノードを網羅したことにはならない。
      .filter((text) => !roots.includes(text))
      .map((text) => ({ text, depth: 1 })),
    ...(analysis.syntax?.embeddedScripts ?? []).map((text) => ({
      text,
      depth: 1,
    })),
  ];
  const executions: ShellExecution[] = [];
  const seen = new Set<string>();
  while (queue.length > 0) {
    const { text, depth } = queue.shift()!;
    const key = `${depth}:${text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const syntax = readShellSyntax(text);
    const source = syntax?.source ?? removeShellContinuations(text);
    const { masked, inner } = maskSubstitutions(source);
    if (depth < MAX_NESTING) {
      // The projection removes heredoc substitutions; restore parsed commands at every recursion level.
      // 射影（source）ではヒアドキュメント内の置換が除かれるので、各再帰レベルでパース済みコマンドを補う。
      const parsedCommands = (syntax?.commands ?? []).filter(
        (candidate) => candidate !== text && candidate !== source,
      );
      for (const sub of [
        ...inner,
        ...parsedCommands,
        ...(syntax?.embeddedScripts ?? []),
      ]) {
        queue.push({ text: sub, depth: depth + 1 });
      }
    }
    for (const tokens of tokenizeSimpleCommands(masked, positionalMayBeEmpty)) {
      executions.push({ tokens });
      if (depth < MAX_NESTING) {
        for (const nested of nestedScripts(tokens)) {
          queue.push({ text: nested, depth: depth + 1 });
        }
      }
    }
  }
  executionCache.set(analysis, executions);
  return executions;
}
