/**
 * @license
 * Copyright 2025 Qwen team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Shell command semantic analysis for permission matching.
 *
 * Analyzes simple shell commands to extract "virtual tool operations" so that
 * Read / Edit / Write / WebFetch / ListFiles permission rules can match their
 * shell equivalents and prevent bypass via the shell tool.
 *
 *
 * 日本語
 * 権限ルールとの照合に使う、シェルコマンドの意味解析です。
 * 単純なシェルコマンドから「仮想ツール操作」を取り出します。Read、Edit、Write、WebFetch、ListFiles の権限ルールをシェル上の同等の操作にも適用し、シェルツール経由での回避を防ぐためです。上の例は、ファイルの読み取り、指定ドメインへのアクセス、ファイルへの書き込みのそれぞれを示します。
 * 静的に解析できない既知の例は、シェル変数の展開、コマンド置換、インタープリターで動くスクリプト、パイプ先、複雑な動的式です。
 * @example
 *   extractShellOperations('cat /etc/passwd', '/home/user')
 *   // → [{ virtualTool: 'read_file', filePath: '/etc/passwd' }]
 *
 * @example
 *   extractShellOperations('curl https://example.com/api', '/home/user')
 *   // → [{ virtualTool: 'web_fetch', domain: 'example.com' }]
 *
 * @example
 *   extractShellOperations('echo hi > /etc/motd', '/home/user')
 *   // → [{ virtualTool: 'write_file', filePath: '/etc/motd' }]
 *
 * Known limitations (cannot be statically analysed):
 *   - Shell variable expansion: `cat $FILE`
 *   - Command substitution: `cat $(find .)`
 *   - Interpreter scripts: `python script.py`, `node x.js`
 *   - Pipe targets: `find . | xargs cat`
 *   - Complex dynamic expressions: `eval "cat $f"`
 */

import nodePath from 'node:path';
import os from 'node:os';
import {
  decodeAnsiCBytes,
  decodeAnsiCEscape,
  stripShellWrapper,
} from '../utils/shell-utils.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { splitCompoundCommandSegments } from './rule-parser.js';

const shellSemanticsDebugLogger = createDebugLogger('SHELL_SEMANTICS');

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────
//
// 日本語
// 型の定義

/**
 * A virtual file or network operation extracted from a shell command.
 * Used to match Read / Edit / Write / WebFetch / ListFiles permission rules
 * against shell commands that perform equivalent operations.
 *
 * 日本語
 * シェルコマンドから抽出した仮想のファイル操作またはネットワーク操作です。Read、Edit、Write、WebFetch、ListFiles の権限ルールを、同等の操作を行うシェルコマンドと照合するために使います。
 */
export interface ShellOperation {
  /**
   * The virtual tool this operation maps to.
   * Matches the canonical tool names used in the permission system.
   *
   * 日本語
   * この操作に対応する仮想ツールです。権限判定で使う正規ツール名に一致します。
   */
  virtualTool:
    | 'read_file'
    | 'list_directory'
    | 'edit'
    | 'write_file'
    | 'web_fetch'
    | 'grep_search';
  /** Absolute file or directory path (for file operations). （ファイルまたはディレクトリの絶対パスです（ファイル操作用）。） */
  filePath?: string;
  /** Domain name without port (for web_fetch operations). （ポートを含まないドメイン名です（web_fetch 操作用）。） */
  domain?: string;
  /**
   * True when this operation was extracted after a dynamic `cd` whose target
   * cannot be statically resolved. Consumers that enforce protected relative
   * paths should treat this as conservative signal, not as a concrete path.
   *
   * 日本語
   * この操作が、ディレクトリを静的に特定できない動的な `cd` の後で抽出された場合に true です。保護された相対パスを扱う利用側は、確定したパスではなく、安全側に判定するための手掛かりとして扱います。
   */
  cwdUnknown?: boolean;
  /**
   * True when `cwdUnknown` may affect the extracted file path. Absolute paths
   * do not depend on cwd; relative redirect/path arguments do.
   *
   * 日本語
   * `cwdUnknown` が抽出先のパスに影響し得る場合に true です。絶対パスは現在の作業ディレクトリに依存せず、相対リダイレクト先や相対パスの引数は依存します。
   */
  pathMayDependOnCwd?: boolean;
}

// ─────────────────────────────────────────────────────────────────────────────
// Tokenizer
// ─────────────────────────────────────────────────────────────────────────────
//
// 日本語
// トークン分割

/**
 * Tokenize a shell command string, respecting single/double quotes and
 * backslash escapes, splitting on unquoted whitespace.
 *
 * The input should be a single simple command (already split from compound
 * commands via `splitCompoundCommand`).
 *
 * Quote removal hides whether a `&` was typed bare: `>&1` duplicates a file
 * descriptor, but `>"&1"` and `>\&1` write a file named `&1`. When
 * `fdRedirects` is given, it receives the index of each token that starts
 * with `>&`, `1>&`, `2>&` or `<&` whose `>`/`<` and `&` were both unquoted.
 * Bash reads an unquoted `-` right after such an operator as "close" and the
 * rest of the word as an argument: `rm >&-notes.txt` closes stdout and
 * removes `notes.txt`. That rest becomes its own token after the redirect
 * token, and `fdCloses` receives the redirect token's index.
 *
 * 日本語
 * シェルコマンド文字列を、単一引用符、二重引用符、バックスラッシュによるエスケープを考慮してトークンに分割します。区切りには引用の外の空白だけを使います。
 * 入力は `splitCompoundCommand` ですでに複合コマンドから切り出した、1つの単純コマンドである必要があります。
 * 引用符を取り除くと、`&` をそのまま入力したか分からなくなります。`>&1` はファイル記述子を複製し、引用符付きまたはエスケープした例では `&1` というファイルに書き込みます。`fdRedirects` が渡された場合は、`>&`、`1>&`、`2>&`、`<&` で始まり、`>` または `<` と `&` のどちらも引用されていない各トークンの位置を記録します。
 * Bash は、そのような演算子の直後にある引用なしの `-` を「閉じる」と解釈し、単語の残りを引数にします。上の例では標準出力を閉じ、対象ファイルを削除します。残りはリダイレクトトークンに続く独立したトークンになり、`fdCloses` にはリダイレクトトークンの位置を記録します。
 */
function tokenize(
  command: string,
  fdRedirects?: Set<number>,
  fdCloses?: Set<number>,
  /** Parallel bare marks per pushed token; '1' = typed unquoted and unescaped. （追加したトークンごとの、記号がそのまま入力されたかを表す並行配列です。引用もエスケープもない場合は '1' です。） */
  bares?: string[],
): string[] {
  const tokens: string[] = [];
  let current = '';
  // One char per char of `current`: '1' if typed unquoted and unescaped.
  //
  // 日本語
  // `current` の各文字に対応する1文字です。引用もエスケープもない入力なら '1' です。
  let bare = '';
  let wordStarted = false;
  let tildeQuoted = false;
  let ansiCBytes: number[] = [];
  const flushAnsiC = () => {
    if (ansiCBytes.length === 0) return;
    const text = decodeAnsiCBytes(ansiCBytes);
    current += text;
    bare += '0'.repeat(text.length);
    ansiCBytes = [];
  };
  let inSingle = false;
  let inDouble = false;
  // `$'…'` keeps its own quote state: `\'` does not close it and `\n` is a
  // newline in the word rather than layout, so escapes decode here.
  //
  // 日本語
  // `$'…'` は専用の引用状態で処理します。`\'` は引用を閉じず、`\n` は
  // コマンドを区切る改行ではなく単語の中の改行になるため、ここでエスケープをデコードします。
  let inAnsiC = false;
  // A NUL ends the word bash builds inside an ANSI-C quote: `$'a\0b'c` is
  // the word `ac`. Once set, the scan skips to the segment's closing quote
  // without emitting anything; a following concatenation still appends.
  //
  // 日本語
  // ANSI-C 引用符の内側に NUL が現れると、Bash が組み立てる単語はそこで終わります。
  // 上の例は `ac` になります。NUL を検出すると、区間を閉じる引用符まで
  // 何も出力せずに読み飛ばします。連結される後続の文字列は引き続き追加します。
  let ansiCTruncated = false;
  let escaped = false;
  // The second `$` of `$$` (the PID) cannot open `$'…'` or `$"…"`: the
  // quote after it is an ordinary quote.
  //
  // 日本語
  // `$$`（PID）の2つ目の `$` からは `$'…'` や `$"…"` を始められません。
  // 直後の引用符は通常の引用符として扱います。
  let pendingDollar = false;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (
      !inSingle &&
      !inAnsiC &&
      !escaped &&
      ch === '\\' &&
      command[i + 1] === '\n'
    ) {
      i++;
      continue;
    }
    const afterDollar = pendingDollar;
    pendingDollar = false;

    if (inAnsiC) {
      if (ansiCTruncated) {
        // Skip an escaped character so `\'` does not read as the close.
        //
        // 日本語
        // エスケープされた文字を飛ばし、`\'` が終了引用符として扱われないようにします。
        if (ch === '\\') {
          i++;
          continue;
        }
        if (ch === "'") {
          inAnsiC = false;
          ansiCTruncated = false;
        }
        continue;
      }
      if (ch === '\\') {
        const escape = decodeAnsiCEscape(command, i);
        if (!escape) {
          ansiCBytes.push(0x5c);
          continue;
        }
        if (escape.bytes.includes(0)) {
          ansiCTruncated = true;
          i += escape.length - 1;
          continue;
        }
        for (const byte of escape.bytes) ansiCBytes.push(byte);
        i += escape.length - 1;
        continue;
      }
      if (ch === "'") {
        inAnsiC = false;
        continue;
      }
      const literal = String.fromCodePoint(command.codePointAt(i)!);
      for (const byte of Buffer.from(literal)) ansiCBytes.push(byte);
      i += literal.length - 1;
      continue;
    }

    let quoteAt = i + 1;
    while (ch === '$' && command.startsWith('\\\n', quoteAt)) quoteAt += 2;
    if (!(ch === '$' && command[quoteAt] === "'")) flushAnsiC();
    if (ch === "'" || ch === '"' || ch === '\\') {
      if (!current.includes('/')) tildeQuoted = true;
      wordStarted = true;
    }
    if (escaped) {
      current += ch;
      bare += '0';
      escaped = false;
      continue;
    }
    if (ch === '\\' && !inSingle) {
      escaped = true;
      continue;
    }
    // `$'…'` opens an ANSI-C word; `$"…"` is locale quoting, which quotes
    // like a double-quoted word. Only the introducer is skipped; a
    // backslash-newline between `$` and the quote is removed first.
    //
    // 日本語
    // `$'…'` は ANSI-C 形式の単語、`$"…"` はロケールに応じた引用の開始です。
    // 後者は二重引用符と同様に扱います。読み飛ばすのは開始を示す部分だけで、
    // `$` と引用符の間にあるバックスラッシュと改行の組は先に除去します。
    if (ch === '$' && !inSingle && !inDouble && !afterDollar) {
      let next = i + 1;
      while (command[next] === '\\' && command[next + 1] === '\n') next += 2;
      if (command[next] === "'") {
        wordStarted = true;
        if (!current.includes('/')) tildeQuoted = true;
        inAnsiC = true;
        i = next;
        continue;
      }
      if (command[next] === '"') {
        wordStarted = true;
        if (!current.includes('/')) tildeQuoted = true;
        inDouble = true;
        i = next;
        continue;
      }
      pendingDollar = true;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (!inSingle && !inDouble && (ch === ' ' || ch === '\t')) {
      if (wordStarted) {
        if (tildeQuoted && current.startsWith('~')) bare = '0' + bare.slice(1);
        if (current) {
          pushToken(tokens, current, bare, fdRedirects, fdCloses, bares);
        } else {
          tokens.push('');
          bares?.push('');
        }
        current = '';
        bare = '';
        wordStarted = false;
        tildeQuoted = false;
      }
      continue;
    }
    current += ch;
    wordStarted = true;
    bare += inSingle || inDouble ? '0' : '1';
  }
  flushAnsiC();
  if (tildeQuoted && current.startsWith('~')) bare = '0' + bare.slice(1);
  if (current) pushToken(tokens, current, bare, fdRedirects, fdCloses, bares);
  else if (wordStarted) {
    tokens.push('');
    bares?.push('');
  }
  return tokens;
}

/**
 * The words of one simple shell command after quote removal, ANSI-C `$'…'`
 * decoding and `\`-newline joining. The amend guard matches on these so a
 * quote-split spelling (`git com''mit --amend`) is read as the word bash runs.
 *
 * 日本語
 * 1つの単純なシェルコマンドから、引用符の除去、ANSI-C の `$'…'` のデコード、バックスラッシュによる行継続を処理した単語の列です。amend の保護処理はこの単語列を照合し、引用符で分割された表記も Bash が実行する単語として読み取ります。
 */
