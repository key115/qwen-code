/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Tool-level rule precedence, shared by every tool check.
 *
 * A tool-level rule is one written without parentheses — `Bash`, `Read`,
 * `mcp__server__*` — so it governs the whole tool regardless of arguments. It is
 * therefore answerable before a check looks at its input at all, and the answer
 * is the same for every tool: deny wins, then ask, then allow.
 *
 * Content-level rules (`Bash(git:*)`, `Read(//docs/**)`) are not decided here:
 * only the tool knows whether its input matches a rule's content.
 *
 * 日本語
 * ツールレベルのルールの優先順位。すべてのツールチェックで共有する。
 *
 * ツールレベルのルールとは括弧なしで書かれたもの（`Bash`、`Read`、`mcp__server__*`）で、
 * 引数に関係なくツール全体を支配する。そのため入力を見る前に答えが出せ、その答え方は全ツール共通:
 * deny が最優先、次に ask、最後に allow。
 *
 * コンテンツレベルのルール（`Bash(git:*)`、`Read(//docs/**)`）はここでは判定しない。
 * 入力がルールの中身に一致するかを知っているのはそのツール自身だけだから。
 */

import type {
  PermissionBehavior,
  PermissionRule,
  PermissionRulesBySourceForTool,
  RulesForTool,
  ToolCheckResult,
  ToolCheckContext,
  PermissionMode,
} from '../../permissions/manager/decision/index.js';
import {
  PermissionModes,
  rulesForToolName,
  permissionRuleValueFromString,
  toolNameMatchesRule,
} from '../../permissions/manager/decision/index.js';
import { filterDangerousAllowRules } from '../../permissions/permission-modes/auto/dangerous-rules.js';
import type { PermissionPolicySnapshot } from '../../permissions/manager/policy.js';
import type {
  PermissionUpdate,
  ToolPermissionExtra,
  ToolPermissionReason,
} from './checker-reasons.js';

// 【補足】このファイルの役割: 全ツールチェッカーが共通で使う「ルール優先順位」の部品集。
// 1. 型: ToolPermissionResult（チェック結果 allow/ask/deny）と HostToolChecker（チェッカーの形）
// 2. 組織管理ルール（managed rule、PermissionPolicySnapshot['rules']）の適用:
//    checkManagedToolRules / checkManagedContentRules / applyManagedRuleResult
// 3. ユーザールールの適用: checkToolLevelRules / checkContentRules / findContentRule
// 4. デコレータ（チェッカーを包んで優先順位を足す）: withToolLevelRules / withHookAsk / withReadProbe
// 5. 定型チェッカー: alwaysAllowChecker / alwaysAskChecker / askWithSelfAllowChecker
// checker-registry.ts の register() が「withReadProbe(withCheckLog(withHookAsk(withToolLevelRules(本体))))」
// の順に包んでメインのチェック表を作る。各 checkers/*.ts は 3・5 の関数を使って自分の判定を組む。
//
// 用語: 「ask」=ユーザーに確認を求める判定。「gap-shaped ask（すき間型 ask）」=誰も反対していないが
// 誰も許可もしていないための ask で、allow ルールで埋められる。「finding（指摘）」=安全チェックや
// ask ルールによる積極的な異議で、allow ルールでは消せない。

/** What every tool check in this host returns. （このホストのツールチェックが返す結果の型） */
// 【補足】ToolCheckResult<TReason, TExtra, TSuggestion> にホストの具体型を差し込んだ別名。
// kind が 'allow' | 'ask' | 'deny' のユニオン型で、ask なら reason、deny なら extra.denialReason を持つ。
export type ToolPermissionResult = ToolCheckResult<
  ToolPermissionReason,
  ToolPermissionExtra,
  PermissionUpdate
>;

/** Keep a path finding that Auto must review ahead of an ordinary path ask. （Auto モードが必ずレビューすべきパスの指摘を、普通のパス ask より優先して残す） */
// 【補足】複数のパスについて ask が出たとき、どれを代表として返すかを選ぶ。current（これまでの代表）と
// next を autoPathAskPriority() で比べ、優先度が高い方を返す。shell-permissions/shellPermissions.ts など
// コマンド中の複数パスを調べる処理から呼ばれる。
// Extract<T, U> は「ユニオン型 T のうち U に当てはまるものだけ」を取り出すユーティリティ型
// （ここでは kind: 'ask' の結果だけ）。
export function preferAutoPathAsk(
  current: Extract<ToolPermissionResult, { kind: 'ask' }> | undefined,
  next: Extract<ToolPermissionResult, { kind: 'ask' }>,
): Extract<ToolPermissionResult, { kind: 'ask' }> {
  return !current || autoPathAskPriority(next) > autoPathAskPriority(current)
    ? next
    : current;
}

