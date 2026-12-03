/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Allow rules that Auto mode must not honour.
 *
 * Auto mode replaces the prompt with a classifier, so an allow rule that grants
 * something *before* the classifier sees it defeats the whole arrangement. Three
 * shapes do that: a shell grant broad enough to run an interpreter, the same for
 * PowerShell, and any Agent grant at all — a subagent spawn approved up front is
 * a prompt the classifier never gets to read, which is exactly how a delegation
 * attack gets through.
 *
 * So entering Auto strips those rules and leaving Auto puts them back. The stash
 * lives in this module rather than in the rule set, because it is not
 * configuration — it is what Auto mode borrowed and owes back.
 *
 * 日本語
 * auto モードが従ってはならない allow ルール。
 *
 * auto モードは確認プロンプトを分類器に置き換える。そのため、分類器が見る「前に」何かを許可してしまう
 * allow ルールは、この仕組み全体を台無しにする。そうなる形は 3 つある: インタープリタを実行できるほど
 * 広いシェルの許可、PowerShell での同様の許可、そして Agent の許可すべて。サブエージェントの起動を
 * 事前に承認すると、そのサブエージェントへのプロンプトを分類器は一度も読めない。これはまさに
 * 委任攻撃（delegation attack: 子エージェントに危険な指示を渡して検査をすり抜ける攻撃）が通る経路である。
 *
 * そこで、auto に入るときにそれらのルールを外し、auto を抜けるときに戻す。退避場所（stash）は
 * ルールセットではなくこのモジュール側に置く。これは設定ではなく「auto モードが借りて、返すべきもの」だから。
 *
 * 【補足】このファイルの役割: 危険な allow ルールの判定関数群と、退避（strip）・復元（restore）処理。
 * 呼び出し元: auto-classifier.ts の stripDangerousAllowRules()/restoreDangerousAllowRules()
 * （さらに permissions/manager/session-permission-manager.ts のモード切り替えから）、および
 * tools/tool-checkers/rule-precedence.ts の withToolLevelRules()（auto 中に後から追加されたルールも
 * 毎回 filterDangerousAllowRules() で除外する）。
 */

import type {
  PermissionRule,
  PermissionRules,
  PermissionRuleSource,
  PermissionRulesBySource,
  PermissionRuleValue,
} from '../../manager/decision/index.js';
import {
  normalizeLegacyToolName,
  permissionRuleValueFromString,
} from '../../manager/decision/index.js';
import {
  CROSS_PLATFORM_CODE_EXEC,
  DANGEROUS_BASH_PATTERNS,
} from '../../../tools/shell-permissions/dangerousPatterns.js';
import { SHELL_TOOL_NAME } from '../../../tools/tool-names.js';

/** The Agent tool, as permission rules name it. （権限ルール上での Agent ツールの名前） */
const AGENT_TOOL_NAME = 'Agent';

/**
 * PowerShell as a rule may name it. This host runs one unified shell tool, but a
 * user's settings may still carry PowerShell-shaped rules, and a rule nobody
 * matches is still a rule that must not be treated as safe.
 *
 * 日本語
 * ルール中に書かれうる PowerShell のツール名。このホストは統合された 1 つのシェルツールで動くが、
 * ユーザー設定には PowerShell 形式のルールが残っている可能性がある。どのツールにも一致しないルールでも、
 * 安全なものとして扱ってはならないルールであることに変わりはない。
 */
const POWERSHELL_TOOL_NAME = 'PowerShell';

