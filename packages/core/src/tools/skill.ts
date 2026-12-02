/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { BaseDeclarativeTool, BaseToolInvocation, Kind } from './tools.js';
import { ToolNames, ToolDisplayNames } from './tool-names.js';
import type { ToolResult, ToolResultDisplay } from './tools.js';
import type { Content } from '@google/genai';
import type {
  Config,
  ModelInvocableCommandExecutorResult,
} from '../config/config.js';
import type { PermissionDecision } from '../permissions/types.js';
import type { SkillManager } from '../skills/skill-manager.js';
import { skillRestrictionNames, type SkillConfig } from '../skills/types.js';
import {
  getSkillSource,
  getTurnSkillSnapshot,
  type TurnSkillSnapshot,
} from '../skills/turn-skill-snapshot.js';
import {
  logSkillLaunch,
  recordSkillInvocation,
  SkillLaunchEvent,
} from '../telemetry/index.js';
import path from 'path';
import { createDebugLogger } from '../utils/debugLogger.js';
import { recordAutoSkillUsage } from '../skills/skill-curator.js';
import { getCurrentToolCallSource } from '../code-mode/tool-call-runtime.js';

// 【補足】このファイルの役割: モデルがスキル（SKILL.md で定義された手順書・専門知識）を読み込むための
// `skill` ツール（SkillTool）。packages/core/src/config/config.ts で registerLazy により遅延登録される
// （SkillManager を持たないサブエージェント用 Config では登録しない）。
// 主な流れ:
//   1. モデルが skill ツールを名前付きで呼ぶ → validateToolParams() で存在・有効性・paths: 条件をチェック
//   2. execute() でスキル本文（または MCP プロンプト等の「モデルが呼び出せるコマンド」）を読み込み、
//      ベースディレクトリ付きの本文を LLM 向けコンテンツとして返す（skill-utils.ts の buildSkillLlmContent）
//   3. スキルの副作用（allowedTools の自動許可ルール、hooks）を applySkillSideEffects() で適用
//   4. 同じスキルを二重に注入しないよう、読み込み済みスキルを追跡する（履歴の圧縮等でクリアされる）
// ツール説明は静的で、利用可能スキルの一覧は <system-reminder> として別途注入される（プロンプトキャッシュ対策）。
// 関連: packages/core/src/skills/skill-manager.ts（スキルの発見・有効化）、skill-utils.ts（共通処理）。

const debugLogger = createDebugLogger('SKILL');

// 【補足】skill = 呼び出すスキル（またはコマンド）の名前、args = モデルが呼び出せるスラッシュコマンドに渡す任意の引数。
export interface SkillParams {
  skill: string;
  args?: string;
}

// Re-export for backward compatibility
// 後方互換性のための再エクスポート（以前はこのファイルで定義されていたため）
export { buildSkillLlmContent } from './skill-utils.js';
import {
  buildSkillLlmContent,
  applySkillSideEffects,
  ReviewWorkflowActivationError,
  collectAvailableSkillEntries,
  clearCollectedSkillEntriesCache,
  skillModelInvocationBlock,
} from './skill-utils.js';

/**
 * Static description for the Skill tool. The live list of available skills is
 * deliberately NOT embedded here — it is injected as an `<available_skills>`
 * `<system-reminder>` in the startup prelude (see `environmentContext`) and
 * refreshed via per-turn deltas. Keeping this description constant for the whole
 * session means skill changes never mutate the tools block, which sits at the
 * front of the tools → system → messages prompt-cache prefix. Mirrors Claude
 * Code's static SkillTool prompt ("Available skills are listed in
 * system-reminder messages in the conversation").
 *
 * 日本語
 * Skill ツールの静的な説明文。利用可能なスキルのライブ一覧は意図的にここへ埋め込まない — それは起動時の
 * 前置き（prelude）に `<available_skills>` の `<system-reminder>` として注入され（`environmentContext` を参照）、
 * ターンごとの差分で更新される。この説明をセッション全体で一定に保つことで、スキルが変わってもツールブロックは
 * 変化しない。ツールブロックは「tools → system → messages」というプロンプトキャッシュのプレフィックスの先頭に
 * あるためである。Claude Code の静的な SkillTool プロンプト（「利用可能なスキルは会話中の system-reminder
 * メッセージに列挙される」）と同じ方式。
 */
const SKILL_TOOL_DESCRIPTION = `Execute a skill within the main conversation

<skills_instructions>
When users ask you to perform tasks, check if any of the available skills can help complete the task more effectively. Skills provide specialized capabilities and domain knowledge.

How to invoke:
- Use this tool with the skill name only (no arguments)
- Name the skill exactly as it appears in the available-skills listing; do not shorten or guess a spelling.
- Examples:
  - \`skill: "pdf"\` - invoke the pdf skill
  - \`skill: "xlsx"\` - invoke the xlsx skill
  - \`skill: "ms-office-suite:pdf"\` - invoke the pdf skill owned by the ms-office-suite extension
  - \`skill: "mcp-prompt", args: "topic"\` - invoke a model-invocable command with arguments

Important:
- Available skills are listed in <system-reminder> messages in the conversation; only use skills listed there.
- A skill provided by an extension is registered as \`<extensionName>:<skillName>\` (e.g. \`ms-office-suite:pdf\`), so two extensions offering the same authored name are two different skills. Personal, project, and bundled skills keep the single name their author wrote and are never prefixed.
- When a skill is relevant, you must invoke this tool IMMEDIATELY as your first action
- NEVER just announce or mention a skill in your text response without actually calling this tool
- This is a BLOCKING REQUIREMENT: invoke the relevant Skill tool BEFORE generating any other response about the task
- Do not invoke a skill that is already running
- Do not use this tool for built-in CLI commands (like /help, /clear, etc.)
- When executing scripts or loading referenced files, ALWAYS resolve absolute paths from skill's base directory. Examples:
  - \`bash scripts/init.sh\` -> \`bash /path/to/skill/scripts/init.sh\`
  - \`python scripts/helper.py\` -> \`python /path/to/skill/scripts/helper.py\`
  - \`reference.md\` -> \`/path/to/skill/reference.md\`
</skills_instructions>`;

/** Why resume declines to re-arm a skill the model could not invoke now. （モデルが今呼び出せないスキルを、再開時に再有効化しない理由の文言） */
const SKILL_RESTORE_BLOCK_REASONS = {
  disabled: 'it is disabled',
  inactive: 'its `paths:` activation has not fired',
  hidden: 'it is hidden from model invocation',
} as const;

function logSkillNotRestored(skill: SkillConfig, reason: string): void {
  // Emptiness, not truthiness: the parser assigns `{}` for an empty or
  // all-unknown `hooks:` block, and such a skill has nothing to lose.
  // truthy かどうかではなく空かどうかで判定する: パーサーは空、またはすべて未知の `hooks:` ブロックに `{}` を
  // 割り当てるが、そのようなスキルには失うもの（再適用されない副作用）が何もない。
  const declaresSideEffects =
    (skill.allowedTools?.length ?? 0) > 0 ||
    Object.keys(skill.hooks ?? {}).length > 0;
  if (declaresSideEffects) {
    debugLogger.warn(
      `Not re-applying the hooks and allowedTools of skill "${skill.name}" on resume: ${reason}.`,
    );
  }
}

/**
 * Skill tool that enables the model to access skill definitions. The tool keeps
 * an in-memory set of the currently available skills (for validation) but exposes
 * a static description to the model — the live listing reaches the model via the
 * startup-prelude snapshot and per-turn `<system-reminder>` deltas.
 *
 * 日本語
 * モデルがスキル定義にアクセスできるようにする Skill ツール。現在利用可能なスキルの集合を（検証用に）メモリ上に
 * 保持するが、モデルには静的な説明だけを公開する — ライブの一覧は、起動時前置きのスナップショットと
 * ターンごとの `<system-reminder>` の差分でモデルに届く。
 */