export function shellWords(command: string): string[] {
  return tokenize(command);
}

function pushToken(
  tokens: string[],
  token: string,
  bare: string,
  fdRedirects: Set<number> | undefined,
  fdCloses?: Set<number>,
  bares?: string[],
): void {
  // Right after an unquoted `>&`, `N>&` or `<&`, bash reads an unquoted `-`
  // as "close the descriptor" and starts a new word after it:
  // `rm >&-notes.txt` closes stdout and removes `notes.txt`. The redirect
  // token keeps the whole word (see extractRedirects) and the rest of the
  // word follows it as an argument. The new word can close again
  // (`rm >&->&-notes.txt`); a loop handles that, so a long chain can't
  // overflow the stack, and only the first redirect keeps the whole word,
  // as on `main`: the closes after it open no file.
  //
  // 日本語
  // 引用なしの `>&`、`N>&`、`<&` の直後にある引用なしの `-` を、
  // Bash は「記述子を閉じる」と解釈し、後続を新しい単語として扱います。
  // 上の例では標準出力を閉じ、対象ファイルを削除します。リダイレクトの
  // トークンには元の単語全体を残し（extractRedirects を参照）、
  // その残りを引数として後ろに続けます。新しい単語でも続けて記述子を閉じられます。
  // 上の例のような連鎖が長くてもスタックをあふれさせないようループで処理し、
  // `main` と同様に、最初のリダイレクトだけに元の単語全体を残します。
  // 後続の、記述子を閉じるリダイレクトはファイルを開きません。
  let chained = false;
  for (;;) {
    if (token === '{' || token === '}') return;
    const normalized = trimShellSyntax(token, bare);
    if (!normalized) return;
    // trimShellSyntax only drops leading `(` and trailing `)`/`&`.
    //
    // 日本語
    // trimShellSyntax が削除するのは先頭の `(` と末尾の `)` または `&` だけです。
    const start = /^\(*/.exec(token)![0].length;
    const normBare = bare.slice(start, start + normalized.length);
    if (!fdRedirects) {
      tokens.push(normalized);
      bares?.push(normBare);
      return;
    }
    const op = /^[12]?>&|^<&/.exec(normalized)?.[0];
    if (!op || normBare.slice(op.length - 2, op.length) !== '11') {
      tokens.push(normalized);
      bares?.push(normBare);
      return;
    }
    const close = op.length;
    const closes = normalized[close] === '-' && normBare[close] === '1';
    if (!closes || normalized.length === close + 1) {
      fdRedirects.add(tokens.length);
      tokens.push(normalized);
      bares?.push(normBare);
      return;
    }
    if (!chained) {
      fdRedirects.add(tokens.length);
      fdCloses?.add(tokens.length);
      tokens.push(normalized);
      bares?.push(normBare);
      chained = true;
    }
    token = normalized.slice(close + 1);
    bare = normBare.slice(close + 1);
  }
}

function trimShellSyntax(token: string, bare: string): string {
  let start = 0;
  let end = token.length;

  while (start < end && token[start] === '(') {
    start++;
  }
  while (end > start) {
    const ch = token[end - 1];
    // A quoted or escaped `)` or `&` is part of the word: `>"x&"` writes
    // `x&`, `>"notes)"` writes `notes)`.
    //
    // 日本語
    // 引用またはエスケープされた `)` と `&` は単語の一部です。
    // 上の例は、それぞれ `x&` と `notes)` という名前のファイルに書き込みます。
    if ((ch !== ')' && ch !== '&') || bare[end - 1] !== '1') break;
    end--;
  }

  return token.slice(start, end);
}

// ─────────────────────────────────────────────────────────────────────────────
// Path helpers
// ─────────────────────────────────────────────────────────────────────────────
//
// 日本語
// パスの補助処理

/**
 * Resolve a path argument to an absolute POSIX-style path.
 * Handles `~` home-directory expansion and relative paths.
 *
 * Always returns paths with forward-slash separators so that the resolved
 * paths are consistent across platforms and compatible with picomatch / the
 * permission rule matching system.
 *
 * 日本語
 * パス引数を POSIX 形式の絶対パスに解決します。`~` のホームディレクトリ展開と相対パスに対応します。
 * 常にスラッシュを区切りに使い、プラットフォーム間で揃えるとともに、picomatch と権限ルールの照合処理で扱えるようにします。
 */
function resolvePath(p: string, cwd: string, bare?: string): string {
  // Normalize inputs to forward slashes for consistent cross-platform handling
  //
  // 日本語
  // プラットフォーム間で解釈を揃えるため、入力をスラッシュ区切りに正規化します。
  const normP = p.replace(/\\/g, '/');
  const normCwd = cwd.replace(/\\/g, '/');

  // Only a tilde the user typed unquoted expands: `"~/x"` and `$'\x7e/x'`
  // both decode to `~/x`, and bash opens the literal directory `~` — expanding
  // it invented a path under $HOME that no rule can match.
  //
  // 日本語
  // ユーザーが引用符なしで入力したチルダだけを展開します。
  // 上の2つの例はどちらもデコードすると `~/x` になり、Bash は文字どおり `~` というディレクトリを開きます。
  // 展開すると、実際には開かれずどのルールにも一致しない $HOME 以下のパスを作ってしまいます。
  const tildeIsBare = bare === undefined || bare.startsWith('1');
  if (tildeIsBare && (normP === '~' || normP.startsWith('~/'))) {
    const homeDir = os.homedir().replace(/\\/g, '/');
    const rest = normP.slice(1); // '' or '/some/path'
    // nodePath.posix.join handles the rest correctly:
    // join('C:/Users/foo', '/.ssh/id_rsa') → 'C:/Users/foo/.ssh/id_rsa'
    //
    // 日本語
    // 残りの結合は nodePath.posix.join が正しく処理します。
    return rest ? nodePath.posix.join(homeDir, rest) : homeDir;
  }
  if (isShellAbsolutePath(normP)) {
    return normP;
  }
  return nodePath.posix.join(normCwd, normP);
}

function isShellAbsolutePath(p: string): boolean {
  return p.startsWith('/') || /^[A-Za-z]:\//.test(p.replace(/\\/g, '/'));
}

function isEnvAssignmentToken(token: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(token);
}

/**
 * Return true if a token looks like a file/directory path argument, as
 * opposed to a flag, shell variable, number, or script expression.
 *
 * 日本語
 * トークンがファイルまたはディレクトリのパス引数に見えれば true を返します。フラグ、シェル変数、数値、スクリプト式は除きます。
 */
function looksLikePath(s: string): boolean {
  if (!s) return false;
  // Shell variable references
  //
  // 日本語
  // シェル変数への参照
  if (s.startsWith('$')) return false;
  // Flags
  //
  // 日本語
  // フラグの判定
  if (s.startsWith('-')) return false;
  // Pure integers — likely a count/size/mode argument (e.g. -n 10, chmod 755)
  //
  // 日本語
  // 整数だけの引数は、個数、サイズ、モードを表す可能性があります（例 -n 10、chmod 755）。
  if (/^\d+$/.test(s)) return false;
  // Script-like expressions (awk/sed programs, brace expansions)
  //
  // 日本語
  // スクリプトに似た式（awk や sed のプログラム、ブレース展開）。
  if (s.includes('{') || s.includes('}')) return false;
  // URLs are handled separately by the web-fetch handlers
  //
  // 日本語
  // URL はウェブ取得のハンドラーで別に処理します。
  if (s.includes('://')) return false;
  return true;
}

// ─────────────────────────────────────────────────────────────────────────────
// Redirect extraction
// ─────────────────────────────────────────────────────────────────────────────
//
// 日本語
// リダイレクトの抽出

interface RedirectResult {
  readFiles: string[];
  writeFiles: string[];
}

/**
 * A bash /dev/tcp/<host>/<port> or /dev/udp/... redirect target opens a
 * network socket, not a file. Such targets must not be reported as file
 * reads/writes.
 *
 * 日本語
 * Bash の /dev/tcp/<host>/<port> や /dev/udp/... へのリダイレクトは、ネットワークソケットを開きます。これらをファイルの読み取りや書き込みとして報告してはいけません。
 */
function isNetworkPseudoDevice(target: string): boolean {
  return /^\/dev\/(tcp|udp)\//.test(target);
}

/**
 * Index where bash ends the word and starts an unquoted redirection operator.
 *
 * A quoted or escaped `<`, `>`, `&` or `|` stays inside the word, so `'>'>file`
 * is the word `>` followed by the redirect `>file`, and `'&'>file` is the
 * word `&` followed by the same redirect. The tokenizer keeps both in one
 * token, and the masked spelling alone would hide the real operator.
 *
 * The character set is the mask's, and has to stay in step with it: `|` joined
 * that set when a quoted `|` stopped being read as the clobber operator, and
 * leaving it out here kept the opposite hole open. `"|" >file` (spaced) was
 * seen while `"|">file` was not, so bash wrote the file and no rule saw a
 * write at all — `echo '{}' "|">.qwen/settings.json` overwrites the settings
 * file under a `Write(.qwen/settings.json)` deny, measured on base as well as
 * here. `&`, `>` and `<` never had the gap.
 *
 * 日本語
 * Bash が単語を終え、引用されていないリダイレクト演算子が始まる位置です。
 * 引用またはエスケープした `<`、`>`、`&`、`|` は単語の内側に残ります。最初の2つの例は、単語 `>` または `&` の後にリダイレクト `>file` が続く形です。トークン分割では両方を1つのトークンとして保持するため、マスク後の表記だけを見ると実際の演算子を見落とします。
 * 対象の文字はマスクの文字集合と揃える必要があります。引用された `|` を上書き演算子と解釈しないようマスクに加えた際、ここにも加えなければ逆の見落としが残りました。例のようにスペースがあれば検出できても、なければ Bash がファイルに書き込んだことをルールが検知できません。示した設定ファイルに対する拒否の例では、変更前とこの版の両方で、設定ファイルが上書きされることを確認しました。`&`、`>`、`<` ではこの見落としはありませんでした。
 */
function operatorAfterMaskedOperator(
  token: string,
  bare: string | undefined,
): number {
  if (bare === undefined || bare.length !== token.length) return -1;
  for (let index = 1; index < token.length; index++) {
    if (bare[index] !== '1') continue;
    const previous = token[index - 1]!;
    if (bare[index - 1] === '1' || !'<>&|'.includes(previous)) continue;
    if (!/^(?:&>>|&>|>>|>|<<|<)/.test(token.slice(index))) continue;
    return index;
  }
  return -1;
}

/**
 * The file that `>&word`, `N>&word` or `<&word` opens, or undefined when it
 * only duplicates or closes a descriptor (`2>&1`, `>&2`, `<&0`, `2>&-`).
 *
 * `>&file` and `1>&file` write `file` (stdout and stderr). `2>&file` and
 * `<&file` are errors in bash; treating them as file operations keeps the
 * check strict. A `$`/backtick word may expand to a descriptor or a file, so
 * it keeps the literal `&word` write.
 *
 * 日本語
 * `>&word`、`N>&word`、`<&word` が開くファイルです。記述子の複製またはクローズだけを行う場合は undefined です。
 * `>&file` と `1>&file` は標準出力と標準エラー出力を `file` に書き込みます。`2>&file` と `<&file` は Bash ではエラーですが、判定を厳密にするためファイル操作として扱います。`$` やバッククォートを含む単語は、記述子にもファイルにも展開され得るため、リテラルの `&word` への書き込みを残します。
 */
function fdRedirectFile(word: string): string | undefined {
  if (/^(\d+|-)$/.test(word)) return undefined;
  if (isDynamicShellPath(word)) return `&${word}`;
  if (word === '/dev/null' || isNetworkPseudoDevice(word)) return undefined;
  // An unquoted leading `-` never gets here (see `fdCloses`), so a `-` still
  // here was quoted or escaped: `>&"-x"` writes the file `-x`, it isn't a flag.
  //
  // 日本語
  // 引用なしの先頭の `-` はここに来ません（`fdCloses` を参照）。
  // ここに残った `-` は引用またはエスケープされています。上の例は `-x` に書き込み、フラグとして扱いません。
  if (word.startsWith('-') || looksLikePath(word)) return word;
  return undefined;
}

/**
 * Extract I/O redirections from a token array.
 *
 * Modifies `tokens` in-place to remove redirect operators and their targets.
 * Returns the absolute paths of redirect targets as read / write operations.
 *
 * Handles:
 *   `> file`   `>> file`  `< file`   (with or without space)
 *   `>| file`  `N>| file`            (the clobber override: same write as `>`)
 *   `2> file`  `2>> file` `&> file`  `&>> file`
 *   Combined forms: `>file`, `>>file`, `1>file`, `2>/dev/null`, `>|file`
 *
 * `fdRedirects` holds the indices that `tokenize` found to start with an
 * unquoted `>&`, `N>&` or `<&`, and `fdCloses` those of them that close the
 * descriptor with an unquoted `-` and pass the rest of the word on.
 *
 * 日本語
 * トークン配列から入出力のリダイレクトを抽出します。
 * `tokens` をその場で変更して、リダイレクト演算子とその対象を取り除きます。リダイレクト先の絶対パスを、読み取りまたは書き込み操作として返します。
 * 上の例にあるスペース付き・なしの形式、上書き禁止を無視する `>|` や `N>|`、標準エラー出力や両出力のリダイレクトに対応します。
 * `fdRedirects` は、`tokenize` が引用なしの `>&`、`N>&`、`<&` で始まると判断したトークンの位置です。`fdCloses` は、その中で引用なしの `-` で記述子を閉じて単語の残りを引数に渡すものの位置です。
 */
function extractRedirects(
  tokens: string[],
  cwd: string,
  fdRedirects: ReadonlySet<number>,
  fdCloses: ReadonlySet<number> = new Set(),
  bares?: string[],
): RedirectResult {
  const readFiles: string[] = [];
  const writeFiles: string[] = [];
  const toRemove = new Set<number>();

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    const tokBare = bares?.[i];
    const syntax =
      tokBare === undefined
        ? tok
        : tok
            .split('')
            .map((character, index) =>
              // `|` belongs here: `>"|"file` and `>\|file` are plain writes to
              // a file whose name starts with `|`, not shell pipes. Leaving it
              // un-masked made the quoted form read as the `>|` clobber, and the
              // reported target lost its leading `|` — `>"|/../".qwen/settings.json`
              // normalised to `.qwen/settings.json`, which bypassed the deny.
              // Masking keeps the pipe visible to bash but out of the syntax
              // match, so the quoted forms fall back to the existing `>` branch
              // and the target is sliced from the original token, as on base.
              //
              // 日本語
              // `|` もここでマスクする対象です。上の例は
              // 名前が `|` で始まるファイルへの通常の書き込みです。
              // マスクしないと、引用した形式を `>|` の上書きとして解釈し、
              // 報告する対象の先頭の `|` を失います。その結果、上の例は
              // `.qwen/settings.json` に正規化され、拒否ルールを通過してしまいました。
              // マスクによって、Bash には `|` が見える一方で構文の照合対象からは外れます。
              // これにより、引用した形式は既存の `>` の分岐に入り、
              // 変更前と同様に、元のトークンから対象を切り出します。
              '<>&|'.includes(character) && tokBare[index] !== '1'
                ? '\0'
                : character,
            )
            .join('');
    const targetBare = (index: number): string | undefined => bares?.[index];

    // ── `>&word`, `N>&word`, `<&word` with an unquoted `>&`/`<&` ─────────
    //
    // 日本語
    // 引用なしの `>&` または `<&` を含む `>&word`、`N>&word`、`<&word`
    const fdOp = fdRedirects.has(i)
      ? /^(?:[12]?>&|<&)/.exec(tok)?.[0]
      : undefined;
    if (fdOp) {
      toRemove.add(i);
      // `>&-word`: bash passes `word` to the command, and only the command
      // knows what it does with it. The parser doesn't know every command
      // and drops numbers and `$` words as arguments (`tee >&-2` writes
      // `2`), so the whole word also stays a file operation, as it was
      // before `-` was split off.
      //
      // 日本語
      // `>&-word` では Bash が `word` をコマンドに渡し、その扱いは
      // コマンドが決めます。パーサーはすべてのコマンドを把握せず、
      // 数値や `$` を含む引数を除外します（上の tee の例は `2` に書き込みます）。
      // そのため、単語全体もファイル操作として保持します。
      // `-` を分離する前と同じ扱いです。
      const file = fdCloses.has(i)
        ? `&${tok.slice(fdOp.length)}`
        : fdRedirectFile(tok.slice(fdOp.length));
      if (file !== undefined) {
        (fdOp === '<&' ? readFiles : writeFiles).push(
          resolvePath(file, cwd, tokBare?.slice(fdOp.length)),
        );
      }
      continue;
    }

    // ── Separate-token redirect operators ─────────────────────────────────
    // `>|` and `N>|` are bash's clobber override: the same write as `>` / `N>`,
    // spelled to defeat `noclobber`. Reading them as anything else loses a
    // write to a protected path.
    //
    // 日本語
    // 演算子が独立したトークンになっているリダイレクト
    // `>|` と `N>|` は Bash の上書き禁止を無視する演算子で、`>` や `N>` と同じように書き込みます。
    // `noclobber` の制約を無視するための表記です。別の構文として読むと、
    // 保護されたパスへの書き込みを見落とします。
    if (
      syntax === '>' ||
      syntax === '1>' ||
      syntax === '>|' ||
      syntax === '1>|'
    ) {
      const target = tokens[i + 1];
      if (target && looksLikePath(target)) {
        if (!isNetworkPseudoDevice(target)) {
          writeFiles.push(resolvePath(target, cwd, targetBare(i + 1)));
        }
        toRemove.add(i);
        toRemove.add(i + 1);
        i++;
      }
    } else if (syntax === '>>' || syntax === '1>>') {
      const target = tokens[i + 1];
      if (target && looksLikePath(target)) {
        if (!isNetworkPseudoDevice(target)) {
          writeFiles.push(resolvePath(target, cwd, targetBare(i + 1)));
        }
        toRemove.add(i);
        toRemove.add(i + 1);
        i++;
      }
    } else if (syntax === '<<' || syntax === '<<-') {
      toRemove.add(i);
      if (tokens[i + 1]) {
        toRemove.add(i + 1);
        i++;
      }
    } else if (syntax === '<') {
      const target = tokens[i + 1];
      if (target && looksLikePath(target)) {
        if (!isNetworkPseudoDevice(target)) {
          readFiles.push(resolvePath(target, cwd, targetBare(i + 1)));
        }
        toRemove.add(i);
        toRemove.add(i + 1);
        i++;
      }
    } else if (
      syntax === '2>' ||
      syntax === '2>>' ||
      syntax === '&>' ||
      syntax === '&>>' ||
      syntax === '2>|'
    ) {
      // stderr / combined redirect — consume target
      //
      // 日本語
      // 標準エラー出力または両出力のリダイレクトです。対象のトークンを消費します。
      const target = tokens[i + 1];
      if (target) {
        if (
          target !== '/dev/null' &&
          looksLikePath(target) &&
          !isNetworkPseudoDevice(target)
        ) {
          writeFiles.push(resolvePath(target, cwd, targetBare(i + 1)));
        }
        toRemove.add(i);
        toRemove.add(i + 1);
        i++;
      }
    }
    // ── Combined redirect tokens without space: `>file`, `>>file`, etc. ───
    //
    // 日本語
    // スペースなしで対象を連結したリダイレクトトークン（`>file`、`>>file` など）
    else {
      const split = operatorAfterMaskedOperator(tok, tokBare);
      const redirectText = split > 0 ? tok.slice(split) : tok;
      const redirectBare = split > 0 ? tokBare?.slice(split) : tokBare;
      const fdOp = split > 0 ? /^(?:[12]?>&|<&)/.exec(redirectText)?.[0] : null;
      if (fdOp) {
        const file = fdRedirectFile(redirectText.slice(fdOp.length));
        if (file !== undefined) {
          (fdOp === '<&' ? readFiles : writeFiles).push(
            resolvePath(file, cwd, redirectBare?.slice(fdOp.length)),
          );
        }
        tokens[i] = tok.slice(0, split);
        if (bares !== undefined) bares[i] = tokBare!.slice(0, split);
        continue;
      }
      // Match the operator on the masked spelling after the quoted word too:
      // in `'>'>"|"file` the redirect is a plain `>` and the quoted `|` starts
      // the file name, so `>|` must not claim the target's first character.
      // The length is unchanged, so the target is still sliced from `tok`.
      //
      // 日本語
      // 引用された単語の後の演算子も、マスクした表記で照合します。
      // 上の例ではリダイレクトは通常の `>` で、引用された `|` は
      // ファイル名の先頭です。`>|` と解釈して対象の先頭の文字を消してはいけません。
      // 長さは変えないため、対象は元の `tok` から切り出せます。
      const matchText = split > 0 ? syntax.slice(split) : syntax;
      const m = matchText.match(
        /^(<<-?|1>\||2>\||>\||1>>|1>|>>|>|2>>|2>|&>>|&>|<)([\s\S]+)$/,
      );
      if (m) {
        const op = m[1]!;
        const targetStart = Math.max(split, 0) + op.length;
        const target = tok.slice(targetStart);
        if (op.startsWith('<<')) {
          if (split > 0) {
            tokens[i] = tok.slice(0, split);
            if (bares !== undefined) bares[i] = tokBare!.slice(0, split);
          } else {
            toRemove.add(i);
          }
          continue;
        }
        if (
          target !== '/dev/null' &&
          looksLikePath(target) &&
          !isNetworkPseudoDevice(target)
        ) {
          const file = resolvePath(target, cwd, tokBare?.slice(targetStart));
          if (op === '<') {
            readFiles.push(file);
          } else {
            writeFiles.push(file);
          }
        }
        if (split > 0) {
          tokens[i] = tok.slice(0, split);
          if (bares !== undefined) bares[i] = tokBare!.slice(0, split);
        } else {
          toRemove.add(i);
        }
      } else if (split > 0) {
        // A quoted operator before a descriptor duplication or control
        // syntax (`'>'>&1`): the quoted word stays, the rest opens no file.
        //
        // 日本語
        // 記述子の複製や制御構文の前に、引用された演算子がある場合です。
        // 上の例では引用された単語はそのままで、後続の構文はファイルを開きません。
        tokens[i] = tok.slice(0, split);
        if (bares !== undefined) bares[i] = tokBare!.slice(0, split);
      }
    }
  }

  // Remove redirect tokens in-place, compacting the index-parallel marking
  // with the SAME index set: a caller reads a token's marking by position, so
  // filtering one array without the other desyncs every later index.
  //
  // 日本語
  // リダイレクトトークンをその場で取り除き、位置を揃えたマークの配列も詰めます。
  // 同じ位置の集合を使う必要があります。呼び出し元が各トークンの印を位置で参照するため、
  // 片側の配列だけを詰めると、後続の位置がすべてずれます。
  const filtered = tokens.filter((_, idx) => !toRemove.has(idx));
  tokens.length = 0;
  tokens.push(...filtered);
  if (bares !== undefined) {
    const filteredBares = bares.filter((_, idx) => !toRemove.has(idx));
    bares.length = 0;
    bares.push(...filteredBares);
  }

  return { readFiles, writeFiles };
}

