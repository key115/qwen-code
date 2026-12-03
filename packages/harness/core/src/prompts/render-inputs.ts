/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CodeModeSetting } from '../codemode/settings.js';
import type { AgentLoopContext } from '../config/agent-loop-context.js';
import { EXPLORE_AGENT_NAME } from '../agents/builtin/explore-agent.js';
import { isAgentSessionsEnabled } from '../agents/agent-session-feature.js';
import { asAgentPolicyView } from '../agents/agent-policy-view.js';
import { FORK_SUBAGENT_TYPE } from '../agents/fork-subagent.js';
import { areExplorePlanAgentsDisabled } from '../config/brand.js';
import { loadAutoMemoryPrompt } from '../memory/auto-memory-prompt.js';
import {
  AGENT_TOOL_NAME,
  ASK_USER_ASYNC_TOOL_NAME,
  CODE_MODE_TOOL_NAME,
  GLOB_TOOL_NAME,
  GREP_TOOL_NAME,
  SKILL_TOOL_NAME,
  TASK_CREATE_TOOL_NAME,
  WORKFLOW_TOOL_NAME,
  WRITE_TODOS_TOOL_NAME,
} from '../tools/tool-names.js';
import { renderUsingToolsSection } from './snippets.js';
import { getConfigHomeDir } from '../utils/paths.js';
import type {
  AssembledPromptSource,
  PromptBundle,
  PromptHostCapability,
  PromptRenderInputs,
  PromptSurface,
  SdkMemoryPromptState,
} from './types.js';

// 【補足】このファイルの役割:
// システムプロンプト（system prompt）を組み立てる際に各 section が参照する「入力値」
// （PromptRenderInputs）を、現在のセッション状態（有効なツール、スキル、言語設定、
// 出力スタイル、メモリ設定など）から生成する。
// - 主な呼び出し元: ./turn-prompt-resolver.ts の prepareAssembledSource()（ターン開始時に 1 回）
//   と、同ファイルでターンごとにメモリ入力だけを作り直す createMemoryPromptInput()。
// - 生成した入力は ./sections/*.ts の各 section descriptor の render()/cacheVariant() が読む。
// - 各入力は「cacheVariant（キャッシュキーの可変部分）」と「compute（本文生成関数）」の組で、
//   cacheVariant が変わらない限り section の本文は再計算されない（./section-registry.ts 参照）。
//   こうすることで LLM 側の prompt cache（同じ先頭文字列の再利用）が壊れにくくなる。

// 【補足】以下の定数は、システムプロンプトの「Session-specific guidance」節に入る英語の
// 指示文（LLM に渡す文字列）。実行時の値なので翻訳はしない。
// - DEFAULT_AGENT_GUIDANCE: Agent ツール（サブエージェント起動）の使いどころの指示。
// - SKILL_APPLICABILITY_GUIDANCE: キーワードが一致するだけでスキルを使わないようにする指示。
// - FORK_AGENT_GUIDANCE: 会話文脈を引き継ぐ「fork」サブエージェントの説明。
// - ASYNC_USER_INTERACTION_GUIDANCE: 非同期でユーザーに質問するツールの使い方と、
//   作業中に届いた新しいユーザーメッセージを「軌道修正」として扱う方針。
const DEFAULT_AGENT_GUIDANCE =
  "Use the Agent tool with specialized agents when the task at hand matches the agent's description. Subagents are valuable for parallelizing independent queries or for protecting the main context window from excessive results, but they should not be used excessively when not needed. Importantly, avoid duplicating work that subagents are already doing - if you delegate research to a subagent, do not also perform the same searches yourself.";

const SKILL_APPLICABILITY_GUIDANCE =
  'When selecting a skill yourself, do not use a skill based solely on keywords, superficial relevance, or the availability of a potentially applicable skill.';

const FORK_AGENT_GUIDANCE = `Calling ${AGENT_TOOL_NAME} with subagent_type: "fork" creates a fork — it inherits your full conversation context, runs in the background, and keeps its tool output out of your context — so you can keep chatting with the user while it works. Reach for it when research or multi-step implementation work would otherwise fill your context with raw output you won't need again. Other subagent_type values start fresh agents with no context. **If you ARE the fork** — execute directly; do not re-delegate.`;

