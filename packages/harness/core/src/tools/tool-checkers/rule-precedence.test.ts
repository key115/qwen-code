/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: rule-precedence.ts（権限ルールの優先順位を実装するラッパー群）のテスト。
// 権限判定は「ツール自身のチェック（self-check: 入力を解析して allow/ask/deny を返す）」の外側を
// 複数のラッパーで包んで組み立てる（checker-registry.ts の register() 参照）。ここではその各層を検証する:
//   - withToolLevelRules: `Bash` のようなツール単位ルールを適用する層
//       deny ルール → 即 deny（ツールのチェックも実行しない）
//       ask ルール → 記録するが、ツール自身が見つけた deny には負ける
//       allow ルール → 「推薦状」扱い。危険の指摘（safety objection）は消せず、
//                     「誰も何も言っていないだけ」の ask（fillableByAllow）だけを allow で埋める
//   - withHookAsk: PreToolUse フックが ask と言ったら確認に格上げする層
//   - bypass-immune（回避不可）な ask: `rm -rf ~` のような致命的操作はルールやフックでも上書きできない
//   - MCP ツールのルール照合（サーバー単位ワイルドカード、管理者ポリシーの別名など）
//   - withReadProbe: 読み取りプローブ用の「純粋な」チェッカーをラッパーに紐付ける仕組み
// コメント中の "develop parity" は「旧実装（develop ブランチ）と同じ挙動を保つ」という意味【推測】。
import { describe, expect, it, vi } from 'vitest';
import { PermissionModes } from '../../permissions/manager/decision/index.js';
import type {
  PermissionRule,
  PermissionRules,
  ToolCheckContext,
} from '../../permissions/manager/decision/index.js';
import { rulesForToolName } from '../../permissions/manager/decision/index.js';
import {
  alwaysAllowChecker,
  checkToolLevelRules,
  firstRule,
  getReadProbeChecker,
  ruleText,
  withHookAsk,
  withReadProbe,
  withToolLevelRules,
  type HostToolChecker,
  type ToolPermissionResult,
} from './rule-precedence.js';
import { createMcpToolChecker } from './checkers/mcp-checker.js';
import { createEagerMcpToolChecker } from '../../permissions/config-checker-deps.js';
import { createMcpCallToolChecker } from './checkers/mcp-call-checker.js';
import type { ToolPermissionReason } from './checker-reasons.js';

// 【補足】空ルールセットに overrides を上書きするヘルパー。
function rules(overrides: Partial<PermissionRules> = {}): PermissionRules {
  return { allow: {}, deny: {}, ask: {}, ...overrides };
}

function contextFor(
  toolName: string,
  ruleSet: PermissionRules,
): ToolCheckContext<ToolPermissionReason> {
  return {
    mode: PermissionModes.Default,
    rules: ruleSet,
    cwd: '/repo',
    additionalDirectories: [],
    rulesForTool: rulesForToolName(ruleSet, toolName),
    toolUseId: 'tu-1',
  };
}

