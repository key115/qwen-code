/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: permissions/config-checker-deps.ts のテスト。
// config-checker-deps.ts は、Config（巨大な設定/状態オブジェクト）を権限チェッカー群が必要とする依存（deps）に変換するアダプター。
// ここでは次を検証する:
//   - MCP ツールが「既知か」を、ツールレジストリではなく MCP マネージャーの遅延探索（lazy discovery）索引で答えること
//   - 起動時に全ツールを登録する eager 方式の MCP ツールチェッカーの allow/ask/deny 判定と提案ルール
//   - 検索ツールの作業ディレクトリ（CWD）がセッション/エージェント単位の上書きに従うこと
//   - 中国語など Unicode を含む MCP サーバー名・ツール名でも、権限ルールが eager/lazy 両経路で同じく効くこと
//   - Auto（LLM による自動判定）モードで、登録チェッカー経由と直接分類が同じエージェント単位の状態を共有すること
import { describe, expect, it, vi } from 'vitest';
import { PermissionManager } from './manager/permission-manager.js';
import { LlmAutoJudge } from './permission-modes/auto/auto-judge.js';
import { createEmptyToolLookup } from './permission-modes/auto/classifier.js';
import { createUserMessage } from '../protocol/transcript/conversions.js';
import { AutoClassifier } from './permission-modes/auto/auto-classifier.js';
import {
  PermissionModes,
  rulesForToolName,
  type PermissionRules,
  type ToolCheckContext,
} from './manager/decision/index.js';
import { runWithCwdOverride } from '../utils/Shell.js';
import type { Config } from '../config/config.js';
import {
  createCheckerDepsForConfig,
  createEagerMcpToolChecker,
} from './config-checker-deps.js';
import type { ToolPermissionReason } from '../tools/tool-checkers/checker-reasons.js';
import { buildMcpToolName } from '../mcp/tools/mcp-tool.js';
import { normalizeMcpSegment } from '../mcp/tools/mcp-names.js';
import { createMcpCallToolChecker } from '../tools/tool-checkers/checkers/mcp-call-checker.js';
import { permissionRulesFromStartup } from './settings/startup-rules.js';
import { settingsJsonToRules } from './settings/permissionsLoader.js';

/** The minimum of Config the checker deps read. （チェッカーの依存が読み取る Config の最小限の部分） */
// 【補足】as unknown as Config は、型の合わない最小オブジェクトを Config として扱わせる二段キャスト（テスト用のスタブ）。
// Partial<Config> の overrides で、テストごとに必要なメソッドだけ差し替える。
function makeConfig(overrides: Partial<Config> = {}): Config {
  return {
    permission: { autoClassifier: new AutoClassifier() },
    getSkillManager: () =>
      ({
        isSkillAllowedForMainSession: () => true,
        getSkill: () => undefined,
      }) as never,
    getMcpClientManager: () => undefined,
    getMcpServerPermissionAliases: (name: string) => [name],
    getConversationMessages: () => [],
    getToolRegistry: () =>
      ({
        hasToolEnabled: () => false,
        getTool: () => undefined,
      }) as never,
    ...overrides,
  } as unknown as Config;
}

// 【補足】Default モード・作業ディレクトリ /repo の、ツール判定用コンテキスト（ToolCheckContext）を作るヘルパー。
function contextFor(
  toolName: string,
  rules: PermissionRules,
): ToolCheckContext<ToolPermissionReason> {
  return {
    mode: PermissionModes.Default,
    rules,
    cwd: '/repo',
    additionalDirectories: [],
    rulesForTool: rulesForToolName(rules, toolName),
    toolUseId: 'tu-1',
  };
}