const ASYNC_USER_INTERACTION_GUIDANCE = `When available, you can use the ${ASK_USER_ASYNC_TOOL_NAME} tool to ask the user for missing information, a preference, constraint, or clarification. You can ask multiple questions in a single tool call. Do NOT ask the user to upload files or send screenshots using this tool because the tool only supports text input. Be mindful of cognitive load on user and prefer multiple-choice questions. If you need multiple freeform questions, bundle the most critical ones into a single freeform question using markdown lists for easier viewing. For multiple-choice questions, make sure each option is succinct and easy to read. Ask clarifying questions early unless the user's answers can potentially be inferred from available context, and continue useful work that does not depend on the answer while waiting. For optional clarification, give the user reasonable opportunity to reply - for example, 60 seconds for a simple multi-choice question and longer for complex and bundled questions — before proceeding with a stated assumption. If an answer or approval is required, keep the question pending and do not proceed with dependent work until it arrives. Elapsed time is not an answer or approval.

The user may send a new message while you are still working. By default, treat it as steering the active task rather than replacing it. Incorporate corrections, clarifications, constraints, questions, and status requests into the ongoing work while preserving the original objective. If the user asks a question or requests status during active work, answer briefly, then resume the active task unless the user clearly asks you to stop. Abandon or replace the active task only when the user clearly cancels it or requests an incompatible new objective.`;

// 【補足】入力オブジェクトを Object.freeze で不変化するヘルパー。ジェネリクス <T extends object>
// は Java の <T extends Object> と同様で、戻り値型 Readonly<T> は全プロパティを readonly にした型。
// 入力はターン中キャッシュされ複数 section から共有されるため、誤って書き換えられないようにしている。
function freezeInput<T extends object>(input: T): Readonly<T> {
  return Object.freeze(input);
}

// 【補足】「Session-specific guidance」節のキャッシュキー（cacheVariant）を作る。
// renderSessionGuidance() が参照する入力をすべて `key=0/1` 形式で連結した文字列にする。
// 例: "agent=1;skill_tool=1;skills_available=0;...;user_resource_dir=\"/home/u/.qwen\""
// どれか 1 つでも変われば別キーになり、節が再計算される。逆に参照していない値
// （例: MCP ツールの増減）はキーに含めないので、無関係な変更で再計算されない。
function createToolCapabilityShape(options: {
  enabled: ReadonlySet<string>;
  skillsAvailable: boolean;
  exploreAgentGuidance: boolean;
  forkAgentGuidanceEnabled: boolean;
  interactive: boolean;
  userResourceDir: string;
}): string {
  const bit = (value: boolean) => (value ? 1 : 0);
  return [
    `agent=${bit(options.enabled.has(AGENT_TOOL_NAME))}`,
    `skill_tool=${bit(options.enabled.has(SKILL_TOOL_NAME))}`,
    `skills_available=${bit(options.skillsAvailable)}`,
    `workflow=${bit(options.enabled.has(WORKFLOW_TOOL_NAME))}`,
    `async_user_interaction=${bit(options.enabled.has(ASK_USER_ASYNC_TOOL_NAME))}`,
    `explore_agent_guidance=${bit(options.exploreAgentGuidance)}`,
    `fork_agent_guidance=${bit(options.forkAgentGuidanceEnabled)}`,
    `interactive=${bit(options.interactive)}`,
    `user_resource_dir=${JSON.stringify(options.userResourceDir)}`,
  ].join(';');
}

