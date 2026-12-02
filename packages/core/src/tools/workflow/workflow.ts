/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview WorkflowTool — user-facing tool that executes a workflow script
 * via WorkflowOrchestrator. Supports sequential `agent()`, plus concurrent
 * fan-out via `parallel()` / `pipeline()` throttled at the dispatch layer.
 *
 * 日本語
 * WorkflowTool — ワークフロースクリプトを WorkflowOrchestrator 経由で実行するユーザー向けツール。
 * 逐次の `agent()` に加え、`parallel()` / `pipeline()` による並行ファンアウト（fan-out）をサポートし、
 * 並行数はディスパッチ層で制限（throttle）される。
 */

// 【補足】このファイルの役割: Workflow ツール（LLM が書いた、または保存済みの JavaScript スクリプトで
// 複数のサブエージェントを決定的にオーケストレーションする）の宣言と実行単位を定義する。
// - WorkflowTool: 説明文・パラメータースキーマの組み立て（オーサリング参照の出し方 = surface によって変わる）、
//   パラメーター検証、name-only セッションの制限。packages/core/src/config/config.ts でツールレジストリに登録される。
// - WorkflowToolInvocation: 承認ダイアログの内容生成、権限ルール照合用のパラメーター、実行（execute）。
//   実際の実行は agents/runtime/workflow-runner.ts の WorkflowRunner.start() に委譲する。
// - 結果整形: スクリプトの戻り値 + 「run trailer」（runId・スクリプト/ジャーナルのパス・再開用の呼び出し）。
// - バックグラウンド実行は ACP 側（packages/cli/src/acp-integration/acpAgent.ts）から
//   buildSessionOwnedBackground() 経由でも開始される。

import {
  readWorkflowSourceRef,
  type WorkflowSourceRef,
} from '../../agents/workflow-correlation.js';
import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  Kind,
  type ToolCallConfirmationDetails,
  type ToolConfirmationOutcome,
  type ToolConfirmationPayload,
  type ToolInfoConfirmationDetails,
  type ToolInvocation,
  type ToolResult,
  type ToolResultDisplay,
  type ToolLocation,
} from '../tools.js';
import { stripAnsiAndControl } from '../../utils/textUtils.js';
import { isWithinRoot } from '../../utils/fileUtils.js';
import {
  extractAndStripMeta,
  type WorkflowMeta,
} from '../../agents/runtime/workflow-sandbox.js';
import {
  getRuleDisplayName,
  resolveToolName,
} from '../../permissions/rule-parser.js';
import type { ShellExecutionConfig } from '../../services/shellExecutionService.js';
import { ToolNames, ToolDisplayNames } from '../tool-names.js';
// FIX-10 (REUSE-I1): import ToolErrorType to use the standard machine-readable
// error code rather than an ad-hoc bare `{ message }` object.
// FIX-10 (REUSE-I1): 場当たり的な素の `{ message }` オブジェクトではなく、標準の機械可読な
// エラーコードを使うために ToolErrorType を import する。
import { ToolErrorType } from '../tool-error.js';
import type { Config } from '../../config/config.js';
import {
  getChannelWorkflowOrigin,
  isBackgroundWorkflowBlocked,
} from '../../utils/invocation-context.js';
import type { WorkflowAgentDispatch } from '../../agents/runtime/workflow-orchestrator.js';
import {
  DEFAULT_MAX_AGENTS_PER_RUN,
  DEFAULT_WORKFLOW_SUBAGENT_MAX_TIME_MINUTES,
  DEFAULT_WORKFLOW_SUBAGENT_MAX_TURNS,
  MAX_WORKFLOW_AGENTS_ENV,
  MAX_WORKFLOW_CONCURRENCY_ENV,
  WORKFLOW_SUBAGENT_MAX_MINUTES_ENV,
  WORKFLOW_SUBAGENT_MAX_TURNS_ENV,
} from '../../agents/runtime/workflow-orchestrator.js';
import {
  MAX_TOKENS_PER_WORKFLOW_ENV,
  WorkflowBudgetImpl,
  type WorkflowBudgetSource,
} from '../../agents/runtime/workflow-budget.js';
import {
  hostSupportsBackgroundWorkflows,
  WorkflowRunner,
  WorkflowScriptNotLaunchedError,
  WorkflowStartCancelledError,
  type WorkflowRunHandle,
} from '../../agents/runtime/workflow-runner.js';
import {
  computeWorkflowScriptDigest,
  findActiveExtensionWorkflowByPath,
  findActiveExtensionWorkflowByPathCanonical,
  getActiveExtensionWorkflows,
  isSymlinkedRoot,
  parseExtensionWorkflowName,
  resolveSavedWorkflowScript,
  type ResolvedSavedWorkflow,
} from '../../agents/runtime/workflow-saved.js';
import type { ExtensionWorkflowDefinition } from '../../agents/runtime/workflow-extension.js';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import {
  isActiveWorkflowStatus,
  type WorkflowDispatchTraceStatus,
  type WorkflowTask,
} from '../../agents/workflow-run-registry.js';
import { buildFailureLines } from '../../agents/workflow-failure-lines.js';
import {
  sanitizeWorkflowText,
  stringifyWorkflowResult,
  workflowResultReplacer,
} from '../../agents/workflow-result-format.js';
import {
  buildWorkflowSizeGuidelineParagraph,
  resolveWorkflowSizeGuidelineSetting,
  type WorkflowSizeGuidelineSetting,
} from '../../agents/runtime/workflow-size.js';
import { scanWorkflowScriptShape } from '../../agents/runtime/workflow-script-shape.js';
import {
  readWorkflowAuthoringReference,
  resolveWorkflowAuthoringSurface,
  toolSearchBridgeSentence,
  WORKFLOW_AUTHORING_SKILL_NAME,
  type WorkflowAuthoringReference,
  type WorkflowAuthoringSurface,
} from '../../skills/workflow-authoring-skill.js';
import {
  buildResumeCall,
  hasUninlinableResumeArgs,
  NO_JOURNAL_NO_RESUME_NOTE,
  RESUME_ARGS_TOO_LARGE_NOTE,
} from '../../agents/workflow-resume-call.js';

// 【補足】Workflow ツールに LLM（またはクライアント）が渡すパラメーター。script / scriptPath / name のうち
// ちょうど 1 つを指定する（WorkflowTool.validateToolParamValues() で検証）。
export interface WorkflowParams {
  sourceRef?: WorkflowSourceRef;
  /**
   * Inline JavaScript source for the workflow. Provide exactly one of
   * `script`, `scriptPath` or `name`.
   *
   * 日本語
   * ワークフローのインライン JavaScript ソース。`script`・`scriptPath`・`name` のうちちょうど 1 つを指定する。
   */
  script?: string;
  /**
   * P7b: absolute path to a workflow `.js` file to load and run instead of
   * inline `script` — a saved workflow, set by the `/<name>` slash command
   * (`SavedWorkflowLoader`), or a one-run script a tool generated under the
   * generated-scripts root. Read once per call, before approval, and that
   * content is what runs, so edits to the file take effect on the next call;
   * the resolved path is recorded on the registry entry as run provenance.
   *
   * 日本語
   * P7b: インラインの `script` の代わりに読み込んで実行するワークフロー `.js` ファイルの絶対パス。
   * `/<name>` スラッシュコマンド（`SavedWorkflowLoader`）が設定する保存済みワークフローか、ツールが
   * generated-scripts ルート配下に生成した 1 回限りのスクリプト。呼び出しごとに承認前に 1 回だけ読み込み、
   * その内容が実行されるので、ファイルの編集は次の呼び出しから反映される。解決済みのパスは実行の出自
   * （provenance）としてレジストリのエントリに記録される。
   */
  scriptPath?: string;
  /**
   * Name of a saved workflow to run: `<name>` from the project or user
   * workflow directory, or `<extension>:<name>` from an active extension.
   * Resolved like `scriptPath`: once per call, before approval.
   *
   * 日本語
   * 実行する保存済みワークフローの名前: プロジェクトまたはユーザーのワークフローディレクトリにある `<name>`、
   * もしくは有効な拡張機能（extension）の `<extension>:<name>`。`scriptPath` と同様、呼び出しごとに承認前に
   * 1 回だけ解決される。
   */
  name?: string;
  /** Optional structured value bound to the `args` global inside the script. （スクリプト内の `args` グローバルに束縛される任意の構造化値） */
  args?: unknown;
  /**
   * P6: resume a prior run by id. When set, the run reuses `<runId>` and
   * loads `<projectDir>/workflows/<runId>/journal.jsonl`; `agent()` calls
   * whose rolling prefix-hash matches a journaled result are served from
   * cache (no re-dispatch) for the longest unchanged prefix. The first miss
   * runs live and the run goes live for the remainder.
   *
   * 日本語
   * P6: 以前の実行を ID 指定で再開する。指定すると実行は `<runId>` を再利用し、
   * `<projectDir>/workflows/<runId>/journal.jsonl` を読み込む。ローリング接頭辞ハッシュ（rolling prefix-hash）が
   * ジャーナル（journal）に記録済みの結果と一致する `agent()` 呼び出しは、変更されていない最長の接頭辞の範囲で
   * キャッシュから返される（再ディスパッチしない）。最初の不一致はライブで実行され、以降の残りもライブで実行される。
   */
  resumeFromRunId?: string;
  /** Return after registration and continue the run under session ownership. （登録後すぐに戻り、実行はセッションの所有下で継続する） */
  run_in_background?: boolean;
}

export interface WorkflowToolOptions {
  /**
   * Test-only dispatch injection. Production callers should leave this
   * undefined so createProductionDispatch wires real AgentHeadless.
   *
   * 日本語
   * テスト専用のディスパッチ差し込み口。本番の呼び出し元は undefined のままにして、
   * createProductionDispatch が本物の AgentHeadless を配線するようにする。
   */
  dispatch?: WorkflowAgentDispatch;
}

// 【補足】Workflow ツールの結果型。標準の ToolResult に、実行の追跡・再開に必要な情報を加えたもの。
// `extends` によるインターフェースの拡張は Java のインターフェース継承と同様。
export interface WorkflowToolResult extends ToolResult {
  sourceRef?: WorkflowSourceRef;
  /** Exact run started by a successfully admitted background invocation. （受け付けられたバックグラウンド呼び出しが開始した実行の正確な ID） */
  workflowRunId?: string;
  /**
   * Where the script that ran lives on disk — the file a `{scriptPath}` call
   * loaded, or the persisted copy of an inline `{script}`. Absent when an
   * inline script could not be persisted.
   *
   * 日本語
   * 実行したスクリプトのディスク上の場所 — `{scriptPath}` 呼び出しが読み込んだファイル、または
   * インライン `{script}` を永続化したコピー。インラインスクリプトを永続化できなかった場合は無い。
   */
  scriptPath?: string;
  /** This run's resume journal, when the config has a `storage` to hold one. （この実行の再開用ジャーナル。config に保持先の `storage` がある場合のみ） */
  journalPath?: string;
}

// 【補足】LLM に見せるパラメーターの JSON スキーマ。末尾の `as const` でリテラル型として固定（読み取り専用化）され、
// buildWorkflowParamSchema() で surface / name-only に応じて一部を差し替えて使われる。
const WORKFLOW_PARAM_SCHEMA = {
  type: 'object',
  properties: {
    sourceRef: {
      type: 'object',
      description:
        'Optional caller-supplied definition id and revision for run correlation. Requires a writable journal; omit for ordinary workflows.',
      properties: {
        id: { type: 'string', minLength: 1, maxLength: 256 },
        revision: { type: 'string', minLength: 1, maxLength: 256 },
      },
      required: ['id', 'revision'],
      additionalProperties: false,
    },
    script: {
      type: 'string',
      description:
        'JavaScript source of the workflow, wrapped as an async IIFE: ' +
        'top-level `await` and `return` are both legal, and a trailing ' +
        'expression is NOT a return value. Uses the injected globals ' +
        '`phase()`, `log()`, `agent()`, `parallel()`, `pipeline()`, ' +
        '`workflow()`, `args` and `budget`, and cannot import anything. ' +
        'May start with a literal `export const meta = {...}` ' +
        '(stripped before execution). ' +
        '`Math.random()` and all of `Date` (`new Date()`, `Date.now()` ' +
        'included) throw — a script must be deterministic for resume, so ' +
        'pass timestamps in via `args` or stamp the result after the run ' +
        'returns. Pass THUNKS to parallel(), not eager calls: ' +
        '`parallel([() => agent(...)])`, not `parallel([agent(...)])`.',
    },
    scriptPath: {
      type: 'string',
      description:
        'Optional. Absolute path to a workflow `.js` file to load and run ' +
        'instead of inline `script`. Set by saved-workflow slash commands ' +
        'or script generators. The file must resolve ' +
        'inside a saved-workflow directory (`.qwen/workflows`, ' +
        '`~/.qwen/workflows`), be a direct legal `<name>.js` file in a trusted ' +
        'ancestor `.qwen/workflows` up to the nearest Git root when the local ' +
        'host enables ancestor discovery, be a workflow file an active extension ' +
        'ships, or sit under the generated-scripts root ' +
        '(`$QWEN_CODE_PROJECT_DIR/workflows/generated` — the per-project ' +
        'runtime dir, not the project tree) — any other path is refused. ' +
        'Provide exactly ONE of `script`, `scriptPath` or `name`. The file ' +
        'is read once per call, before approval, so edits to a saved ' +
        'workflow take effect on the next call. An inline `script` is ' +
        'persisted to ' +
        '`<generated root>/inline/<runId>.js` and that path comes back in the ' +
        'result, so a resume passes the path instead of the source.',
    },
    name: {
      type: 'string',
      description:
        'Optional. Name of a saved workflow to run instead of inline ' +
        '`script`: `<name>` for one in `.qwen/workflows` or ' +
        '`~/.qwen/workflows` (local hosts may also enable trusted ancestor ' +
        '`.qwen/workflows` up to the nearest Git root), or `<extension>:<name>` for one an active ' +
        'extension ships. Provide exactly ONE of `script`, `scriptPath` or ' +
        '`name`.',
    },
    args: {
      description:
        'Optional structured value bound to the `args` global. Pass actual JSON, not a stringified value.',
    },
    resumeFromRunId: {
      type: 'string',
      description:
        'Optional. Resume a prior workflow run by id (e.g. wf_abc123…). ' +
        'Re-runs the supplied script or returned script path; agent() calls ' +
        'whose rolling prefix-hash ' +
        '(prompt + opts, chained in call order) matches a journaled result ' +
        'are served from cache for the longest unchanged prefix, and the ' +
        'first changed/missing call onward runs live. Pass the `scriptPath` ' +
        'the original run returned and the same `args`. Editing a saved ' +
        'workflow changes future runs too, so copy it for run-specific edits. ' +
        'A run whose journal is not on disk has nothing to resume and is ' +
        'refused; call again without `resumeFromRunId` to start over. ' +
        'The journal keys hash each agent() ' +
        "call's prompt and opts, not the script text, so post-processing can " +
        'change without losing the cache.',
    },
    run_in_background: {
      type: 'boolean',
      default: false,
      description:
        'Optional. When true, start the workflow under the session and return a run handle immediately. The Background Tasks view can observe, cooperatively pause/resume, or stop it, and completion is delivered to the conversation when the run settles. A headless run waits for it before exiting. Defaults to false.',
    },
  },
  // Exactly one of `script`, `scriptPath` and `name`; that can't be expressed
  // as a plain `required` list, so it's enforced in `validateToolParamValues`.
  // Inline authoring (the LLM path) passes `script`; the `scriptPath` and
  // `name` property descriptions state the rule.
  //
  // 日本語
  // `script`・`scriptPath`・`name` のちょうど 1 つ、という条件は単純な `required` リストでは表現できないため、
  // `validateToolParamValues` で強制する。インラインでの作成（LLM の経路）は `script` を渡し、
  // `scriptPath` と `name` のプロパティ説明にこのルールを記載している。
} as const;