// 【補足】ask の優先度: 3=interaction / managedRule（人の回答が必須）、2=ルール・フックの ask、
// 1=保護パス（protectedPath）の安全チェック、0=それ以外（通常のワークスペース外 ask 等）。
export function autoPathAskPriority(
  ask: Extract<ToolPermissionResult, { kind: 'ask' }>,
): number {
  const attribution = ask.reason.attribution;
  if (attribution.type === 'interaction' || attribution.type === 'managedRule')
    return 3;
  if (attribution.type === 'rule' || attribution.type === 'hook') return 2;
  return attribution.type === 'safetyCheck' &&
    attribution.safetyCheckKind === 'protectedPath'
    ? 1
    : 0;
}

/** Matching projection of the current read-only ManagedPolicy constraints. （現在の読み取り専用 ManagedPolicy 制約を照合用に写したもの） */
// 【補足】コンポーネントの ToolCheckContext に、組織管理ポリシーのルール（globalRules）を足した
// ホスト用のコンテキスト型。各チェッカーの check() の第 2 引数として渡される。
export interface HostToolCheckContext
  extends ToolCheckContext<ToolPermissionReason> {
  readonly globalRules?: PermissionPolicySnapshot['rules'];
}

/** What every tool check in this host is. （このホストのツールチェッカーの形） */
// 【補足】Java のインターフェースと同じく check() を 1 つ持つ。戻り値は同期値でも Promise でもよい
// （`T | Promise<T>`）。呼び出し側は常に await するので、どちらで返しても動く。
export interface HostToolChecker {
  check(
    input: Record<string, unknown>,
    ctx: HostToolCheckContext,
  ): ToolPermissionResult | Promise<ToolPermissionResult>;
}

/** A managed ask is a requirement for this invocation, never a reusable grant. （管理ルールの ask はこの呼び出しに対する要求であり、再利用できる許可にはならない） */
export function isManagedAsk(
  result: ToolCheckResult<ToolPermissionReason>,
): boolean {
  return (
    result.kind === 'ask' && result.reason.attribution.type === 'managedRule'
  );
}

/** Bare tool rules only. Each tool retains ownership of content matching. （括弧なしのツールルールだけを見る。中身の照合は各ツールの責任のまま） */
export function checkManagedToolRules(
  toolName: string,
  rules: PermissionPolicySnapshot['rules'],
): ToolPermissionResult | undefined {
  return checkManagedRules(toolName, rules, (content) => content === undefined);
}

/** Reuse a tool's existing syntax matcher for managed content rules. （管理ルールのコンテンツ照合に、ツール既存の構文マッチャーを再利用する） */
export function checkManagedContentRules(
  toolName: string,
  rules: PermissionPolicySnapshot['rules'],
  matches: (content: string) => boolean,
): ToolPermissionResult | undefined {
  return checkManagedRules(
    toolName,
    rules,
    (content) => content !== undefined && matches(content),
  );
}

// 【補足】管理ルール照合の共通処理。deny → ask の順にルール文字列を走査し、ツール名と中身の
// 両方が一致した最初のルールで結果を作って返す（allow は管理ルールでは扱わない）。
// decisionPoint は `managed.<tool|content>.<deny|ask>` の形になる。一致なしなら undefined。
function checkManagedRules(
  toolName: string,
  rules: PermissionPolicySnapshot['rules'],
  matches: (content: string | undefined) => boolean,
): ToolPermissionResult | undefined {
  for (const behavior of ['deny', 'ask'] as const) {
    for (const text of rules?.[behavior] ?? []) {
      const value = permissionRuleValueFromString(text);
      if (
        !toolNameMatchesRule(toolName, value.toolName) ||
        !matches(value.ruleContent)
      )
        continue;
      const reason: ToolPermissionReason = {
        message:
          behavior === 'deny'
            ? `Rule ${text} denies ${toolName}.`
            : `Rule ${text} requires your approval for this use of ${toolName}.`,
        attribution: { type: 'managedRule' },
        denialKind: 'permission-rule',
        decisionPoint: `managed.${value.ruleContent === undefined ? 'tool' : 'content'}.${behavior}`,
      };
      return behavior === 'deny'
        ? {
            kind: 'deny',
            extra: {
              denialReason: reason,
              decisionPoint: reason.decisionPoint,
            },
          }
        : { kind: 'ask', reason };
    }
  }
  return undefined;
}