// 【補足】MCP サーバーの「別名（alias）」の扱い。サーバー enterprise_123 は管理者設定上 'docs' という
// 別名も持つ。正規名 mcp__enterprise_123__search と別名 mcp__docs__search のどちらで書かれたルールも
// 同じツールに適用される。eager（起動時に全ツールを登録する方式）と lazy（mcp_call 経由で呼ぶ方式）の
// 両方のチェッカーで結果が一致することを確認する。
describe('managed MCP permission aliases', () => {
  const canonical = 'mcp__enterprise_123__search';
  const eager = createEagerMcpToolChecker({
    serverName: 'enterprise_123',
    toolName: 'search',
    getPermissionAliases: () => ['enterprise_123', 'docs'],
  });
  const lazy = createMcpCallToolChecker({
    isKnownTool: () => true,
    parseQualifiedName: () => ({
      serverName: 'enterprise_123',
      toolName: 'search',
    }),
    getPermissionAliases: () => ['enterprise_123', 'docs'],
  });
  it.each([
    [{ allow: { userSettings: ['mcp__docs__search'] } }, 'allow'],
    [
      {
        allow: { userSettings: [canonical] },
        deny: { projectSettings: ['mcp__docs__*'] },
      },
      'deny',
    ],
    [
      {
        allow: { userSettings: ['mcp__docs__*'] },
        deny: { projectSettings: [canonical] },
      },
      'deny',
    ],
    [
      {
        allow: { userSettings: [canonical] },
        ask: { projectSettings: ['mcp__docs__search'] },
      },
      'ask',
    ],
    [
      {
        allow: { userSettings: ['mcp__docs__search'] },
        ask: { projectSettings: [canonical] },
      },
      'ask',
    ],
  ] as Array<[Partial<PermissionRules>, 'allow' | 'deny' | 'ask']>)(
    // 【補足】↑ 各ケース: 正規名/別名のどちらに書いた deny・ask も、もう一方の allow より優先される。
    'merges only matched rules in eager and lazy checks: %s',
    async (overrides, kind) => {
      const context = contextFor(canonical, rules(overrides));
      expect((await eager.check({}, context)).kind).toBe(kind);
      expect((await lazy.check({ toolName: canonical }, context)).kind).toBe(
        kind,
      );
    },
  );
  // 【補足】globalRules（管理者が配布する全体ルール）で別名に ask があれば、ユーザーの正規名 allow より優先。
  it('keeps managed alias requirements above local canonical allows', async () => {
    const context = {
      ...contextFor(canonical, rules({ allow: { userSettings: [canonical] } })),
      globalRules: { deny: [], ask: ['mcp__docs__*'] },
    };
    expect((await eager.check({}, context)).kind).toBe('ask');
    expect((await lazy.check({ toolName: canonical }, context)).kind).toBe(
      'ask',
    );
  });
  // 【補足】「今後許可」の提案は正規名でのみ作る（別名でルールを保存させない）。
  it('suggests only canonical grants when neither identity matches', async () => {
    const result = await eager.check({}, contextFor(canonical, rules()));
    expect(result.kind).toBe('ask');
    if (result.kind !== 'ask') throw new Error('Expected an approval request.');
    expect(JSON.stringify(result.suggestions)).toContain(canonical);
    expect(JSON.stringify(result.suggestions)).not.toContain('mcp__docs');
  });
});

// 【補足】ルールを設定ファイルの表記（`Bash` / `Bash(git:*)`）に戻す関数のテスト。メッセージ表示用。
describe('ruleText', () => {
  it('renders tool-level and content-level rules as written', () => {
    const toolLevel: PermissionRule = {
      source: 'userSettings',
      ruleBehavior: 'deny',
      ruleValue: { toolName: 'Bash' },
    };
    const contentLevel: PermissionRule = {
      source: 'userSettings',
      ruleBehavior: 'allow',
      ruleValue: { toolName: 'Bash', ruleContent: 'git:*' },
    };
    expect(ruleText(toolLevel)).toBe('Bash');
    expect(ruleText(contentLevel)).toBe('Bash(git:*)');
  });
});

// 【補足】ソース別（userSettings / localSettings 等）に分かれたルールから最初の 1 件を取り出す関数のテスト。
describe('firstRule', () => {
  it('is undefined for an empty bucket and finds the rule in any source', () => {
    expect(firstRule({})).toBeUndefined();
    const rule: PermissionRule = {
      source: 'localSettings',
      ruleBehavior: 'deny',
      ruleValue: { toolName: 'Bash' },
    };
    expect(firstRule({ localSettings: [rule] })).toBe(rule);
  });
});

