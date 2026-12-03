/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  getAutoModeReviewPresets,
  type AutoModeReviewPresets,
} from '../../../config-service/features/autoModeReviewPresets.js';
import {
  SHELL_TOOL_NAME,
  MONITOR_TOOL_NAME,
  POWERSHELL_TOOL_NAME,
} from '../../../tools/tool-names.js';
import type {
  ToolPermissionExtra,
  ToolPermissionReason,
} from '../../../tools/tool-checkers/checker-reasons.js';
import type { ToolCheckContext } from '../../manager/decision/index.js';
import type { ToolPermissionResult } from '../../../tools/tool-checkers/rule-precedence.js';
import { analyzeShellCommand } from '../../../tools/shell-permissions/shellCommandAnalysis.js';
import {
  collectShellExecutions,
  locateHead,
} from '../../../tools/shell-permissions/shellExecutionAnalysis.js';
import { dangerousExecutableWarning } from '../../../tools/shell-permissions/dangerousCommandDetection.js';
import { checkDangerousRemoval } from '../../../tools/shell-permissions/dangerousRemoval.js';
import {
  parsePowerShellCommand,
  getAllParsedPowerShellCommands,
} from '../../../tools/shell-permissions/powerShellParser.js';

// 【補足】このファイルの役割: auto モードで LLM 分類器に回す前の「一次審査（auto review）」。
// シェル系ツールのコマンドを解析し、危険コマンドのブラックリスト（プリセット）に当たるかを判定する。
// 結果の reason が 'no_match'（危険なし）や 'non_shell'（シェル以外）なら、auto-classifier-view.ts の
// AutoClassifierView.classify() は LLM を呼ばずに即許可する。それ以外（ルール/フックによる ask、
// 安全チェック、モデル自身が risk=true と申告、危険コマンド、危険な削除、プリセット一致）は分類器に回る。
// つまり「明らかに安全なものは高速に通し、怪しいものだけ LLM に判断させる」ための関門。
// autoReviewMetadata() は permissions/manager/tool-check.ts からも使われる。

// 【補足】Review は ToolPermissionExtra の autoReview フィールドの型（NonNullable で undefined を除外）。
// Extract<U, {kind:'ask'}> はユニオン型 U から kind が 'ask' のメンバーだけを取り出すユーティリティ型。
type Review = NonNullable<ToolPermissionExtra['autoReview']>;
type Head = { name: string; args: readonly string[] };
type Ask = Extract<ToolPermissionResult, { kind: 'ask' }>;

// 【補足】git のグローバルオプションのうち、次のトークンを値として取るもの（例: `git -C dir push`）。
// サブコマンド位置を正しく見つけるために、値ごと読み飛ばす対象として使う（normalizeHead）。
const GIT_VALUE_OPTIONS = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--super-prefix',
  '--config-env',
]);
// 【補足】find の式のうち、次のトークンを値として取るもの。値が偶然 "-delete" という文字列でも
// 削除アクションと誤認しないよう、値を読み飛ばすために使う（hasFindDelete）。
const FIND_VALUE_OPTIONS = new Set([
  '-name',
  '-iname',
  '-path',
  '-ipath',
  '-wholename',
  '-iwholename',
  '-regex',
  '-iregex',
  '-lname',
  '-ilname',
  '-type',
  '-xtype',
  '-size',
  '-user',
  '-group',
  '-uid',
  '-gid',
  '-perm',
  '-links',
  '-inum',
  '-samefile',
  '-newer',
  '-anewer',
  '-cnewer',
  '-mtime',
  '-atime',
  '-ctime',
  '-mmin',
  '-amin',
  '-cmin',
  '-mindepth',
  '-maxdepth',
  '-depth',
  '-regextype',
  '-printf',
  '-fprint',
  '-fprint0',
  '-fls',
  '-files0-from',
]);