/** Any refusal wins; managed confirmation outranks local allows and asks. （どんな拒否も最優先。管理ルールの確認要求はローカルの allow や ask より強い） */
// 【補足】ツール自身の結果 result に管理ルールの結果 managed を合成する。手順:
// 1. result が deny か managed がなければ result をそのまま返す
// 2. managed が ask で DontAsk モード（確認を出さない）なら deny に変える
// 3. result 自体が管理 ask ならそれを返す
// 4. managed が ask なら managed を返す。ただしツールの extra（安全な表示用入力や警告）は引き継ぎ、
//    result が bypass 免疫の ask なら両方のメッセージを連結して致命的な警告を消さない
// 5. それ以外（managed が deny）は managed を返す
// <TExtra, TSuggestion> はジェネリクス。呼び出し元ごとに異なる extra/提案の型を受け付ける。
export function applyManagedRuleResult<TExtra, TSuggestion>(
  result: ToolCheckResult<ToolPermissionReason, TExtra, TSuggestion>,
  managed: ToolPermissionResult | undefined,
  mode: PermissionMode,
): ToolCheckResult<
  ToolPermissionReason,
  TExtra | ToolPermissionExtra,
  TSuggestion | PermissionUpdate
> {
  if (result.kind === 'deny' || !managed) return result;
  if (managed.kind === 'ask' && mode === PermissionModes.DontAsk) {
    return {
      kind: 'deny',
      extra: {
        denialReason: managed.reason,
        decisionPoint: 'managed.dont_ask.deny',
      },
    };
  }
  if (isManagedAsk(result)) return result;
  if (managed.kind === 'ask') {
    return {
      ...managed,
      // Preserve safe prompt projections and warnings from the tool itself.
      // ツール自身が用意した安全なプロンプト表示用データや警告は保持する。
      ...(result.extra === undefined ? {} : { extra: result.extra }),
      reason:
        result.kind === 'ask' && isBypassImmune(result)
          ? {
              ...managed.reason,
              message: `${result.reason.message}\n${managed.reason.message}`,
            }
          : managed.reason,
    };
  }
  return managed;
}

/** The first rule in any source of this bucket, or undefined. （このバケット内のどれかのソースにある最初のルール。なければ undefined） */
// 【補足】bucket はルールの出所（userSettings / projectSettings 等）ごとにルール配列を持つオブジェクト。
export function firstRule(
  bucket: PermissionRulesBySourceForTool,
): PermissionRule | undefined {
  for (const rules of Object.values(bucket)) {
    if (rules && rules.length > 0) {
      return rules[0];
    }
  }
  return undefined;
}

/** A rule as written, for citing in prompt copy: `Bash` or `Bash(git:*)`. （プロンプト文言で引用するための、書かれたままのルール表記） */
export function ruleText(rule: PermissionRule): string {
  const { toolName, ruleContent } = rule.ruleValue;
  return ruleContent === undefined ? toolName : `${toolName}(${ruleContent})`;
}

/** Refuse the call, attributing it to a rule. （呼び出しを拒否し、その原因をルールに帰属させる） */
export function denyByRule(
  toolName: string,
  rule: PermissionRule,
): ToolPermissionResult {
  return {
    kind: 'deny',
    extra: {
      denialReason: {
        message: `Permission to use ${toolName} has been denied by rule ${ruleText(rule)}.`,
        attribution: { type: 'rule', rule },
        denialKind: 'permission-rule',
      },
    },
  };
}

/** Ask about the call, attributing the requirement to a rule. （呼び出しについて確認を求め、その要求をルールに帰属させる） */
export function askByRule(
  toolName: string,
  rule: PermissionRule,
): ToolPermissionResult {
  return {
    kind: 'ask',
    reason: {
      message: `${toolName} requires approval by rule ${ruleText(rule)}.`,
      attribution: { type: 'rule', rule },
    },
  };
}