// 【補足】1 回の Workflow ツール呼び出しを表す実行単位（invocation）。主な流れ:
//   1. getDefaultPermission() / getConfirmationDetails(): 参照スクリプトを 1 回だけ読み込み、承認ダイアログを作る
//   2. execute(): WorkflowRunner.start() で実行を開始し、フォアグラウンドなら完了を待って結果を整形、
//      バックグラウンドなら実行ハンドルだけを返す
// 承認したスクリプトと実行するスクリプトが食い違わないよう、ファイルの読み込みは scriptLoad に 1 回分だけ保持する。
class WorkflowToolInvocation extends BaseToolInvocation<
  WorkflowParams,
  WorkflowToolResult
> {
  private callId?: string;
  private notifyOnCompletion = false;

  // 【補足】coreToolScheduler から呼ばれ、完了通知を有効にするかを設定する。
  // 対話モードで、かつ Zed 連携（ACP 経由のエディター統合）でない場合のみ有効になる。
  setCompletionNotificationEnabled(enabled: boolean): void {
    this.notifyOnCompletion =
      enabled &&
      this.config.isInteractive?.() === true &&
      this.config.getExperimentalZedIntegration?.() !== true;
  }

  /**
   * The failure hint, when the failing script is one this call authored.
   *
   * A saved workflow is the user's file, and the resume advice already tells
   * the model to copy it before making a run-specific change — "fix the script,
   * and retry" would contradict that in the same message.
   *
   * 日本語
   * 失敗時のヒント。ただし失敗したスクリプトがこの呼び出しで作成されたものである場合に限る。
   *
   * 保存済みワークフローはユーザーのファイルであり、再開のアドバイスでは既に「実行固有の変更をする前に
   * コピーせよ」とモデルに伝えている — 「スクリプトを直して再試行せよ」と言うと同じメッセージ内で矛盾してしまう。
   */
  private authoredScriptHint(): string | null {
    if (!this.authoringHint) return null;
    return isScriptAuthoredByThisCall(
      this.config,
      this.workflowName ?? this.params.name,
      this.params.scriptPath,
    )
      ? this.authoringHint
      : null;
  }

  // 【補足】コンストラクター引数に `private readonly` を付けると、同名フィールドの宣言と代入を兼ねる
  // （TypeScript のパラメータープロパティ）。Java でフィールド宣言 + this.x = x を書くのと同じ効果。
  constructor(
    private readonly config: Config,
    private readonly toolOptions: WorkflowToolOptions,
    params: WorkflowParams,
    /** This session's failure hint, from the tool's recorded description shape. （このセッションの失敗時ヒント。ツールの記録済みの説明文の形（shape）から決まる） */
    private readonly authoringHint: string | null,
    private readonly workflowName?: string,
    /**
     * Started by the host through `buildSessionOwnedBackground`, not by a
     * model or client call. The name-only lock does not reach such a run.
     *
     * 日本語
     * モデルやクライアントの呼び出しではなく、ホストが `buildSessionOwnedBackground` 経由で開始したもの。
     * name-only のロックはこうした実行には及ばない。
     */
    private readonly sessionOwned = false,
  ) {
    super(params);
  }

  // 【補足】スケジューラーがツール呼び出し ID を設定する。WorkflowRunner.start() に toolUseId として渡される。
  setCallId(callId: string): void {
    this.callId = callId;
  }

  /**
   * Cache so the transcript header and the approval dialog cannot disagree,
   * and so an oversized script is scanned once per invocation rather than
   * once per surface that asks.
   *
   * 日本語
   * キャッシュ。トランスクリプトのヘッダーと承認ダイアログの表示が食い違わないようにし、また巨大な
   * スクリプトを、それを要求する表示面（surface）ごとではなく invocation ごとに 1 回だけ走査するため。
   * 【補足】undefined = 未計算、null = meta 無し（または読み取り失敗）として区別している。
   */
  private metaCache?: WorkflowMeta | null;

  private resolveMeta(): WorkflowMeta | null {
    if (this.metaCache === undefined) {
      this.metaCache = this.params.script
        ? readMetaForConfirmation(this.params.script)
        : null;
    }
    return this.metaCache;
  }

  /**
   * The file a `scriptPath` or `name` call runs, read once. The permission
   * check, the approval dialog and the run all use this one read, so the
   * script the user approved is the script that runs, even when the file
   * changes while the dialog is open.
   *
   * 日本語
   * `scriptPath` または `name` 呼び出しが実行するファイルを 1 回だけ読んだもの。権限チェック・承認ダイアログ・
   * 実行のすべてがこの 1 回の読み込みを使うので、ダイアログ表示中にファイルが変わっても、ユーザーが承認した
   * スクリプトがそのまま実行される。
   * 【補足】TOCTOU（チェック時と使用時の不一致）を防ぐための設計。
   */
  private scriptLoad?: Promise<WorkflowScriptLoad>;
  /** {@link scriptLoad} once settled, for the synchronous rule-match hook. （{@link scriptLoad} の決着後の値。同期的なルール照合フックから参照するため） */
  private settledScriptLoad?: WorkflowScriptLoad;

  // 【補足】参照スクリプト（name / scriptPath）の読み込み Promise を返す。インライン script なら undefined。
  // `??=` は「未設定（null/undefined）のときだけ代入」する演算子で、2 回目以降は同じ Promise を返す（メモ化）。
  // 読み込みの失敗も例外にせず { ok: false, error } として保持し、承認・実行の各段階で扱う。
  private loadReferencedScript(): Promise<WorkflowScriptLoad> | undefined {
    if (this.params.script !== undefined) return undefined;
    const { name, scriptPath } = this.params;
    if (!name && !scriptPath) return undefined;
    this.scriptLoad ??= (async (): Promise<WorkflowScriptLoad> => {
      try {
        const loaded = await resolveSavedWorkflowScript(
          name ? name : { scriptPath: scriptPath! },
          this.config,
        );
        return {
          ok: true,
          loaded,
          digest: computeWorkflowScriptDigest(loaded.script),
        };
      } catch (error) {
        return { ok: false, error };
      }
    })().then((load) => {
      this.settledScriptLoad = load;
      return load;
    });
    return this.scriptLoad;
  }

  // 【補足】トランスクリプト等に表示する 1 行説明。meta → name → scriptPath（生成/拡張機能/保存済み）→ インラインの順に判定する。
  // ファイル I/O をしない同期処理なので、生成スクリプトの判定は字句的（lexical）な比較で行う。
  getDescription(): string {
    const meta = this.resolveMeta();
    if (meta) {
      return `Run workflow: ${sanitizeLine(meta.name)}`;
    }
    if (this.params.name && this.params.script === undefined) {
      const kind = parseExtensionWorkflowName(this.params.name)
        ? 'extension'
        : 'saved';
      return `Run ${kind} workflow (${sanitizeLine(this.params.name)})`;
    }
    if (this.params.scriptPath && this.params.script === undefined) {
      if (isGeneratedWorkflowScriptPath(this.config, this.params.scriptPath)) {
        return `Run generated workflow script (${path.basename(this.params.scriptPath)})`;
      }
      const extensionWorkflow = findActiveExtensionWorkflowByPath(
        this.config,
        this.params.scriptPath,
      );
      if (extensionWorkflow) {
        return `Run extension workflow (${sanitizeLine(extensionWorkflow.name)})`;
      }
      return `Run saved workflow (${path.basename(this.params.scriptPath)})`;
    }
    return `Run a workflow script (${this.params.script?.length ?? 0} chars)`;
  }

  // 【補足】【推測】影響するファイルの場所は示さない（ファイルの読み書きはスクリプトではなくサブエージェントが行う）ため空配列。
  override toolLocations(): ToolLocation[] {
    return [];
  }

  override async getDefaultPermission(): Promise<'allow' | 'ask'> {
    const load = await this.loadReferencedScript();
    // A saved workflow that cannot be loaded has nothing to run: the call
    // fails with the load error, which lists the available names, without
    // asking the user to approve a run that cannot start. The run reuses this
    // failed load rather than reading again, so a file that appears after
    // this check never runs unapproved. Deny and ask rules still apply.
    //
    // 日本語
    // 読み込めない保存済みワークフローには実行するものが無い: 呼び出しは読み込みエラー（利用可能な名前の一覧を含む）で
    // 失敗し、開始できない実行の承認をユーザーに求めることはしない。実行時はこの失敗した読み込み結果を再利用して
    // 読み直さないので、このチェックの後に現れたファイルが未承認のまま実行されることはない。
    // deny / ask ルールは引き続き適用される。
    return load && !load.ok ? 'allow' : 'ask';
  }

  /**
   * An "always allow" for a saved or extension workflow is pinned to the
   * script it approved: `Workflow(name:gcp:audit,sha256:…)`. The digest is
   * computed from the file this call loaded. A `sha256` the model passed is
   * overwritten, and a call that loaded nothing matches no digest.
   *
   * 日本語
   * 保存済み/拡張機能のワークフローに対する「常に許可」は、承認したスクリプトに固定される:
   * `Workflow(name:gcp:audit,sha256:…)`。ダイジェストはこの呼び出しが読み込んだファイルから計算する。
   * モデルが渡した `sha256` は上書きされ、何も読み込まなかった呼び出しはどのダイジェストにも一致しない。
   */
  getPermissionMatchParams(): Record<string, unknown> {
    const load = this.settledScriptLoad;
    return {
      ...(this.params as Record<string, unknown>),
      [WORKFLOW_RULE_DIGEST_KEY]: load?.ok ? load.digest : undefined,
    };
  }

  /**
   * Show what is about to run, and scope the grant that approves it.
   *
   * Without this override the base class renders `Confirm WorkflowTool` over
   * `Run a workflow script (4127 chars)` — a character count standing in for
   * arbitrary model-authored JavaScript that may fan out to
   * `DEFAULT_MAX_AGENTS_PER_RUN` subagents, provision git worktrees and spend
   * an uncapped token budget. The asymmetry is visible within one run: the
   * subagent approvals this workflow bubbles up each get a full dialog.
   *
   * Two properties of the grant matter as much as the disclosure:
   *
   *   - An inline `script` can never be pre-approved. It is fresh
   *     model-authored source every time, so a blanket "always allow" would
   *     transfer consent from the script the user read to every script the
   *     model writes afterwards. `hideAlwaysAllow` removes the option and the
   *     empty `permissionRules` stops `injectPermissionRulesIfMissing` from
   *     supplying the bare-tool-name rule, which `buildPermissionRules`
   *     documents as matching *all* invocations.
   *   - A `scriptPath` or `name` names a file on disk that the user chose,
   *     so it can be pre-approved — scoped to that path or name, and pinned
   *     to the digest of the content shown here, so a changed script asks
   *     again. The rule is built with the same helpers the matcher uses so a
   *     tool rename moves both sides.
   *
   * 日本語
   * これから実行されるものを示し、それを承認する許可（grant）の範囲を定める。
   *
   * この override が無いと、基底クラスは `Run a workflow script (4127 chars)` の上に `Confirm WorkflowTool` と
   * 表示するだけになる — `DEFAULT_MAX_AGENTS_PER_RUN` 個のサブエージェントへファンアウトし、git worktree を
   * 用意し、上限の無いトークン予算を使い得る任意のモデル作成 JavaScript を、文字数だけで代弁させることになる。
   * この非対称は 1 回の実行の中でも見える: このワークフローが上げてくるサブエージェントの承認には、それぞれ
   * 完全なダイアログが表示されるのだから。
   *
   * 開示（disclosure）と同じくらい重要な、許可の 2 つの性質:
   *
   *   - インライン `script` は事前承認できない。毎回新たにモデルが書いたソースなので、包括的な「常に許可」は
   *     ユーザーが読んだスクリプトへの同意を、その後モデルが書くすべてのスクリプトへ移してしまう。
   *     `hideAlwaysAllow` でその選択肢を消し、空の `permissionRules` によって `injectPermissionRulesIfMissing` が
   *     素のツール名ルール（`buildPermissionRules` が *すべての* 呼び出しに一致すると説明しているもの）を
   *     補うのを止める。
   *   - `scriptPath` や `name` はユーザーが選んだディスク上のファイルを指すので事前承認できる — ただしその
   *     パスまたは名前に範囲を限定し、ここに表示した内容のダイジェストに固定するので、スクリプトが変われば
   *     再度確認される。ルールは照合側と同じヘルパーで組み立てるので、ツール名が変わっても両側が一緒に変わる。
   */
  override async getConfirmationDetails(
    _abortSignal: AbortSignal,
  ): Promise<ToolCallConfirmationDetails> {
    const load = await this.loadReferencedScript();
    const loaded = load?.ok ? load : undefined;
    const meta = loaded
      ? readMetaForConfirmation(loaded.loaded.script)
      : this.resolveMeta();
    // The consent surface classifies canonically (the loader's own
    // normalization) so the label matches the content that actually loads.
    // 承認画面（consent surface）は正規化した形（ローダー自身の正規化）で分類するので、ラベルが実際に
    // 読み込まれる内容と一致する。
    const isGeneratedScriptPath =
      this.params.scriptPath !== undefined &&
      (await isGeneratedWorkflowScriptPathCanonical(
        this.config,
        this.params.scriptPath,
      ));
    // 【補足】インラインスクリプトを永続化したコピー（generated/inline/<runId>.js）を指す scriptPath か。
    // その場合はインラインと同様に「常に許可」を出さない（下の isInlineScript）。
    const isGeneratedInlineScriptPath =
      this.params.scriptPath !== undefined &&
      (await isWorkflowScriptPathWithinCanonicalRoot(
        this.params.scriptPath,
        path.dirname(this.config.storage.getInlineWorkflowScriptPath('wf_0')),
      ));
    // An extension's file is third-party: name the extension workflow rather
    // than presenting it as one the user saved.
    // 拡張機能のファイルはサードパーティのもの: ユーザーが保存したものとして見せず、拡張機能のワークフローとして名前を示す。
    const extensionWorkflow = isGeneratedScriptPath
      ? undefined
      : this.params.name
        ? getActiveExtensionWorkflows(this.config).find(
            (workflow) => workflow.name === this.params.name,
          )
        : this.params.scriptPath !== undefined
          ? await findActiveExtensionWorkflowByPathCanonical(
              this.config,
              this.params.scriptPath,
            )
          : undefined;
    const body = buildConfirmationPrompt(
      this.params,
      meta,
      isGeneratedScriptPath
        ? { kind: 'generated' }
        : extensionWorkflow
          ? { kind: 'extension', workflow: extensionWorkflow }
          : { kind: 'saved' },
      loaded
        ? {
            scriptPath: loaded.loaded.scriptPath,
            script: loaded.loaded.script,
            digest: loaded.digest,
          }
        : load
          ? { error: describeLoadError(load) }
          : undefined,
    );

    // The cost warning belongs before the spend, not after it. The registry
    // latch flips on read, so surfacing it here means the post-hoc copy on
    // the result path suppresses itself rather than repeating.
    // コストの警告は支出の後ではなく前に置くべきものだ。レジストリのラッチ（latch）は読み取り時に切り替わるので、
    // ここで表示すれば結果側の事後表示は自ら抑止され、繰り返されない。
    const banner = resolveUsageBanner(
      this.config,
      this.config.getWorkflowRunRegistry?.(),
      WorkflowBudgetImpl.fromConfig(this.config),
    );

    const isInlineScript =
      this.params.script !== undefined || isGeneratedInlineScriptPath;
    // Nothing loaded means nothing to pin a grant to.
    // 何も読み込まれていなければ、許可を固定する対象も無い。
    const grantRule =
      isInlineScript || !loaded
        ? undefined
        : buildWorkflowGrantRule(this.params, loaded.digest);
    const details: ToolInfoConfirmationDetails = {
      type: 'info',
      title: 'Run a dynamic workflow?',
      prompt: banner ? `${banner}${body}` : body,
      // The body is a script excerpt and a phase list: rendering it as
      // Markdown would swallow the very characters the reader needs to see.
      // 本文はスクリプトの抜粋とフェーズ一覧: Markdown として描画すると、読み手が見る必要のある
      // 文字そのものが飲み込まれてしまう。
      renderPromptAsPlainText: true,
      hideAlwaysAllow: grantRule === undefined,
      permissionRules: grantRule ? [grantRule] : [],
      onConfirm: async (
        _outcome: ToolConfirmationOutcome,
        _payload?: ToolConfirmationPayload,
      ) => {
        // No-op: persistence is handled by coreToolScheduler via PM rules.
        // 何もしない: 永続化は coreToolScheduler が権限マネージャー（PM）のルール経由で行う。
      },
    };
    return details;
  }

  // 【補足】ツール本体の実行。手順:
  //   1. バックグラウンド指定時: 既に中断済みならキャンセル結果、ホストが非対応ならエラーを返す
  //   2. WorkflowRunner.start() で実行を登録・開始する（開始前のキャンセルやコンパイル失敗はここで処理）
  //   3. バックグラウンドなら実行ハンドル（runId・パス）をすぐ返す
  //   4. フォアグラウンドなら handle.completion を await し、成功/失敗に応じて結果と run trailer を組み立てる
  override async execute(
    signal: AbortSignal,
    updateOutput?: (output: ToolResultDisplay) => void,
    _shellExecutionConfig?: ShellExecutionConfig,
  ): Promise<WorkflowToolResult> {
    const runInBackground = this.params.run_in_background === true;
    if (runInBackground && signal.aborted) {
      return startCancelledResult();
    }
    if (runInBackground && !this.sessionOwned) {
      const error = getBackgroundWorkflowError(this.config);
      if (error) {
        return {
          llmContent: error,
          returnDisplay: error,
          error: { message: error, type: ToolErrorType.EXECUTION_DENIED },
        };
      }
    }
    const load = this.loadReferencedScript();
    let handle: WorkflowRunHandle;
    try {
      // 【補足】`...(cond ? { key: value } : {})` はオブジェクトスプレッドで、条件を満たすときだけそのプロパティを含める書き方。
      handle = await WorkflowRunner.start({
        config: this.config,
        signal,
        toolUseId: this.callId,
        ...(this.workflowName ? { workflowName: this.workflowName } : {}),
        ...authoringHintOption(this.authoredScriptHint()),
        script: this.params.script,
        scriptPath: this.params.scriptPath,
        ...(load ? { loadScript: () => unwrapScriptLoad(load) } : {}),
        args: this.params.args,
        sourceRef: this.params.sourceRef,
        resumeFromRunId: this.params.resumeFromRunId,
        dispatch: this.toolOptions.dispatch,
        runInBackground,
        notifyOnCompletion: this.notifyOnCompletion,
        ...(!this.sessionOwned && this.config.isWorkflowNameOnly?.() === true
          ? { restrictNestedScriptPaths: true }
          : {}),
        onUpdate:
          !runInBackground && updateOutput
            ? (entry) => safeEmitUpdate(updateOutput, entry)
            : undefined,
      });
    } catch (error) {
      // Two cancel sources reach a start before it registers: the caller's
      // own signal (background only — a foreground start registers and
      // settles `cancelled` instead), and a registry-side cancel
      // (`cancelStarting`, `abortAll`) that aborts the run's controller
      // while the caller's signal stays live, in either mode. The runner
      // reports the latter with a typed error; both are the same outcome
      // to the model.
      //
      // 日本語
      // 開始が登録される前に届くキャンセル元は 2 つある: 呼び出し元自身のシグナル（バックグラウンドのみ —
      // フォアグラウンドの開始は登録された上で `cancelled` として決着する）と、呼び出し元のシグナルは生きたまま
      // レジストリ側が実行のコントローラーを中断するキャンセル（`cancelStarting`、`abortAll`。どちらのモードでも起こる）。
      // ランナーは後者を型付きのエラーで報告する。モデルから見ればどちらも同じ結果である。
      if (
        error instanceof WorkflowStartCancelledError ||
        (runInBackground && signal.aborted)
      ) {
        return startCancelledResult();
      }
      // A script that never compiled has no run behind it, so reporting it as
      // a failed workflow would be wrong twice: it invites the model to go
      // looking for a runId that was never minted, and it reads as "the
      // orchestration broke" when the actual problem is a typo the model can
      // fix and re-send.
      //
      // 日本語
      // コンパイルすらされなかったスクリプトの背後に実行は存在しないので、それを失敗したワークフローとして
      // 報告するのは二重に誤りだ: 発行されていない runId をモデルに探させることになり、実際の問題はモデルが
      // 直して再送できるタイプミスなのに「オーケストレーションが壊れた」と読めてしまう。
      if (error instanceof WorkflowScriptNotLaunchedError) {
        // The earliest and most common first-attempt failure, and the one a
        // model is most likely to hit without having read the reference.
        // Mirrored into `error.message` for the same reason the run-failure
        // trailer is: the scheduler surfaces that string.
        //
        // 日本語
        // 最も早く最も頻繁な初回の失敗であり、モデルがリファレンスを読まずに遭遇しやすいものでもある。
        // 実行失敗時のトレーラーと同じ理由で `error.message` にも反映する: スケジューラーが表示するのはその文字列だから。
        const hint = this.authoredScriptHint();
        const text = hint ? `${error.message}\n${hint}` : error.message;
        return {
          llmContent: [{ text }],
          returnDisplay: error.message,
          error: {
            message: text,
            type: ToolErrorType.INVALID_TOOL_PARAMS,
          },
        };
      }
      throw error;
    }
    if (runInBackground) {
      // 【補足】バックグラウンド実行: 完了を待たずに runId 等の受付票を返す。完了は後のターンで会話に通知される。
      const status = handle.registry?.get(handle.runId)?.status ?? 'running';
      const usageBanner = resolveUsageBanner(
        this.config,
        handle.registry,
        handle.budget,
      );
      return {
        workflowRunId: handle.runId,
        ...(handle.scriptPath ? { scriptPath: handle.scriptPath } : {}),
        ...(handle.journalPath ? { journalPath: handle.journalPath } : {}),
        ...(handle.sourceRef ? { sourceRef: handle.sourceRef } : {}),
        llmContent: [
          {
            text: buildBackgroundStartText(handle, status),
          },
        ],
        returnDisplay:
          usageBanner +
          `Workflow ${handle.runId} started in the background (status: ${status}). Use Background Tasks to observe, cooperatively pause/resume, or stop it.`,
      };
    }
    // 【補足】フォアグラウンド実行: 実行の決着（settlement）を待つ。ok なら成功、そうでなければ失敗/キャンセル。
    const settlement = await handle.completion;
    if (settlement.ok) {
      const { outcome } = settlement;
      const usageBanner = resolveUsageBanner(
        this.config,
        handle.registry,
        handle.budget,
      );

      // FIX-7 (UP-C2): unwrap the script result so the run's own bookkeeping
      // (phases, logs, the display payload below) does not wrap the script's
      // return value. That full metadata stays in returnDisplay for the UI.
      // The one exception is the run trailer appended after this value: a
      // result the model cannot name, read back or resume is a result it
      // cannot follow up on, so a short run handle is worth its few lines.
      //
      // T12 / T18 (PR #4732 R1): defensive serialization. A successful
      // workflow whose `return` value is a BigInt, a circular reference,
      // or otherwise non-JSON used to be reported as `Workflow failed:
      // Converting circular structure to JSON` — the script succeeded but
      // the post-processing crashed. Wrap each JSON.stringify in its own
      // try/catch with a clear placeholder so a serialization issue
      // degrades gracefully instead of masquerading as a run failure.
      //
      // 日本語
      // FIX-7 (UP-C2): スクリプトの結果を包まずに取り出し、実行自身の記録（フェーズ、ログ、下の表示用ペイロード）で
      // スクリプトの戻り値を包まないようにする。その完全なメタデータは UI 用に returnDisplay に残す。
      // 唯一の例外はこの値の後ろに付ける実行トレーラー（run trailer）: モデルが名前で指せず、読み返せず、再開も
      // できない結果は追跡しようがないので、短い実行ハンドルには数行分の価値がある。
      //
      // T12 / T18 (PR #4732 R1): 防御的なシリアライズ。成功したワークフローの `return` 値が BigInt や循環参照など
      // JSON にできない値だと、以前は `Workflow failed: Converting circular structure to JSON` と報告されていた —
      // スクリプトは成功したのに後処理がクラッシュしていた。各 JSON.stringify をそれぞれ try/catch で包み、
      // 分かりやすいプレースホルダーを使うことで、シリアライズの問題が実行失敗を装わず穏当に劣化するようにする。
      const llmText = safeStringifyResult(outcome.result);
      // P4: surface the extracted `export const meta` declaration in the
      // display payload so the user (and future /workflows listing) can
      // see the workflow's name / description / phases without re-reading
      // the script. Omitted when the script had no meta declaration to
      // keep the payload shape minimal.
      //
      // 日本語
      // P4: 抽出した `export const meta` 宣言を表示用ペイロードに出し、ユーザー（や将来の /workflows 一覧）が
      // スクリプトを読み直さずにワークフローの名前・説明・フェーズを見られるようにする。スクリプトに meta 宣言が
      // 無い場合は、ペイロードの形を最小に保つため省略する。
      const displayJson = safeStringifyDisplayPayload({
        runId: outcome.runId,
        ...(handle.sourceRef ? { sourceRef: handle.sourceRef } : {}),
        ...(outcome.meta ? { meta: outcome.meta } : {}),
        phases: outcome.phases,
        logs: outcome.logs,
        result: outcome.result,
        // P5: surface the per-run token total in the terminal display so
        // the user sees actual usage even without opening the dialog.
        // P5 R1 (#11): align with `buildLivePhaseTreeDisplay` — include
        // tokens whenever ANY usage is reported OR a cap is set, not
        // only when spend > 0. A capped-but-zero-spend run still wants
        // the cap visible so the user sees the gate engaged.
        // Per run, like `/workflows`; a turn target adds the turn's figures
        // beside them rather than in place of them.
        //
        // 日本語
        // P5: 実行ごとのトークン合計を最終表示に出し、ダイアログを開かなくても実際の使用量が見えるようにする。
        // P5 R1 (#11): `buildLivePhaseTreeDisplay` と揃える — 支出 > 0 の場合だけでなく、何らかの使用量が報告されたか
        // 上限が設定されていればトークン情報を含める。上限ありで支出 0 の実行でも、ゲートが効いていることが
        // 分かるよう上限は表示したい。
        // `/workflows` と同じく実行単位の値。ターン目標がある場合は、それを置き換えるのではなくターンの数値を横に添える。
        ...(handle.budget.runSpent() > 0 || handle.budget.total !== null
          ? {
              tokens: {
                spent: handle.budget.runSpent(),
                total: handle.budget.runCap(),
                ...(handle.budget.source === 'directive'
                  ? {
                      turnSpent: handle.budget.spent(),
                      turnTotal: handle.budget.total,
                    }
                  : {}),
              },
            }
          : {}),
      });

      return {
        ...(handle.scriptPath ? { scriptPath: handle.scriptPath } : {}),
        ...(handle.journalPath ? { journalPath: handle.journalPath } : {}),
        ...(handle.sourceRef ? { sourceRef: handle.sourceRef } : {}),
        // Two parts: the script's return value is left exactly as it was,
        // and the run handle follows as a separate part. Note what this does
        // NOT mean — `convertToFunctionResponse` joins the text parts with a
        // newline, so the model reads `<return value>\n--- workflow run ---…`
        // as one string. Keeping them apart is still what makes the return
        // value untouched at the tool boundary, keeps `returnDisplay` clean,
        // and gives the per-tool head/tail truncator a distinct trailer part.
        // The scheduler-wide persistence gate may still fold both parts into
        // one head-only preview when their combined text crosses its limit.
        //
        // 日本語
        // 2 つのパート: スクリプトの戻り値はそのまま残し、実行ハンドルは別パートとして後ろに付ける。これが意味
        // *しない* ことに注意 — `convertToFunctionResponse` はテキストパートを改行で連結するので、モデルは
        // `<戻り値>\n--- workflow run ---…` を 1 つの文字列として読む。それでも分けておくことで、ツール境界で
        // 戻り値が手付かずのまま保たれ、`returnDisplay` もきれいに保たれ、ツールごとの先頭/末尾切り詰め処理に
        // 独立したトレーラーパートを渡せる。ただしスケジューラー全体の永続化ゲートは、合計テキストが上限を超えると
        // 両パートを先頭だけのプレビュー 1 つにまとめることがある。
        llmContent: [
          { text: llmText },
          { text: buildRunTrailer(this.config, handle, this.params.args) },
        ],
        returnDisplay: usageBanner + '```json\n' + displayJson + '\n```',
      };
    } else {
      // FIX-H (Round 5 SEC Minor): surface only the message — never the
      // stack frame — to the LLM and the UI. Caller's stderr/debug log
      // can still see the full stack via standard logging mechanisms.
      //
      // Cross-realm `instanceof Error` is false for vm-realm Errors; use
      // duck-typed extraction so script-thrown errors aren't coerced to
      // their "Error: <msg>" toString() form.
      //
      // 日本語
      // FIX-H (Round 5 SEC Minor): LLM と UI にはメッセージだけを出し、スタックフレームは決して出さない。
      // 呼び出し元の stderr / デバッグログでは標準のログ機構で完全なスタックを見られる。
      //
      // 別レルム（cross-realm）の `instanceof Error` は vm レルムの Error に対して false になるため、
      // ダックタイピングで取り出し、スクリプトが投げたエラーが "Error: <msg>" の toString() 形式に変換されないようにする。
      // 【補足】ワークフロースクリプトは node:vm の別コンテキスト（レルム）で動くので、そこで生成された Error は
      // ホスト側の Error クラスとは別物になり、instanceof 判定が効かない。
      const { message, details } = settlement;
      const { phases, logs, meta } = details ?? {};
      const cancelled =
        handle.registry?.get(handle.runId)?.status === 'cancelled';
      const failureText = cancelled
        ? 'Workflow cancelled.'
        : `Workflow failed: ${clampForDisplay(
            sanitizeWorkflowText(message),
            TRAILER_ERROR_CHARS,
          )}`;
      const trailer = buildRunTrailer(
        this.config,
        handle,
        this.params.args,
        logs,
        !cancelled,
        cancelled ? null : this.authoredScriptHint(),
      );
      // T19 (PR #4732 R1): if the orchestrator preserved phases / logs
      // accumulated before the failure, include them in the display so
      // the user can see what ran before the error.
      // P4: also surface the extracted meta on the failure path. The script
      // body may have thrown long after the meta declaration parsed
      // cleanly; keeping name/description/phases visible on failure helps
      // the user identify which workflow ran.
      // P5 T7: banner is intentionally OMITTED on the failure path.
      // The scheduler's `createErrorResponse` (coreToolScheduler.ts:801)
      // hard-codes `resultDisplay: error.message` whenever a tool
      // returns `error` — overriding any returnDisplay we set. Firing
      // the banner here would (a) be invisible to TUI users since the
      // scheduler drops it, AND (b) consume the registry's one-shot
      // latch, so the NEXT successful run would silently skip the
      // banner too. The trade-off: a brand-new user whose FIRST
      // workflow throws will not see the banner until a later
      // successful run. Mitigation: WorkflowTool's failure message
      // already names the error; the banner is meta-documentation
      // about a separate env knob, not run-specific guidance.
      //
      // 日本語
      // T19 (PR #4732 R1): オーケストレーターが失敗前に蓄積したフェーズ/ログを保持していれば、それを表示に含め、
      // エラーの前に何が動いたかをユーザーが見られるようにする。
      // P4: 失敗経路でも抽出した meta を出す。スクリプト本体は meta 宣言が正常に解析されたずっと後で例外を
      // 投げたかもしれない。失敗時も名前・説明・フェーズを見えるようにしておくと、どのワークフローが
      // 動いたのかユーザーが特定しやすい。
      // P5 T7: 失敗経路ではバナーを意図的に *省略* する。スケジューラーの `createErrorResponse`
      // （coreToolScheduler.ts:801）は、ツールが `error` を返すと常に `resultDisplay: error.message` にし、
      // こちらで設定した returnDisplay を上書きする。ここでバナーを出すと、(a) スケジューラーが捨てるので
      // TUI ユーザーには見えず、かつ (b) レジストリの一度きりのラッチを消費してしまうため、*次の* 成功した実行でも
      // バナーが黙って出なくなる。トレードオフ: 最初のワークフローが例外を投げた新規ユーザーは、後で成功するまで
      // バナーを見られない。緩和策: WorkflowTool の失敗メッセージは既にエラーを示しており、バナーは個々の実行の
      // 案内ではなく、別の環境変数ノブに関するメタな説明にすぎない。
      // 【注意: 実装との差異】「coreToolScheduler.ts:801」という行番号は古い。さらに基準コミット時点では、ツールが
      // `error` 付きで返した結果は createErrorResponse（同ファイル 1314 行目付近）ではなく、実行後の失敗処理
      // （同ファイル 8030 行目付近の `let resultDisplay = toolResult.returnDisplay`）で組み立てられ、returnDisplay は
      // 空文字列のときだけエラーメッセージに置き換えられる。つまり「returnDisplay が常に error.message で上書きされる」
      // という前提は現在の実装とは一致しないように見える（このコメントは古い挙動を前提にしている）。
      const display = `${cancelled ? 'Workflow cancelled.' : `Workflow failed: ${message}`}\n\n${safeStringifyDisplayPayload(
        {
          runId: handle.runId,
          ...(meta ? { meta } : {}),
          phases: phases ?? [],
          logs: logs ?? [],
        },
      )}`;
      return {
        ...(handle.scriptPath ? { scriptPath: handle.scriptPath } : {}),
        ...(handle.journalPath ? { journalPath: handle.journalPath } : {}),
        ...(handle.sourceRef ? { sourceRef: handle.sourceRef } : {}),
        // The failure message alone names what threw but not where to look:
        // the logs the runtime already mirrored (`dispatch failed (result not
        // consumed)` and friends) only reached `returnDisplay`, which the
        // scheduler overwrites with `error.message` — so the model never saw
        // them. Mirror the two content parts into the error message because
        // that is the only text the non-timeout scheduler branch delivers.
        //
        // 日本語
        // 失敗メッセージだけでは何が例外を投げたかは分かっても、どこを見ればよいかは分からない: ランタイムが既に
        // 反映したログ（`dispatch failed (result not consumed)` など）は `returnDisplay` にしか届かず、スケジューラーは
        // それを `error.message` で上書きする — そのためモデルはそれを見ていなかった。タイムアウト以外の
        // スケジューラー分岐が届けるテキストはエラーメッセージだけなので、2 つのコンテンツパートをエラーメッセージにも反映する。
        llmContent: [{ text: failureText }, { text: trailer }],
        returnDisplay: display,
        // FIX-10 (REUSE-I1): use the standard ToolErrorType.EXECUTION_FAILED
        // code so error routing / dashboards can classify workflow failures
        // the same way as other execution-time tool errors.
        //
        // 日本語
        // FIX-10 (REUSE-I1): 標準の ToolErrorType.EXECUTION_FAILED コードを使い、エラーのルーティングやダッシュボードが
        // ワークフローの失敗を他の実行時ツールエラーと同じように分類できるようにする。
        error: {
          message: `${failureText}\n${trailer}`,
          type: ToolErrorType.EXECUTION_FAILED,
        },
      };
    }
  }
}