// ─────────────────────────────────────────────────────────────────────────────
// Argument parsing
// ─────────────────────────────────────────────────────────────────────────────
//
// 日本語
// 引数の解析

/**
 * Extract positional (non-flag) arguments from a token list.
 *
 * Flags starting with `-` are skipped. Flags listed in `flagsWithValue`
 * also consume the immediately following token (their value).
 *
 * 日本語
 * トークン一覧からフラグ以外の位置引数を取り出します。`-` で始まるフラグは飛ばします。`flagsWithValue` に載っているフラグは、直後のトークンもその値として消費します。
 */
function getPositionalArgs(
  args: string[],
  flagsWithValue: ReadonlySet<string> = new Set(),
): string[] {
  const positional: string[] = [];
  let skipNext = false;

  for (const arg of args) {
    if (skipNext) {
      skipNext = false;
      continue;
    }
    if (!arg.startsWith('-')) {
      positional.push(arg);
      continue;
    }
    const equalsIndex = arg.indexOf('=');
    if (equalsIndex > 0 && flagsWithValue.has(arg.slice(0, equalsIndex))) {
      continue;
    }
    // Flag: check if it consumes the next token
    //
    // 日本語
    // フラグが次のトークンを値として消費するか確認します。
    if (flagsWithValue.has(arg)) {
      skipNext = true;
      continue;
    }
    for (const flag of flagsWithValue) {
      if (isAttachedShortFlagValue(arg, flag)) {
        break;
      }
      if (
        flag.startsWith('-') &&
        !flag.startsWith('--') &&
        flag.length === 2 &&
        hasCombinedShortFlag(arg, flag.slice(1))
      ) {
        skipNext = true;
        break;
      }
    }
    // Flags combined with their value in the same token (`-n10`) are ignored
    // because looksLikePath will filter out anything starting with `-`.
    //
    // 日本語
    // 値とフラグを同じトークンにまとめたもの（`-n10`）は無視します。
    // looksLikePath が `-` で始まるものを除外するためです。
  }

  return positional;
}

