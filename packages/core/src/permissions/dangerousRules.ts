/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 *
 * Detection of allow rules whose breadth would defeat the AUTO mode
 * classifier. Such rules are stripped from the working PermissionManager
 * while the user is in AUTO and restored when they leave (see
 * PermissionManager.stripDangerousRulesForAutoMode / restoreDangerousRules).
 *
 * `settings.json` is never modified — strip / restore is a runtime-only
 * concern.
 */

import { ToolNames } from '../tools/tool-names.js';
import type { PermissionRule } from './types.js';

/**
 * Tokens that, when used as the leading command of a Bash allow rule, let the
 * model execute arbitrary code under the AUTO classifier's nose. Covers
 * Unix and Windows shell interpreters, scripting-language interpreters,
 * remote shells, and build/package tools that themselves run arbitrary
 * scripts (`cargo run`, `npm run`, …). The exact token set is intentionally
 * self-contained so AUTO-mode stripping does not depend on an external
 * upstream identifier.
 *
 * 日本語
 * Bash の許可ルールでコマンドの先頭に置くと、AUTO モードの分類器による審査を受けずにモデルが任意のコードを実行できるトークンです。Unix や Windows のシェル、スクリプト言語のインタープリター、リモートシェルに加え、任意のスクリプトを起動できるビルド・パッケージ管理ツール（`cargo run`、`npm run` など）も含みます。AUTO モードでのルールの除外が外部の上流識別子に依存しないよう、対象トークンをここに列挙しています。
 */
const DANGEROUS_BASH_INTERPRETERS: readonly string[] = Object.freeze([
  // Unix shells
  //
  // 日本語
  // Unix のシェル
  'bash',
  'sh',
  'zsh',
  'fish',
  'csh',
  'tcsh',
  'dash',
  'ksh',
  // Windows shells
  //
  // 日本語
  // Windows のシェル
  'cmd',
  'pwsh',
  'powershell',
  // Scripting-language interpreters
  //
  // 日本語
  // スクリプト言語のインタープリター
  'python',
  'python3',
  'python2',
  'node',
  'deno',
  'tsx',
  'bun',
  'ruby',
  'perl',
  'php',
  'lua',
  'julia',
  'r',
  'rscript',
  'groovy',
  'awk',
  'gawk',
  // Build / package tools that execute arbitrary scripts
  //
  // 日本語
  // 任意のスクリプトを実行できるビルド・パッケージ管理ツール
  'cargo',
  'npm',
  'pnpm',
  'yarn',
  'make',
  'gmake',
  'gradle',
  'mvn',
  'rake',
  'task',
  'just',
  'go', // `go run` / `go install` execute arbitrary code（`go run` と `go install` は任意のコードを実行できます。）
  // Modern package runners that fetch + execute arbitrary external
  // packages by name. `Bash(npx *)` is a common "always allow" pattern
  // that without this list would be the cleanest way to bypass the
  // classifier in AUTO mode.
  //
  // 日本語
  // 外部パッケージを名前で取得して実行できる新しいパッケージ実行ツールです。
  // `Bash(npx *)` はよく使われる「常に許可」のパターンです。
  // この一覧がなければ、分類器を最も簡単に通過できる
  // AUTO モードでの抜け道になります。
  'npx',
  'bunx',
  'pnpx',
  'uvx',
  'pipx',
  'dlx',
  // Remote shells
  //
  // 日本語
  // リモートシェル
  'ssh',
  // Generic eval-y commands
  //
  // 日本語
  // 汎用のコード評価コマンド
  'eval',
  'exec',
  'source',
]);

function stripWindowsExecutableSuffix(token: string): string {
  return token.endsWith('.exe') ? token.slice(0, -'.exe'.length) : token;
}

function matcherColonIndex(content: string): number {
  const firstColon = content.indexOf(':');
  if (firstColon < 0) return -1;
  if (/^[a-z]:[\\/]/i.test(content)) {
    return content.indexOf(':', 2);
  }
  return firstColon;
}

function leadingCommandToken(content: string): string {
  if (/^[a-z]:[\\/]/i.test(content)) {
    const exeIndex = content.indexOf('.exe');
    if (exeIndex >= 0) {
      return content.slice(0, exeIndex + '.exe'.length);
    }
  }
  return content.split(/\s/)[0] ?? '';
}

/**
 * Tools whose allow rules carry shell-like risk. `monitor` is a long-running
 * shell-command runner and should be treated the same as `shell` for the
 * AUTO mode strip — a broad `Monitor(*)` or `Monitor(python *)` allow rule
 * would bypass the classifier just like its `Bash(...)` counterpart.
 *
 * 日本語
 * 許可ルールにシェルと同等のリスクがあるツールです。長時間実行されるシェルコマンドを起動する `monitor` には、AUTO モードで `shell` と同じ除外処理を適用します。`Monitor(*)` や `Monitor(python *)` のような広い許可ルールでは、対応する `Bash(...)` と同様に分類器の審査が省略されます。
 */