export class SkillTool extends BaseDeclarativeTool<SkillParams, ToolResult> {
  static readonly Name: string = ToolNames.SKILL;

  private skillManager: SkillManager;
  private availableSkills: SkillConfig[] = [];
  // Conditional skills (with `paths:`) that exist on disk but have not yet
  // been activated by a matching tool invocation. Tracked separately so
  // validateToolParams can give a distinct error message when the model
  // names one of these: "gated by paths:, access a matching file first"
  // instead of the generic "not found".
  //
  // 日本語
  // ディスク上に存在するが、一致するツール呼び出しによってまだ有効化されていない条件付きスキル（`paths:` 付き）。
  // モデルがこれらの名前を指定したときに、validateToolParams が汎用の「見つからない」ではなく
  // 「paths: で制限されている、先に一致するファイルにアクセスせよ」という別のエラーを出せるよう、別に追跡する。
  private pendingConditionalSkillNames: Set<string> = new Set();
  private modelInvocableCommands: ReadonlyArray<{
    name: string;
    description: string;
  }> = [];
  private hiddenSkillNames: Set<string> = new Set();
  // 【補足】以下は「既にコンテキストへ読み込んだスキル」の追跡用（同じ本文の二重注入を防ぐ）:
  //  - loadedSkillNames: 読み込み済みのスキル名
  //  - loadedTurnSkills: ターン固定スナップショットごとの読み込み済みスキル（スナップショットをキーにした WeakMap）
  //  - loadedSkillContents / loadedSkillContentByName: 読み込んだ本文。ファイル編集で本文が変わったかの判定に使う
  private loadedSkillNames: Set<string> = new Set();
  private loadedTurnSkills = new WeakMap<
    TurnSkillSnapshot,
    Map<string, symbol>
  >();
  private loadedSkillContents = new Map<string, string>();
  private loadedSkillContentByName = new Map<
    string,
    { content: string; restrictionNames: string[] }
  >();
  // Cleanup function returned by `addChangeListener`. Stored so per-agent
  // SkillTool instances (subagents share the parent's SkillManager) can
  // detach their listener at teardown — without this the SkillManager
  // accumulates listeners across subagent lifetimes, and each path
  // activation would serialize through every stale listener's refreshSkills run.
  //
  // 日本語
  // `addChangeListener` が返すクリーンアップ関数。エージェントごとの SkillTool インスタンス（サブエージェントは
  // 親の SkillManager を共有する）が終了時にリスナーを外せるよう保存しておく — これがないと SkillManager に
  // サブエージェントの生存期間をまたいでリスナーが溜まり続け、パス条件による有効化のたびに、古いリスナーすべての
  // refreshSkills 実行を順番に待つことになる。
  private removeChangeListener: () => void;

  constructor(private readonly config: Config) {
    // Initialize with a basic schema first
    // まず基本的なスキーマで初期化する
    const initialSchema = {
      type: 'object',
      properties: {
        skill: {
          type: 'string',
          description: 'The skill or command name. E.g., "pdf" or "xlsx"',
        },
        args: {
          type: 'string',
          description: 'Optional arguments for model-invocable slash commands.',
        },
      },
      required: ['skill'],
      additionalProperties: false,
      $schema: 'http://json-schema.org/draft-07/schema#',
    };

    super(
      SkillTool.Name,
      ToolDisplayNames.SKILL,
      SKILL_TOOL_DESCRIPTION, // Static; live skill list is injected via system-reminders. （静的。ライブのスキル一覧は system-reminder で注入される）
      Kind.Read,
      initialSchema,
      false, // isOutputMarkdown （出力を Markdown として扱わない）
      false, // canUpdateOutput （実行中の出力更新をしない）
    );

    const skillManager = config.getSkillManager();
    if (!skillManager) {
      throw new Error('SkillManager not available');
    }
    this.skillManager = skillManager;
    // Await-able so SkillManager.notifyChangeListeners can sequence on it:
    // matchAndActivateByPaths must not resolve until the runtime sets reflect
    // the newly activated skill, otherwise validateToolParams could reject a
    // skill that the same-turn <system-reminder> just announced as available.
    // (refreshSkills now only updates in-memory sets; it no longer mutates the
    // tool declaration or calls setTools — see SKILL_TOOL_DESCRIPTION.)
    //
    // 日本語
    // SkillManager.notifyChangeListeners がこれを待てる（await-able）ようにしておく: matchAndActivateByPaths は、
    // 実行時の集合が新しく有効化されたスキルを反映するまで解決してはならない。そうしないと、同じターンの
    // <system-reminder> が利用可能と告知したばかりのスキルを validateToolParams が拒否しうる。
    // （refreshSkills は現在メモリ上の集合を更新するだけで、ツール宣言を変更したり setTools を呼んだりはしない —
    // SKILL_TOOL_DESCRIPTION を参照。）
    this.removeChangeListener = this.skillManager.addChangeListener((options) =>
      this.refreshSkills(options),
    );

    // Populate the runtime sets asynchronously.
    // 実行時の集合を非同期に埋める。
    // 【補足】コンストラクタは async にできないため、await せずに起動だけする（fire-and-forget）。
    // refreshSkills 内でエラーを捕捉しているので、未処理の Promise 拒否にはならない。
    this.refreshSkills();
  }

  /**
   * Refreshes the in-memory runtime sets — `availableSkills`,
   * `pendingConditionalSkillNames`, `modelInvocableCommands` — that back
   * `validateToolParams` / `execute`. Invoked on construction and whenever the
   * SkillManager fires a change (skill-file edit, conditional activation, config
   * toggle, or MCP-prompt provider change).
   *
   * It deliberately does NOT mutate the tool declaration or call
   * `llmClient.setTools()`. The Skill tool's description is static
   * (`SKILL_TOOL_DESCRIPTION`), so the skill set no longer affects the tools
   * block — and the tools block is the front of the tools → system → messages
   * prompt-cache prefix, where any byte change invalidates the whole cached
   * prefix. These runtime sets are in-memory only and never serialized into a
   * request, so refreshing them is prompt-cache-neutral. The model's view of the
   * available skills comes from the `<available_skills>` snapshot in the startup
   * prelude plus per-turn `<system-reminder>` deltas.
   *
   * 日本語
   * `validateToolParams` / `execute` を支える、メモリ上の実行時集合 — `availableSkills`、
   * `pendingConditionalSkillNames`、`modelInvocableCommands` — を更新する。構築時と、SkillManager が変更を
   * 通知したとき（スキルファイルの編集、条件付き有効化、設定の切り替え、MCP プロンプト提供元の変更）に呼ばれる。
   *
   * ツール宣言を変更したり `llmClient.setTools()` を呼んだりは意図的にしない。Skill ツールの説明は静的
   * （`SKILL_TOOL_DESCRIPTION`）なので、スキルの集合はもはやツールブロックに影響しない — ツールブロックは
   * 「tools → system → messages」のプロンプトキャッシュのプレフィックスの先頭にあり、1 バイトでも変わると
   * キャッシュされたプレフィックス全体が無効になる。これらの実行時集合はメモリ上のみでリクエストに
   * シリアライズされないので、更新してもプロンプトキャッシュに影響しない。モデルから見た利用可能スキルは、
   * 起動時前置きの `<available_skills>` スナップショットとターンごとの `<system-reminder>` の差分から来る。
   * 【補足】あわせて、読み込み済みスキルのうち削除・無効化・本文変更されたものを追跡から外し、次回の呼び出しで
   * 再読み込みされるようにする（ただし発見エラーで一時的に見えないだけのスキルは、無効化リストに無い限り残す）。
   */
  async refreshSkills(options?: { throwOnError?: boolean }): Promise<void> {
    try {
      // Invalidate the memoization cache so this refresh picks up any
      // skill-set mutations (file edits, conditional activations, config
      // toggles) that occurred since the last collection.
      // メモ化キャッシュを無効化し、前回の収集以降に起きたスキル集合の変更（ファイル編集、条件付き有効化、
      // 設定の切り替え）をこの更新で拾えるようにする。
      clearCollectedSkillEntriesCache(this.skillManager);
      const collected = await collectAvailableSkillEntries(
        this.skillManager,
        this.config,
        { liveOnly: true },
      );
      const discoveredByName = new Map(
        (this.skillManager.getCachedSkills() ?? []).map((skill) => [
          skill.name,
          skill,
        ]),
      );
      const disabledNames = this.config.getDisabledSkillNames();
      for (const name of this.loadedSkillNames) {
        const skill = discoveredByName.get(name);
        const loaded = this.loadedSkillContentByName.get(name);
        if (
          !skill &&
          this.skillManager.hasDiscoveryErrors() &&
          !(loaded?.restrictionNames ?? skillRestrictionNames({ name })).some(
            (entry) => disabledNames.has(entry),
          )
        ) {
          continue;
        }
        if (
          !skill ||
          !this.config.isSkillEnabled(skill) ||
          loaded?.content !==
            buildSkillLlmContent(path.dirname(skill.filePath), skill.body)
        ) {
          this.loadedSkillNames.delete(name);
          this.loadedSkillContentByName.delete(name);
        }
      }
      this.availableSkills = collected.availableSkills;
      this.pendingConditionalSkillNames =
        collected.pendingConditionalSkillNames;
      this.modelInvocableCommands = collected.modelInvocableCommands;
      this.hiddenSkillNames = collected.hiddenSkillNames ?? new Set();
    } catch (error) {
      debugLogger.warn('Failed to load skills for Skills tool:', error);
      this.availableSkills = [];
      this.pendingConditionalSkillNames = new Set();
      this.modelInvocableCommands = [];
      this.hiddenSkillNames = new Set();
      if (options?.throwOnError) throw error;
    }
  }

