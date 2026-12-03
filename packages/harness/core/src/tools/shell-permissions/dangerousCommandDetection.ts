/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 引数・フラグの形まで見て「破壊的な操作」（git reset --hard、rm -rf、
// DROP TABLE、kubectl delete 等）を検出し、警告文を返す。検出されたコマンドは、許可ルールに一致していても
// 必ずユーザー確認（'ask'）に回される。
// 主な呼び出し元:
//   - shellPermissions.ts: isDangerousShellCommand() の結果があれば kind: 'ask' の権限判定を返す
//   - shellReadOnlyValidation.ts: 読み取り専用判定で、危険と出たら読み取り専用扱いにしない
//   - permissions/permission-modes/auto/auto-review-policy.ts: auto モードの自動承認可否で
//     dangerousExecutableWarning() を使う（PowerShell の AST から得たコマンドにも適用）
// 関連: dangerousCommandList.ts（コマンド名だけで判定する集合）、dangerousRemoval.ts（削除対象パスで判定）。
import { POWERSHELL_TOOL_NAME, SHELL_TOOL_NAME } from '../tool-names.js';
import {
  analyzeShellCommand,
  type ShellCommandAnalysis,
} from './shellCommandAnalysis.js';
import {
  collectShellExecutions,
  locateHead,
} from './shellExecutionAnalysis.js';

/**
 * Set of tool names that execute shell commands.
 * Used to identify when dangerous command detection should apply.
 *
 * 日本語
 * シェルコマンドを実行するツール名の集合。危険コマンド検出を適用すべき場面かどうかの判定に使う。
 * 【補足】'shell' は旧名・別名で呼ばれるケースへの互換用と思われる【推測】。
 */
export const SHELL_TOOL_NAMES = new Set([
  SHELL_TOOL_NAME,
  POWERSHELL_TOOL_NAME,
  'shell',
]);

/**
 * Patterns that identify destructive/dangerous shell commands.
 * When matched, these commands MUST force 'ask' behavior regardless of
 * any tool-level or content-level allow rules.
 *
 * This ensures users always get an explicit confirmation prompt before
 * commands that could cause irreversible damage.
 *
 * 日本語
 * 破壊的・危険なシェルコマンドを識別するパターン。
 * これに一致したコマンドは、ツール単位・内容単位の許可ルールがあっても必ず 'ask'（確認）動作にしなければならない。
 *
 * これにより、取り返しのつかない損害を起こしうるコマンドの前には、ユーザーが常に明示的な確認プロンプトを受けられる。
 * 【補足】各要素は { pattern: 正規表現, warning: 警告文, sql?: SQL 系か }。
 * 正規表現中の `[^;&|\n]*` は「同じ単純コマンド内（; & | 改行の手前まで）」の意味で、
 * 後続の別コマンドのフラグを誤って拾わないようにしている。
 */