/** Log lines carried back to the model on the failure path. （失敗経路でモデルに返すログの行数） */
const TRAILER_LOG_LINES = 20;
/** Per-line bound that keeps the recovery handle below the scheduler gate. （1 行あたりの上限文字数。回復用ハンドル全体がスケジューラーのゲートを下回るように保つ） */
const TRAILER_LOG_LINE_CHARS = 400;
/** Bound for the thrown message before the recovery handle is appended. （回復用ハンドルを付ける前の、例外メッセージの上限文字数） */
const TRAILER_ERROR_CHARS = 4000;

/**
 * The run handle, as plain text for the model: run id, the script on disk,
 * the journal, what the fan-out cost, and the exact call that resumes it.
 *
 * Emitted as a second `llmContent` part that follows the script's return
 * value rather than wrapping it: the first part keeps exactly the bytes it
 * had before, and everything downstream that reads a workflow result at the
 * tool boundary sees the same value it always did. Downstream of the
 * scheduler the two parts are joined with a newline into one function
 * response, so what the model reads is the return value with this block
 * appended — which is the point. Without it the model was handed a result it
 * could not follow up on: no run id to name to `/workflows`, no path to read
 * the per-agent results from, and no way to resume short of re-sending the
 * whole script.
 *
 * Every field is omitted when the run does not have it (a config without
 * `storage` has no journal; an inline script that could not be persisted has
 * no path), so the trailer never names a file that is not there.
 *
 * 日本語
 * モデル向けのプレーンテキストの実行ハンドル: 実行 ID、ディスク上のスクリプト、ジャーナル、ファンアウトの
 * コスト、そして再開するための正確な呼び出し。
 *
 * スクリプトの戻り値を包むのではなく、その後に続く 2 つ目の `llmContent` パートとして出力する: 1 つ目のパートは
 * 以前とまったく同じバイト列を保ち、ツール境界でワークフローの結果を読む下流の処理はすべて従来通りの値を見る。
 * スケジューラーの下流では 2 つのパートが改行で連結されて 1 つの関数レスポンスになるので、モデルが読むのは
 * 戻り値の後ろにこのブロックが付いたもの — それが狙いである。これが無いとモデルは追跡しようのない結果を
 * 渡されていた: `/workflows` に伝える実行 ID も、エージェントごとの結果を読むパスも無く、スクリプト全体を
 * 再送する以外に再開の手段も無かった。
 *
 * 実行が持っていない項目はすべて省略する（`storage` の無い config にはジャーナルが無く、永続化できなかった
 * インラインスクリプトにはパスが無い）ので、トレーラーが存在しないファイルを示すことはない。
 * 【補足】出力される行の並び: `--- workflow run ---` → runId → script → journal → agents（件数の内訳）→ tokens
 * → failures（失敗したエージェント）→ resume（再開用の呼び出しとアドバイス）→ 失敗時ヒント → logs（末尾 20 行）。
 * 呼び出し元: execute() の成功経路と失敗経路。
 */