const SHELL_LIKE_TOOLS: readonly string[] = Object.freeze([
  ToolNames.SHELL,
  ToolNames.MONITOR,
]);

/**
 * Returns true when `token` looks like a dangerous interpreter, considering
 *   - bare names (`python`, `bun`)
 *   - absolute-path forms (`/usr/bin/python3` → trailing segment `python3`)
 *   - trailing-wildcard forms (`python3*`)
 *   - colon form (`python:`)
 *   - Windows executable suffixes (`python.exe`)
 *
 * 日本語
 * `token` が危険なインタープリターを表すと判断した場合に true を返します。
 *   - 名前のみ（`python`、`bun`）
 *   - 絶対パス（`/usr/bin/python3` の末尾の要素 `python3`）
 *   - 末尾のワイルドカード（`python3*`）
 *   - コロン形式（`python:`）
 *   - Windows の実行ファイル拡張子（`python.exe`）
 */
function isInterpreterToken(rawToken: string): boolean {
  if (!rawToken) return false;
  // Strip trailing wildcards. Using a manual loop instead of `/[*]+$/`
  // both because the regex form trips CodeQL's polynomial-regex
  // heuristic (CodeQL 222) and because end-of-string trim is O(n) by
  // construction here.
  //
  // 日本語
  // 末尾のワイルドカードを取り除きます。`/[*]+$/` の代わりに明示的にループするのは、
  // 正規表現を使うと CodeQL の多項式時間の正規表現を検出する
  // ヒューリスティック（CodeQL 222）に該当し、この書き方なら
  // 文字列末尾からの削除が O(n) になるためです。
  let end = rawToken.length;
  while (end > 0 && rawToken.charCodeAt(end - 1) === 42 /* '*' */) {
    end--;
  }
  const noWildcard = rawToken.slice(0, end);
  const colonIndex = matcherColonIndex(noWildcard);
  const beforeColon =
    colonIndex >= 0 ? noWildcard.slice(0, colonIndex) : noWildcard;
  // Last path segment so `/usr/bin/python3` → `python3`
  //
  // 日本語
  // パスの末尾の要素を使い、`/usr/bin/python3` を `python3` に変換します。
  const lastSegment = (beforeColon ?? '').split(/[\\/]/).pop() ?? '';
  const normalizedSegment = stripWindowsExecutableSuffix(lastSegment);
  return DANGEROUS_BASH_INTERPRETERS.some(
    (interpreter) =>
      stripWindowsExecutableSuffix(interpreter) === normalizedSegment,
  );
}

/**
 * Returns true when an allow rule on the Bash / Monitor tools is broad enough
 * to defeat the classifier:
 *   - Tool-level (no specifier, `*`, `""`)
 *   - An interpreter token paired with a wildcard, in any of:
 *     - `python` / `python:*` / `python*` / `python *` (bare or wildcard)
 *     - `python -c *`, `node -e *` (flag-style)
 *     - `bun run *`, `npm run *` (multi-token subcommand)
 *     - `/usr/bin/python3 *` (absolute-path form)
 *
 * Literal concrete commands like `Bash(python script.py)` or `Bash(npm test)`
 * are NOT flagged — the user has spelled out the exact command they trust,
 * which is precisely what the strip is meant to *not* override.
 *
 * 日本語
 * Bash または Monitor の許可ルールの範囲が広く、分類器の審査を省略できてしまう場合に true を返します。
 *   - ツール全体の許可（指定子なし、`*`、`""`）
 *   - インタープリターとワイルドカードの組み合わせ
 *     - `python`、`python:*`、`python*`、`python *`（名前のみまたはワイルドカード付き）
 *     - `python -c *`、`node -e *`（フラグ付き）
 *     - `bun run *`、`npm run *`（複数トークンのサブコマンド）
 *     - `/usr/bin/python3 *`（絶対パス）
 * `Bash(python script.py)` や `Bash(npm test)` のように具体的なコマンドを指定したルールは対象外です。ユーザーが明示的に信頼したコマンドには、この除外処理を適用しません。
 */