  // 【補足】スキル名の検証。null なら OK、文字列ならそのエラーメッセージがモデルに返る。判定の順序:
  //  1. 必須フィールドの型チェック
  //  2. ターン固定スナップショットがあれば、それに基づいて判定（無効 / paths 未有効化 / 見つからない）
  //  3. ファイルベースのスキル → モデルが呼び出せるコマンド → ユーザーによる無効化 → paths 未有効化 → 見つからない
  // 見つからない場合は利用可能な名前の一覧を添えて、モデルが正しい名前で再試行できるようにする。
  override validateToolParams(params: SkillParams): string | null {
    // Validate required fields
    // 必須フィールドを検証する
    if (
      !params.skill ||
      typeof params.skill !== 'string' ||
      params.skill.trim() === ''
    ) {
      return 'Parameter "skill" must be a non-empty string.';
    }
    if (params.args !== undefined && typeof params.args !== 'string') {
      return 'Parameter "args" must be a string when provided.';
    }

    const snapshot = getTurnSkillSnapshot();
    if (snapshot) {
      const skill = this.findTurnSkill(snapshot, params.skill);
      if (skill && !skill.disableModelInvocation) {
        if (!this.config.isSkillEnabled(getSkillSource(skill))) {
          if (
            this.getModelInvocableCommands().some(
              (command) => command.name === params.skill,
            )
          )
            return null;
          return `Skill "${params.skill}" is disabled. Re-enable it via /skills or remove it from skills.disabled.`;
        }
        if (!this.skillManager.isSkillActive(skill)) {
          return `Skill "${params.skill}" is gated by path-based activation (paths: frontmatter) and is not yet available. Access a file matching its paths patterns first to activate it.`;
        }
        return null;
      }
      if (
        this.getModelInvocableCommands().some(
          (command) => command.name === params.skill,
        )
      ) {
        return null;
      }
      return `Skill "${params.skill}" not found.`;
    }

    // Check file-based skills
    // ファイルベースのスキルを確認する
    const skillExists = this.availableSkills.some(
      (skill) =>
        skill.name === params.skill && this.config.isSkillEnabled(skill),
    );
    if (skillExists) return null;

    // Check model-invocable commands (e.g. MCP prompts) listed in
    // <available_skills>. Consults the live provider — not just the cached
    // snapshot — because in interactive mode the provider is only attached
    // after CommandService initialisation resolves, which races SkillTool
    // construction: the constructor's refreshSkills() then reads a still-null
    // provider and caches an empty command set that is never refreshed unless
    // an unrelated SkillManager change event happens to fire (issue #9821).
    //
    // 日本語
    // <available_skills> に列挙される、モデルが呼び出せるコマンド（例: MCP プロンプト）を確認する。
    // キャッシュされたスナップショットだけでなくライブの提供元を参照する。対話モードでは提供元は CommandService の
    // 初期化完了後にしか設定されず、これが SkillTool の構築と競合するためである: コンストラクタの refreshSkills() は
    // まだ null の提供元を読んで空のコマンド集合をキャッシュし、無関係な SkillManager の変更イベントがたまたま
    // 発火しない限り更新されない（issue #9821）。
    const commandExists = this.getModelInvocableCommands().some(
      (cmd) => cmd.name === params.skill,
    );
    if (commandExists) return null;

    // Disabled-by-user branch — placed AFTER commandExists so a same-named
    // MCP prompt or file command can still pass validation. With the
    // `fileBasedSkillNames` exclusion in `refreshSkills`, a disabled skill
    // no longer shadows a same-named non-skill command, and we don't want
    // this branch to block the legitimate command path.
    //
    // 日本語
    // ユーザーによる無効化の分岐 — commandExists の「後」に置くことで、同名の MCP プロンプトやファイルコマンドは
    // 検証を通過できる。`refreshSkills` での `fileBasedSkillNames` の除外により、無効化されたスキルはもはや
    // 同名の非スキルコマンドを覆い隠さないので、この分岐が正当なコマンドの経路をブロックしないようにしたい。
    const knownSkill = this.skillManager
      .getCachedSkills()
      ?.find((skill) => skill.name === params.skill);
    if (
      this.config.getDisabledSkillNames().has(params.skill.toLowerCase()) ||
      (knownSkill && !this.config.isSkillEnabled(knownSkill))
    ) {
      return `Skill "${params.skill}" is disabled. Re-enable it via /skills or remove it from skills.disabled.`;
    }

    // Distinct error for a conditional skill (registered via `paths:`
    // frontmatter) that has not yet been activated by a matching tool call.
    // Without this branch the model can't tell the difference between "no
    // such skill exists" and "exists but you need to access a matching file
    // to unlock it."
    //
    // 日本語
    // 一致するツール呼び出しによってまだ有効化されていない条件付きスキル（frontmatter の `paths:` で登録）用の
    // 専用エラー。この分岐がないと、モデルは「そのようなスキルは存在しない」と「存在するが、解放するには
    // 一致するファイルにアクセスする必要がある」の違いを区別できない。
    if (this.pendingConditionalSkillNames.has(params.skill)) {
      return `Skill "${params.skill}" is gated by path-based activation (paths: frontmatter) and is not yet available. Access a file matching its paths patterns first to activate it.`;
    }

    const availableNames = [
      ...new Set([
        ...this.availableSkills.map((s) => s.name),
        ...this.getModelInvocableCommands().map((c) => c.name),
      ]),
    ];
    if (availableNames.length === 0) {
      return `Skill "${params.skill}" not found. No skills are currently available.`;
    }
    return `Skill "${params.skill}" not found. Available skills: ${availableNames.join(', ')}`;
  }