// 【補足】ツール単位ルールだけで結論が出るかを判定する関数のテスト。deny > ask の順で結論を返し、
// allow だけでは結論を出さない（undefined: ツール自身の入力チェックに委ねる）。
describe('checkToolLevelRules', () => {
  it('is undefined when no tool-level rule matches', () => {
    const ruleSet = rules({ allow: { userSettings: ['Bash(git:*)'] } });
    expect(
      checkToolLevelRules('Bash', rulesForToolName(ruleSet, 'Bash')),
    ).toBeUndefined();
  });

  it('denies first, and says which rule did it', () => {
    const ruleSet = rules({
      deny: { userSettings: ['Bash'] },
      ask: { userSettings: ['Bash'] },
      allow: { userSettings: ['Bash'] },
    });
    const result = checkToolLevelRules(
      'Bash',
      rulesForToolName(ruleSet, 'Bash'),
    );
    expect(result?.kind).toBe('deny');
    expect(result?.extra?.denialReason?.denialKind).toBe('permission-rule');
    expect(result?.extra?.denialReason?.attribution).toEqual({
      type: 'rule',
      rule: expect.objectContaining({ ruleBehavior: 'deny' }),
    });
  });

  it('asks when ask matches and deny does not', () => {
    const ruleSet = rules({
      ask: { projectSettings: ['Bash'] },
      allow: { userSettings: ['Bash'] },
    });
    const result = checkToolLevelRules(
      'Bash',
      rulesForToolName(ruleSet, 'Bash'),
    );
    expect(result?.kind).toBe('ask');
    if (result?.kind === 'ask') {
      expect(result.reason.message).toContain('Bash');
      expect(result.reason.attribution.type).toBe('rule');
    }
  });

  it('does not settle on an allow rule — the tool still judges its input', () => {
    const ruleSet = rules({ allow: { session: ['Bash'] } });
    expect(
      checkToolLevelRules('Bash', rulesForToolName(ruleSet, 'Bash')),
    ).toBeUndefined();
  });

  // 【補足】`*` はすべてのツールに一致するワイルドカードルール。
  it('honours the wildcard rule', () => {
    const ruleSet = rules({ deny: { policySettings: ['*'] } });
    expect(
      checkToolLevelRules('Bash', rulesForToolName(ruleSet, 'Bash'))?.kind,
    ).toBe('deny');
  });
});

