/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentLoopContext } from '../config/agent-loop-context.js';
import type { Config } from '../config/config.js';
import {
  ENV_DISABLE_EXPLORE_PLAN_AGENTS,
  ENV_ENABLE_AGENT_SESSIONS,
  ENV_FORK_SUBAGENT,
} from '../config/brand.js';
import {
  AGENT_TOOL_NAME,
  ASK_USER_ASYNC_TOOL_NAME,
  SKILL_TOOL_NAME,
  WORKFLOW_TOOL_NAME,
} from '../tools/tool-names.js';
import type { ToolRegistry } from '../tools/tool-registry.js';
import { getConfigHomeDir } from '../utils/paths.js';
import { createPromptRenderInputs } from './render-inputs.js';
import { CORE_LEAN_SECTIONS } from './sections/core-lean.js';
import { SystemPromptAssembler } from './system-prompt-assembler.js';
import {
  promptSectionCacheKey,
  type PromptAssemblyContext,
  type PromptSurface,
} from './types.js';

// 【補足】このファイルの役割: render-inputs.ts の createPromptRenderInputs() の単体テスト。
// createPromptRenderInputs() は、システムプロンプトの各セクションを描画するための「入力」を作る関数で、
// 現在の設定（Config）・利用可能なツール（ToolRegistry）・実行形態（surface）から、
// - usingTools: 「ツールの使い方」セクションの本文（compute() で生成、cacheVariant でキャッシュ区別）
// - sessionGuidance: セッション固有の案内（サブエージェント・スキル・リソース置き場など）
// - memory: SDK から渡されたメモリ指示
// などを用意する。prompts/turn-prompt-resolver.ts がターンごとに呼び、SystemPromptAssembler に渡す。
// ここでは「どのツールが有効か」「どの環境変数が立っているか」によって案内文が正しく出し分けられるかを、
// 期待文面との部分一致で検証する。Config / ToolRegistry は必要なメソッドだけを持つ偽物で代用している。