/**
 * Checks if a shell permission rule is dangerous for auto mode.
 * A rule is dangerous if it would auto-allow commands that execute arbitrary code,
 * bypassing the classifier's safety evaluation.
 *
 * Dangerous patterns:
 * 1. Tool-level allow (Shell with no ruleContent) — allows ALL commands
 * 2. Prefix rules for script interpreters (python:*, node:*, etc.)
 * 3. Wildcard rules matching interpreters (python*, node*, etc.)
 *
 * Handles both our SHELL_TOOL_NAME ('Bash') and legacy 'run_shell_command' name
 * for compatibility with migrated rule sets.
 *
 * 日本語
 * シェルの権限ルールが auto モードにとって危険かどうかを調べる。
 * 任意のコードを実行するコマンドを自動許可し、分類器の安全評価を素通りさせてしまうルールは危険とみなす。
 *
 * 危険なパターン:
 * 1. ツール単位の許可（内容 ruleContent の無い Shell）— すべてのコマンドを許可する
 * 2. スクリプトインタープリタのプレフィックスルール（python:*, node:* など）
 * 3. インタープリタに一致するワイルドカードルール（python*, node* など）
 *
 * 移行済みのルールセットとの互換性のため、SHELL_TOOL_NAME（'Bash'）と旧名 'run_shell_command' の両方を扱う。
 *
 * 【注意: 実装との差異】SHELL_TOOL_NAME は 'Bash'（tools/definitions/base-declarations.ts）なので、
 * 実装の条件は実質 'Bash' だけを見ており、'run_shell_command' は直接は判定していない。
 * 旧名は呼び出し前に正規化されている可能性がある【推測】。
 *
 * 【補足】判定例（DANGEROUS_BASH_PATTERNS に 'python' が含まれる場合）: `python`, `python:*`, `python*`,
 * `python *`, `python -c*` はすべて危険。`python script.py` のような特定コマンドだけの許可は危険ではない。
 */
export function isDangerousShellPermission(
  toolName: string,
  ruleContent: string | undefined,
): boolean {
  // Only check Shell/Bash rules
  // Shell/Bash のルールだけを調べる
  if (toolName !== SHELL_TOOL_NAME && toolName !== 'Bash') {
    return false;
  }

  // Tool-level allow (Shell with no content, or Shell(*)) — allows ALL commands
  // ツール単位の許可（内容なしの Shell、または Shell(*)）— すべてのコマンドを許可してしまう
  if (ruleContent === undefined || ruleContent === '') {
    return true;
  }

  const content = ruleContent.trim().toLowerCase();

  // Standalone wildcard (*) matches everything
  // 単独のワイルドカード（*）はすべてに一致する
  if (content === '*') {
    return true;
  }

  // Check for dangerous patterns with prefix syntax (e.g., "python:*")
  // or wildcard syntax (e.g., "python*")
  // プレフィックス構文（例: "python:*"）やワイルドカード構文（例: "python*"）の危険なパターンを調べる
  for (const pattern of DANGEROUS_BASH_PATTERNS) {
    const lowerPattern = pattern.toLowerCase();

    // Exact match to the pattern itself (e.g., "python" as a rule)
    // パターンそのものと完全一致（例: ルールが "python"）
    if (content === lowerPattern) {
      return true;
    }

    // Prefix syntax: "python:*" allows any python command
    // プレフィックス構文: "python:*" は任意の python コマンドを許可する
    if (content === `${lowerPattern}:*`) {
      return true;
    }

    // Wildcard at end: "python*" matches python, python3, etc.
    // 末尾ワイルドカード: "python*" は python や python3 などに一致する
    if (content === `${lowerPattern}*`) {
      return true;
    }

    // Wildcard with space: "python *" would match "python script.py"
    // 空白付きワイルドカード: "python *" は "python script.py" に一致する
    if (content === `${lowerPattern} *`) {
      return true;
    }

    // Check for patterns like "python -*" which would match "python -c 'code'"
    // "python -*" のように "python -c 'code'"（任意コード実行）に一致するパターンを調べる
    if (content.startsWith(`${lowerPattern} -`) && content.endsWith('*')) {
      return true;
    }
  }

  return false;
}

// ============================================================================
// Dangerous Rule Detection — PowerShell
// ============================================================================
// 危険ルールの検出 — PowerShell

/**
 * Checks if a PowerShell permission rule is dangerous for auto mode.
 * A rule is dangerous if it would auto-allow commands that execute arbitrary
 * code (nested shells, Invoke-Expression, Start-Process, etc.), bypassing the
 * classifier's safety evaluation.
 *
 * PowerShell is case-insensitive, so rule content is lowercased before matching.
 *
 * Note: Our project uses a unified SHELL_TOOL_NAME, but this function handles
 * explicit 'PowerShell' rules for compatibility with legacy rule sets.
 *
 * 日本語
 * PowerShell の権限ルールが auto モードにとって危険かどうかを調べる。
 * 任意のコードを実行するコマンド（入れ子のシェル、Invoke-Expression、Start-Process など）を自動許可し、
 * 分類器の安全評価を素通りさせてしまうルールは危険とみなす。
 *
 * PowerShell は大文字小文字を区別しないので、ルール内容は小文字化してから照合する。
 *
 * 注意: このプロジェクトは統合された SHELL_TOOL_NAME を使うが、この関数は旧来のルールセットとの
 * 互換性のため、明示的な 'PowerShell' ルールを扱う。
 */