// 【補足】ツール単位ルールの層のテスト。checkerReturning() は固定の結果を返すだけのダミーのツールチェッカー。
// plainAsk は「どのルールにも該当しない」だけの ask（attribution.type 'other'）。
describe('withToolLevelRules', () => {
  const allowRule = rules({ allow: { userSettings: ['Bash'] } });

  const plainAsk: ToolPermissionResult = {
    kind: 'ask',
    reason: {
      message: 'Allow?',
      attribution: { type: 'other', reason: 'no rule covers this command' },
    },
  };

  function checkerReturning(result: ToolPermissionResult) {
    return { check: () => result };
  }

  // 【補足】Auto モード（分類器が自動判断するモード）では、危険な広い allow（ツール単位の `Bash` や
  // 前方一致 `Bash(python:*)`）を取り除いたルールセットを内側のチェックに渡す。
  // 確認していること:
  //   1. allow には完全一致の 'Bash(npm test)' だけが残る
  //   2. rules と rulesForTool が同じフィルタ済みルールから作られている（不整合が無い）
  //   3. deny / ask は同じオブジェクトのまま（変更していない）
  //   4. 呼び出し元の ctx 自体は書き換えない（新しいオブジェクトを作る）
  it('passes one filtered rule set to tool-level and content-level checks in Auto', async () => {
    const ruleSet = rules({
      allow: { session: ['Bash', 'Bash(python:*)', 'Bash(npm test)'] },
      deny: { userSettings: ['Bash(rm:*)'] },
      ask: { userSettings: ['Bash(git push:*)'] },
    });
    const ctx = { ...contextFor('Bash', ruleSet), mode: PermissionModes.Auto };
    const check = vi.fn<HostToolChecker['check']>(() => ({
      ...plainAsk,
      extra: { fillableByAllow: true },
    }));
    const result = await withToolLevelRules('Bash', { check }).check({}, ctx);
    const filtered = check.mock.calls[0]![1];

    expect(result.kind).toBe('ask');
    expect(filtered.rules.allow.session).toEqual(['Bash(npm test)']);
    expect(firstRule(filtered.rulesForTool.toolLevel.allow)).toBeUndefined();
    expect(filtered.rulesForTool).toEqual(
      rulesForToolName(filtered.rules, 'Bash'),
    );
    expect(filtered.rules.deny).toBe(ruleSet.deny);
    expect(filtered.rules.ask).toBe(ruleSet.ask);
    expect(ctx.rules).toBe(ruleSet);
    expect(
      firstRule(ctx.rulesForTool.toolLevel.allow)?.ruleValue.toolName,
    ).toBe('Bash');
  });

  // 【補足】Auto モードでフックが allow と言っても、危険の指摘（safetyCheck の ask）は消えない。
  it('does not let a hook approval erase a safety objection in Auto', async () => {
    const objection: ToolPermissionResult = {
      kind: 'ask',
      reason: {
        message: 'Dangerous command.',
        attribution: { type: 'safetyCheck', reason: 'unsafe command' },
      },
    };
    const ctx = {
      ...contextFor('Bash', allowRule),
      mode: PermissionModes.Auto,
      preToolUseHookVerdict: { behavior: 'allow' as const },
    };
    expect(
      await withToolLevelRules('Bash', checkerReturning(objection)).check(
        {},
        ctx,
      ),
    ).toBe(objection);
  });

  // 【補足】取り除く危険な allow が無ければ、ctx をコピーせず同じオブジェクトのまま渡す（toBe で同一性を確認）。
  it('preserves the check context when Auto has no dangerous grant', async () => {
    const ctx = {
      ...contextFor('Bash', rules({ allow: { session: ['Bash(npm test)'] } })),
      mode: PermissionModes.Auto,
    };
    const check = vi.fn<HostToolChecker['check']>(() => plainAsk);
    await withToolLevelRules('Bash', { check }).check({}, ctx);
    expect(check).toHaveBeenCalledWith({}, ctx);
    expect(check.mock.calls[0]?.[1]).toBe(ctx);
  });

  it("never lets an allow rule suppress the tool's own ask", async () => {
    // develop parity: a tool-level allow is a voucher only — collection
    // （訳）旧実装と同じ挙動: ツール単位の allow は推薦状にすぎない。判定の収集は続き、
    // ツール自身のチェックが出した異議（ask）はそのまま残る。
    // continues and any objection the self-check raises still stands.
    const wrapped = withToolLevelRules('Bash', checkerReturning(plainAsk));
    const result = await wrapped.check({}, contextFor('Bash', allowRule));
    expect(result.kind).toBe('ask');
  });

  // 【補足】classifierApprovable: false の安全チェック ask（rm -rf 等）は allow ルールでも消えない。
  it('does not let an allow rule erase a safety objection', async () => {
    const dangerous: ToolPermissionResult = {
      kind: 'ask',
      reason: {
        message: 'Dangerous command.',
        attribution: {
          type: 'safetyCheck',
          reason: 'rm -rf',
          classifierApprovable: false,
        },
      },
    };
    const wrapped = withToolLevelRules('Bash', checkerReturning(dangerous));
    const result = await wrapped.check({}, contextFor('Bash', allowRule));
    expect(result.kind).toBe('ask');
  });

  it("does not let an allow rule override the tool's own deny", async () => {
    // `allow: ["Bash"]` grants the tool, not every command: a content-level deny
    // （訳）`allow: ["Bash"]` はツールを許可するのであって全コマンドを許可するのではない。
    // Bash(rm:*) のような引数レベルの deny はツール自身のチェックで見つかり、そちらが勝つ。
    // like Bash(rm:*) is found by the tool's own check and still wins.
    const denied: ToolPermissionResult = {
      kind: 'deny',
      extra: { decisionPoint: 'shell.rule_prefix.deny' },
    };
    const wrapped = withToolLevelRules('Bash', checkerReturning(denied));
    const result = await wrapped.check({}, contextFor('Bash', allowRule));
    expect(result.kind).toBe('deny');
  });

  // 【補足】ツール単位の deny は即決。ツールのチェック（ranTool）は呼ばれない（無駄な解析や副作用を避ける）。
  it('settles on a deny rule without running the tool check', async () => {
    const ranTool = vi.fn(() => plainAsk);
    const wrapped = withToolLevelRules('Bash', { check: ranTool });
    const ruleSet = rules({ deny: { userSettings: ['Bash'] } });
    const result = await wrapped.check({}, contextFor('Bash', ruleSet));
    expect(result.kind).toBe('deny');
    expect(ranTool).not.toHaveBeenCalled();
  });

  it('does not let a tool-level ask stop a content-level deny', async () => {
    // develop parity: an ask is recorded but collection continues, so a deny
    // （訳）旧実装と同じ挙動: ask は記録されるが収集は続くので、ツール自身のチェックが見つけた deny
    // （例: Bash(rm:*)）がそれより優先される。
    // the self-check finds (e.g. Bash(rm:*)) still outranks it.
    const denied: ToolPermissionResult = {
      kind: 'deny',
      extra: { decisionPoint: 'shell.rule_prefix.deny' },
    };
    const ranTool = vi.fn(() => denied);
    const wrapped = withToolLevelRules('Bash', { check: ranTool });
    const ruleSet = rules({ ask: { userSettings: ['Bash'] } });
    const result = await wrapped.check({}, contextFor('Bash', ruleSet));
    expect(result.kind).toBe('deny');
    expect(ranTool).toHaveBeenCalledTimes(1);
  });

  it('shows the rule ask when both the rule and the self-check ask', async () => {
    // （訳）旧パイプラインと同じく、先に記録された ask（ルール由来）が表示される。
    // First ask wins, as in the develop pipeline.
    const wrapped = withToolLevelRules('Bash', checkerReturning(plainAsk));
    const ruleSet = rules({ ask: { userSettings: ['Bash'] } });
    const result = await wrapped.check({}, contextFor('Bash', ruleSet));
    expect(result.kind).toBe('ask');
    if (result.kind === 'ask') {
      expect(result.reason.attribution).toMatchObject({ type: 'rule' });
    }
  });

  it('shows the rule ask even when the self-check allows', async () => {
    // develop parity: `ask: ["Read"]` prompts every Read — a self-check that
    // （訳）旧実装と同じ挙動: `ask: ["Read"]` なら毎回の Read で確認する。ツールのチェックが allow を
    // 返しても、それはユーザーのルールを覆す「異議」ではない。
    // merely allows is not an objection that may overrule the user's rule.
    const allowed: ToolPermissionResult = {
      kind: 'allow',
      extra: { decisionPoint: 'fs_read.working_dir.allow' },
    };
    const wrapped = withToolLevelRules('Read', checkerReturning(allowed));
    const ruleSet = rules({ ask: { userSettings: ['Read'] } });
    const result = await wrapped.check({}, contextFor('Read', ruleSet));
    expect(result.kind).toBe('ask');
    if (result.kind === 'ask') {
      expect(result.reason.attribution).toMatchObject({ type: 'rule' });
    }
  });

  // 【補足】推薦する allow ルールが無ければ ask はそのまま。
  it('leaves an ask alone when no allow rule vouches', async () => {
    const wrapped = withToolLevelRules('Bash', checkerReturning(plainAsk));
    const result = await wrapped.check({}, contextFor('Bash', rules()));
    expect(result.kind).toBe('ask');
  });
});