  /**
   * Returns the model-invocable commands to validate against, preferring a
   * live read of the config provider over the cached snapshot from the last
   * `refreshSkills()` (see `validateToolParams` for the late-attach race).
   * Falls back to the cache when no provider is registered (e.g. SDK mode)
   * or when the provider throws. The provider is synchronous, so the live
   * read is cheap enough to run on every validation.
   *
   * Commands whose names collide with a file-based skill (active or pending
   * path-activation) are dropped, mirroring the `fileBasedSkillNames` dedup
   * in `collectAvailableSkillEntries` — without this, a command named after
   * a path-gated skill would pass validation here and bypass the
   * "gated by paths:" branch above.
   *
   * 日本語
   * 検証に使う、モデルが呼び出せるコマンドを返す。前回の `refreshSkills()` でキャッシュしたスナップショットより、
   * Config の提供元をライブで読むことを優先する（後から設定される競合については `validateToolParams` を参照）。
   * 提供元が登録されていない場合（例: SDK モード）や提供元が例外を投げた場合はキャッシュにフォールバックする。
   * 提供元は同期関数なので、検証のたびにライブで読んでも十分安価である。
   *
   * ファイルベースのスキル（有効なもの、またはパス条件による有効化待ちのもの）と名前が衝突するコマンドは除外する。
   * これは `collectAvailableSkillEntries` の `fileBasedSkillNames` による重複排除と同じ — これがないと、
   * パス条件付きスキルと同名のコマンドがここで検証を通過し、上の「paths: で制限されている」分岐を迂回してしまう。
   */
  private getModelInvocableCommands(): ReadonlyArray<{
    name: string;
    description: string;
  }> {
    let commands: ReadonlyArray<{ name: string; description: string }>;
    const provider = this.config.getModelInvocableCommandsProvider();
    if (provider) {
      try {
        commands = provider();
      } catch (error) {
        debugLogger.warn(
          'Model-invocable commands provider threw; falling back to cached set:',
          error,
        );
        commands = this.modelInvocableCommands;
      }
    } else {
      commands = this.modelInvocableCommands;
    }
    // 【補足】ターン固定スナップショットがある場合は、スナップショットのスキル + 同梱スキルを「覆い隠す側」とし、
    // 無い場合は利用可能スキル + 有効化待ちの条件付きスキルを覆い隠す側として、同名のコマンドを除外する。
    const snapshot = getTurnSkillSnapshot();
    if (snapshot) {
      const bundled = this.skillManager.getCachedSkills('bundled') ?? [];
      const shadowed = new Set(
        [
          ...snapshot.skills,
          ...bundled.filter((skill) => skill.level === 'bundled'),
        ]
          .filter(
            (skill) =>
              !skill.disableModelInvocation &&
              this.config.isSkillEnabled(getSkillSource(skill)),
          )
          .map((skill) => skill.name),
      );
      return commands.filter((command) => !shadowed.has(command.name));
    }
    const knownSkills = this.skillManager.getCachedSkills() ?? [];
    const shadowedNames = new Set<string>([
      ...this.availableSkills
        .filter((skill) => this.config.isSkillEnabled(skill))
        .map((skill) => skill.name),
      ...Array.from(this.pendingConditionalSkillNames).filter((name) => {
        const skill = knownSkills.find((candidate) => candidate.name === name);
        return !skill || this.config.isSkillEnabled(skill);
      }),
    ]);
    return commands.filter((cmd) => !shadowedNames.has(cmd.name));
  }

  // 【補足】ターン固定スナップショット内のスキル、無ければ同梱（bundled）スキルから名前で探す。
  private findTurnSkill(snapshot: TurnSkillSnapshot, name: string) {
    return (
      snapshot.skills.find((skill) => skill.name === name) ??
      this.skillManager
        .getCachedSkills('bundled')
        ?.find((skill) => skill.level === 'bundled' && skill.name === name)
    );
  }

  // 【補足】1 回分のツール呼び出し（SkillToolInvocation）を作る。SkillTool が持つ追跡状態を直接渡さず、
  // 次のコールバック（クロージャ）として渡すことで、呼び出し側が状態を読み書きできるようにしている:
  //  - onSkillLoaded: スキルを読み込んだことを記録する。ネストした呼び出しが中断（abort）されたら記録を取り消す
  //  - isSkillLoaded: 既に読み込み済みか（二重注入の防止）
  //  - isSkillHidden: モデルから隠されたスキルか
  //  - getPinnedSkill: ターン固定のスキル（ある場合）
  // pinned は「ターン固定スナップショットがあり、要求されたスキルが同梱（bundled）スキルでない」場合の
  // スナップショット（それ以外は undefined）。この場合の追跡は
  // そのターン限りで、ターン終了後に消えるディレクトリに対して重複判定しないよう、通常の追跡とは分けている。
  protected createInvocation(params: SkillParams) {
    const snapshot = getTurnSkillSnapshot();
    const turnSkill = snapshot && this.findTurnSkill(snapshot, params.skill);
    const pinned =
      snapshot && turnSkill?.level !== 'bundled' ? snapshot : undefined;
    return new SkillToolInvocation(
      this.config,
      this.skillManager,
      params,
      (name: string, content?: string, skill?: SkillConfig) => {
        const previousName =
          content === undefined
            ? undefined
            : this.loadedSkillContents.get(content);
        if (content !== undefined) this.loadedSkillContents.set(content, name);
        const undoTrackedContent = () => {
          if (
            content === undefined ||
            this.loadedSkillContents.get(content) !== name
          )
            return;
          if (previousName === undefined)
            this.loadedSkillContents.delete(content);
          else this.loadedSkillContents.set(content, previousName);
        };
        const signal = getCurrentToolCallSource()?.signal;
        // A staged path is meaningful only to this turn. Keep its exact
        // output for history accounting, but never deduplicate a live call
        // against a directory that will disappear when this turn settles.
        //
        // 日本語
        // ステージングされたパスはこのターンでしか意味を持たない。履歴の計上のために正確な出力は保持するが、
        // このターンが確定すると消えるディレクトリに対して、ライブの呼び出しを重複排除することは決してしない。
        // 【補足】Symbol() で毎回一意なトークンを作り、中断時に「自分が登録したエントリ」だけを取り消す。
        if (pinned) {
          let loaded = this.loadedTurnSkills.get(pinned);
          if (!loaded) {
            loaded = new Map();
            this.loadedTurnSkills.set(pinned, loaded);
          }
          const turnLoads = loaded;
          const token = Symbol();
          turnLoads.set(name, token);
          signal?.addEventListener(
            'abort',
            () => {
              if (turnLoads.get(name) !== token) return;
              turnLoads.delete(name);
              undoTrackedContent();
            },
            { once: true },
          );
          return;
        }
        this.loadedSkillNames.add(name);
        if (content !== undefined) {
          const load = {
            content,
            restrictionNames: skillRestrictionNames(skill ?? { name }),
          };
          this.loadedSkillContentByName.set(name, load);
          // Only undo the body registered by this cancelled nested call.
          // キャンセルされたこのネスト呼び出しが登録した本文だけを取り消す。
          signal?.addEventListener(
            'abort',
            () => {
              if (this.loadedSkillContentByName.get(name) !== load) return;
              this.loadedSkillNames.delete(name);
              this.loadedSkillContentByName.delete(name);
              undoTrackedContent();
            },
            { once: true },
          );
        }
      },
      this.config.getModelInvocableCommandsExecutor(),
      (name: string) => {
        if (pinned)
          return this.loadedTurnSkills.get(pinned)?.has(name) ?? false;
        if (snapshot && turnSkill) {
          return (
            this.loadedSkillContentByName.get(name)?.content ===
            buildSkillLlmContent(
              path.dirname(turnSkill.filePath),
              turnSkill.body,
            )
          );
        }
        return this.loadedSkillNames.has(name);
      },
      (name: string) =>
        snapshot
          ? turnSkill?.disableModelInvocation === true
          : this.hiddenSkillNames.has(name),
      pinned ? () => turnSkill ?? null : undefined,
    );
  }