function buildRunTrailer(
  config: Config,
  handle: WorkflowRunHandle,
  args: unknown,
  logs?: string[],
  includeResume = true,
  authoringHint: string | null = null,
): string {
  const lines = [
    '--- workflow run ---',
    `runId: ${sanitizeLine(handle.runId)}`,
  ];
  if (handle.scriptPath) {
    lines.push(`script: ${sanitizeLine(handle.scriptPath)}`);
  }
  if (handle.journalPath) {
    lines.push(`journal: ${sanitizeLine(handle.journalPath)}`);
  }
  const entry = handle.registry?.get(handle.runId);
  let failedCount = 0;
  if (entry) {
    // 【補足】ディスパッチ（エージェント起動）の履歴をステータス別に数える小さなヘルパー。
    const countByStatus = (status: WorkflowDispatchTraceStatus): number =>
      entry.dispatches.reduce(
        (n, dispatch) => (dispatch.status === status ? n + 1 : n),
        0,
      );
    const respawned = entry.agentsRespawned ?? 0;
    failedCount = countByStatus('failed');
    lines.push(
      `agents: ${entry.dispatches.length} dispatched` +
        (respawned > 0 ? ` (${respawned} re-ran from a prior run)` : '') +
        ` · ${countByStatus('completed')} completed · ${countByStatus('cached')} cached · ${failedCount} failed · ${countByStatus('cancelled')} cancelled`,
    );
  }
  // What this run's agents spent, always; under a turn target, also where
  // the whole turn stands against it — the number the next dispatch in this
  // turn will be gated on.
  // この実行のエージェントが使った量は常に出す。ターン目標がある場合は、ターン全体がそれに対してどこにいるかも出す —
  // このターンの次のディスパッチが判定に使う数値である。
  const budget = handle.budget;
  const runSpent = budget.runSpent();
  lines.push(
    budget.source === 'directive' && budget.total !== null
      ? `tokens: ${runSpent} spent by this run · ${budget.spent()} / ${budget.total} this turn` +
          (budget.directiveText
            ? ` (${sanitizeLine(budget.directiveText)} directive)`
            : '')
      : budget.total === null
        ? `tokens: ${runSpent} spent (no cap)`
        : `tokens: ${runSpent} / ${budget.total} spent`,
  );
  // Which agents came back empty and why. A script that reads `null` for a
  // failed agent may well return a perfectly well-formed result built from
  // the survivors, so a run can look successful while a third of its fan-out
  // is missing. The count on the agents line says how many; this says which.
  // どのエージェントが空で戻り、なぜか。失敗したエージェントについて `null` を読むスクリプトは、生き残りから
  // 組み立てた完全に整った結果を返すかもしれず、ファンアウトの 3 分の 1 が欠けていても実行は成功に見え得る。
  // agents 行の件数は「何件か」を示し、これは「どれか」を示す。
  const failures = entry ? buildFailureLines(entry) : [];
  if (failures.length > 0 && entry) {
    lines.push(
      `failures (${failedCount}):`,
      ...failures.map((line) =>
        clampForDisplay(sanitizeLine(line), TRAILER_LOG_LINE_CHARS),
      ),
    );
  }
  // Built by the shared resume builder, the same one the background
  // completion notification uses: this string is copied verbatim into the
  // next tool call, and a second implementation would drift on `args` —
  // silently, because a resume without them still runs and simply misses
  // every journal key.
  //
  // 日本語
  // バックグラウンド完了通知と同じ共有の再開ビルダーで組み立てる: この文字列は次のツール呼び出しにそのまま
  // コピーされるので、2 つ目の実装があると `args` についてずれていく — しかも黙って。`args` を欠いた再開も
  // 実行自体はされ、単にジャーナルのキーがすべて外れるだけだから。
  const resume = buildResumeCall({
    runId: handle.runId,
    scriptPath: handle.scriptPath,
    args,
    ...(config.isWorkflowNameOnly?.() === true
      ? { nameOnly: true, resumeName: entry?.resumeName }
      : {}),
  });
  // A resume replays the run's journal, so a run that wrote none is not
  // offered one: the call would be refused.
  // 再開は実行のジャーナルを再生するので、ジャーナルを書かなかった実行には再開を提示しない: その呼び出しは拒否されるから。
  if (resume && includeResume && handle.journalPath) {
    // A name-only resume call is built from the name, not the path, so the
    // path is read only when the run has one.
    // name-only の再開呼び出しはパスではなく名前から組み立てるので、パスは実行がそれを持つときだけ読む。
    const scriptPath = handle.scriptPath;
    // An extension's file is third-party and an extension update replaces
    // it, so the copy has to land somewhere the user owns.
    // Same test as the registry's recovery advice: a qualified run name, or a
    // path an active extension ships.
    // 拡張機能のファイルはサードパーティのもので、拡張機能の更新で置き換わるため、コピーはユーザーが所有する場所に置く必要がある。
    // レジストリの回復アドバイスと同じ判定: 修飾付きの実行名か、有効な拡張機能が同梱するパスか。
    const isExtensionWorkflow =
      (entry?.workflowName !== undefined &&
        parseExtensionWorkflowName(entry.workflowName) !== null) ||
      (scriptPath !== undefined &&
        findActiveExtensionWorkflowByPath(config, scriptPath) !== undefined);
    // 【補足】pathAdvice: 拡張機能 → .qwen/workflows にコピー、保存済み → コピーしてから変更、生成スクリプト → そのコピーを編集。
    const pathAdvice = isExtensionWorkflow
      ? "this reads an extension's workflow file; copy it into .qwen/workflows before making a run-specific change"
      : entry?.workflowName ||
          (scriptPath !== undefined &&
            !isGeneratedWorkflowScriptPath(config, scriptPath))
        ? 'this reads the saved workflow; copy it before making a run-specific change'
        : 'edit that generated copy first if the script needs to change';
    lines.push(
      `resume: ${resume} — ${pathAdvice}; the journal replays the longest unchanged prefix of agent() calls, and the first changed call onward runs live.`,
    );
    if (hasUninlinableResumeArgs({ runId: handle.runId, args })) {
      lines.push(RESUME_ARGS_TOO_LARGE_NOTE);
    }
  } else if (resume && includeResume) {
    lines.push(NO_JOURNAL_NO_RESUME_NOTE);
  }
  // A script that threw has to be rewritten, and the model may have written
  // it without reading the reference — the description only points at it. The
  // caller decides whether this run is one the model authored, and the wording
  // comes from what this session's description actually holds. A name the
  // runner resolved — from a resumed run too, which a caller re-running a
  // saved workflow's inline source does not pass — wins: the resume advice
  // above then says to copy the saved workflow, not to fix the script.
  //
  // 日本語
  // 例外を投げたスクリプトは書き直す必要があり、モデルはリファレンスを読まずに書いたかもしれない — 説明文は
  // リファレンスを指し示すだけだから。この実行がモデルの作成したものかは呼び出し元が判断し、文言はこのセッションの
  // 説明文に実際に含まれる内容から取る。ランナーが解決した名前（再開された実行からのものも含む。保存済み
  // ワークフローのインラインソースを再実行する呼び出し元はそれを渡さない）が優先される: その場合、上の再開
  // アドバイスは「スクリプトを直せ」ではなく「保存済みワークフローをコピーせよ」と言う。
  if (authoringHint && !entry?.workflowName) lines.push(authoringHint);
  const tail = (logs ?? []).slice(-TRAILER_LOG_LINES);
  if (tail.length > 0) {
    lines.push(
      `logs (last ${tail.length}):`,
      ...tail.map((line) =>
        clampForDisplay(sanitizeLine(line), TRAILER_LOG_LINE_CHARS),
      ),
    );
  }
  return lines.join('\n');
}

/**
 * Launch receipt for a backgrounded run. The run id alone was not enough to
 * act on: the completion arrives in a later turn, and until it does the model
 * has nothing to read. The script and journal paths are the two files that
 * exist from the moment the run starts.
 *
 * 日本語
 * バックグラウンド実行の受付票（launch receipt）。実行 ID だけでは行動に移せなかった: 完了は後のターンに届き、
 * それまでモデルには読むものが何も無い。スクリプトとジャーナルのパスは、実行開始の瞬間から存在する 2 つのファイルである。
 */
function buildBackgroundStartText(
  handle: WorkflowRunHandle,
  status: string,
): string {
  const lines = [
    'Workflow started in background.',
    `Run ID: ${sanitizeLine(handle.runId)}`,
    `Status: ${sanitizeLine(status)}`,
  ];
  if (handle.scriptPath) {
    lines.push(`Script file: ${sanitizeLine(handle.scriptPath)}`);
  }
  if (handle.journalPath) {
    lines.push(`Journal: ${sanitizeLine(handle.journalPath)}`);
  }
  lines.push(
    `You will be notified when it settles. Use /workflows ${sanitizeLine(handle.runId)} for the live phase tree.`,
  );
  return lines.join('\n');
}

