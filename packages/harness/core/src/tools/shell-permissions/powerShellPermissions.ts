/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// PowerShell ツール（tools/powerShell.ts）で実行するコマンドの権限判定の本体。Bash 側の
// shellPermissions.ts に相当する。最終的に allow（自動実行）/ ask（ユーザー確認）/ deny（拒否）を返す。
// - 主な呼び出し元: tools/tool-checkers/checkers/powershell-checker.ts（checkPowerShellPermission）、
//   tools/tool-checkers/fork-restrictions.ts、tools/powerShell.ts（isPowerShellReadOnlyCached 等）。
// - 関連: powerShellParser.ts（PowerShell 自身の AST パーサーで構文解析）、
//   powerShellReadOnlyValidation.ts（読み取り専用判定）、powerShellPathValidation.ts（ファイル対象の抽出）、
//   filesystem-permissions/filesystem.ts（パスごとの読み書き権限）。
// - 権限ルールの例: settings の `PowerShell(Get-ChildItem:*)` のような allow / ask / deny ルール。
import path from 'node:path';
import { analyzePowerShellPaths } from './powerShellPathValidation.js';
import {
  PermissionModes,
  permissionRuleValueFromString,
  type PermissionBehavior,
  type PermissionRule,
} from '../../permissions/manager/decision/index.js';
import {
  checkReadPermissionForPath,
  checkWritePermissionForPath,
} from '../filesystem-permissions/filesystem.js';
import {
  matchWildcardPattern,
  parsePermissionRule,
  suggestionForLiteralCommand,
} from './shellRuleMatching.js';
import type { PathPermissionContext } from '../tool-checkers/checker-reasons.js';
import {
  applyManagedRuleResult,
  preferAutoPathAsk,
  autoPathAskPriority,
  checkManagedContentRules,
  askByRule,
  denyByRule,
  type ToolPermissionResult,
} from '../tool-checkers/rule-precedence.js';
import {
  getAllParsedPowerShellCommands,
  canonicalizePowerShellCommandName,
  getCachedPowerShellParseResult,
  parsePowerShellCommand,
  type ParsedPowerShell,
  type ParsedPowerShellCommand,
  type PowerShellCommandElement,
} from './powerShellParser.js';

import {
  validateReadOnlyPowerShellCommand,
  powerShellNativeSafetyIssue,
} from './powerShellReadOnlyValidation.js';

import {
  gitReadOnlyContextReason,
  type ShellReadOnlyContext,
} from './gitReadOnlySafety.js';

// 【補足】権限判定の入力。executionCwd はコマンドを実行するディレクトリ（相対パス解決用）、
// permissionCwd は権限境界（ワークスペース）判定の基準ディレクトリ。permissionCwd が無いとパス検査は行わない。
export interface PowerShellPermissionInput {
  command: string;
  executionCwd?: string;
  permissionCwd?: string;
}

// 【補足】カレントディレクトリを変えるコマンド。複合コマンド内で使われると、後続コマンドの
// 相対パスが静的には解決できなくなるため確認に回す。
const LOCATION_COMMANDS = new Set([
  'set-location',
  'push-location',
  'pop-location',
]);
// 【補足】任意のコード実行・別プロセス起動・モジュール読み込み・変数/エイリアス操作など、
// 静的解析で安全性を保証できない（動的な）コマンド。使われていれば常にユーザー確認。
const DYNAMIC_COMMANDS = new Set([
  'invoke-expression',
  'invoke-command',
  'invoke-item',
  'start-process',
  'new-object',
  'add-type',
  'invoke-cimmethod',
  'invoke-wmimethod',
  'wmic',
  'bash',
  'sh',
  'start-job',
  'start-threadjob',
  'register-scheduledjob',
  'register-engineevent',
  'register-objectevent',
  'register-wmievent',
  'new-pssession',
  'enter-pssession',
  'powershell',
  'powershell.exe',
  'pwsh',
  'pwsh.exe',
  'cmd',
  'cmd.exe',
  'wsl',
  'wsl.exe',
  'schtasks',
  'register-scheduledtask',
  'new-scheduledtask',
  'new-scheduledtaskaction',
  'set-scheduledtask',
  'import-module',
  'install-module',
  'save-module',
  'update-module',
  'install-script',
  'save-script',
  'remove-module',
  'set-variable',
  'new-variable',
  'remove-variable',
  'set-alias',
  'new-alias',
]);