// 【補足】MCP（Model Context Protocol: 外部サーバーが提供するツール）用チェッカーのテスト。
// MCP ツールの名前は `mcp__<サーバー名>__<ツール名>` 形式で、`mcp__files__*` はサーバー単位、
// `mcp__*` は全 MCP ツールに一致するワイルドカード。
describe('MCP checks', () => {
  const checker = createMcpToolChecker({
    serverName: 'files',
    toolName: 'read',
  });

  // 【補足】ルールが無ければ ask。提案は「このツールを許可」と「このサーバーの全ツールを許可」の 2 つ。
  it('asks with a per-tool and a per-server suggestion when no rule applies', async () => {
    const result = await checker.check(
      {},
      contextFor('mcp__files__read', rules()),
    );
    expect(result.kind).toBe('ask');
    if (result.kind === 'ask') {
      expect(result.reason.message).toBe('Allow MCP tool files/read?');
      expect(result.suggestions).toEqual([
        expect.objectContaining({
          type: 'addRules',
          behavior: 'allow',
          rules: [{ toolName: 'mcp__files__read' }],
        }),
        expect.objectContaining({
          rules: [{ toolName: 'mcp__files__*' }],
        }),
      ]);
    }
  });

  it('allows via an exact rule', async () => {
    const ruleSet = rules({ allow: { userSettings: ['mcp__files__read'] } });
    const result = await checker.check(
      {},
      contextFor('mcp__files__read', ruleSet),
    );
    expect(result.kind).toBe('allow');
  });

  it('allows via a server wildcard', async () => {
    const ruleSet = rules({ allow: { userSettings: ['mcp__files__*'] } });
    const result = await checker.check(
      {},
      contextFor('mcp__files__read', ruleSet),
    );
    expect(result.kind).toBe('allow');
  });

  it('denies via the global MCP wildcard, outranking an exact allow', async () => {
    const ruleSet = rules({
      deny: { policySettings: ['mcp__*'] },
      allow: { userSettings: ['mcp__files__read'] },
    });
    const result = await checker.check(
      {},
      contextFor('mcp__files__read', ruleSet),
    );
    expect(result.kind).toBe('deny');
  });

  it('judges under the qualified name even when called as another tool', async () => {
    // The lazy dispatcher is invoked as `mcp_call`, so filtering by the request's
    // （訳）遅延ディスパッチャーは `mcp_call` という名前で呼ばれるため、リクエストのツール名でルールを
    // 絞り込むと `mcp__*` のルールがすべて見えなくなってしまう。だから修飾名（mcp__files__read）で判定する。
    // tool name would hide every `mcp__*` rule.
    const ruleSet = rules({ deny: { userSettings: ['mcp__files__*'] } });
    const result = await checker.check({}, contextFor('mcp_call', ruleSet));
    expect(result.kind).toBe('deny');
  });
});