// 【補足】一次審査の対象となるシェル系ツール（Shell / Monitor / PowerShell）かどうか。
export function isAutoReviewShell(toolName: string): boolean {
  return (
    toolName === SHELL_TOOL_NAME ||
    toolName === MONITOR_TOOL_NAME ||
    toolName === POWERSHELL_TOOL_NAME
  );
}

// 【補足】一次審査結果のメタデータを作る。シェル系ツールでは、モデルが入力に付けた risk フラグを
// 'true' / 'false' / 'missing' の文字列で記録する（Shell 以外のシェル系は常に 'missing'）。
// ネストした三項演算子は「Shell 以外 or 未指定 → missing、true → 'true'、それ以外 → 'false'」の意味。
export function autoReviewMetadata(
  toolName: string,
  input: Record<string, unknown>,
  reason: Review['reason'],
  ruleId?: string,
): Review {
  return {
    version: 'risk_blacklist_v1',
    reason,
    ...(isAutoReviewShell(toolName)
      ? {
          risk:
            toolName !== SHELL_TOOL_NAME || input['risk'] === undefined
              ? ('missing' as const)
              : input['risk'] === true
                ? ('true' as const)
                : ('false' as const),
        }
      : {}),
    ...(ruleId ? { ruleId } : {}),
  };
}

// 【補足】一次審査の本体。判定の優先順位（上から順に、最初に当たったものを返す）:
// 1. ユーザールールによる ask → 'rule_ask'、フックによる ask → 'hook_ask'
// 2. 安全チェック（非シェル、または保護パス）→ 'safety_check'
// 3. Shell ツールでモデルが risk=true を申告 → 'model_risk'
// 4. シェル以外のツール → 'non_shell'（分類器不要）
// 5. コマンドを解析して実行される各コマンドの先頭（head: コマンド名と引数）を取り出し、
//    危険な実行ファイル → 'dangerous_command'、危険な削除（rm -rf 等）→ 'dangerous_removal'、
//    設定のプリセット一致 → 'preset'
// 6. どれにも当たらない → 'no_match'（分類器不要）
export async function evaluateAutoReview(
  toolName: string,
  input: Record<string, unknown>,
  ctx: ToolCheckContext<ToolPermissionReason>,
  ask: Ask,
): Promise<Review> {
  const attribution = ask.reason.attribution;
  const result = (reason: Review['reason'], ruleId?: string) =>
    autoReviewMetadata(toolName, input, reason, ruleId);
  if (attribution.type === 'rule') return result('rule_ask');
  if (attribution.type === 'hook') return result('hook_ask');
  const shell = isAutoReviewShell(toolName);
  if (
    attribution.type === 'safetyCheck' &&
    (!shell || attribution.safetyCheckKind === 'protectedPath')
  ) {
    return result('safety_check');
  }
  if (toolName === SHELL_TOOL_NAME && input['risk'] === true)
    return result('model_risk');
  if (!shell) return result('non_shell');

  // 【補足】PowerShell は専用パーサー、それ以外（bash 等）はシェル解析で、パイプや && で連結された
  // すべてのコマンドの先頭を列挙する。複合コマンドの後半に危険な操作を隠されないようにするため。
  const presets = getAutoModeReviewPresets();
  const command = input['command'] as string;
  let analysis: ReturnType<typeof analyzeShellCommand> | undefined;
  let heads: Head[];
  if (toolName === POWERSHELL_TOOL_NAME) {
    const parsed = await parsePowerShellCommand(command);
    heads = getAllParsedPowerShellCommands(parsed).map((entry) => ({
      name: entry.canonicalName ?? entry.name ?? '',
      args: entry.elements
        .slice(1)
        .map((element) => element.staticValue ?? element.text),
    }));
  } else {
    analysis = analyzeShellCommand(command);
    heads = collectShellExecutions(command, analysis)
      .map(({ tokens }) => locateHead(tokens))
      .filter((head): head is NonNullable<typeof head> => head !== null);
  }
  const normalized = heads.map(normalizeHead);
  // Normalized so paths, .exe and git global options cannot hide a flag-based rule.
  // パス、.exe 拡張子、git のグローバルオプションでフラグに基づくルールを回避できないよう正規化しておく。
  if (normalized.some((head) => dangerousExecutableWarning(head)))
    return result('dangerous_command');
  if (
    analysis &&
    checkDangerousRemoval(command, analysis, {
      permissionCwd: ctx.cwd,
      executionCwd: ask.extra?.shellExecutionCwd ?? ctx.cwd,
      additionalDirectories: ctx.additionalDirectories,
    })
  )
    return result('dangerous_removal');
  for (const head of normalized) {
    const preset = matchPreset(head, presets);
    if (preset) return result('preset', preset);
  }
  return result('no_match');
}