// 【補足】設定の権限ルール（context.rules の allow / deny / ask）から、このツール（または `*`）向けで
// 内容（括弧内のコマンドパターン）を持つルールだけを PermissionRule 形式で集める。
// source はルールの出所（ユーザー設定・プロジェクト設定など）。
function collectContentRulesForTool(
  context: PathPermissionContext,
  toolName: string,
  behavior: PermissionBehavior,
): PermissionRule[] {
  const bucket =
    behavior === 'allow'
      ? context.rules.allow
      : behavior === 'deny'
        ? context.rules.deny
        : context.rules.ask;
  const rules: PermissionRule[] = [];
  for (const [source, values] of Object.entries(bucket)) {
    for (const value of values ?? []) {
      const parsed = permissionRuleValueFromString(value);
      if (!parsed.ruleContent) continue;
      if (parsed.toolName !== toolName && parsed.toolName !== '*') continue;
      rules.push({
        source: source as PermissionRule['source'],
        ruleBehavior: behavior,
        ruleValue: parsed,
      });
    }
  }
  return rules;
}

/** Normalize only the command token, keeping native paths and arguments intact. （コマンド名のトークンだけを正規化し、ネイティブのパスや引数はそのまま保つ） */
// 【補足】例: `gci -Recurse` → `Get-ChildItem -Recurse`（エイリアスを正規名へ）、`git.exe status` → `git status`。
// ルールとコマンドの両方をこの関数で正規化してから比較する。
function normalizeRuleCommand(command: string): string {
  const source = command.trim();
  const match =
    /^(?:[&.]\s+)?(?:'((?:[^']|'')*)'|"([^"`$]*)"|([^\s]+))(.*)$/su.exec(
      source,
    );
  if (!match) return source;
  const rawName = match[1]?.replaceAll("''", "'") ?? match[2] ?? match[3];
  let name = canonicalizePowerShellCommandName(rawName) ?? rawName;
  if (!/[\\/]/u.test(name)) name = name.replace(/\.(?:exe|com|cmd|bat)$/iu, '');
  return (/\s/u.test(name) ? JSON.stringify(name) : name) + match[4];
}

// 【補足】候補コマンドがルール内容にマッチするか。ルールの種類（shellRuleMatching.ts の parsePermissionRule）ごとに:
// - exact: 完全一致（大文字小文字を無視、アクセント記号は区別）
// - prefix: `cmd:*` 形式。コマンドがプレフィックスと同じか、プレフィックス + 空白で始まる
// - wildcard: `*` を含むパターン（大文字小文字を無視）
function matchesRule(candidate: string, content: string): boolean {
  if (!content) return false;
  const parsed = parsePermissionRule(content);
  const normalizedCandidate = normalizeRuleCommand(candidate);
  switch (parsed.type) {
    case 'exact':
      return (
        normalizedCandidate.localeCompare(
          normalizeRuleCommand(parsed.command),
          undefined,
          {
            sensitivity: 'accent',
          },
        ) === 0
      );
    case 'prefix': {
      const candidateLower = normalizedCandidate.toLowerCase();
      const prefixLower = normalizeRuleCommand(parsed.prefix).toLowerCase();
      return (
        candidateLower === prefixLower ||
        candidateLower.startsWith(`${prefixLower} `)
      );
    }
    case 'wildcard':
      return matchWildcardPattern(
        normalizeRuleCommand(parsed.pattern),
        normalizedCandidate,
        true,
      );
    default:
      return false;
  }
}

// 【補足】ルール照合に使う候補文字列の一覧: 元のコマンド全体、各コマンドのテキスト、
// エイリアスを正規名に置き換えたテキスト。deny ルールをエイリアスですり抜けられないようにするため。
function commandCandidates(parsed: ParsedPowerShell): string[] {
  const candidates = new Set<string>([parsed.originalCommand.trim()]);
  const commands = getAllParsedPowerShellCommands(parsed);
  for (const command of commands) {
    candidates.add(command.text.trim());
    if (
      command.name &&
      command.canonicalName &&
      command.name !== command.canonicalName
    ) {
      candidates.add(
        command.text.replace(command.name, command.canonicalName).trim(),
      );
    }
  }
  return [...candidates].filter(Boolean);
}