describe('createCheckerDepsForConfig mcpCall.isKnownTool', () => {
  it('answers from the MCP manager lazy discovery index, not the tool registry', () => {
    // Lazy mode unregisters the qualified tools after locking, so the registry
    // answers "unknown" for every tool the dispatcher can dispatch. The
    // manager's lazy discovery index keeps existing regardless of registration,
    // and mirrors the view the dispatcher's execute reads.
    //
    // 日本語
    // lazy（遅延）モードでは、ロック後に修飾名付きの MCP ツールの登録を解除するため、
    // ディスパッチャー（mcp_call）が実行できるツールについても、レジストリは常に「不明」と答えてしまう。
    // 一方 MCP マネージャーの遅延探索索引は登録の有無に関係なく存在し続け、
    // ディスパッチャーの execute が参照するのと同じ情報を映している。
    const config = makeConfig({
      getMcpClientManager: (() => ({
        getLazyDiscoveredMcpToolByQualifiedName: vi.fn((name: string) =>
          name === 'mcp__srv__tool' ? {} : undefined,
        ),
      })) as never,
      getToolRegistry: (() => ({
        hasToolEnabled: vi.fn().mockReturnValue(false),
        getTool: () => undefined,
      })) as never,
    });

    const deps = createCheckerDepsForConfig(config);
    const ctx = contextFor('mcp_call', { allow: {}, ask: {}, deny: {} });
    expect(deps.mcpCall.isKnownTool('mcp__srv__tool', ctx)).toBe(true);
    expect(deps.mcpCall.isKnownTool('mcp__other__tool', ctx)).toBe(false);
  });

  // 【補足】MCP クライアントマネージャーが無い（MCP 未設定）なら、どのツールも未知として false。
  it('answers false when no MCP client manager exists', () => {
    const deps = createCheckerDepsForConfig(makeConfig());
    const ctx = contextFor('mcp_call', { allow: {}, ask: {}, deny: {} });
    expect(deps.mcpCall.isKnownTool('mcp__srv__tool', ctx)).toBe(false);
  });
});

// 【補足】eager 方式（MCP ツールを個別ツールとして登録する方式）のチェッカー。FQN は完全修飾名（mcp__<サーバー>__<ツール>）。
describe('createEagerMcpToolChecker', () => {
  const identity = { serverName: 'srv', toolName: 'tool' };
  const FQN = 'mcp__srv__tool';

  function check(rules: PermissionRules) {
    const checker = createEagerMcpToolChecker(identity);
    return checker.check({}, contextFor(FQN, rules));
  }

  // 【補足】該当ルールが無ければ ask（ユーザー確認）になり、「このツールを許可」「このサーバー全体を許可（mcp__srv__*）」の 2 つのルール案を提示する。
  it('asks with this-tool and whole-server suggestions when no rule covers it', async () => {
    const result = await check({ allow: {}, ask: {}, deny: {} });
    expect(result.kind).toBe('ask');
    if (result.kind !== 'ask') return;
    expect(
      result.suggestions?.map((s) =>
        s.type === 'addRules' ? s.rules[0].toolName : undefined,
      ),
    ).toEqual([FQN, 'mcp__srv__*']);
  });

  // 【補足】サーバー単位のワイルドカード許可ルールで allow になる。
  it('honours a server-wildcard allow rule under the qualified name', async () => {
    const result = await check({
      allow: { session: ['mcp__srv__*'] },
      ask: {},
      deny: {},
    });
    expect(result.kind).toBe('allow');
  });

  // 【補足】サーバー全体の allow があっても、ツール単位の deny ルールが優先される。
  it('lets a tool-level deny rule settle before the MCP check', async () => {
    const result = await check({
      allow: { session: ['mcp__srv__*'] },
      ask: {},
      deny: { userSettings: [FQN] },
    });
    expect(result.kind).toBe('deny');
  });
});

// 【補足】検索ツール用の getSearchCwd が、runWithCwdOverride（非同期コンテキスト単位の CWD 上書き。サブエージェントの worktree 等で使う）
// に従い、ネストした上書きの終了後は外側の値に戻ることを確認する。プロジェクトルート（getTargetDir）は動かさない。
describe('search CWD dependency', () => {
  it('reads the session and agent CWD without moving the project root', () => {
    const config = makeConfig({
      getTargetDir: () => '/repo',
      isParallelToolStreamingEnabled: () => false,
    });
    const deps = createCheckerDepsForConfig(config);
    runWithCwdOverride('/repo/src', () => {
      expect(deps.getSearchCwd?.()).toBe('/repo/src');
      runWithCwdOverride('/worktree', () =>
        expect(deps.getSearchCwd?.()).toBe('/worktree'),
      );
      expect(deps.getSearchCwd?.()).toBe('/repo/src');
    });
  });
});

