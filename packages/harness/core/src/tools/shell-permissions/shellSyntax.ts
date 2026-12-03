/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Node } from 'web-tree-sitter';
import { parse } from 'shell-quote';
import { withBashSyntaxTree } from '../../utils/shell-utils.js';
import {
  SHELL_INTERPRETERS as SHELLS,
  SHELL_WRAPPERS,
  SHELL_STDIN_FORWARDERS,
  normalizeShellCommandName,
} from './shellStringAnalysis.js';

// 【補足】このファイルの役割:
// tree-sitter（web-tree-sitter による Bash の構文解析器）で得た構文木を使い、シェルコマンドを
// 「権限判定に使いやすい形」に読み替える。主な関数は readShellSyntax()。
// - コメントやヒアドキュメント（heredoc）の本文などの「実行されないデータ部分」を空白で消したソースを作る
// - 構文木上のコマンドノード（command 等）を列挙する
// - `bash <<'EOF' ... EOF` のようにシェルが標準入力をスクリプトとして読む場合、その本文を embeddedScripts として取り出す
// 主な呼び出し元: shellCommandAnalysis.ts（解析の入口）、shellExecutionAnalysis.ts の collectShellExecutions()。
// substitutionSource は dangerousRemoval.ts のコマンド置換数カウントに使われる。
// tree-sitter が未初期化・構文エラーのときは null を返し、呼び出し側は removeShellContinuations() による
// 簡易処理にフォールバックする。

// 【補足】readShellSyntax() の結果。interface は Java の interface と同様に「形」だけを定義するが、
// TypeScript では構造的型付け（structural typing）なので、同じプロパティを持つオブジェクトなら何でも当てはまる。

export interface ShellSyntax {
  /** For permission analysis only; tool execution must use the original command. */
  // 権限判定専用のソース（コメントやヒアドキュメント本文を空白に置換済み）。実際の実行には必ず元のコマンドを使うこと。
  source: string;
  // 【補足】構文木から見つけたコマンドノードの文字列（出現順）。ヒアドキュメント本文内のコマンド置換なども含む。
  commands: string[];
  // 【補足】シェル（bash, sh 等）が標準入力からスクリプトとして読むヒアドキュメント本文。中身も権限判定の対象にする。
  embeddedScripts: string[];
  // 【補足】引用符なしの区切り子（`<<EOF`）のヒアドキュメントで、本文に展開・置換が含まれる場合 true。
  hasHeredocExpansion: boolean;
  /** Budget scan input: omit only quoted input with a direct, static non-shell consumer. */
  // コマンド置換の個数上限（budget）チェック用の入力。引用符付きの入力で、かつ直接の消費者が静的に決まる
  // シェル以外のコマンドである場合に限り、その部分を除外したソース。
  // 【補足】dangerousRemoval.ts の countSubstitutions() に渡される。`cat <<'EOF'` の本文に `$(...)` が
  // 大量に書かれていても、それは実行されないただのデータなので数えない、という目的。
  substitutionSource: string;
}

/** Remove Bash continuations outside single quotes, preserving explicit empty arguments and single-quoted backslashes. */
// シングルクォート外の Bash の行継続（行末の `\` + 改行）を取り除く。明示的な空引数や、シングルクォート内のバックスラッシュはそのまま残す。
// 【補足】例: `rm -rf \`（行末）+ 改行 + ` /` → `rm -rf  /`。行継続を残したままだとトークン分割がずれて、
// 危険なコマンドを見落とす可能性があるため。readShellSyntax() が使えない（null）ときのフォールバックとして
// shellCommandAnalysis.ts / shellExecutionAnalysis.ts から呼ばれる。
// `\` の後が改行以外（`\"` など）なら 2 文字ともそのまま残してエスケープ意味を保つ。
export function removeShellContinuations(source: string): string {
  let single = false;
  let double = false;
  let result = '';
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (ch === '\\' && !single && i + 1 < source.length) {
      if (source[i + 1] !== '\n') result += ch + source[i + 1];
      i++;
      continue;
    }
    if (ch === "'" && !double) single = !single;
    if (ch === '"' && !single) double = !double;
    result += ch;
  }
  return result;
}