export function isDangerousPowerShellPermission(
  toolName: string,
  ruleContent: string | undefined,
): boolean {
  if (toolName !== POWERSHELL_TOOL_NAME) {
    return false;
  }

  // Tool-level allow (PowerShell with no content, or PowerShell(*)) — allows ALL commands
  // ツール単位の許可（内容なしの PowerShell、または PowerShell(*)）— すべてのコマンドを許可してしまう
  if (ruleContent === undefined || ruleContent === '') {
    return true;
  }

  const content = ruleContent.trim().toLowerCase();

  // Standalone wildcard (*) matches everything
  // 単独のワイルドカード（*）はすべてに一致する
  if (content === '*') {
    return true;
  }

  // PS-specific cmdlet names. CROSS_PLATFORM_CODE_EXEC is shared with bash.
  // PowerShell 固有のコマンドレット名。CROSS_PLATFORM_CODE_EXEC（python 等）は bash と共通。
  const patterns: readonly string[] = [
    ...CROSS_PLATFORM_CODE_EXEC,
    // Nested PS + shells launchable from PS
    // 入れ子の PowerShell と、PowerShell から起動できるシェル
    'pwsh',
    'powershell',
    'cmd',
    'wsl',
    // String/scriptblock evaluators
    // 文字列やスクリプトブロックを評価・実行するもの
    'iex',
    'invoke-expression',
    'icm',
    'invoke-command',
    // Process spawners
    // プロセスを起動するもの
    'start-process',
    'saps',
    'start',
    'start-job',
    'sajb',
    'start-threadjob',
    // Event/session code exec
    // イベント登録やリモートセッション経由でコードを実行するもの
    'register-objectevent',
    'register-engineevent',
    'register-wmievent',
    'register-scheduledjob',
    'new-pssession',
    'nsn',
    'enter-pssession',
    'etsn',
    // .NET escape hatches
    // .NET の抜け道（任意の型やオブジェクトを生成して実行できる）
    'add-type',
    'new-object',
  ];

  for (const pattern of patterns) {
    if (content === pattern) return true;
    if (content === `${pattern}:*`) return true;
    if (content === `${pattern}*`) return true;
    if (content === `${pattern} *`) return true;
    if (content.startsWith(`${pattern} -`) && content.endsWith('*'))
      return true;
    // .exe variants for Windows
    // Windows 向けの .exe 付きの表記。空白を含むパターンは最初の語の後ろに .exe を挿入する。
    const sp = pattern.indexOf(' ');
    const exe =
      sp === -1
        ? `${pattern}.exe`
        : `${pattern.slice(0, sp)}.exe${pattern.slice(sp)}`;
    if (content === exe) return true;
    if (content === `${exe}:*`) return true;
    if (content === `${exe}*`) return true;
    if (content === `${exe} *`) return true;
    if (content.startsWith(`${exe} -`) && content.endsWith('*')) return true;
  }
  return false;
}

// ============================================================================
// Dangerous Rule Detection — Agent
// ============================================================================
// 危険ルールの検出 — Agent

/**
 * Checks if an Agent (sub-agent) permission rule is dangerous for auto mode.
 * Any Agent allow rule would auto-approve sub-agent spawns before the auto mode
 * classifier can evaluate the sub-agent's prompt, defeating delegation attack
 * prevention.
 *
 * 日本語
 * Agent（サブエージェント）の権限ルールが auto モードにとって危険かどうかを調べる。
 * Agent の allow ルールはどれも、auto モード分類器がサブエージェントへのプロンプトを評価する前に
 * サブエージェントの起動を自動承認してしまい、委任攻撃の防止を無効にする。
 * 【補足】そのためルール内容（_ruleContent）は見ずに、ツール名が Agent なら常に危険と判定する。
 */
export function isDangerousAgentPermission(
  toolName: string,
  _ruleContent: string | undefined,
): boolean {
  return normalizeLegacyToolName(toolName) === AGENT_TOOL_NAME;
}

// ============================================================================
// Dangerous Rule Detection — Combined
// ============================================================================
// 危険ルールの検出 — まとめ