// 【補足】常に allow を返すチェッカー（セッション内で完結するツール向け）のテスト。
// decisionPoint の既定値と指定値、そしてレジストリ同様にルール層で包めば deny ルールが効くことを確認。
describe('alwaysAllowChecker', () => {
  it('marks the default allow with the generic decision point', async () => {
    const result = await alwaysAllowChecker('WriteTodos').check(
      {},
      contextFor('WriteTodos', rules()),
    );
    expect(result.kind).toBe('allow');
    if (result.kind === 'allow') {
      expect(result.extra?.decisionPoint).toBe('no_check.default.allow');
    }
  });

  it('stamps a tool-specific decision point when given one', async () => {
    const result = await alwaysAllowChecker(
      'BashOutput',
      'bash_pty.output.allow',
    ).check({}, contextFor('BashOutput', rules()));
    expect(result.kind).toBe('allow');
    if (result.kind === 'allow') {
      expect(result.extra?.decisionPoint).toBe('bash_pty.output.allow');
    }
  });

  it('still lets a tool-level deny rule win', async () => {
    const ruleSet = rules({ deny: { userSettings: ['WriteTodos'] } });
    const result = await alwaysAllowChecker('WriteTodos').check(
      {},
      contextFor('WriteTodos', ruleSet),
    );
    expect(result.kind).toBe('deny');
  });
});

// 【補足】遅延 MCP のディスパッチャー（mcp_call）のチェッカー。入力の toolName で対象を解決する。
// ツール名が無い、または接続中のどのサーバーにも無いツール名なら deny（存在しないツールを呼ばせない）。
describe('MCP dispatcher check', () => {
  const dispatcher = createMcpCallToolChecker({
    isKnownTool: (name: string) => name === 'mcp__files__read',
    parseQualifiedName: (name: string) =>
      name === 'mcp__files__read'
        ? { serverName: 'files', toolName: 'read' }
        : {},
  });

  it('resolves the target named in the input', async () => {
    const ruleSet = rules({ allow: { userSettings: ['mcp__files__read'] } });
    const result = await dispatcher.check(
      { toolName: 'mcp__files__read' },
      contextFor('mcp_call', ruleSet),
    );
    expect(result.kind).toBe('allow');
  });

  it('refuses a call that names no tool', async () => {
    const result = await dispatcher.check({}, contextFor('mcp_call', rules()));
    expect(result.kind).toBe('deny');
    expect(result.extra?.decisionPoint).toBe('mcp.no_identity.deny');
  });

  it('refuses a tool no connected server offers', async () => {
    const result = await dispatcher.check(
      { toolName: 'mcp__files__write' },
      contextFor('mcp_call', rules()),
    );
    expect(result.kind).toBe('deny');
    expect(result.extra?.decisionPoint).toBe('mcp.unknown_tool.deny');
  });
});