// 【補足】候補のいずれかにマッチする最初のルールを返す。exactOnly なら完全一致ルールだけを対象にする。
function findRule(
  candidates: readonly string[],
  rules: readonly PermissionRule[],
  exactOnly = false,
): PermissionRule | undefined {
  return rules.find((rule) => {
    const content = rule.ruleValue.ruleContent;
    if (!content) return false;
    if (exactOnly && parsePermissionRule(content).type !== 'exact')
      return false;
    return candidates.some((candidate) => matchesRule(candidate, content));
  });
}

// 【補足】静的に値が決まらない要素（スクリプトブロック、$(...)、展開を含む文字列、メソッド呼び出し、
// 変数、@ スプラッティングなど）を子要素まで再帰的に探す。1 つでもあれば安全性を保証できない。
function hasUnsafeElement(element: PowerShellCommandElement): boolean {
  if (
    element.elementType === 'ScriptBlock' ||
    element.elementType === 'SubExpression' ||
    (element.elementType === 'ExpandableString' &&
      element.staticValue === undefined) ||
    element.elementType === 'MemberInvocation' ||
    (element.elementType === 'Variable' && element.staticValue === undefined) ||
    (element.text.trimStart().startsWith('@') &&
      element.staticValue === undefined)
  ) {
    return true;
  }
  return element.children.some(hasUnsafeElement);
}