// 【補足】run_in_background が使えない理由（エラーメッセージ）を返す。使えるなら null。
// ホストがバックグラウンドワークフローに非対応な理由（Session Agent、チャネル、無効化/bare/非信頼ワークスペース）を
// 具体的に示し、さらに完了通知の経路（completion callback）が無ければ拒否する。
// validateToolParamValues()（検証時）と execute()（実行時）から呼ばれる。
function getBackgroundWorkflowError(config: Config): string | null {
  if (!hostSupportsBackgroundWorkflows(config)) {
    if (config.isSessionAgentSession?.() === true) {
      return 'WorkflowTool: Qwen Session Agents must run workflows in the foreground to return the result to the calling session. Omit `run_in_background`.';
    }
    if (getChannelWorkflowOrigin()?.backgroundWorkflowBlocked === true) {
      return 'WorkflowTool: this channel target cannot receive background results. Omit `run_in_background` to run the workflow in the foreground.';
    }
    if (isBackgroundWorkflowBlocked()) {
      return 'WorkflowTool: this turn has no channel chat to report a background result to. Omit `run_in_background` to run the workflow in the foreground.';
    }
    return 'WorkflowTool: `run_in_background` is not available in this session: its workflow controls are off (workflows disabled, bare mode, or an untrusted workspace), so a background run could not be watched or stopped.';
  }
  if (!config.getWorkflowRunRegistry().hasCompletionCallback()) {
    return 'WorkflowTool: `run_in_background` requires an active workflow completion channel.';
  }
  return null;
}

// 【補足】開始前にキャンセルされた場合のツール結果。
function startCancelledResult(): WorkflowToolResult {
  return {
    llmContent: 'Workflow was cancelled before it could start.',
    returnDisplay: 'Workflow cancelled.',
    // Same returned-interruption shape as the monitor: nothing ran, so the
    // scheduler must not tell the model the call completed.
    // モニターと同じ「戻り値で中断を示す」形: 何も実行されていないので、スケジューラーは呼び出しが完了したと
    // モデルに伝えてはならない。
    interruptedBeforeCompletion: true,
  };
}

/**
 * P4b: render an in-flight workflow as a compact JSON block for
 * `_updateOutput`. Same shape as the terminal `returnDisplay` so the
 * TUI does not need a separate live renderer. Logs are omitted from
 * the live snapshot — they would churn at >10Hz and the per-line
 * channel adds little value while a workflow is still running.
 *
 * 日本語
 * P4b: 実行中のワークフローを `_updateOutput` 用のコンパクトな JSON ブロックとして描画する。最終の
 * `returnDisplay` と同じ形なので、TUI は別のライブ描画処理を必要としない。ライブスナップショットではログを省く —
 * 10Hz を超える頻度で変化し得るうえ、ワークフロー実行中は行単位のチャネルの価値が小さいため。
 */
function buildLivePhaseTreeDisplay(entry: WorkflowTask): string {
  const payload: Record<string, unknown> = {
    runId: entry.runId,
    ...(entry.meta ? { meta: entry.meta } : {}),
    status: entry.status,
    currentPhase: entry.currentPhase,
    phases: entry.phases,
    agentsDispatched: entry.agentsDispatched,
    agentsCompleted: entry.agentsCompleted,
  };
  // P5: include budget info when there's any usage to report OR a cap
  // is set. Both `tokensSpent > 0` and `tokenBudgetTotal !== null` are
  // independently meaningful: an uncapped run that's spent tokens
  // wants the spent total; a capped run with 0 spent still wants the
  // cap visible so the user sees the gate. Keeps the JSON minimal in
  // the common case (no cap, nothing spent yet).
  //
  // 日本語
  // P5: 報告すべき使用量があるか上限が設定されていれば予算情報を含める。`tokensSpent > 0` と
  // `tokenBudgetTotal !== null` はそれぞれ独立に意味がある: 上限なしでトークンを使った実行は使用量を見たいし、
  // 上限ありで 0 の実行もゲートが見えるよう上限を表示したい。よくあるケース（上限なし・まだ未使用）では JSON を最小に保つ。
  if (entry.tokensSpent > 0 || entry.tokenBudgetTotal !== null) {
    payload['tokens'] = {
      spent: entry.tokensSpent,
      total: entry.tokenBudgetTotal,
    };
  }
  // 【補足】完了通知が有効なフォアグラウンド実行中だけ、案内文を JSON の前に付ける。JSON 化に失敗したら 1 行の要約に落とす。
  try {
    const guidance =
      entry.notifyOnCompletion &&
      !entry.isBackgrounded &&
      isActiveWorkflowStatus(entry.status)
        ? `Workflow ${entry.runId}: watch progress in this tool card.\n`
        : '';
    return guidance + '```json\n' + JSON.stringify(payload, null, 2) + '\n```';
  } catch {
    return `Workflow ${entry.runId} — ${entry.status} — ${entry.phases.length} phase(s)`;
  }
}

/**
 * P5 T7: one-time usage-banner gate. Three filters: settings-level
 * suppression (`skipWorkflowUsageWarning`), the per-session registry
 * latch (`shouldShowUsageWarning`), and the presence of a registry.
 * Returns the banner string when all three pass, empty string otherwise.
 *
 * Called from the SUCCESS path only — see the failure-path comment in
 * `execute()` for why: `coreToolScheduler.createErrorResponse` hard-codes
 * `resultDisplay = error.message` whenever `result.error` is set, so a
 * failure-path banner would be invisible to TUI users AND would silently
 * flip the registry latch, robbing the next successful run of its banner.
 *
 * The banner is prepended to `returnDisplay` only — `llmContent` stays
 * clean so the banner doesn't bias model behavior in agentic loops that
 * read tool results back.
 *
 * Skipped when (a) settings suppress, (b) the registry is absent (test
 * paths that omit the wired Config), or (c) the latch already fired
 * this session.
 *
 * 日本語
 * P5 T7: 一度きりの使用量バナーのゲート。3 つのフィルター: 設定レベルの抑止（`skipWorkflowUsageWarning`）、
 * セッションごとのレジストリのラッチ（`shouldShowUsageWarning`）、レジストリの存在。3 つすべてを通れば
 * バナー文字列を返し、そうでなければ空文字列を返す。
 *
 * 成功経路からのみ呼ばれる — 理由は `execute()` の失敗経路のコメントを参照: `coreToolScheduler.createErrorResponse` は
 * `result.error` が設定されると常に `resultDisplay = error.message` にするので、失敗経路でのバナーは
 * TUI ユーザーに見えないうえ、レジストリのラッチを黙って切り替え、次の成功した実行からバナーを奪ってしまう。
 *
 * バナーは `returnDisplay` の先頭にだけ付ける — `llmContent` はきれいなまま保ち、ツール結果を読み返す
 * エージェントループでバナーがモデルの挙動を偏らせないようにする。
 *
 * スキップされる条件: (a) 設定で抑止されている、(b) レジストリが無い（配線済み Config を省くテスト経路）、
 * (c) このセッションで既にラッチが発火済み。
 * 【注意: 実装との差異】「成功経路からのみ呼ばれる」とあるが、実際には getConfirmationDetails()（承認ダイアログ）と
 * execute() のバックグラウンド開始経路からも呼ばれる（失敗経路から呼ばれない点は正しい）。getConfirmationDetails()
 * 内のコメントにある通り、承認時に先に表示してラッチを消費する設計になっている。
 * また「createErrorResponse が常に resultDisplay = error.message にする」という前提も、基準コミット時点の
 * coreToolScheduler.ts（失敗時は toolResult.returnDisplay を空文字列のときだけ置き換える）とは一致しないように見える
 * （execute() の失敗経路の注記を参照）。
 */
function resolveUsageBanner(
  config: Config,
  registry: { shouldShowUsageWarning(): boolean } | undefined,
  budget: UsageBannerBudget,
): string {
  if (!registry) return '';
  if (config.getSkipWorkflowUsageWarning?.()) return '';
  if (!registry.shouldShowUsageWarning()) return '';
  return buildUsageBanner(budget);
}

/** Characters of script source shown in the approval dialog. （承認ダイアログに表示するスクリプトソースの文字数） */
const CONFIRM_SCRIPT_EXCERPT_CHARS = 1200;
/** Characters of serialized `args` shown in the approval dialog. （承認ダイアログに表示するシリアライズ済み `args` の文字数） */
const CONFIRM_ARGS_CHARS = 300;
/** Phases listed individually before the remainder becomes a count. （個別に列挙するフェーズ数。残りは件数だけになる） */
const CONFIRM_MAX_PHASES = 12;

/** Rows of the script's static structure shown in the approval dialog. （承認ダイアログに表示する、スクリプトの静的構造の行数） */
const CONFIRM_MAX_STRUCTURE_ROWS = 12;
/** Says what a row's number is, so no reader takes it for an agent count. （行の数値が何を意味するかを示す見出し。エージェント数と誤解されないようにするため） */
const CONFIRM_STRUCTURE_HEADING =
  'Structure (where the script calls agent(); a loop or a fan-out runs each call many times):';

/**
 * Sanitize a value that will be rendered on one line of the approval dialog.
 *
 * Everything shown in the dialog is model-authored, so it is attacker-shaped
 * text reaching a terminal: without this an embedded escape sequence could
 * repaint the dialog and misrepresent what the user is approving. Newlines are
 * control characters and go too, which is what we want for a single-line field
 * — a `meta.name` spanning three lines is itself a spoofing attempt.
 *
 * 日本語
 * 承認ダイアログの 1 行に表示する値をサニタイズする。
 *
 * ダイアログに表示されるものはすべてモデルが作成したもので、つまり攻撃者が形を決められるテキストが端末に届く:
 * これが無いと、埋め込まれたエスケープシーケンスでダイアログが描き直され、ユーザーが何を承認しているかを
 * 偽装され得る。改行も制御文字なので一緒に除去されるが、1 行のフィールドとしてはそれが望ましい —
 * 3 行にまたがる `meta.name` はそれ自体がなりすましの試みである。
 */
function sanitizeLine(text: string): string {
  return stripAnsiAndControl(text);
}

