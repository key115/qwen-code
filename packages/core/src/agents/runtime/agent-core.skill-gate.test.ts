/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import type { FunctionDeclaration } from '@google/genai';
import { AgentCore } from './agent-core.js';
import { ToolNames } from '../../tools/tool-names.js';
import { makeFakeConfig } from '../../test-utils/config.js';
import { ToolRegistry } from '../../tools/tool-registry.js';
import { ExecTool } from '../../tools/exec.js';
import { MockTool } from '../../test-utils/mock-tool.js';
import { ToolSearchTool } from '../../tools/tool-search.js';

// The skill-announcement gate asks whether the model can INVOKE a skill, and
// that is two conditions, not one.
//
// Declared: `willHaveSkillTool()` reads only the `toolConfig` — the name list
// and the `disallowedTools` blocklist — so it is blind to a tool the
// permission layer kept out of the registry and to an inline declaration. So
// the gate reads the declarations `prepareTools` produced.
//
// Executable: being declared is not sufficient. A fork keeps the parent's
// declared names for prompt-cache parity while `fork_tools` narrows what may
// run, so `skill` can sit in the declarations and still be refused at call
// time — a wasted turn, and the announcement is consumed on the shared Config
// either way, hiding the activation from the session that can act on it.
//
// 日本語
// スキルを案内する判定では、モデルが実際にスキルを呼び出せるか確かめます。
// そのためには2つの条件が必要です。
//
// 宣言済みか確認します。willHaveSkillTool() が読むのは
// ツール名の一覧と disallowedTools を含む toolConfig だけです。
// 権限制御でレジストリから除外されたツールやインライン宣言は見えません。
// そこで、判定は prepareTools が作成した宣言を読みます。
//
// 実行できるかも確認します。宣言があるだけでは実行できるとは限りません。
// 分岐はプロンプトキャッシュを揃えるため親のツール名を宣言し、fork_tools で実行範囲を絞ります。
// そのため skill が宣言にあっても、呼び出すと拒否される場合があります。
// モデルのターンを消費し、共有の Config から案内も消費されるため、
// 実際に有効化できるセッションから案内が見えなくなります。
describe('AgentCore skill-gate inputs', () => {
  function registryWith(names: string[]) {
    const declarations: FunctionDeclaration[] = names.map((name) => ({ name }));
    return {
      warmAll: vi.fn().mockResolvedValue(undefined),
      getFunctionDeclarations: vi.fn().mockReturnValue(declarations),
      getFunctionDeclarationsFiltered: vi
        .fn()
        .mockImplementation((wanted: string[]) =>
          declarations.filter((d) => wanted.includes(d.name as string)),
        ),
      getTool: vi.fn().mockReturnValue(undefined),
    };
  }

  function makeCore(
    toolConfig: unknown,
    registryNames = [ToolNames.READ_FILE, ToolNames.SKILL, ToolNames.GREP],
  ) {
    const registry = registryWith(registryNames);
    const runtimeContext = {
      getToolRegistry: () => registry,
      getMaxSubagentDepth: () => 5,
      getDebugLogger: () => undefined,
    };
    return new AgentCore(
      'probe',
      runtimeContext as never,
      { systemPrompt: '' } as never,
      { model: 'test-model' } as never,
      { max_turns: 1 } as never,
      toolConfig as never,
    );
  }

  /** The gate's first half: the names actually sent to the model. （最初の条件は、実際にモデルへ送ったツール名です。） */
  async function declaredNames(core: AgentCore): Promise<Set<string>> {
    const declarations = await core.prepareTools();
    return new Set(
      declarations.map((d) => d.name).filter((n): n is string => !!n),
    );
  }

  /** The gate's second half, as `processFunctionCalls` reaches it. （2つ目の条件は、processFunctionCalls が参照する実行時の判定です。） */
  function executable(core: AgentCore, tool: string): boolean {
    return (
      core as unknown as { isToolExecutionAllowed: (t: string) => boolean }
    ).isToolExecutionAllowed.call(core, tool);
  }

  /** The fork shape: `fork_tools` narrows execution to `tools`. （分岐の場合は fork_tools が実行範囲を tools の一覧に絞ります。） */
  function restrictExecution(core: AgentCore, tools: string[]): void {
    const internals = core as unknown as {
      executionAllowedTools?: string[];
      executionAllowedExactTools?: Set<string>;
    };
    internals.executionAllowedTools = tools;
    internals.executionAllowedExactTools = new Set(tools);
  }

  /** A CodeModeOnly core over a real registry: exec, then `toolNames`. （実際のレジストリを使った CodeModeOnly のコアです。exec の後で toolNames を参照します。） */
  function codeModeCore(
    name: string,
    toolConfig: ConstructorParameters<typeof AgentCore>[5],
    toolNames: string[],
  ) {
    const config = makeFakeConfig({ codeModeOnly: true });
    const registry = new ToolRegistry(config);
    vi.spyOn(config, 'getToolRegistry').mockReturnValue(registry);
    registry.registerTool(new ExecTool(config));
    for (const toolName of toolNames)
      registry.registerTool(new MockTool({ name: toolName }));
    return new AgentCore(
      name,
      config,
      { systemPrompt: '' } as never,
      { model: 'test-model' } as never,
      { max_turns: 1 } as never,
      toolConfig,
    );
  }

  async function execDeclaration(core: AgentCore) {
    const declarations = await core.prepareTools();
    return declarations.find((item) => item.name === ToolNames.EXEC);
  }

  const codeModeAllowed = (core: AgentCore) =>
    (core as unknown as { codeModeAllowedToolNames?: readonly string[] })
      .codeModeAllowedToolNames;

  describe('declared', () => {
    it('excludes a tool the disallowedTools blocklist removed', async () => {
      // `tools: ['*']` says "everything", so a `toolConfig`-based read reports
      // SKILL as available; the blocklist is applied after, to the list.
      //
      // 日本語
      // tools: ['*'] は「すべて」を意味するため、toolConfig だけを読めば
      // SKILL が利用可能に見えます。拒否リストはその後で一覧に適用します。
      const core = makeCore({
        tools: ['*'],
        disallowedTools: [ToolNames.SKILL],
      });
      expect((await declaredNames(core)).has(ToolNames.SKILL)).toBe(false);
    });

    it('excludes a tool absent from an inline-only declaration set', async () => {
      // No string entries at all: `prepareTools` declares exactly the inline
      // ones, while a `toolConfig.tools` read sees an empty string list and
      // concludes the agent inherits everything.
      //
      // 日本語
      // 文字列の項目がないので、prepareTools はインラインのツールだけを宣言します。
      // 一方、toolConfig.tools を読む側には文字列の一覧が空に見えるため、
      // エージェントがすべてを継承すると判断します。
      const core = makeCore({ tools: [{ name: ToolNames.READ_FILE }] });
      expect([...(await declaredNames(core))]).toEqual([ToolNames.READ_FILE]);
    });

    it('excludes a tool the registry never held', async () => {
      // The permission layer keeps a tool out of the registry, so naming it in
      // an explicit list does not declare it.
      //
      // 日本語
      // 権限制御でレジストリからツールが除外されていれば、
      // 明示的な一覧に名前を入れても宣言されません。
      const core = makeCore({ tools: [ToolNames.READ_FILE, ToolNames.SKILL] }, [
        ToolNames.READ_FILE,
      ]);
      expect((await declaredNames(core)).has(ToolNames.SKILL)).toBe(false);
    });

    it('includes a tool that survives every filter', async () => {
      // The other direction, so the set is not mistaken for "always empty".
      //
      // 日本語
      // 逆側のケースも確認し、集合が常に空でも通るテストになるのを防ぎます。
      const core = makeCore({ tools: [ToolNames.READ_FILE, ToolNames.SKILL] });
      expect((await declaredNames(core)).has(ToolNames.SKILL)).toBe(true);
    });
  });

  /** The gate itself — the answer, not its inputs. （判定の入力ではなく、判定そのものの結果を確認します。） */
  function gate(core: AgentCore, declared: Set<string>): boolean {
    return (
      core as unknown as {
        canInvokeSkill: (d: ReadonlySet<string | undefined>) => boolean;
      }
    ).canInvokeSkill.call(core, declared);
  }

  describe('the gate combines both', () => {
    it('refuses when declared but not executable', async () => {
      // The fork Critical. Checking the two inputs separately is not enough:
      // dropping the execution term leaves every input assertion green.
      //
      // 日本語
      // 分岐についての Critical 指摘です。2つの入力を個別に確認するだけでは、
      // 実行条件を判定から削除しても、入力のアサーションはすべて通ります。
      const core = makeCore({ tools: ['*'] });
      restrictExecution(core, [ToolNames.READ_FILE]);

      expect(gate(core, await declaredNames(core))).toBe(false);
    });

    it('refuses when executable but not declared', async () => {
      // The other term: `disallowedTools` removes SKILL at declaration, so
      // the gate refuses what the registry could still execute. This case no
      // longer distinguishes the gate from `willHaveSkillTool()` — the shared
      // predicate reads the blocklist too, so both now answer false for this
      // input. Snapshot-versus-gate independence is pinned by 'announces at
      // startup and refuses at the gate' below, which re-points the snapshot
      // at a registry that never held the tool.
      //
      // 日本語
      // もう一方の条件も確認します。disallowedTools で SKILL は宣言から取り除かれます。
      // レジストリ上で実行可能なツールでも案内の判定は拒否します。
      // 共通の判定が拒否リストも読むようになったため、このケースでは
      // スキルの案内判定と willHaveSkillTool() の両方が false を返します。
      // スナップショットと案内判定が独立していることは、以下の
      // 'announces at startup and refuses at the gate' で検証します。
      // そのテストではスナップショットの参照先を、対象ツールを持たないレジストリへ切り替えます。
      const core = makeCore({
        tools: ['*'],
        disallowedTools: [ToolNames.SKILL],
      });
      expect(gate(core, await declaredNames(core))).toBe(false);
    });

    it('opens only when both hold', async () => {
      const core = makeCore({ tools: [ToolNames.READ_FILE, ToolNames.SKILL] });
      expect(gate(core, await declaredNames(core))).toBe(true);
    });
  });

  // The gate and the startup snapshot are INDEPENDENT, not ordered. Both
  // directions are pinned because the option doc now claims both, and a claim
  // in a comment with no test behind it is how this PR's earlier rounds went
  // stale: an ordering was asserted, the mechanism changed, and the assertion
  // outlived it.
  //
  // 日本語
  // 判定と起動時のスナップショットは互いに独立しています。
  // オプションの説明が両方向の独立性を述べるため、両方をテストで確認します。
  // コメントだけで述べたことが、この PR の以前のレビューでは古くなっていました。
  // 順序についての記述が、実装を変えた後も
  // コメントに残っていたためです。
  describe('gate versus startup snapshot', () => {
    function snapshot(core: AgentCore): boolean {
      return (
        core as unknown as { willHaveSkillTool: () => boolean }
      ).willHaveSkillTool.call(core);
    }

    it('announces at startup and refuses at the gate', async () => {
      // `toolConfig` names SKILL, but the permission layer kept it out of the
      // registry, so it is never declared.
      //
      // 日本語
      // toolConfig に SKILL があっても、権限制御でレジストリから除かれていれば、
      // モデルには宣言されません。
      const core = makeCore({ tools: [ToolNames.READ_FILE, ToolNames.SKILL] }, [
        ToolNames.READ_FILE,
      ]);
      expect(snapshot(core)).toBe(true);
      expect(gate(core, await declaredNames(core))).toBe(false);
    });

    it('stays silent at startup when the blocklist removes SKILL (#12424)', async () => {
      // The snapshot shares its predicate with the SkillManager decision in
      // SubagentManager, which honours `disallowedTools`; before that it
      // announced every skill to an agent that could load none of them.
      //
      // 日本語
      // スナップショットは、SubagentManager が SkillManager の有無を判定する処理と同じ条件を使います。
      // この判定は disallowedTools を考慮します。従来は、
      // どのスキルも読み込めないエージェントにもすべてのスキルを案内していました。
      const core = makeCore({
        tools: ['*'],
        disallowedTools: [ToolNames.SKILL],
      });
      expect(snapshot(core)).toBe(false);
      expect(gate(core, await declaredNames(core))).toBe(false);
    });

    it('stays silent at startup and opens at the gate', async () => {
      // The reverse: `willHaveSkillTool` reads only the STRING entries, so an
      // inline declaration is invisible to it, while `prepareTools` passes it
      // through. Neither predicate bounds the other.
      //
      // 日本語
      // 逆の場合です。willHaveSkillTool は文字列の項目だけを読むので、
      // インライン宣言は見えませんが、prepareTools はそれを通します。
      // どちらの判定結果からも、他方の結果は決まりません。
      const core = makeCore({
        tools: [ToolNames.READ_FILE, { name: ToolNames.SKILL }],
      });
      expect(snapshot(core)).toBe(false);
      expect(gate(core, await declaredNames(core))).toBe(true);
    });
  });

  describe('code mode skill gate', () => {
    const makeCodeModeCore = (
      toolConfig: ConstructorParameters<typeof AgentCore>[5],
      includeSkill = true,
    ) =>
      codeModeCore('skill-code-mode', toolConfig, [
        ToolNames.READ_FILE,
        ToolNames.TEAM_DELETE,
        ToolNames.CRON_CREATE,
        ...(includeSkill ? [ToolNames.SKILL] : []),
      ]);

    it('announces the listing for an exec-only agent under CodeModeOnly', () => {
      // `prepareTools()` admits every code-mode-callable binding when the
      // configured names include `exec`, and SKILL is one of them, so this
      // agent can load skills and must be told they exist. Dropping the
      // tool-mode argument at the `willHaveSkillTool()` call site turns this
      // red while `SubagentManager` still keeps the SkillManager — the
      // listing-versus-pointer disagreement #12424 exists to remove.
      //
      // 日本語
      // 設定した名前に exec があれば、prepareTools() はコードモードから呼べるすべてのバインディングを許可します。
      // SKILL もその1つなので、
      // エージェントはスキルを読み込めます。利用可能であることを案内する必要があります。
      // willHaveSkillTool() の呼び出しでツールモードの引数を省くと、
      // SubagentManager は SkillManager を保持したまま、このテストが失敗します。
      // #12424 で解消した、スキル一覧の表示と参照案内の食い違いです。
      const core = makeCodeModeCore({ tools: [ToolNames.EXEC] });
      expect(
        (
          core as unknown as { willHaveSkillTool: () => boolean }
        ).willHaveSkillTool.call(core),
      ).toBe(true);
    });

    it.each([
      { tools: ['*'] },
      { tools: [ToolNames.SKILL] },
      { tools: [ToolNames.EXEC], executionAllowedTools: [ToolNames.EXEC] },
    ])('opens for an executable nested skill: %j', async (toolConfig) => {
      const core = makeCodeModeCore(toolConfig);
      const declared = await declaredNames(core);
      expect(declared).toEqual(new Set([ToolNames.EXEC]));
      expect(gate(core, declared)).toBe(true);
    });

    it.each([
      { tools: ['*'], disallowedTools: [ToolNames.SKILL] },
      { tools: ['*'], disallowedTools: [ToolNames.EXEC] },
      { tools: [ToolNames.READ_FILE] },
      { tools: [ToolNames.EXEC], executionAllowedTools: [ToolNames.READ_FILE] },
    ])(
      'closes when skill is outside effective permissions: %j',
      async (toolConfig) => {
        const core = makeCodeModeCore(toolConfig);
        expect(gate(core, await declaredNames(core))).toBe(false);
      },
    );

    it('prepares a fork policy when inherited declarations skip preparation', async () => {
      const core = makeCodeModeCore({
        tools: [ToolNames.EXEC],
        executionAllowedTools: [ToolNames.READ_FILE],
      });
      const prepare = vi.spyOn(core, 'prepareTools');
      await core.processFunctionCalls(
        [],
        new AbortController(),
        'fork-prompt',
        1,
        [{ name: ToolNames.EXEC }],
      );
      expect(prepare).toHaveBeenCalledOnce();
      expect(codeModeAllowed(core)).toEqual([ToolNames.READ_FILE]);
      expect(gate(core, new Set([ToolNames.EXEC]))).toBe(false);
    });

    it('closes for an unregistered skill', async () => {
      const core = makeCodeModeCore({ tools: ['*'] }, false);
      expect(gate(core, await declaredNames(core))).toBe(false);
    });

    it('keeps newly nested leader tools out of the subagent catalog', async () => {
      const core = makeCodeModeCore({ tools: ['*'] });
      const description = (await execDeclaration(core))?.description;
      expect(description).toContain('tools.skill(args:');
      expect(description).not.toContain('tools.team_delete(args:');
      expect(description).not.toContain('tools.cron_create(args:');
    });
  });

  describe('executable', () => {
    it.each([
      { tools: ['read_file'] },
      { tools: ['exec'], executionAllowedTools: ['read_file'] },
      { tools: ['*'], disallowedTools: ['write_file'] },
    ])(
      'offers scoped discovery for deferred Code Mode tools: %j',
      async (toolConfig) => {
        const config = makeFakeConfig({ codeModeOnly: true });
        const registry = new ToolRegistry(config);
        vi.spyOn(config, 'getToolRegistry').mockReturnValue(registry);
        registry.registerTool(new ExecTool(config));
        registry.registerTool(new ToolSearchTool(config));
        registry.registerTool(
          new MockTool({ name: 'read_file', shouldDefer: true }),
        );
        registry.registerTool(
          new MockTool({ name: 'write_file', shouldDefer: true }),
        );
        vi.spyOn(registry, 'isPermissionDeferred').mockReturnValue(true);
        const core = new AgentCore(
          'lazy-agent',
          config,
          { systemPrompt: '' },
          { model: 'test-model' },
          { max_turns: 1 },
          toolConfig,
        );
        const declarations = await core.prepareTools();
        expect(declarations.map((d) => d.name)).toEqual([
          'exec',
          'tool_search',
        ]);
        expect(declarations[0].description).not.toContain(
          'tools.read_file(args:',
        );
        expect(executable(core, 'tool_search')).toBe(true);
        expect(
          (core as unknown as { codeModeAllowedToolNames: string[] })
            .codeModeAllowedToolNames,
        ).toEqual(['read_file']);
      },
    );

    it('falls back to scoped signatures when the agent disallows search', async () => {
      const config = makeFakeConfig({ codeModeOnly: true });
      const registry = new ToolRegistry(config);
      vi.spyOn(config, 'getToolRegistry').mockReturnValue(registry);
      registry.registerTool(new ExecTool(config));
      registry.registerTool(new ToolSearchTool(config));
      registry.registerTool(
        new MockTool({ name: 'read_file', shouldDefer: true }),
      );
      registry.registerTool(
        new MockTool({ name: 'write_file', shouldDefer: true }),
      );
      const core = new AgentCore(
        'lazy-agent',
        config,
        { systemPrompt: '' },
        { model: 'test-model' },
        { max_turns: 1 },
        { tools: ['read_file'], disallowedTools: ['tool_search'] },
      );
      const declarations = await core.prepareTools();
      expect(declarations.map((d) => d.name)).toEqual(['exec']);
      expect(declarations[0].description).toContain('tools.read_file(args:');
      expect(declarations[0].description).not.toContain(
        'tools.write_file(args:',
      );
      expect(executable(core, 'tool_search')).toBe(false);
    });

    it('allows everything when no execution allowlist is set', () => {
      const core = makeCore({ tools: ['*'] });
      expect(executable(core, ToolNames.SKILL)).toBe(true);
    });

    it('refuses a declared tool the fork allowlist withholds', async () => {
      // The fork shape: declarations keep the parent's names for prompt-cache
      // parity while `fork_tools` narrows execution. SKILL is declared AND
      // unusable, so a gate reading declarations alone opens on it.
      //
      // 日本語
      // 分岐ではプロンプトキャッシュを揃えるため、宣言に親のツール名を保持します。
      // fork_tools は実行範囲を狭めるため、SKILL が宣言されても
      // 実行できない場合があります。宣言だけで判定すると誤って案内してしまいます。
      const core = makeCore({ tools: ['*'] });
      restrictExecution(core, [ToolNames.READ_FILE]);

      expect((await declaredNames(core)).has(ToolNames.SKILL)).toBe(true);
      expect(executable(core, ToolNames.SKILL)).toBe(false);
    });

    it('uses exec as a restricted gateway for a narrowed CodeModeOnly agent', async () => {
      const core = codeModeCore(
        'restricted-code-mode',
        {
          tools: [ToolNames.READ_FILE, ToolNames.WRITE_FILE],
          executionAllowedTools: [ToolNames.READ_FILE],
        },
        [ToolNames.READ_FILE, ToolNames.WRITE_FILE],
      );

      const exec = await execDeclaration(core);

      expect(exec).toBeDefined();
      expect(executable(core, ToolNames.EXEC)).toBe(true);
      expect(exec?.description).toContain('tools.read_file');
      expect(exec?.description).not.toContain('tools.write_file');
      expect(codeModeAllowed(core)).toEqual([ToolNames.READ_FILE]);
    });

    it('narrows an inherited fork exec surface to its execution allowlist', async () => {
      const core = codeModeCore(
        'restricted-fork',
        {
          tools: [ToolNames.EXEC],
          executionAllowedTools: [ToolNames.READ_FILE],
        },
        [ToolNames.READ_FILE, ToolNames.SHELL],
      );

      const exec = await execDeclaration(core);

      expect(executable(core, ToolNames.EXEC)).toBe(true);
      expect(exec?.description).toContain('tools.read_file');
      expect(exec?.description).not.toContain('tools.run_shell_command');
    });

    it('inherits the parent exec bindings for an unrestricted fork', async () => {
      const core = codeModeCore(
        'unrestricted-fork',
        {
          tools: [ToolNames.EXEC],
          executionAllowedTools: [ToolNames.EXEC],
        },
        [ToolNames.READ_FILE, ToolNames.SHELL],
      );

      const exec = await execDeclaration(core);

      expect(exec?.description).toContain('tools.read_file');
      expect(exec?.description).toContain('tools.run_shell_command');
    });

    // The shape a workflow agent({ tools }) dispatch produces: a declaration
    // allowlist without `exec` and without an execution allowlist. The agent
    // keeps exec, and exec can call only the listed tools.
    //
    // 日本語
    // ワークフローが agent({ tools }) をディスパッチする場合の構成です。
    // 宣言用の許可リストに exec がなく、実行用の許可リストもありません。
    // エージェントは exec を保持し、exec が呼び出せるのは列挙したツールだけです。
    it('keeps exec and narrows its bindings for a tools-only CodeModeOnly agent', async () => {
      const core = codeModeCore(
        'workflow-narrowed-code-mode',
        { tools: [ToolNames.READ_FILE] },
        [ToolNames.READ_FILE, ToolNames.WRITE_FILE, ToolNames.SHELL],
      );

      const exec = await execDeclaration(core);

      expect(exec).toBeDefined();
      expect(executable(core, ToolNames.EXEC)).toBe(true);
      expect(exec?.description).toContain('tools.read_file');
      expect(exec?.description).not.toContain('tools.write_file');
      expect(exec?.description).not.toContain('tools.run_shell_command');
      expect(codeModeAllowed(core)).toEqual([ToolNames.READ_FILE]);
    });

    it('keeps disallowed tools out of a restricted CodeModeOnly gateway', async () => {
      const core = codeModeCore(
        'disallowed-code-mode',
        {
          tools: ['*'],
          disallowedTools: [ToolNames.WRITE_FILE],
          executionAllowedTools: [ToolNames.READ_FILE, ToolNames.WRITE_FILE],
        },
        [ToolNames.READ_FILE, ToolNames.WRITE_FILE],
      );

      const exec = await execDeclaration(core);

      expect(exec?.description).toContain('tools.read_file');
      expect(exec?.description).not.toContain('tools.write_file');
      expect(codeModeAllowed(core)).toEqual([ToolNames.READ_FILE]);
    });
  });
});