function getFlagValue(
  args: string[],
  shortName: string,
  longName: string,
): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === shortName || arg === longName) {
      return args[i + 1];
    }
    if (arg.startsWith(`${longName}=`)) {
      return arg.slice(longName.length + 1);
    }
    if (isAttachedShortFlagValue(arg, shortName)) {
      return arg.slice(shortName.length).replace(/^=/, '');
    }
    if (hasCombinedShortFlag(arg, shortName.slice(1))) {
      return args[i + 1];
    }
  }
  return undefined;
}

function targetDirectoryPath(args: string[], cwd: string): string | undefined {
  const target = getFlagValue(args, '-t', '--target-directory');
  if (!target || !looksLikePath(target)) return undefined;
  return resolvePath(target, cwd);
}

function targetDirectoryWrites(
  targetDir: string,
  sources: string[],
): ShellOperation[] {
  return sources.map((source) => ({
    virtualTool: 'write_file',
    filePath: nodePath.posix.join(
      targetDir,
      nodePath.posix.basename(source.replace(/\\/g, '/')),
    ),
  }));
}

function writeOpForFlag(
  args: string[],
  cwd: string,
  shortName: string,
  longName: string,
): ShellOperation | undefined {
  const target = getFlagValue(args, shortName, longName);
  if (!target || !looksLikePath(target)) return undefined;
  return { virtualTool: 'write_file', filePath: resolvePath(target, cwd) };
}

function hasCombinedShortFlag(arg: string, flag: string): boolean {
  return (
    arg.startsWith('-') && !arg.startsWith('--') && arg.slice(1).includes(flag)
  );
}