/**
 * Apply the tool-level deny and ask rules, which settle a call before the tool
 * looks at its input at all. Returns `undefined` when neither matched — an allow
 * rule is deliberately not handled here; see {@link withToolLevelRules}.
 *
 * 日本語
 * ツールレベルの deny / ask ルールを適用する。これらはツールが入力を見る前に呼び出しの結論を出す。
 * どちらも一致しなければ `undefined` を返す。allow ルールはあえてここでは扱わない
 * （{@link withToolLevelRules} を参照）。
 *
 * 【補足】allow を扱わないのは、allow が「他の指摘を消してよい」わけではないため。allow の扱いは
 * ツール本体の結果を見たうえで withToolLevelRules() が決める。
 */
export function checkToolLevelRules(
  toolName: string,
  rulesForTool: RulesForTool,
): ToolPermissionResult | undefined {
  const deny = firstRule(rulesForTool.toolLevel.deny);
  if (deny) {
    return denyByRule(toolName, deny);
  }

  const ask = firstRule(rulesForTool.toolLevel.ask);
  if (ask) {
    return askByRule(toolName, ask);
  }

  return undefined;
}

/**
 * Whether an ask states an objection rather than an absent permission.
 *
 * The distinction is what a bare allow rule may and may not override: "nobody
 * has said anything about this call" is a gap an allow rule fills, while "this
 * path is dangerous", "this is outside the workspace" and "a rule says ask" are
 * findings it must not erase.
 *
 * 日本語
 * その ask が「許可がない」ではなく「異議（objection）」を述べているか。
 *
 * この区別は、括弧なしの allow ルールで上書きしてよいかどうかを分ける。「この呼び出しについて
 * 誰も何も言っていない」はすき間であり allow ルールで埋められるが、「このパスは危険」「ワークスペース外」
 * 「ルールが ask と言っている」は消してはならない指摘である。
 *
 * 【補足】blockedPath がある（ワークスペース境界の ask）、safetyCheck / interaction 帰属、
 * または ask ルール由来なら true。
 */
export function isSafetyObjection(
  ask: Extract<ToolPermissionResult, { kind: 'ask' }>,
): boolean {
  const { attribution, blockedPath } = ask.reason;
  if (blockedPath) {
    return true;
  }
  if (
    attribution.type === 'safetyCheck' ||
    attribution.type === 'interaction'
  ) {
    return true;
  }
  return attribution.type === 'rule' && attribution.rule.ruleBehavior === 'ask';
}

/**
 * Whether an ask is one nothing in the pipeline may replace: not a rule ask,
 * not a hook ask, and not the Yolo allow. The check says so in its attribution
 * (`bypassImmune`), and only the catastrophic-removal check does.
 *
 * 日本語
 * パイプライン中の何ものも置き換えてはならない ask か。ルール ask でも、フック ask でも、
 * Yolo モードの allow でも置き換えられない。チェックはそれを attribution の `bypassImmune` で表明し、
 * それを立てるのは致命的な削除（catastrophic removal、例: `rm -rf ~`）を検出するチェックだけ。
 */
export function isBypassImmune(
  result: ToolCheckResult<ToolPermissionReason>,
): boolean {
  if (result.kind !== 'ask') {
    return false;
  }
  const { attribution } = result.reason;
  return (
    attribution.type === 'safetyCheck' && attribution.bypassImmune === true
  );
}

/**
 * A PreToolUse hook's ask takes precedence over rule and self-check asks.
 * The mode layer still resolves it (Yolo skips, DontAsk refuses); only a
 * deny on the merits outranks it.
 *
 * 日本語
 * PreToolUse フック（ツール実行前に走るユーザー定義フック）の ask は、ルールの ask や
 * ツール自身の ask より優先する。それでも最終的にはモード層が処理し（Yolo ならスキップ、
 * DontAsk なら拒否）、これより強いのは中身に基づく deny だけ。
 *
 * 【補足】ctx.preToolUseHookVerdict はフック実行結果（behavior が 'ask' / 'allow' 等）。
 * フックが ask を返し、かつツール結果が deny・管理 ask・bypass 免疫のいずれでもないときだけ、
 * 結果をフック帰属の ask（decisionPoint = 'hook.pre_tool_use.ask'）に差し替える。
 */