// 【補足】コマンド名を正規化する: ディレクトリ部分を除去（/usr/bin/git → git）、.exe を除去、小文字化。
// git の場合はさらにサブコマンドより前のグローバルオプション（値付きも含む）を取り除く。
// 例: `/usr/bin/GIT.exe -C repo push --force` → { name: 'git', args: ['push', '--force'] }
// `.at(-1)!` は配列の末尾要素を取り、`!`（非 null アサーション）で undefined でないと宣言している。
function normalizeHead(head: Head): Head {
  const name = head.name
    .split(/[\\/]/)
    .at(-1)!
    .replace(/\.exe$/i, '')
    .toLowerCase();
  if (name !== 'git') return { name, args: head.args };
  let index = 0;
  while (index < head.args.length && head.args[index].startsWith('-')) {
    const option = head.args[index++];
    if (option === '--') break;
    if (GIT_VALUE_OPTIONS.has(option)) index++;
  }
  return { name, args: head.args.slice(index) };
}

// 【補足】プリセット（config-service/features/autoModeReviewPresets.ts の設定）に一致するか調べ、
// 一致したら 'preset.<名前>' 形式のルール ID を返す。git はサブコマンドのトークン列の前方一致で判定する。
function matchPreset(
  { name, args }: Head,
  presets: AutoModeReviewPresets,
): string | undefined {
  if (presets.commands.includes(name)) return 'preset.' + name;
  if (presets.mkfs_variants && name.startsWith('mkfs.')) return 'preset.mkfs';
  if (name === 'git') {
    const subcommand = presets.git_subcommands.find((tokens) =>
      tokens.every((token, index) => token === args[index]),
    );
    if (subcommand) return 'preset.git.' + subcommand.join('.');
  }
  if (presets.find_delete && name === 'find' && hasFindDelete(args))
    return 'preset.find.delete';
  return undefined;
}

// 【補足】find の引数に削除アクション -delete が含まれるかを判定する。
// -exec 等の後ろ（';' か '+' まで）は実行されるコマンドの引数なので読み飛ばし、
// 値を取るオプションは値も読み飛ばす。これで `find -name -delete` のような値を誤検出しない。
function hasFindDelete(args: readonly string[]): boolean {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '-delete') return true;
    if (['-exec', '-execdir', '-ok', '-okdir'].includes(arg)) {
      while (index + 1 < args.length && ![';', '+'].includes(args[++index])) {
        /* command argv （-exec 等が実行するコマンドの引数なので読み飛ばす） */
      }
    } else if (arg === '-fprintf') {
      index += 2;
    } else if (FIND_VALUE_OPTIONS.has(arg) || /^-newer[a-zA-Z]{2}$/.test(arg)) {
      // GNU -depth is a flag; BSD's numeric -depth expression consumes a value.
      // GNU の -depth は値を取らないフラグだが、BSD の数値付き -depth 式は値を 1 つ消費する。
      if (arg !== '-depth' || /^[+-]?\d+$/.test(args[index + 1] ?? '')) index++;
    }
  }
  return false;
}