function isAttachedShortFlagValue(arg: string, flag: string): boolean {
  return (
    flag.startsWith('-') &&
    !flag.startsWith('--') &&
    flag.length === 2 &&
    arg.startsWith(flag) &&
    arg.length > flag.length
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Command handler helpers
// ─────────────────────────────────────────────────────────────────────────────
//
// 日本語
// コマンドハンドラーの補助処理

type CommandHandler = (args: string[], cwd: string) => ShellOperation[];

/** Build read_file operations from positional path arguments. （位置引数のパスから read_file 操作を組み立てます。） */
function readOps(
  args: string[],
  cwd: string,
  flagsWithValue?: ReadonlySet<string>,
): ShellOperation[] {
  return getPositionalArgs(args, flagsWithValue)
    .filter(looksLikePath)
    .map((p) => ({
      virtualTool: 'read_file' as const,
      filePath: resolvePath(p, cwd),
    }));
}

/** Build list_directory operations from positional path arguments.
 *
 * 日本語
 * 位置引数のパスから list_directory 操作を組み立てます。パス引数がなければ現在の作業ディレクトリを使います。
 *  Defaults to cwd when no path args are given. */
function listOps(
  args: string[],
  cwd: string,
  flagsWithValue?: ReadonlySet<string>,
): ShellOperation[] {
  const dirs = getPositionalArgs(args, flagsWithValue).filter(looksLikePath);
  if (dirs.length === 0)
    return [{ virtualTool: 'list_directory', filePath: cwd }];
  return dirs.map((p) => ({
    virtualTool: 'list_directory' as const,
    filePath: resolvePath(p, cwd),
  }));
}

/** Extract URL domain and return a web_fetch operation, or null on failure. （URL のドメインを抽出して web_fetch 操作を返します。失敗時は null を返します。） */
function webOp(url: string): ShellOperation | null {
  try {
    const normalized = url.includes('://') ? url : `https://${url}`;
    const domain = new URL(normalized).hostname;
    return domain ? { virtualTool: 'web_fetch', domain } : null;
  } catch {
    return null;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Command dispatch table
// ─────────────────────────────────────────────────────────────────────────────
//
// 日本語
// コマンドと処理の対応表

const COMMANDS: Readonly<Record<string, CommandHandler>> = {
  // ── File-read commands ────────────────────────────────────────────────────
  //
  // 日本語
  // ファイルを読み取るコマンド

  cat: (a, d) => readOps(a, d),
  tac: (a, d) => readOps(a, d),
  nl: (a, d) => readOps(a, d),
  zcat: (a, d) => readOps(a, d),
  bzcat: (a, d) => readOps(a, d),
  xzcat: (a, d) => readOps(a, d),
  gzcat: (a, d) => readOps(a, d),
  lzcat: (a, d) => readOps(a, d),
  head: (a, d) => readOps(a, d, new Set(['-n', '-c', '--lines', '--bytes'])),
  tail: (a, d) =>
    readOps(
      a,
      d,
      new Set(['-n', '-c', '-s', '--lines', '--bytes', '--sleep-interval']),
    ),
  less: (a, d) =>
    readOps(
      a,
      d,
      new Set(['-b', '-h', '-j', '-p', '-x', '-y', '-z', '--shift', '--tabs']),
    ),
  more: (a, d) => readOps(a, d),
  most: (a, d) => readOps(a, d),
  wc: (a, d) => readOps(a, d),
  file: (a, d) =>
    readOps(
      a,
      d,
      new Set([
        '-m',
        '-e',
        '-F',
        '-P',
        '--magic-file',
        '--exclude',
        '--extension',
        '--separator',
      ]),
    ),
  stat: (a, d) =>
    readOps(
      a,
      d,
      new Set(['-c', '-f', '--format', '--printf', '--file-system']),
    ),
  readlink: (a, d) =>
    readOps(
      a,
      d,
      new Set([
        '-e',
        '-f',
        '-m',
        '-q',
        '-s',
        '-v',
        '-z',
        '--canonicalize',
        '--canonicalize-existing',
        '--canonicalize-missing',
        '--no-newline',
        '--quiet',
        '--silent',
        '--verbose',
        '--zero',
      ]),
    ),
  realpath: (a, d) =>
    readOps(
      a,
      d,
      new Set([
        '--relative-to',
        '--relative-base',
        '-e',
        '-m',
        '-s',
        '-z',
        '--canonicalize-existing',
        '--canonicalize-missing',
        '--logical',
        '--physical',
        '--no-symlinks',
        '--quiet',
        '--strip',
        '--zero',
      ]),
    ),
  diff: (a, d) =>
    readOps(
      a,
      d,
      new Set([
        '-u',
        '-U',
        '-c',
        '-C',
        '-I',
        '-x',
        '-X',
        '-W',
        '--label',
        '--to-file',
        '--from-file',
        '--width',
        '--horizon-lines',
        '--strip-trailing-cr',
        '--ignore-matching-lines',
        '--exclude',
        '--exclude-from',
      ]),
    ),
  diff3: (a, d) =>
    readOps(
      a,
      d,
      new Set([
        '-m',
        '-T',
        '-A',
        '-E',
        '-e',
        '-x',
        '-X',
        '-3',
        '-i',
        '--label',
      ]),
    ),
  sdiff: (a, d) =>
    readOps(
      a,
      d,
      new Set(['-o', '-w', '-W', '-s', '-i', '-b', '-B', '-E', '-H']),
    ),
  cmp: (a, d) =>
    readOps(
      a,
      d,
      new Set([
        '-i',
        '-l',
        '-n',
        '-s',
        '--ignore-initial',
        '--bytes',
        '--print-bytes',
        '--quiet',
        '--silent',
        '--verbose',
        '--zero',
      ]),
    ),
  md5sum: (a, d) => readOps(a, d),
  sha1sum: (a, d) => readOps(a, d),
  sha256sum: (a, d) => readOps(a, d),
  sha512sum: (a, d) => readOps(a, d),
  sha224sum: (a, d) => readOps(a, d),
  sha384sum: (a, d) => readOps(a, d),
  cksum: (a, d) => readOps(a, d),
  b2sum: (a, d) => readOps(a, d),
  sum: (a, d) => readOps(a, d),
  strings: (a, d) =>
    readOps(
      a,
      d,
      new Set([
        '-n',
        '-t',
        '-e',
        '-o',
        '-a',
        '--min-len',
        '--radix',
        '--encoding',
        '--file',
        '--print-file-name',
        '--data',
        '--all',
      ]),
    ),
  hexdump: (a, d) =>
    readOps(
      a,
      d,
      new Set([
        '-n',
        '-s',
        '-l',
        '-C',
        '-b',
        '-c',
        '-d',
        '-o',
        '-x',
        '-e',
        '-f',
        '-v',
      ]),
    ),
  xxd: (a, d) =>
    readOps(
      a,
      d,
      new Set([
        '-l',
        '-s',
        '-c',
        '-g',
        '-o',
        '-n',
        '-b',
        '-e',
        '-i',
        '-p',
        '-r',
        '-u',
        '-E',
      ]),
    ),
  od: (a, d) =>
    readOps(
      a,
      d,
      new Set([
        '-N',
        '-j',
        '-w',
        '-s',
        '-t',
        '-A',
        '-v',
        '--address-radix',
        '--endian',
        '--format',
        '--read-bytes',
        '--skip-bytes',
        '--strings',
        '--output-duplicates',
        '--width',
      ]),
    ),
  sort: (a, d) => {
    const output = writeOpForFlag(a, d, '-o', '--output');
    return [
      ...readOps(
        a,
        d,
        new Set([
          '-k',
          '-t',
          '-T',
          '--output',
          '-o',
          '--field-separator',
          '--key',
          '--temporary-directory',
          '--compress-program',
          '--batch-size',
          '--parallel',
          '--random-source',
          '--sort',
        ]),
      ),
      ...(output ? [output] : []),
    ];
  },
  uniq: (a, d) =>
    readOps(
      a,
      d,
      new Set([
        '-f',
        '-s',
        '-w',
        '-n',
        '--skip-fields',
        '--skip-chars',
        '--check-chars',
      ]),
    ),
  cut: (a, d) =>
    readOps(
      a,
      d,
      new Set([
        '-b',
        '-c',
        '-d',
        '-f',
        '--delimiter',
        '--fields',
        '--bytes',
        '--characters',
        '--output-delimiter',
      ]),
    ),
  paste: (a, d) =>
    readOps(a, d, new Set(['-d', '-s', '--delimiters', '--serial'])),
  join: (a, d) =>
    readOps(
      a,
      d,
      new Set([
        '-t',
        '-1',
        '-2',
        '-j',
        '-o',
        '-a',
        '-e',
        '--field',
        '--header',
        '--check-order',
        '--nocheck-order',
        '--zero-terminated',
      ]),
    ),
  column: (a, d) =>
    readOps(
      a,
      d,
      new Set([
        '-t',
        '-s',
        '-n',
        '-c',
        '-o',
        '-x',
        '--table',
        '--separator',
        '--output-separator',
        '--fillrows',
      ]),
    ),
  fold: (a, d) =>
    readOps(
      a,
      d,
      new Set(['-w', '-b', '-s', '--width', '--bytes', '--spaces']),
    ),
  expand: (a, d) => readOps(a, d, new Set(['-t', '--tabs', '--initial'])),
  unexpand: (a, d) =>
    readOps(a, d, new Set(['-t', '-a', '--tabs', '--all', '--first-only'])),
  base64: (a, d) =>
    readOps(
      a,
      d,
      new Set(['-d', '-i', '-w', '--decode', '--ignore-garbage', '--wrap']),
    ),
  base32: (a, d) =>
    readOps(
      a,
      d,
      new Set(['-d', '-i', '-w', '--decode', '--ignore-garbage', '--wrap']),
    ),
  tr: (a, d) => readOps(a, d),

  // ── Grep / search commands ────────────────────────────────────────────────
  //
  // 日本語
  // Grep と検索のコマンド

  grep: (args, cwd) => {
    const hasPatternFlag = args.some(
      (a) =>
        a === '-e' || a === '-f' || a.startsWith('-e') || a.startsWith('-f'),
    );
    const isRecursive = args.some((a) =>
      ['-r', '-R', '--recursive', '--dereference-recursive'].includes(a),
    );
    const flagsWithValue = new Set([
      '-e',
      '-f',
      '-m',
      '-A',
      '-B',
      '-C',
      '--context',
      '--include',
      '--exclude',
      '--exclude-dir',
      '--max-count',
      '--after-context',
      '--before-context',
      // -n/--line-number only print line numbers. They take no argument;
      // treating them as value flags consumes the pattern and drops the file.
      //
      // 日本語
      // -n と --line-number は行番号を表示するだけで、引数を取りません。
      // 値付きフラグとして扱うと検索パターンを消費し、対象ファイルを取りこぼします。
      '--label',
      '-D',
      '--devices',
      '--max-depth',
      '-X',
      '--exclude-from',
    ]);
    const positional = getPositionalArgs(args, flagsWithValue).filter(
      looksLikePath,
    );
    // If -e/-f was used, there is no positional pattern; all positionals are paths.
    // Otherwise, the first positional is the pattern and the rest are paths.
    //
    // 日本語
    // -e または -f を使った場合は、パターンを位置引数に取らず、すべての位置引数がパスです。
    // それ以外では最初の位置引数がパターンで、残りがパスです。
    const filePaths = hasPatternFlag ? positional : positional.slice(1);
    const tool: 'read_file' | 'list_directory' = isRecursive
      ? 'list_directory'
      : 'read_file';
    return filePaths.map((p) => ({
      virtualTool: tool,
      filePath: resolvePath(p, cwd),
    }));
  },
  egrep: (a, d) => (COMMANDS['grep'] as CommandHandler)(a, d),
  fgrep: (a, d) => (COMMANDS['grep'] as CommandHandler)(a, d),
  zgrep: (a, d) => (COMMANDS['grep'] as CommandHandler)(a, d),
  bzgrep: (a, d) => (COMMANDS['grep'] as CommandHandler)(a, d),

  rg: (args, cwd) => {
    // ripgrep: recursive by default; first non-flag positional = pattern
    //
    // 日本語
    // ripgrep は既定で再帰検索を行い、フラグ以外の最初の位置引数がパターンです。
    const hasPatternFlag = args.some((a) => a === '-e' || a === '-f');
    const flagsWithValue = new Set([
      '-e',
      '-f',
      '-m',
      '-A',
      '-B',
      '-C',
      '-t',
      '-T',
      '-g',
      '--iglob',
      '--glob',
      '--type',
      '--type-not',
      '--max-count',
      '--max-depth',
      '--context',
      '--after-context',
      '--before-context',
      '-M',
      '--max-columns',
      '--field-match-separator',
    ]);
    const positional = getPositionalArgs(args, flagsWithValue).filter(
      looksLikePath,
    );
    const filePaths = hasPatternFlag ? positional : positional.slice(1);
    return filePaths.map((p) => ({
      virtualTool: 'list_directory' as const,
      filePath: resolvePath(p, cwd),
    }));
  },

  ag: (args, cwd) => {
    const hasPatternFlag = args.some((a) => a === '-e');
    const flagsWithValue = new Set([
      '-e',
      '-m',
      '-A',
      '-B',
      '-C',
      '--depth',
      '--file-search-regex',
      '--file-search-regex-i',
      '--ignore',
      '--ignore-dir',
      '-n',
    ]);
    const positional = getPositionalArgs(args, flagsWithValue).filter(
      looksLikePath,
    );
    const filePaths = hasPatternFlag ? positional : positional.slice(1);
    return filePaths.map((p) => ({
      virtualTool: 'list_directory' as const,
      filePath: resolvePath(p, cwd),
    }));
  },

  ack: (args, cwd) => {
    const flagsWithValue = new Set([
      '-m',
      '-A',
      '-B',
      '-C',
      '--type',
      '--ignore-dir',
      '--ignore-file',
      '--ignore-directory',
      '-n',
    ]);
    // ack: first positional = pattern, rest = paths
    //
    // 日本語
    // ack では最初の位置引数がパターンで、残りがパスです。
    const positional = getPositionalArgs(args, flagsWithValue).filter(
      looksLikePath,
    );
    return positional.slice(1).map((p) => ({
      virtualTool: 'list_directory' as const,
      filePath: resolvePath(p, cwd),
    }));
  },

  // ── Directory-listing commands ────────────────────────────────────────────
  //
  // 日本語
  // ディレクトリの内容を列挙するコマンド

  ls: (a, d) => listOps(a, d),
  dir: (a, d) => listOps(a, d),
  vdir: (a, d) => listOps(a, d),
  exa: (a, d) =>
    listOps(
      a,
      d,
      new Set([
        '-L',
        '--level',
        '--sort',
        '--color',
        '--colour',
        '--group',
        '-I',
        '--ignore-glob',
      ]),
    ),
  eza: (a, d) =>
    listOps(
      a,
      d,
      new Set([
        '-L',
        '--level',
        '--sort',
        '--color',
        '--colour',
        '--group',
        '-I',
        '--ignore-glob',
      ]),
    ),
  lsd: (a, d) =>
    listOps(
      a,
      d,
      new Set([
        '--depth',
        '--color',
        '--icon',
        '--icon-theme',
        '--date',
        '--size',
        '--blocks',
        '--header',
        '--classic',
        '--no-symlink',
        '--ignore-glob',
        '-I',
      ]),
    ),

  find: (args, cwd) => {
    // `find [starting-point...] [expression]`
    // Starting points come before any expression keyword beginning with `-` or `(`.
    //
    // 日本語
    // 検索の起点は、`-` または `(` で始まる式のキーワードより前に置きます。
    const expressionKeywords = new Set([
      '-name',
      '-iname',
      '-path',
      '-ipath',
      '-regex',
      '-iregex',
      '-type',
      '-maxdepth',
      '-mindepth',
      '-newer',
      '-mtime',
      '-atime',
      '-ctime',
      '-size',
      '-user',
      '-group',
      '-perm',
      '-links',
      '-inum',
      '-exec',
      '-execdir',
      '-ok',
      '-okdir',
      '-print',
      '-print0',
      '-ls',
      '-delete',
      '-prune',
      '-depth',
      '-empty',
      '-readable',
      '-writable',
      '-executable',
      '-follow',
      '-xdev',
      '-mount',
      '-true',
      '-false',
      '-not',
      '!',
      '-a',
      '-and',
      '-o',
      '-or',
    ]);
    const startingPoints: string[] = [];
    for (const arg of args) {
      if (
        arg.startsWith('-') ||
        arg === '(' ||
        arg === ')' ||
        expressionKeywords.has(arg)
      )
        break;
      if (looksLikePath(arg)) startingPoints.push(resolvePath(arg, cwd));
    }
    if (startingPoints.length === 0) {
      return [
        { virtualTool: 'list_directory', filePath: cwd },
        ...extractFindExecOps(args, cwd),
      ];
    }
    return [
      ...startingPoints.map((p) => ({
        virtualTool: 'list_directory' as const,
        filePath: p,
      })),
      ...extractFindExecOps(args, cwd),
    ];
  },

  tree: (args, cwd) =>
    listOps(
      args,
      cwd,
      new Set([
        '-L',
        '-P',
        '-I',
        '-o',
        '-n',
        '-H',
        '-T',
        '--charset',
        '--filelimit',
        '--matchdirs',
        '--dirsfirst',
        '-J',
        '-X',
        '--du',
        '--si',
      ]),
    ),

  du: (args, cwd) =>
    listOps(
      args,
      cwd,
      new Set([
        '-d',
        '--max-depth',
        '--threshold',
        '-t',
        '--block-size',
        '-B',
        '--time-style',
        '--exclude',
        '-X',
        '--time',
        '--output',
      ]),
    ),

  // ── File-write commands (create or overwrite) ─────────────────────────────
  //
  // 日本語
  // ファイルを書き込むコマンド（作成または上書き）

  touch: (args, cwd) =>
    getPositionalArgs(
      args,
      new Set(['-t', '-r', '--reference', '--date', '-d', '--time']),
    )
      .filter(looksLikePath)
      .map((p) => ({
        virtualTool: 'write_file' as const,
        filePath: resolvePath(p, cwd),
      })),

  mkdir: (args, cwd) =>
    getPositionalArgs(args, new Set(['-m', '--mode', '-Z', '--context']))
      .filter(looksLikePath)
      .map((p) => ({
        virtualTool: 'write_file' as const,
        filePath: resolvePath(p, cwd),
      })),

  mkfifo: (args, cwd) =>
    getPositionalArgs(args, new Set(['-m', '--mode', '-Z']))
      .filter(looksLikePath)
      .map((p) => ({
        virtualTool: 'write_file' as const,
        filePath: resolvePath(p, cwd),
      })),

  tee: (args, cwd) =>
    getPositionalArgs(args)
      .filter(looksLikePath)
      .map((p) => ({
        virtualTool: 'write_file' as const,
        filePath: resolvePath(p, cwd),
      })),

  cp: (args, cwd) => {
    const targetDir = targetDirectoryPath(args, cwd);
    const flagsWithValue = new Set([
      '-S',
      '--suffix',
      '-t',
      '--target-directory',
      '--backup',
      '--no-target-directory',
      '--sparse',
      '--reflink',
      '-Z',
      '--context',
      '--copy-contents',
    ]);
    const positional = getPositionalArgs(args, flagsWithValue).filter(
      looksLikePath,
    );
    if (positional.length === 0) return [];
    if (targetDir) {
      return [
        ...positional.map((p) => ({
          virtualTool: 'read_file' as const,
          filePath: resolvePath(p, cwd),
        })),
        ...targetDirectoryWrites(targetDir, positional),
      ];
    }
    if (positional.length === 1) {
      return [
        {
          virtualTool: 'read_file',
          filePath: resolvePath(positional[0]!, cwd),
        },
      ];
    }
    const srcs = positional.slice(0, -1);
    const dst = positional[positional.length - 1]!;
    return [
      ...srcs.map((p) => ({
        virtualTool: 'read_file' as const,
        filePath: resolvePath(p, cwd),
      })),
      { virtualTool: 'write_file' as const, filePath: resolvePath(dst, cwd) },
    ];
  },

  mv: (args, cwd) => {
    const targetDir = targetDirectoryPath(args, cwd);
    const flagsWithValue = new Set([
      '-S',
      '--suffix',
      '-t',
      '--target-directory',
      '--backup',
      '-Z',
      '--context',
    ]);
    const positional = getPositionalArgs(args, flagsWithValue).filter(
      looksLikePath,
    );
    if (targetDir && positional.length > 0) {
      return [
        ...positional.map((p) => ({
          virtualTool: 'edit' as const,
          filePath: resolvePath(p, cwd),
        })),
        ...targetDirectoryWrites(targetDir, positional),
      ];
    }
    if (positional.length < 2) return [];
    const srcs = positional.slice(0, -1);
    const dst = positional[positional.length - 1]!;
    return [
      // The source files are edited (moved away — their original location changes)
      //
      // 日本語
      // 移動元のファイルは編集として扱います。移動によって元の場所からなくなるためです。
      ...srcs.map((p) => ({
        virtualTool: 'edit' as const,
        filePath: resolvePath(p, cwd),
      })),
      { virtualTool: 'write_file' as const, filePath: resolvePath(dst, cwd) },
    ];
  },

  install: (args, cwd) => {
    const targetDir = targetDirectoryPath(args, cwd);
    const flagsWithValue = new Set([
      '-m',
      '--mode',
      '-o',
      '--owner',
      '-g',
      '--group',
      '-S',
      '--suffix',
      '-t',
      '--target-directory',
      '-T',
      '--no-target-directory',
      '-Z',
      '--context',
      '-C',
      '--compare',
    ]);
    const positional = getPositionalArgs(args, flagsWithValue).filter(
      looksLikePath,
    );
    if (targetDir && positional.length > 0) {
      return [
        ...positional.map((p) => ({
          virtualTool: 'read_file' as const,
          filePath: resolvePath(p, cwd),
        })),
        ...targetDirectoryWrites(targetDir, positional),
      ];
    }
    if (positional.length < 2) return [];
    const srcs = positional.slice(0, -1);
    const dst = positional[positional.length - 1]!;
    return [
      ...srcs.map((p) => ({
        virtualTool: 'read_file' as const,
        filePath: resolvePath(p, cwd),
      })),
      { virtualTool: 'write_file', filePath: resolvePath(dst, cwd) },
    ];
  },

  dd: (args, cwd) => {
    // dd if=input of=output — arguments are key=value pairs, not flags
    //
    // 日本語
    // dd if=input of=output の引数はフラグではなく key=value の組です。
    const ops: ShellOperation[] = [];
    for (const arg of args) {
      if (arg.startsWith('if=')) {
        const p = arg.slice(3);
        if (looksLikePath(p)) {
          ops.push({ virtualTool: 'read_file', filePath: resolvePath(p, cwd) });
        }
      } else if (arg.startsWith('of=')) {
        const p = arg.slice(3);
        if (looksLikePath(p)) {
          ops.push({
            virtualTool: 'write_file',
            filePath: resolvePath(p, cwd),
          });
        }
      }
    }
    return ops;
  },

  rsync: (args, cwd) => {
    const positional = getPositionalArgs(
      args,
      new Set([
        '-e',
        '--rsh',
        '--rsync-path',
        '--backup-dir',
        '--suffix',
        '--files-from',
        '--include-from',
        '--exclude-from',
        '--filter',
      ]),
    ).filter(looksLikePath);
    if (positional.length === 0) return [];
    if (positional.length === 1) {
      return [
        {
          virtualTool: 'read_file',
          filePath: resolvePath(positional[0]!, cwd),
        },
      ];
    }
    const srcs = positional.slice(0, -1);
    const dst = positional[positional.length - 1]!;
    return [
      ...srcs.map((p) => ({
        virtualTool: 'read_file' as const,
        filePath: resolvePath(p, cwd),
      })),
      { virtualTool: 'write_file' as const, filePath: resolvePath(dst, cwd) },
    ];
  },

  ln: (args, cwd) => {
    // ln [-s] TARGET LINKNAME — the link being created is a write operation
    //
    // 日本語
    // ln [-s] TARGET LINKNAME がリンクを作成する操作を、書き込みとして扱います。
    const targetDir = targetDirectoryPath(args, cwd);
    const positional = getPositionalArgs(
      args,
      new Set(['-S', '--suffix', '-t', '--target-directory', '-b', '--backup']),
    ).filter(looksLikePath);
    if (targetDir && positional.length > 0) {
      return [
        ...positional.map((p) => ({
          virtualTool: 'read_file' as const,
          filePath: resolvePath(p, cwd),
        })),
        ...targetDirectoryWrites(targetDir, positional),
      ];
    }
    if (positional.length < 2) return [];
    const targets = positional.slice(0, -1);
    const linkname = positional[positional.length - 1]!;
    return [
      ...targets.map((p) => ({
        virtualTool: 'read_file' as const,
        filePath: resolvePath(p, cwd),
      })),
      { virtualTool: 'write_file', filePath: resolvePath(linkname, cwd) },
    ];
  },

  // ── File-edit commands (modify or delete existing content) ────────────────
  //
  // 日本語
  // ファイルを編集するコマンド（既存の内容の変更または削除）

  rm: (args, cwd) =>
    getPositionalArgs(args, new Set(['--interactive']))
      .filter(looksLikePath)
      .map((p) => ({
        virtualTool: 'edit' as const,
        filePath: resolvePath(p, cwd),
      })),

  rmdir: (args, cwd) =>
    getPositionalArgs(
      args,
      new Set(['--ignore-fail-on-non-empty', '-p', '--parents']),
    )
      .filter(looksLikePath)
      .map((p) => ({
        virtualTool: 'edit' as const,
        filePath: resolvePath(p, cwd),
      })),

  unlink: (args, cwd) =>
    getPositionalArgs(args)
      .filter(looksLikePath)
      .map((p) => ({
        virtualTool: 'edit' as const,
        filePath: resolvePath(p, cwd),
      })),

  shred: (args, cwd) =>
    getPositionalArgs(
      args,
      new Set(['-n', '--iterations', '-s', '--size', '--random-source']),
    )
      .filter(looksLikePath)
      .map((p) => ({
        virtualTool: 'edit' as const,
        filePath: resolvePath(p, cwd),
      })),

  truncate: (args, cwd) =>
    getPositionalArgs(
      args,
      new Set([
        '-s',
        '--size',
        '-r',
        '--reference',
        '-o',
        '-I',
        '-c',
        '--io-blocks',
        '--no-create',
      ]),
    )
      .filter(looksLikePath)
      .map((p) => ({
        virtualTool: 'edit' as const,
        filePath: resolvePath(p, cwd),
      })),

  chmod: (args, cwd) => {
    // chmod [opts] MODE file... — the mode is the first positional arg.
    // Apply slice(1) BEFORE filter so that numeric modes like '755' (which are
    // filtered by looksLikePath) don't cause the file path to be dropped.
    //
    // 日本語
    // chmod [opts] MODE file... では、最初の位置引数がモードです。
    // フィルターより先に slice(1) を実行します。'755' のような数値のモードが
    // looksLikePath で先に除かれると、ファイルパスまで取り除いてしまうためです。
    const positional = getPositionalArgs(
      args,
      new Set(['-f', '--reference', '--from']),
    );
    return positional
      .slice(1)
      .filter(looksLikePath)
      .map((p) => ({
        virtualTool: 'edit' as const,
        filePath: resolvePath(p, cwd),
      }));
  },

  chown: (args, cwd) => {
    // chown [opts] OWNER[:GROUP] file... — the owner spec is the first positional.
    //
    // 日本語
    // chown [opts] OWNER[:GROUP] file... では最初の位置引数が所有者の指定です。
    const positional = getPositionalArgs(
      args,
      new Set(['--from', '--reference']),
    );
    return positional
      .slice(1)
      .filter(looksLikePath)
      .map((p) => ({
        virtualTool: 'edit' as const,
        filePath: resolvePath(p, cwd),
      }));
  },

  chgrp: (args, cwd) => {
    const positional = getPositionalArgs(args, new Set(['--reference']));
    return positional
      .slice(1)
      .filter(looksLikePath)
      .map((p) => ({
        virtualTool: 'edit' as const,
        filePath: resolvePath(p, cwd),
      }));
  },

  rename: (args, cwd) => {
    // rename FROM TO file... — skip first two positionals (the from/to patterns)
    //
    // 日本語
    // rename FROM TO file... では先頭2個の位置引数（変換前後のパターン）を飛ばします。
    const positional = getPositionalArgs(args).filter(looksLikePath);
    return positional.slice(2).map((p) => ({
      virtualTool: 'edit' as const,
      filePath: resolvePath(p, cwd),
    }));
  },

  patch: (args, cwd) => {
    const output = getFlagValue(args, '-o', '--output');
    const outputOps =
      output && looksLikePath(output)
        ? [
            {
              virtualTool: 'edit' as const,
              filePath: resolvePath(output, cwd),
            },
          ]
        : [];

    return [
      ...outputOps,
      ...getPositionalArgs(
        args,
        new Set(['-i', '--input', '-d', '--directory', '-o', '--output']),
      )
        .filter(looksLikePath)
        .map((p) => ({
          virtualTool: 'edit' as const,
          filePath: resolvePath(p, cwd),
        })),
    ];
  },

  perl: (args, cwd) => {
    const hasInPlace = args.some(
      (a) =>
        a === '-i' ||
        a.startsWith('-i') ||
        a === '--in-place' ||
        a.startsWith('--in-place=') ||
        hasCombinedShortFlag(a, 'i'),
    );
    const hasExplicitScript = args.some(
      (a) =>
        a === '-e' ||
        a === '-f' ||
        a.startsWith('-e') ||
        hasCombinedShortFlag(a, 'e'),
    );
    const positional = getPositionalArgs(
      args,
      new Set(['-e', '-f', '-I', '-M', '-m', '-0']),
    ).filter(looksLikePath);
    const files = hasExplicitScript ? positional : positional.slice(1);
    const tool: 'edit' | 'read_file' = hasInPlace ? 'edit' : 'read_file';
    return files.map((p) => ({
      virtualTool: tool,
      filePath: resolvePath(p, cwd),
    }));
  },

  sed: (args, cwd) => {
    // sed [-i] SCRIPT file... or sed -e SCRIPT file...
    // With -i: in-place edit (virtualTool = 'edit'); otherwise read (virtualTool = 'read_file')
    //
    // 日本語
    // -i があればその場で編集するため virtualTool は 'edit'、なければ読み取りなので 'read_file' です。
    const hasInPlace = args.some(
      (a) =>
        a === '-i' ||
        a.startsWith('-i') ||
        a === '--in-place' ||
        a.startsWith('--in-place=') ||
        hasCombinedShortFlag(a, 'i'),
    );
    const hasExplicitScript = args.some(
      (a) =>
        a === '-e' ||
        a === '-f' ||
        a.startsWith('-e') ||
        hasCombinedShortFlag(a, 'e'),
    );
    const flagsWithValue = new Set([
      '-e',
      '-f',
      '--expression',
      '--file',
      // NOTE: -i is intentionally absent — it is an optional-suffix flag
      // (e.g. `-i`, `-i.bak`) and does NOT consume the next token as a value.
      //
      // 日本語
      // -i は任意の接尾辞を持つフラグなので、意図的に一覧に含めていません。
      // `-i` や `-i.bak` のように記述し、次のトークンを値として消費しません。
      '-l',
      '--line-length',
      '--sandbox',
      '-s',
      '--separate',
    ]);
    const positional = getPositionalArgs(args, flagsWithValue).filter(
      looksLikePath,
    );
    // If -e/-f was used, all positionals are file paths.
    // Otherwise, the first positional is the script expression.
    //
    // 日本語
    // -e または -f を指定していれば、すべての位置引数はファイルパスです。
    // それ以外では最初の位置引数がスクリプト式です。
    const filePaths = hasExplicitScript ? positional : positional.slice(1);
    const tool: 'edit' | 'read_file' = hasInPlace ? 'edit' : 'read_file';
    return filePaths.map((p) => ({
      virtualTool: tool,
      filePath: resolvePath(p, cwd),
    }));
  },

  awk: (args, cwd) => {
    // awk [-F sep] [-v var=val] PROGRAM file...
    // The PROGRAM is the first positional — it will contain `{...}` which is
    // filtered out by looksLikePath, so we don't need special handling.
    //
    // 日本語
    // 最初の位置引数は PROGRAM です。そこに含まれる `{...}` は
    // looksLikePath で除外されるので、特別に処理する必要はありません。
    const hasInPlace = getFlagValue(args, '-i', '--include') === 'inplace';
    const flagsWithValue = new Set([
      '-F',
      '-f',
      '-v',
      '-m',
      '-W',
      '-M',
      '--source',
      '--include',
      '--load',
      '-b',
      '--characters-as-bytes',
      '-c',
      '--traditional',
      '-d',
      '-D',
      '--debug',
      '-e',
      '--exec',
      '-h',
      '--help',
      '-i',
      '--lint',
      '-o',
      '-p',
      '-r',
      '-s',
      '-S',
      '-t',
      '-V',
    ]);
    const tool: 'edit' | 'read_file' = hasInPlace ? 'edit' : 'read_file';
    return getPositionalArgs(args, flagsWithValue)
      .filter(looksLikePath)
      .map((p) => ({
        virtualTool: tool,
        filePath: resolvePath(p, cwd),
      }));
  },
  gawk: (a, d) => (COMMANDS['awk'] as CommandHandler)(a, d),

  // ── WebFetch commands ─────────────────────────────────────────────────────
  //
  // 日本語
  // WebFetch に対応するコマンド

  curl: (args, cwd) => {
    const flagsWithValue = new Set([
      '-o',
      '-O',
      '--output',
      '-u',
      '--user',
      '-A',
      '--user-agent',
      '-H',
      '--header',
      '-d',
      '--data',
      '--data-binary',
      '--data-raw',
      '--data-urlencode',
      '-X',
      '--request',
      '-F',
      '--form',
      '-e',
      '--referer',
      '-T',
      '--upload-file',
      '--cacert',
      '--capath',
      '--cert',
      '--key',
      '--pass',
      '-m',
      '--max-time',
      '--connect-timeout',
      '-r',
      '--range',
      '--limit-rate',
      '-b',
      '--cookie',
      '-c',
      '--cookie-jar',
      '--proxy',
      '-U',
      '--proxy-user',
      '-K',
      '--config',
      '--netrc-file',
      '--resolve',
      '--connect-to',
      '-w',
      '--write-out',
      '-x',
      '-Y',
      '--speed-limit',
      '--speed-time',
      '-y',
      '--max-filesize',
      '--proto',
      '--proto-redir',
      '-E',
      '--cert-type',
      '--key-type',
    ]);
    const output = writeOpForFlag(args, cwd, '-o', '--output');
    return [
      ...(output ? [output] : []),
      ...getPositionalArgs(args, flagsWithValue)
        .filter(
          (p) =>
            p.includes('://') || /^https?:\/\//.test(p) || /^ftp:\/\//.test(p),
        )
        .flatMap((url) => {
          const op = webOp(url);
          return op ? [op] : [];
        }),
    ];
  },

  wget: (args, cwd) => {
    const flagsWithValue = new Set([
      '-O',
      '--output-document',
      '-P',
      '--directory-prefix',
      '-o',
      '--output-file',
      '-a',
      '--append-output',
      '-U',
      '--user-agent',
      '--header',
      '-e',
      '--execute',
      '--tries',
      '-t',
      '-T',
      '--timeout',
      '--wait',
      '-w',
      '--quota',
      '-Q',
      '--bind-address',
      '--limit-rate',
      '--user',
      '--password',
      '--proxy-user',
      '--proxy-password',
      '-i',
      '--input-file',
      '--base',
      '--config',
      '--referer',
      '-D',
      '--domains',
      '--exclude-domains',
      '-I',
      '--include-directories',
      '-X',
      '--exclude-directories',
      '--regex-type',
      '-A',
      '-R',
      '--accept',
      '--reject',
      '--no-check-certificate',
      '--ca-certificate',
      '--ca-directory',
      '--certificate',
      '--private-key',
    ]);
    const output = writeOpForFlag(args, cwd, '-O', '--output-document');
    return [
      ...(output ? [output] : []),
      ...getPositionalArgs(args, flagsWithValue)
        .filter((p) => p.includes('://') || /^https?:\/\//.test(p))
        .flatMap((url) => {
          const op = webOp(url);
          return op ? [op] : [];
        }),
    ];
  },

  fetch: (args) => {
    // BSD `fetch` utility
    //
    // 日本語
    // BSD の `fetch` ユーティリティー
    const flagsWithValue = new Set([
      '-o',
      '-q',
      '-v',
      '-a',
      '-T',
      '-S',
      '--no-verify-peer',
      '--no-verify-hostname',
      '--ca-cert',
    ]);
    return getPositionalArgs(args, flagsWithValue)
      .filter((p) => p.includes('://'))
      .flatMap((url) => {
        const op = webOp(url);
        return op ? [op] : [];
      });
  },
};

// ─────────────────────────────────────────────────────────────────────────────
// Transparent prefix commands
// ─────────────────────────────────────────────────────────────────────────────
//
// 日本語
// 後続の実コマンドをそのまま実行する接頭コマンド

/**
 * Flags that consume the next argument as their value, for specific prefix
 * commands.  Used by the prefix-stripping logic to correctly skip flag values
 * (e.g. `-u root` in `sudo -u root cat /etc/shadow`).
 *
 * 日本語
 * 特定の接頭コマンドで、次の引数を値として消費するフラグです。接頭辞を取り除くときに値も正しく飛ばすために使います。上の sudo の例では `-u root` に該当します。
 */
const PREFIX_COMMAND_FLAGS_WITH_VALUE = new Map<string, ReadonlySet<string>>([
  [
    'sudo',
    new Set([
      '-u',
      '--user',
      '-g',
      '--group',
      '-C',
      '--close-from',
      '-c',
      '--login-class',
      '-D',
      '--chdir',
      '-p',
      '--prompt',
      '-r',
      '--role',
      '-t',
      '--type',
      '-T',
      '--command-timeout',
      '-U',
      '--other-user',
    ]),
  ],
  ['timeout', new Set(['-s', '--signal', '-k', '--kill-after'])],
]);

/**
 * Commands that act as transparent wrappers around the actual command.
 * When encountered, the prefix is stripped and the analysis recurses on
 * the remaining command string.
 *
 * Examples:
 *   `sudo cat /etc/shadow`     → analyse `cat /etc/shadow`
 *   `timeout 10 wget http://…` → analyse `wget http://…`
 *
 * 日本語
 * 実際のコマンドを包むだけのコマンドです。出現したら接頭部を取り除き、残りのコマンド文字列を再帰的に解析します。上の例で解析するのは、それぞれ sudo と timeout に続くコマンドです。
 */
const PREFIX_COMMANDS = new Set([
  'sudo',
  'doas', // OpenBSD sudo alternative（OpenBSD の sudo の代替）
  'env',
  'time',
  'nice',
  'ionice',
  'nohup',
  'timeout',
  'unbuffer',
  'stdbuf',
]);

// ─────────────────────────────────────────────────────────────────────────────
// Main entry point
// ─────────────────────────────────────────────────────────────────────────────
//
// 日本語
// 主処理の入口

/**
 * Extract virtual file/network operations from a single simple shell command.
 *
 * This function expects a **single simple command** (no `&&`, `||`, `;`, `|`
 * operators).  Use `splitCompoundCommand()` before calling this for compound
 * commands.
 *
 * Returns an empty array for:
 *   - Commands not in the known command table (safe default)
 *   - Empty or whitespace-only input
 *   - Pure environment variable assignments (`FOO=bar`)
 *
 *
 * 日本語
 * 1つの単純なシェルコマンドから仮想のファイル操作とネットワーク操作を抽出します。
 * この関数は、`&&`、`||`、`;`、`|` などを含まない単純コマンドを1つ受け取ります。複合コマンドには事前に `splitCompoundCommand()` を使ってください。
 * 既知のコマンド表にないコマンドでは、安全な既定値として空の配列を返します。入力が空か空白のみ、または `FOO=bar` のような環境変数の代入だけの場合も同様です。
 * @param simpleCommand - A single shell command without compound operators.
 *
 * 複合演算子のない単一のシェルコマンド
 * @param cwd           - Working directory for resolving relative paths.
 *
 * 相対パスを解決する基準の作業ディレクトリ
 */
export function extractShellOperations(
  simpleCommand: string,
  cwd: string,
): ShellOperation[] {
  if (!simpleCommand.trim()) return [];

  const fdRedirects = new Set<number>();
  const fdCloses = new Set<number>();
  const bares: string[] = [];
  const tokens = tokenize(simpleCommand, fdRedirects, fdCloses, bares);
  if (tokens.length === 0) return [];

  // Extract I/O redirections before dispatching to the command handler.
  // This mutates `tokens` in-place by removing redirect tokens.
  //
  // 日本語
  // コマンドハンドラーに渡す前に入出力のリダイレクトを抽出します。
  // リダイレクト用のトークンを取り除くため、`tokens` をその場で変更します。
  const { readFiles: redirectReads, writeFiles: redirectWrites } =
    extractRedirects(tokens, cwd, fdRedirects, fdCloses, bares);

  while (tokens[0] && isEnvAssignmentToken(tokens[0])) {
    tokens.shift();
  }

  const cmdName = tokens[0];
  if (!cmdName) {
    // Only assignments and/or redirections were present.
    //
    // 日本語
    // 代入、リダイレクト、またはその両方しか含まれていません。
    return toRedirectOperations({
      readFiles: redirectReads,
      writeFiles: redirectWrites,
    });
  }

  const ops: ShellOperation[] = [];

  // ── Transparent prefix commands ───────────────────────────────────────────
  //
  // 日本語
  // 後続の実コマンドを実行する接頭コマンド
  if (PREFIX_COMMANDS.has(cmdName)) {
    const flagsWithVal = PREFIX_COMMAND_FLAGS_WITH_VALUE.get(cmdName);
    // Find where the actual command starts (after flags, flag-values, and env
    // variable assignments).  For example:
    //   sudo -u root cat /file  →  startIdx skips '-u' AND 'root'
    //
    // 日本語
    // フラグ、その値、環境変数の代入を読み飛ばし、
    // 実際のコマンドが始まる位置を求めます。
    // 上の sudo の例では startIdx が '-u' と 'root' の両方を飛ばします。
    let startIdx = 1;
    while (startIdx < tokens.length) {
      const t = tokens[startIdx]!;
      if (t.startsWith('-')) {
        // Skip the flag itself
        //
        // 日本語
        // フラグ自体を飛ばします。
        startIdx++;
        // If this flag takes a separate value argument, skip that too
        //
        // 日本語
        // このフラグが別トークンの値引数を取る場合は、その値も飛ばします。
        if (
          flagsWithVal?.has(t) &&
          startIdx < tokens.length &&
          !tokens[startIdx]!.startsWith('-')
        ) {
          startIdx++;
        }
      } else if (isEnvAssignmentToken(t)) {
        // Environment variable assignment: skip
        //
        // 日本語
        // 環境変数の代入は飛ばします。
        startIdx++;
      } else {
        break;
      }
    }
    // `timeout DURATION command` — the duration is a numeric positional that
    // precedes the actual command.  Skip it.
    //
    // 日本語
    // `timeout DURATION command` では実際のコマンドの前に、
    // 時間を表す数値の位置引数があるので飛ばします。
    if (
      cmdName === 'timeout' &&
      startIdx < tokens.length &&
      /^\d/.test(tokens[startIdx]!)
    ) {
      startIdx++;
    }
    if (startIdx < tokens.length) {
      // Reconstruct the inner command and recurse
      //
      // 日本語
      // 内側のコマンドを組み直し、再帰的に処理します。
      const innerCommand = tokens.slice(startIdx).join(' ');
      ops.push(...extractShellOperations(innerCommand, cwd));
    }
  } else {
    // ── Dispatch to the known-command handler ─────────────────────────────
    //
    // 日本語
    // 既知のコマンド用のハンドラーに処理を渡します。
    const handler = COMMANDS[cmdName];
    if (handler) {
      const args = tokens.slice(1);
      ops.push(...handler(args, cwd));
    }
    // Unknown commands: return no ops (safe — we don't guess what we don't know)
    //
    // 日本語
    // 未知のコマンドでは、動作を推測せず、空の操作一覧を返します。
  }

  // Append redirect-derived operations
  //
  // 日本語
  // リダイレクトから得た操作を追加します。
  ops.push(
    ...toRedirectOperations({
      readFiles: redirectReads,
      writeFiles: redirectWrites,
    }),
  );

  return ops;
}

// ─────────────────────────────────────────────────────────────────────────────
// Compound-aware extractor
// ─────────────────────────────────────────────────────────────────────────────
//
// 日本語
// 複合コマンドに対応する抽出処理

/**
 * Cap on recursive shell-wrapper unwrapping. A pathological command can wrap
 * itself many levels deep (`bash -lc "bash -lc \"...\""`) to obscure intent;
 * after this many unwraps we stop and analyse whatever remains as-is. Four is
 * enough for every legitimate wrapper combination observed in the wild
 * (login shells, sandbox shells, tmux send-keys).
 *
 * 日本語
 * シェルのラッパーを再帰的に取り除く回数の上限です。特殊なコマンドは何層もラッパーを重ねて意図を分かりにくくできます。この回数まで取り除いたら止め、残りをそのまま解析します。ログインシェル、サンドボックスのシェル、tmux send-keys など、実際に確認した正当な組み合わせには4層で十分です。
 */
const MAX_SHELL_UNWRAP_DEPTH = 4;

/**
 * Classify a literal `cd` command and resolve its target cwd when static.
 * Dynamic targets (command substitutions, variable expansions, `cd -`) are
 * reported separately so callers can mark subsequent relative paths as
 * uncertain instead of trusting a guessed cwd.
 *
 * Used by {@link extractShellOperationsAcrossCommand} to track the effective
 * cwd left-to-right across compound segments, so a segment like
 * `cd .qwen && echo > settings.json` correctly attributes the write to
 * `<cwd>/.qwen/settings.json`.
 *
 * 日本語
 * リテラルの `cd` コマンドを分類し、静的に解決できる場合は移動先の作業ディレクトリを求めます。コマンド置換、変数展開、`cd -` などの動的な移動先は別に報告し、呼び出し元が作業ディレクトリを推測せず、後続の相対パスを未確定として扱えるようにします。
 * {@link extractShellOperationsAcrossCommand} が複合コマンドの区間を左から右へ読みながら、有効な作業ディレクトリを追跡するために使います。上の例では、書き込み先が `<cwd>/.qwen/settings.json` になります。
 */
type CdResolution =
  | { kind: 'not-cd' }
  | { kind: 'dynamic'; redirects: RedirectResult }
  | {
      kind: 'static';
      cwd: string;
      cwdUnknown: boolean;
      redirects: RedirectResult;
    };

function isDynamicShellPath(word: string): boolean {
  return word.includes('$') || word.includes('`');
}

function resolveCdTargetCwd(
  command: string,
  cwd: string,
  cwdUnknown: boolean,
): CdResolution {
  const fdRedirects = new Set<number>();
  const fdCloses = new Set<number>();
  const bares: string[] = [];
  const words = tokenize(command, fdRedirects, fdCloses, bares);
  // extractRedirects compacts `words` and `bares` together, so the target and
  // its marking are read from the filtered arrays.
  //
  // 日本語
  // extractRedirects は `words` と `bares` を同時に詰めるため、
  // 対象とそれに対応する印は、フィルター後の配列から読み取ります。
  const redirects = extractRedirects(words, cwd, fdRedirects, fdCloses, bares);

  if (words[0] === 'popd') return { kind: 'dynamic', redirects };
  if (words[0] !== 'cd' && words[0] !== 'pushd') return { kind: 'not-cd' };

  if (words[0] === 'pushd') {
    if (words.length === 1) return { kind: 'dynamic', redirects };
    if (/^[+-]\d+$/.test(words[1]!)) return { kind: 'dynamic', redirects };
    if (words[1] === '-n') return { kind: 'dynamic', redirects };
  }

  // Skip POSIX `cd` flags (-L, -P, --, -e, -@) without consuming the special
  // `cd -` (previous directory) which is non-static and should bail out.
  //
  // 日本語
  // POSIX の `cd` のフラグ（-L、-P、--、-e、-@）を飛ばします。
  // 特別な `cd -` は直前のディレクトリを指し、静的に判定できないので、ここで消費せず処理を打ち切ります。
  let targetIndex = 1;
  while (
    targetIndex < words.length &&
    words[targetIndex]!.startsWith('-') &&
    words[targetIndex] !== '-' &&
    words[targetIndex] !== '--'
  ) {
    targetIndex++;
  }
  if (words[targetIndex] === '--') {
    targetIndex++;
  }

  const target = words[targetIndex] ?? process.env['HOME'];
  if (!target || target === '-' || isDynamicShellPath(target)) {
    return { kind: 'dynamic', redirects };
  }
  const targetBare = bares[targetIndex];
  // A target the shell had to decode (`cd $'\x7e'` is the literal directory
  // `~`, never $HOME) may not exist at all — bash then fails the cd and the
  // rest of the segment runs where it already was — so resolve it without
  // tilde expansion and keep the fail-closed marking. An ABSOLUTE target does
  // not depend on the cwd whichever way the cd goes, so quoting alone must not
  // escalate every later write in the segment.
  //
  // 日本語
  // シェルがデコードする移動先は、ディレクトリ自体が存在しないことがあります。
  // 上の例では $HOME ではなく、文字どおり `~` を指します。存在しなければ Bash の cd が失敗し、
  // 区間の残りは元の作業ディレクトリで実行されるため、移動先を
  // チルダ展開せずに解決して、安全側に判定する印を残します。絶対パスは
  // cd がどちらに転んでも作業ディレクトリに依存しないので、
  // 引用符があるだけで区間内の後続の書き込みをすべて厳しい扱いにしてはいけません。
  const targetIsDecoded =
    targetBare !== undefined &&
    targetBare.length === target.length &&
    (!targetBare.includes('1') ||
      (targetBare.startsWith('0') &&
        (target === '~' || target.startsWith('~/')))) &&
    !isShellAbsolutePath(target);

  return {
    kind: 'static',
    cwd: resolvePath(target, cwd, targetBare),
    cwdUnknown: targetIsDecoded || (cwdUnknown && !isShellAbsolutePath(target)),
    redirects,
  };
}

function toRedirectOperations({
  readFiles,
  writeFiles,
}: RedirectResult): ShellOperation[] {
  return [
    ...readFiles.map((filePath) => ({
      virtualTool: 'read_file' as const,
      filePath,
    })),
    ...writeFiles.map((filePath) => ({
      virtualTool: 'write_file' as const,
      filePath,
    })),
  ];
}

/**
 * Compound-aware shell-operation extractor.
 *
 * Unlike {@link extractShellOperations} (which only handles ONE simple
 * command), this walks an arbitrary compound shell string and returns every
 * virtual file / network operation it can statically resolve, while
 * tracking effective cwd through literal `cd` segments and recursively
 * unwrapping shell wrappers (`bash -lc '...'`, `sh -c "..."`).
 *
 * Behaviour:
 *   - `splitCompoundCommand` produces the segment boundaries.
 *   - Literal `cd <dir>` segments shift the effective cwd for subsequent
 *     segments; redirects on a `cd` segment are reported from the cwd where
 *     that segment starts.
 *   - Dynamic `cd` targets (variables, substitutions, `cd -`) keep the last
 *     known cwd for best-effort path extraction and mark subsequent relative
 *     file operations with `cwdUnknown`.
 *   - Shell wrappers are unwrapped after the outer command is split, so
 *     wrapper suffixes remain visible while inner compound operators
 *     (`&&`, `;`, `|`) are still recursively discovered.
 *   - Operation order is preserved across segments.
 *
 * Single source of truth for compound shell analysis: both the
 * PermissionManager (matching `Edit/Write` rules against shell writes) and
 * AUTO mode (force-reviewing protected shell writes) call into this
 * function so a deny / ask / force-review verdict is consistent regardless
 * of how the shell call was wrapped.
 *
 *
 * 日本語
 * 複合シェルコマンドから操作を抽出します。
 * 単純コマンド1つを扱う {@link extractShellOperations} に対し、こちらは任意の複合コマンド文字列を走査します。リテラルの `cd` を追跡して実効作業ディレクトリを求め、シェルのラッパーを再帰的に取り除きながら、静的に解決できる仮想のファイル操作とネットワーク操作をすべて返します。
 * - `splitCompoundCommand` で区間の境界を求めます。
 * - リテラルの `cd <dir>` は後続区間の実効作業ディレクトリを変更します。`cd` と同じ区間のリダイレクトは、その区間の開始時点の作業ディレクトリを基準に報告します。
 * - 変数、置換、`cd -` など動的な移動先では、判明している最後の作業ディレクトリで可能な範囲のパス抽出を行い、後続の相対ファイル操作に `cwdUnknown` を付けます。
 * - 外側のコマンドを分割した後にラッパーを取り除きます。ラッパーの後続部分を残し、内側の `&&`、`;`、`|` も再帰的に検出します。
 * - 区間をまたいで操作の順序を保ちます。
 * シェルの書き込みと `Edit/Write` ルールを照合する PermissionManager と、保護された書き込みを必ず審査する AUTO モードは、どちらもこの関数で複合コマンドを解析します。シェル呼び出しの包み方によらず、拒否、確認、強制審査の判定が揃います。上の例では移動先の設定ファイルへの書き込みが抽出されます。
 * @example
 *   extractShellOperationsAcrossCommand(
 *     "cd .qwen && bash -lc 'echo {} > settings.json'",
 *     '/repo',
 *   )
 *   // → [{ virtualTool: 'write_file', filePath: '/repo/.qwen/settings.json' }]
 */
export function extractShellOperationsAcrossCommand(
  command: string,
  cwd: string,
): ShellOperation[] {
  return walkCompoundCommand(command, cwd, 0, false);
}

function extractFindExecOps(args: string[], cwd: string): ShellOperation[] {
  const ops: ShellOperation[] = [];
  for (let i = 0; i < args.length; i++) {
    const marker = args[i]!;
    if (
      marker !== '-exec' &&
      marker !== '-execdir' &&
      marker !== '-ok' &&
      marker !== '-okdir'
    ) {
      continue;
    }

    const inner: string[] = [];
    i++;
    while (i < args.length && args[i] !== ';' && args[i] !== '+') {
      inner.push(args[i]!);
      i++;
    }
    if (inner.length === 0) continue;

    const innerCommand = inner
      .map((arg) => arg.replaceAll('{}', '__find_exec_path__'))
      .join(' ');
    const innerOps = extractShellOperationsAcrossCommand(innerCommand, cwd);
    ops.push(
      ...(marker.endsWith('dir')
        ? markCwdUnknownOps(innerOps, innerCommand, cwd)
        : innerOps),
    );
  }
  return ops;
}

function stripHeredocBodies(command: string): string {
  const lines = command.split('\n');
  const kept: string[] = [];
  const pendingDelimiters: string[] = [];

  for (const line of lines) {
    if (pendingDelimiters.length > 0) {
      if (line.trim() === pendingDelimiters[0]) {
        pendingDelimiters.shift();
      }
      continue;
    }

    kept.push(line);
    pendingDelimiters.push(...getHeredocDelimiters(line));
  }

  return kept.join('\n');
}

function getHeredocDelimiters(line: string): string[] {
  const delimiters: string[] = [];
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;

    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && !inSingle) {
      escaped = true;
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
    if (inSingle || inDouble || ch !== '<' || line[i + 1] !== '<') {
      continue;
    }
    if (line[i + 2] === '<') {
      i += 2;
      continue;
    }

    let wordStart = i + 2;
    if (line[wordStart] === '-') wordStart++;
    while (line[wordStart] === ' ' || line[wordStart] === '\t') {
      wordStart++;
    }

    const quote = line[wordStart];
    const quoted = quote === "'" || quote === '"';
    if (quoted) wordStart++;

    let wordEnd = wordStart;
    while (wordEnd < line.length) {
      const wordCh = line[wordEnd]!;
      if (quoted ? wordCh === quote : !/[A-Za-z0-9_./-]/.test(wordCh)) {
        break;
      }
      wordEnd++;
    }

    if (wordEnd > wordStart) {
      delimiters.push(line.slice(wordStart, wordEnd));
    }
    i = wordEnd;
  }
  return delimiters;
}

function walkCompoundCommand(
  command: string,
  cwd: string,
  depth: number,
  initialCwdUnknown: boolean,
): ShellOperation[] {
  const subCommands = splitCompoundCommandSegments(stripHeredocBodies(command));

  const ops: ShellOperation[] = [];
  let effectiveCwd = cwd;
  let cwdUnknown = initialCwdUnknown;

  for (const { command: sub, terminator } of subCommands) {
    // `cd x & …` runs the `cd` in a background subshell, so it does not move
    // the cwd the following segments run in. Treating it as a foreground `cd`
    // would attribute their relative writes to the wrong directory — for
    // `cd /tmp & echo {} > settings.json` the write lands in the *original*
    // cwd, which is exactly where a protected settings file would be.
    //
    // 日本語
    // `cd x & …` では `cd` がバックグラウンドのサブシェルで実行されるため、
    // 後続区間の作業ディレクトリは変わりません。フォアグラウンドの `cd` と同じに扱うと、
    // 相対パスへの書き込みを別のディレクトリに割り当ててしまいます。
    // 上の例で実際に書き込むのは元の作業ディレクトリであり、
    // そこに保護対象の設定ファイルがある場合があります。
    const backgrounded = terminator === '&';

    const cdTarget = resolveCdTargetCwd(sub, effectiveCwd, cwdUnknown);
    if (cdTarget.kind !== 'not-cd') {
      const redirectOps = toRedirectOperations(cdTarget.redirects);
      ops.push(
        ...(cwdUnknown
          ? markCwdUnknownOps(redirectOps, sub, effectiveCwd)
          : redirectOps),
      );
      if (!backgrounded) {
        if (cdTarget.kind === 'static') {
          effectiveCwd = cdTarget.cwd;
          cwdUnknown = cdTarget.cwdUnknown;
        } else {
          cwdUnknown = true;
        }
      }
      continue;
    }

    // Unwrap per segment, after the outer split, so wrapper suffixes like
    // `bash -lc 'safe' && echo > file` are not discarded.
    //
    // 日本語
    // 外側を分割した後で区間ごとにラッパーを取り除きます。
    // 上の例のようにラッパーの後に続く部分を捨てないためです。
    if (depth < MAX_SHELL_UNWRAP_DEPTH) {
      const subUnwrapped = stripShellWrapper(sub);
      if (subUnwrapped !== sub) {
        ops.push(
          ...walkCompoundCommand(
            subUnwrapped,
            effectiveCwd,
            depth + 1,
            cwdUnknown,
          ),
        );
        continue;
      }
    } else if (stripShellWrapper(sub) !== sub) {
      shellSemanticsDebugLogger.warn(
        `Shell wrapper unwrap depth limit reached (${MAX_SHELL_UNWRAP_DEPTH}); analysing remaining command as-is.`,
      );
    }

    const subOps = extractShellOperations(sub, effectiveCwd);
    if (cwdUnknown) {
      ops.push(...markCwdUnknownOps(subOps, sub, effectiveCwd));
    } else {
      ops.push(...subOps);
    }
  }

  return ops;
}

function hasAbsolutePathTokenForOperation(
  command: string,
  cwd: string,
  filePath: string,
): boolean {
  for (const token of tokenize(command)) {
    // `[12]?>&` and `<&` come before `1>`, `>` and `<`, or those would match
    // first and leave `&/abs/path`. A quoted `&` (`>"&"/tmp/x` writes the
    // relative `&/tmp/x`) can't match by mistake: the resolved path must
    // equal the operation's path.
    //
    // 日本語
    // `[12]?>&` と `<&` は `1>`、`>`、`<` より先に照合します。
    // 後者が先に一致すると `&/abs/path` が残るためです。引用された `&` の例では
    // 相対パス `&/tmp/x` に書き込みます。解決したパスが操作のパスと
    // 等しくなければならないので、引用された形式が誤って一致することはありません。
    const redirectTarget = token.match(
      // `>|` / `N>|` are the clobber spellings and must be tried before the
      // bare `>` alternatives, or `>|/abs/p.txt` yields `|/abs/p.txt` — not a
      // shell-absolute path, so a `cd $D && … >|/abs/p.txt` was flagged
      // `pathMayDependOnCwd` while the `>` form was not.
      //
      // 日本語
      // `>|` と `N>|` は上書き禁止を無視する表記なので、単独の `>` より先に試します。
      // 単独の形を先に試すと、上の例では `|/abs/p.txt` が取り出され、
      // シェル上の絶対パスになりません。このため `>|` を使った例では、
      // `>` の場合と異なり `pathMayDependOnCwd` が付きました。
      /^(?:1>>|[12]?>\||[12]?>&|<&|1>|>>|>|2>>|2>|&>>|&>|<)([\s\S]+)$/,
    )?.[1];
    const candidate = redirectTarget ?? token;
    if (
      looksLikePath(candidate) &&
      isShellAbsolutePath(candidate) &&
      resolvePath(candidate, cwd) === filePath
    ) {
      return true;
    }
  }
  return false;
}

function markCwdUnknownOps(
  ops: ShellOperation[],
  command: string,
  cwd: string,
): ShellOperation[] {
  return ops.map((op) => {
    if (!op.filePath) return op;
    return {
      ...op,
      cwdUnknown: true,
      pathMayDependOnCwd: !hasAbsolutePathTokenForOperation(
        command,
        cwd,
        op.filePath,
      ),
    };
  });
}