export function withHookAsk(checker: HostToolChecker): HostToolChecker {
  return {
    async check(input, ctx) {
      const result = await checker.check(input, ctx);
      const verdict = ctx.preToolUseHookVerdict;
      if (
        verdict?.behavior !== 'ask' ||
        result.kind === 'deny' ||
        isManagedAsk(result)
      ) {
        return result;
      }
      // A catastrophic finding keeps its own attribution: the hook's ask would
      // be resolved by the mode layer like any other ask, and under Yolo that
      // is an allow.
      // 致命的な指摘は自分の帰属のまま残す。フックの ask に置き換えると、モード層が他の ask と同様に
      // 処理してしまい、Yolo モードではそれが allow になってしまうから。
      if (isBypassImmune(result)) {
        return result;
      }
      return {
        kind: 'ask',
        reason: {
          message:
            verdict.message ??
            'A PreToolUse hook requires confirmation before this call.',
          attribution: { type: 'hook', hookName: 'PreToolUse' },
          decisionPoint: 'hook.pre_tool_use.ask',
        },
      };
    },
  };
}

/**
 * Apply tool-level rules in front of a tool's own check.
 *
 * - deny: terminal, evaluated before the tool analyses its input.
 * - ask: recorded but non-terminal; only a content-level deny outranks it.
 *   A self-check allow does not silence the rule ask.
 * - allow: a voucher only; it never erases other findings. It does fill a
 *   gap-shaped ask (`fillableByAllow`) that exists only because nobody
 *   consented or objected.
 *
 * 日本語
 * ツール自身のチェックの手前にツールレベルのルールを適用する。
 *
 * - deny: 終端。ツールが入力を分析する前に評価する。
 * - ask: 記録するが終端ではない。これより強いのはコンテンツレベルの deny だけ。
 *   ツール自身のチェックが allow でも、ルールの ask は消えない。
 * - allow: 保証（voucher）にすぎず、他の指摘を消すことはない。ただし、誰も同意も反対もして
 *   いないためだけに存在するすき間型の ask（`fillableByAllow`）は埋めて許可にする。
 *
 * 【補足】処理の流れ:
 * 1. Auto モードなら危険な allow ルール（例: `Bash` 全許可）を除外したルールに差し替える
 * 2. ユーザーの deny ルール → 管理 deny の順に見て、あれば即 deny
 * 3. ツール本体の check() を実行し、管理ルールの結果を合成（applyManagedRuleResult）
 * 4. 結果が deny / bypass 免疫 / 管理 ask ならそのまま返す
 * 5. 結果が allow なら、ルール ask があればそれを返す。なければ allow（明示許可なら explicitAllow を付与）
 * 6. 結果が ask なら、ルール ask がなく明示許可があり fillableByAllow なら allow に変える。
 *    それ以外はルール ask があればそれを、なければ結果の ask を返す
 * checker-registry.ts の register() と fork-restrictions.ts から呼ばれる。
 */