  // 【補足】AUTO モードの分類器に渡す入力。args が無ければ skill 名だけを渡す。
  override toAutoClassifierInput(params: SkillParams): Record<string, unknown> {
    return params.args === undefined
      ? { skill: params.skill }
      : { skill: params.skill, args: params.args };
  }

  getAvailableSkillNames(): string[] {
    return this.availableSkills.map((skill) => skill.name);
  }

  /**
   * Returns the skill names whose current content is already loaded.
   * Historical bodies remain available through getLoadedSkillContents().
   *
   * 日本語
   * 現在の内容が既に読み込まれているスキル名を返す。
   * 過去の本文は getLoadedSkillContents() から引き続き取得できる。
   */
  getLoadedSkillNames(): ReadonlySet<string> {
    return this.loadedSkillNames;
  }

  getLoadedSkillContents(): ReadonlySet<string> {
    return new Set(this.loadedSkillContents.keys());
  }

  /** Maps exact emitted bodies to skill names, retained across refreshes. （実際に出力した本文 → スキル名の対応。refresh をまたいで保持される） */
  getLoadedSkillContentNames(): ReadonlyMap<string, string> {
    return this.loadedSkillContents;
  }

  // 【補足】セッション再開（--resume / --continue）時に、会話履歴から「既に読み込んだスキル」を復元する。
  // 手順:
  //  1. 追跡をクリアし、スキル一覧（キャッシュ）を用意する
  //  2. 現在の SKILL.md から「本来の出力」を計算し、名前 → 出力の対応表を作る
  //  3. 履歴の functionCall / functionResponse を対応付け、出力が現在の本文と一致したものだけを読み込み済みにする
  //     （exec ツール経由の結果は本文だけ復元し、許可ルールやフックは再適用しない）
  //  4. Skill ツールで直接読み込まれたものは副作用（allowedTools / hooks）を再適用する
  async restoreLoadedSkillsFromHistory(history: Content[]): Promise<void> {
    this.clearLoadedSkills();

    // `null` means no refresh has committed yet, not an empty cache: reading
    // it as empty would skip every skill in the history, gates included.
    // `null` は「まだ一度も更新が確定していない」ことを意味し、空のキャッシュではない: 空として読むと、
    // ゲートを含めて履歴中のすべてのスキルを飛ばしてしまう。
    let cachedSkills = this.skillManager.getCachedSkills();
    if (cachedSkills === null) {
      try {
        await this.skillManager.listSkills();
        cachedSkills = this.skillManager.getCachedSkills();
      } catch (error) {
        debugLogger.warn(
          'Failed to load skills while restoring a resumed session:',
          error,
        );
      }
    }

    // Exact names, as the live path resolves them: a case-folded key would
    // bind `deploy` and `Deploy` to one entry.
    // ライブの経路が解決するのと同じく、名前は完全一致で扱う: 大文字小文字を畳んだキーにすると
    // `deploy` と `Deploy` が 1 つのエントリに結び付いてしまう。
    const skillByName = new Map<
      string,
      { name: string; output: string; config: SkillConfig }
    >();
    for (const skill of cachedSkills ?? []) {
      const output = buildSkillLlmContent(
        path.dirname(skill.filePath),
        skill.body,
      );
      skillByName.set(skill.name, { name: skill.name, output, config: skill });
    }
    // Pre-rename transcripts request the authored spelling; fall back to it
    // only where no skill owns that name outright, or a resumed session
    // misses the restore and re-injects a body on the next invocation.
    //
    // 日本語
    // 名前変更前のトランスクリプトは作者が書いた綴り（authoredName）で要求している。その名前を正式に持つスキルが
    // 無い場合に限りそれにフォールバックする。そうしないと、再開したセッションが復元を取りこぼし、次の呼び出しで
    // 本文を再注入してしまう。
    // 【補足】`!`（非 null アサーション）は「この値は null/undefined ではない」とコンパイラに伝える構文。
    for (const skill of cachedSkills ?? []) {
      const authored = (skill.authoredName ?? '').trim();
      if (authored && authored !== skill.name && !skillByName.has(authored)) {
        skillByName.set(authored, skillByName.get(skill.name)!);
      }
    }

    const restored = new Map<string, SkillConfig>();
    const unmatched = new Map<string, SkillConfig>();
    const restoreSkill = (
      requestedName: unknown,
      output: unknown,
      rearm: boolean,
    ): void => {
      if (typeof requestedName !== 'string' || typeof output !== 'string') {
        return;
      }
      const skill = skillByName.get(requestedName);
      if (!skill) return;
      if (output !== skill.output && !output.startsWith(`${skill.output}\n`)) {
        // Refusals, truncated or persisted bodies and bodies of an edited
        // SKILL.md all land here. None can be checked against the file on
        // disk, so none may grant what its current frontmatter declares.
        //
        // 日本語
        // 拒否、切り詰められた本文や永続化された本文、編集された SKILL.md の本文はすべてここに来る。どれも
        // ディスク上のファイルと照合できないので、現在の frontmatter が宣言するものを付与してはならない。
        if (rearm) unmatched.set(skill.name, skill.config);
        return;
      }
      this.loadedSkillContents.set(skill.output, skill.name);
      this.loadedSkillNames.add(skill.name);
      this.loadedSkillContentByName.set(skill.name, {
        content: skill.output,
        restrictionNames: skillRestrictionNames(skill.config),
      });
      if (rearm) restored.set(skill.name, skill.config);
    };

    // 【補足】functionCall（モデルのツール呼び出し）と functionResponse（その結果）は id で対応付ける。
    // pendingSkillCalls: skill ツール呼び出しの id → 要求されたスキル名
    // pendingExecCalls: exec ツール（コードモードでスクリプトから複数ツールを呼ぶ）呼び出しの id
    const pendingSkillCalls = new Map<string, string>();
    const pendingExecCalls = new Set<string>();
    for (const content of history) {
      for (const part of content.parts ?? []) {
        const call = part.functionCall;
        if (call?.name === ToolNames.EXEC && typeof call.id === 'string') {
          pendingExecCalls.add(call.id);
        }
        const requestedSkill = call?.args?.['skill'];
        if (
          call?.name === ToolNames.SKILL &&
          typeof call.id === 'string' &&
          typeof requestedSkill === 'string'
        ) {
          pendingSkillCalls.set(call.id, requestedSkill);
          continue;
        }

        const response = part.functionResponse;
        const output = response?.response?.['output'];
        if (
          response?.name === ToolNames.EXEC &&
          typeof response.id === 'string' &&
          pendingExecCalls.delete(response.id) &&
          typeof output === 'string'
        ) {
          let payload: unknown;
          try {
            payload = JSON.parse(output.split('\n', 1)[0]);
          } catch {
            continue;
          }
          if (
            !payload ||
            typeof payload !== 'object' ||
            !('toolResults' in payload) ||
            !Array.isArray(payload.toolResults)
          ) {
            continue;
          }
          const results: unknown[] = payload.toolResults;
          for (const result of results) {
            if (
              result &&
              typeof result === 'object' &&
              'name' in result &&
              result.name === ToolNames.SKILL &&
              'args' in result &&
              result.args &&
              typeof result.args === 'object' &&
              'skill' in result.args &&
              'output' in result
            ) {
              // A script can print this line itself, so it restores the
              // body only and never re-arms grants or hooks.
              // スクリプトがこの行を自分で出力することもできるので、本文だけを復元し、
              // 許可ルールやフックは決して再適用しない。
              restoreSkill(result.args.skill, result.output, false);
            }
          }
          continue;
        }
        if (
          response?.name !== ToolNames.SKILL ||
          typeof response.id !== 'string' ||
          typeof output !== 'string'
        ) {
          continue;
        }

        const requestedName = pendingSkillCalls.get(response.id);
        pendingSkillCalls.delete(response.id);
        if (requestedName === undefined) continue;
        restoreSkill(requestedName, output, true);
      }
    }

    // Awaited so every grant and hook is in force before the resumed session
    // takes its first turn.
    // 再開したセッションが最初のターンを始める前にすべての許可とフックが有効になっているよう、await する。
    for (const skill of restored.values()) {
      await this.restoreSkillSideEffects(skill);
    }
    for (const [name, skill] of unmatched) {
      if (!this.loadedSkillNames.has(name)) {
        logSkillNotRestored(
          skill,
          'no recorded response matches SKILL.md on disk',
        );
      }
    }
  }

