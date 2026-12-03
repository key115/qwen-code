/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Shared inline skill activation logic — extracted from
 * `ActivateSkillToolInvocation.execute()` so both the slash-command path
 * (`SkillCommandLoader`) and the model-invoked path (`activate-skill.ts`)
 * share the same deterministic processing.
 *
 * Arguments are always passed as function parameters, never through model
 * inference.
 *
 * 日本語
 * インライン skill 起動（activation）の共通ロジック。もともと
 * `ActivateSkillToolInvocation.execute()` にあった処理を切り出したもので、スラッシュコマンド経由
 * （`SkillCommandLoader`）とモデルが呼ぶ経路（`activate-skill.ts`）の両方が、同じ決定的な
 * （deterministic: 同じ入力なら同じ結果になる）処理を共有できるようにしている。
 *
 * 引数は常に関数の引数として渡され、モデルの推論を通じて渡されることはない。
 */

// 【補足】このファイルの役割: skill（SKILL.md などで定義された手順書）を「今この会話で有効にする」処理。
// 具体的には次を行う:
//  1. skill の存在・無効化・モデル起動禁止のチェック
//  2. 本文（body）の生成: $ARGUMENTS 等の置換、本文中に埋め込まれたシェルコマンド（!`cmd` など）の実行
//  3. 使用回数の記録、frontmatter に書かれた hooks の登録、SkillManager への起動状態の保存
//  4. 同じ本文が既に会話履歴にある場合は短いリマインダーに置き換え（トークン節約の重複排除）
//  5. モデルに注入するメッセージ（メタデータ XML タグ + 本文）と UI 表示用文字列を返す
// 主な呼び出し元: packages/harness/core/src/tools/activate-skill.ts（モデルの Skill ツール呼び出し）、
// packages/harness/cli/src/services/SkillCommandLoader.ts（/skill-name 形式のスラッシュコマンド）、
// selectedSkillActivation.ts（ユーザーが UI で選んだ skill）、agents/run-agent.ts（サブエージェントへの skill 注入）。

import { substituteSkillBody } from '../utils/argumentSubstitution.js';
import { getCwd } from '../utils/Shell.js';
import {
  executeShellCommandsInPrompt,
  SHELL_BLOCK_PATTERN,
  SHELL_INLINE_PATTERN,
} from '../utils/promptShellExecution.js';
import { ShellExecutionService } from '../services/shellExecutionService.js';
import {
  DEFAULT_SHELL_TYPE,
  type ShellType,
} from '../utils/shell/shellProvider.js';
import {
  clearFrontmatterHooks,
  registerFrontmatterHooks,
} from '../hooks/sessionHooks.js';
import {
  COMMAND_NAME_TAG,
  COMMAND_MESSAGE_TAG,
  SKILL_FORMAT_TAG,
  buildSlashCommandMetadata,
} from '../constants/xmlTags.js';
import { ToolErrorType } from '../tools/tool-error.js';
import type { Config } from '../config/config.js';
import type { AgentLoopContext } from '../config/agent-loop-context.js';
import type { Message } from '../protocol/transcript/message.js';
import { findSkillBodyInHistory } from './skillBodyInHistory.js';
import type { SkillDefinition } from '@qwen-code/resource';
import { isWorkflowSkill } from '../workflows/workflow-skills.js';
import { POWERSHELL_TOOL_NAME, SHELL_TOOL_NAME } from '../tools/tool-names.js';
import { AGENT_TOOL_NAME } from '../tools/definitions/base-declarations.js';
import { canSpawnSubagentAtDepth } from '../agents/subagent-limits.js';

// ============================================================================
// Public types
// （外部に公開する型の定義）
// ============================================================================