const DANGEROUS_COMMAND_PATTERNS: Array<{
  pattern: RegExp;
  warning: string;
  sql?: true;
}> = [
  // Git — data loss / hard to reverse
  // Git — データ消失・元に戻しにくい操作
  {
    pattern: /\bgit\s+reset\s+--hard\b/,
    warning: 'may discard uncommitted changes',
  },
  {
    pattern: /\bgit\s+push\b[^;&|\n]*[ \t](--force|--force-with-lease|-f)\b/,
    warning: 'may overwrite remote history',
  },
  // 【補足】git clean は -n / --dry-run（試行のみ）が付いていれば除外し、-f（強制）付きのときだけ一致させる。
  // `(?!...)` は否定先読み（negative lookahead）。
  {
    pattern:
      /\bgit\s+clean\b(?![^;&|\n]*(?:-[a-zA-Z]*n|--dry-run))[^;&|\n]*-[a-zA-Z]*f/,
    warning: 'may permanently delete untracked files',
  },
  {
    pattern: /\bgit\s+checkout\s+(--\s+)?\.[ \t]*($|[;&|\n])/,
    warning: 'may discard all working tree changes',
  },
  {
    pattern: /\bgit\s+restore\s+(--\s+)?\.[ \t]*($|[;&|\n])/,
    warning: 'may discard all working tree changes',
  },
  {
    pattern: /\bgit\s+stash[ \t]+(drop|clear)\b/,
    warning: 'may permanently remove stashed changes',
  },
  {
    pattern:
      /\bgit\s+branch\s+(-D[ \t]|--delete\s+--force|--force\s+--delete)\b/,
    warning: 'may force-delete a branch',
  },

  // Git — safety bypass
  // Git — 安全機構の回避（フックのスキップ、直前コミットの書き換え）
  {
    pattern: /\bgit\s+(commit|push|merge)\b[^;&|\n]*--no-verify\b/,
    warning: 'may skip safety hooks',
  },
  {
    pattern: /\bgit\s+commit\b[^;&|\n]*--amend\b/,
    warning: 'may rewrite the last commit',
  },

  // File deletion
  // ファイル削除（-rf / -r / -f の組み合わせ。より具体的なものから順に並べ、最初に一致した警告を返す）
  {
    pattern:
      /(^|[;&|\n]\s*)rm\s+-[a-zA-Z]*[rR][a-zA-Z]*f|(^|[;&|\n]\s*)rm\s+-[a-zA-Z]*f[a-zA-Z]*[rR]/,
    warning: 'may recursively force-remove files',
  },
  {
    pattern: /(^|[;&|\n]\s*)rm\s+-[a-zA-Z]*[rR]/,
    warning: 'may recursively remove files',
  },
  {
    pattern: /(^|[;&|\n]\s*)rm\s+-[a-zA-Z]*f/,
    warning: 'may force-remove files',
  },

  // Database
  // データベース（sql: true のものは、DB クライアントやスクリプトインタプリタの引数のときだけ検査する）
  {
    sql: true,
    pattern: /\b(DROP|TRUNCATE)\s+(TABLE|DATABASE|SCHEMA)\b/i,
    warning: 'may drop or truncate database objects',
  },
  {
    sql: true,
    pattern: /\bDELETE\s+FROM\s+\w+[ \t]*(;|"|'|\n|$)/i,
    warning: 'may delete all rows from a database table',
  },

  // Infrastructure
  // インフラ（Kubernetes リソースの削除、Terraform 管理下インフラの破棄）
  {
    pattern: /\bkubectl\s+delete\b/,
    warning: 'may delete Kubernetes resources',
  },
  {
    pattern: /\bterraform\s+destroy\b/,
    warning: 'may destroy Terraform infrastructure',
  },
];

// 【補足】各パターンに「文字列の先頭（＝実行コマンド名の位置）から一致すること」を強制した版
// executablePattern を追加したもの。`echo "git reset --hard"` のように引数の中に危険な文字列が
// 出てくるだけのケースを誤検出しないため。
const EXECUTABLE_PATTERNS = DANGEROUS_COMMAND_PATTERNS.map((rule) => ({
  ...rule,
  executablePattern: new RegExp(
    '^(?:' + rule.pattern.source + ')',
    rule.pattern.flags,
  ),
}));
// 【補足】SQL パターンを検査する対象のコマンド名（DB クライアント。drop/truncate/delete は
// そのような名前のラッパースクリプト等を想定していると思われる【推測】）。
const SQL_COMMANDS = new Set([
  'mysql',
  'mariadb',
  'psql',
  'sqlite3',
  'sqlcmd',
  'drop',
  'truncate',
  'delete',
]);
// 【補足】`python -c "...DROP TABLE..."` のようにインラインで SQL を実行しうるインタプリタ。
const SCRIPT_INTERPRETERS = new Set([
  'python',
  'python3',
  'node',
  'ruby',
  'perl',
  'php',
]);

/**
 * Checks if a shell tool input contains a dangerous command.
 * Returns the warning message if dangerous, or null if safe.
 *
 * 日本語
 * シェルツールの入力に危険なコマンドが含まれているかを確認する。危険なら警告文、安全なら null を返す。
 * 【補足】処理手順:
 *   1. input.command が文字列でなければ null（判定対象外）
 *   2. analyzeShellCommand() でシェル構文を解析（呼び出し側で解析済みなら precomputed を再利用）
 *   3. collectShellExecutions() で、パイプ・`&&`・`bash -c`・コマンド置換 `$(...)` なども辿って
 *      実際に実行されるコマンドをすべて列挙する
 *   4. 各コマンドの実行部分（head）を locateHead() で特定し、dangerousExecutableWarning() で判定
 *   5. 最初に見つかった警告を返す
 *
 * @param input The tool input (expects a `command` string field)（ツール入力。文字列の `command` フィールドを想定）
 * @returns Warning string if dangerous, null otherwise（危険なら警告文、そうでなければ null）
 */
export function isDangerousShellCommand(
  input: Record<string, unknown>,
  precomputed?: ShellCommandAnalysis,
): string | null {
  const command = input['command'];
  if (typeof command !== 'string') {
    return null;
  }

  const analysis = precomputed ?? analyzeShellCommand(command);
  for (const { tokens } of collectShellExecutions(command, analysis)) {
    const head = locateHead(tokens);
    if (!head) continue;
    const warning = dangerousExecutableWarning(head);
    if (warning) return warning;
  }
  return null;
}

/** Reuse command/argument checks for native PowerShell AST commands. （PowerShell の AST から得たネイティブコマンドにも、同じコマンド/引数チェックを再利用する。） */
// 【補足】head = { name: 実行コマンド名, args: 引数配列 }。2 種類の文字列を組み立てて照合する:
//   - executable: 名前と引数をそのまま空白で連結したもの（SQL パターン用。SQL 文は引数の中にあるため）
//   - commandShape: 空白を含む引数（引用符で囲まれていた値）を '__argument__' に置き換えたもの。
//     例: `git commit -m "drop --amend later"` のメッセージ中の文字列で --amend を誤検出しないため。
//     git commit の -m / -F / --author などの値も、空白の有無に関わらず '__argument__' に置き換える。
// 非 SQL パターンは git / rm / kubectl / terraform コマンドのときだけ、先頭固定の executablePattern で照合する。
export function dangerousExecutableWarning(head: {
  name: string;
  args: readonly string[];
}): string | null {
  // Match from the executable command head, not command names in ordinary arguments.
  // 実行されるコマンドの先頭から照合する。通常の引数の中に出てくるコマンド名には反応しない。
  const executable = [head.name, ...head.args].join(' ');
  const commandArgs = [...head.args];
  if (head.name === 'git' && commandArgs[0] === 'commit') {
    for (let i = 1; i < commandArgs.length - 1; i++) {
      if (
        ['-m', '--message', '-F', '--file', '--author', '--date'].includes(
          commandArgs[i],
        )
      ) {
        commandArgs[++i] = '__argument__';
      }
    }
  }
  const commandShape = [
    head.name,
    ...commandArgs.map((arg) => (/\s/.test(arg) ? '__argument__' : arg)),
  ].join(' ');
  for (const {
    pattern,
    warning,
    sql,
    executablePattern,
  } of EXECUTABLE_PATTERNS) {
    if (sql) {
      // Check SQL in database client and interpreter arguments, not printed or searched text.
      // SQL は DB クライアントやインタプリタの引数の中だけを検査する。echo で表示したり grep で検索したりする文字列は対象外。
      if (!SQL_COMMANDS.has(head.name) && !SCRIPT_INTERPRETERS.has(head.name))
        continue;
      if (pattern.test(executable)) return warning;
    } else if (
      ['git', 'rm', 'kubectl', 'terraform'].includes(head.name) &&
      executablePattern.test(commandShape)
    ) {
      return warning;
    }
  }
  return null;
}