  /**
   * Re-applies a restored skill's `allowedTools` and `hooks:`. Both live only
   * in process memory, so without this a resumed session keeps the skill's
   * instructions in context while its `PreToolUse` gate is gone (#11180).
   *
   * 日本語
   * 復元したスキルの `allowedTools` と `hooks:` を再適用する。どちらもプロセスのメモリ上にしか存在しないので、
   * これがないと、再開したセッションはスキルの指示をコンテキストに保持したまま、その `PreToolUse` ゲートを
   * 失ってしまう（#11180）。
   */
  private async restoreSkillSideEffects(skill: SkillConfig): Promise<void> {
    // Skip a skill the model could not invoke now. Hooks go with the grant: a
    // `PreToolUse` hook can answer `permissionDecision: 'allow'`, so re-arming
    // one can widen permissions as easily as narrow them.
    //
    // 日本語
    // モデルが今呼び出せないスキルはスキップする。フックも許可と同じ扱い: `PreToolUse` フックは
    // `permissionDecision: 'allow'` と答えられるので、再有効化すると権限を狭めるのと同じくらい簡単に広げうる。
    // 【補足】レビューワークフローの有効化失敗だけは警告にとどめ、それ以外の例外は再スローする。
    const blocked = skillModelInvocationBlock(
      this.config,
      this.skillManager,
      skill,
    );
    if (blocked) {
      logSkillNotRestored(skill, SKILL_RESTORE_BLOCK_REASONS[blocked]);
      return;
    }
    try {
      await applySkillSideEffects(this.config, skill);
    } catch (error) {
      if (!(error instanceof ReviewWorkflowActivationError)) throw error;
      debugLogger.warn(
        `Review workflow activation failed while restoring skill "${skill.name}" on resume:`,
        error,
      );
    }
  }

  /**
   * Clears the loaded-skills tracking. Called when the session is reset
   * (e.g. /clear) and conservatively at destructive history-rewrite
   * boundaries (compaction, truncation, orphan stripping), so a skill
   * whose body was evicted never stays stuck behind the dedup guard.
   *
   * 日本語
   * 読み込み済みスキルの追跡をクリアする。セッションのリセット時（例: /clear）と、破壊的な履歴書き換えの境界
   * （圧縮、切り詰め、孤立部分の除去）で保守的に呼ばれる。これにより、本文が追い出されたスキルが重複防止ガードの
   * 裏で動けなくなることはない。
   * 【補足】skill-utils.ts の clearLoadedSkillTracking() からダックタイピングで呼ばれる。
   */
  clearLoadedSkills(): void {
    this.loadedTurnSkills = new WeakMap();
    this.loadedSkillNames.clear();
    this.loadedSkillContents.clear();
    this.loadedSkillContentByName.clear();
  }

  /**
   * Detach the change listener from SkillManager. Tool registries call
   * this on teardown (mirroring AgentTool's pattern). Per-subagent
   * SkillTool instances share the parent's SkillManager via
   * `InProcessBackend.createPerAgentConfig`, so without dispose the
   * SkillManager would accumulate one stale listener per subagent
   * lifetime — and `notifyChangeListeners` is now `await`-ed
   * sequentially, so each path activation would serialize through every
   * accumulated listener's refreshSkills run.
   *
   * 日本語
   * SkillManager から変更リスナーを外す。ツールレジストリが終了処理時にこれを呼ぶ（AgentTool のパターンと同じ）。
   * サブエージェントごとの SkillTool インスタンスは `InProcessBackend.createPerAgentConfig` 経由で親の
   * SkillManager を共有するので、dispose しないと SkillManager にサブエージェントの生存期間ごとに 1 つずつ古い
   * リスナーが溜まる — そして `notifyChangeListeners` は現在順番に `await` されるので、パス条件による有効化の
   * たびに、溜まったすべてのリスナーの refreshSkills 実行を順番に待つことになる。
   */
  dispose(): void {
    this.removeChangeListener();
  }
}

class SkillToolInvocation extends BaseToolInvocation<SkillParams, ToolResult> {
  // Populated by scheduler via setPromptId; empty = direct/non-scheduled
  // call, filter `prompt_id != ''` downstream. See design doc §4.1.1.
  // スケジューラーが setPromptId で設定する。空 = 直接の / スケジューラーを通らない呼び出しで、
  // 下流では `prompt_id != ''` で除外する。設計ドキュメント §4.1.1 を参照。
  // 【補足】テレメトリ（スキル起動イベントの記録）でどのプロンプトに属する呼び出しかを紐づけるのに使う。
  private promptId = '';

  constructor(
    private readonly config: Config,
    private readonly skillManager: SkillManager,
    params: SkillParams,
    private readonly onSkillLoaded: (
      name: string,
      content?: string,
      skill?: SkillConfig,
    ) => void,
    private readonly commandExecutor:
      | ((
          name: string,
          args?: string,
        ) => Promise<ModelInvocableCommandExecutorResult | null>)
      | null = null,
    private readonly isSkillLoaded: (name: string) => boolean = () => false,
    private readonly isSkillHidden: (name: string) => boolean = () => false,
    private readonly getPinnedSkill?: () => SkillConfig | null,
  ) {
    super(params);
  }

  // 【補足】コアのツールスケジューラーから呼ばれ、この呼び出しが属するプロンプト ID を設定する。
  setPromptId(promptId: string): void {
    this.promptId = promptId;
  }

  getDescription(): string {
    return this.params.args === undefined
      ? `Use skill: "${this.params.skill}"`
      : `Use skill: "${this.params.skill}" with args: "${formatArgsForDescription(this.params.args)}"`;
  }

  /**
   * Skills load user-defined code that runs with the agent's tool
   * access — they're a privileged sink. In AUTO mode the classifier
   * needs to inspect the skill name and any inline args before the
   * skill loads, but the scheduler short-circuits at L4 when
   * `finalPermission === 'allow'`. The L3 default must be `'ask'` so
   * the classifier projection added in this PR can be reached.
   *
   * 日本語
   * スキルはユーザー定義のコードを読み込み、それはエージェントのツール権限で実行される — つまり特権的な出力先
   * （privileged sink）である。AUTO モードでは、スキルが読み込まれる前に分類器がスキル名とインラインの引数を
   * 検査する必要があるが、スケジューラーは `finalPermission === 'allow'` のとき L4 で判定を省略してしまう。
   * この PR で追加した分類器への射影（toAutoClassifierInput）に到達できるよう、L3 の既定値は `'ask'` でなければならない。
   * 【補足】L3 / L4 は packages/core/src/core/permissionFlow.ts の evaluatePermissionFlow() の段階。
   * L3 = ツール固有の既定権限（この getDefaultPermission）、L4 = PermissionManager のルールによる上書き。
   */
  override async getDefaultPermission(): Promise<PermissionDecision> {
    return 'ask';
  }