export interface InlineSkillActivationResult {
  /** Safe counters forwarded to the existing Skill activation event. （既存の Skill 起動イベント（テレメトリ）に渡す、送っても安全なカウンタ類） */
  dedupTelemetry?: Record<string, unknown>;
  /** Invocation metadata kept separate from the hidden Skill instructions. （起動メタデータ。非表示の Skill 指示本文とは分けて保持する） */
  metadataContent: string;
  /** The skill content to inject as a user message (includes metadata + body + resources). （ユーザーメッセージとして注入する skill 内容。メタデータ + 本文 + リソースを含む） */
  userMessageContent: string;
  /** Instructions or a re-invocation reminder, without invocation metadata. （指示本文、または再起動時のリマインダー。起動メタデータは含まない） */
  skillBodyContent: string;
  /** Short success text the LLM sees as the tool result. （LLM がツール結果として見る短い成功メッセージ） */
  llmContent: string;
  /** Detailed display text shown in the UI. （UI に表示する詳細テキスト） */
  returnDisplay: string;
  /** Skill-defined model/effort overrides (for contextModifier in tool path). （skill が指定するモデル/effort の上書き。ツール経路の contextModifier で使う） */
  skillOverrides?: { model?: string; effort?: string };
  /** Mark the injected user message as meta (model-visible, UI-hidden). （注入するユーザーメッセージを meta 扱いにする。モデルには見えるが UI には出さない） */
  isMeta?: boolean;
}

export interface InlineSkillActivationError {
  errorMessage: string;
  errorType: ToolErrorType;
}

// 【補足】判別可能なユニオン型（discriminated union）。`ok` が true なら result、false なら error を持つ。
// 呼び出し側で `if (outcome.ok)` と書くと、TypeScript がブロック内で型を自動的に絞り込む。
// Java なら Result<T, E> 型のようなもので、例外を投げずに失敗を値として返す設計。
export type InlineSkillActivationOutcome =
  | { ok: true; result: InlineSkillActivationResult }
  | { ok: false; error: InlineSkillActivationError };

export interface InlineSkillActivationOptions {
  /** History owned by the caller; defaults to the main session. （呼び出し側が持つ会話履歴。省略時はメインセッション） */
  context?: Pick<AgentLoopContext, 'agentId' | 'getConversationMessages'>;
  toolNames?: readonly string[];
  /** Current caller depth; exact forks may retain Agent schemas at the cap. （呼び出し元のサブエージェントの深さ。完全なフォーク（exact fork）は上限に達していても Agent ツールのスキーマを保持し得る） */
  agentDepth?: number;
  shellPermissionCheck?: ShellPermissionCheck;
  /** Skip the `disableModelInvocation` check (slash-command path). （`disableModelInvocation` のチェックを省略する。スラッシュコマンド経路用） */
  skipDisableModelInvocationCheck?: boolean;
  /** Mark this activation as originating from a slash command (affects XML tag format). （スラッシュコマンド由来の起動であることを示す。XML タグの形式が変わる） */
  isSlashCommand?: boolean;
}

/**
 * Optional callback to check whether a shell command is permitted before
 * execution. Returns `true` if allowed, `false` to block.
 *
 * 日本語
 * シェルコマンドを実行する前に許可されているかを確認する任意のコールバック。
 * 許可なら `true`、ブロックするなら `false` を返す。
 */
export type ShellPermissionCheck = (
  command: string,
  shellType?: ShellType,
) => Promise<boolean>;

/** Skill grants can allow preprocessing, but cannot remove a parent's denies/clamp. （skill の許可設定（allowedTools）は前処理のシェル実行を許可できるが、親が持つ拒否ルールや制限（clamp）を取り除くことはできない） */
// 【補足】skill 本文に埋め込まれたシェルコマンドを、通常の Shell / PowerShell ツールと同じ
// 権限判定（permission.check）にかける ShellPermissionCheck を作る。
// skill の frontmatter の allowedTools は skillRules.grants として「追加の許可」に渡されるだけで、
// 既存の deny ルールは上書きされない（スプレッド構文 `...declared` で親の設定を引き継ぐ）。
// permission がない（権限サービス未初期化）場合は安全側に倒して常に拒否する。
export function createSkillShellPermissionCheck(
  config: Config,
  skill: SkillDefinition,
  context?: AgentLoopContext,
): ShellPermissionCheck | undefined {
  const permission = context ? context.permission : config.permission;
  return async (command, executionShell) => {
    if (!permission) return false;
    const declared = context?.permissionContext?.();
    const toolName =
      (executionShell ?? skill.shell ?? DEFAULT_SHELL_TYPE) === 'powershell'
        ? POWERSHELL_TOOL_NAME
        : SHELL_TOOL_NAME;
    const decision = await permission.check(
      {
        toolName,
        input: { command },
        toolUseId: `skill:${skill.name}:shell`,
      },
      {
        ...declared,
        ...(skill.allowedTools?.length
          ? {
              skillRules: {
                ...declared?.skillRules,
                grants: skill.allowedTools,
              },
            }
          : undefined),
      },
    );
    // This preprocessor executes the original text, not approval-time rewrites.
    // この前処理は元のコマンド文字列をそのまま実行し、承認時に書き換えられたコマンドは実行しない。
    // 【補足】そのため、権限判定がコマンドを書き換えて許可した場合（input.command が変わった場合）は
    // 「許可」とみなさない。承認した内容と実際に実行する内容のずれを防ぐセキュリティ上の措置。
    return decision.kind === 'allow' && decision.input['command'] === command;
  };
}