// 【補足】「# Session-specific guidance」節の本文を生成する。条件に応じて箇条書きを積み上げる:
// 1. 非同期質問ツールが有効 → ASYNC_USER_INTERACTION_GUIDANCE
// 2. 対話モード（local_tui）→ `! <command>` でユーザー自身にコマンドを実行してもらう案内
// 3. Agent ツールが有効かつ bundle=full → fork 案内 または 通常のサブエージェント案内
//    さらに fork 無効で Explore エージェントが使える場合 → 広範な調査は Explore を使う案内
// 4. 常に → スキル等の置き場所（ユーザーリソースディレクトリ）の案内
// 5. スキルが存在しスキルツールが有効 → `/<skill-name>` の扱い（必要ならスキル適用判断の注意も付ける）
// 現状 4 が常に入るため items が空になることはないが、null を返す経路は残してある。
function renderSessionGuidance(
  options: {
    enabled: ReadonlySet<string>;
    skillsAvailable: boolean;
    exploreAgentGuidance: boolean;
    forkAgentGuidanceEnabled: boolean;
    interactive: boolean;
    userResourceDir: string;
  },
  bundle: PromptBundle,
  skillApplicabilityGuidance: boolean,
): string | null {
  const items: string[] = [];
  if (options.enabled.has(ASK_USER_ASYNC_TOOL_NAME)) {
    items.push(ASYNC_USER_INTERACTION_GUIDANCE);
  }
  if (options.interactive) {
    items.push(
      'If you need the user to run a shell command themselves (e.g., an interactive login like `gh auth login`), suggest they type `! <command>` in the prompt — the `!` prefix runs the command in this session so its output lands directly in the conversation.',
    );
  }
  if (options.enabled.has(AGENT_TOOL_NAME)) {
    if (bundle === 'full') {
      items.push(
        options.forkAgentGuidanceEnabled
          ? FORK_AGENT_GUIDANCE
          : DEFAULT_AGENT_GUIDANCE,
      );
    }
    if (
      bundle === 'full' &&
      !options.forkAgentGuidanceEnabled &&
      options.exploreAgentGuidance
    ) {
      items.push(
        `For broad codebase exploration or research that'll take more than 3 queries, spawn \`${AGENT_TOOL_NAME}\` with subagent_type=${EXPLORE_AGENT_NAME}. Otherwise use the \`${GLOB_TOOL_NAME}\` or \`${GREP_TOOL_NAME}\` directly.`,
      );
    }
  }
  items.push(
    `Skills, plugins, and other resources may be stored in the user resource directory (\`${options.userResourceDir}\`) or the current project directory.`,
  );
  if (options.skillsAvailable && options.enabled.has(SKILL_TOOL_NAME)) {
    const applicabilitySuffix = skillApplicabilityGuidance
      ? ` ${SKILL_APPLICABILITY_GUIDANCE}`
      : '';
    items.push(
      `When the user types \`/<skill-name>\`, invoke it via ${SKILL_TOOL_NAME}. Only use skills listed in the user-invocable skills section — don't guess.${applicabilitySuffix}`,
    );
  }
  if (items.length === 0) return null;
  return [
    '# Session-specific guidance',
    ...items.map((item) => `- ${item}`),
  ].join('\n');
}

/** native memory 输入在多个分支中复用，保持完全一致的 cacheVariant。 （CLI 自身が管理する native メモリの入力。複数の分岐で再利用し、cacheVariant を完全に同一に保つ。） */
// 【補足】「native」= CLI 内蔵の自動メモリ機能（../memory/auto-memory-prompt.ts の
// loadAutoMemoryPrompt）がメモリ用プロンプトを生成するケース。owner の `as const` は
// 型を string ではなくリテラル型 'native' に固定するための TypeScript 構文。
function nativeMemoryInput(
  ctx: AgentLoopContext,
): PromptRenderInputs['memory'] {
  return freezeInput({
    owner: 'native' as const,
    cacheVariant: 'native:types=skill',
    versionForBundle: () => 'skill',
    computeForBundle: (bundle) => loadAutoMemoryPrompt(ctx.config, bundle),
  });
}

/** SDK surface 可以自带 memory prompt，也可以完全关闭 memory。 （SDK 経由の利用では、メモリ用プロンプトを SDK 側が持ち込むことも、メモリを完全に無効化することもできる。） */
// 【補足】SdkMemoryPromptState（./types.ts）の owner で分岐する:
// - 'none'   → undefined（メモリ節を出さない）
// - 'native' → CLI 内蔵メモリを使う
// - 'sdk'    → SDK が渡したプロンプト（prompt）か、bundle 別のプロンプト（promptsByBundle）を使う。
// `'prompt' in state` は TypeScript の型の絞り込み（narrowing）で、ユニオン型のどの形かを判定している。
function sdkMemoryInput(
  state: SdkMemoryPromptState,
  ctx: AgentLoopContext,
): PromptRenderInputs['memory'] {
  if (state.owner === 'none') return undefined;
  if (state.owner === 'native') return nativeMemoryInput(ctx);
  return freezeInput({
    owner: 'sdk' as const,
    cacheVariant: `sdk:${state.shapeKey}`,
    versionForBundle: () =>
      'prompt' in state ? (state.version ?? 'custom') : 'skill',
    // SDK 明确提供的 prompt 原样复用；缺省 prompt 时由 CLI 生成两种 bundle。
    // SDK が明示的に渡したプロンプトはそのまま使う。渡されていない場合は CLI が
    // 2 種類の bundle（full / lean）向けに生成したものを使う。
    computeForBundle: (bundle) =>
      'prompt' in state ? state.prompt : state.promptsByBundle[bundle],
  });
}