  /**
   * Apply the skill's side effects — `allowedTools` session allow rules and
   * frontmatter hooks — when the folder-trust gate allows it. Idempotent:
   * both underlying registrations dedup already-applied entries.
   *
   * The gate has two sides. This is the way in; a project skill's grants
   * are additionally marked trust-gated, and both the permission manager
   * and the hook event handler re-read `isTrustedFolder()` at decision
   * time, so a trust revoked mid-session (an IDE trust notification flips it
   * live) suspends the already-applied hooks and allow rules without a
   * restart, and a trust granted again restores them.
   *
   * 日本語
   * フォルダ信頼のゲートが許す場合に、スキルの副作用 — `allowedTools` によるセッションの許可ルールと
   * frontmatter のフック — を適用する。冪等: 内部の 2 つの登録処理はどちらも適用済みのエントリを重複排除する。
   *
   * ゲートには 2 つの面がある。これは入口の側。プロジェクトのスキルの付与はさらに信頼ゲート付きとして
   * マークされ、権限マネージャーとフックのイベントハンドラーの両方が判定時に `isTrustedFolder()` を読み直す。
   * そのため、セッション途中で信頼が取り消されると（IDE の信頼通知がライブで切り替える）適用済みのフックと
   * 許可ルールは再起動なしで停止し、再び信頼されると復元される。
   * 【注意: 実装との差異】コメントは `isTrustedFolder()` と書いているが、実際にゲートで使われているのは
   * `isExplicitlyTrustedFolder()`（skill-utils.ts の canApplySkillSideEffects や permission-manager.ts を参照）。
   */
  private async applySideEffects(skill: SkillConfig): Promise<void> {
    await applySkillSideEffects(this.config, skill);
  }