// 【補足】tree-sitter-bash の構文木で「コマンド」として扱うノード種別。
// command は通常のコマンド、declaration_command は `export`/`declare` 等、unset_command は `unset`、
// test_command は `[[ ... ]]` / `[ ... ]`。
const COMMAND_NODES = new Set([
  'command',
  'declaration_command',
  'unset_command',
  'test_command',
]);

/** Resolve only a static executable name, using the same classification for budget and script checks. */
// 実行ファイル名が静的に（実行前に）確定する場合だけ、その名前を返す。置換数チェックとスクリプト判定で同じ分類を使うための共通関数。
// 【補足】`$CMD foo` や `$(which bash)` のようにコマンド名自体が展開を含む場合は null（不明）を返す。
// null は呼び出し側で「安全とは言えない」扱いになる。
function staticCommandName(name: Node | null | undefined): string | null {
  if (
    !name ||
    name.descendantsOfType([
      'simple_expansion',
      'expansion',
      'command_substitution',
      'process_substitution',
    ]).length > 0
  )
    return null;
  try {
    // Parse only the executable name. Arguments such as "$MODEL" or "bash"
    // do not decide what consumes stdin; dynamic names remain unresolved.
    // 実行ファイル名だけを解析する。"$MODEL" や "bash" のような引数は、標準入力を誰が消費するかを
    // 決めないため見ない。動的な名前は未解決（null）のままにする。
    // 【補足】shell-quote の parse() の第 2 引数は環境変数の解決関数。ここで例外を投げることで、
    // 変数参照を含む名前を「動的」として catch 側で null にしている。
    const words = parse(name.text, () => {
      throw new Error('dynamic command name');
    });
    const [word] = words;
    if (words.length !== 1 || typeof word !== 'string') return null;
    return normalizeShellCommandName(word);
  } catch {
    return null;
  }
}

/** Reject known script consumers and unsupported shapes throughout a command list. */
// コマンドリスト全体を調べ、スクリプトを実行しうる既知のコマンドや、想定外の構文形状があれば拒否（false）する。
// 【補足】true を返すのは「入力を受け取るのが、静的に名前の決まったシェル以外の普通のコマンドだけ」と証明できた場合のみ。
// `list`（`a && b` など）は子ノードを全部たどる。パイプライン等それ以外の形状は安全側に倒して false。
// `source` / `.` は渡されたファイルをシェルスクリプトとして実行するので拒否対象。
// `pending.pop()!` の `!` は非 null アサーション（non-null assertion）。while 条件で空でないことを保証済みのため。
function isStaticDataConsumer(body: Node): boolean {
  const pending = [body];
  while (pending.length) {
    const command = pending.pop()!;
    if (command.type === 'list') {
      for (const child of command.namedChildren) {
        if (!child) return false;
        pending.push(child);
      }
      continue;
    }
    if (command.type !== 'command') return false;
    const executable = staticCommandName(command.childForFieldName('name'));
    if (
      executable === null ||
      SHELLS.has(executable) ||
      SHELL_WRAPPERS.has(executable) ||
      SHELL_STDIN_FORWARDERS.has(executable) ||
      executable === 'source' ||
      executable === '.'
    )
      return false;
  }
  return true;
}

/** Prove the input has only direct static data consumers; otherwise keep the raw budget. */
// 入力（ヒアドキュメント本文）を消費するのが、直接かつ静的に決まるデータ消費者だけであることを証明する。証明できなければ元のまま数える。
// 【補足】次のすべてを満たすときだけ true:
//   1. ヒアドキュメントが redirected_statement に属し、それが構文木のトップレベル（root の直下）にある
//   2. プロセス置換 `<(...)` / `>(...)` を含まない
//   3. リダイレクトにヒアドキュメント以外の子（パイプ先など）がない
//   4. 本体コマンドが isStaticDataConsumer() を満たす
function canOmitQuotedInput(redirect: Node, root: Node): boolean {
  const statement = redirect.parent;
  const command = statement?.childForFieldName('body');
  if (
    statement?.type !== 'redirected_statement' ||
    statement.parent?.id !== root.id ||
    !command ||
    // Arguments and sibling output redirects can forward this input to a shell.
    // 引数や同じ文の出力リダイレクトを経由して、この入力がシェルに転送される可能性がある。
    statement.descendantsOfType('process_substitution').length > 0 ||
    redirect.namedChildren.some(
      (child) =>
        child &&
        !['heredoc_start', 'heredoc_body', 'heredoc_end'].includes(child.type),
    )
  )
    return false;

  return isStaticDataConsumer(command);
}