/** Clamp already-sanitized text, naming what was dropped rather than eliding it. （サニタイズ済みテキストを上限で切り詰める。黙って省略せず、何文字落としたかを示す） */
function clampForDisplay(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n… (${text.length - max} more characters)`;
}

/**
 * Read `export const meta` for the approval dialog, degrading to `null` on any
 * problem.
 *
 * `extractAndStripMeta` parses rather than evaluates, so reading meta here
 * cannot run model-authored code — that property is what makes it safe to do
 * before the user has approved anything. It still *throws* on malformed meta,
 * and this is the approval path: a script with a broken meta literal must
 * remain approvable-or-rejectable, never take the dialog down with it. The
 * script is refused later, on its own terms, with a real error.
 *
 * 日本語
 * 承認ダイアログ用に `export const meta` を読む。問題があれば何であれ `null` に劣化させる。
 *
 * `extractAndStripMeta` は評価（evaluate）せずに解析（parse）するので、ここで meta を読んでもモデル作成の
 * コードが実行されることはない — この性質こそが、ユーザーが何も承認する前に行っても安全な理由である。
 * それでも不正な meta では例外を *投げる* し、ここは承認経路である: meta リテラルが壊れたスクリプトでも
 * 承認または拒否できる状態を保たねばならず、ダイアログを巻き添えに落としてはならない。そのスクリプトは後で、
 * それ自身の理由により、実際のエラーで拒否される。
 */
function readMetaForConfirmation(script: string): WorkflowMeta | null {
  try {
    return extractAndStripMeta(script).meta;
  } catch {
    return null;
  }
}

/**
 * True when a `scriptPath` points inside the generated-scripts root. Such a
 * script is a throwaway artifact a tool emitted for this run, not a workflow
 * the user saved — the transcript surface labels it accordingly. Normalizes
 * `..` lexically only (no disk I/O, so it can back the synchronous
 * `getDescription()`); where a spelling diverges from its realpath (a
 * symlinked file, or a symlinked ancestor) it can disagree with the content
 * the loader reads — the confirmation dialog therefore classifies with
 * {@link isGeneratedWorkflowScriptPathCanonical} instead. This only picks a
 * label; the security check is the realpath boundary in the loader.
 *
 * 日本語
 * `scriptPath` が generated-scripts ルートの内側を指すとき true。そうしたスクリプトはツールがこの実行のために
 * 出力した使い捨ての成果物であり、ユーザーが保存したワークフローではない — トランスクリプト表示はそれに応じて
 * ラベルを付ける。`..` は字句的にのみ正規化する（ディスク I/O なしなので、同期的な `getDescription()` の
 * 裏付けにできる）。表記が realpath と食い違う場合（シンボリックリンクのファイルや祖先ディレクトリ）は、
 * ローダーが読む内容と食い違い得る — そのため確認ダイアログは代わりに
 * {@link isGeneratedWorkflowScriptPathCanonical} で分類する。これはラベルを選ぶだけで、セキュリティ上の
 * チェックはローダー内の realpath 境界である。
 */
function isGeneratedWorkflowScriptPath(
  config: Config,
  scriptPath: string,
): boolean {
  return isWithinRoot(scriptPath, config.storage.getGeneratedWorkflowsDir());
}

/**
 * Canonical provenance classification for the confirmation dialog: the same
 * normalization the loader applies, so the label matches the content that
 * actually loads. Both sides go through `fs.realpath` (resolving `..` AND
 * symlinks), with a lexical fallback where a side does not exist yet — and a
 * symlinked generated root counts as not-generated because the loader
 * refuses it outright.
 *
 * 日本語
 * 確認ダイアログ用の正規化された出自（provenance）分類: ローダーが適用するのと同じ正規化を行うので、ラベルが
 * 実際に読み込まれる内容と一致する。両側を `fs.realpath` に通し（`..` とシンボリックリンクの両方を解決）、
 * 片側がまだ存在しない場合は字句的な判定にフォールバックする — また、シンボリックリンクになっている generated
 * ルートは、ローダーが即座に拒否するため「生成スクリプトではない」とみなす。
 */
async function isGeneratedWorkflowScriptPathCanonical(
  config: Config,
  scriptPath: string,
): Promise<boolean> {
  return isWorkflowScriptPathWithinCanonicalRoot(
    scriptPath,
    config.storage.getGeneratedWorkflowsDir(),
  );
}

// 【補足】scriptPath が root の内側にあるかを realpath ベースで判定する。root 自体がシンボリックリンクなら false。
// スクリプトの realpath が取れなければ（未作成など）字句的に判定し、root の realpath が取れなければ path.resolve で代用する。
async function isWorkflowScriptPathWithinCanonicalRoot(
  scriptPath: string,
  root: string,
): Promise<boolean> {
  if (await isSymlinkedRoot(root)) return false;
  let realScriptPath: string;
  try {
    realScriptPath = await fs.realpath(scriptPath);
  } catch {
    return isWithinRoot(scriptPath, root);
  }
  let realRoot: string;
  try {
    realRoot = await fs.realpath(root);
  } catch {
    realRoot = path.resolve(root);
  }
  return isWithinRoot(realScriptPath, realRoot);
}

/**
 * The body of the approval dialog: what this workflow says it will do.
 *
 * Everything here comes from `meta`, the call's own parameters, and the
 * caller's provenance classification — never from executing the script.
 * When `meta` is absent or unreadable the dialog still renders, just with
 * less to say.
 *
 * 日本語
 * 承認ダイアログの本文: このワークフローが何をすると言っているか。
 *
 * ここにあるものはすべて `meta`、呼び出し自身のパラメーター、呼び出し元による出自分類から来ており、
 * スクリプトを実行して得たものは一切無い。`meta` が無いか読めなくてもダイアログは表示され、語る内容が減るだけである。
 * 【補足】このコメントは直下の型ではなく、少し下の buildConfirmationPrompt() の説明（配置がずれている）。
 */
/** Where a `scriptPath` call's file comes from, for the approval dialog. （`scriptPath` 呼び出しのファイルの出どころ。承認ダイアログ用。kind を判別子とするユニオン型） */
type ScriptPathProvenance =
  | { kind: 'generated' }
  | { kind: 'saved' }
  | { kind: 'extension'; workflow: ExtensionWorkflowDefinition };

// 【補足】承認ダイアログ本文を組み立てる（説明は上の JSDoc を参照）。表示順:
//   1. ワークフロー名と説明（インライン / 拡張機能 / 保存済み・生成スクリプトで見出しが変わる）、読み込みエラー
//   2. meta のフェーズ一覧（最大 CONFIRM_MAX_PHASES 件）
//   3. スクリプトの静的構造（agent() の呼び出し箇所）
//   4. 再開対象の runId、args（切り詰めあり）
//   5. スクリプト本文の抜粋（参照スクリプトなら sha256 ダイジェスト付き）
// 表示するテキストはすべて sanitizeLine 等で制御文字を除去してから出す。
function buildConfirmationPrompt(
  params: WorkflowParams,
  meta: WorkflowMeta | null,
  provenance: ScriptPathProvenance,
  referenced?: ReferencedScript | { readonly error: string },
): string {
  const lines: string[] = [];
  // 【補足】`'script' in referenced` は in 演算子による型ガード: ユニオン型のどちらの形かを判定し、型を絞り込む。
  const loaded = referenced && 'script' in referenced ? referenced : undefined;
  const loadError =
    referenced && 'error' in referenced ? referenced.error : undefined;
  const isReference =
    params.script === undefined && Boolean(params.name || params.scriptPath);

  if (!isReference) {
    if (meta) {
      lines.push(`Workflow: ${sanitizeLine(meta.name)}`);
      lines.push(sanitizeLine(meta.description));
    } else {
      lines.push('Workflow: (the script declares no meta block)');
    }
  } else if (provenance.kind === 'extension') {
    lines.push(`Extension workflow: ${sanitizeLine(provenance.workflow.name)}`);
    lines.push(sanitizeLine(provenance.workflow.description));
    lines.push(
      '',
      `Loaded from: ${sanitizeLine(params.scriptPath ?? loaded?.scriptPath ?? provenance.workflow.scriptPath)}`,
    );
  } else {
    const label =
      provenance.kind === 'generated'
        ? 'Generated workflow script'
        : 'Saved workflow';
    lines.push(
      `${label}: ${sanitizeLine(params.name || params.scriptPath || '')}`,
    );
    if (meta) {
      lines.push(`Workflow: ${sanitizeLine(meta.name)}`);
      lines.push(sanitizeLine(meta.description));
    }
    if (params.name && loaded) {
      lines.push('', `Loaded from: ${sanitizeLine(loaded.scriptPath)}`);
    }
  }
  if (loadError !== undefined) {
    lines.push('', `Cannot load the script: ${sanitizeLine(loadError)}`);
  }

  if (meta?.phases?.length) {
    const shown = meta.phases.slice(0, CONFIRM_MAX_PHASES);
    lines.push('', `Phases (${meta.phases.length}):`);
    shown.forEach((phase, i) => {
      const detail = phase.detail ? ` — ${sanitizeLine(phase.detail)}` : '';
      lines.push(`  ${i + 1}. ${sanitizeLine(phase.title)}${detail}`);
    });
    if (meta.phases.length > shown.length) {
      lines.push(`  … and ${meta.phases.length - shown.length} more`);
    }
  }

  const structureSource = params.script || loaded?.script;
  if (structureSource) {
    const structure = buildConfirmationStructure(structureSource);
    if (structure.length > 0) {
      lines.push('', CONFIRM_STRUCTURE_HEADING, ...structure);
    }
  }

  if (params.resumeFromRunId) {
    lines.push('', `Resuming run: ${sanitizeLine(params.resumeFromRunId)}`);
  }

  if (params.args !== undefined) {
    let rendered: string;
    try {
      rendered = JSON.stringify(params.args) ?? String(params.args);
    } catch {
      rendered = '(args are not JSON-serializable)';
    }
    lines.push(
      '',
      `Args: ${clampForDisplay(sanitizeLine(rendered), CONFIRM_ARGS_CHARS)}`,
    );
  }

  const scriptText = params.script || loaded?.script;
  if (scriptText) {
    lines.push(
      '',
      loaded
        ? `Script (${WORKFLOW_RULE_DIGEST_KEY} ${loaded.digest}):`
        : 'Script:',
      clampForDisplay(
        sanitizeWorkflowText(scriptText),
        CONFIRM_SCRIPT_EXCERPT_CHARS,
      ),
    );
  }

  return lines.join('\n');
}

/**
 * Where the script's agents are, read statically: one row per run of step
 * calls, per fan-out and per loop, with the first prompts of each. Declared
 * phases say what the author meant; this says what the code does, and a reader
 * approving a run that may dispatch hundreds of agents needs both. A row counts
 * `agent()` call sites, never agents: a loop or a fan-out over `args` has no
 * static count, so a number shaped like one would read as a promise.
 *
 * 日本語
 * スクリプトのエージェントがどこにあるかを静的に読み取ったもの: 連続するステップ呼び出し・ファンアウト・ループごとに
 * 1 行ずつ、それぞれ先頭のプロンプトを添える。宣言されたフェーズは作者の意図を示し、これはコードが実際に何を
 * するかを示す。数百のエージェントをディスパッチし得る実行を承認する読み手には両方が必要だ。各行が数えるのは
 * `agent()` の呼び出し箇所であってエージェント数ではない: `args` に対するループやファンアウトには静的な件数が
 * 無いので、件数らしい数字は約束のように読めてしまう。
 */
function buildConfirmationStructure(script: string): string[] {
  const shape = scanWorkflowScriptShape(script);
  const shown = shape.rows.slice(0, CONFIRM_MAX_STRUCTURE_ROWS);
  const lines = shown.map((row) => {
    const label =
      row.kind === 'loop'
        ? `loop ${sanitizeLine(row.condition ?? '')}`
        : row.kind;
    if (row.count === 0) {
      return `  ${label} — runs functions built elsewhere in the script`;
    }
    const sites = row.count > 1 ? `, ${row.count} agent() call sites` : '';
    const prompts = row.prompts
      .map((prompt) => `"${sanitizeLine(prompt)}"`)
      .join(', ');
    return prompts ? `  ${label}${sites} — ${prompts}` : `  ${label}${sites}`;
  });
  if (shape.rows.length > shown.length) {
    lines.push(`  … and ${shape.rows.length - shown.length} more`);
  }
  return lines;
}

/** The rule key an "always allow" pins a saved workflow's content under. （「常に許可」が保存済みワークフローの内容を固定する際のルールキー） */
const WORKFLOW_RULE_DIGEST_KEY = 'sha256';

/** A script a `scriptPath` or `name` call loaded, as the dialog shows it. （`scriptPath` または `name` 呼び出しが読み込んだスクリプト。ダイアログに表示する形） */
interface ReferencedScript {
  readonly scriptPath: string;
  readonly script: string;
  readonly digest: string;
}

/** One read of the file a `scriptPath` or `name` call runs. （`scriptPath` または `name` 呼び出しが実行するファイルの 1 回分の読み込み結果。【補足】ok を判別子とするユニオン型で、失敗も例外ではなく値として保持する） */
type WorkflowScriptLoad =
  | {
      readonly ok: true;
      readonly loaded: ResolvedSavedWorkflow;
      readonly digest: string;
    }
  | { readonly ok: false; readonly error: unknown };

// 【補足】読み込み失敗を承認ダイアログに表示するためのメッセージ文字列に変換する。
function describeLoadError(load: WorkflowScriptLoad): string {
  if (load.ok) return '';
  return load.error instanceof Error ? load.error.message : String(load.error);
}

/** Hands the runner the approved read, or its failure, without reading again. （承認済みの読み込み結果、またはその失敗を、読み直さずにランナーへ渡す） */
async function unwrapScriptLoad(
  load: Promise<WorkflowScriptLoad>,
): Promise<ResolvedSavedWorkflow> {
  const settled = await load;
  if (settled.ok) return settled.loaded;
  throw settled.error;
}

/**
 * The "always allow" rule for a loaded saved or extension workflow, pinned to
 * the content the user approved. `undefined` when the value would not survive
 * the rule parser: a comma splits the specifier and `*` is a glob, so such a
 * rule would match nothing, or more than was approved.
 *
 * 日本語
 * 読み込んだ保存済み/拡張機能ワークフローに対する「常に許可」ルール。ユーザーが承認した内容に固定される。
 * 値がルールパーサーを通り抜けられない場合は `undefined`: カンマは指定子を分割し `*` はグロブなので、そうした
 * ルールは何にも一致しないか、承認した以上のものに一致してしまう。
 * 【補足】生成例: `Workflow(name:my-flow,sha256:<ダイジェスト>)`。前後に空白がある値も拒否する。
 */
function buildWorkflowGrantRule(
  params: WorkflowParams,
  digest: string,
): string | undefined {
  const [key, value] = params.name
    ? ['name', params.name]
    : ['scriptPath', params.scriptPath];
  if (!value || /[,*]/.test(value) || value.trim() !== value) {
    return undefined;
  }
  return `${getRuleDisplayName(resolveToolName(ToolNames.WORKFLOW))}(${key}:${value},${WORKFLOW_RULE_DIGEST_KEY}:${digest})`;
}

/** What the usage banner needs to know about the budget a run will get. （使用量バナーが知る必要のある、実行に割り当てられる予算の情報） */
interface UsageBannerBudget {
  readonly total: number | null;
  readonly source?: WorkflowBudgetSource;
  readonly directiveText?: string;
}

/**
 * P5 T7: build the one-time usage-warning banner. Three shapes:
 * (a) `total === null` — explain the uncapped state and both ways to cap it;
 * (b) a turn directive — confirm the turn's target and what it stops;
 * (c) an env cap — confirm the per-run cap is in effect.
 *
 * Every shape mentions `skipWorkflowUsageWarning` so the user knows how
 * to suppress further banners. The banner ends with two newlines so it
 * separates cleanly from the fenced JSON code block that follows in
 * `returnDisplay`.
 *
 * 日本語
 * P5 T7: 一度きりの使用量警告バナーを組み立てる。3 つの形:
 * (a) `total === null` — 上限なしの状態と、上限を設ける 2 つの方法を説明する
 * (b) ターン指示（directive）— ターンの目標と、それが何を止めるかを確認する
 * (c) 環境変数による上限 — 実行ごとの上限が有効であることを確認する
 *
 * どの形も `skipWorkflowUsageWarning` に言及し、以降のバナーを抑止する方法をユーザーに知らせる。バナーは
 * 改行 2 つで終わり、`returnDisplay` で後に続くコードフェンス付き JSON ブロックときれいに区切られる。
 */
function buildUsageBanner(budget: UsageBannerBudget): string {
  // Banner says "soft cap" rather than "hard ceiling" because the gate
  // is checked at dispatch ENTRY — concurrent fan-out can overshoot by
  // up to (concurrency_window - 1) × per_dispatch_tokens before the
  // first overshoot is caught. See workflow-budget.ts threat-model
  // doc for the precise overshoot bound.
  //
  // 日本語
  // バナーが「ハードな天井」ではなく「ソフトな上限（soft cap）」と言うのは、ゲートがディスパッチの *入口* で
  // チェックされるからだ — 並行ファンアウトでは、最初の超過が捕まるまでに最大 (並行ウィンドウ − 1) ×
  // ディスパッチあたりのトークン数だけ超過し得る。正確な超過量の上限は workflow-budget.ts の脅威モデルの説明を参照。
  if (budget.total === null) {
    return (
      `> Workflows have no per-run token cap. Put a \`+500k\`-style target ` +
      `in your message to cap a turn, or set ` +
      `\`${MAX_TOKENS_PER_WORKFLOW_ENV}=<n>\` (env) for a per-run soft cap. ` +
      `Suppress this notice with \`skipWorkflowUsageWarning: true\` ` +
      `in settings.\n\n`
    );
  }
  if (budget.source === 'directive') {
    return (
      `> This turn's output-token target is ${budget.total}` +
      (budget.directiveText
        ? ` (set by \`${budget.directiveText}\` in your message)`
        : '') +
      `; workflow agent() calls stop once the turn's spend reaches it. ` +
      `Suppress this notice with \`skipWorkflowUsageWarning: true\` ` +
      `in settings.\n\n`
    );
  }
  return (
    `> Workflow token cap is ${budget.total} (per ` +
    `\`${MAX_TOKENS_PER_WORKFLOW_ENV}\`). ` +
    `Suppress this notice with \`skipWorkflowUsageWarning: true\` ` +
    `in settings.\n\n`
  );
}

/**
 * Defensive bridge from the emitter's host-realm callbacks to
 * `updateOutput`. The TUI's renderer wraps the callback in its own
 * try/catch but we add another layer here because an outer throw
 * inside `phaseStarted` would propagate up through the vm-realm
 * `bridge.pushPhase` call and corrupt the script's `phase()` global.
 *
 * 日本語
 * エミッターのホストレルム側コールバックから `updateOutput` への防御的な橋渡し。TUI の描画処理はコールバックを
 * 自前の try/catch で包んでいるが、ここでもう 1 層加える。`phaseStarted` 内で外側に例外が出ると、vm レルムの
 * `bridge.pushPhase` 呼び出しを通って伝播し、スクリプトの `phase()` グローバルを壊してしまうため。
 */
function safeEmitUpdate(
  updateOutput: ((output: ToolResultDisplay) => void) | undefined,
  entry: WorkflowTask | undefined,
): void {
  if (!updateOutput || !entry) return;
  try {
    updateOutput(buildLivePhaseTreeDisplay(entry));
  } catch {
    // Renderer errors must not interrupt orchestration.
    // 描画処理のエラーでオーケストレーションを中断してはならない。
  }
}

/**
 * T12 / T18 (PR #4732 R1): serialize the script's return value, falling back
 * to a clear placeholder on BigInt / circular / non-JSON values so a
 * successful workflow is not reported as a failure.
 *
 * 日本語
 * T12 / T18 (PR #4732 R1): スクリプトの戻り値をシリアライズする。BigInt・循環参照・JSON 非対応の値では
 * 分かりやすいプレースホルダーにフォールバックし、成功したワークフローが失敗として報告されないようにする。
 */
function safeStringifyResult(result: unknown): string {
  return stringifyWorkflowResult(result, true);
}

/**
 * T30 (PR #4732 R3): degrade per-field instead of all-or-nothing. The
 * happy path is one stringify; on failure, walk the top-level keys and
 * replace each non-serializable value with a placeholder, then
 * re-stringify. This keeps always-serializable metadata (runId, phases,
 * logs) visible to the user even when one field (typically `result`)
 * carries a BigInt / circular value. Future-proof against new payload
 * fields without requiring caller-side special cases.
 *
 * 日本語
 * T30 (PR #4732 R3): 全か無かではなく、フィールド単位で劣化させる。正常系は 1 回の stringify。失敗したら
 * トップレベルのキーを走査し、シリアライズできない値をそれぞれプレースホルダーに置き換えてから再度 stringify する。
 * これにより、1 つのフィールド（典型的には `result`）が BigInt や循環参照の値を持っていても、常にシリアライズ可能な
 * メタデータ（runId、phases、logs）はユーザーに見えたままになる。呼び出し側で特別扱いせずに、将来のペイロード
 * フィールド追加にも対応できる。
 */
function safeStringifyDisplayPayload(payload: unknown): string {
  try {
    return JSON.stringify(payload, workflowResultReplacer, 2);
  } catch {
    if (payload && typeof payload === 'object') {
      const sanitized: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(payload)) {
        try {
          JSON.stringify(value, workflowResultReplacer);
          sanitized[key] = value;
        } catch {
          sanitized[key] =
            `(non-JSON-serializable value of type ${typeof value})`;
        }
      }
      try {
        return JSON.stringify(sanitized, workflowResultReplacer, 2);
      } catch {
        // Fall through to the generic fallback string below.
        // 下の汎用フォールバック文字列へ落ちる。
      }
    }
    return '(display payload not JSON-serializable)';
  }
}