  // 【補足】自動生成スキルの使用状況をベストエフォートで記録する（skills/skill-curator.ts）。失敗しても警告ログのみで、
  // スキルの読み込み結果には影響させない。呼び出し側は `void` を付けて await せずに実行する。
  private async recordAutoSkillUsageBestEffort(
    skill: SkillConfig,
  ): Promise<void> {
    try {
      await recordAutoSkillUsage(this.config.getProjectRoot(), skill);
    } catch (error) {
      debugLogger.warn(
        `Failed to record auto-skill usage: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  // 【補足】ユーザーが無効化したスキルが呼ばれた場合の処理。同名の非スキルコマンド（MCP プロンプト・ファイルコマンド）が
  // あればそちらを実行し、無ければ「無効化されている」メッセージを返す（テレメトリには失敗として記録）。
  private async executeDisabledSkill(): Promise<ToolResult> {
    let disabledCommandFallbackAttempted = false;
    if (this.commandExecutor) {
      disabledCommandFallbackAttempted = true;
      // Wrap in try/catch matching the non-disabled path's graceful
      // degradation: if the MCP server throws
      // (network error, timeout, protocol violation), fall through to
      // the disabled-error message instead of propagating an unhandled
      // rejection out of execute(). Without this, disabling a skill
      // makes the system MORE fragile to MCP failures, not less.
      //
      // 日本語
      // 無効化されていない経路の段階的な縮退（graceful degradation）に合わせて try/catch で囲む: MCP サーバーが
      // 例外を投げた場合（ネットワークエラー、タイムアウト、プロトコル違反）、execute() から未処理の拒否を
      // 伝播させるのではなく、無効化エラーのメッセージにフォールスルーする。これがないと、スキルを無効化することで
      // システムが MCP の障害に対してかえって脆くなってしまう。
      try {
        const content = await this.commandExecutor(
          this.params.skill,
          this.params.args ?? '',
        );
        if (content && typeof content === 'object' && 'error' in content) {
          return {
            llmContent: content.error,
            returnDisplay: content.error,
          };
        }
        if (typeof content === 'string') {
          // Delegated to a same-named non-skill command (file command
          // or MCP prompt). Don't emit `SkillLaunchEvent` and don't
          // track via `onSkillLoaded` — no skill body was loaded, and
          // conflating the two would inflate skill telemetry /
          // `/context` skill-token attribution with command runs.
          //
          // 日本語
          // 同名の非スキルコマンド（ファイルコマンドまたは MCP プロンプト）に委譲した。`SkillLaunchEvent` は
          // 発行せず、`onSkillLoaded` での追跡もしない — スキル本文は読み込まれておらず、両者を混同すると
          // スキルのテレメトリや `/context` のスキルトークン計上がコマンド実行分で水増しされてしまう。
          return {
            llmContent: [{ text: content }],
            returnDisplay: `Delegated to command: ${this.params.skill}`,
          };
        }
      } catch {
        // Fall through to the disabled-error message below.
        // 下の無効化エラーメッセージへフォールスルーする。
      }
    }
    logSkillLaunch(
      this.config,
      new SkillLaunchEvent(this.params.skill, false, this.promptId),
    );
    if (!disabledCommandFallbackAttempted) {
      recordSkillInvocation(this.config, {
        skillName: this.params.skill,
        success: false,
      });
    }
    const msg = `Skill "${this.params.skill}" is disabled. Re-enable it via /skills or remove it from skills.disabled.`;
    return { llmContent: msg, returnDisplay: msg };
  }

  async execute(
    signal?: AbortSignal,
    _updateOutput?: (output: ToolResultDisplay) => void,
  ): Promise<ToolResult> {
    // 【補足】execute の全体の流れ:
    //  1. モデルから隠されたスキル → 同名コマンドがあれば実行、無ければ「見つからない」
    //  2. ユーザーが無効化したスキル → executeDisabledSkill()
    //  3. スキルを読み込む（ターン固定ならそれ、そうでなければ loadSkillForRuntime）。無ければコマンドにフォールバック、
    //     それも無ければパースエラーの詳細付きで「見つからない」
    //  4. 副作用（allowedTools / hooks）を毎回適用 → 読み込み済みなら短い確認メッセージだけ返す
    //  5. 初回なら本文を返し、読み込み済みとして記録。スキルが model を指定していれば modelOverride で以降のモデルを切り替える
    // nestedSignal: コードモード等でツールがネストして呼ばれた場合だけ中断シグナルを確認する（中断時は例外で抜ける）。
    const nestedSignal = getCurrentToolCallSource() ? signal : undefined;
    if (this.isSkillHidden(this.params.skill)) {
      let hiddenCommandFallbackAttempted = false;
      if (this.commandExecutor) {
        hiddenCommandFallbackAttempted = true;
        try {
          const content = await this.commandExecutor(
            this.params.skill,
            this.params.args ?? '',
          );
          if (content && typeof content === 'object' && 'error' in content) {
            return {
              llmContent: content.error,
              returnDisplay: content.error,
            };
          }
          if (typeof content === 'string') {
            return {
              llmContent: [{ text: content }],
              returnDisplay: `Delegated to command: ${this.params.skill}`,
            };
          }
        } catch (error) {
          debugLogger.warn(
            `Hidden-skill command fallback failed for "${this.params.skill}":`,
            error,
          );
          // Fall through to the generic not-found message.
          // 汎用の「見つからない」メッセージへフォールスルーする。
        }
      }
      logSkillLaunch(
        this.config,
        new SkillLaunchEvent(this.params.skill, false, this.promptId),
      );
      if (!hiddenCommandFallbackAttempted) {
        recordSkillInvocation(this.config, {
          skillName: this.params.skill,
          success: false,
        });
      }
      const msg = `Skill "${this.params.skill}" not found.`;
      return { llmContent: msg, returnDisplay: msg };
    }

    // Disabled-skill guard. Mirrors validateToolParams's commandExists →
    // disabled ordering at the execution layer: when a skill is disabled
    // but a same-named non-skill command (MCP prompt, file command)
    // exists, we MUST run the command instead of loading the disabled
    // skill from disk. `loadSkillForRuntime` resolves by name and ignores
    // the `skills.disabled` setting, so without this guard a disabled
    // skill would still execute its body whenever it shadows a real
    // command.
    //
    // 日本語
    // 無効化スキルのガード。validateToolParams の「commandExists → 無効化」という順序を実行層でも再現する:
    // スキルは無効化されているが同名の非スキルコマンド（MCP プロンプト、ファイルコマンド）が存在する場合、
    // 無効化されたスキルをディスクから読み込むのではなく、必ずコマンドを実行しなければならない。
    // `loadSkillForRuntime` は名前で解決し `skills.disabled` 設定を無視するので、このガードがないと、
    // 無効化されたスキルが実在のコマンドを覆い隠すたびに、その本文が実行されてしまう。
    const disabled = this.config
      .getDisabledSkillNames()
      .has(this.params.skill.toLowerCase());
    if (disabled) {
      return this.executeDisabledSkill();
    }

    let commandFallbackAttempted = false;

    try {
      // Load the skill with runtime config (includes additional files)
      // 実行時の設定（追加ファイルを含む）でスキルを読み込む
      const skill = this.getPinnedSkill
        ? this.getPinnedSkill()
        : await this.skillManager.loadSkillForRuntime(this.params.skill);
      nestedSignal?.throwIfAborted();
      if (skill && !this.config.isSkillEnabled(getSkillSource(skill))) {
        return this.executeDisabledSkill();
      }

      if (!skill) {
        // Try model-invocable command executor (e.g. MCP prompts)
        // モデルが呼び出せるコマンドの実行器（例: MCP プロンプト）を試す
        if (this.commandExecutor) {
          commandFallbackAttempted = true;
          const commandResult = await this.commandExecutor(
            this.params.skill,
            this.params.args ?? '',
          );
          if (
            commandResult &&
            typeof commandResult === 'object' &&
            'error' in commandResult
          ) {
            logSkillLaunch(
              this.config,
              new SkillLaunchEvent(this.params.skill, false, this.promptId),
            );
            return {
              llmContent: commandResult.error,
              returnDisplay: commandResult.error,
            };
          }
          if (typeof commandResult === 'string') {
            logSkillLaunch(
              this.config,
              new SkillLaunchEvent(this.params.skill, true, this.promptId),
            );
            // Don't track via `onSkillLoaded` (mirrors the disabled
            // branch above): the result is raw command text, not a
            // skill body, so a tracked name here would block a later
            // same-named file skill behind the dedup guard even though
            // no body is resident.
            //
            // 日本語
            // `onSkillLoaded` で追跡しない（上の無効化分岐と同じ）: 結果はスキル本文ではなく生のコマンド出力なので、
            // ここで名前を追跡すると、本文がコンテキストに無いのに、後から来る同名のファイルスキルを重複防止ガードの
            // 裏でブロックしてしまう。
            return {
              llmContent: [{ text: commandResult }],
              returnDisplay: `Executed command: ${this.params.skill}`,
            };
          }
        }

        // Log failed skill launch
        // スキル起動の失敗をログに記録する
        logSkillLaunch(
          this.config,
          new SkillLaunchEvent(this.params.skill, false, this.promptId),
        );
        if (!commandFallbackAttempted) {
          recordSkillInvocation(this.config, {
            skillName: this.params.skill,
            success: false,
          });
        }

        // Get parse errors if any
        // パースエラーがあれば取得する
        // 【補足】ファイルパスにスキル名を含むパースエラーだけを添えて、SKILL.md の書式ミスにモデルが気付けるようにする。
        const parseErrors = this.skillManager.getParseErrors();
        const errorMessages: string[] = [];

        for (const [filePath, error] of parseErrors) {
          if (filePath.includes(this.params.skill)) {
            errorMessages.push(`Parse error at ${filePath}: ${error.message}`);
          }
        }

        const errorDetail =
          errorMessages.length > 0
            ? `\nErrors:\n${errorMessages.join('\n')}`
            : '';

        return {
          llmContent: `Skill "${this.params.skill}" not found.${errorDetail}`,
          returnDisplay: `Skill "${this.params.skill}" not found.${errorDetail}`,
        };
      }

      // Log successful skill launch
      // スキル起動の成功をログに記録する
      logSkillLaunch(
        this.config,
        new SkillLaunchEvent(this.params.skill, true, this.promptId),
      );

      // Re-evaluated on every invocation, not just the first load: folder
      // trust can be granted mid-session (IDE trust notifications flip it
      // live), and a project skill first invoked while untrusted must not
      // stay side-effect-less for the rest of the session. Both grants
      // dedup, so re-applying is idempotent.
      //
      // 日本語
      // 初回の読み込み時だけでなく、呼び出しのたびに再評価する: フォルダ信頼はセッション途中で与えられうる
      // （IDE の信頼通知がライブで切り替える）し、信頼されていない間に初めて呼ばれたプロジェクトスキルが、
      // セッションの残り期間ずっと副作用なしのままであってはならない。どちらの付与も重複排除されるので、
      // 再適用は冪等である。
      // 【補足】既に読み込み済みのスキルでレビューワークフローの有効化だけが失敗した場合は、例外にせず警告文を添える。
      let activationWarning = '';
      try {
        await this.applySideEffects(skill);
      } catch (error) {
        if (
          !(error instanceof ReviewWorkflowActivationError) ||
          !this.isSkillLoaded(this.params.skill)
        ) {
          throw error;
        }
        activationWarning = ` Warning: review workflow activation failed (${error.message}); workflow dispatch may be unavailable.`;
      }
      nestedSignal?.throwIfAborted();

      // Prevent re-invoking an already-loaded skill from appending
      // duplicate instructions to context. The first invocation
      // returns the full skill body; subsequent invocations return a
      // short confirmation so the model knows the skill is active
      // without wasting context tokens. Check BEFORE calling
      // onSkillLoaded, which adds the name to the loaded set.
      //
      // 日本語
      // 既に読み込み済みのスキルを再度呼び出して、重複した指示がコンテキストに追加されるのを防ぐ。初回の呼び出しは
      // スキル本文全体を返し、以降の呼び出しは短い確認だけを返すので、モデルはコンテキストのトークンを無駄にせずに
      // スキルが有効だと分かる。名前を読み込み済み集合に追加する onSkillLoaded を呼ぶ「前に」確認すること。
      if (this.isSkillLoaded(this.params.skill)) {
        this.onSkillLoaded(this.params.skill);
        if (!this.getPinnedSkill)
          void this.recordAutoSkillUsageBestEffort(skill);
        const msg = `Skill "${this.params.skill}" is already loaded in context.${activationWarning}`;
        return {
          llmContent: msg,
          returnDisplay: msg,
        };
      }

      const baseDir = path.dirname(skill.filePath);
      const llmContent = buildSkillLlmContent(baseDir, skill.body);
      this.onSkillLoaded(this.params.skill, llmContent, skill);

      if (!this.getPinnedSkill) void this.recordAutoSkillUsageBestEffort(skill);
      recordSkillInvocation(this.config, {
        skillName: this.params.skill,
        success: true,
      });

      return {
        llmContent: [{ text: llmContent }],
        returnDisplay: skill.description,
        modelOverride: skill.model,
      };
    } catch (error) {
      nestedSignal?.throwIfAborted();
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      debugLogger.error(`[SkillsTool] Error using skill: ${errorMessage}`);

      // Log failed skill launch
      // スキル起動の失敗をログに記録する
      logSkillLaunch(
        this.config,
        new SkillLaunchEvent(this.params.skill, false, this.promptId),
      );
      if (!commandFallbackAttempted) {
        recordSkillInvocation(this.config, {
          skillName: this.params.skill,
          success: false,
        });
      }

      return {
        llmContent: `Failed to load skill "${this.params.skill}": ${errorMessage}`,
        returnDisplay: `Failed to load skill "${this.params.skill}": ${errorMessage}`,
      };
    }
  }
}

// 【補足】getDescription() 用に引数を整形する。Markdown の特殊文字をバックスラッシュでエスケープし、
// 120 文字を超える場合は先頭 117 文字 + "..." に切り詰める（UI 表示が崩れたり長くなりすぎたりしないように）。
function formatArgsForDescription(args: string): string {
  const escapeMarkdown = (value: string) =>
    value.replace(/([\\`*_{}[\]()#+\-.!|>])/g, '\\$1');
  return args.length > 120
    ? `${escapeMarkdown(args.slice(0, 117))}...`
    : escapeMarkdown(args);
}