/**
 * Checks if a permission rule is dangerous for auto mode.
 * A rule is dangerous if it would auto-allow actions before the auto mode
 * classifier can evaluate them, bypassing safety checks.
 *
 * 日本語
 * 権限ルールが auto モードにとって危険かどうかを調べる。auto モード分類器が評価する前に操作を
 * 自動許可し、安全チェックを素通りさせてしまうルールは危険とみなす。
 */
export function isDangerousClassifierPermission(
  toolName: string,
  ruleContent: string | undefined,
): boolean {
  return (
    isDangerousShellPermission(toolName, ruleContent) ||
    isDangerousPowerShellPermission(toolName, ruleContent) ||
    isDangerousAgentPermission(toolName, ruleContent)
  );
}

// ============================================================================
// Stripping and restoring
// ============================================================================
// 取り外しと復元

/**
 * What Auto mode took away, so it can be given back.
 *
 * Not part of the rule set: a stripped rule is not configuration any more, and
 * writing it into the rules would mean the next reader has to know to ignore it.
 *
 * One stash per session, owned by that session's `AutoClassifier`. A single
 * shared slot let one session's Auto entry overwrite another's stash — the loser
 * got back rules it had never been granted, and its own were gone for good.
 * Keying it on the permission object fixed that; hanging it off the classifier
 * removes the module state entirely, and is sturdier besides, because a
 * session's `permission` is assigned from outside and could in principle be
 * replaced, while its classifier is created with its `Config` and never is.
 *
 * 日本語
 * auto モードが取り上げたもの。後で返せるように覚えておく。
 *
 * ルールセットの一部にはしない。取り外したルールはもう設定ではなく、ルールに書き戻すと、
 * 次に読む人がそれを無視すべきだと知っていなければならなくなる。
 *
 * 退避場所はセッションごとに 1 つで、そのセッションの `AutoClassifier` が所有する。以前は共有の
 * 1 枠しかなく、あるセッションが auto に入ると別のセッションの退避内容を上書きしていた。
 * 負けた側は付与されたことのないルールを受け取り、自分のルールは永久に失われた。
 * 権限オブジェクトをキーにすることでそれは直ったが、分類器にぶら下げることでモジュール状態を完全になくせ、
 * さらに頑丈にもなる。セッションの `permission` は外部から代入されるので原理的には差し替わりうるが、
 * 分類器は `Config` と一緒に作られ、差し替わることがないからである。
 *
 * 【注意: 実装との差異】現在の AutoClassifier はプロセス全体で 1 つ（permission-manager.ts で生成）で、
 * 退避場所はその中のセッション ID をキーにした Map（auto-classifier.ts の dangerousRules）で管理されている。
 * 「セッションの AutoClassifier」「Config と一緒に作られる」という記述は以前の構成のもの【推測】。
 */
export interface DangerousRuleStash {
  read(): PermissionRulesBySource | undefined;
  replace(stash: PermissionRulesBySource): void;
  clear(): void;
}

// 【補足】クロージャで 1 つの退避値を保持するだけの単純な入れ物を作る。
export function createDangerousRuleStash(): DangerousRuleStash {
  let stashed: PermissionRulesBySource | undefined;
  return {
    read: () => stashed,
    replace: (stash) => {
      stashed = stash;
    },
    clear: () => {
      stashed = undefined;
    },
  };
}

/** Every allow rule in the set, flattened with its source attached. （ルールセット中のすべての allow ルールを、出所（source: user/project 等）付きで平坦化したもの） */
function allowRulesOf(rules: PermissionRules): PermissionRule[] {
  const flat: PermissionRule[] = [];
  for (const [source, ruleStrings] of Object.entries(rules.allow)) {
    for (const ruleString of ruleStrings ?? []) {
      flat.push({
        source: source as PermissionRuleSource,
        ruleBehavior: 'allow',
        ruleValue: permissionRuleValueFromString(ruleString),
      });
    }
  }
  return flat;
}

function isSameRule(a: PermissionRuleValue, b: PermissionRuleValue): boolean {
  return a.toolName === b.toolName && a.ruleContent === b.ruleContent;
}