// 【補足】ASCII 名と中国語名の 2 種類の MCP サーバー名で同じテストを繰り返す（describe.each）。
// ツール名も中国語（'文档格式转换_查询' = 文書形式変換_照会、'文档格式转换_提交' = 文書形式変換_送信）。
// MCP 名の正規化（normalizeMcpSegment）で Unicode が変換されても、ルールの書き方によらず権限判定が一致することを確認する。
describe.each(['cmapi00074846', '中文转换服务'])(
  'Unicode MCP permissions on %s',
  (serverName) => {
    const query = '文档格式转换_查询';
    const submit = '文档格式转换_提交';
    const queryId = buildMcpToolName(serverName, query);
    const submitId = buildMcpToolName(serverName, submit);
    const config = makeConfig({
      getMcpClientManager: (() => ({
        getLazyDiscoveredMcpToolByQualifiedName: (name: string) =>
          [queryId, submitId].includes(name)
            ? { qualifiedName: name }
            : undefined,
      })) as never,
    });

    // 【補足】同じ判定を 2 経路で行うヘルパー: eager はツール個別のチェッカー、lazy は mcp_call（名前指定で遅延呼び出し）のチェッカー。
    async function check(
      path: 'eager' | 'lazy',
      name: string,
      rules: PermissionRules,
    ) {
      const id = buildMcpToolName(serverName, name);
      const checker =
        path === 'eager'
          ? createEagerMcpToolChecker({ serverName, toolName: name })
          : createMcpCallToolChecker(
              createCheckerDepsForConfig(config).mcpCall,
            );
      return checker.check(
        path === 'eager' ? {} : { toolName: id },
        contextFor(path === 'eager' ? id : 'mcp_call', rules),
      );
    }

    // 【補足】許可ルールの 4 つの書き方（サーバー設定の常時許可にツール名/完全修飾名、--allowed-tools 相当、settings.json の allow）の
    // いずれでも、照会ツールだけが allow になり、送信ツールは ask のままであること。
    it.each(['eager', 'lazy'] as const)(
      '%s grants only the configured Chinese tool',
      async (path) => {
        for (const rules of [
          permissionRulesFromStartup({
            mcpServerAlwaysAllow: { [serverName]: [query] },
          }),
          permissionRulesFromStartup({
            mcpServerAlwaysAllow: {
              [serverName]: [`mcp__${serverName}__${query}`],
            },
          }),
          permissionRulesFromStartup({
            allowedTools: [`mcp__${serverName}__${query}`],
          }),
          permissionRulesFromStartup({
            rulesFromSettings: settingsJsonToRules(
              { permissions: { allow: [`mcp__${serverName}__${query}`] } },
              'userSettings',
            ),
          }),
        ]) {
          expect((await check(path, query, rules)).kind).toBe('allow');
          expect((await check(path, submit, rules)).kind).toBe('ask');
        }
      },
    );

    // 【補足】サーバー全体の許可があっても、中国語ツール名の deny ルールが優先される。
    it.each(['eager', 'lazy'] as const)(
      '%s honours a Chinese deny over a server allow',
      async (path) => {
        const rules = permissionRulesFromStartup({
          allowedTools: [`mcp__${serverName}__*`],
          disallowedTools: [`mcp__${serverName}__${submit}`],
        });
        expect((await check(path, query, rules)).kind).toBe('allow');
        expect((await check(path, submit, rules)).kind).toBe('deny');
      },
    );

    // 【補足】ask 時に提案されるルール（ツール単位・正規化済みサーバー名のワイルドカード）が、そのまま使える形であること。
    // 提案されたツールルールを実際に allowedTools に入れると allow になることまで確認する。
    it.each(['eager', 'lazy'] as const)(
      '%s suggests reusable tool and server rules',
      async (path) => {
        const result = await check(path, query, {
          allow: {},
          deny: {},
          ask: {},
        });
        expect(result.kind).toBe('ask');
        if (result.kind !== 'ask') return;
        const suggestions = result.suggestions?.flatMap((s) =>
          s.type === 'addRules' ? s.rules.map((r) => r.toolName) : [],
        );
        expect(suggestions).toEqual([
          queryId,
          `mcp__${normalizeMcpSegment(serverName)}__*`,
        ]);
        expect(
          (
            await check(
              path,
              query,
              permissionRulesFromStartup({ allowedTools: [queryId] }),
            )
          ).kind,
        ).toBe('allow');
      },
    );
  },
);