// ============================================================================
// Shared metadata helpers
// （共通のメタデータ生成ヘルパー）
// ============================================================================

/**
 * Build the XML metadata tags prepended to skill content.
 * Used by both inline activation and subagent skill injection.
 *
 * Model-invoked / subagent: `<command-message>` + `<command-name>` + `<skill-format>true`
 * Slash-command:            `<command-message>` + `<command-name>/name` + optional `<command-args>`
 *
 * 日本語
 * skill 内容の先頭に付ける XML メタデータタグを組み立てる。
 * インライン起動とサブエージェントへの skill 注入の両方で使われる。
 *
 * モデル起動 / サブエージェント: `<command-message>` + `<command-name>` + `<skill-format>true`
 * スラッシュコマンド:            `<command-message>` + `<command-name>/name` + 任意で `<command-args>`
 *
 * 【補足】このタグにより、会話履歴上で「どの skill が起動されたか」をモデルや UI・圧縮処理が識別できる。
 */
export function buildSkillMetadataTags(
  skillName: string,
  options?: { isSlashCommand?: boolean; args?: string },
): string {
  const isSlash = options?.isSlashCommand ?? false;
  if (isSlash) {
    return buildSlashCommandMetadata(skillName, options?.args);
  }
  const parts = [
    `<${COMMAND_MESSAGE_TAG}>${skillName}</${COMMAND_MESSAGE_TAG}>`,
    `<${COMMAND_NAME_TAG}>${skillName}</${COMMAND_NAME_TAG}>`,
  ];
  parts.push(`<${SKILL_FORMAT_TAG}>true</${SKILL_FORMAT_TAG}>`);
  return parts.join('\n');
}

// ============================================================================
// Module-level helper functions (extracted from ActivateSkillToolInvocation)
// （モジュールレベルのヘルパー関数。ActivateSkillToolInvocation から切り出したもの）
// ============================================================================

/**
 * Exported so `subagent-tool.ts` can reuse it for skill loading (Step 5).
 *
 * 日本語
 * `subagent-tool.ts` が skill の読み込み（Step 5）で再利用できるように export している。
 *
 * 【補足】skill の本文（モデルに渡す指示テキスト）を生成する。分岐は 3 通り:
 *  1. skill.getBody がある（同梱の bundled skill）: 関数で動的に本文を作る。
 *     サブエージェントをこれ以上起動できない深さなら、利用可能ツール一覧から Agent ツールを除く。
 *  2. 管理者設定でシェル実行が無効（かつ組み込み skill でない）: 引数置換後、埋め込みシェルを
 *     「無効化された」旨のプレースホルダーに置き換える。
 *  3. それ以外: 引数置換後、埋め込みシェルを実際に実行してその出力で置き換える。
 * 【注意: 実装との差異】コメントは `subagent-tool.ts` とあるが、現在 agents/subagent-tool.ts からの
 * 呼び出しはなく、agents/run-agent.ts と tools/activate-skill.ts から呼ばれている。
 */