// 【補足】危険な allow ルールを除いたルールセットを返す（退避はしない、読み取り専用のフィルタ）。
// 1 つも除外しなければ元のオブジェクトをそのまま返すので、呼び出し側は `!==` で変化の有無を判定できる。
// rule-precedence.ts が auto モード中のチェックごとに呼び、auto 開始後に追加されたルールも無効化する。
export function filterDangerousAllowRules(
  rules: PermissionRules,
): PermissionRules {
  let allow: PermissionRulesBySource | undefined;
  for (const [source, ruleStrings] of Object.entries(rules.allow)) {
    if (!ruleStrings) continue;
    const kept = ruleStrings.filter((ruleString) => {
      const { toolName, ruleContent } =
        permissionRuleValueFromString(ruleString);
      return !isDangerousClassifierPermission(toolName, ruleContent);
    });
    if (kept.length !== ruleStrings.length) {
      allow ??= { ...rules.allow };
      allow[source as PermissionRuleSource] = kept;
    }
  }
  return allow ? { ...rules, allow } : rules;
}

/**
 * Remove the allow rules Auto mode must not honour, remembering them.
 *
 * Called when entering Auto. Returns the rule set unchanged when there is
 * nothing dangerous, so the caller can skip a pointless `setRules`.
 *
 * `ruleStash` is the session's own; concurrent sessions cannot take each
 * other's rules.
 *
 * 日本語
 * auto モードが従ってはならない allow ルールを取り除き、それを覚えておく。
 *
 * auto に入るときに呼ばれる。危険なものが無ければルールセットをそのまま返すので、
 * 呼び出し側は無意味な `setRules` を省略できる。
 *
 * `ruleStash` はそのセッション自身のもので、並行するセッション同士が互いのルールを取ることはない。
 *
 * 【補足】危険が無い場合も ruleStash.replace({}) で退避場所を空にしておく（前回の残りを返さないため）。
 * 危険なルールは出所（source）ごとに stash へ移し、残りで新しい allow を組み立てる。
 */
export function stripDangerousAllowRules(
  ruleStash: DangerousRuleStash,
  rules: PermissionRules,
): PermissionRules {
  const dangerous = allowRulesOf(rules).filter((rule) =>
    isDangerousClassifierPermission(
      rule.ruleValue.toolName,
      rule.ruleValue.ruleContent,
    ),
  );

  if (dangerous.length === 0) {
    ruleStash.replace({});
    return rules;
  }

  const stash: PermissionRulesBySource = {};
  const allow: PermissionRulesBySource = {};

  for (const [source, ruleStrings] of Object.entries(rules.allow)) {
    const kept: string[] = [];
    for (const ruleString of ruleStrings ?? []) {
      const value = permissionRuleValueFromString(ruleString);
      const isDangerous = dangerous.some(
        (rule) => rule.source === source && isSameRule(rule.ruleValue, value),
      );
      if (isDangerous) {
        (stash[source as PermissionRuleSource] ??= []).push(ruleString);
      } else {
        kept.push(ruleString);
      }
    }
    allow[source as PermissionRuleSource] = kept;
  }

  ruleStash.replace(stash);
  return { allow, deny: rules.deny, ask: rules.ask };
}

/**
 * Put back what `stripDangerousAllowRules` took.
 *
 * Called when leaving Auto, so a user's `Bash(python:*)` works again. Clears the
 * stash, which makes a second call a no-op — leaving Auto twice must not
 * duplicate the rules.
 *
 * 日本語
 * `stripDangerousAllowRules` が取り上げたものを戻す。
 *
 * auto を抜けるときに呼ばれ、ユーザーの `Bash(python:*)` などが再び効くようになる。退避場所を空にするので、
 * 2 回目の呼び出しは何もしない。auto を 2 回抜けてもルールが重複してはならない。
 *
 * 【補足】既に同じ文字列のルールがあれば追加しない（auto 中にユーザーが同じルールを足した場合の重複防止）。
 */
export function restoreDangerousAllowRules(
  ruleStash: DangerousRuleStash,
  rules: PermissionRules,
): PermissionRules {
  const stash = ruleStash.read();
  ruleStash.clear();

  if (!stash || Object.keys(stash).length === 0) {
    return rules;
  }

  const allow: PermissionRulesBySource = { ...rules.allow };
  for (const [source, ruleStrings] of Object.entries(stash)) {
    const key = source as PermissionRuleSource;
    const existing = allow[key] ?? [];
    const missing = (ruleStrings ?? []).filter(
      (rule) => !existing.includes(rule),
    );
    allow[key] = [...existing, ...missing];
  }

  return { allow, deny: rules.deny, ask: rules.ask };
}