// 【補足】Auto モード（LLM が操作の危険性を判定して自動で許可/拒否するモード）の統合テスト。
describe('Permission Auto entry', () => {
  // 【補足】常に「ブロック」と答える LLM 判定器（invoke モック）を使い、次を確認する:
  //   1. check 経由（approve）でも、getAutoClassifier('child') による直接分類でも deny になり、
  //      どちらも同じエージェント（child）の拒否カウンタを進める（同じ「エージェントビュー」を共有）。
  //   2. 3 回目で連続拒否の上限（denial-tracking.ts の maxConsecutive=3）に達し、拒否ではなく ask に切り替わる
  //      （keep_ask。自動拒否の無限ループを避け、人に判断を委ねる）。
  //   3. LLM に渡した会話にそのエージェント固有のメッセージ（'child-only'）が含まれる。
  //   4. 別エージェント（other）はカウンタが独立しているので、まだ deny になる。
  // Classifier / Manager サブクラスは、設定ファイルを読まずに LLM 判定器を使わせるためのテスト用の差し替え。
  it('uses the same agent view for registered checkers and direct classification', async () => {
    class Classifier extends AutoClassifier {
      protected override readJevSettings() {
        return { classifier: 'llm' as const };
      }
    }
    class Manager extends PermissionManager {
      override initialize() {
        super.initialize();
        this.autoClassifier = new Classifier();
      }
    }
    const manager = new Manager();
    manager.initialize();
    const invoke = vi.fn(async () => ({
      shouldBlock: true,
      reason: 'blocked',
    }));
    const permission = manager.createSessionPermissionManager({
      getSessionId: () => 'adapter-session',
      getWorkingDir: () => '/repo',
      flagSettings: {
        initialMode: 'auto',
        rules: { allow: {}, deny: {}, ask: {} },
        additionalDirectories: [],
      },
      createSessionJudges: () => ({ llm: new LlmAutoJudge(invoke) }),
      classifierInputs: {
        getMessages: () => [],
        getToolLookup: () => createEmptyToolLookup(),
      },
    });
    const facts = { toolName: 'ReviewTool' };
    const ctx = {
      ...contextFor('ReviewTool', { allow: {}, deny: {}, ask: {} }),
      mode: PermissionModes.Auto,
      agentId: 'child',
    };
    const ask = {
      kind: 'ask' as const,
      reason: {
        message: 'review',
        attribution: { type: 'safetyCheck' as const, reason: 'review' },
      },
    };
    const messages = [createUserMessage('child-only')];
    manager.registerChecker('ReviewTool', { check: () => ask });
    permission.setAskHandler(async () => ({ kind: 'rejected' }));
    const approve = (agentId = 'child') =>
      permission.check(
        { toolName: 'ReviewTool', input: {}, toolUseId: 'review', agentId },
        { messages },
      );
    try {
      expect((await approve()).kind).toBe('deny');
      const view = permission.getAutoClassifier('child');
      expect(
        (
          await view.classify(
            facts,
            {},
            ctx,
            ask,
            messages,
            permission.getAutoSessionConfig(),
          )
        ).kind,
      ).toBe('deny');
      const third = await approve();
      expect(third.toolCheck.kind).toBe('ask');
      expect(third.toolCheck).toMatchObject({
        reason: { decisionPoint: 'mode.auto_denial_limit.keep_ask' },
      });
      expect(JSON.stringify(invoke.mock.calls)).toContain('child-only');
      expect((await approve('other')).kind).toBe('deny');
    } finally {
      await permission.dispose();
      manager.dispose();
    }
  });
});