export async function prepareSkillBody(
  config: Config,
  skill: SkillDefinition,
  skillName: string,
  skillDir: string,
  args?: string,
  shellPermissionCheck?: ShellPermissionCheck,
  options?: InlineSkillActivationOptions,
): Promise<string> {
  // Dynamic body generator (bundled skills) — bypasses static template pipeline.
  // 動的な本文生成関数（同梱 skill 用）。静的テンプレートの処理パイプラインを通らない。
  if (skill.getBody) {
    const toolNames =
      options?.toolNames ??
      config
        .getToolRegistry()
        .getFunctionDeclarations(config.getModel())
        .flatMap((tool) => (tool.name ? [tool.name] : []));
    const context = {
      skillDir,
      sessionId: config.getSessionId?.() ?? '',
      toolNames: canSpawnSubagentAtDepth(options?.agentDepth ?? 0)
        ? toolNames
        : toolNames.filter((name) => name !== AGENT_TOOL_NAME),
    };
    return skill.getBody(args, context);
  }

  const rawSkillBody = substituteSkillBody(skill, {
    args,
    skillDir,
    sessionId: config.getSessionId?.() ?? '',
    pluginPath: skill.pluginPath,
    pluginId: skill.pluginId,
  });

  // SK54: If disableSkillShellExecution is set, replace shell commands with
  // a placeholder instead of executing them. Built-in skills are exempt.
  // SK54: disableSkillShellExecution が設定されていれば、シェルコマンドを実行せずに
  // プレースホルダーへ置き換える。組み込み skill は対象外（常に実行される）。
  if (config.isSkillShellExecutionDisabled() && !skill.isBuiltin) {
    return replaceShellCommandsWithPlaceholder(rawSkillBody);
  }

  return executeShellInjection(
    config,
    rawSkillBody,
    skillName,
    skill.shell,
    shellPermissionCheck,
  );
}

/**
 * Builds the model-visible prompt for a skill. A filesystem-backed skill's
 * base directory is resource-location metadata, not a filesystem permission
 * grant. Built-in skills are programmatic and have no resource root to expose.
 *
 * 日本語
 * skill のモデル向けプロンプトを組み立てる。ファイルシステム上にある skill のベースディレクトリは
 * 「リソースの場所」を示すメタデータであり、ファイルシステムへのアクセス許可を与えるものではない。
 * 組み込み skill はプログラムで定義されていて公開すべきリソースのルートがない。
 *
 * 【補足】先頭に「Base directory for this skill: ...」を付けることで、本文中の相対パス
 * （例: scripts/run.sh）をモデルが正しく解決できるようにしている。
 */
export function buildSkillPromptContent(
  skill: SkillDefinition,
  skillBody: string,
): string {
  if (skill.isBuiltin || isWorkflowSkill(skill)) {
    return skillBody;
  }

  return `Base directory for this skill: ${skill.skillRoot}\n\n${skillBody}`;
}

/** Elide only a complete, byte-identical copy still in the caller's context. （呼び出し元のコンテキストにバイト単位で完全に同一のコピーが残っている場合に限り、本文を省略する） */
// 【補足】同じ skill を同じ会話で繰り返し起動したとき、長い本文を何度も注入すると
// コンテキストウィンドウ（トークン）を浪費する。そこで:
//  - 前回のレンダリング結果（previousContent）と完全一致し、
//  - 会話履歴に本文そのもの（'body'）が残っていれば「上に読み込み済み」という短文に置換、
//  - 圧縮（compaction）後のリマインダー添付（'attachment'）として残っていれば「新しい起動なので
//    セットアップ手順も含めて実行せよ」という短文に置換する。
// どちらでもなければ（圧縮で消えた等）本文をそのまま返す。
function elideUnchangedSkillBody(
  skillName: string,
  content: string,
  args: string | undefined,
  messages: readonly Message[],
  previousContent: string | undefined,
): string {
  if (!content || previousContent !== content) {
    return content;
  }

  const copy = findSkillBodyInHistory(messages, content);
  if (copy === 'body') {
    return `Skill /${skillName} is already loaded above; instructions unchanged. Follow those instructions for this invocation.${args ? ` Arguments: ${args}` : ''}`;
  }
  if (copy === 'attachment') {
    // Compact reminders describe historical invocations and explicitly forbid
    // repeating setup. Make the new invocation unambiguous when reusing one.
    // 圧縮時のリマインダーは過去の起動を説明するもので、セットアップの繰り返しを明示的に禁じている。
    // それを再利用する場合は、今回が新しい起動であることを曖昧さなく伝える。
    return `Skill /${skillName} was loaded earlier (see the invoked-skills reminder above); this is a new invocation. Follow those instructions now, including any setup steps.${args ? ` Arguments: ${args}` : ''}`;
  }
  return content;
}