/**
 * The half of the description that decides WHETHER to call this tool. Present
 * in every shape: it is the opt-in rule, and nothing else may displace it from
 * the front of the text.
 *
 * 日本語
 * 説明文のうち、このツールを呼ぶ *かどうか* を決める半分。どの形にも含まれる: これはオプトインのルールであり、
 * 他の何ものもこれをテキストの先頭から押しのけてはならない。
 * 【補足】下のテンプレートリテラルは LLM に渡すプロンプト本文。要旨: ユーザーが明示的に要求した場合
 * （"workflow" という語、自分の言葉でのオーケストレーション依頼、スキル/スラッシュコマンドの指示、保存済み
 * ワークフローの指定、再開の依頼）にだけ呼ぶこと。そうでなければメインループで作業し、必要なら提案に留める。
 */
const WORKFLOW_TOOL_DECISION = `Execute a workflow script that orchestrates subagents deterministically.

**Only on an explicit request**

Do not call this tool unless the user has asked for multi-agent orchestration. A run can dispatch up to ${DEFAULT_MAX_AGENTS_PER_RUN} subagents and spend tokens accordingly, so that scale has to be requested rather than inferred. It counts as requested when any of these holds:

- The user's message contains the word \`workflow\`; a system reminder confirms it when it does.
- The user asked for orchestration in their own words — run a workflow, fan out agents, orchestrate this with subagents.
- A skill or slash command that ran — invoked by the user, or by you through the Skill tool — instructs you to use this tool.
- The user named a saved workflow to run, reached through \`name\`, \`workflow('<name>')\` or \`scriptPath\`.
- The user asked to resume or continue an earlier run, which is \`resumeFromRunId\`.

Otherwise do not call it, however well the task would parallelize. Do the work in the main loop, or spawn a single subagent for one self-contained piece. When a workflow would genuinely be the better tool, say in one sentence what it would fan out over and roughly how many agents that is, then let the user decide — and mention that including the word \`workflow\` next time skips the ask.

**What a workflow is for**

Reach for one to be comprehensive (cover every part of the work in parallel), to be confident (independent perspectives and adversarial checks before an answer is committed to), or to take on scale a single context cannot hold. Parallelism on its own is not a reason; work that is already one short sequence of edits belongs in the main loop.`;

/**
 * The runtime facts a model needs to plan a run and to read back a result it
 * did not author. Carried by the pointer and withheld shapes; the inline shape
 * leaves it out because the reference states all of it in full, and two
 * copies of every number in one string is how they come to disagree.
 *
 * Every cap and env knob with an exported constant is interpolated from it.
 * Two are literals on both sides: the wall-clock cap
 * (`DEFAULT_MAX_WALL_CLOCK_MS` is private to `workflow-sandbox.ts`) and the
 * concurrency window formula, so edit those alongside the runtime.
 *
 * 日本語
 * モデルが実行を計画し、自分が書いていない結果を読み返すのに必要なランタイムの事実。pointer 形と withheld 形が
 * これを持つ。inline 形はリファレンスがすべてを詳述するので省く — 1 つの文字列にすべての数値の写しが 2 つあると、
 * やがて食い違うことになるから。
 *
 * エクスポートされた定数がある上限や環境変数ノブはすべてそこから埋め込む。2 つは両側ともリテラル: 実時間の上限
 * （`DEFAULT_MAX_WALL_CLOCK_MS` は `workflow-sandbox.ts` のプライベート定数）と並行ウィンドウの式なので、
 * それらはランタイムと一緒に編集すること。
 * 【補足】要旨: 注入されるグローバル関数、保存済みワークフローの置き場所、並行数・エージェント数・実時間・ターン数の
 * 上限、agent() が失敗時に null を返すこと、budget の意味、実行後に返される情報、node:vm サンドボックスで
 * ファイルシステムやシェルに直接アクセスできないこと。
 */
const WORKFLOW_TOOL_RUNTIME = `**Runtime**

\`phase(title)\`, \`log(msg)\`, \`agent(prompt, opts?)\`, \`parallel(thunks)\`, \`pipeline(items, ...stages)\`, \`workflow(nameOrRef, args?)\`, plus the \`args\` and \`budget\` globals. Saved workflows are \`<name>.js\` files under \`<projectRoot>/.qwen/workflows\` (project scope, also surfaced as \`/<name>\` slash commands) or \`~/.qwen/workflows\` (user scope). Local hosts may enable trusted ancestor \`.qwen/workflows\` up to the nearest Git root (project scope); lookup prefers target, nearest ancestors, then user. Project saves stay in the current target. Extensions use \`<extension>:<name>\`; \`scriptPath\` additionally accepts an active extension's workflow file or a path inside the generated-scripts root (\`$QWEN_CODE_PROJECT_DIR/workflows/generated\` — the per-project runtime dir, not the project tree); any other path is refused. Default \`max(2, min(16, availableParallelism()-2))\` agents in flight per run, which follows CPU affinity and container CPU limits (\`${MAX_WORKFLOW_CONCURRENCY_ENV}\`), up to ${DEFAULT_MAX_AGENTS_PER_RUN} agents total (\`${MAX_WORKFLOW_AGENTS_ENV}\`), under a 30-minute wall-clock cap per run (\`QWEN_CODE_MAX_WORKFLOW_SECONDS\`) — a fan-out near the agent cap will not fit inside the default cap. Each subagent attempt is separately capped at ${DEFAULT_WORKFLOW_SUBAGENT_MAX_TURNS} turns (\`${WORKFLOW_SUBAGENT_MAX_TURNS_ENV}\`) and ${DEFAULT_WORKFLOW_SUBAGENT_MAX_TIME_MINUTES} minutes (\`${WORKFLOW_SUBAGENT_MAX_MINUTES_ENV}\`). \`agent()\` resolves to \`null\` when that admitted agent fails on its own — turn/time caps, model or setup errors, missing structured output, exhausted stall retries — for a bare \`await agent()\` exactly as inside \`parallel()\`/\`pipeline()\`, so check for \`null\` wherever you read a result; run-level rejections no later call could survive (the token budget, the ${DEFAULT_MAX_AGENTS_PER_RUN}-agent cap, cancellation) throw instead. \`budget.total\` is the turn's output-token target when the user's message sets one with a \`+500k\`-style directive, and \`budget.spent()\` then counts every output token this turn, the main loop included. Every run hands back its runId, the script's path on disk (an inline script is persisted, so a resume edits that file rather than re-sending the source) and its journal path; read it before diagnosing an empty or surprising result. Runs appear in the background-tasks view and the \`/workflows\` dialog (live phase tree, token usage, cooperative pause/resume, cancel); \`run_in_background: true\` returns a run handle immediately and delivers completion through the conversation; a headless run waits for it before exiting. Scripts run in a node:vm sandbox with no filesystem or shell access — all I/O happens through the spawned agents.`;

/**
 * Replaces the authoring reference when the model can load it on its own.
 * Names what is in there, so the model can tell whether this request needs it.
 *
 * 日本語
 * モデルが自分でオーサリングリファレンスを読み込める場合に、リファレンスの代わりに置く文。中身を列挙し、
 * 今回の依頼でそれが必要かをモデルが判断できるようにする。
 */
const WORKFLOW_AUTHORING_POINTER = `**Writing the script**

Before writing a script, load the \`${WORKFLOW_AUTHORING_SKILL_NAME}\` skill — the authoring reference: the sandbox contract, agent() options, \`pipeline()\` vs \`parallel()\`, verification and convergence patterns, resume, and a worked example.`;

/**
 * Follows the decision when the session runs named workflows only. The
 * parameter schema already lacks `script` and `scriptPath` then; this says
 * why, and keeps the model from writing a script it cannot run.
 *
 * 日本語
 * セッションが名前付きワークフローのみを実行する場合に、判断セクションの後に続く文。そのときパラメーター
 * スキーマには既に `script` と `scriptPath` が無い。これはその理由を説明し、モデルが実行できないスクリプトを
 * 書くのを防ぐ。
 */
export const WORKFLOW_NAME_ONLY_SECTION = `**Named workflows only**

This session restricts this tool to named workflows. Call it as \`{ name, args }\` with the name of a saved or extension workflow; \`script\` and \`scriptPath\` are refused, and a running script cannot nest \`workflow({ scriptPath })\`. Do not write a workflow script in this session. To resume a failed run, pass the same \`name\` and \`args\` with \`resumeFromRunId\`.`;

/**
 * `text` with each `[from, to]` replaced. Used to derive the name-only
 * description from the shared one; a test holds that no script-path advice
 * survives, so an edit that breaks a `from` fails there, not in a session.
 *
 * 日本語
 * `text` 内の各 `[from, to]` を置換したもの。共有の説明文から name-only 用の説明文を導出するのに使う。
 * スクリプトパスのアドバイスが残っていないことをテストが保証しているので、`from` を壊す編集はセッション中
 * ではなくそのテストで失敗する。
 * 【補足】split(from).join(to) は全出現箇所を置換する昔ながらのイディオム（replaceAll と同等）。
 */
function withReplacements(
  text: string,
  replacements: ReadonlyArray<readonly [string, string]>,
): string {
  return replacements.reduce(
    (current, [from, to]) => current.split(from).join(to),
    text,
  );
}

/**
 * The decision and runtime text of a name-only session: the same rules and
 * limits, without the sentences that send the model to a script path or to
 * editing a persisted script, which that session refuses.
 *
 * 日本語
 * name-only セッション用の判断・ランタイムのテキスト: 同じルールと上限を持つが、そのセッションが拒否する
 * スクリプトパスや永続化スクリプトの編集へモデルを誘導する文を除いたもの。
 */
const WORKFLOW_TOOL_DECISION_NAME_ONLY = withReplacements(
  WORKFLOW_TOOL_DECISION,
  [
    [
      "reached through `name`, `workflow('<name>')` or `scriptPath`.",
      "reached through `name` or `workflow('<name>')`.",
    ],
  ],
);
const WORKFLOW_TOOL_RUNTIME_NAME_ONLY = withReplacements(
  WORKFLOW_TOOL_RUNTIME,
  [
    [
      "; `scriptPath` additionally accepts an active extension's workflow file or a path inside the generated-scripts root (`$QWEN_CODE_PROJECT_DIR/workflows/generated` — the per-project runtime dir, not the project tree); any other path is refused.",
      '.',
    ],
    [
      ' (an inline script is persisted, so a resume edits that file rather than re-sending the source)',
      '',
    ],
  ],
);

/** Appended to the pointer when a `tools.eager` allowlist defers the Skill tool. （`tools.eager` の許可リストによって Skill ツールが遅延扱いになっている場合に、ポインターの後ろに付ける文） */
const WORKFLOW_AUTHORING_TOOL_SEARCH_NOTE = ` ${toolSearchBridgeSentence(ToolDisplayNames.SKILL)}`;

/**
 * Leads the inlined reference. The reference is written for sessions that can
 * load skills, so it names another one (`workflow-creator`); say up front that
 * such pointers do not apply here.
 *
 * 日本語
 * インライン化したリファレンスの先頭に置く文。リファレンスはスキルを読み込めるセッション向けに書かれており、
 * 別のスキル（`workflow-creator`）に言及しているので、そうした参照はここでは当てはまらないと最初に伝える。
 */
const WORKFLOW_AUTHORING_INLINE_NOTE =
  'Skills cannot be loaded in this session, even one named in a skill listing, so the authoring reference follows in full. Where it points at another skill, that skill is not available here either.';

/**
 * The tool description for a given shape.
 *
 * - `pointer` / `pointer-via-tool-search`: decision + runtime + a line naming
 *   the skill. This is the point of moving the reference out: roughly four
 *   times this text, needed only on the turn that writes a script.
 * - `inline`: decision + the reference in full. No route to any skill, so a
 *   pointer would leave the model writing scripts against nothing.
 * - `withheld`: decision + runtime. The user turned the reference off; putting
 *   it back into every request would raise exactly the cost they removed.
 *
 * An `inline` request without a readable reference falls back to the pointer:
 * it is the only remaining text that names the reference at all.
 *
 * `nameOnly` overrides every shape: decision + the name-only section + runtime,
 * with no reference and no pointer, because the model writes no script there.
 *
 * 日本語
 * 指定された形（shape）に対するツール説明文。
 *
 * - `pointer` / `pointer-via-tool-search`: 判断 + ランタイム + スキル名を示す 1 行。リファレンスを外に出した
 *   目的はこれ: リファレンスはこのテキストのおよそ 4 倍あり、必要なのはスクリプトを書くターンだけである。
 * - `inline`: 判断 + リファレンス全文。どのスキルへも到達手段が無いので、ポインターだけでは
 *   モデルは何も参照せずにスクリプトを書くことになる。
 * - `withheld`: 判断 + ランタイム。ユーザーがリファレンスを無効にした。それを毎回のリクエストに戻すと、
 *   ユーザーが削ったコストをそのまま引き上げてしまう。
 *
 * 読めるリファレンスが無い `inline` の要求はポインターにフォールバックする: リファレンスに言及する
 * 唯一残ったテキストだから。
 *
 * `nameOnly` はすべての形に優先する: 判断 + name-only セクション + ランタイムで、リファレンスもポインターも無い。
 * そこではモデルはスクリプトを書かないから。
 * 【補足】本番の呼び出し元は下の WorkflowTool のコンストラクター（ツール生成時に 1 回）。
 */
export function buildWorkflowToolDescription(
  surface: WorkflowAuthoringSurface,
  reference: WorkflowAuthoringReference | null = readWorkflowAuthoringReference(),
  sizeGuideline: WorkflowSizeGuidelineSetting | null = null,
  options: { nameOnly?: boolean } = {},
): string {
  // The size guideline is one more number the model plans a run around, so it
  // sits with the runtime facts. The inline shape has no runtime section and
  // carries it right after the decision instead.
  //
  // 日本語
  // サイズのガイドラインはモデルが実行を計画する際のもう 1 つの数値なので、ランタイムの事実と一緒に置く。
  // inline 形にはランタイムセクションが無いので、判断の直後に置く。
  const size = sizeGuideline
    ? buildWorkflowSizeGuidelineParagraph(sizeGuideline)
    : null;
  const runtime = size
    ? `${WORKFLOW_TOOL_RUNTIME}\n\n${size}`
    : WORKFLOW_TOOL_RUNTIME;
  // A name-only session runs no script the model writes, so no shape carries
  // the authoring reference or a pointer to it.
  // name-only セッションではモデルが書いたスクリプトは実行されないので、どの形もオーサリングリファレンスや
  // そのポインターを含まない。
  if (options.nameOnly) {
    const lockedRuntime = size
      ? `${WORKFLOW_TOOL_RUNTIME_NAME_ONLY}\n\n${size}`
      : WORKFLOW_TOOL_RUNTIME_NAME_ONLY;
    return `${WORKFLOW_TOOL_DECISION_NAME_ONLY}\n\n${WORKFLOW_NAME_ONLY_SECTION}\n\n${lockedRuntime}`;
  }
  const pointer = `${WORKFLOW_TOOL_DECISION}\n\n${runtime}\n\n${WORKFLOW_AUTHORING_POINTER}`;
  switch (surface) {
    case 'pointer':
      return pointer;
    case 'pointer-via-tool-search':
      return `${pointer}${WORKFLOW_AUTHORING_TOOL_SEARCH_NOTE}`;
    case 'withheld':
      return `${WORKFLOW_TOOL_DECISION}\n\n${runtime}`;
    case 'inline':
      return reference
        ? `${WORKFLOW_TOOL_DECISION}\n\n${size ? `${size}\n\n` : ''}${WORKFLOW_AUTHORING_INLINE_NOTE}\n\n---\n\n${reference.body.trim()}`
        : pointer;
    default: {
      // Unreachable while every surface has a case above. Typed `never` so a
      // new surface is a compile error here rather than a silent pointer.
      // 上のすべての surface に case がある限り到達しない。`never` 型にしておくことで、新しい surface を追加すると
      // 黙ってポインターになるのではなく、ここでコンパイルエラーになる。
      const unhandled: never = surface;
      return unhandled;
    }
  }
}