/** Recomputed before prompt assembly so memory-only rollbacks do not refresh other sections. （プロンプト組み立ての直前に毎回作り直す。メモリだけの変更・巻き戻しで他の section まで再計算されないようにするため。） */
// 【補足】./turn-prompt-resolver.ts の createTurnPromptResolver() が返す resolver 内で
// ターンごとに呼ばれる。SDK surface かつ source='default' のときだけ SDK のメモリ設定を
// 尊重し、それ以外（TUI / headless など）は常に native メモリを使う。
export function createMemoryPromptInput(
  ctx: AgentLoopContext,
  source: AssembledPromptSource,
  surface: PromptSurface,
  sdkMemoryState: SdkMemoryPromptState = { owner: 'native' },
): PromptRenderInputs['memory'] {
  return source === 'default' && surface === 'sdk'
    ? sdkMemoryInput(sdkMemoryState, ctx)
    : nativeMemoryInput(ctx);
}

// 【補足】システムプロンプト組み立て用の入力一式（PromptRenderInputs）を生成するメイン関数。
// ./turn-prompt-resolver.ts の prepareAssembledSource() からターン開始時に 1 回呼ばれる。
// 処理の流れ:
// 1. ツールレジストリから有効なツール名、スキルマネージャから利用可能スキルの有無を取得
// 2. 言語設定・出力スタイル設定があれば、それぞれの節の入力を作る
// 3. メモリ入力を作り、hostCapabilities（ホストが提供する機能: 圧縮/メモリ/ワークフロー）を決める
// 4. Code Mode の公開設定、Session guidance、Using tools 節の入力を作る
// 5. すべて freeze して返す（存在しない入力はスプレッド構文 `...(cond ? {...} : {})` で省く）
export function createPromptRenderInputs(
  agentLoopContext: AgentLoopContext,
  source: AssembledPromptSource,
  surface: PromptSurface,
  sdkMemoryState: SdkMemoryPromptState = { owner: 'native' },
): PromptRenderInputs {
  const { config } = agentLoopContext;
  const enabled = new Set(agentLoopContext.toolRegistry.getAllToolNames());
  const skillsAvailable =
    config.getSkillManager().getModelVisibleSkills().length > 0;
  const agentTool = asAgentPolicyView(
    agentLoopContext.toolRegistry.getTool?.(AGENT_TOOL_NAME),
  );
  // 这个开关只压制「推荐」，不影响 dispatch：Explore 仍可被显式调用，只是
  // 不再出现在 system prompt 的指引里。attachments/normalize.ts 对 plan-mode
  // 提醒做同样的区分。
  // このフラグは「推奨（ガイダンス）」を抑止するだけで、実際の呼び出し（dispatch）には影響しない。
  // Explore エージェントは明示的に指定すれば引き続き使えるが、system prompt の指示には
  // 出てこなくなる。attachments/normalize.ts の plan-mode リマインダーも同じ区別をしている。
  const exploreAgentGuidance =
    !areExplorePlanAgentsDisabled() &&
    agentTool?.isAgentTypeAvailable(EXPLORE_AGENT_NAME) === true;
  const interactive = surface === 'local_tui';

  // 【補足】言語設定がある場合だけ「# Language」節（常にその言語で応答し、アクセント記号等を
  // 省略しない、という LLM への指示）を作る。cacheVariant に言語名を使うので、言語を
  // 切り替えるとこの節だけが再計算される。
  const language = config.getLanguage();
  const outputStyle = config.getOutputStyle?.();
  const languageInput = language
    ? freezeInput({
        cacheVariant: language,
        compute: () =>
          `# Language\nAlways respond in ${language}. Use ${language} for all explanations, comments, and communications with the user. Technical terms and code identifiers should remain in their original form.\nMaintain full orthographic correctness for ${language}, including all required diacritical marks, accents, and special characters. Never substitute accented characters with their ASCII equivalents (e.g., never write "nao" for "não", "fur" for "für", or "loeschen" for "löschen").`,
      })
    : undefined;
  const outputStyleInput = outputStyle
    ? freezeInput({
        cacheVariant: outputStyle.name,
        keepCodingInstructions: outputStyle.keepCodingInstructions !== false,
        compute: () =>
          `# Output Style: ${outputStyle.name}\n${outputStyle.prompt}`,
      })
    : undefined;

  const memory = createMemoryPromptInput(
    agentLoopContext,
    source,
    surface,
    sdkMemoryState,
  );

  // 【補足】hostCapabilities は section descriptor の requiredCapabilities と照合され、
  // 必要な機能がないホストでは該当 section が出力されない（system-prompt-assembler.ts の isEligible）。
  // 'compression'（会話圧縮）は常に提供。sort() するのは順序の揺れでキャッシュが変わらないようにするため。
  const hostCapabilities: PromptHostCapability[] = ['compression'];
  if (memory) hostCapabilities.push('memory');
  if (enabled.has(WORKFLOW_TOOL_NAME)) hostCapabilities.push('workflows');
  hostCapabilities.sort();

  // 【補足】Code Mode ツールが登録されていればレジストリの公開設定を使い、なければ 'off'。
  // `a && b || 'off'` は「a が偽、または b が偽値なら 'off'」という JavaScript の短絡評価の慣用句。
  const codeMode: CodeModeSetting =
    (enabled.has(CODE_MODE_TOOL_NAME) &&
      agentLoopContext.toolRegistry.getCodeModeExposure()) ||
    'off';
  // The cache key and the rendered text must be derived from the same inputs,
  // so they read one shape instead of two copies of the same literal.
  //
  // 日本語
  // キャッシュキーと描画テキストは同じ入力から導出しなければならないので、同じリテラルを
  // 2 か所に書くのではなく、1 つのオブジェクト（toolCapabilities）を両方が読むようにしている。
  // 【補足】ずれると「入力が変わったのにキーが同じ → 古い本文が使われ続ける」不具合になる。
  const toolCapabilities = {
    enabled,
    skillsAvailable,
    exploreAgentGuidance,
    forkAgentGuidanceEnabled:
      isAgentSessionsEnabled() &&
      agentTool?.isAgentTypeAvailable(FORK_SUBAGENT_TYPE) === true,
    interactive,
    userResourceDir: getConfigHomeDir(),
  };
  const sessionGuidance = freezeInput({
    cacheVariant: createToolCapabilityShape(toolCapabilities),
    computeForBundle: (bundle: PromptBundle, skillApplicabilityGuidance = false) =>
      renderSessionGuidance(toolCapabilities, bundle, skillApplicabilityGuidance),
  });
  // 与 sessionGuidance 同一套做法：缓存键只编码这一节真正读到的输入，
  // 而不是整份工具名清单（清单会因 MCP 工具而很长，且大部分与本节无关）。
  // sessionGuidance と同じ方針: キャッシュキーには、この節が実際に読む入力だけを含め、
  // ツール名の全リストは含めない（MCP ツールでリストは長くなり、大半はこの節と無関係なため）。
  const usingTools = freezeInput({
    cacheVariant: [
      `task_create=${enabled.has(TASK_CREATE_TOOL_NAME) ? 1 : 0}`,
      `write_todos=${enabled.has(WRITE_TODOS_TOOL_NAME) ? 1 : 0}`,
      `code_mode=${codeMode}`,
    ].join(';'),
    compute: () => renderUsingToolsSection(enabled, codeMode),
  });
  return Object.freeze({
    ...(languageInput ? { language: languageInput } : {}),
    ...(outputStyleInput ? { outputStyle: outputStyleInput } : {}),
    usingTools,
    codeMode,
    hostCapabilities: Object.freeze(hostCapabilities),
    ...(memory ? { memory } : {}),
    sessionGuidance,
  });
}