// 【補足】PreToolUse フック（ツール実行前にユーザー定義スクリプトを走らせる仕組み）が ask を返した場合の層。
// フックの ask はルールやツール自身の ask より優先して表示されるが、deny を ask に弱めることはできない。
describe('withHookAsk', () => {
  function returning(result: ToolPermissionResult): HostToolChecker {
    return { check: () => result };
  }

  const allow: ToolPermissionResult = {
    kind: 'allow',
    extra: { decisionPoint: 'tool.allow' },
  };
  const deny: ToolPermissionResult = {
    kind: 'deny',
    extra: { decisionPoint: 'tool.deny' },
  };
  const plainAsk: ToolPermissionResult = {
    kind: 'ask',
    reason: {
      message: 'Allow?',
      attribution: { type: 'other', reason: 'no rule' },
      decisionPoint: 'tool.ask',
    },
  };

  function ctxWithHookAsk(): ToolCheckContext<ToolPermissionReason> {
    return {
      ...contextFor('Bash', rules()),
      preToolUseHookVerdict: { behavior: 'ask', message: 'Hook says ask' },
    };
  }

  it('demotes a final allow into the hook prompt', async () => {
    const result = await withHookAsk(returning(allow)).check(
      {},
      ctxWithHookAsk(),
    );
    expect(result.kind).toBe('ask');
    if (result.kind === 'ask') {
      expect(result.reason.message).toBe('Hook says ask');
      expect(result.reason.attribution).toEqual({
        type: 'hook',
        hookName: 'PreToolUse',
      });
      expect(result.reason.decisionPoint).toBe('hook.pre_tool_use.ask');
    }
  });

  it('cannot turn a deny into a question', async () => {
    const result = await withHookAsk(returning(deny)).check(
      {},
      ctxWithHookAsk(),
    );
    expect(result).toEqual(deny);
  });

  // 【補足】ツール自身の ask があっても、表示されるのはフックの ask（decisionPoint: hook.pre_tool_use.ask）。
  it('makes the hook ask the standing ask over an existing checker ask', async () => {
    // develop parity: the hook verdict is recorded first, so its ask is the
    // （訳）旧実装と同じ挙動: フックの判定が先に記録されるので、その ask が表示される。
    // その後、モード層が他の ask と同様に処理する（Yolo なら許可、DontAsk なら拒否など）。
    // one shown; the mode layer then resolves it like any other ask.
    const result = await withHookAsk(returning(plainAsk)).check(
      {},
      ctxWithHookAsk(),
    );
    expect(result.kind).toBe('ask');
    if (result.kind === 'ask') {
      expect(result.reason.decisionPoint).toBe('hook.pre_tool_use.ask');
    }
  });

  // 【補足】フックが ask 以外（allow 等）なら、この層は何もしない（結果を素通しする）。
  it('stays inert when the hook said something else', async () => {
    const ctx = {
      ...contextFor('Bash', rules()),
      preToolUseHookVerdict: { behavior: 'allow' as const },
    };
    const result = await withHookAsk(returning(allow)).check({}, ctx);
    expect(result).toEqual(allow);
  });
});