/**
 * The parameter schema for a given shape. Only `script` varies: its closing
 * sentence has to name wherever the rest of the authoring contract actually is
 * in this session, or the parameter the model is about to fill contradicts the
 * description beside it.
 *
 * A name-only session drops `script` and `scriptPath` from the schema the
 * model sees, and `name` and `resumeFromRunId` say how to call and resume by
 * name. `name` is not made `required`: the host's own runs validate against
 * this same schema and start from a script.
 *
 * 日本語
 * 指定された形に対するパラメータースキーマ。変わるのは `script` だけ: その締めの一文は、このセッションで
 * オーサリング規約の残りが実際にどこにあるかを示さなければならない。そうしないと、モデルがこれから埋める
 * パラメーターの説明が、隣のツール説明と矛盾してしまう。
 *
 * name-only セッションでは、モデルが見るスキーマから `script` と `scriptPath` を除き、`name` と `resumeFromRunId` で
 * 名前による呼び出しと再開の方法を説明する。`name` を `required` にはしない: ホスト自身の実行もこの同じスキーマで
 * 検証され、スクリプトから開始されるため。
 */
function buildWorkflowParamSchema(
  surface: WorkflowAuthoringSurface,
  nameOnly = false,
) {
  if (nameOnly) {
    // 【補足】分割代入の残余（rest）構文で script / scriptPath を取り除いた残りのプロパティを得る。
    // `_script` のように先頭に `_` を付けるのは「意図的に未使用」の変数を lint に咎められないための慣習。
    const {
      script: _script,
      scriptPath: _scriptPath,
      ...properties
    } = WORKFLOW_PARAM_SCHEMA.properties;
    return {
      ...WORKFLOW_PARAM_SCHEMA,
      properties: {
        ...properties,
        name: {
          type: 'string',
          description:
            'Name of the workflow to run: `<name>` for one in ' +
            '`.qwen/workflows` or `~/.qwen/workflows` (local hosts may also ' +
            'enable trusted ancestor `.qwen/workflows` up to the nearest Git root), or ' +
            '`<extension>:<name>` for one an active extension ships. This ' +
            'session runs named workflows only, so every call passes `name`.',
        },
        resumeFromRunId: {
          type: 'string',
          description:
            'Optional. Resume a prior run by id (e.g. wf_abc123…): pass the ' +
            'same `name` and `args` the original run used. agent() calls ' +
            'whose rolling prefix-hash matches a journaled result are served ' +
            'from cache for the longest unchanged prefix, and the first ' +
            'changed or missing call onward runs live.',
        },
      },
    };
  }
  const base = WORKFLOW_PARAM_SCHEMA.properties.script.description;
  const where =
    surface === 'pointer' || surface === 'pointer-via-tool-search'
      ? ` agent() options and orchestration patterns are in the \`${WORKFLOW_AUTHORING_SKILL_NAME}\` skill.`
      : surface === 'inline'
        ? " agent() options and orchestration patterns are in the authoring reference in this tool's description."
        : '';
  return {
    ...WORKFLOW_PARAM_SCHEMA,
    properties: {
      ...WORKFLOW_PARAM_SCHEMA.properties,
      script: { type: 'string', description: `${base}${where}` },
    },
  };
}

/**
 * The failure hint for a given shape, or `null` when there is nowhere to send
 * the model: a user who withheld the reference asked for it not to come back.
 *
 * 日本語
 * 指定された形に対する失敗時のヒント。モデルを案内する先が無い場合は `null`: リファレンスを無効にしたユーザーは、
 * それが戻ってこないことを望んでいる。
 */
function buildWorkflowAuthoringHint(
  surface: WorkflowAuthoringSurface,
): string | null {
  const loadSkill = `hint: Load the \`${WORKFLOW_AUTHORING_SKILL_NAME}\` skill for the script reference if you have not, fix the script, and retry.`;
  switch (surface) {
    case 'pointer':
      return loadSkill;
    case 'pointer-via-tool-search':
      // The retry moment is exactly when the model reaches for the Skill tool,
      // so the detour the description names has to be repeated here.
      // 再試行の瞬間こそモデルが Skill ツールに手を伸ばす時なので、説明文が示す回り道（ToolSearch 経由）を
      // ここでも繰り返す必要がある。
      return `${loadSkill} ${toolSearchBridgeSentence(ToolDisplayNames.SKILL)}`;
    case 'inline':
      return "hint: See the authoring reference in this tool's description, fix the script, and retry.";
    case 'withheld':
      return null;
    default: {
      const unhandled: never = surface;
      return unhandled;
    }
  }
}

/**
 * Whether the script this call runs is one the model wrote: an inline script,
 * or a generated one-run copy. A saved workflow — named, or reached by a path
 * outside the generated root — belongs to the user. A path that cannot be
 * classified counts as not authored, the conservative reading for advice that
 * says to edit it.
 *
 * 日本語
 * この呼び出しが実行するスクリプトがモデルの書いたものか: インラインスクリプト、または生成された 1 回限りのコピー。
 * 保存済みワークフロー（名前指定、または generated ルート外のパスで到達するもの）はユーザーのもの。分類できない
 * パスは「作成していない」とみなす — 編集を促すアドバイスに対しては保守的な解釈である。
 */
function isScriptAuthoredByThisCall(
  config: Config,
  workflowName: string | undefined,
  scriptPath: string | undefined,
): boolean {
  if (workflowName) return false;
  if (!scriptPath) return true;
  try {
    return isGeneratedWorkflowScriptPath(config, scriptPath);
  } catch {
    return false;
  }
}

/** Whether a call carries an inline script, as validation counts one. （検証と同じ数え方で、呼び出しがインラインスクリプトを持つか） */
function hasInlineScript(params: WorkflowParams): boolean {
  return typeof params.script === 'string' && params.script.length > 0;
}

/** Whether a call carries a script path, as validation counts one. （検証と同じ数え方で、呼び出しがスクリプトパスを持つか） */
function hasScriptPath(params: WorkflowParams): boolean {
  return typeof params.scriptPath === 'string' && params.scriptPath.length > 0;
}

/**
 * The script sources a call carries, which a name-only session refuses. They
 * are counted the way validation counts them, so a field validation would
 * ignore — an empty `scriptPath` beside a `name` — does not refuse a call
 * that runs by name.
 *
 * 日本語
 * 呼び出しが持つスクリプトソースのうち、name-only セッションが拒否するもの。検証と同じ数え方をするので、
 * 検証が無視するフィールド（`name` の横の空の `scriptPath` など）があっても、名前で実行する呼び出しは拒否されない。
 */
function describeUnnamedWorkflowSources(params: WorkflowParams): string[] {
  const refused: string[] = [];
  if (hasInlineScript(params)) refused.push('script');
  if (hasScriptPath(params)) refused.push('scriptPath');
  return refused;
}

/** Runner option carrying the hint, omitted when there is none. （ヒントを運ぶランナーのオプション。ヒントが無ければ省略する） */
function authoringHintOption(hint: string | null): { authoringHint?: string } {
  return hint ? { authoringHint: hint } : {};
}

// 【補足】Workflow ツールの宣言クラス。ツールレジストリ（packages/core/src/config/config.ts）に登録され、
// LLM からの呼び出しは build() → validateToolParamValues() → createInvocation() の順に処理される。
// ホスト（ACP、packages/cli/src/acp-integration/acpAgent.ts）が開始する実行は buildSessionOwnedBackground() を通る。
export class WorkflowTool extends BaseDeclarativeTool<
  WorkflowParams,
  WorkflowToolResult
> {
  /**
   * What this tool's description says about the authoring reference, decided
   * once here. The failure hint and the keyword reminder read it instead of
   * asking again, so a mid-session `/skills` toggle cannot make them disagree
   * with the description the model is holding.
   *
   * 日本語
   * このツールの説明文がオーサリングリファレンスについて何を言うか。ここで一度だけ決める。失敗時ヒントと
   * キーワードリマインダーは再度問い合わせずにこれを読むので、セッション途中の `/skills` 切り替えで、モデルが
   * 保持している説明文と食い違うことはない。
   */
  readonly authoringSurface: WorkflowAuthoringSurface;

  constructor(
    private readonly config: Config,
    private readonly toolOptions: WorkflowToolOptions = {},
  ) {
    const nameOnly = config.isWorkflowNameOnly?.() === true;
    // No script the model writes can run, so the authoring reference has
    // nowhere to be pointed at: the description, the failure hint and the
    // keyword reminder all take the shape that leaves it out.
    // モデルが書いたスクリプトは実行できないので、オーサリングリファレンスを指し示す先が無い: 説明文・失敗時ヒント・
    // キーワードリマインダーはいずれもそれを含まない形をとる。
    const surface: WorkflowAuthoringSurface = nameOnly
      ? 'withheld'
      : resolveWorkflowAuthoringSurface(config);
    super(
      ToolNames.WORKFLOW,
      ToolDisplayNames.WORKFLOW,
      buildWorkflowToolDescription(
        surface,
        undefined,
        config.getWorkflowSizeGuideline?.() ??
          resolveWorkflowSizeGuidelineSetting(undefined),
        { nameOnly },
      ),
      Kind.Other,
      buildWorkflowParamSchema(surface, nameOnly),
      // 【補足】以下の 3 つの true はそれぞれ isOutputMarkdown（Markdown 表示）、canUpdateOutput（実行中の途中経過を
      // 表示）、shouldDefer（初期のツール一覧から外し ToolSearch 経由で見つけさせる）を表す位置引数。
      /* isOutputMarkdown */ true, // （出力を Markdown として表示する）
      /* canUpdateOutput */ true, // （実行中に途中経過を表示更新できる）
      /* shouldDefer */ true, // （遅延ツール: ToolSearch 経由で見つけさせる）
    );
    this.authoringSurface = surface;
  }

  /**
   * Every call the model or a client schedules comes through here; the host's
   * own runs come through {@link buildSessionOwnedBackground} and are not the
   * model's to restrict. In a name-only session a call that carries a script
   * or a script path is refused before anything is read, approved or run.
   *
   * 日本語
   * モデルやクライアントがスケジュールする呼び出しはすべてここを通る。ホスト自身の実行は
   * {@link buildSessionOwnedBackground} を通り、モデルが制限する対象ではない。name-only セッションでは、
   * スクリプトやスクリプトパスを持つ呼び出しは、何かを読み込み・承認・実行する前に拒否される。
   */
  override build(
    params: WorkflowParams,
  ): ToolInvocation<WorkflowParams, WorkflowToolResult> {
    // The lock is the Config's, fixed for the session, so this reads the same
    // value the description and schema above were built from.
    // ロックは Config のもので、セッション中は固定されているので、上の説明文とスキーマを組み立てたときと同じ値を読む。
    if (this.config.isWorkflowNameOnly?.() === true) {
      const refused = describeUnnamedWorkflowSources(params);
      if (refused.length > 0) {
        throw new Error(
          `WorkflowTool: this session restricts the Workflow tool to named workflows (tools.workflowNameOnly). Not allowed here: ${refused.join(', ')}. Invoke as {name, args} only.`,
        );
      }
    }
    return super.build(params);
  }

  // 【補足】ホスト（ACP の acpAgent.ts）がセッション所有のバックグラウンド実行を開始するための入口。
  // モデル経由と同じパラメーター検証を行い、完了通知の経路が無ければ拒否する。sessionOwned=true の invocation を返すので、
  // execute() 内の「ホストがバックグラウンド非対応」チェックや name-only の入れ子制限（restrictNestedScriptPaths）を受けない。
  buildSessionOwnedBackground(
    params: Omit<WorkflowParams, 'run_in_background'>,
    workflowName?: string,
  ): ToolInvocation<WorkflowParams, WorkflowToolResult> {
    const validationError = this.validateToolParams(params);
    if (validationError) {
      throw new Error(validationError);
    }
    if (!this.config.getWorkflowRunRegistry().hasCompletionCallback()) {
      throw new Error(
        'WorkflowTool: session-owned background runs require an active workflow completion channel.',
      );
    }
    return new WorkflowToolInvocation(
      this.config,
      this.toolOptions,
      { ...params, run_in_background: true },
      buildWorkflowAuthoringHint(this.authoringSurface),
      workflowName,
      // 【補足】次の引数 sessionOwned=true: ホスト所有の実行として扱い、execute() の非対応チェック等を受けない。
      /* sessionOwned */ true,
    );
  }

  protected override validateToolParamValues(
    params: WorkflowParams,
  ): string | null {
    try {
      readWorkflowSourceRef(params.sourceRef);
    } catch (error) {
      return error instanceof Error
        ? error.message
        : 'Invalid workflow sourceRef.';
    }
    const hasScript = hasInlineScript(params);
    const hasPath = hasScriptPath(params);
    const hasName = typeof params.name === 'string' && params.name.length > 0;
    // Exactly one source: inline `script` (LLM authoring), `scriptPath` (a
    // saved-workflow slash command or a generated script), or `name` (a saved
    // or extension workflow). A second one would leave a grant scoped by one
    // of them running the other.
    // ソースはちょうど 1 つ: インライン `script`（LLM による作成）、`scriptPath`（保存済みワークフローの
    // スラッシュコマンドか生成スクリプト）、または `name`（保存済みか拡張機能のワークフロー）。2 つ目があると、
    // 一方で範囲を限定した許可（grant）でもう一方が実行されてしまう。
    const sources = [hasScript, hasPath, hasName].filter(Boolean).length;
    if (sources === 0) {
      return 'WorkflowTool: provide `script` (inline source), `scriptPath` (a workflow script file) or `name` (a saved workflow).';
    }
    if (sources > 1) {
      return 'WorkflowTool: provide exactly one of `script`, `scriptPath` or `name`.';
    }
    // Security: `resumeFromRunId` becomes the `runId` and flows verbatim into
    // `getWorkflowRunJournalPath` / `getWorkflowRunSnapshotPath` (both
    // `path.join`-based), so a value containing `..` or path separators could
    // move journal/snapshot reads and writes outside `<projectDir>/workflows`.
    // Accept only the generated id shape.
    //
    // 日本語
    // セキュリティ: `resumeFromRunId` は `runId` となり、そのまま `getWorkflowRunJournalPath` /
    // `getWorkflowRunSnapshotPath`（どちらも `path.join` ベース）へ流れるので、`..` やパス区切りを含む値は
    // ジャーナル/スナップショットの読み書きを `<projectDir>/workflows` の外へ移動させ得る（パストラバーサル）。
    // 生成される ID の形式だけを受け付ける。
    if (
      params.resumeFromRunId !== undefined &&
      !/^wf_[0-9a-f]+$/.test(params.resumeFromRunId)
    ) {
      return 'WorkflowTool: `resumeFromRunId` must match the generated id format `wf_<hex>`.';
    }
    // 【補足】バックグラウンド指定なら、この時点でホストが対応しているかも検証する。
    return params.run_in_background === true
      ? getBackgroundWorkflowError(this.config)
      : null;
  }

  // 【補足】検証済みパラメーターから invocation を生成する（基底クラスの build() から呼ばれる）。
  protected createInvocation(
    params: WorkflowParams,
  ): ToolInvocation<WorkflowParams, WorkflowToolResult> {
    return new WorkflowToolInvocation(
      this.config,
      this.toolOptions,
      params,
      buildWorkflowAuthoringHint(this.authoringSurface),
    );
  }
}