/**
 * Use syntax nodes to distinguish commands, comments, redirected data, and expansions.
 * Preserve newlines when removing data so adjacent commands cannot be joined.
 * Pass nested execution to permission checks separately.
 *
 * 日本語
 * 構文ノードを使って、コマンド・コメント・リダイレクトされたデータ・展開を区別する。
 * データ部分を取り除く際も改行は残し、隣接するコマンドが 1 行に連結されないようにする。
 * 入れ子の実行（埋め込みスクリプト等）は別途、権限チェックに渡す。
 *
 * 【補足】処理の流れ:
 *   1. withBashSyntaxTree() で構文木を得る（失敗・構文エラー時は null を返して呼び出し側がフォールバック）。
 *   2. 深さ優先で全ノードをたどり、以下の範囲を記録する:
 *      - raw_string（'...'）: literals。後の normalize でバックスラッシュ処理をしない範囲
 *      - comment: erased（権限判定用ソースから消す）と substitutionData（置換カウントから除外）
 *      - heredoc_redirect: `<<EOF` と本文〜終端を erased に追加。引用符付き区切り子なら本文は展開されない
 *   3. project() で、記録した範囲を空白（改行以外）に置き換えたソースを組み立てる。
 *      文字数と改行位置を保つので、オフセットや行の区切りが崩れない。
 *   4. normalize() で行継続を除去する（シングルクォート内は除く）。
 * 例: `cat <<'EOF'\nrm -rf /\nEOF` の source では `rm -rf /` が空白に置き換わり、権限判定対象にならない。
 *     一方 `bash <<'EOF'\nrm -rf /\nEOF` では本文が embeddedScripts に入り、別途チェックされる。
 */