/**
 * Execute embedded shell commands in a skill body text.
 *
 * 日本語
 * skill 本文テキストに埋め込まれたシェルコマンドを実行する。
 *
 * 【補足】executeShellCommandsInPrompt() が本文中のシェル記法を見つけるたびにコールバックを呼び、
 * その戻り値（コマンド出力）で記法を置き換える。各コマンドは:
 *  1. 権限チェック（拒否なら例外 → skill 起動全体が失敗）
 *  2. ShellExecutionService で実行（30 秒タイムアウト、cd 禁止、フォアグラウンドのみ、pager=cat で
 *     less 等の対話ページャを無効化）
 *  3. 失敗（exit code 非 0 等）なら例外、成功なら前後の空白を除いた出力を返す
 */
async function executeShellInjection(
  config: Config,
  body: string,
  skillName: string,
  shellType?: ShellType,
  shellPermissionCheck?: ShellPermissionCheck,
): Promise<string> {
  return executeShellCommandsInPrompt(
    body,
    async (command: string) => {
      const executionShell = shellType ?? DEFAULT_SHELL_TYPE;
      // Check permission before execution
      // 実行前に権限を確認する
      if (shellPermissionCheck) {
        const allowed = await shellPermissionCheck(command, executionShell);
        if (!allowed) {
          throw new Error(
            `Shell command permission denied for skill "${skillName}": ${command}`,
          );
        }
      }

      const shellConfig = config.getShellExecutionConfig();
      const { result: resultPromise } = await ShellExecutionService.execute(
        command,
        getCwd(),
        () => {}, // no streaming output needed （逐次出力は不要）
        AbortSignal.timeout(30_000), // 30s timeout per command （コマンドごとに 30 秒のタイムアウト）
        {
          ...shellConfig,
          shellType: executionShell,
          sessionId: config.getSessionId?.() ?? 'default',
          pager: 'cat',
          preventCwdChanges: true,
          foregroundOnly: true,
        },
      );
      const result = await resultPromise;
      if (result.error) {
        throw new Error(
          `Command failed (exit ${result.exitCode}): ${result.output || result.error.message}`,
        );
      }
      return result.output?.trim() ?? '';
    },
    skillName,
  );
}

/**
 * SK54: Replace shell injection markers with a policy-disabled placeholder.
 *
 * 日本語
 * SK54: シェル埋め込みの記法を「ポリシーにより無効」というプレースホルダーに置き換える。
 * 【補足】ブロック形式を先に置換し、インライン形式（!`...`）が残っている場合だけ追加で置換する。
 */
function replaceShellCommandsWithPlaceholder(body: string): string {
  const DISABLED_MSG = '[shell command execution disabled by policy]';
  let result = body.replace(SHELL_BLOCK_PATTERN, DISABLED_MSG);
  if (result.includes('!`')) {
    result = result.replace(SHELL_INLINE_PATTERN, DISABLED_MSG);
  }
  return result;
}

// ============================================================================
// Main shared function
// （共通のメイン関数）
// ============================================================================