// 【補足】回避不可（bypassImmune: true）の ask のテスト。`rm -rf ~` のような致命的な削除は、
// ask ルールで置き換えても（attribution が失われ Yolo モードで許可されてしまう）、allow ルールでも、
// フックの ask でも上書きされず、元の結果オブジェクトがそのまま返る（toBe で同一性を確認）。
// ただし deny ルールだけは「より安全な結論」なので優先される。
describe('bypass-immune asks and the rule wrappers', () => {
  const catastrophic: ToolPermissionResult = {
    kind: 'ask',
    reason: {
      message: "Dangerous rm operation detected: '~'",
      attribution: {
        type: 'safetyCheck',
        reason: 'Dangerous rm operation on critical path: ~',
        safetyCheckKind: 'dangerousRemoval',
        bypassImmune: true,
      },
      decisionPoint: 'shell.dangerous_removal.ask',
    },
    suggestions: [],
  };
  const returning = (result: ToolPermissionResult): HostToolChecker => ({
    check: () => result,
  });

  it('a tool-level ask rule does not replace the catastrophic ask', async () => {
    const ctx = contextFor('Bash', rules({ ask: { userSettings: ['Bash'] } }));
    const result = await withToolLevelRules(
      'Bash',
      returning(catastrophic),
    ).check({ command: 'rm -rf ~' }, ctx);
    expect(result).toBe(catastrophic);
  });

  it('a tool-level allow rule does not fill the catastrophic ask', async () => {
    const ctx = contextFor(
      'Bash',
      rules({ allow: { userSettings: ['Bash'] } }),
    );
    const result = await withToolLevelRules(
      'Bash',
      returning(catastrophic),
    ).check({ command: 'rm -rf ~' }, ctx);
    expect(result).toBe(catastrophic);
  });

  it('a PreToolUse hook ask does not replace the catastrophic ask', async () => {
    const ctx: ToolCheckContext<ToolPermissionReason> = {
      ...contextFor('Bash', rules()),
      preToolUseHookVerdict: { behavior: 'ask', message: 'Hook says ask' },
    };
    const result = await withHookAsk(returning(catastrophic)).check(
      { command: 'rm -rf ~' },
      ctx,
    );
    expect(result).toBe(catastrophic);
  });

  it('a deny rule still wins over it', async () => {
    const ctx = contextFor('Bash', rules({ deny: { userSettings: ['Bash'] } }));
    const result = await withToolLevelRules(
      'Bash',
      returning(catastrophic),
    ).check({ command: 'rm -rf ~' }, ctx);
    expect(result.kind).toBe('deny');
  });
});

// 【補足】読み取りプローブ（read probe）: フックやログの層を含まない「純粋な」チェッカーを、
// 登録用ラッパーオブジェクト自身にプロパティとして紐付ける仕組みのテスト。
// 別のテーブル（Map）ではなくオブジェクト自体に持たせるので、オブジェクトの同一性が検証の中心になる。
describe('withReadProbe / getReadProbeChecker', () => {
  const allowResult: ToolPermissionResult = {
    kind: 'allow',
    extra: { decisionPoint: 'tool.allow' },
  };
  // （訳）呼ぶたびに新しいオブジェクトを返すので、同一性（identity）こそが検証対象になる。
  // A fresh object each call, so identity is the thing under test.
  const stub = (): HostToolChecker => ({ check: () => allowResult });

  it('attaches the pure variant to the wrapper itself', () => {
    const pure = stub();
    const wrapped = withReadProbe(stub(), pure);

    expect(getReadProbeChecker(wrapped)).toBe(pure);
  });

  it('hands the wrapper back so the caller can register it as-is', () => {
    const outer = stub();

    expect(withReadProbe(outer, stub())).toBe(outer);
  });

  it('finds nothing on a checker that was never wrapped', () => {
    expect(getReadProbeChecker(stub())).toBeUndefined();
    expect(getReadProbeChecker(undefined)).toBeUndefined();
  });

  it('keeps two wrappers apart, so a probe cannot cross checker maps', () => {
    const pureA = stub();
    const pureB = stub();
    const wrappedA = withReadProbe(stub(), pureA);
    const wrappedB = withReadProbe(stub(), pureB);

    expect(getReadProbeChecker(wrappedA)).toBe(pureA);
    expect(getReadProbeChecker(wrappedB)).toBe(pureB);
  });
});