export function withToolLevelRules(
  toolName: string,
  checker: HostToolChecker,
): HostToolChecker {
  return {
    async check(input, ctx) {
      if (ctx.mode === PermissionModes.Auto) {
        const rules = filterDangerousAllowRules(ctx.rules);
        if (rules !== ctx.rules) {
          // Overlays can grant permissions after Auto's entry-time stripping.
          // Auto モード開始時に危険ルールを取り除いた後でも、オーバーレイ（後から重ねる設定）が
          // 権限を与えることがあるので、チェックのたびに再度フィルタする。
          ctx = {
            ...ctx,
            rules,
            rulesForTool: rulesForToolName(rules, toolName),
          };
        }
      }
      const deny = firstRule(ctx.rulesForTool.toolLevel.deny);
      const managed = checkManagedToolRules(toolName, ctx.globalRules);
      if (deny) {
        // Merged policySettings are still managed rules, not ordinary user rules.
        // マージ済みの policySettings 由来のルールは、通常のユーザールールではなく管理ルールとして扱う
        // （帰属を managedRule にするため、管理側の deny 結果を優先して返す）。
        if (deny.source === 'policySettings' && managed?.kind === 'deny') {
          return managed;
        }
        return denyByRule(toolName, deny);
      }
      if (managed?.kind === 'deny') return managed;
      const ruleAsk = firstRule(ctx.rulesForTool.toolLevel.ask);
      const result = applyManagedRuleResult(
        await checker.check(input, ctx),
        managed,
        ctx.mode,
      );

      // A content-level deny outranks everything the rules said.
      // コンテンツレベルの deny は、ルールが言ったどんなことよりも優先する。
      if (result.kind === 'deny') {
        return result;
      }

      // A catastrophic finding outranks the rule ask too: shown as a rule ask
      // it would lose the attribution that keeps it alive under Yolo.
      // 致命的な指摘はルールの ask よりも優先する。ルール ask として見せると、Yolo モードでも
      // プロンプトを残すための帰属（bypassImmune）が失われてしまうため。
      if (isBypassImmune(result) || isManagedAsk(result)) {
        return result;
      }

      // A hook's approval is for this call, not a reusable broad grant.
      // フックの承認はこの呼び出しに対するもので、使い回せる広い許可ではない。
      // 【補足】そのためフックの allow を「明示許可」とみなすのは Auto モードのときだけに限る。
      const explicitlyAllowed =
        !!firstRule(ctx.rulesForTool.toolLevel.allow) ||
        (ctx.mode === PermissionModes.Auto &&
          ctx.preToolUseHookVerdict?.behavior === 'allow');

      if (result.kind === 'allow') {
        // The rule ask still stands: the user asked to be prompted about this
        // tool, and a self-check that merely allows is not an objection that
        // may overrule them.
        // ルールの ask は有効なまま。ユーザーはこのツールについて確認してほしいと指定しており、
        // ツール自身のチェックが単に allow しただけでは、その指定を覆す理由にならない。
        if (ruleAsk) return askByRule(toolName, ruleAsk);
        return explicitlyAllowed
          ? { ...result, extra: { ...result.extra, explicitAllow: true } }
          : result;
      }

      // A tool-level allow fills the gap-shaped ask (`fillableByAllow`);
      // every other ask is a finding the allow may never erase. An explicit
      // rule ask outranks the gap fill.
      // ツールレベルの allow はすき間型の ask（`fillableByAllow`）を埋める。それ以外の ask は
      // allow で決して消してはならない指摘。明示的なルール ask はすき間埋めより優先する。
      if (!ruleAsk && explicitlyAllowed && result.extra?.fillableByAllow) {
        return {
          kind: 'allow',
          extra: {
            ...result.extra,
            decisionPoint: 'rule.tool_allow.allow',
            explicitAllow: true,
          },
        };
      }

      return ruleAsk ? askByRule(toolName, ruleAsk) : result;
    },
  };
}

/**
 * The first content-level rule of this behaviour whose content the tool accepts.
 * The predicate belongs to the tool: only it knows whether `Skill(review:*)`
 * covers `review-pr`, or whether a URL matches a host rule.
 *
 * 日本語
 * 指定した behavior（deny/ask/allow）のコンテンツレベルルールのうち、ツールが中身を受け入れる
 * 最初のもの。判定関数（predicate）はツール側が持つ。`Skill(review:*)` が `review-pr` を含むか、
 * URL がホストのルールに一致するかを知っているのはそのツールだけだから。
 */
export function findContentRule(
  rulesForTool: RulesForTool,
  behavior: PermissionBehavior,
  matches: (ruleContent: string) => boolean,
): PermissionRule | undefined {
  for (const rules of Object.values(rulesForTool.toolDetailLevel[behavior])) {
    for (const rule of rules ?? []) {
      const content = rule.ruleValue.ruleContent;
      if (content !== undefined && matches(content)) {
        return rule;
      }
    }
  }
  return undefined;
}

/**
 * Any content deny wins, then managed ask, then the existing local ask/allow.
 * Returns `undefined` when nothing matched the tool's content.
 *
 * 日本語
 * コンテンツの deny が最優先、次に管理ルールの ask、その次に既存のローカル ask / allow。
 * ツールの中身に一致するものがなければ `undefined` を返す。
 *
 * 【補足】優先順: 管理 deny → ローカル deny → 管理 ask → ローカル ask → ローカル allow。
 * decisionPoints を渡すと、どの分岐で決まったかを結果に刻む（stampPoint）。
 * 各ツールチェッカー（例: checkers/skill-checker.ts、web-fetch-checker.ts）が、
 * 自分用の matches 関数を渡して呼ぶ。
 */