// 【補足】Agent ツール（サブエージェント起動ツール）まわりの案内文を描画するヘルパー。
// availableAgentTypes: Agent ツールが起動できるエージェント種別（'Explore', 'fork' など）
// agentToolEnabled=false にすると Agent ツール自体が無い状態を模擬する。
// 戻り値は sessionGuidance をバンドル（full/lean）向けに計算した文字列。
function renderAgentGuidance(
  availableAgentTypes: string[],
  surface: PromptSurface = 'headless',
  bundle: 'full' | 'lean' = 'full',
  agentToolEnabled = true,
): string | null {
  const cwd = process.cwd();
  const config = {
    getWorkingDir: () => cwd,
    getWorkspaceContext: () => ({ getDirectories: () => [cwd] }),
    getLanguage: () => undefined,
    getOutputStyle: () => undefined,
    getSkillManager: () => ({ getModelVisibleSkills: () => [] }),
  } as unknown as Config;
  const toolRegistry = {
    getAllToolNames: () => (agentToolEnabled ? [AGENT_TOOL_NAME] : []),
    getTool: (name: string) =>
      agentToolEnabled && name === AGENT_TOOL_NAME
        ? {
            isAgentTypeAvailable: (agentType: string) =>
              availableAgentTypes.includes(agentType),
            getAvailableAgentListing: () =>
              availableAgentTypes.map((agentType) => ({
                name: agentType,
                description: `${agentType} agent`,
              })),
          }
        : undefined,
  } as unknown as ToolRegistry;
  const inputs = createPromptRenderInputs(
    { config, toolRegistry } as AgentLoopContext,
    'default',
    surface,
  );

  return inputs.sessionGuidance?.computeForBundle(bundle) as string | null;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

// 【補足】CodeMode（モデルがスクリプトを書いて複数ツールをまとめて呼ぶ仕組み）の公開状態
// （exposure: 未設定=off / 'on'=通常ツールと併用 / 'only'=原則 CodeMode 経由）に応じて、
// 「並列ツール呼び出し」に関する指示文が正しく差し替わるかを検証する。
describe('CodeMode session guidance', () => {
  const fullOnParallelRule =
    'You can call multiple tools in a single response. If you intend to call multiple tools and there are no dependencies between them, make all independent tool calls in parallel. However, if some tool calls depend on previous calls to inform dependent values, call them sequentially.';
  const leanParallelRule =
    'Independent tool calls can run in parallel in one response.';

  // 【補足】CodeMode と Agent ツールを持ち、指定の exposure を返す偽の ToolRegistry で描画入力を作る。
  function inputs(mode: 'on' | 'only' | undefined) {
    const config = {
      getWorkingDir: () => process.cwd(),
      getWorkspaceContext: () => ({ getDirectories: () => [process.cwd()] }),
      getLanguage: () => undefined,
      getSkillManager: () => ({ getModelVisibleSkills: () => [] }),
    } as unknown as Config;
    const toolRegistry = {
      getAllToolNames: () => ['CodeMode', AGENT_TOOL_NAME],
      getCodeModeExposure: () => mode,
      getTool: () => ({
        isAgentTypeAvailable: (type: string) => type === 'Explore',
        getAvailableAgentListing: () => [],
      }),
    } as unknown as ToolRegistry;
    return createPromptRenderInputs(
      { config, toolRegistry } as AgentLoopContext,
      'default',
      'headless',
    );
  }

  // 【補足】「Using your tools」セクションの箇条書きを検証する:
  // - off: 従来どおり「並列呼び出しを最大限使え」があり、CodeMode への言及はない
  // - on / only: その一文を消し、最後の箇条書きを CodeMode 向けのルールに置き換える
  // - いずれも先頭の箇条書き（専用ツールを優先せよ）は変えない
  // 細かな使い方（Promise.allSettled など）はツール説明側にだけ書き、システムプロンプトには入れない。
  it('replaces the parallel-call rule in Using your tools per exposure', async () => {
    const dedicatedBullet = (text?: string | null) =>
      text?.split('\n').find((line) => line.includes('Prefer dedicated tools'));
    const firstBullet = (text?: string | null) => text?.split('\n')[1];
    const lastBullet = (text?: string | null) => text?.split('\n').at(-1);
    const off = await inputs(undefined).usingTools.compute();
    expect(off).toContain('Maximize use of parallel tool calls');
    expect(off).not.toContain('CodeMode');
    expect(firstBullet(off)).toBe(dedicatedBullet(off));

    const on = await inputs('on').usingTools.compute();
    expect(firstBullet(on)).toBe(dedicatedBullet(off));
    expect(lastBullet(on)).toContain(fullOnParallelRule);
    expect(lastBullet(on)).toContain(
      "Use CodeMode when an earlier result supplies the next call's arguments",
    );
    expect(on).not.toContain('Maximize use of parallel tool calls');
    // How-to rules live only in the CodeMode tool description.
    // 日本語: 具体的な使い方のルールは CodeMode ツールの説明文にだけ置く（ここには含めない）。
    expect(on).not.toContain('Promise.allSettled');
    expect(on).not.toContain('CodeModeWait');

    const only = await inputs('only').usingTools.compute();
    expect(firstBullet(only)).toBe(dedicatedBullet(off));
    expect(lastBullet(only)).toContain(
      'Use CodeMode to call tools in its catalog and to discover and call omitted tools.',
    );
    expect(lastBullet(only)).toContain(
      'Direct calls are available only for explicitly exposed tools and can run in parallel when independent.',
    );
    expect(only).not.toContain('Maximize use of parallel tool calls');
    for (const rule of [on, only]) {
      expect(lastBullet(rule)).toContain(
        "When using CodeMode, aim to complete the turn's investigation in one call to reduce round trips. Return the evidence you need when the next step requires your judgment.",
      );
      expect(rule).not.toContain('End the script');
    }
  });

  // 【補足】lean バンドルの「core.harness.lean」セクションでは、on モードの並列ルールだけを短い文面に置き換え、
  // only モードは full と同じ文面を使う。キャッシュキーにもモード（':on' / ':only'）が付き、
  // モードが変わったら別キャッシュになることを確認する（古い文面の使い回し防止）。
  // `!` は非 null 表明（find() が必ず見つかる前提）。
  it('shortens only the on-mode parallel guidance in the lean harness', async () => {
    const harness = CORE_LEAN_SECTIONS.find(
      (section) => section.id === 'core.harness.lean',
    )!;
    const lean = (mode: 'on' | 'only' | undefined) => {
      const context = {
        renderInputs: inputs(mode),
      } as PromptAssemblyContext;
      return {
        text: harness.render(context) as string,
        cacheKey: promptSectionCacheKey(harness, context),
      };
    };
    const off = lean(undefined);
    expect(off.text).toContain(leanParallelRule);
    expect(off.text).not.toContain('CodeMode');
    expect(off.cacheKey).toBe('core.harness.lean@1');

    for (const mode of ['on', 'only'] as const) {
      const rendered = inputs(mode);
      const full = await rendered.usingTools.compute();
      const rule = full!.split('\n').at(-1)!;
      const { text, cacheKey } = lean(mode);
      const lines = text.split('\n');
      const dedicated = lines.findIndex((line) =>
        line.includes('Prefer dedicated file/search tools'),
      );
      expect(dedicated).toBeGreaterThanOrEqual(0);
      const expectedRule =
        mode === 'on'
          ? rule.replace(fullOnParallelRule, leanParallelRule)
          : rule;
      expect(lines[dedicated + 1]).toBe(expectedRule);
      expect(cacheKey).toBe(`core.harness.lean@1:${mode}`);
      expect(
        await rendered.sessionGuidance?.computeForBundle('lean'),
      ).not.toContain('CodeMode');
    }
  });

  // 【補足】Explore エージェントが使えない場合の「Grep を直接使え」という案内は、CodeMode の状態に関係なく同一であること。
  it('keeps Explore fallback searches identical regardless of CodeMode', async () => {
    const off =
      await inputs(undefined).sessionGuidance?.computeForBundle('full');
    expect(off).toContain('`Grep` directly.');
    for (const mode of ['on', 'only'] as const) {
      expect(await inputs(mode).sessionGuidance?.computeForBundle('full')).toBe(
        off,
      );
    }
  });

  // 【補足】cacheVariant（プロンプトキャッシュの区別キー）の種類数を数える。
  // usingTools は exposure ごとに文面が違うので 3 種類、sessionGuidance は同じなので 1 種類であること。
  // 不要にキーを分けるとキャッシュ効率が落ち、必要なのに分けないと誤った文面が再利用される。
  it('keys the prompt cache by effective exposure', () => {
    const variants = (section: 'sessionGuidance' | 'usingTools') =>
      new Set(
        [undefined, 'on', 'only'].map(
          (mode) =>
            inputs(mode as 'on' | 'only' | undefined)[section]?.cacheVariant,
        ),
      ).size;
    expect(variants('usingTools')).toBe(3);
    expect(variants('sessionGuidance')).toBe(1);
  });
});

// 【補足】非同期でユーザーに質問するツール（ASK_USER_ASYNC_TOOL_NAME）がある場合だけ、
// 「確認は保留して作業を続ける」等の対話ガイダンスがプロンプトに入ることを検証する。
// 同じ assembler（キャッシュを共有）でツールの有無を false → true → false と切り替え、
// リモートのゲート設定なしに、ツールの有無だけで毎回正しく付け外しされる（キャッシュに引きずられない）ことを確認する。
describe('Asynchronous user interaction guidance', () => {
  it.each(['full', 'lean'] as const)(
    'follows tool availability through the %s assembler cache without a remote gate',
    async (bundle) => {
      const config = {
        getWorkingDir: () => process.cwd(),
        getWorkspaceContext: () => ({ getDirectories: () => [process.cwd()] }),
        getLanguage: () => undefined,
        getSkillManager: () => ({ getModelVisibleSkills: () => [] }),
      } as unknown as Config;
      const assembler = new SystemPromptAssembler({
        sessionId: `async:${bundle}`,
      });
      for (const enabled of [false, true, false]) {
        const toolRegistry = {
          getAllToolNames: () => (enabled ? [ASK_USER_ASYNC_TOOL_NAME] : []),
        } as unknown as ToolRegistry;
        const renderInputs = createPromptRenderInputs(
          { config, toolRegistry } as AgentLoopContext,
          'default',
          'sdk',
          { owner: 'none' },
        );
        const prompt = (
          await assembler.build({
            source: 'default',
            bundle,
            surface: 'sdk',
            enabledSectionGates: [],
            renderInputs,
          })
        ).join('\n\n');
        expect(
          prompt.includes('For optional clarification, give the user reasonable opportunity'),
        ).toBe(enabled);
        expect(
          prompt.includes('If an answer or approval is required, keep the question pending'),
        ).toBe(enabled);
        expect(prompt.includes('treat it as steering the active task')).toBe(enabled);
        expect(prompt).not.toContain('Select the reply policy');
      }
    },
  );
});

// 【補足】Workflow ツールが有効でも、ワークフローの書き方の説明はシステムプロンプトに入れないこと
// （どの surface・バンドルでも）。説明はツール側に置き、常時プロンプトを肥大化させないため【推測】。
describe('Workflow authoring system guidance', () => {
  function inputs(surface: PromptSurface) {
    const config = {
      getWorkingDir: () => process.cwd(),
      getWorkspaceContext: () => ({ getDirectories: () => [process.cwd()] }),
      getLanguage: () => undefined,
      getSkillManager: () => ({ getModelVisibleSkills: () => [] }),
    } as unknown as Config;
    const toolRegistry = {
      getAllToolNames: () => [WORKFLOW_TOOL_NAME],
    } as unknown as ToolRegistry;
    return createPromptRenderInputs(
      { config, toolRegistry } as AgentLoopContext,
      'default',
      surface,
    );
  }

  it.each(['local_tui', 'headless', 'sdk', 'remote_worker'] as const)(
    'keeps Workflow instructions out of the system prompt on %s',
    async (surface) => {
      const rendered = inputs(surface);
      for (const bundle of ['full', 'lean'] as const) {
        const guidance =
          await rendered.sessionGuidance?.computeForBundle(bundle);
        expect(guidance).not.toContain('Workflow orchestration guidance:');
        expect(guidance).not.toContain('Use script for a new inline workflow');
      }
      expect(rendered).not.toHaveProperty('availableWorkflows');
    },
  );
});

// 【補足】Agent ツール（サブエージェント）に関する案内の出し分け。関係する条件:
// - バンドル: 既定の Agent 案内は full のみ（lean では省略）
// - Agent ツールの有無、エージェント種別 'Explore'（調査用）/ 'fork'（会話を引き継ぐ分岐エージェント）の有無
// - 環境変数: ENV_FORK_SUBAGENT（fork を有効化）、ENV_ENABLE_AGENT_SESSIONS（バックグラウンド実行のセッション機能）、
//   ENV_DISABLE_EXPLORE_PLAN_AGENTS（Explore/Plan エージェントを無効化）
describe('createPromptRenderInputs Explore guidance', () => {
  const defaultAgentGuidance =
    "Use the Agent tool with specialized agents when the task at hand matches the agent's description. Subagents are valuable for parallelizing independent queries or for protecting the main context window from excessive results, but they should not be used excessively when not needed. Importantly, avoid duplicating work that subagents are already doing - if you delegate research to a subagent, do not also perform the same searches yourself.";
  const forkAgentGuidance =
    'Calling Agent with subagent_type: "fork" creates a fork — it inherits your full conversation context, runs in the background, and keeps its tool output out of your context';

  it('includes the default Agent guidance only in Full', () => {
    expect(renderAgentGuidance(['Explore'], 'headless', 'full')).toContain(
      defaultAgentGuidance,
    );
    const leanGuidance = renderAgentGuidance(['Explore'], 'headless', 'lean');
    expect(leanGuidance).not.toContain(defaultAgentGuidance);
    expect(leanGuidance).not.toContain(
      "broad codebase exploration or research that'll take more than 3 queries",
    );
  });

  it('omits the default Agent guidance when the Agent tool is unavailable', () => {
    expect(
      renderAgentGuidance(['Explore'], 'headless', 'full', false),
    ).not.toContain(defaultAgentGuidance);
  });

  // 【補足】fork が有効かつ利用可能なら、既定の案内を fork 用の案内に置き換える（full のみ、lean には出さない）。
  it('replaces the default Agent guidance when fork subagents are enabled', () => {
    vi.stubEnv(ENV_FORK_SUBAGENT, '1');

    const guidance = renderAgentGuidance(
      ['Explore', 'fork'],
      'headless',
      'full',
    );
    expect(guidance).not.toContain(defaultAgentGuidance);
    expect(guidance).toContain(forkAgentGuidance);
    expect(
      renderAgentGuidance(['Explore', 'fork'], 'headless', 'lean'),
    ).not.toContain(forkAgentGuidance);
  });

  // 【補足】環境変数で fork を有効にしても、Agent ツールが fork 種別を提供していなければ既定の案内のまま。
  // 実際に使えない機能をモデルに案内しないため。
  it('keeps the default guidance when the fork type is unavailable', () => {
    vi.stubEnv(ENV_FORK_SUBAGENT, '1');

    const guidance = renderAgentGuidance(['Explore'], 'headless', 'full');
    expect(guidance).toContain(defaultAgentGuidance);
    expect(guidance).not.toContain(forkAgentGuidance);
    expect(guidance).toContain(
      "broad codebase exploration or research that'll take more than 3 queries",
    );
  });

  // 【補足】fork はバックグラウンド実行が前提なので、エージェントセッション機能が無効なら
  // fork の案内は出さず、フォアグラウンドでも安全な既定の案内を使う。
  it('keeps foreground-safe guidance when Agent sessions are disabled', () => {
    vi.stubEnv(ENV_FORK_SUBAGENT, '1');
    vi.stubEnv(ENV_ENABLE_AGENT_SESSIONS, '0');

    const guidance = renderAgentGuidance(
      ['Explore', 'fork'],
      'headless',
      'full',
    );
    expect(guidance).toContain(defaultAgentGuidance);
    expect(guidance).not.toContain(forkAgentGuidance);
    expect(guidance).toContain(
      "broad codebase exploration or research that'll take more than 3 queries",
    );
  });

  // 【補足】「3 回以上の検索が必要な広い調査は Explore に任せよ」という誘導は、
  // Explore が実際に利用可能なときだけ入れる。以下 2 件は、無効化環境変数や fork 有効時にもこの誘導を出さないことを確認する。
  it('includes Explore routing only when the concrete Agent tool exposes it', () => {
    expect(renderAgentGuidance(['Explore'])).toContain(
      "broad codebase exploration or research that'll take more than 3 queries",
    );
    expect(renderAgentGuidance([])).not.toContain(
      "broad codebase exploration or research that'll take more than 3 queries",
    );
  });

  it('suppresses Explore routing when Explore and Plan agents are disabled', () => {
    vi.stubEnv(ENV_DISABLE_EXPLORE_PLAN_AGENTS, '1');

    const guidance = renderAgentGuidance(['Explore']);
    expect(guidance).not.toContain(
      "broad codebase exploration or research that'll take more than 3 queries",
    );
  });

  it('suppresses Explore routing when fork subagents are enabled', () => {
    vi.stubEnv(ENV_FORK_SUBAGENT, '1');

    expect(renderAgentGuidance(['Explore', 'fork'])).not.toContain(
      "broad codebase exploration or research that'll take more than 3 queries",
    );
  });

  // 【補足】バックグラウンドエージェントの出力ファイルの扱いはセッション案内に含めない（別の場所で説明する）。
  it('keeps output-file handling out of session guidance', () => {
    expect(renderAgentGuidance(['Explore'])).not.toContain(
      "Do not Read or inspect a background agent's output_file path",
    );
  });
});

// 【補足】対話 UI（local_tui）では「`! <コマンド>` で自分でシェルを実行できる」と案内する一方、
// /feedback コマンドへの誘導は入れないこと。
describe('createPromptRenderInputs interactive guidance', () => {
  it('keeps shell-command guidance without injecting feedback guidance', () => {
    const guidance = renderAgentGuidance(['Explore'], 'local_tui', 'full');

    expect(guidance).toContain('suggest they type `! <command>` in the prompt');
    expect(guidance).not.toContain('direct them to the `/feedback` command');
  });
});

// 【補足】スキル・プラグイン等の置き場所（ユーザーのリソースディレクトリ）の案内を検証する。
describe('createPromptRenderInputs resource guidance', () => {
  // 【補足】Skill ツールがあるとき:
  // - `/<skill-name>` 入力時に Skill で呼び出すよう案内（full / lean とも）
  // - 旧来の強い文言（「必ず該当スキルを確認せよ」「BLOCKING REQUIREMENT」）は入れない
  // - リソースディレクトリとしてユーザー設定ホーム（getConfigHomeDir()）を示し、
  //   カレントディレクトリの具体的なパスや追加作業ディレクトリは書かない（簡潔さ・キャッシュ安定のため【推測】）
  it('briefly identifies the configured user resource directory', () => {
    const cwd = process.cwd();
    const config = {
      getWorkingDir: () => cwd,
      getWorkspaceContext: () => ({ getDirectories: () => [cwd] }),
      getLanguage: () => undefined,
      getOutputStyle: () => undefined,
      getSkillManager: () => ({
        getModelVisibleSkills: () => [{ name: 'review' }],
      }),
    } as unknown as Config;
    const toolRegistry = {
      getAllToolNames: () => [SKILL_TOOL_NAME],
      getTool: () => undefined,
    } as unknown as ToolRegistry;

    const inputs = createPromptRenderInputs(
      { config, toolRegistry } as AgentLoopContext,
      'default',
      'local_tui',
    );
    const guidance = inputs.sessionGuidance?.computeForBundle('full') as string;
    const leanGuidance = inputs.sessionGuidance?.computeForBundle(
      'lean',
    ) as string;

    expect(guidance).toContain(
      "When the user types `/<skill-name>`, invoke it via Skill. Only use skills listed in the user-invocable skills section — don't guess.",
    );
    expect(leanGuidance).toContain(
      "When the user types `/<skill-name>`, invoke it via Skill. Only use skills listed in the user-invocable skills section — don't guess.",
    );
    expect(guidance).not.toContain(
      'When users ask you to perform tasks, check if any of the available skills match.',
    );
    expect(guidance).not.toContain('BLOCKING REQUIREMENT');
    expect(guidance).toContain(
      `Skills, plugins, and other resources may be stored in the user resource directory (\`${getConfigHomeDir()}\`) or the current project directory.`,
    );
    expect(guidance).not.toContain(cwd);
    expect(guidance).not.toContain('additional working directories');
  });

  // 【補足】対話 UI 以外の実行形態でも同じリソース案内が入ること。
  it.each(['headless', 'sdk', 'remote_worker'] as const)(
    'also adds resource guidance to the %s surface',
    (surface) => {
      expect(renderAgentGuidance([], surface)).toContain(
        `user resource directory (\`${getConfigHomeDir()}\`) or the current project directory`,
      );
    },
  );
});

// 【補足】SDK 経由の実行で渡されるメモリ指示（memory）の扱い。
// `Parameters<typeof f>[3]` は関数 f の 4 番目の引数の型を取り出すユーティリティ型。
describe('createPromptRenderInputs SDK memory', () => {
  function createSdkInputs(
    state: Parameters<typeof createPromptRenderInputs>[3],
  ) {
    const config = {
      getWorkingDir: () => process.cwd(),
      getWorkspaceContext: () => ({ getDirectories: () => [process.cwd()] }),
      getLanguage: () => undefined,
      getOutputStyle: () => undefined,
      getSkillManager: () => ({ getModelVisibleSkills: () => [] }),
    } as unknown as Config;
    const toolRegistry = {
      getAllToolNames: () => [],
      getTool: () => undefined,
    } as unknown as ToolRegistry;
    return createPromptRenderInputs(
      { config, toolRegistry } as AgentLoopContext,
      'default',
      'sdk',
      state,
    );
  }

  // 【補足】CLI 側で生成したメモリ指示（promptsByBundle）はバンドルごとに別の文面を選ぶ。
  it('selects a CLI-generated prompt by bundle', async () => {
    const inputs = createSdkInputs({
      owner: 'sdk',
      promptsByBundle: Object.freeze({ full: 'FULL', lean: 'LEAN' }),
      shapeKey: 1,
    });

    expect(await inputs.memory?.computeForBundle('full')).toBe('FULL');
    expect(await inputs.memory?.computeForBundle('lean')).toBe('LEAN');
  });

  // 【補足】SDK 利用者が直接渡した文面（prompt）は、バンドルに関係なくそのまま使う（利用者の指定を改変しない）。
  it('keeps an SDK-provided prompt identical across bundles', async () => {
    const inputs = createSdkInputs({
      owner: 'sdk',
      prompt: 'SDK PROMPT',
      shapeKey: 1,
    });

    expect(await inputs.memory?.computeForBundle('full')).toBe('SDK PROMPT');
    expect(await inputs.memory?.computeForBundle('lean')).toBe('SDK PROMPT');
  });
});