// 【補足】コマンド全体を静的に見て「自動承認できない理由」を返す（無ければ undefined）。
// 返された文字列は ask の理由としてユーザーに表示される。主なチェック:
// 1. 構文エラー、--%（stop-parsing）、using 文、#requires、バックグラウンドジョブ、型リテラル、代入
// 2. パイプライン以外の文（if/foreach 等）や入れ子の実行、ディレクトリ移動を含む複合コマンド
// 3. 動的なコマンド名、状態を書き換える共通パラメータ（-OutVariable 等）、対話的な -ErrorAction 値
// 4. 動的な式、ForEach-Object -MemberName、モジュール修飾名、転送ツール、スクリプト実行、DYNAMIC_COMMANDS
// 5. UNC パスやファイルシステム以外のプロバイダ（レジストリ等）、ダウンロード + ネイティブ実行の組み合わせ
function getStaticSafetyIssue(parsed: ParsedPowerShell): string | undefined {
  if (!parsed.valid)
    return parsed.errors[0] ?? 'PowerShell syntax could not be validated.';
  if (parsed.hasStopParsing)
    return 'The PowerShell stop-parsing token cannot be safely validated.';
  if (parsed.hasUsingStatements)
    return 'PowerShell using statements require confirmation.';
  if (parsed.hasScriptRequirements)
    return 'PowerShell script requirements require confirmation.';
  if (parsed.hasBackgroundJob)
    return 'PowerShell background jobs must use the tool background option.';
  if (parsed.typeLiterals.length > 0)
    return 'PowerShell type literals require confirmation.';
  if (
    parsed.statements.some(
      (statement) => statement.statementType === 'AssignmentStatementAst',
    )
  ) {
    return 'PowerShell assignments require confirmation.';
  }

  if (
    parsed.statements.some(
      (statement) =>
        statement.statementType !== 'PipelineAst' ||
        (statement.securityPatterns?.length ?? 0) > 0 ||
        (statement.nestedCommands?.length ?? 0) > 0 ||
        statement.commands.length === 0,
    )
  ) {
    return 'PowerShell control flow, nested execution, and expression statements require confirmation.';
  }
  const commands = getAllParsedPowerShellCommands(parsed);
  if (
    commands.length > 1 &&
    commands.some((command) =>
      LOCATION_COMMANDS.has(
        (command.canonicalName ?? command.name ?? '').toLowerCase(),
      ),
    )
  ) {
    return 'Changing location in a compound command requires confirmation.';
  }
  for (const command of commands) {
    if (!command.name || command.nameType === 'Unknown') {
      return 'A dynamic PowerShell command name could not be safely validated.';
    }
    for (let index = 1; index < command.elements.length; index++) {
      const element = command.elements[index];
      if (element.elementType !== 'Parameter') continue;
      const parameter = (element.parameterName ?? '').toLowerCase();
      const stateParameters = [
        'outvariable',
        'errorvariable',
        'warningvariable',
        'informationvariable',
        'pipelinevariable',
      ];
      if (
        ['ov', 'ev', 'wv', 'iv', 'pv'].includes(parameter) ||
        (parameter.length > 0 &&
          stateParameters.some((name) => name.startsWith(parameter)))
      ) {
        return 'PowerShell state-capturing common parameters require confirmation.';
      }
      if (
        ['ea', 'wa', 'ia', 'proga'].includes(parameter) ||
        [
          'erroraction',
          'warningaction',
          'informationaction',
          'progressaction',
        ].some((name) => parameter.length > 0 && name.startsWith(parameter))
      ) {
        const value =
          element.children[0]?.staticValue ??
          command.elements[index + 1]?.staticValue;
        if (
          !value ||
          !['continue', 'silentlycontinue', 'stop', 'ignore'].includes(
            value.toLowerCase(),
          )
        )
          return 'Interactive PowerShell action preferences require confirmation.';
      }
    }
    if (command.elements.some(hasUnsafeElement)) {
      return 'Dynamic PowerShell expressions, script blocks, variables, or member invocations require confirmation.';
    }
    const canonical = (command.canonicalName ?? command.name).toLowerCase();
    if (
      canonical === 'foreach-object' &&
      command.elements
        .slice(1)
        .some((element) =>
          element.elementType === 'Parameter'
            ? !!element.parameterName &&
              'membername'.startsWith(element.parameterName.toLowerCase())
            : element.elementType === 'StringConstant',
        )
    ) {
      return 'ForEach-Object -MemberName requires confirmation.';
    }
    if (/^[a-z][\w.-]*\\[a-z]+-[a-z]+$/iu.test(canonical)) {
      return 'An unverified module-qualified command requires confirmation.';
    }
    // Broaden safety recognition only; allow-rule identity keeps the full path.
    // 安全性の判定だけを広げる（パスを除いた名前で判定）。allow ルールとの照合ではフルパスのまま扱う。
    const safetyName = path.win32.basename(canonical).replace(/\.exe$/iu, '');
    if (/^(?:start-bitstransfer|certutil)$/iu.test(safetyName)) {
      return 'This transfer utility has unverified file targets and requires confirmation.';
    }
    if (
      safetyName === 'bitsadmin' &&
      command.args.some((arg) => /^\/transfer$/iu.test(stripQuotes(arg)))
    ) {
      return 'BITS downloads require confirmation.';
    }
    if (/\.(?:ps1|cmd|bat)$/iu.test(canonical))
      return 'Shell script invocation requires confirmation.';
    if (DYNAMIC_COMMANDS.has(canonical) || DYNAMIC_COMMANDS.has(safetyName)) {
      return `${command.canonicalName ?? command.name} requires confirmation.`;
    }
    if (
      command.elements
        .slice(1)
        .flatMap((element) => [
          element.staticValue ?? element.text,
          ...element.children.map((child) => child.staticValue ?? child.text),
        ])
        .some((argument) =>
          /^(?:[\\/]{2}|(?:[\w.]+\\)?(?:env|hklm|hkcu|registry|certificate|cert|wsman|variable|alias|function)::?)/iu.test(
            stripQuotes(stripQuotes(argument).replace(/^[-/][\w]+:/u, '')),
          ),
        )
    ) {
      return 'UNC paths and non-filesystem PowerShell providers require confirmation.';
    }
  }
  const downloadsContent = commands.some((command) =>
    /^(?:invoke-webrequest|invoke-restmethod)$/iu.test(
      command.canonicalName ?? command.name ?? '',
    ),
  );
  if (
    downloadsContent &&
    commands.some((command) => command.nameType === 'Application')
  ) {
    return 'Downloading content and executing a native application in the same command requires confirmation.';
  }
  return undefined;
}

// 【補足】アーカイブ展開コマンド（Expand-Archive, tar, unzip, 7z など）か。展開でどのファイルが
// 書き換わるか静的に分からないため、後続の git 実行やネイティブ実行と組み合わせると確認に回す。
function isArchiveCommand(command: ParsedPowerShellCommand): boolean {
  const name = path.win32.basename(command.canonicalName ?? command.name ?? '');
  return /^(?:expand-archive|(?:tar|bsdtar|unzip|7z|7za|gzip|gunzip)(?:\.exe)?)$/iu.test(
    name,
  );
}

// 【補足】ask の判定に「このコマンドを許可するルール」の提案（suggestions）を付け加える。
// 確認ダイアログで「今後は常に許可」を選べるようにするため。
function withPowerShellSuggestion(
  decision: ToolPermissionResult,
  toolName: string,
  command: string,
): ToolPermissionResult {
  if (decision.kind !== 'ask') return decision;
  return {
    ...decision,
    suggestions: [
      ...suggestionForLiteralCommand(toolName, command),
      ...(decision.suggestions ?? []),
    ],
  };
}