export function checkContentRules(
  toolName: string,
  context: Pick<HostToolCheckContext, 'rulesForTool' | 'globalRules'>,
  matches: (ruleContent: string) => boolean,
  decisionPoints?: { deny?: string; ask?: string; allow?: string },
): ToolPermissionResult | undefined {
  const { rulesForTool, globalRules } = context;
  const managed = checkManagedContentRules(toolName, globalRules, matches);
  if (managed?.kind === 'deny') return managed;
  const deny = findContentRule(rulesForTool, 'deny', matches);
  if (deny) {
    return stampPoint(denyByRule(toolName, deny), decisionPoints?.deny);
  }
  if (managed) return managed;

  const ask = findContentRule(rulesForTool, 'ask', matches);
  if (ask) {
    return stampPoint(askByRule(toolName, ask), decisionPoints?.ask);
  }

  if (findContentRule(rulesForTool, 'allow', matches)) {
    return stampPoint({ kind: 'allow' }, decisionPoints?.allow);
  }

  return undefined;
}

/** Record which branch produced a verdict, in whichever slot its kind has. （どの分岐が判定を出したかを、kind ごとの格納場所に記録する） */
// 【補足】ask なら reason.decisionPoint に、allow/deny なら extra.decisionPoint に書く。
// deny で denialReason がある場合はそちらにも同じ値を入れる。元のオブジェクトは変更せず、
// スプレッド構文（...）でコピーした新しいオブジェクトを返す。
export function stampPoint(
  result: ToolPermissionResult,
  decisionPoint: string | undefined,
): ToolPermissionResult {
  if (decisionPoint === undefined) {
    return result;
  }
  if (result.kind === 'ask') {
    return { ...result, reason: { ...result.reason, decisionPoint } };
  }
  const denialReason = result.extra?.denialReason;
  return {
    ...result,
    extra: {
      ...result.extra,
      decisionPoint,
      ...(denialReason
        ? { denialReason: { ...denialReason, decisionPoint } }
        : {}),
    },
  };
}

/**
 * A tool with no effect outside the session — reading its own task list, writing
 * a todo. Rules still apply, so a user can deny one; absent a rule it runs.
 * `decisionPoint` lets a tool keep a distinct reporting label for its default
 * allow instead of merging into `no_check.default.allow`.
 *
 * 日本語
 * セッションの外に影響しないツール（自分のタスク一覧を読む、TODO を書くなど）用のチェッカー。
 * ルールは適用されるのでユーザーは deny できるが、ルールがなければそのまま実行される。
 * `decisionPoint` を渡すと、既定の allow を `no_check.default.allow` にまとめず、
 * ツール固有の集計ラベルで報告できる。
 */
export function alwaysAllowChecker(
  toolName: string,
  decisionPoint = 'no_check.default.allow',
): HostToolChecker {
  return {
    check(_input, ctx) {
      const byRule = checkToolLevelRules(toolName, ctx.rulesForTool);
      if (byRule) {
        return byRule;
      }
      return {
        kind: 'allow',
        extra: { decisionPoint },
      };
    },
  };
}

/**
 * A tool whose whole purpose is the prompt: asking the user a question, or
 * leaving plan mode. Nothing is offered to remember — "always allow" would mean
 * "never ask", which would remove the feature — and an allow rule cannot skip
 * it either. Only a deny rule can stop the call.
 *
 * 日本語
 * プロンプト自体が目的のツール（ユーザーへの質問、プランモードの終了など）用のチェッカー。
 * 記憶する選択肢は出さない（「常に許可」は「二度と聞かない」を意味し、機能そのものを消してしまう）。
 * allow ルールでもスキップできず、呼び出しを止められるのは deny ルールだけ。
 *
 * 【補足】ask ルールが一致しても無視して interaction 帰属の ask を返す（どのみち必ず聞くため）。
 */
export function alwaysAskChecker(
  toolName: string,
  message: string,
): HostToolChecker {
  return {
    check(_input, ctx) {
      const byRule = checkToolLevelRules(toolName, ctx.rulesForTool);
      if (byRule && byRule.kind === 'deny') {
        return byRule;
      }
      return {
        kind: 'ask',
        reason: {
          message,
          attribution: {
            type: 'interaction',
            reason: 'the prompt is what this tool does',
          },
          decisionPoint: `${toolName}.interaction.ask`,
        },
      };
    },
  };
}