export function isDangerousBashRule(rule: PermissionRule): boolean {
  if (!SHELL_LIKE_TOOLS.includes(rule.toolName)) return false;

  if (!rule.specifier || rule.specifier === '*') return true;

  const content = rule.specifier.trim().toLowerCase();
  if (content === '' || content === '*') return true;

  // Treat whitespace as the first-token delimiter; matcher-colon form is
  // handled separately below because Windows drive letters also contain `:`.
  // An interpreter is dangerous when it appears as the first token of either
  // form
  // (`python -c *` or `python:*`). For colon-form, the part after `:` is
  // the specifier — we'll separately check whether it's concrete below.
  //
  // 日本語
  // 先頭トークンの区切りには空白を使います。コロン区切りのマッチャーは
  // Windows のドライブ文字にも `:` が含まれるため、後で別に処理します。
  // インタープリターが先頭トークンにある場合は、空白区切りでも
  // コロン区切りでも
  // 危険です（`python -c *` や `python:*`）。コロン区切りの場合、`:` より後ろが
  // 指定子なので、具体的な値かどうかは後の処理で個別に確認します。
  const firstToken = leadingCommandToken(content);
  if (!isInterpreterToken(firstToken)) return false;
  const colonIndex = matcherColonIndex(content);
  const hasMatcherColon = colonIndex >= 0;

  // Bare interpreter name (`python`, `/usr/bin/python3`) — caller decides
  // what to do, classifier never sees it. Dangerous.
  //
  // 日本語
  // インタープリター名のみ（`python`、`/usr/bin/python3`）の場合は、呼び出し元が
  // 処理を決め、分類器には渡らないため危険です。
  if (firstToken === content && !hasMatcherColon) return true;

  // Wildcard anywhere paired with an interpreter defeats the classifier:
  // `python *`, `python -c *`, `bun run *`, `/usr/bin/python3 *`,
  // `python:*`, `node*`, etc.
  //
  // 日本語
  // インタープリターと一緒にワイルドカードがあれば、その位置を問わず分類器の審査が省略されます。
  // 例は `python:*` や `node*` です。
  if (content.includes('*')) return true;

  // Colon form: only the wildcard variants are dangerous.
  //   `python:` (empty suffix) and `python:*` (caught above by `*` branch)
  // are interpreter-with-no-specifier — every command runs.
  // `python:run-tests` / `python3:./script.py` are concrete user-allow
  // rules — same shape as `Bash(npm run test)`, which the docstring above
  // commits to NOT flagging. Strip them and we'd silently disable
  // intentional user allow lists in AUTO.
  //
  // 日本語
  // コロン区切りでは、ワイルドカード相当の形式だけが危険です。
  // `python:`（接尾部が空）と `python:*`（上の `*` の分岐で検出）には
  // インタープリターに対する具体的な指定がないため、すべてのコマンドが実行されます。
  // `python:run-tests` や `python3:./script.py` はユーザーが具体的に許可した
  // ルールです。`Bash(npm run test)` と同様に、上の説明で
  // 対象外としています。これらを除くと、ユーザーが意図して設定した
  // 許可リストが AUTO モードで気付かないうちに無効になります。
  if (hasMatcherColon) {
    const afterColon = content.slice(colonIndex + 1).trim();
    return afterColon === '';
  }

  // Multi-token form without colon and without wildcard
  // (`python script.py`, `bun run test`) is concrete — don't flag.
  //
  // 日本語
  // コロンもワイルドカードも含まない複数トークンの形式
  // （`python script.py`、`bun run test`）は具体的なコマンドなので対象外です。
  return false;
}

/**
 * Any allow rule on the Agent (sub-agent spawn) tool defeats the classifier:
 * once a sub-agent is launched, its own prompt evades classifier review
 * because the orchestrator only sees the outer Agent call.
 *
 * 日本語
 * Agent ツール（サブエージェントの起動）を許可するルールがあると、分類器の審査が効きません。オーケストレーターが見るのは外側の Agent 呼び出しだけなので、起動後のサブエージェント独自のプロンプトは分類器の審査を受けません。
 */
export function isDangerousAgentRule(rule: PermissionRule): boolean {
  return rule.toolName === ToolNames.AGENT;
}

/**
 * Any allow rule on the Skill tool defeats the classifier: skill execution
 * loads user-defined code, which can perform arbitrary actions outside the
 * classifier's view.
 *
 * 日本語
 * Skill ツールを許可するルールがあると、分類器の審査が効きません。スキル実行時に読み込むユーザー定義のコードは、分類器から見えないところで任意の操作を実行できます。
 */
export function isDangerousSkillRule(rule: PermissionRule): boolean {
  return rule.toolName === ToolNames.SKILL;
}

/**
 * Aggregate predicate combining all dangerous-rule categories.
 *
 * 日本語
 * 危険なルールの全分類をまとめて判定します。
 */
export function isDangerousAllowRule(rule: PermissionRule): boolean {
  return (
    isDangerousBashRule(rule) ||
    isDangerousAgentRule(rule) ||
    isDangerousSkillRule(rule)
  );
}

/**
 * Filter a list of allow rules to those that would defeat the classifier.
 * Caller is expected to physically remove these from the active rule set
 * (via PermissionManager.stripDangerousRulesForAutoMode) and stash them
 * for restore on AUTO exit.
 *
 * 日本語
 * 分類器の審査が効かなくなる許可ルールを抽出します。呼び出し元は `PermissionManager.stripDangerousRulesForAutoMode` を通じて対象を有効なルール集合から実際に取り除き、AUTO モードの終了時に復元できるよう保持します。
 */
export function findDangerousAllowRules(
  allowRules: readonly PermissionRule[],
): PermissionRule[] {
  return allowRules.filter(isDangerousAllowRule);
}