function stripQuotes(value: string): string {
  return value.trim().replace(/^(['"])(.*)\1$/su, '$2');
}

// 【補足】パース済みコマンドが読み取り専用（確認なしで実行してよい）か。
// 安全性の問題・ネイティブコマンドの問題・複合コマンドでの移動・git の実行コンテキストの問題・
// 書き込み対象やパス解析の問題が 1 つでもあれば false。最後に全コマンドを
// validateReadOnlyPowerShellCommand（powerShellReadOnlyValidation.ts）で確認する。
// パイプラインの 2 番目以降のコマンド（index > 0）はパイプライン入力ありとして解析する。
function isParsedPowerShellReadOnly(
  parsed: ParsedPowerShell,
  safetyIssue: string | undefined = getStaticSafetyIssue(parsed),
  executionContext?: ShellReadOnlyContext,
): boolean {
  if (safetyIssue) return false;
  if (
    getAllParsedPowerShellCommands(parsed).some((entry) =>
      powerShellNativeSafetyIssue(entry, executionContext?.cwd),
    )
  )
    return false;
  const commands = getAllParsedPowerShellCommands(parsed);
  if (commands.length === 0) return false;
  if (
    commands.length > 1 &&
    commands.some((command) =>
      LOCATION_COMMANDS.has(
        (command.canonicalName ?? command.name ?? '').toLowerCase(),
      ),
    )
  ) {
    return false;
  }
  if (
    commands.some((command) =>
      /^(git|git\.exe)$/i.test(command.canonicalName ?? command.name ?? ''),
    ) &&
    (!executionContext || gitReadOnlyContextReason(executionContext))
  )
    return false;
  if (
    parsed.statements.some((statement) =>
      statement.commands.some((entry, index) => {
        const paths = analyzePowerShellPaths(
          entry,
          executionContext?.cwd ?? process.cwd(),
          index > 0,
        );
        return (
          !!paths.issue ||
          paths.targets.some((target) => target.access === 'write')
        );
      }),
    )
  )
    return false;
  return commands.every(validateReadOnlyPowerShellCommand);
}

// 【補足】コマンド文字列をパースして読み取り専用かを判定する（非同期。パーサーは外部の PowerShell プロセスを使う）。
// 呼び出し元: tools/tool-checkers/fork-restrictions.ts。
export async function isPowerShellReadOnly(
  command: string,
  context?: ShellReadOnlyContext,
): Promise<boolean> {
  const parsed = await parsePowerShellCommand(command);
  return isParsedPowerShellReadOnly(parsed, undefined, context);
}

// 【補足】同期版。パース結果がキャッシュに無ければ（まだ解析していなければ）安全側に倒して false。
// 呼び出し元: tools/powerShell.ts。
export function isPowerShellReadOnlyCached(
  command: string,
  context?: ShellReadOnlyContext,
): boolean {
  const parsed = getCachedPowerShellParseResult(command);
  return parsed
    ? isParsedPowerShellReadOnly(parsed, undefined, context)
    : false;
}

export async function isPowerShellAutoBackgroundAllowed(
  command: string,
): Promise<boolean> {
  // Scheduling eligibility is not a permission decision and must work even
  // when the host policy prevents the AST analyzer from running.
  // バックグラウンド実行に回してよいかの判定は権限判定ではなく、ホストのポリシーで
  // AST 解析器が動かせない場合でも機能しなければならない。
  // 【補足】そのためパーサーを使わず、先頭トークンが Start-Sleep（およびそのエイリアス）でないかだけを見る。
  const root = command.trim().split(/\s+/u)[0];
  if (!root) return true;
  return (
    canonicalizePowerShellCommandName(root)?.toLowerCase() !== 'start-sleep'
  );
}

// 【補足】公開エントリポイント: PowerShell コマンドの権限判定。
// 1. まずコマンド全体と完全一致する deny ルールを確認（パース前に即拒否）
// 2. パースして候補を作り、管理者（managed）ポリシーのルールを確認。deny なら即拒否
// 3. checkParsedPowerShellPermission() でローカルの詳細判定を行い、managed の ask 等と合成する
// @param preserveProtectedPathAsk 【補足】保護対象パスへの ask を優先して保持するか（auto モード等で使用）。
export async function checkPowerShellPermission(
  input: PowerShellPermissionInput,
  context: PathPermissionContext,
  toolName: string,
  preserveProtectedPathAsk = false,
): Promise<ToolPermissionResult> {
  const command = input.command.trim();
  const denyRules = collectContentRulesForTool(context, toolName, 'deny');
  const initialDeny = findRule([command], denyRules, true);
  if (initialDeny) return denyByRule(toolName, initialDeny);
  const parsed = await parsePowerShellCommand(command);
  const candidates = commandCandidates(parsed);
  const managed = checkManagedContentRules(
    toolName,
    context.globalRules,
    (content) =>
      candidates.some((candidate) => matchesRule(candidate, content)),
  );
  if (managed?.kind === 'deny') return managed;
  // Preserve local path and safety checks before applying managed confirmation.
  // 管理者ポリシーの確認要求を適用する前に、ローカルのパスチェックと安全性チェックの結果を保持する。
  return applyManagedRuleResult(
    checkParsedPowerShellPermission(
      input,
      context,
      toolName,
      parsed,
      candidates,
      preserveProtectedPathAsk,
    ),
    managed,
    PermissionModes.Default,
  );
}

// 【補足】パース済みコマンドに対する詳細な権限判定。判定順（上から順に、先に決まったものが優先）:
// 1. deny ルール → deny
// 2. 全コマンド（入れ子含む）のファイル対象に、パス単位の deny があれば deny
// 3. ask ルール → ask、保護パスの ask（preserveProtectedPathAsk 時）→ ask
// 4. 静的な安全性の問題（getStaticSafetyIssue 等）→ ask（分類器による自動承認も不可）
// 5. コマンドの組み合わせ問題（ファイル変更の後の git 実行、書き換えたプログラムの実行など）やパス解析の問題 → ask
// 6. パス単位の ask（ワークスペース外の読み書き等）→ ask
// 7. 完全一致 allow ルール、読み取り専用、または全コマンドが個別に許可 → allow
// 8. それ以外 → ask（acceptEdits モードで自動承認可能かの情報 acceptEditsEligible を付ける）
function checkParsedPowerShellPermission(
  input: PowerShellPermissionInput,
  context: PathPermissionContext,
  toolName: string,
  parsed: ParsedPowerShell,
  candidates: readonly string[],
  preserveProtectedPathAsk: boolean,
): ToolPermissionResult {
  const command = input.command.trim();
  const denyRules = collectContentRulesForTool(context, toolName, 'deny');
  const askRules = collectContentRulesForTool(context, toolName, 'ask');
  const deny = findRule(candidates, denyRules);
  if (deny) return denyByRule(toolName, deny);
  let priorityPathAsk:
    | Extract<ToolPermissionResult, { kind: 'ask' }>
    | undefined;
  // Scan recognizable file operands for explicit denies, including nested
  // commands, before returning any ask. Flattening here can only deny, never allow.
  // ask を返す前に、入れ子のコマンドを含めて認識できるファイル引数を走査し、明示的な deny を探す。
  // ここでの平坦化（全コマンドの列挙）は deny にしか使わず、allow の根拠にはしない。
  if (input.permissionCwd) {
    for (const entry of getAllParsedPowerShellCommands(parsed)) {
      const paths = analyzePowerShellPaths(
        entry,
        input.executionCwd ?? input.permissionCwd,
        false,
        preserveProtectedPathAsk,
      );
      for (const target of paths.targets) {
        const decision =
          target.access === 'write'
            ? checkWritePermissionForPath(
                target.path,
                context,
                input.permissionCwd,
              )
            : checkReadPermissionForPath(
                target.path,
                context,
                input.permissionCwd,
              );
        if (decision.kind === 'deny') return decision;
        if (
          preserveProtectedPathAsk &&
          decision.kind === 'ask' &&
          autoPathAskPriority(decision) > 0
        ) {
          priorityPathAsk = preferAutoPathAsk(priorityPathAsk, decision);
        }
      }
    }
  }
  const ask = findRule(candidates, askRules);
  if (ask) return askByRule(toolName, ask);
  if (priorityPathAsk)
    return withPowerShellSuggestion(priorityPathAsk, toolName, command);
  const executionContext = input.executionCwd ?? input.permissionCwd;
  const hasGit = getAllParsedPowerShellCommands(parsed).some((entry) =>
    /^(git|git\.exe)$/i.test(entry.canonicalName ?? entry.name ?? ''),
  );
  const safetyIssue =
    getStaticSafetyIssue(parsed) ??
    getAllParsedPowerShellCommands(parsed)
      .map((entry) => powerShellNativeSafetyIssue(entry, executionContext))
      .find(Boolean) ??
    (hasGit && executionContext
      ? gitReadOnlyContextReason({ cwd: executionContext })
      : undefined);
  const readOnly = isParsedPowerShellReadOnly(
    parsed,
    safetyIssue,
    executionContext ? { cwd: executionContext } : undefined,
  );
  if (safetyIssue)
    return {
      kind: 'ask',
      reason: {
        message: `${safetyIssue} Command: ${command}`,
        attribution: {
          type: 'safetyCheck',
          reason: safetyIssue,
          classifierApprovable: false,
        },
      },
      suggestions: suggestionForLiteralCommand(toolName, command),
    };
  const permissionCwd = input.permissionCwd;
  const analyses = parsed.statements.flatMap((statement) =>
    statement.commands.map((entry, index) => ({
      entry,
      paths: analyzePowerShellPaths(
        entry,
        executionContext ?? process.cwd(),
        index > 0,
        preserveProtectedPathAsk,
      ),
    })),
  );
  // 【補足】コマンドの組み合わせによる危険を検出する。各コマンドについて、それより前のコマンドが:
  // - git の内部ファイル（.git, HEAD, hooks, config 等）を書き換える / アーカイブ展開 / コピー・移動をしてから git を実行
  //   → git の設定やフックが改ざんされ、任意コード実行になりうる
  // - 後続で実行するネイティブプログラムと同名のファイルを書き込む / 展開 / ダウンロードする
  //   → 実行されるプログラム自体がすり替わりうる
  let combinationIssue: string | undefined;
  for (let index = 1; index < analyses.length; index++) {
    const current = analyses[index].entry;
    const name = (current.canonicalName ?? current.name ?? '').toLowerCase();
    const earlier = analyses.slice(0, index);
    if (
      /^(?:git|git\.exe)$/u.test(name) &&
      earlier.some(
        ({ paths, entry }) =>
          paths.targets.some(
            (target) =>
              target.access === 'write' &&
              /(?:^|[\\/])(?:\.git|HEAD|objects|refs|hooks|config)(?:$|[\\/])/iu.test(
                target.path,
              ),
          ) ||
          isArchiveCommand(entry) ||
          /^(?:copy-item|move-item|xcopy(?:\.exe)?|robocopy(?:\.exe)?)$/iu.test(
            path.win32.basename(entry.canonicalName ?? entry.name ?? ''),
          ),
      )
    )
      combinationIssue =
        'Filesystem changes before Git may alter its repository or executable configuration.';
    if (current.nameType === 'Application' || !name.includes('-')) {
      const base = path.win32
        .basename(name)
        .replace(/\.(exe|com|cmd|bat|ps1)$/iu, '');
      if (
        earlier.some(
          ({ paths, entry }) =>
            paths.targets.some(
              (target) =>
                target.access === 'write' &&
                path.win32
                  .basename(target.path.replaceAll('/', '\\'))
                  .replace(/\.(exe|com|cmd|bat|ps1)$/iu, '')
                  .toLowerCase() === base,
            ) ||
            isArchiveCommand(entry) ||
            /^start-bitstransfer$/iu.test(
              entry.canonicalName ?? entry.name ?? '',
            ),
        )
      )
        combinationIssue =
          'A preceding file operation may replace the program being executed.';
    }
  }
  const pathIssue =
    combinationIssue ??
    analyses.find((analysis) => analysis.paths.issue)?.paths.issue;
  if (pathIssue)
    return {
      kind: 'ask',
      reason: {
        message: pathIssue,
        attribution: {
          type: 'safetyCheck',
          reason: pathIssue,
          classifierApprovable: false,
        },
      },
    };
  // 【補足】ordinaryWriteAsk: ワークスペース内への通常の書き込み確認（acceptEdits で自動承認されうる）。
  // constrainedPathAsk: それ以外のパス確認（ワークスペース外の読み取り、保護パスなど）。こちらが優先される。
  let ordinaryWriteAsk:
    | Extract<ToolPermissionResult, { kind: 'ask' }>
    | undefined;
  let constrainedPathAsk:
    | Extract<ToolPermissionResult, { kind: 'ask' }>
    | undefined;
  if (permissionCwd) {
    for (const { paths } of analyses) {
      for (const target of paths.targets) {
        const decision =
          target.access === 'write'
            ? checkWritePermissionForPath(target.path, context, permissionCwd)
            : checkReadPermissionForPath(target.path, context, permissionCwd);
        if (decision.kind === 'deny') return decision;
        if (decision.kind === 'ask') {
          const decorated = withPowerShellSuggestion(
            decision,
            toolName,
            command,
          ) as Extract<ToolPermissionResult, { kind: 'ask' }>;
          if (
            target.access !== 'write' ||
            decision.reason.decisionPoint !== 'fs_write.default.ask'
          ) {
            constrainedPathAsk = preserveProtectedPathAsk
              ? preferAutoPathAsk(constrainedPathAsk, decorated)
              : (constrainedPathAsk ?? decorated);
          } else {
            ordinaryWriteAsk ??= decorated;
          }
        }
      }
    }
  }
  if (constrainedPathAsk) return constrainedPathAsk;
  const allowRules = collectContentRulesForTool(context, toolName, 'allow');
  const wholeCommandAllow = findRule([command], allowRules, true);
  if (wholeCommandAllow)
    return { kind: 'allow', extra: { explicitAllow: true } };
  // A prefix match for one command grants only that command, not its siblings.
  // あるコマンドへのプレフィックス一致は、そのコマンドだけを許可し、同じ行の他のコマンドは許可しない。
  // 【補足】そのため各コマンドを 1 つずつ「ルールで許可されている、または読み取り専用」か確認する。
  // 全コマンドがルールで許可されていれば explicitAllow（明示的な許可）として返す。
  const commands = parsed.statements.flatMap((statement) => statement.commands);
  let allRuleAllowed = true;
  const individuallyAllowed =
    commands.length > 0 &&
    commands.every((entry) => {
      const segmentCandidates = commandCandidates({
        ...parsed,
        originalCommand: entry.text,
        statements: [
          {
            statementType: 'PipelineAst',
            text: entry.text,
            commands: [entry],
            redirections: entry.redirections,
          },
        ],
      });
      const ruleAllowed = !!findRule(segmentCandidates, allowRules);
      allRuleAllowed &&= ruleAllowed;
      return (
        ruleAllowed ||
        isParsedPowerShellReadOnly(
          {
            ...parsed,
            statements: [
              {
                statementType: 'PipelineAst',
                text: entry.text,
                commands: [entry],
                redirections: entry.redirections,
              },
            ],
          },
          undefined,
          executionContext ? { cwd: executionContext } : undefined,
        )
      );
    });
  if (readOnly || individuallyAllowed)
    return {
      kind: 'allow',
      ...(individuallyAllowed && allRuleAllowed
        ? { extra: { explicitAllow: true as const } }
        : {}),
    };
  // 【補足】acceptEdits モードで自動承認してよいか: 編集系の cmdlet が少なくとも 1 つあり、
  // 他のコマンドはすべて読み取りのみの読み取り専用コマンドである場合に限る。
  const acceptEditsEligible =
    !!permissionCwd &&
    analyses.some((a) => a.paths.acceptEditsEligible) &&
    analyses.every(
      (a) =>
        a.paths.acceptEditsEligible ||
        (a.paths.targets.every((target) => target.access === 'read') &&
          validateReadOnlyPowerShellCommand(a.entry)),
    );
  if (ordinaryWriteAsk)
    return {
      ...ordinaryWriteAsk,
      extra: { ...ordinaryWriteAsk.extra, acceptEditsEligible },
    };
  return {
    kind: 'ask',
    reason: {
      message: `PowerShell command requires confirmation: ${command}`,
      attribution: { type: 'other', reason: 'Command requires confirmation' },
    },
    extra: { fillableByAllow: true, acceptEditsEligible },
    suggestions: suggestionForLiteralCommand(toolName, command),
  };
}

/** @internal test-only （テスト専用） */
export function _resetPowerShellPermissionCachesForTest(): void {
  // Read-only decisions are not cached; syntax cache reset is owned by the parser.
  // 読み取り専用判定はキャッシュしていない。構文解析キャッシュのリセットはパーサー側の責務。
  // 【補足】そのため本体は空。テストからの呼び出し互換のために残されている。
}