/**
 * A tool that reaches outside the session but has no finer key than its own
 * name — a web search, an image generation. Asks once, and the prompt offers to
 * allow the tool from then on.
 *
 * 日本語
 * セッションの外に作用するが、自分の名前より細かいキーを持たないツール（Web 検索、画像生成など）
 * 用のチェッカー。一度確認を求め、プロンプトでは以後このツールを許可する選択肢を提案する。
 *
 * 【補足】ルールが一致すればそれに従い、なければ fillableByAllow 付きの ask を返す
 * （ツールレベル allow ルールがあれば withToolLevelRules() がこの ask を allow に変える）。
 * suggestions に「localSettings に allow ルール `<ツール名>` を追加」を入れるので、
 * ユーザーが「常に許可」を選ぶとその設定が保存される。
 * opts.unskippable=true なら interaction 帰属にして、どのモードでもスキップさせない
 * （plan モードへの移行など）。
 */
export function askWithSelfAllowChecker(
  toolName: string,
  message: string,
  decisionPoint: string,
  opts: { unskippable?: boolean } = {},
): HostToolChecker {
  return {
    check(_input, ctx) {
      const byRule = checkToolLevelRules(toolName, ctx.rulesForTool);
      if (byRule) {
        return byRule;
      }
      // unskippable：弹窗本身是用户要看到的行为（如进入 plan 模式），
      // 归入 interaction，任何模式都不能静默跳过。
      // unskippable: ダイアログ自体がユーザーに見せるべき動作（plan モードへの移行など）なので、
      // interaction 帰属にして、どのモードでも黙ってスキップできないようにする。
      const attribution = opts.unskippable
        ? {
            type: 'interaction' as const,
            reason: 'the prompt is what this tool does',
          }
        : { type: 'other' as const, reason: 'no rule covers this tool' };
      return {
        kind: 'ask',
        reason: {
          message,
          attribution,
          decisionPoint,
        },
        // No self-check behind this ask, so a recorded tool-level allow
        // can fill the gap instead of prompting.
        // この ask の背後にツール自身の判定はないので、記録済みのツールレベル allow があれば
        // プロンプトを出さずにすき間を埋めてよい。
        extra: { fillableByAllow: true },
        suggestions: [
          {
            type: 'addRules',
            destination: 'localSettings',
            rules: [{ toolName }],
            behavior: 'allow',
          },
        ],
      };
    },
  };
}

/**
 * A checker with its pure read-probe variant attached.
 *
 * The association rides on the checker object rather than in a side table: the
 * wrapper every caller passes in is freshly composed (each of `withToolLevelRules`,
 * `withHookAsk` and `withCheckLog` returns a new object literal) and is
 * then owned by exactly one manager's checker table, so the object identity is
 * already the right key and a process-wide map buys nothing.
 *
 * 日本語
 * 純粋な読み取りプローブ版（read-probe variant）を付けたチェッカー。
 *
 * 対応関係は別テーブルではなくチェッカーオブジェクト自体に持たせる。呼び出し側が渡すラッパーは
 * 毎回新しく組み立てられたもの（`withToolLevelRules`・`withHookAsk`・`withCheckLog` はどれも
 * 新しいオブジェクトリテラルを返す）で、その後ちょうど 1 つのマネージャーのチェック表が所有する。
 * だからオブジェクトの同一性がそのまま正しいキーになり、プロセス全体のマップを持つ意味はない。
 *
 * 【補足】「読み取りプローブ」はユーザーに確認を出さず、副作用なしに「この Read は許可されるか」
 * だけを調べたい内部処理用の判定。フック ask やログを含まない素のルール適用版（pure）を
 * 本番用チェッカーにぶら下げておき、getReadProbeChecker() で取り出す。
 * permissions/manager/session-permission-manager.ts がプローブ場面で利用する。
 * `HostToolChecker & {...}` は交差型（intersection type）で、両方の性質を併せ持つ型。
 */
type CheckerWithReadProbe = HostToolChecker & {
  readProbeChecker?: HostToolChecker;
};

// 【補足】checker に pure をプロパティとして付けて、同じ checker を返す（引数のオブジェクトを直接変更する）。
export function withReadProbe(
  checker: HostToolChecker,
  pure: HostToolChecker,
): HostToolChecker {
  (checker as CheckerWithReadProbe).readProbeChecker = pure;
  return checker;
}
// 【補足】withReadProbe() で付けたプローブ版を取り出す。付いていなければ undefined。
export function getReadProbeChecker(
  checker: object | undefined,
): HostToolChecker | undefined {
  return (checker as CheckerWithReadProbe | undefined)?.readProbeChecker;
}