/**
 * Execute inline skill activation logic shared by both paths:
 * - Slash command path (`SkillCommandLoader`)
 * - Model invocation path (`ActivateSkillToolInvocation`)
 *
 * Performs all side effects: activateSkill, registerPolicies and registerHooks.
 * Returns the fully rendered skill content and display strings.
 *
 * 日本語
 * 両経路で共有するインライン skill 起動処理:
 * - スラッシュコマンド経路（`SkillCommandLoader`）
 * - モデル起動経路（`ActivateSkillToolInvocation`）
 *
 * activateSkill、ポリシー登録、hooks 登録といった副作用をすべて実行し、
 * 完全にレンダリングされた skill 内容と表示用文字列を返す。
 *
 * 【補足】処理順序が重要: 本文の生成（シェル実行を含む）が成功した後で初めて使用記録・hooks 登録・
 * 起動状態の保存を行う。途中で例外になった場合に「起動したことになっている」中途半端な状態を残さないため。
 * 【注意: 実装との差異】「registerPolicies」とあるが、この関数内にポリシー登録の処理はない
 * （allowedTools は下のコメントのとおり contextModifier 経由で伝播される）。
 */
export async function activateInlineSkill(
  config: Config,
  skillName: string,
  args?: string,
  options?: InlineSkillActivationOptions,
): Promise<InlineSkillActivationOutcome> {
  const skillManager = config.getSkillManager();
  const skill = skillManager.getSkill(skillName);

  // ── Validation ──────────────────────────────────────────────────────────
  // （入力された skill 名と skill の状態を検証する）
  if (!skill) {
    // Scope suggestions to what this caller may actually activate, so a retry
    // cannot land on a guaranteed rejection. A user may invoke skills the
    // model may not, hence the two different sets.
    // 候補として示す skill を、この呼び出し元が実際に起動できるものに絞る。再試行しても確実に
    // 拒否されるものを提示しないため。ユーザーはモデルが起動できない skill も起動できるので、
    // 2 種類の集合を使い分ける。
    const skills = options?.isSlashCommand
      ? skillManager.getDisplayableSkills()
      : skillManager.getModelVisibleSkills();
    const availableSkills = skills.map((s) => s.name).join(', ');
    const errorMessage = availableSkills
      ? `Skill "${skillName}" not found. Available skills are: ${availableSkills}`
      : `Skill "${skillName}" not found. No skills are available to activate.`;
    return {
      ok: false,
      error: { errorMessage, errorType: ToolErrorType.INVALID_TOOL_PARAMS },
    };
  }

  // 【補足】設定で無効化された skill。
  if (skill.disabled) {
    const errorMessage = `Skill "${skillName}" is unavailable.`;
    return {
      ok: false,
      error: { errorMessage, errorType: ToolErrorType.POLICY_VIOLATION },
    };
  }

  // 【補足】frontmatter で disable-model-invocation が指定された skill は、ユーザーのスラッシュコマンド
  // からのみ起動可能で、モデルの Skill ツール経由では起動できない。
  if (
    !options?.skipDisableModelInvocationCheck &&
    skill.disableModelInvocation
  ) {
    const errorMessage = `Skill "${skillName}" cannot be activated via the Skill tool due to disable-model-invocation`;
    return {
      ok: false,
      error: { errorMessage, errorType: ToolErrorType.POLICY_VIOLATION },
    };
  }

  const skillDir = skill.skillRoot;

  // ── Content building ────────────────────────────────────────────────────
  // （内容の組み立て）

  const skillBody = await prepareSkillBody(
    config,
    skill,
    skillName,
    skillDir,
    args,
    options?.shellPermissionCheck ??
      createSkillShellPermissionCheck(config, skill),
    options,
  );

  const skillBodyContent = buildSkillPromptContent(skill, skillBody);

  // Runtime state changes only after the Skill body has expanded successfully.
  // Slash commands, model tool calls, and structured user selection therefore
  // share the same activation boundary.
  // 実行時の状態変更は、Skill 本文の展開が成功した後にだけ行う。これによりスラッシュコマンド、
  // モデルのツール呼び出し、構造化されたユーザー選択のいずれも、同じ「起動の境界」を共有する。
  await skillManager.recordUsage(skill.name);

  // Skill allowedTools are propagated through the current query's context
  // modifier rather than mutating session-wide tool policy.
  // Skill の allowedTools は、セッション全体のツールポリシーを書き換えるのではなく、
  // 現在のクエリのコンテキスト修飾子（context modifier）を通じて伝播される。
  const hookSystem = config.getHookSystem?.();
  if (hookSystem) {
    const hookAgentId = `skill:${skillName}`;
    // Re-invocation replaces the Skill's hooks rather than appending duplicate
    // session registrations.
    // 再起動時は Skill の hooks を置き換える（セッションへの重複登録を積み増さない）。
    // 【補足】hookAgentId を `skill:<名前>` で固定しているので、clear → register で冪等になる。
    clearFrontmatterHooks(hookSystem, hookAgentId);
    if (skill.hooks && Object.keys(skill.hooks).length > 0) {
      registerFrontmatterHooks(
        hookSystem,
        hookAgentId,
        skill.hooks,
        false,
        true,
      );
    }
  }

  // Cache the full model-visible prompt so post-compact recovery preserves
  // the resource-location metadata together with the rendered instructions.
  // モデルに見せるプロンプト全体をキャッシュする。圧縮（compact）後の復元時に、レンダリング済みの
  // 指示とリソース位置のメタデータを一緒に保てるようにするため。
  // 【補足】activateSkill() で上書きする前に、前回の内容（previousContent）を取得しておき、
  // 後段の重複排除の比較に使う。
  const agentId = options?.context?.agentId ?? 'main';
  const previousContent = skillManager.getRenderedBody?.(skill.name, agentId);
  skillManager.activateSkill(skill.name, skillBodyContent, agentId);

  // Build skill overrides for contextModifier (model-invoked path)
  // contextModifier 用の skill 上書き設定を作る（モデル起動経路用）
  // 【補足】`...(cond ? {...} : {})` は条件付きでプロパティを追加する TypeScript/JS の定番イディオム。
  const skillModel = skill.model;
  const skillEffort = skill.effort;
  const hasOverrides = skillModel || skillEffort !== undefined;
  const skillOverrides = hasOverrides
    ? {
        ...(skillModel ? { model: skillModel } : {}),
        ...(skillEffort !== undefined ? { effort: String(skillEffort) } : {}),
      }
    : undefined;

  // For built-in skills, hide internal file system paths from users and LLM
  // 組み込み skill では、内部のファイルシステムパスをユーザーと LLM から隠す
  // 【注意: 実装との差異】このブロック自体は表示文字列を組み立てているだけで、パスの隠蔽は
  // buildSkillPromptContent() 側で行われている。
  const returnDisplayParts = [
    `Skill **${skillName}** activated.`,
    skill.model ? ` (preferred model: **${skill.model}**)` : '',
    skill.effort !== undefined ? ` (effort: **${skill.effort}**)` : '',
  ];

  // Build metadata tags.
  // メタデータタグを組み立てる。
  const isSlashCommand = options?.isSlashCommand ?? false;
  const metadataContent = buildSkillMetadataTags(skillName, {
    isSlashCommand,
    args,
  });

  // Compare after argument substitution and dynamic expansion. The activation
  // cache above must retain the full prompt for later compaction recovery.
  // 引数置換と動的展開の後の内容で比較する。上の起動キャッシュは、後の圧縮からの復元のために
  // 省略前の完全なプロンプトを保持していなければならない。
  // 【補足】savedChars は Array.from() でコードポイント単位（サロゲートペアを 1 文字扱い）で数えた、
  // 省略で節約できた文字数。テレメトリ（dedupTelemetry）に載せる。
  const context = options?.context ?? config;
  const injectedContent = elideUnchangedSkillBody(
    skill.name,
    skillBodyContent,
    args,
    context.getConversationMessages?.() ?? [],
    previousContent,
  );
  const dedupHit = injectedContent !== skillBodyContent;
  const userMessageContent = `${metadataContent}\n\n${injectedContent}`;
  const savedChars = dedupHit
    ? Array.from(skillBodyContent).length - Array.from(injectedContent).length
    : 0;

  return {
    ok: true,
    result: {
      dedupTelemetry: {
        skill_body_dedup_hit: dedupHit,
        skill_body_dedup_saved_chars: savedChars,
      },
      metadataContent,
      userMessageContent,
      skillBodyContent: injectedContent,
      llmContent: `Launching skill: ${skillName}`,
      returnDisplay: returnDisplayParts.join(''),
      skillOverrides,
      isMeta: true,
    },
  };
}