export function readShellSyntax(source: string): ShellSyntax | null {
  return withBashSyntaxTree(source, (root) => {
    const erased: Array<[number, number]> = [];
    const substitutionData: Array<[number, number]> = [];
    const literals: Array<[number, number]> = [];
    const commands: Node[] = [];
    const embeddedScripts: string[] = [];
    let hasHeredocExpansion = false;
    const pending = [root];
    while (pending.length) {
      const node = pending.pop()!;
      if (node.type === 'raw_string') {
        literals.push([node.startIndex, node.endIndex]);
        continue;
      }
      if (node.type === 'comment') {
        erased.push([node.startIndex, node.endIndex]);
        substitutionData.push([node.startIndex, node.endIndex]);
        continue;
      }
      if (COMMAND_NODES.has(node.type)) commands.push(node);
      if (node.type === 'heredoc_redirect') {
        const start = node.namedChildren.find(
          (child) => child?.type === 'heredoc_start',
        );
        const body = node.namedChildren.find(
          (child) => child?.type === 'heredoc_body',
        );
        const end = node.namedChildren.find(
          (child) => child?.type === 'heredoc_end',
        );
        if (!start || !body || !end) {
          continue;
        }
        // Redirect nodes may also contain pipelines or other redirects; preserve those children.
        // リダイレクトノードはパイプラインや他のリダイレクトも子に持つことがあるので、それらは消さずに残す。
        // 【補足】消すのは「`<<EOF` の開始部分」と「本文〜終端区切り子」の 2 範囲だけ。
        erased.push(
          [node.startIndex, start.endIndex],
          [body.startIndex, end.endIndex],
        );
        const quoted = /['"\\]/.test(start.text);
        if (!quoted && body.namedChildCount > 0) {
          hasHeredocExpansion = true;
        }
        const owner = node.parent?.childForFieldName('body');
        const name = staticCommandName(owner?.childForFieldName('name'));
        if (quoted && canOmitQuotedInput(node, root)) {
          substitutionData.push([body.startIndex, end.endIndex]);
        }
        if (name && SHELLS.has(name) && quoted) {
          // A shell reads stdin as a script, even when the heredoc delimiter is quoted.
          // 区切り子が引用符付きでも、シェルは標準入力をスクリプトとして読み実行する。
          // 【補足】引用符付きは「本文中の $ が展開されない」だけで、実行されないわけではない点に注意。
          // 引用符なしの場合は下のループで本文の子ノード（置換など）がたどられ、commands 側で拾われる。
          embeddedScripts.push(body.text);
        }
        // Quoted delimiters suppress expansion; traverse substitutions in unquoted bodies.
        // 引用符付き区切り子は展開を抑止する。引用符なしの本文の中にある置換はたどる。
        for (const child of node.namedChildren) {
          if (child && (child.type !== 'heredoc_body' || !quoted))
            pending.push(child);
        }
        continue;
      }
      for (const child of node.namedChildren) if (child) pending.push(child);
    }
    erased.sort((a, b) => a[0] - b[0]);
    substitutionData.sort((a, b) => a[0] - b[0]);
    literals.sort((a, b) => a[0] - b[0]);
    // Substitutions establish their own quote context; outer double quotes do not govern inner single quotes.
    // コマンド置換は独自の引用符コンテキストを持つ。外側のダブルクォートは内側のシングルクォートに影響しない。
    // 【補足】そのため引用符の状態を文字単位で追うのではなく、構文木が示す raw_string（literals）の範囲だけを
    // 「バックスラッシュを解釈しない領域」として扱い、それ以外の行継続（`\` + 改行）を除去する。
    // text は元ソースの一部、offset はその開始位置で、literals（元ソース基準の位置）と照合するために使う。
    const normalize = (text: string, offset: number) => {
      let result = '';
      let literalIndex = 0;
      for (let i = 0; i < text.length; i++) {
        while (
          literalIndex < literals.length &&
          literals[literalIndex][1] <= offset + i
        )
          literalIndex++;
        const literal = literals[literalIndex];
        if (literal && literal[0] <= offset + i && offset + i < literal[1]) {
          const end = Math.min(text.length, literal[1] - offset);
          result += text.slice(i, end);
          i = end - 1;
        } else if (text[i] === '\\' && i + 1 < text.length) {
          if (text[i + 1] !== '\n') result += text[i] + text[i + 1];
          i++;
        } else result += text[i];
      }
      return result;
    };
    // 【補足】元ソースの [start, end) を、ranges に含まれる範囲を空白に置き換えて射影（projection）する。
    // 改行だけは残すので、行構造は変わらない。ranges の既定値は erased（権限判定用）、
    // substitutionSource では substitutionData を渡す。
    const project = (start: number, end: number, ranges = erased) => {
      let result = '';
      let cursor = start;
      for (const [from, to] of ranges) {
        if (to <= cursor || from >= end) continue;
        result += source.slice(cursor, Math.max(cursor, from));
        const stop = Math.min(to, end);
        result += source
          .slice(Math.max(cursor, from), stop)
          .replace(/[^\n]/g, ' ');
        cursor = stop;
      }
      return normalize(result + source.slice(cursor, end), start).trim();
    };
    return {
      source: project(0, source.length),
      // Preserve executable commands inside the body even when the body is erased from the projection.
      // 射影からヒアドキュメント本文が消されても、本文中の実行されるコマンドは commands として残す。
      commands: commands
        .sort((a, b) => a.startIndex - b.startIndex)
        .map((node) => normalize(node.text, node.startIndex).trim()),
      embeddedScripts,
      hasHeredocExpansion,
      substitutionSource: project(0, source.length, substitutionData),
    };
  });
}
