/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: メイン LLM が呼び出す「agent」ツール（AgentTool）の実装。
// LLM のツール呼び出し（Tool Calling）を受けて、サブエージェント（subagent）を起動し、その結果を
// ツール結果として親の会話に返す。対応する起動形態は次のとおり:
//   - 通常のサブエージェント（subagent_type で種類を指定。組み込み/ユーザー定義）
//   - フォーク（fork: 親の会話履歴を引き継いだ分身エージェント）
//   - チームメイト（name 指定時。TeamManager 経由で並行動作する名前付きエージェント）
//   - バックグラウンド実行（run_in_background）、git worktree 隔離（isolation / working_dir）
//   - 外部エグゼキューター（ACP 経由の外部エージェント）やコンテナ実行バックエンド
// 登録元: packages/core/src/config/config.ts が動的 import で AgentTool を生成してツールレジストリに登録する。
// 関連: agents/runtime/agent-headless.ts（実際の実行ループ）、tools/agent/fork-subagent.ts（フォーク用の
// 履歴構築）、agents/background-tasks.ts（バックグラウンドタスク管理）、subagents/subagent-manager.ts（定義の読み込み）。

import { shellResultText } from '../../utils/shell-result.js';
import {
  DEFAULT_WORKTREE_ROOT,
  isPathInsideWorktreeRoot,
  parseWorktreeRoot,
} from '../../utils/worktree-root.js';
import { goalTurnContext } from '../../goals/goal-turn-context.js';
import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { BaseDeclarativeTool, BaseToolInvocation, Kind } from '../tools.js';
import { ToolNames, ToolDisplayNames } from '../tool-names.js';
import { buildTranscriptMarker } from './transcript-marker.js';
import {
  buildInheritedForkExecutionToolNames,
  EXCLUDED_TOOLS_FOR_SUBAGENTS,
  extractParentToolNames,
} from '../../agents/runtime/agent-core.js';
import type {
  ToolResult,
  ToolResultDisplay,
  AgentResultDisplay,
} from '../tools.js';
import { ToolConfirmationOutcome } from '../tools.js';
import type {
  ToolCallConfirmationDetails,
  ToolConfirmationPayload,
} from '../tools.js';
import type { PermissionDecision } from '../../permissions/types.js';
import type { SubagentManager } from '../../subagents/subagent-manager.js';
import type { SubagentConfig } from '../../subagents/types.js';
import { BUBBLE_APPROVAL_MODE } from '../../subagents/types.js';
import { AgentTerminateMode } from '../../agents/runtime/agent-types.js';
import type {
  PromptConfig,
  ToolConfig,
} from '../../agents/runtime/agent-types.js';
import {
  AgentHeadless,
  ContextState,
} from '../../agents/runtime/agent-headless.js';
import type { SubagentExecutor } from '../../agents/runtime/subagent-executor.js';
import { resolveAgentExecutionBackend } from '../../subagents/execution-backend.js';
import type { AgentExternalInput } from '../../agents/runtime/agent-types.js';
import type { Content } from '@google/genai';
import type { DispatchedLlmRequest } from '../../core/llm-chat.js';
import {
  FORK_AGENT,
  FORK_DEFAULT_MAX_TURNS,
  FORK_SUBAGENT_TYPE,
  FORK_PLACEHOLDER_RESULT,
  buildForkExecutionAllowlist,
  buildForkedMessages,
  buildChildMessage,
  buildPinnedWorktreeNotice,
  buildWorktreeNotice,
  normalizeForkTurns,
  registerForkDisplayImageForCache,
  resolveForkExecutionAllowedTools,
  runInForkContext,
  selectForkHistory,
  validateForkToolList,
  type ForkTurns,
} from './fork-subagent.js';
import {
  loadForkProfile,
  validateForkProfileName,
  type ForkProfile,
} from './fork-profile.js';
import {
  generateAgentWorktreeSlug,
  GitWorktreeService,
  writeWorktreeSessionMarker,
} from '../../services/gitWorktreeService.js';
import { resolveExternalWorktreeDir } from '../../agents/worktree-pin.js';
import { truncateWorkflowText } from '../../agents/workflow-result-format.js';
import { getStartupContextLength } from '../../core/environmentContext.js';
import {
  childLaunchDepth,
  getCurrentAgentConfiguredToolAllowlist,
  getCurrentAgentDisallowedTools,
  getCurrentAgentId,
  isTopLevelSession,
  runWithAgentContext,
  spawnBlockReason,
} from '../../agents/runtime/agent-context.js';
import { matchesAgentToolBlocklist } from '../../agents/runtime/subagent-plan-tool-policy.js';
import { trace, context as otelContext } from '@opentelemetry/api';
import {
  endSubagentSpan,
  runInSubagentSpanContext,
  startSubagentSpan,
  type SubagentInvocationKind,
  type SubagentSpanMetadata,
} from '../../telemetry/index.js';
import {
  AgentEventEmitter,
  AgentEventType,
} from '../../agents/runtime/agent-events.js';
import type {
  AgentToolCallEvent,
  AgentToolResultEvent,
  AgentFinishEvent,
  AgentErrorEvent,
  AgentApprovalRequestEvent,
  AgentUsageEvent,
} from '../../agents/runtime/agent-events.js';
import {
  BuiltinAgentRegistry,
  DEFAULT_BUILTIN_SUBAGENT_TYPE,
} from '../../subagents/builtin-agents.js';
import { createDebugLogger } from '../../utils/debugLogger.js';
import { PermissionMode } from '../../hooks/types.js';
import { approvalModeToPermissionMode } from '../../hooks/permission-mode.js';
import {
  backgroundFixAt,
  backgroundFixHolding,
  hasUnattendedFixGrant,
  isUnattendedFixConfig,
  markUnattendedFixConfig,
  openBackgroundFix,
  settleBackgroundFix,
  unattendedFixGranted,
  type BackgroundFix,
  type BackgroundFixEnd,
} from '../autofix-pr-grants.js';
import type { StopHookOutput } from '../../hooks/types.js';
import {
  appendStopHookBlockingCapWarning,
  formatStopHookBlockingCapWarning,
} from '../../hooks/stopHookCap.js';
import { toModelVisibleSubagentResult } from '../../agents/subagent-result.js';
import {
  ApprovalMode,
  deriveConfig,
  deriveApprovalModeConfig,
  deriveWorktreeConfig,
  installSessionWorkflowRevisionWriteThrough,
  normalizeMaxSubagentDepth,
  validateMaxSessionTurns,
  type Config,
} from '../../config/config.js';
import {
  isTeammate,
  runOutsideTeammateIdentity,
} from '../../agents/team/identity.js';
import { isSubagentLikeExecutionContext } from '../../agents/runtime/subagent-plan-tool-policy.js';
import {
  buildAgentTranscriptAttach,
  getAgentMetaPath,
  getAgentMetaTerminalSummary,
  attachJsonlTranscriptWriter,
  patchAgentMeta,
  writeAgentMeta,
  type AgentPersistedCliFlags,
} from '../../agents/agent-transcript.js';
import type {
  AgentTask,
  BackgroundSlotReservation,
  ResidentBackgroundAgent,
} from '../../agents/background-tasks.js';
import { FOREGROUND_MODEL_SLOT_WAIT_CANCELLED } from '../../agents/background-tasks.js';
import { buildModelIdContext, resolveModelId } from '../../utils/modelId.js';
import type { AuthOverrides } from '../../models/content-generator-config.js';
import {
  ExecutionCleanupError,
  type ExecutionEnvironment,
} from '../../services/execution-environment.js';
import {
  buildAgentDelegationSection,
  resolveAgentDelegationSurface,
} from '../../skills/agent-delegation-skill.js';
import {
  type BundledReferenceSurface,
  toolSearchBridgeSentence,
} from '../../skills/bundled-reference.js';
import { isDirectToolBridgeAvailable } from '../tool-search.js';

// 【補足】外部エグゼキューター（ACP 経由の外部エージェント）ではトークン使用量・コストが取得できないため、
// 結果テキストの末尾にその旨を付記するための定型文。
const EXTERNAL_USAGE_NOTICE =
  '\n\n[External executor token usage and cost are unavailable.]';

// ACP v1 has no mid-turn injection primitive, so an external agent cannot be
// steered while a prompt is in flight — queued input is delivered at the next
// turn boundary. Surface that on the result so a caller does not read a queued
// steer as having been delivered mid-turn. (R3-6)
//
// 日本語
// ACP v1 にはターン途中で入力を差し込む仕組み（mid-turn injection）が無いため、プロンプト処理中の
// 外部エージェントを途中で誘導（steer）することはできず、キューに積まれた入力は次のターン境界で届く。
// 呼び出し側が「キューに積んだ誘導がターン途中で届いた」と誤解しないよう、結果にその旨を明示する。（R3-6）
const EXTERNAL_MID_TURN_INPUT_NOTICE =
  '\n\n[External agents receive queued input only between turns; a message sent while a turn is running is delivered at the next turn boundary, not mid-turn.]';

// 【補足】バックグラウンドエージェントの取り消し状態を、ディスク上のメタファイル（agent meta JSON）に
// 書き戻すヘルパー。sessionWorkflow が true のときは統計（トークン数・ツール使用回数など）と直近の
// アクティビティの要約も一緒に保存し、後からセッション一覧等で終了状態を表示できるようにする。
function persistBackgroundCancellation(
  metaPath: string,
  persistedStatus: 'running' | 'cancelled',
  sessionWorkflow: boolean,
  stats?: {
    totalTokens: number;
    outputTokens: number;
    toolUses: number;
    durationMs: number;
  },
  recentActivities?: ReadonlyArray<{
    name: string;
    description: string;
    at: number;
  }>,
): void {
  patchAgentMeta(metaPath, {
    status: persistedStatus,
    lastUpdatedAt: new Date().toISOString(),
    lastError: undefined,
    ...(sessionWorkflow
      ? getAgentMetaTerminalSummary(stats, recentActivities)
      : {}),
  });
}

// 【補足】実行中エージェントへ外部から届く追加入力（ユーザーの追い指示など）を溜めるローカルキューを作る。
//   - enqueue: 入力を積み、待機中の waiter をすべて起こす
//   - drain: 溜まった入力を全部取り出して空にする（splice(0) で配列を破壊的に取り出す）
//   - wait: 入力が来るまで Promise で待つ。AbortSignal が中断されたら空配列で resolve する
//   - wake: 入力が無くても waiter を起こす（終了処理などで待機を解くため）
// Java でいう BlockingQueue に近いが、イベントループ上で動くためスレッドではなく Promise と
// コールバック集合（waiters）で待機を表現している。
function createLocalExternalInputQueue(): {
  enqueue: (input: AgentExternalInput) => boolean;
  drain: () => AgentExternalInput[];
  wait: (signal: AbortSignal) => Promise<AgentExternalInput[]>;
  wake: () => void;
} {
  const inputs: AgentExternalInput[] = [];
  const waiters = new Set<() => void>();

  const drain = () => inputs.splice(0);
  const wakeWaiters = () => {
    const pending = Array.from(waiters);
    for (const waiter of pending) {
      waiter();
    }
  };

  return {
    enqueue(input: AgentExternalInput): boolean {
      inputs.push(input);
      wakeWaiters();
      return true;
    },
    drain,
    wake(): void {
      wakeWaiters();
    },
    wait(signal: AbortSignal): Promise<AgentExternalInput[]> {
      const immediate = drain();
      if (immediate.length > 0 || signal.aborted) {
        return Promise.resolve(immediate);
      }

      return new Promise<AgentExternalInput[]>((resolve) => {
        const cleanup = () => {
          waiters.delete(onWake);
          signal.removeEventListener('abort', onAbort);
        };
        const onWake = () => {
          cleanup();
          resolve(drain());
        };
        const onAbort = () => {
          cleanup();
          resolve([]);
        };
        waiters.add(onWake);
        signal.addEventListener('abort', onAbort, { once: true });
        if (signal.aborted) {
          cleanup();
          resolve([]);
          return;
        }
      });
    },
  };
}

// 【補足】agent ツールの引数型。LLM が生成するツール呼び出しの JSON 引数がこの形に対応する
// （JSON Schema は AgentTool.updateDescriptionAndSchema() で組み立てる）。`?` 付きは省略可能なプロパティ。
// プロパティ名がスネークケースなのは、LLM に見せるスキーマのキー名をそのまま使っているため。
export interface AgentParams {
  // 【補足】description: UI 表示用の短い説明。prompt: サブエージェントに渡す指示本文。
  description: string;
  prompt: string;
  /** Todo ID this top-level execution implements, when a visible plan exists. （可視のプラン（Todo）がある場合に、このトップレベル実行が担当する Todo の ID） */
  todo_id?: string;
  // 【補足】起動するサブエージェントの種類名（例: 組み込みの general-purpose や "fork"）。省略時は既定の種類。
  subagent_type?: string;
  /** User-defined model grade for this subagent invocation. （このサブエージェント呼び出しに使う、ユーザー定義のモデルグレード） */
  model?: string;
  /**
   * Parent conversation turns inherited by a fork. Omitted or `all` inherits
   * everything; a positive integer string inherits that many recent user turns.
   *
   * 日本語
   * フォークが引き継ぐ親会話のターン数。省略または `all` なら全履歴を引き継ぎ、
   * 正の整数の文字列なら直近のユーザーターンをその数だけ引き継ぐ。
   */
  fork_turns?: ForkTurns;
  /**
   * Tool names a fork may execute. The fork's current model-visible
   * declarations remain unchanged so the prompt-cache prefix is preserved.
   *
   * 日本語
   * フォークが実行してよいツール名の一覧。モデルに見えるツール宣言自体は変えないため、
   * プロンプトキャッシュ（prompt cache）の先頭部分（prefix）が親と一致したまま保たれる。
   */
  fork_tools?: string[];
  /** Project-level named execution profile for a fork. （フォーク用のプロジェクト単位の名前付き実行プロファイル） */
  fork_profile?: string;
  // 【補足】true ならバックグラウンドで起動し、完了を待たずにツール結果を返す。
  run_in_background?: boolean;
  /** When set, spawn as a named teammate via TeamManager instead of a one-shot subagent. （指定時は単発のサブエージェントではなく、TeamManager 経由で名前付きチームメイトとして起動する） */
  name?: string;
  /** Start a named teammate in plan mode and require leader approval. （名前付きチームメイトをプランモードで起動し、リーダーの承認を必須にする） */
  plan_mode_required?: boolean;
  /** Restrict a named teammate to read-only inspection and coordination tools. （名前付きチームメイトを読み取り専用の調査・連携用ツールに制限する） */
  read_only?: boolean;
  /**
   * When set to `'worktree'`, spins up a temporary git worktree under
   * `<projectRoot>/.qwen/worktrees/agent-<7hex>` and instructs the agent to
   * confine all file operations to that path. After the agent completes:
   * - if no changes were made, the worktree is auto-removed;
   * - if changes were made, the worktree is preserved and its path/branch
   *   are returned in the agent's result.
   *
   * 日本語
   * `'worktree'` を指定すると、`<projectRoot>/.qwen/worktrees/agent-<7桁16進>` に一時的な
   * git worktree を作成し、エージェントにすべてのファイル操作をそのパス内に限定するよう指示する。
   * エージェント完了後:
   * - 変更が無ければ worktree は自動削除される。
   * - 変更があれば worktree は残され、そのパスとブランチがエージェントの結果に含めて返される。
   * 【補足】型 `'worktree'` は文字列リテラル型（Java の enum 定数 1 個に近い）で、この値以外は型エラーになる。
   */
  isolation?: 'worktree';
  /**
   * Pins the sub-agent's working directory to an EXISTING, caller-owned
   * git worktree of the current repo (absolute, or relative to the
   * parent's cwd). Unlike `isolation:'worktree'`, the harness does NOT
   * create or clean up the directory — the caller owns its lifecycle
   * (e.g. `/review`'s `fetch-pr` provisions the PR worktree and `cleanup`
   * removes it). Every "where am I?" surface on the sub-agent's Config is
   * rebound to this path so its cwd-relative file/shell operations and its
   * search tools resolve inside the worktree rather than the parent tree.
   * (This is a cwd pin, not a filesystem sandbox — absolute paths can still
   * reach outside, same as `isolation:'worktree'`.) Must resolve to a
   * worktree registered against this repository. Pinning rebinds the child's
   * workspace boundary. If `isolation` is also
   * provided, it is ignored and the caller-owned worktree is reused.
   *
   * 日本語
   * サブエージェントの作業ディレクトリを、呼び出し側が所有する「既存の」git worktree（現在のリポジトリの
   * もの。絶対パス、または親の cwd からの相対パス）に固定（pin）する。`isolation:'worktree'` と違い、
   * ハーネスはディレクトリの作成も後片付けも行わず、ライフサイクルは呼び出し側が持つ
   * （例: `/review` の `fetch-pr` が PR 用 worktree を用意し、`cleanup` が削除する）。
   * サブエージェントの Config 上の「現在地」を表すあらゆる値がこのパスに付け替えられるため、cwd 相対の
   * ファイル/シェル操作や検索ツールは親のツリーではなく worktree 内で解決される。
   * （これは cwd の固定であってファイルシステムのサンドボックスではない。`isolation:'worktree'` と同様、
   * 絶対パスを使えば外部にも到達できる。）このリポジトリに登録済みの worktree に解決できなければならない。
   * 固定すると子のワークスペース境界も付け替わる。`isolation` も同時に指定された場合は無視され、
   * 呼び出し側所有の worktree が再利用される。
   */
  working_dir?: string;
}

const debugLogger = createDebugLogger('AGENT');

// 【補足】コンテナ実行バックエンド（backend === 'container'）が今回の呼び出しで使えるかを判定し、
// 使えない理由をエラーメッセージとして返す（使えるなら undefined）。判定順:
//   1. すでにコンテナ内で実行中なら、入れ子のエージェント起動自体を禁止
//   2. バックエンド指定が無ければ問題なし
//   3. ホストがコンテナ実行ファクトリを提供していない / codeModeOnly 設定と併用 は不可
//   4. チームメイト（name 指定）やネストしたサブエージェントからは不可（トップレベルの通常サブエージェント限定）
//   5. フォークとの併用は不可
//   6. 有効なフック（設定フック・セッションフック）がある場合は不可（ホスト側フックをコンテナ内で再現できないため【推測】）
// `config.getExecutionEnvironment?.()` の `?.` はオプショナルチェーンで、メソッドが未定義なら呼ばずに undefined になる。
function getExecutionBackendError(
  config: Config,
  params: AgentParams,
  backend: 'container' | undefined,
): string | undefined {
  if (config.getExecutionEnvironment?.()) {
    return 'Nested agents are unavailable inside a container execution environment.';
  }
  if (backend === undefined) return undefined;
  if (!config.getExecutionEnvironmentFactory?.()) {
    return 'Container execution is not enabled by this host.';
  }
  if (config.getCodeModeOnly?.()) {
    return 'Container execution cannot be combined with tools.codeModeOnly.';
  }
  if (params.name !== undefined || !isTopLevelSession()) {
    return 'Container execution is available only for top-level regular subagents.';
  }
  if (
    typeof params.subagent_type === 'string' &&
    params.subagent_type.toLowerCase() === FORK_SUBAGENT_TYPE
  ) {
    return 'Container execution cannot be combined with a fork.';
  }
  const hookSystem = config.getHookSystem?.();
  if (
    !config.getDisableAllHooks?.() &&
    (hookSystem
      ?.getRegistry()
      .getAllHooks()
      .some((entry) => entry.enabled) ||
      hookSystem
        ?.getSessionHooksManager()
        .getAllSessionHooks(config.getSessionId()).length)
  ) {
    return 'Container execution cannot be combined with enabled host hooks.';
  }
  return undefined;
}
// 【補足】AgentTool.createInvocation() で読み込んだフォークプロファイルを引数オブジェクトに紐づけ、
// toAutoClassifierInput()（AUTO モードの分類器への入力作成）から参照できるようにするキャッシュ。
// 実行（execute）側はプロファイルを AgentToolInvocation のコンストラクタ引数で直接受け取る。
// WeakMap なので引数オブジェクトが GC されれば自動で消える（Java の WeakHashMap に相当）。
const resolvedForkProfiles = new WeakMap<AgentParams, ForkProfile>();
const FORK_PROFILE_SAFE_MODE_ERROR =
  'Parameter "fork_profile" is unavailable in safe mode because project profiles are local customizations.';
const FORK_PROFILE_BARE_MODE_ERROR =
  'Parameter "fork_profile" is unavailable in bare mode because project profiles are local customizations.';

// 【補足】bare モード / セーフモードでは、プロジェクト固有のカスタマイズであるフォークプロファイルを
// 読み込まない方針のため、fork_profile 指定時に返すエラーを決める。
function getForkProfileModeError(config: Config): string | undefined {
  if (config.getBareMode()) return FORK_PROFILE_BARE_MODE_ERROR;
  if (config.isSafeMode()) return FORK_PROFILE_SAFE_MODE_ERROR;
  return undefined;
}

// 【補足】以下 3 つはチーム機能が有効なときだけツールの JSON Schema に追加されるプロパティ定義
// （name / plan_mode_required / read_only）。description の文字列は LLM がそのまま読む説明文。
const TEAM_AGENT_NAME_PROPERTY = {
  type: 'string',
  description:
    'When provided, spawn as a named teammate via the active team ' +
    'instead of a one-shot subagent. Requires an active team context. ' +
    'Teammates always run concurrently and report through team messaging; ' +
    'omit run_in_background for them — an explicit false is rejected. For ' +
    'an inline blocking result, omit name and use a regular agent with ' +
    'run_in_background: false instead.',
};

const TEAM_AGENT_PLAN_REQUIRED_PROPERTY = {
  type: 'boolean',
  description:
    'When true, the named teammate starts in plan mode and must call ' +
    'exit_plan_mode to request leader approval before executing. Only valid ' +
    'with a named teammate in an active team. Cannot be combined with ' +
    'read_only.',
};

const TEAM_AGENT_READ_ONLY_PROPERTY = {
  type: 'boolean',
  description:
    'When true, the named teammate can only inspect the checkout and use ' +
    'team coordination tools. Shell, file writes, memory, schedules, and ' +
    'nested agents are blocked by an execution allowlist. Only valid with a ' +
    'named teammate in an active team. Cannot be combined with ' +
    'plan_mode_required.',
};

/**
 * `run_in_background` semantics that hold whatever the team feature is set
 * to: the default, the foreground/inline switch, fork behaviour, and the
 * three cases where an explicit value is rejected.
 *
 * 日本語
 * チーム機能の設定に関係なく成り立つ `run_in_background` の意味を説明する文:
 * 既定値、フォアグラウンド（結果をインラインで返す）への切り替え、フォーク時の挙動、
 * そして明示的な値が拒否される 3 つのケース。
 * 【補足】優先順位は「明示値 > サブエージェント定義の background > agents.defaultBackground 設定」。
 */
const RUN_IN_BACKGROUND_DESCRIPTION =
  'Top-level regular subagents: explicit value > definition background > agents.defaultBackground (true: background, false: foreground; default: true). Set to false for foreground execution with an inline result. Set to true for an interactive fork to receive its completion notification; headless forks always run in the background. Nested agents run in the foreground unless run_in_background is explicitly true, which is rejected because they cannot receive background completion notifications. Unnamed caller-owned working_dir launches run in the foreground; explicit run_in_background: true is rejected, while a configured background default is rejected at the top level and downgraded to the foreground for nested launches because the caller owns the worktree lifecycle. A configured default comes from a subagent definition with background: true.';

/**
 * The teammate half, appended only when `isAgentTeamEnabled()`. It is about
 * the `name` parameter, which is itself only declared under that flag — so
 * sending it unconditionally told the model how to combine
 * `run_in_background` with a parameter it had not been given.
 *
 * 日本語
 * チームメイト向けの追記部分で、`isAgentTeamEnabled()` が true のときだけ付け足す。
 * これは `name` パラメータについての説明であり、`name` 自体もそのフラグが有効なときしか
 * 宣言されない。そのため無条件に送ると、モデルに与えていないパラメータと `run_in_background` の
 * 組み合わせ方を説明してしまうことになっていた。
 */
const TEAM_RUN_IN_BACKGROUND_NOTE =
  ' Named teammates are always concurrent and report through team messaging: omit run_in_background when spawning one — an explicit false is rejected; for an inline blocking result, omit "name" and run a regular agent with run_in_background: false. A teammate pinned to a caller-owned worktree must be shut down before that worktree is removed.';

function runInBackgroundDescription(teamEnabled: boolean): string {
  return teamEnabled
    ? `${RUN_IN_BACKGROUND_DESCRIPTION}${TEAM_RUN_IN_BACKGROUND_NOTE}`
    : RUN_IN_BACKGROUND_DESCRIPTION;
}

/**
 * Resolves the effective permission mode for a sub-agent.
 *
 * Rules (matching claw-code):
 * - Permissive parent modes (yolo, auto-edit) always win
 * - Otherwise, the agent definition's mode applies if set
 * - Default fallback is auto-edit (sub-agents need autonomy)
 *
 * 日本語
 * サブエージェントに実際に適用する権限モード（PermissionMode）を決定する。
 *
 * ルール（claw-code と同じ）:
 * - 親が寛容なモード（yolo, auto-edit）なら常にそれが優先される
 * - そうでなければ、エージェント定義にモードがあればそれを適用する
 * - 既定のフォールバックは auto-edit（サブエージェントには自律性が必要なため）
 * 【補足】isTrustedFolder は「信頼済みフォルダ」かどうか。信頼されていないリポジトリでは、
 * リポジトリ側のエージェント定義が自ら強い権限（YOLO/AutoEdit/Auto）を得ることを防ぐ。
 * 呼び出し元はこのファイルの AgentToolInvocation.execute()（コード上の呼び出しはここのみ。テストからも直接呼ばれる）。
 */
export function resolveSubagentApprovalMode(
  parentApprovalMode: ApprovalMode,
  agentApprovalMode?: string,
  isTrustedFolder?: boolean,
): PermissionMode {
  // Permissive parent modes always win. AUTO is permissive in the sense
  // that the sub-agent should inherit classifier-mediated approval rather
  // than degrading to DEFAULT (which would force every sub-agent tool call
  // through manual confirmation — unusable in headless sub-agent contexts).
  // 親が寛容なモードなら常にそれが優先される。AUTO も「寛容」側に含める。サブエージェントは
  // 分類器（classifier）による承認判断を引き継ぐべきであり、DEFAULT に格下げすると全ツール呼び出しが
  // 手動確認になってしまい、ヘッドレスなサブエージェントでは使い物にならないため。
  if (
    parentApprovalMode === ApprovalMode.YOLO ||
    parentApprovalMode === ApprovalMode.AUTO_EDIT ||
    parentApprovalMode === ApprovalMode.AUTO
  ) {
    return approvalModeToPermissionMode(parentApprovalMode);
  }

  // The subagent-only `bubble` mode is not an ApprovalMode enum member; it
  // resolves to Default run behavior (tool calls require confirmation). The
  // background launch path is what turns deny into surface-to-parent. Handle
  // it explicitly rather than relying on approvalModeToPermissionMode's
  // `default:` fall-through, so adding a real ApprovalMode.BUBBLE later can't
  // silently change this.
  // サブエージェント専用の `bubble` モードは ApprovalMode 列挙型のメンバーではなく、実行時の挙動は
  // Default（ツール呼び出しに確認が必要）になる。「拒否」を「親へ確認を浮上（surface）させる」に変えるのは
  // バックグラウンド起動経路の役目。approvalModeToPermissionMode の `default:` への素通りに頼らず
  // ここで明示的に扱うことで、将来本物の ApprovalMode.BUBBLE が追加されても挙動が黙って変わらないようにする。
  if (agentApprovalMode === BUBBLE_APPROVAL_MODE) {
    return PermissionMode.Default;
  }

  // Agent definition's mode applies if set
  // エージェント定義にモードがあればそれを適用する
  if (agentApprovalMode) {
    const resolved = approvalModeToPermissionMode(
      agentApprovalMode as ApprovalMode,
    );
    // Privileged modes require trusted folder. AUTO is privileged because
    // its LLM classifier can auto-approve shell / network / agent calls
    // without user prompts; allowing an untrusted-repo sub-agent definition
    // to opt into AUTO would let the repo silently grant itself classifier-
    // mediated automation.
    // 特権的なモードには信頼済みフォルダが必要。AUTO も特権扱いで、その LLM 分類器はユーザー確認なしに
    // シェル / ネットワーク / エージェント呼び出しを自動承認できる。信頼されていないリポジトリの
    // サブエージェント定義が AUTO を選べると、リポジトリが自分自身に分類器経由の自動実行権限を
    // 黙って与えられてしまう。
    if (
      !isTrustedFolder &&
      (resolved === PermissionMode.Yolo ||
        resolved === PermissionMode.AutoEdit ||
        resolved === PermissionMode.Auto)
    ) {
      return approvalModeToPermissionMode(parentApprovalMode);
    }
    return resolved;
  }

  // Default: match parent mode. In plan mode, stay in plan.
  // In default mode in trusted folders, auto-edit for autonomy.
  // 既定: 親のモードに合わせる。プランモードならプランのまま。
  // 信頼済みフォルダで親が default モードなら、自律性のため auto-edit にする。
  if (parentApprovalMode === ApprovalMode.PLAN) {
    return PermissionMode.Plan;
  }
  if (isTrustedFolder) {
    return PermissionMode.AutoEdit;
  }
  return approvalModeToPermissionMode(parentApprovalMode);
}

/**
 * Walks a foreground launch's registry lineage (parentAgentId links) to the
 * nearest BACKGROUNDED, still-running ancestor entry.
 *
 * Why: a nested foreground agent has no inline UI. Its scheduler's
 * TOOL_WAITING_APPROVAL fires on the invocation's own emitter, which nothing
 * bridges — the call would wait forever (the batch promise only resolves on
 * completion or abort). When such an ancestor exists, the launch path bridges
 * the nested emitter to that ancestor's Background-tasks entry, parking the
 * approval exactly where the ancestor's own approvals go. No ancestor (a
 * top-level foreground launch from the main session) → undefined → no bridge,
 * and the existing inline confirmation path applies unchanged.
 *
 * Foreground entries stay registered while running and carry parentAgentId
 * (register() in the launch path), so the chain is walkable mid-execution.
 * The walk must reach the ancestor on ANY supported lineage depth
 * (maxSubagentDepth is configurable up to MAX_SUBAGENT_DEPTH_LIMIT), so
 * cycle protection comes from a visited set rather than a hop budget.
 *
 * 日本語
 * フォアグラウンド起動のレジストリ上の系譜（parentAgentId のリンク）をたどり、最も近い
 * 「バックグラウンド化され、まだ実行中の」祖先エントリを探す。
 *
 * 理由: ネストしたフォアグラウンドエージェントにはインライン UI が無い。そのスケジューラが出す
 * TOOL_WAITING_APPROVAL（承認待ち）イベントは呼び出し自身のエミッターに発火するが、それを中継する
 * ものが無いため、呼び出しは永遠に待ち続けてしまう（バッチの Promise は完了か中断でしか解決しない）。
 * そうした祖先が存在する場合、起動経路はネストしたエミッターをその祖先の Background-tasks エントリに
 * 中継し、承認要求を祖先自身の承認要求と同じ場所に置く。祖先が無い場合（メインセッションからの
 * トップレベルのフォアグラウンド起動）は undefined を返して中継せず、既存のインライン確認経路がそのまま使われる。
 *
 * フォアグラウンドのエントリも実行中は登録されたままで parentAgentId を持つ（起動経路の register()）ため、
 * 実行途中でも系譜をたどれる。サポートされるどの深さ（maxSubagentDepth は MAX_SUBAGENT_DEPTH_LIMIT まで
 * 設定可能）でも祖先に到達する必要があるため、循環防止はホップ数の上限ではなく訪問済み集合で行う。
 */
export function findBackgroundedAncestorAgentId(
  registry: { get(agentId: string): AgentTask | undefined },
  startAgentId: string | null | undefined,
): string | undefined {
  const seen = new Set<string>();
  let id = startAgentId ?? undefined;
  while (id !== undefined && !seen.has(id)) {
    seen.add(id);
    const entry = registry.get(id);
    if (!entry) return undefined;
    if (entry.isBackgrounded) {
      return entry.status === 'running' ? id : undefined;
    }
    id = entry.parentAgentId ?? undefined;
  }
  return undefined;
}

/**
 * Maps PermissionMode back to ApprovalMode.
 *
 * 日本語
 * PermissionMode（フック系の権限モード）を ApprovalMode（設定上の承認モード）へ逆変換する。
 */
function permissionModeToApprovalMode(mode: PermissionMode): ApprovalMode {
  switch (mode) {
    case PermissionMode.Yolo:
      return ApprovalMode.YOLO;
    case PermissionMode.AutoEdit:
      return ApprovalMode.AUTO_EDIT;
    case PermissionMode.Auto:
      return ApprovalMode.AUTO;
    case PermissionMode.Plan:
      return ApprovalMode.PLAN;
    case PermissionMode.Default:
    default:
      return ApprovalMode.DEFAULT;
  }
}

/**
 * Marker that signals "this Config wrapper has rebuilt its own tool
 * registry so bound EditTool / WriteFileTool / ReadFileTool resolve to
 * the wrapper instead of the parent". Stored as a Symbol-keyed property
 * so that JavaScript's normal property lookup (which walks the
 * prototype chain) lets a downstream wrapper detect a rebuild that
 * happened on any ancestor without manually walking the chain.
 *
 * `Symbol.for` is used so the marker survives bundle-deduping; two
 * independent imports of this module observe the same Symbol identity.
 *
 * 日本語
 * 「この Config ラッパーは自前でツールレジストリを再構築済みで、束縛された EditTool / WriteFileTool /
 * ReadFileTool は親ではなくこのラッパーを参照する」ことを示す目印。Symbol をキーとするプロパティに
 * 格納するので、JavaScript の通常のプロパティ探索（プロトタイプチェーンをたどる）により、下流の
 * ラッパーは祖先のどこかで再構築が行われたことを、チェーンを手で走査せずに検出できる。
 *
 * `Symbol.for` を使うのは、バンドル時の重複排除（bundle-deduping）を経ても目印が保たれるようにするため。
 * このモジュールを独立に 2 回 import しても同一の Symbol を共有する。
 * 【補足】Config の「ラッパー」は Object.create(base) で作られる派生オブジェクトで、Java の継承とは違い
 * 実行時にインスタンス単位でプロトタイプをつなぐ仕組み。
 */
export const TOOL_REGISTRY_REBUILT: unique symbol = Symbol.for(
  'qwen-code:tool-registry-rebuilt',
);

/**
 * `true` if any Config in this wrapper's prototype chain has already
 * rebuilt its tool registry via {@link rebuildToolRegistryOnOverride}.
 *
 * Used by spawn sites that may be called with a wrapper-on-wrapper
 * argument (e.g. `subagent-manager.ts:buildSubagentContextOverride`
 * receiving the stamped `createApprovalModeOverride` override passed
 * directly from the background-agent path) to skip a redundant rebuild.
 *
 * 日本語
 * このラッパーのプロトタイプチェーン上のいずれかの Config が {@link rebuildToolRegistryOnOverride} で
 * ツールレジストリを再構築済みなら `true`。
 *
 * ラッパーのさらにラッパーを引数に受け取りうる起動箇所（例: バックグラウンドエージェント経路から
 * 直接渡された、目印付きの `createApprovalModeOverride` の上書き Config を受け取る
 * `subagent-manager.ts:buildSubagentContextOverride`）が、冗長な再構築を省くために使う。
 */
export function hasRebuiltToolRegistry(config: Config): boolean {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (config as any)[TOOL_REGISTRY_REBUILT] === true;
}

/**
 * Rebuilds the tool registry on `override` so core tools resolve
 * `this.config` to `override` instead of `base`. Used by both
 * {@link createApprovalModeOverride} and
 * `subagent-manager.ts:buildSubagentContextOverride` to avoid
 * duplicated rebuild logic.
 *
 * - `override.createToolRegistry(...)` runs on the override (so the
 *   lazy factories close over `this = override`).
 * - Discovered tools (MCP / command-discovered) are copied from `base`
 *   rather than re-discovered, since discovery is expensive.
 * - The {@link TOOL_REGISTRY_REBUILT} marker is set so wrapper-of-wrapper
 *   layers downstream skip the rebuild via {@link hasRebuiltToolRegistry}.
 *
 * 日本語
 * `override` 上でツールレジストリを再構築し、コアツールの `this.config` が `base` ではなく
 * `override` を指すようにする。{@link createApprovalModeOverride} と
 * `subagent-manager.ts:buildSubagentContextOverride` の両方から使い、再構築ロジックの重複を避ける。
 *
 * - `override.createToolRegistry(...)` を override 上で実行する（遅延ファクトリが `this = override` を捕捉する）。
 * - 発見済みツール（MCP / コマンド発見によるツール）は、発見処理が重いため再発見せず `base` からコピーする。
 * - {@link TOOL_REGISTRY_REBUILT} の目印を設定し、下流のラッパーのラッパーが
 *   {@link hasRebuiltToolRegistry} で再構築を省略できるようにする。
 * 【補足】他の呼び出し元: agents/runtime/workflow-orchestrator.ts、agents/backends/InProcessBackend.ts。
 */
export async function rebuildToolRegistryOnOverride(
  override: Config,
  base: Config,
  options?: {
    /**
     * Whether to stamp {@link TOOL_REGISTRY_REBUILT} on `override`.
     *
     * The marker means "a descendant may skip its own rebuild", and
     * `hasRebuiltToolRegistry` reads it through the prototype chain — so a
     * LONG-LIVED override that carries it hands that permission to every
     * wrapper built on it later, not just to the spawn it was made for. That
     * is right for a short-lived per-launch override and wrong for a config
     * an agent keeps: a dir-scoped workflow dispatch rebinds only the dir
     * getters, and its rebuild is the sole re-anchoring that moves the
     * subagent's tools above the wrapper. Skipping it leaves them bound to
     * the config below, so relative paths resolve against the parent's
     * working directory instead of the provisioned worktree.
     *
     * Default true, which is what every caller before this option did.
     *
     * 日本語
     * `override` に {@link TOOL_REGISTRY_REBUILT} の目印を付けるかどうか。
     *
     * この目印は「子孫は自分の再構築を省略してよい」という意味で、`hasRebuiltToolRegistry` は
     * プロトタイプチェーン越しにそれを読む。そのため目印付きの「長寿命」な上書き Config は、
     * それが作られた起動だけでなく、後でその上に作られるすべてのラッパーにも省略の許可を渡してしまう。
     * 起動ごとの短命な上書きならそれで正しいが、エージェントが保持し続ける Config では誤り:
     * ディレクトリ単位のワークフロー振り分けはディレクトリ取得系メソッドだけを付け替えるので、
     * その再構築こそがサブエージェントのツールをラッパーの上に付け直す唯一の手段になる。
     * それを省略するとツールが下の Config に束縛されたままになり、相対パスが用意した worktree ではなく
     * 親の作業ディレクトリ基準で解決されてしまう。
     *
     * 既定は true（このオプション導入前の全呼び出し元の挙動と同じ）。
     */
    markRebuilt?: boolean;
  },
): Promise<void> {
  // 【補足】手順: (1) サブエージェント用に discovery を省いた新しいレジストリを override 上に作る
  // (2) コンテナ実行環境でもシェルサンドボックスでもなければ、親の発見済みツール（MCP 等）をコピー
  // (3) override の getToolRegistry を新レジストリを返す関数に差し替え (4) 必要なら目印を付ける。
  // `as any` は Config の非公開メソッド（createToolRegistry）を呼び、メソッドを差し替えるための意図的な型回避。
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const ov = override as any;
  const agentRegistry = await ov.createToolRegistry(undefined, {
    skipDiscovery: true,
    forSubAgent: true,
  });
  if (
    !override.getExecutionEnvironment?.() &&
    !base.getShellExecutionSandbox?.()
  ) {
    agentRegistry.copyDiscoveredToolsFrom(base.getToolRegistry());
  }
  ov.getToolRegistry = () => agentRegistry;
  if (options?.markRebuilt !== false) {
    ov[TOOL_REGISTRY_REBUILT] = true;
  }
}

/**
 * Handle returned by {@link createApprovalModeOverride}.
 *
 * The `cleanup` callback MUST be invoked in a `finally` block after the
 * sub-agent lifecycle ends. It restores the parent PermissionManager's
 * dangerous allow rules if and only if this override was responsible
 * for stripping them — see {@link createApprovalModeOverride} below
 * for the cases.
 *
 * 日本語
 * {@link createApprovalModeOverride} が返すハンドル。
 *
 * `cleanup` コールバックは、サブエージェントのライフサイクル終了後に必ず `finally` ブロックで呼ぶこと。
 * この上書きが親の PermissionManager から危険な許可ルールを取り除いた場合に限り、それを元に戻す
 * （どのケースかは下の {@link createApprovalModeOverride} を参照）。
 */
export interface ApprovalModeOverrideHandle {
  config: Config;
  cleanup: () => void;
}

// 【補足】persistedCliFlags: 再開（resume）時に、起動時の CLI フラグ（bare / model 等）を再現するための値。
// externalExecutor: 外部エグゼキューター用の上書きなら true（自動承認の上書き取得を無効化する）。
export interface ApprovalModeOverrideOptions {
  persistedCliFlags?: AgentPersistedCliFlags;
  externalExecutor?: boolean;
}

// 【補足】オブジェクト自身が key を持つか（プロトタイプ由来を除く）。値が null/undefined でも
// 「キーが存在する」ことを区別したい場合に使う（下の sandbox の扱いを参照）。
function hasOwn(value: object, key: PropertyKey): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

// 【補足】ディスクに保存された CLI フラグ（AgentPersistedCliFlags）を上書き Config のゲッターに
// 反映する。バックグラウンドエージェントの再開時に、起動時と同じ設定で動かすために使う。
// 値が undefined の項目は上書きせず、base Config の値をそのまま使う。
function applyPersistedCliFlagOverrides(
  override: Config,
  flags: AgentPersistedCliFlags | undefined,
): void {
  if (!flags) return;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const ov = override as any;
  if (flags.bare !== undefined) {
    ov.getBareMode = () => flags.bare;
  }
  if (flags.safeMode !== undefined) {
    ov.isSafeMode = () => flags.safeMode;
  }
  if (hasOwn(flags, 'sandbox')) {
    const sandbox = flags.sandbox ?? undefined;
    ov.getSandbox = () => sandbox;
  }
  if (flags.screenReader !== undefined) {
    ov.getScreenReader = () => flags.screenReader;
  }
  if (flags.model !== undefined) {
    ov.getModel = () => flags.model;
  }
  if (flags.maxSessionTurns !== undefined) {
    const maxSessionTurns = validateMaxSessionTurns(flags.maxSessionTurns);
    ov.getMaxSessionTurns = () => maxSessionTurns;
  }
  if (flags.maxToolCalls !== undefined) {
    ov.getMaxToolCalls = () => flags.maxToolCalls;
  }
  if (flags.maxSubagentDepth !== undefined) {
    // Re-normalize across the serialization boundary: this codebase only
    // ever persists a normalized 1-100 integer, but the sidecar is a plain
    // JSON file — a malformed or hand-edited copy (out-of-range numbers,
    // `1e309` → Infinity, or a literal null) must not bypass the nesting
    // cap for resumed agents. Same semantics as the Config constructor.
    // シリアライズ境界をまたぐので再度正規化する。このコードベースは正規化済みの 1〜100 の整数しか
    // 保存しないが、サイドカーはただの JSON ファイルなので、壊れた/手編集されたコピー（範囲外の数値、
    // `1e309` → Infinity、リテラルの null）によって再開エージェントがネスト上限を回避できてはならない。
    // Config コンストラクタと同じ意味論。
    const maxSubagentDepth = normalizeMaxSubagentDepth(flags.maxSubagentDepth);
    ov.getMaxSubagentDepth = () => maxSubagentDepth;
  }
}

// 【補足】applyPersistedCliFlagOverrides() の逆。現在の Config から、再開時に再現すべき CLI フラグを
// 抜き出して保存用オブジェクトを作る（エージェントのメタファイルに書かれる）。
// modelOverride / runtimeAuthOverrides があればそちらを優先する。
function capturePersistedCliFlags(
  config: Config,
  resolvedApprovalMode: ApprovalMode,
  modelOverride?: string,
  runtimeAuthOverrides?: { authType?: string; baseUrl?: string },
): AgentPersistedCliFlags {
  const contentGeneratorConfig = config.getContentGeneratorConfig();
  return {
    approvalMode: resolvedApprovalMode,
    bare: config.getBareMode(),
    safeMode: config.isSafeMode(),
    sandbox: config.getSandbox() ?? null,
    screenReader: config.getScreenReader(),
    model: modelOverride ?? config.getModel(),
    authType: runtimeAuthOverrides?.authType ?? contentGeneratorConfig.authType,
    baseUrl: runtimeAuthOverrides
      ? runtimeAuthOverrides.baseUrl
      : contentGeneratorConfig.baseUrl,
    maxSessionTurns: config.getMaxSessionTurns(),
    maxToolCalls: config.getMaxToolCalls(),
    maxSubagentDepth: config.getMaxSubagentDepth(),
  };
}

/**
 * Creates an agent approval profile, then rebuilds its tool registry so bound
 * tools resolve the derived Config and its child-local state.
 *
 * 日本語
 * エージェント用の承認プロファイル（承認モードを差し替えた派生 Config）を作り、そのツールレジストリを
 * 再構築して、束縛されたツールが派生 Config とその子ローカルな状態を参照するようにする。
 * 【補足】失敗時は catch で cleanup() を呼んで親の状態を戻してから例外を再送出する。
 * 呼び出し元: このファイルの execute()、agents/forkedAgent.ts、agents/background-agent-resume.ts など。
 */
export async function createApprovalModeOverride(
  base: Config,
  mode: ApprovalMode,
  options: ApprovalModeOverrideOptions = {},
): Promise<ApprovalModeOverrideHandle> {
  const { config: override, cleanup } = deriveApprovalModeConfig(base, mode, {
    hooks: options.externalExecutor
      ? {
          acquireAutoApprovalOverride: () => false,
          releaseAutoApprovalOverride: () => {},
        }
      : undefined,
  });
  try {
    // Session Workflow plan-revision state is session-global on the base
    // Config; without the shim the prototype set/clear would assign it
    // as an OWN property of this wrapper (see
    // installSessionWorkflowRevisionWriteThrough).
    // Session Workflow のプラン改訂状態は base Config 上のセッション全体の状態。この仕掛け（shim）が無いと、
    // プロトタイプ上の set/clear がこのラッパー自身の（own）プロパティとして代入されてしまう
    // （installSessionWorkflowRevisionWriteThrough を参照）。
    installSessionWorkflowRevisionWriteThrough(override, base);
    applyPersistedCliFlagOverrides(override, options.persistedCliFlags);
    await rebuildToolRegistryOnOverride(override, base);
    return { config: override, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}

/**
 * Stamps a background agent's prompt-avoidance policy onto its per-launch /
 * per-resume override config. Background agents have no inline UI, so their
 * scheduler auto-denies calls that still need confirmation — unless the
 * agent opts into permission bubbling (`shouldBubble`), in which case
 * prompts surface in the parent session's Background-tasks UI instead.
 *
 * The stamp MUST land on the config the rebuilt tool registry's tools
 * (including any nested AgentTool) are bound to — not on a wrapper above
 * it. Nested launches branch their own configs off that config via
 * Object.create, so the policy must sit where their prototype chains can
 * reach it: stamped only on a wrapper, a nested scheduler resolved
 * Config.prototype's `false`, believed it could prompt, and waited forever
 * on a TOOL_WAITING_APPROVAL nobody could see or answer. Both callers pass
 * a config freshly created by {@link createApprovalModeOverride}, so the
 * stamp leaks nowhere.
 *
 * 日本語
 * バックグラウンドエージェントの「確認プロンプト回避」方針を、起動ごと / 再開ごとの上書き Config に
 * 刻み込む。バックグラウンドエージェントにはインライン UI が無いため、そのスケジューラは確認が必要な
 * 呼び出しを自動拒否する。ただしエージェントが権限の浮上（bubbling, `shouldBubble`）を選んでいる場合は、
 * 確認要求が親セッションの Background-tasks UI に表示される。
 *
 * この刻印は、再構築されたツールレジストリのツール（ネストした AgentTool を含む）が束縛されている
 * Config そのものに付けなければならず、その上のラッパーに付けてはいけない。ネストした起動は
 * Object.create でその Config から自分の Config を派生させるので、方針はそれらのプロトタイプチェーンから
 * 到達できる位置に置く必要がある。ラッパーにだけ付けた場合、ネストしたスケジューラは Config.prototype の
 * `false` を読み、確認できると思い込み、誰にも見えず答えられない TOOL_WAITING_APPROVAL を永遠に待っていた。
 * 呼び出し元はどちらも {@link createApprovalModeOverride} で新しく作った Config を渡すので、刻印が他へ漏れることはない。
 */
export function stampBackgroundPromptPolicy(
  config: Config,
  shouldBubble: boolean,
): void {
  config.getShouldAvoidPermissionPrompts = () => !shouldBubble;
}

// The deferred-tool catalog renders `description.split('\n')[0]`, so this
// first line is the tool's entire up-front surface until discovery. The
// constructor serves it before `refreshSubagents()` resolves and
// `updateDescriptionAndSchema()` rebuilds from it after — define it once so
// the cold-start copy cannot drift away from the tested, assembled one.
// 遅延ツール（deferred tool）カタログは `description.split('\n')[0]` を表示するので、この 1 行目は
// 発見（discovery）されるまでツールが事前に見せる唯一の説明になる。コンストラクタは `refreshSubagents()`
// 完了前にこれを使い、完了後は `updateDescriptionAndSchema()` がこれを基に説明を組み立て直す。
// 1 か所で定義しておくことで、起動直後の文面がテスト済みの組み立て結果とずれないようにする。
const AGENT_DESCRIPTION_FIRST_LINE =
  'Delegate complex, independent work to specialized agents for explicit parallel requests or broad codebase research that clearly needs more than 3 searches.';

/** AgentTool's own char budget; the scheduler truncates past it tail-first. （AgentTool 自身の出力文字数の上限。超えた分はスケジューラが末尾を残して切り詰める） */
const AGENT_TOOL_MAX_OUTPUT_CHARS = 32_000;

/** Why a watch's background fix agent is never continued or resumed. （監視（/autofix-pr の watch）のバックグラウンド修正エージェントを継続・再開しない理由） */
const BACKGROUND_FIX_CONTINUATION_BLOCKED =
  'A background fix of /autofix-pr is never continued: its round goes on from its completion notification.';

/**
 * The one `working_dir` launch that may run in the background: the
 * built-in `general-purpose` fix agent at a worktree whose fixes the session
 * lets run without asking (`autofix_pr` `unattended`), as far as the grant
 * says without checking it; the launch checks it, and opens the attempt.
 *
 * 日本語
 * バックグラウンド実行が許される唯一の `working_dir` 起動: 組み込みの `general-purpose` 修正エージェントを、
 * セッションが確認なしの修正実行を許可している worktree（`autofix_pr` の `unattended`）で動かす場合。
 * ここでは許可（grant）の記載だけを見て検証はしない。検証と試行の開始は起動処理側が行う。
 */
function mayRunFixInBackground(config: Config, params: AgentParams): boolean {
  return (
    params.working_dir !== undefined &&
    params.subagent_type?.toLowerCase() === 'general-purpose' &&
    unattendedFixGranted(
      config.getSessionId(),
      path.resolve(config.getTargetDir(), params.working_dir),
    )
  );
}

/** How a background fix's agent ended, as its registry entry says. （レジストリのエントリが示す、バックグラウンド修正エージェントの終了状態） */
function backgroundFixEnd(
  registry: ReturnType<Config['getBackgroundTaskRegistry']>,
  agentId: string,
): BackgroundFixEnd {
  const entry = registry.get(agentId);
  return {
    status: entry?.status ?? 'failed',
    report: entry?.error ? `Error: ${entry.error}` : (entry?.result ?? ''),
  };
}

/**
 * A background fix agent that ended: never continued from now, whatever
 * its saved record — which the agent could write — says. While it ran, its
 * entry took inputs (a Monitor it started).
 *
 * 日本語
 * 終了したバックグラウンド修正エージェントを扱う: 保存済みレコード（エージェント自身が書き換え得る）が
 * 何と言っていても、今後は決して継続させない。実行中、そのエントリは入力（エージェントが起動した Monitor
 * からのもの）を受け付けていた。
 * 【補足】`??=` は「左辺が null/undefined のときだけ代入」する演算子。既に別の理由がある場合は上書きしない。
 */
function endBackgroundFix(
  fix: BackgroundFix,
  registry: ReturnType<Config['getBackgroundTaskRegistry']>,
  agentId: string,
): void {
  const entry = registry.get(agentId);
  if (entry) entry.resumeBlockedReason ??= BACKGROUND_FIX_CONTINUATION_BLOCKED;
  fix.end(backgroundFixEnd(registry, agentId));
}

/** Its completion notification: the agent ended, and its round goes on. （その完了通知: エージェントは終了し、修正ラウンドは続行する。通知生成時に呼ばれる関数を返す） */
function endBackgroundFixFollowUp(
  fix: BackgroundFix,
  registry: ReturnType<Config['getBackgroundTaskRegistry']>,
  agentId: string,
): () => string | undefined {
  return () => {
    endBackgroundFix(fix, registry, agentId);
    return fix.followUp();
  };
}

/**
 * Agent tool that enables primary agents to delegate tasks to specialized agents.
 * The tool dynamically loads available agents and includes them in its description
 * for the model to choose from.
 *
 * 日本語
 * 主エージェントが専門エージェントにタスクを委譲できるようにする Agent ツール。
 * 利用可能なエージェントを動的に読み込み、モデルが選べるようツールの説明文に列挙する。
 * 【補足】BaseDeclarativeTool は「ツールの宣言（名前・説明・JSON Schema）」と「検証」を担う基底クラスで、
 * 実際の実行は createInvocation() が返す AgentToolInvocation（このファイル後半）が担う。
 * Java で言えば、ツール定義（ファクトリ）と 1 回分の実行オブジェクト（コマンド）を分けた設計。
 */
export class AgentTool extends BaseDeclarativeTool<AgentParams, ToolResult> {
  static readonly Name: string = ToolNames.AGENT;

  // 【補足】出力の上限文字数と、切り詰め時に「末尾（tail）」を残す指定。サブエージェントの結果は
  // 最終報告が末尾に来るため、先頭より末尾を残す方が有用。
  override get maxOutputChars(): number {
    return AGENT_TOOL_MAX_OUTPUT_CHARS;
  }

  override get truncateKeep(): 'tail' {
    return 'tail';
  }

  // 【補足】subagentManager: サブエージェント定義の読み込み元。availableSubagents: 説明文に載せる一覧
  // （初期値は組み込みエージェントのみで、refreshSubagents() でユーザー定義分も含めて更新される）。
  // removeChangeListener: 定義変更の監視を解除する関数（dispose() で呼ぶ）。
  private subagentManager: SubagentManager;
  private availableSubagents: SubagentConfig[] =
    BuiltinAgentRegistry.getBuiltinAgents();
  private readonly removeChangeListener: () => void;
  /**
   * What the description says about the delegation reference, decided once
   * here. Every later refresh (a subagent added, the team flag toggled)
   * rebuilds the description from this, so a mid-session `/skills` toggle
   * cannot make two refreshes disagree about where the reference lives.
   *
   * 日本語
   * 説明文が委譲リファレンス（agent-delegation スキル）について何を書くかを、ここで一度だけ決める。
   * 以後のすべての再構築（サブエージェント追加、チームフラグ切り替え）はこの値から説明文を作り直すので、
   * セッション途中で `/skills` を切り替えても、2 回の再構築でリファレンスの所在が食い違うことはない。
   */
  private readonly delegationSurface: BundledReferenceSurface;
  // list_agents is excluded for subagents and teammates, whose registries can
  // still list it. Decided once for the context that builds this instance, so
  // a refresh fired from another scope cannot flip the description.
  // list_agents はサブエージェントとチームメイトでは除外される（ただしそれらのレジストリには名前が
  // 載っていることがある）。このインスタンスを作ったコンテキストで一度だけ判定するので、別のスコープから
  // 発火した再構築で説明文が反転することはない。
  private readonly listAgentsReachable = isTopLevelSession() && !isTeammate();

  // 【補足】`constructor(private readonly config: Config)` は TypeScript の「パラメータプロパティ」で、
  // 引数宣言と同時に同名の private フィールドを定義・代入する（Java で this.config = config と書く手間を省く構文）。
  constructor(private readonly config: Config) {
    // Initialize with a basic schema first
    // まずは基本的なスキーマで初期化する
    // 【補足】`...(cond ? {...} : {})` はスプレッド構文で、条件が真のときだけプロパティを追加する慣用句。
    const initialSchema = {
      type: 'object',
      properties: {
        description: {
          type: 'string',
          description: 'A short (3-5 word) description of the task',
        },
        prompt: {
          type: 'string',
          description: 'The task for the agent to perform',
        },
        ...(config.isTodoWriteEnabled()
          ? {
              todo_id: {
                type: 'string',
                maxLength: 500,
                description:
                  'ID of the todo this top-level agent execution implements. Use an ID from the current todo list when one exists.',
              },
            }
          : {}),
        subagent_type: {
          type: 'string',
          description:
            'The named agent type to use, or "fork" to inherit the parent conversation context',
        },
        fork_turns: {
          oneOf: [
            {
              type: 'string',
              enum: ['all'],
            },
            {
              type: 'string',
              pattern: '^[1-9][0-9]*$',
            },
          ],
          description:
            'Only valid with subagent_type "fork". Omit it or use "all" to inherit the full parent conversation; use a positive integer string such as "3" to inherit the most recent three real user turns. Tool responses and pure system reminders do not count as turns.',
        },
        fork_tools: {
          type: 'array',
          items: {
            type: 'string',
            minLength: 1,
          },
          description:
            'Only valid with subagent_type "fork". Exact tool names and MCP server patterns this fork may execute. Entries cannot have surrounding whitespace; wildcard entries must be "mcp__*" or a trailing MCP tool-prefix pattern such as "mcp__github__read_*". The model-visible tool declarations remain unchanged for prompt-cache sharing, while the task prompt tells the fork about the restriction. Forks can never execute ask_user_question; omit fork_tools to allow every other inherited tool, or use an empty array to reject every tool call.',
        },
        fork_profile: {
          type: 'string',
          minLength: 2,
          maxLength: 50,
          description:
            'Only valid with subagent_type "fork". Loads a project profile from .qwen/fork-profiles/<name>.md and applies its tools and optional promptHint. Cannot be combined with fork_tools.',
        },
        run_in_background: {
          type: 'boolean',
          description: runInBackgroundDescription(config.isAgentTeamEnabled()),
        },
        ...(config.isAgentTeamEnabled()
          ? {
              name: TEAM_AGENT_NAME_PROPERTY,
              plan_mode_required: TEAM_AGENT_PLAN_REQUIRED_PROPERTY,
              read_only: TEAM_AGENT_READ_ONLY_PROPERTY,
            }
          : {}),
        isolation: {
          type: 'string',
          enum: ['worktree'],
          description:
            "Isolation mode. 'worktree' creates a temporary git worktree under the configured worktree.root directory (default <projectRoot>/.qwen/worktrees/agent-<7hex>) so the agent works on an isolated copy of the repo. The worktree is auto-removed if the agent makes no changes; otherwise the worktree path and branch are returned in the result.",
        },
        working_dir: {
          type: 'string',
          description:
            "Pin a sub-agent or named teammate to an EXISTING, caller-owned git worktree of this repo (absolute path, or relative to the current directory). Unlike 'isolation', the worktree is NOT created or cleaned up by Agent. Relative file, shell, and search operations resolve inside it. This is a cwd pin, not a filesystem sandbox: explicit absolute paths can still reach outside. The path must be a registered linked worktree of this repository. If both working_dir and isolation are provided, isolation is ignored.",
        },
      },
      required: ['description', 'prompt'],
      additionalProperties: false,
      $schema: 'http://json-schema.org/draft-07/schema#',
    };

    super(
      AgentTool.Name,
      ToolDisplayNames.AGENT,
      `${AGENT_DESCRIPTION_FIRST_LINE}\n\nThe Agent tool launches specialized agents (subprocesses) that autonomously handle complex tasks. Each agent type has specific capabilities and tools available to it.\n\nAvailable agent types and the tools they have access to:\n`,
      Kind.Agent,
      initialSchema,
      true, // isOutputMarkdown （出力を Markdown として表示する）
      true, // canUpdateOutput - Enable live output updates for real-time progress （実行中に出力を逐次更新し、進捗をリアルタイム表示する）
      true, // shouldDefer （遅延ツール扱い: 初期はツール一覧に全文を載せず、ツール検索で発見されてから読み込む）
    );

    this.delegationSurface = resolveAgentDelegationSurface(config);
    this.subagentManager = config.getSubagentManager();
    // 【補足】サブエージェント定義（.qwen/agents 等）が変わったら説明文・スキーマを作り直す。
    // `void` は Promise を意図的に待たない（投げっぱなし）ことを明示する書き方。
    this.removeChangeListener = this.subagentManager.addChangeListener(() => {
      void this.refreshSubagents();
    });

    // Initialize the tool asynchronously
    // ツールを非同期に初期化する（コンストラクタは async にできないため、完了を待たずに開始する）
    this.refreshSubagents();
  }

  // 【補足】ツール破棄時に変更リスナーを解除し、リークを防ぐ。
  dispose(): void {
    this.removeChangeListener();
  }

  /**
   * Asynchronously initializes the tool by loading available subagents
   * and updating the description and schema.
   *
   * 日本語
   * 利用可能なサブエージェントを読み込み、説明文とスキーマを更新することで、ツールを非同期に初期化する。
   * 【補足】読み込みに失敗しても組み込みエージェントだけで説明を作り直す。finally で LLM クライアントの
   * ツール宣言を更新し、次のリクエストから新しい説明・スキーマがモデルに送られるようにする。
   */
  async refreshSubagents(): Promise<void> {
    try {
      this.availableSubagents = await this.subagentManager.listSubagents();
      this.updateDescriptionAndSchema();
    } catch (error) {
      debugLogger.warn('Failed to load agents for Agent tool:', error);
      this.availableSubagents = BuiltinAgentRegistry.getBuiltinAgents();
      this.updateDescriptionAndSchema();
    } finally {
      // Update the client with the new tools. A teammate's derived Config
      // resolves to the leader's client, and a schema such as send_message's
      // reads the ambient teammate scope, so rebuilding here inside a
      // teammate's context would write the teammate view into the leader's
      // declarations.
      // 新しいツール定義でクライアントを更新する。チームメイトの派生 Config はリーダーのクライアントに
      // 解決され、send_message などのスキーマは周囲のチームメイトスコープを読むので、チームメイトの
      // コンテキスト内でここを再構築すると、チームメイト視点のスキーマがリーダーのツール宣言に書き込まれてしまう。
      // そのため runOutsideTeammateIdentity でチームメイトの身元の外に出てから setTools() する。
      const llmClient = this.config.getLlmClient();
      if (llmClient) {
        await runOutsideTeammateIdentity(() => llmClient.setTools());
      }
    }
  }

  /**
   * Updates the tool's description and schema based on available subagents.
   *
   * 日本語
   * 利用可能なサブエージェントに基づいて、ツールの説明文とスキーマを更新する。
   * 【補足】ここで組み立てる長い説明文は、そのまま LLM へのツール説明（プロンプトの一部）になる。
   * 「いつ使うか / 使わないか」「バックグラウンドの作法」「フォークの使いどころ」などモデルの振る舞いを
   * 誘導する指示が含まれる。機能フラグ（チーム、Todo、Direct モード）に応じて段落を出し分ける。
   */
  private updateDescriptionAndSchema(): void {
    let subagentDescriptions = '';
    if (this.availableSubagents.length === 0) {
      subagentDescriptions =
        'No subagents are currently configured. You can create subagents using the /agents command.';
    } else {
      subagentDescriptions = this.availableSubagents
        .map((subagent) => `- **${subagent.name}**: ${subagent.description}`)
        .join('\n');
    }

    const teamEnabled = this.config.isAgentTeamEnabled();
    // Only advertise team coordination when the experimental
    // feature is on; otherwise the model is steered toward a
    // `team_create` tool that isn't registered.
    // 実験的機能（チーム）が有効なときだけチーム連携を案内する。そうでないと、登録されていない
    // `team_create` ツールへモデルを誘導してしまう。
    const teamGuidance = teamEnabled
      ? `**For tasks requiring multiple agents to coordinate, communicate, or work as a team**: Use ${ToolNames.TEAM_CREATE} first to create a team, then spawn teammates using the Agent tool with explicit \`name\` and \`subagent_type\` parameters (the active team is selected automatically). Named teammates always run concurrently and report through team messaging; omit \`run_in_background\` when spawning one — an explicit \`run_in_background: false\` is rejected, so for an inline blocking result omit \`name\` and use a regular agent instead. Set \`read_only: true\` for investigation teammates. A single writer teammate may be pinned to a leader-owned Git worktree with \`working_dir\`; shut it down before removing that worktree. Teams enable message passing between agents, shared task lists, and coordinated workflows. If the user asks for agents to collaborate, review each other's work, or produce a consolidated result — create a team.`
      : '';
    const todoGuidance = this.config.isTodoWriteEnabled()
      ? '- When a user-visible todo plan exists, set `todo_id` to the ID of the plan node this top-level agent execution implements. Create the todo before launching the agent when practical. Omit `todo_id` for work that is not represented by the current plan.\n'
      : '';
    // The worktree tail is about `name`, which the schema declares only when
    // the team feature is on — the same gating `run_in_background`'s teammate
    // note has. Sent unconditionally it told a non-team session how to
    // combine `working_dir` with a parameter it had not been given.
    // worktree に関する末尾の文は `name` についてのもので、スキーマはチーム機能が有効なときだけ
    // `name` を宣言する（`run_in_background` のチームメイト注記と同じ条件分け）。無条件に送ると、
    // チーム無効のセッションに、与えていないパラメータと `working_dir` の組み合わせ方を説明してしまっていた。
    const teammateWorktreeTail = teamEnabled
      ? '; named teammates may use one, but must be shut down before it is removed.'
      : '.';
    // Prompt-writing craft: a pointer where the model can load the
    // `agent-delegation` skill, the reference in full where it cannot, and
    // nothing where the user turned that reference off (#12054). The fork
    // facts that shape the call and every background-agent rule stay above,
    // so a session that never loads it still calls this tool correctly.
    // プロンプトの書き方のコツ: モデルが `agent-delegation` スキルを読み込める場合はその案内だけ、
    // 読み込めない場合はリファレンス全文、ユーザーがリファレンスを無効にした場合は何も載せない（#12054）。
    // 呼び出し方を左右するフォークの事実やバックグラウンドエージェントの規則はすべて上に残すので、
    // スキルを一度も読み込まないセッションでもこのツールを正しく呼べる。
    const delegationSection = buildAgentDelegationSection(
      this.delegationSurface,
    );
    // 【補足】Direct モード（ツール検索ブリッジ経由で遅延ツールを呼ぶ形態）で list_agents が使えるなら、
    // その呼び出し方の一文を「バックグラウンドエージェントの扱い」節の先頭に入れる。
    const registry = this.config.getToolRegistry?.();
    const rosterDiscovery =
      this.listAgentsReachable &&
      registry &&
      isDirectToolBridgeAvailable(registry) &&
      registry.getAllToolNames().includes(ToolNames.LIST_AGENTS)
        ? `In Direct mode: ${toolSearchBridgeSentence(ToolNames.LIST_AGENTS)}\n\n`
        : '';
    const baseDescription = `${AGENT_DESCRIPTION_FIRST_LINE}
The Agent tool launches specialized agents (subprocesses) that autonomously handle complex tasks. Each agent type has specific capabilities and tools available to it.

Available agent types and the tools they have access to:
${subagentDescriptions}

When using the Agent tool, specify a subagent_type to select which agent type to use. If omitted, the general-purpose agent is used. Top-level regular subagents use \`agents.defaultBackground\` unless the call or definition overrides it: \`true\` runs in the background with completion notifications; \`false\` waits and returns the result inline. A fork (\`subagent_type: "fork"\`) inherits the parent conversation context. A background fork's result arrives through a completion notification. Forks inherit the full parent conversation by default; set \`fork_turns\` to a positive integer string to limit inheritance to that many recent real user turns. Set \`fork_tools\` to restrict which of the still-visible parent tools the fork may execute, or \`fork_profile\` to load the same restriction from a project profile.

When NOT to use the Agent tool:
- If you want to read a specific file path, use the ${ToolNames.READ_FILE} tool or the ${ToolNames.GLOB} tool instead of the ${ToolNames.AGENT} tool, to find the match more quickly
- If you are searching for a specific class definition like "class Foo", use the ${ToolNames.GREP} tool instead, to find the match more quickly
- If you are searching for code within a specific file or set of 2-3 files, use the ${ToolNames.READ_FILE} tool instead of the ${ToolNames.AGENT} tool, to find the match more quickly
- Other tasks that are not related to the agent descriptions above

${teamGuidance}

Usage notes:
- Always include a short description (3-5 words) summarizing what the agent will do
${todoGuidance}- Delegate only concrete, bounded tasks that can run independently.
- Keep immediate critical-path work local when your next action depends on it.
- Do not duplicate work between the parent and subagents.
- Run agents concurrently only when their tasks are independent. For code changes, give concurrent agents disjoint write scopes; launch them in a single message with multiple tool uses.
- A background agent reports its result through a completion notification in a later turn. A foreground regular agent returns its result inline. Agent results are not visible to the user, so relay the relevant outcome in your response.
- While background agents run, continue meaningful non-overlapping work. Wait for an agent only when its result blocks the next required step.
- Reuse an existing background agent for related follow-up work instead of launching a duplicate: call ${ToolNames.LIST_AGENTS} to inspect the current roster, then call ${ToolNames.SEND_MESSAGE} with its \`task_id\`. Running agents receive the message at the next tool-round boundary; paused agents resume with it as their first continuation instruction; completed agents continue on their resident runtime when available and otherwise revive from their retained transcript. If the task is no longer retained or cannot be resumed or revived, launch a new agent.
- Regular subagents and named teammates start without parent conversation history. Only fork agents accept \`fork_turns\`, \`fork_tools\`, and \`fork_profile\`; omit \`fork_turns\` for the full conversation and omit both restriction parameters to allow every inherited tool except \`${ToolNames.ASK_USER_QUESTION}\`. Regular subagents do not receive that tool either.
- Treat the agent's output as evidence, not as automatically correct. Verify factual claims, review code changes, and run relevant checks before integrating or relaying the result.
- If the agent description mentions that it should be used proactively, then you should try your best to use it without the user having to ask for it first. Use your judgement.
- If the user asks for agents "in parallel", group independent launches in a single message with multiple Agent tool use content blocks. Do not parallelize overlapping code changes.
- For top-level regular subagents, explicit \`run_in_background\` overrides definition \`background\`, which overrides \`agents.defaultBackground\` (\`true\`: background, \`false\`: foreground; default: \`true\`). Set \`run_in_background: false\` when the current turn must wait for the result before continuing. Nested agent launches run in the foreground and return to their direct parent; an explicit \`run_in_background: true\` request is rejected because nested agents cannot receive background completion notifications. Unnamed caller-owned \`working_dir\` launches run in the foreground: an explicit \`run_in_background: true\` request is rejected, while a configured background default (\`background: true\` in a subagent definition) is rejected at the top level and downgraded to the foreground for nested launches${teammateWorktreeTail}
- You can optionally set \`isolation: "worktree"\` to run the agent in a temporary git worktree, giving it an isolated copy of the repository. The worktree is automatically cleaned up if the agent makes no changes; if changes are made, the worktree path and branch are returned in the result so you can review or merge them.

## Working with background agents

${rosterDiscovery}**Don't peek.** Do not read or tail a background agent's output file while it runs. You get a completion notification; trust it. Reading the transcript mid-flight pulls the agent's tool noise into your context, which defeats the point of delegating.

**Don't race.** After launching a background agent, you know nothing about what it found. Never fabricate or predict its results in any format — not as prose, summary, or structured output. The notification arrives as a user-role message in a later turn; it is never something you write yourself. If the user asks a follow-up before the notification lands, tell them the agent is still running — give status, not a guess.

**Don't relaunch.** A notification that has not arrived means the agent is still running, not that it was lost. Do not start a replacement agent for the same task; the result arrives under the original task_id. Use ${ToolNames.LIST_AGENTS} to check the roster and ${ToolNames.SEND_MESSAGE} to redirect a running agent.

## When to fork

A fork (\`subagent_type: "fork"\`) inherits your full context by default. Set \`fork_turns\` to a positive integer string only when a bounded recent window is sufficient. A background fork reports its result through a completion notification; set \`run_in_background: true\` in interactive sessions when you need that result. Headless forks always use this background path. Omitting \`subagent_type\` does NOT fork.

Choose a fork when the task needs substantial context from the parent conversation. Use a regular subagent when a fresh prompt provides enough context.

Forks are cheap because they share your prompt cache. Don't set \`model\` on a fork — a different model can't reuse the parent's cache. Pass a short \`name\` (one or two words, lowercase) so the user can track the fork.

The background-agent rules above apply to background forks unchanged.${delegationSection ? `\n\n${delegationSection}` : ''}
`;

    // Update description using object property assignment since it's readonly
    // description は readonly なので、型アサーションで書き込み可能な型とみなして代入し更新する
    (this as { description: string }).description = baseDescription;

    // Update the parameter schema by modifying the existing object
    // 既存のスキーマオブジェクトを直接書き換えてパラメータスキーマを更新する
    const schema = this.parameterSchema as {
      properties?: {
        model?: {
          type: string;
          enum: string[];
          description: string;
        };
        name?: typeof TEAM_AGENT_NAME_PROPERTY;
        plan_mode_required?: typeof TEAM_AGENT_PLAN_REQUIRED_PROPERTY;
        read_only?: typeof TEAM_AGENT_READ_ONLY_PROPERTY;
        run_in_background?: { description: string };
      };
    };
    if (schema.properties) {
      // The teammate note tracks the flag read at the top of this method:
      // every refresh re-reads it, so a mid-session toggle that adds or
      // removes `name` has to move the note with it.
      // チームメイト注記は、このメソッド冒頭で読んだフラグに追従する。再構築のたびにフラグを読み直すので、
      // セッション途中の切り替えで `name` が増減したら注記も一緒に出し入れする必要がある。
      if (schema.properties.run_in_background) {
        schema.properties.run_in_background.description =
          runInBackgroundDescription(teamEnabled);
      }
      if (teamEnabled) {
        schema.properties.name = TEAM_AGENT_NAME_PROPERTY;
        schema.properties.plan_mode_required =
          TEAM_AGENT_PLAN_REQUIRED_PROPERTY;
        schema.properties.read_only = TEAM_AGENT_READ_ONLY_PROPERTY;
      } else {
        delete schema.properties.name;
        delete schema.properties.plan_mode_required;
        delete schema.properties.read_only;
      }

      // 【補足】ユーザー定義のモデルグレード（例: fast / strong のような名前）が設定されていれば、
      // model パラメータを enum として公開する。無ければ model パラメータ自体をスキーマから外す。
      const availableGrades = [
        ...this.subagentManager.getAvailableModelGrades().keys(),
      ];
      if (availableGrades.length > 0) {
        schema.properties.model = {
          type: 'string',
          enum: availableGrades,
          description:
            'User-defined model grade for this subagent. Custom agents with an explicit model keep their configured model. Omit it to use the agent default.',
        };
      } else {
        delete schema.properties.model;
      }
    }
  }

  // 【補足】ツール引数の検証。問題があればエラーメッセージ（LLM にツールエラーとして返る）を、
  // 問題が無ければ null を返す。スキーマでは表現しきれない組み合わせ制約（フォーク専用引数、
  // チームメイト専用引数、worktree 指定、Session Workflow の todo_id 必須など）をここでまとめて検査する。
  // 実行（execute）前にツールスケジューラから呼ばれる。
  override validateToolParams(params: AgentParams): string | null {
    const executionBackendError = getExecutionBackendError(
      this.config,
      params,
      this.config.getAgentExecutionBackend?.(),
    );
    if (executionBackendError) return executionBackendError;
    // Validate required fields
    // 必須フィールドを検証する
    if (
      !params.description ||
      typeof params.description !== 'string' ||
      params.description.trim() === ''
    ) {
      return 'Parameter "description" must be a non-empty string.';
    }

    if (
      !params.prompt ||
      typeof params.prompt !== 'string' ||
      params.prompt.trim() === ''
    ) {
      return 'Parameter "prompt" must be a non-empty string.';
    }

    if (
      params.todo_id !== undefined &&
      (typeof params.todo_id !== 'string' ||
        params.todo_id.trim() === '' ||
        params.todo_id.length > 500)
    ) {
      return 'Parameter "todo_id" must be a non-empty string of at most 500 characters.';
    }

    // 【補足】承認済みの Session Workflow（実行計画）がある場合、トップレベル（getCurrentAgentId() が null
    // = メインセッションからの呼び出し）のエージェント起動は、プラン承認後かつ計画内の todo_id を伴う必要がある。
    const workflowRevision = this.config.getSessionWorkflowPlanRevision?.();
    if (workflowRevision && getCurrentAgentId() === null) {
      if (this.config.getApprovalMode() === ApprovalMode.PLAN) {
        return 'Top-level Agents cannot start until the Session Workflow plan is approved.';
      }
      if (!params.todo_id) {
        return 'Parameter "todo_id" is required for a top-level Agent in the approved Session Workflow.';
      }
      if (!workflowRevision.todoIds.includes(params.todo_id)) {
        return `Parameter "todo_id" must match the approved Session Workflow (${workflowRevision.todoIds.join(', ')}).`;
      }
    }

    if (params.subagent_type !== undefined) {
      if (
        typeof params.subagent_type !== 'string' ||
        params.subagent_type.trim() === ''
      ) {
        return 'Parameter "subagent_type" must be a non-empty string.';
      }
      // `fork` is an explicit pseudo-type resolved by the dispatch logic (not
      // a loadable subagent), so it never appears in the registered list.
      // `fork` は振り分けロジックが解決する明示的な疑似タイプ（読み込み可能なサブエージェントではない）なので、
      // 登録済み一覧には決して現れない。
      const lowerType = params.subagent_type.toLowerCase();
      if (lowerType !== FORK_SUBAGENT_TYPE) {
        const subagentExists = this.availableSubagents.some(
          (subagent) => subagent.name.toLowerCase() === lowerType,
        );

        if (!subagentExists) {
          // Not in the cached list — the agent file may have been created
          // after this tool was initialized. Don't reject here: execution
          // resolves the type via loadSubagent(), which reads from disk and
          // fails with a clear "not found" error if the agent truly doesn't
          // exist. Kick a refresh (validation must stay synchronous) so the
          // cache and schema catch up for subsequent calls.
          // キャッシュ済み一覧に無い — このツールの初期化後にエージェントファイルが作られた可能性がある。
          // ここでは拒否しない: 実行時に loadSubagent() がディスクから種類を解決し、本当に存在しなければ
          // 明確な「not found」エラーで失敗する。検証は同期的でなければならないので、再読み込みだけ開始して
          // （待たずに）以後の呼び出しでキャッシュとスキーマが追いつくようにする。
          void this.refreshSubagents();
        }
      }
    }

    if (params.model !== undefined) {
      if (typeof params.model !== 'string' || params.model.trim() === '') {
        return 'Parameter "model" must be a non-empty model grade when set.';
      }
      if (params.subagent_type?.toLowerCase() === FORK_SUBAGENT_TYPE) {
        return 'Parameter "model" cannot be used with subagent_type "fork".';
      }
      if (
        params.name &&
        !isTeammate() &&
        isTopLevelSession() &&
        this.config.getTeamManager()
      ) {
        return 'Parameter "model" is not supported for a named teammate.';
      }
      const availableGrades = this.subagentManager.getAvailableModelGrades();
      if (!availableGrades.has(params.model)) {
        return `Unknown model grade "${params.model}". Available: ${[
          ...availableGrades.keys(),
        ].join(', ')}.`;
      }
    }

    // Some models emit an empty placeholder for the unused optional field.
    // With isolation selected, normalize it away before downstream routing.
    // 一部のモデルは未使用の省略可能フィールドに空のプレースホルダーを出力する。isolation が選ばれている
    // （working_dir は使わない）場合は、後段の振り分けの前にそれを取り除いて正規化する。
    // 【補足】実際の条件は isolation の有無を見ておらず、空文字・空白のみ・null の working_dir は常に undefined にする。
    // 【補足】validateToolParams は検証だけでなく params を直接書き換える点に注意（副作用あり）。
    if (
      (typeof params.working_dir === 'string' &&
        params.working_dir.trim().length === 0) ||
      params.working_dir === null
    ) {
      params.working_dir = undefined;
    }

    if (params.fork_turns !== undefined) {
      if (
        typeof params.fork_turns !== 'string' ||
        !(
          params.fork_turns === 'all' || /^[1-9][0-9]*$/.test(params.fork_turns)
        )
      ) {
        return 'Parameter "fork_turns" must be "all" or a positive integer string such as "3".';
      }
      if (params.subagent_type?.toLowerCase() !== FORK_SUBAGENT_TYPE) {
        return 'Parameter "fork_turns" can only be used with subagent_type "fork".';
      }
      if (params.name !== undefined) {
        return 'Parameter "fork_turns" cannot be used when spawning a named teammate.';
      }
    }

    if (params.fork_tools !== undefined) {
      if (params.subagent_type?.toLowerCase() !== FORK_SUBAGENT_TYPE) {
        return 'Parameter "fork_tools" can only be used with subagent_type "fork".';
      }
      if (params.name !== undefined) {
        return 'Parameter "fork_tools" cannot be used when spawning a named teammate.';
      }
      const toolsError = validateForkToolList(params.fork_tools);
      if (toolsError) {
        return `Parameter "fork_tools" ${toolsError}.`;
      }
    }

    if (params.fork_profile !== undefined) {
      if (params.subagent_type?.toLowerCase() !== FORK_SUBAGENT_TYPE) {
        return 'Parameter "fork_profile" can only be used with subagent_type "fork".';
      }
      if (params.name !== undefined) {
        return 'Parameter "fork_profile" cannot be used when spawning a named teammate.';
      }
      if (params.fork_tools !== undefined) {
        return 'Parameters "fork_profile" and "fork_tools" cannot be used together.';
      }
      const profileNameError = validateForkProfileName(params.fork_profile);
      if (profileNameError) {
        return `Parameter "fork_profile" ${profileNameError}.`;
      }
      const modeError = getForkProfileModeError(this.config);
      if (modeError) return modeError;
    }

    if (params.isolation !== undefined) {
      if (params.isolation !== 'worktree') {
        return 'Parameter "isolation" must be "worktree" when set.';
      }
      // Isolation puts the agent in a separate git worktree. A fork reuses
      // the parent's conversation context and working tree, so it can't be
      // isolated; and the general-purpose default is only worth isolating
      // when asked for explicitly. Require an explicit, non-fork subagent_type.
      // 隔離（isolation）はエージェントを別の git worktree に置く。フォークは親の会話コンテキストと
      // 作業ツリーを再利用するので隔離できない。また既定の general-purpose は明示的に頼まれたときだけ
      // 隔離する価値がある。よって、明示的かつフォーク以外の subagent_type を必須とする。
      if (
        !params.subagent_type ||
        params.subagent_type.toLowerCase() === FORK_SUBAGENT_TYPE
      ) {
        return 'Parameter "isolation" requires an explicit subagent_type (and cannot be "fork").';
      }
      if (
        params.name &&
        params.working_dir === undefined &&
        !isTeammate() &&
        isTopLevelSession() &&
        this.config.getTeamManager()
      ) {
        return 'Parameter "isolation" cannot be used for a named teammate. Create a leader-owned worktree first, then pass it with "working_dir".';
      }
    }

    if (
      params.isolation === 'worktree' &&
      typeof params.working_dir === 'string' &&
      params.working_dir.trim().length === 0
    ) {
      params.working_dir = undefined;
    }

    if (params.working_dir !== undefined) {
      if (
        typeof params.working_dir !== 'string' ||
        params.working_dir.trim().length === 0
      ) {
        return 'Parameter "working_dir" must be a non-empty string when set.';
      }
      // Unnamed background agents have no lifecycle coupling to a
      // caller-owned worktree. Named teammates are team-managed instead,
      // and a watch's fix agent by the attempt its launch opens.
      // 名前なしのバックグラウンドエージェントは、呼び出し側所有の worktree とライフサイクルが連動しない
      // （呼び出し側が実行中に worktree を消しうる）。名前付きチームメイトはチームが管理し、監視の修正
      // エージェントは起動時に開く試行（attempt）が管理するので、この 2 つは例外。
      if (
        params.run_in_background === true &&
        params.name === undefined &&
        !mayRunFixInBackground(this.config, params)
      ) {
        return 'Parameters "working_dir" and "run_in_background" are incompatible: the caller owns the worktree lifecycle and could remove it while a background agent is still running.';
      }
      // `working_dir` is the more specific workspace instruction. Some
      // providers require every advertised schema property and therefore send
      // the optional `isolation: "worktree"` alongside it. Accept that
      // redundant combination; createInvocation drops isolation so the
      // caller-owned worktree is reused rather than provisioning another one.
      // Same rationale as isolation: a fork shares the parent's
      // conversation context and working tree, so it cannot be rebound to
      // a different directory; and the pin is only meaningful for an
      // explicit subagent_type.
      // `working_dir` の方がより具体的な作業場所の指示。一部のプロバイダーは公開されたスキーマの全プロパティを
      // 必須とみなすため、省略可能な `isolation: "worktree"` も一緒に送ってくる。その冗長な組み合わせは受け入れ、
      // createInvocation で isolation を落として、新たに worktree を作らず呼び出し側所有のものを再利用する。
      // isolation と同じ理由で、フォークは親の会話コンテキストと作業ツリーを共有するため別ディレクトリへ
      // 付け替えられず、固定（pin）は明示的な subagent_type に対してのみ意味を持つ。
      if (
        !params.subagent_type ||
        params.subagent_type.toLowerCase() === FORK_SUBAGENT_TYPE
      ) {
        return 'Parameter "working_dir" requires an explicit subagent_type (and cannot be "fork").';
      }
    }

    // Named teammates are inherently concurrent: persistent team identity,
    // messaging, and automatic final-report delivery leave no room for
    // foreground/inline semantics. Reject the explicitly-foreground
    // combination before spawning instead of silently ignoring it — an
    // accepted-but-ignored flag wastes the launch and every token the
    // teammate spends. The gate mirrors the team-routing branch in
    // `execute`: without an active team, `name` falls through to a regular
    // agent, where `run_in_background: false` is a valid foreground request.
    // 名前付きチームメイトは本質的に並行動作する: 永続的なチーム上の身元、メッセージング、最終報告の自動配信が
    // あるため、フォアグラウンド/インラインの意味論の入る余地が無い。明示的にフォアグラウンドを指定した
    // 組み合わせは、黙って無視せず起動前に拒否する — 受け付けて無視されるフラグは、起動とチームメイトが
    // 消費する全トークンを無駄にする。この条件は `execute` のチーム振り分け分岐と対応しており、
    // アクティブなチームが無ければ `name` は通常エージェントに流れ、そこでは
    // `run_in_background: false` は正当なフォアグラウンド要求になる。
    if (
      params.run_in_background === false &&
      params.name &&
      !isTeammate() &&
      isTopLevelSession() &&
      this.config.getTeamManager()
    ) {
      return 'Parameter "run_in_background" cannot be false for a named teammate: teammates always run concurrently and report through team messaging. Omit "run_in_background" when spawning a teammate, or omit "name" and keep run_in_background: false to run a regular agent in the foreground and get its result inline.';
    }

    if (params.plan_mode_required !== undefined) {
      if (typeof params.plan_mode_required !== 'boolean') {
        return 'Parameter "plan_mode_required" must be a boolean when set.';
      }
      if (params.plan_mode_required) {
        if (
          !params.name ||
          typeof params.name !== 'string' ||
          params.name.trim() === ''
        ) {
          return 'Parameter "plan_mode_required" requires a named teammate via "name".';
        }
        if (!this.config.getTeamManager()) {
          return 'Parameter "plan_mode_required" requires an active team.';
        }
      }
    }

    if (params.read_only !== undefined) {
      if (typeof params.read_only !== 'boolean') {
        return 'Parameter "read_only" must be a boolean when set.';
      }
      if (params.read_only) {
        if (
          !params.name ||
          typeof params.name !== 'string' ||
          params.name.trim() === ''
        ) {
          return 'Parameter "read_only" requires a named teammate via "name".';
        }
        if (!this.config.getTeamManager()) {
          return 'Parameter "read_only" requires an active team.';
        }
        if (params.plan_mode_required === true) {
          return 'Parameters "read_only" and "plan_mode_required" cannot be used together.';
        }
      }
    }

    return null;
  }

  // 【補足】検証済みの引数から 1 回分の実行オブジェクト（AgentToolInvocation）を生成する。
  // working_dir 指定時は isolation を落とし、fork_profile 指定時はここでプロファイルを読み込む。
  protected createInvocation(params: AgentParams) {
    const invocationParams = params.working_dir
      ? { ...params, isolation: undefined }
      : params;
    // Tool invocations are built before AUTO-mode classification. Resolve the
    // profile here so classification and execution consume one launch
    // snapshot rather than rereading a mutable project file at two phases.
    // This read is synchronous because the Tool.build() contract is
    // synchronous.
    // ツール呼び出しオブジェクトは AUTO モードの分類より前に作られる。ここでプロファイルを解決しておくことで、
    // 分類と実行が同じ起動時のスナップショットを使い、変更されうるプロジェクトファイルを 2 つの段階で
    // 読み直さずに済む。Tool.build() の契約が同期的なので、この読み込みも同期的に行う。
    if (invocationParams.fork_profile !== undefined) {
      const modeError = getForkProfileModeError(this.config);
      if (modeError) throw new Error(modeError);
    }
    const forkProfile =
      invocationParams.fork_profile !== undefined
        ? loadForkProfile(
            this.config.getProjectRoot(),
            invocationParams.fork_profile,
          )
        : undefined;
    if (forkProfile) {
      resolvedForkProfiles.set(invocationParams, forkProfile);
    } else {
      resolvedForkProfiles.delete(invocationParams);
    }
    return new AgentToolInvocation(
      this.config,
      this.subagentManager,
      invocationParams,
      forkProfile,
    );
  }

  // 【補足】AUTO 承認モードの LLM 分類器（この呼び出しを自動承認してよいか判定する）に渡す入力を作る。
  override toAutoClassifierInput(params: AgentParams): Record<string, unknown> {
    // Forward the full prompt (no truncation). The earlier 200-char preview
    // hid any attack payload after character 200 from the classifier while
    // the sub-agent itself received the full text — same shape of attack
    // surface as truncating a shell command. Shell tools forward the full
    // command for the same reason.
    // プロンプトは全文を渡す（切り詰めない）。以前の 200 文字プレビューでは、200 文字目以降の攻撃ペイロードが
    // 分類器から隠れる一方でサブエージェント自身は全文を受け取っていた — シェルコマンドを切り詰めるのと同じ
    // 形の攻撃面。シェルツールも同じ理由でコマンド全文を渡している。
    const forkProfile = resolvedForkProfiles.get(params);
    return {
      subagent_type: params.subagent_type,
      fork_turns: params.fork_turns,
      fork_tools: params.fork_tools,
      fork_profile: params.fork_profile,
      fork_profile_tools: forkProfile?.tools,
      fork_profile_prompt_hint: forkProfile?.promptHint,
      // Include working_dir: it rebinds the child's cwd to another registered
      // worktree, which the AUTO-mode classifier must be able to see — a
      // launch that looks benign from subagent_type + prompt alone could be
      // pinning the child to a different tree.
      // working_dir も含める: これは子の cwd を別の登録済み worktree に付け替えるので、AUTO モードの分類器から
      // 見える必要がある — subagent_type とプロンプトだけ見れば無害な起動でも、子を別のツリーに固定している可能性がある。
      working_dir: params.working_dir,
      prompt: params.prompt ?? '',
    };
  }

  // 【補足】現在説明文に載っているサブエージェント名の一覧（UI の補完などで使う【推測】）。
  getAvailableSubagentNames(): string[] {
    return this.availableSubagents.map((subagent) => subagent.name);
  }
}

/**
 * Callback the body of `runWithSubagentSpan` invokes to publish its terminal
 * state. Without this, both `runSubagentWithHooks` and `bgBody` swallow their
 * own errors before returning, leaving the wrapper's catch block dead and
 * every span ending as `status='completed'` regardless of actual outcome.
 * Review wenshao @ #4410.
 *
 * 日本語
 * `runWithSubagentSpan` の本体が、自身の最終状態を公開するために呼ぶコールバック。これが無いと、
 * `runSubagentWithHooks` も `bgBody` も戻る前に自分のエラーを握りつぶすため、ラッパーの catch ブロックは
 * 実行されず、実際の結果に関係なくすべてのスパン（OpenTelemetry のトレース区間）が `status='completed'` で
 * 終わってしまう。（レビュー指摘 wenshao @ #4410）
 */
type SubagentOutcomeSink = (metadata: SubagentSpanMetadata) => void;

/**
 * Compose `reason` + `header` + `text` + `suffix` inside the tool's own budget.
 * `truncateKeep: 'tail'` deletes the head of an oversized result outright, and
 * the head is exactly the reason line, so a long partial would hand the parent
 * the #13597 shape again. Trim the text from its front instead, keeping its
 * tail the way the scheduler's own tail-keep truncation would.
 *
 * Fitting the budget here does mean the per-tool truncation pass leaves this
 * result alone: `truncateToolOutput` returns early once
 * `content.length <= threshold`. The scheduler's generic single-result gate
 * runs *earlier* though, at a ceiling below `AGENT_TOOL_MAX_OUTPUT_CHARS`, so a
 * caller has to return this body marked `outputBudgetApplied` or that gate
 * replaces the whole composition with a `<persisted-output>` stub and the tail
 * kept below never reaches the model. `transcriptPath` is what keeps the
 * trimmed head reachable.
 *
 * 日本語
 * `reason` + `header` + `text` + `suffix` をツール自身の文字数予算内で組み立てる。
 * `truncateKeep: 'tail'` は大きすぎる結果の先頭を丸ごと削るが、その先頭こそが理由（reason）の行なので、
 * 長い途中結果だと親に #13597 と同じ形（理由の無い結果）を再び渡してしまう。そこで代わりに text の
 * 先頭側を削り、スケジューラ自身の末尾保持の切り詰めと同じように末尾を残す。
 *
 * ここで予算内に収めると、ツール単位の切り詰め処理はこの結果に手を付けない: `truncateToolOutput` は
 * `content.length <= threshold` なら早期 return する。ただしスケジューラの汎用の単一結果ゲートは
 * それより「前に」、`AGENT_TOOL_MAX_OUTPUT_CHARS` より低い上限で走るので、呼び出し側はこの本文に
 * `outputBudgetApplied` の印を付けて返す必要がある。さもないとそのゲートが全体を `<persisted-output>` の
 * スタブに置き換え、下で残した末尾がモデルに届かない。削った先頭部分には `transcriptPath`（トランスクリプト
 * ファイルのパス）から到達できるようにしておく。
 * 【補足】「incomplete」はサブエージェントが最大ターン数・タイムアウト・中断などで正常完了しなかった場合の結果。
 */
function composeIncompleteResult(
  reason: string,
  header: string,
  text: string,
  suffix: string,
  transcriptPath: string,
): { text: string; recoveryText: string } {
  const prefix = `${reason}\n\n${header}\n\n`;
  const marker = buildTranscriptMarker(transcriptPath);
  // `suffix` is producer-sized, not bounded: `formatExecutionCleanupFailure`
  // interpolates the child-process message verbatim. Left unbounded it pushes
  // the composition past the tool budget while the `outputBudgetApplied` mark
  // stands the generic persistence gate down, and the tail-keeping per-tool
  // pass then deletes the head — which is the reason line, the whole payload
  // of #13597. Bound it here, leaving the reason and the marker intact.
  // `suffix` の長さは生成側次第で上限が無い: `formatExecutionCleanupFailure` は子プロセスのメッセージを
  // そのまま埋め込む。上限なしだと、`outputBudgetApplied` の印で汎用の永続化ゲートが退いている間に
  // 全体がツール予算を超え、末尾保持のツール単位処理が先頭 — つまり #13597 の要である理由の行 — を削ってしまう。
  // ここで上限を設け、理由とマーカーは無傷で残す。
  const safeSuffix = truncateWorkflowText(
    suffix,
    AGENT_TOOL_MAX_OUTPUT_CHARS - prefix.length - marker.length,
  );
  if (!text) return { text: reason + safeSuffix, recoveryText: reason };
  const room = AGENT_TOOL_MAX_OUTPUT_CHARS - prefix.length - safeSuffix.length;
  if (text.length <= room)
    return { text: prefix + text + safeSuffix, recoveryText: reason };
  // The cut index is a length, not a content boundary, and the tail is the one
  // field this helper exists to hand over intact: snap it off a high surrogate
  // rather than starting it with an unpaired one.
  // 切り位置は長さに基づくもので内容の境界ではない。そして末尾こそこのヘルパーが無傷で渡すべき部分なので、
  // 対になっていないサロゲート（UTF-16 の上位サロゲート直後で切ると絵文字等が壊れる）から始まらないよう、
  // 上位サロゲートの直後なら 1 文字ずらす。
  const start = text.length - Math.max(0, room - marker.length);
  const before = text.charCodeAt(start - 1);
  const safeStart =
    start > 0 && before >= 0xd800 && before <= 0xdbff ? start + 1 : start;
  return {
    text: prefix + marker + text.slice(safeStart) + safeSuffix,
    recoveryText: prefix + marker,
  };
}

/**
 * The model-visible reason line for a foreground subagent that ended on
 * anything but GOAL (CANCELLED has its own branch at the call site).
 *
 * The background path wraps its result in a `<status>` XML envelope; the
 * foreground path has no envelope, so the terminate mode has to ride the
 * llmContent itself. Without it the parent model reads a truncated answer that
 * is indistinguishable from a short successful one and retries the same call
 * verbatim — for TIMEOUT and MAX_TURNS the only fix is a bigger budget, so the
 * line names the knob to raise (#13597). Wording follows `terminalDispatchError`
 * in agents/runtime/workflow-orchestrator.ts.
 *
 * `externalExecutor` suppresses the MAX_TURNS knob. An external agent's turn
 * cap belongs to the peer, and `subagent-manager.ts` refuses to launch one
 * whose definition sets `maxTurns` or `runConfig.max_turns` at all — so naming
 * that knob would turn a recoverable short run into an agent that cannot start.
 *
 * 日本語
 * GOAL（目標達成）以外で終了したフォアグラウンドのサブエージェントについて、モデルに見せる理由の行を作る
 * （CANCELLED は呼び出し箇所に専用の分岐がある）。
 *
 * バックグラウンド経路は結果を `<status>` の XML 封筒で包むが、フォアグラウンド経路には封筒が無いので、
 * 終了モードを llmContent 自体に載せる必要がある。それが無いと、親モデルは途中で切れた回答を短い成功回答と
 * 区別できず、同じ呼び出しをそのまま再試行してしまう — TIMEOUT と MAX_TURNS の唯一の解決策は予算を増やす
 * ことなので、この行は引き上げるべき設定項目を名指しする（#13597）。文言は
 * agents/runtime/workflow-orchestrator.ts の `terminalDispatchError` に合わせている。
 *
 * `externalExecutor` は MAX_TURNS の設定項目の案内を抑止する。外部エージェントのターン上限は相手側（peer）の
 * ものであり、`subagent-manager.ts` は定義に `maxTurns` や `runConfig.max_turns` が設定された外部エージェントの
 * 起動自体を拒否する — その項目を案内すると、回復可能な短い実行を起動不能なエージェントに変えてしまう。
 */
function subagentTerminalReason(
  terminateMode: AgentTerminateMode,
  lastError?: string,
  externalExecutor?: boolean,
): string {
  const head = `Subagent did not complete (terminate mode: ${terminateMode}).`;
  switch (terminateMode) {
    case AgentTerminateMode.TIMEOUT:
      return `${head} It ran out of time, so re-running the same call will time out again; raise the agent's \`runConfig.max_time_minutes\` instead.`;
    case AgentTerminateMode.MAX_TURNS:
      return externalExecutor
        ? `${head} It ran out of turns, so re-running the same call will stop at the same point; the peer owns that budget, so narrow the task instead.`
        : `${head} It ran out of turns, so re-running the same call will stop at the same point; raise the agent's \`maxTurns\` (or \`runConfig.max_turns\`) instead.`;
    default:
      return lastError ? `${head} ${lastError}` : head;
  }
}

/**
 * Map `AgentTerminateMode` + signal/error state to the span's status taxonomy.
 * Mirrors the foreground/background display logic: GOAL → success, CANCELLED
 * (or signal abort) → user-initiated stop, everything else → failure.
 *
 * 日本語
 * `AgentTerminateMode` とシグナル/エラーの状態を、スパン（テレメトリ）のステータス分類に対応付ける。
 * フォアグラウンド/バックグラウンドの表示ロジックと同じく、GOAL → 成功、CANCELLED（またはシグナルによる中断）
 * → ユーザー起点の停止、それ以外 → 失敗。
 */
function deriveSubagentOutcomeMetadata(opts: {
  terminateMode: AgentTerminateMode;
  signalAborted: boolean;
  resultSummaryPresent: boolean;
}): SubagentSpanMetadata {
  const { terminateMode, signalAborted, resultSummaryPresent } = opts;
  if (signalAborted || terminateMode === AgentTerminateMode.CANCELLED) {
    return {
      status: 'cancelled',
      terminateReason: signalAborted ? 'signal_aborted' : 'subagent_cancelled',
      resultSummaryPresent,
    };
  }
  // SHUTDOWN is a graceful arena/team-session-end, not a failure — group it
  // with cancellations so dashboards don't count it against subagent error
  // rate. Review wenshao @ #4410.
  // SHUTDOWN はアリーナ/チームセッション終了による正常な停止で失敗ではない — ダッシュボードが
  // サブエージェントのエラー率に数えないよう、取り消し側に分類する。（レビュー指摘 wenshao @ #4410）
  if (terminateMode === AgentTerminateMode.SHUTDOWN) {
    return {
      status: 'cancelled',
      terminateReason: 'subagent_shutdown',
      resultSummaryPresent,
    };
  }
  if (terminateMode === AgentTerminateMode.GOAL) {
    return { status: 'completed', resultSummaryPresent };
  }
  // Non-throwing failure paths (ERROR / MAX_TURNS / TIMEOUT) — populate
  // `error`/`errorType` so endSubagentSpan sets standard OTel exception
  // attributes instead of a generic `'subagent failed'` placeholder.
  // Otherwise dashboards relying on `exception.message`/`error.type` see
  // no signal for these (reachable) outcomes. wenshao @ #4410.
  // 例外を投げない失敗経路（ERROR / MAX_TURNS / TIMEOUT）— `error`/`errorType` を埋めておき、
  // endSubagentSpan が汎用の `'subagent failed'` ではなく標準の OTel 例外属性を設定するようにする。
  // さもないと `exception.message`/`error.type` に依存するダッシュボードには、これら（実際に起こりうる）
  // 結果が何も表れない。wenshao @ #4410。
  return {
    status: 'failed',
    terminateReason: String(terminateMode).toLowerCase(),
    error: `subagent terminated with mode: ${terminateMode}`,
    errorType: terminateMode,
    resultSummaryPresent,
  };
}

// 【補足】サブエージェント実行中に例外が投げられた場合の、スパン用メタデータを作る。
// 中断シグナル起因なら 'aborted'、それ以外は 'failed'。
function deriveSubagentExceptionMetadata(
  error: unknown,
  signalAborted: boolean,
): SubagentSpanMetadata {
  return {
    status: signalAborted ? 'aborted' : 'failed',
    error: error instanceof Error ? error.message : String(error),
    errorType:
      error instanceof Error ? error.constructor.name : 'NonErrorThrown',
    terminateReason: signalAborted ? 'signal_aborted' : 'exception',
    // Exception path always lacks a subagent-produced summary (we never got
    // through getFinalText()). Setting this explicitly keeps attribute
    // shape symmetric with the success-path derive so dashboards filtering
    // on result_summary_present don't silently exclude failed runs.
    // Review wenshao @ #4410.
    // 例外経路にはサブエージェントが作った要約が必ず無い（getFinalText() まで到達していない）。明示的に
    // 設定しておくことで、成功経路の derive と属性の形が揃い、result_summary_present で絞り込む
    // ダッシュボードが失敗した実行を黙って除外しないようにする。（レビュー指摘 wenshao @ #4410）
    resultSummaryPresent: false,
  };
}

// 【補足】agent ツールの 1 回分の実行を表すクラス。execute() が本体で、引数に応じて
// チームメイト起動 / フォーク / 通常サブエージェント（フォアグラウンド・バックグラウンド）/ 外部エグゼキューターへ
// 振り分ける。実行中は eventEmitter で受けたサブエージェントのイベントを UI 表示（AgentResultDisplay）に反映する。
class AgentToolInvocation extends BaseToolInvocation<AgentParams, ToolResult> {
  // 【補足】サブエージェント実行ループ（AgentHeadless）が発火するイベント（開始・ツール呼び出し・結果・終了等）を受け取る。
  readonly eventEmitter: AgentEventEmitter = new AgentEventEmitter();
  // 【補足】UI に表示中の状態と、サブエージェントのツール呼び出し一覧。updateDisplay() で更新する。
  private currentDisplay: AgentResultDisplay | null = null;
  private currentToolCalls: AgentResultDisplay['toolCalls'] = [];
  /**
   * Set while a top-level foreground run mirrors its inline prompts on its
   * registry entry: clears the record as soon as the user answers, since
   * the call's result arrives only once it has finished running.
   *
   * 日本語
   * トップレベルのフォアグラウンド実行が、インラインの確認プロンプトをレジストリのエントリにも
   * 映している間だけ設定される。呼び出しの結果は実行完了まで届かないので、ユーザーが答えた時点で
   * すぐにその記録を消すために使う。
   */
  private onInlineApprovalAnswered?: (callId: string) => void;
  // 【補足】callId: 親のツール呼び出し ID（setCallId で設定）。executionBackend: コンテナ実行時のみ 'container'。
  private callId?: string;
  private executionBackend?: 'container';

  constructor(
    private readonly config: Config,
    private readonly subagentManager: SubagentManager,
    params: AgentParams,
    private readonly forkProfile?: ForkProfile,
  ) {
    super(params);
  }

  // Background agents carry the tool-use id through to completion notifications.
  // バックグラウンドエージェントは、このツール使用 ID を完了通知まで持ち運ぶ。
  setCallId(callId: string): void {
    this.callId = callId;
  }

  /**
   * Updates the current display state and calls updateOutput if provided
   *
   * 日本語
   * 現在の表示状態を部分更新し、updateOutput が渡されていればそれを呼んで UI に反映する。
   * 【補足】`Partial<T>` は T の全プロパティを省略可能にした型（差分だけ渡せる）。
   */
  private updateDisplay(
    updates: Partial<AgentResultDisplay>,
    updateOutput?: (output: ToolResultDisplay) => void,
  ): void {
    if (!this.currentDisplay) return;

    this.currentDisplay = {
      ...this.currentDisplay,
      ...updates,
    };

    if (updateOutput) {
      updateOutput(this.currentDisplay);
    }
  }

  /**
   * Resolve a sub-agent's model selector (omitted / "inherit" / "fast" /
   * modelId / authType:modelId) against the current config. Shared by the
   * background and foreground reservation paths so the resolution and its
   * `buildModelIdContext` wiring live in exactly one place.
   *
   * 日本語
   * サブエージェントのモデル指定子（省略 / "inherit" / "fast" / modelId / authType:modelId）を現在の設定に
   * 照らして解決する。バックグラウンドとフォアグラウンドの枠（slot）予約経路で共有し、解決処理と
   * `buildModelIdContext` の配線を 1 か所にまとめる。
   */
  private resolveSubagentModel(modelSelector?: string) {
    return resolveModelId(modelSelector, buildModelIdContext(this.config));
  }

  /**
   * Human-readable "how many are ahead" phrase for a slot-wait display, shared
   * by the background and foreground wait messages so the two paths cannot
   * drift on the queue-count wording.
   *
   * 日本語
   * 枠（slot）待ちの表示に使う「前に何件待っているか」の人間向けの言い回し。バックグラウンドと
   * フォアグラウンドの待機メッセージで共有し、件数の文言が 2 つの経路でずれないようにする。
   * 【補足】同時実行数の上限があり、空き枠が出るまで起動を待たせる仕組みがある（background-tasks.ts）。
   */
  private formatSlotQueueText(count: number): string {
    return count === 0
      ? 'no agents ahead'
      : count === 1
        ? '1 already queued'
        : `${count} already queued`;
  }

  // 【補足】このエージェントが起動した Monitor（バックグラウンド監視）の通知を、エージェントへの外部入力キューに
  // 流し込むよう登録する。Monitor の状態変化時は wake で待機を解く。戻り値は解除関数で、呼ぶと
  // エージェント所有の実行中 Monitor を（通知なしで）取り消し、コールバック登録を外す。
  private registerOwnedMonitorNotifications(
    agentId: string,
    enqueue: (input: AgentExternalInput) => boolean,
    wake: () => void,
  ): () => void {
    const monitorRegistry = this.config.getMonitorRegistry();
    monitorRegistry.setAgentNotificationCallback(
      agentId,
      (_displayText, modelText) =>
        void enqueue({ kind: 'notification', text: modelText }),
    );
    monitorRegistry.setAgentLifecycleCallback(agentId, wake);

    return () => {
      monitorRegistry.cancelRunningForOwner(agentId, { notify: false });
      monitorRegistry.setAgentNotificationCallback(agentId, undefined);
      monitorRegistry.setAgentLifecycleCallback(agentId, undefined);
    };
  }

  /**
   * Sets up event listeners for real-time subagent progress updates
   *
   * 日本語
   * サブエージェントの進捗をリアルタイムに表示へ反映するためのイベントリスナーを設定する。
   * 【補足】購読するイベント: START / TOOL_CALL / TOOL_RESULT / FINISH / ERROR / USAGE_METADATA /
   * TOOL_WAITING_APPROVAL。非対話モード（preserveProtocolPayloads）では、プロトコル出力用に
   * ツール引数や応答パーツも表示データに保持する。captureWorkflowDetails が true なら使われたスキル名も集める。
   */
  private setupEventListeners(
    updateOutput?: (output: ToolResultDisplay) => void,
    captureWorkflowDetails = false,
    eventEmitter = this.eventEmitter,
  ): void {
    let pendingConfirmationCallId: string | undefined;
    const preserveProtocolPayloads = !this.config.isInteractive();

    eventEmitter.on(AgentEventType.START, () => {
      this.updateDisplay({ status: 'running' }, updateOutput);
    });

    eventEmitter.on(AgentEventType.TOOL_CALL, (...args: unknown[]) => {
      const event = args[0] as AgentToolCallEvent;
      const skill =
        event.name.toLowerCase() === 'skill' ? event.args['skill'] : undefined;
      const newToolCall = {
        callId: event.callId,
        name: event.name,
        status: 'executing' as const,
        ...(preserveProtocolPayloads ? { args: event.args } : {}),
        description: event.description,
      };
      this.currentToolCalls!.push(newToolCall);

      this.updateDisplay(
        {
          toolCalls: [...this.currentToolCalls!],
          ...(captureWorkflowDetails &&
          typeof skill === 'string' &&
          skill.trim()
            ? {
                skills: [
                  ...new Set([
                    ...(this.currentDisplay?.skills ?? []),
                    skill.trim(),
                  ]),
                ],
              }
            : {}),
        },
        updateOutput,
      );
    });

    eventEmitter.on(AgentEventType.TOOL_RESULT, (...args: unknown[]) => {
      const event = args[0] as AgentToolResultEvent;
      const toolCallIndex = this.currentToolCalls!.findIndex(
        (call) => call.callId === event.callId,
      );
      if (toolCallIndex >= 0) {
        this.currentToolCalls![toolCallIndex] = {
          ...this.currentToolCalls![toolCallIndex],
          status: event.success ? 'success' : 'failed',
          error: event.error,
          ...(preserveProtocolPayloads && event.responseParts !== undefined
            ? { responseParts: event.responseParts }
            : {}),
          ...(shellResultText(event.resultDisplay) !== undefined
            ? { resultDisplay: shellResultText(event.resultDisplay)! }
            : {}),
          ...(preserveProtocolPayloads && event.boundaryArtifact
            ? { boundaryArtifact: event.boundaryArtifact }
            : {}),
        };

        // When a tool result arrives for the tool that had a pending
        // confirmation, clear the stale prompt. This handles the case where
        // the IDE diff-tab accept resolved the tool via CoreToolScheduler's
        // IDE confirmation handler, which bypasses the UI's onConfirm wrapper.
        // 確認待ちだったツールの結果が届いたら、古くなった確認プロンプトを消す。これは IDE の差分タブで
        // 承認した場合など、CoreToolScheduler の IDE 確認ハンドラがツールを解決し、UI の onConfirm ラッパーを
        // 経由しないケースへの対処。
        const clearPending =
          pendingConfirmationCallId === event.callId
            ? { pendingConfirmation: undefined }
            : {};
        if (pendingConfirmationCallId === event.callId) {
          pendingConfirmationCallId = undefined;
        }

        this.updateDisplay(
          {
            toolCalls: [...this.currentToolCalls!],
            ...clearPending,
          },
          updateOutput,
        );
      }
    });

    eventEmitter.on(AgentEventType.FINISH, (...args: unknown[]) => {
      const event = args[0] as AgentFinishEvent;
      this.updateDisplay(
        {
          status: event.terminateReason === 'GOAL' ? 'completed' : 'failed',
          terminateReason: event.terminateReason,
        },
        updateOutput,
      );
    });

    eventEmitter.on(AgentEventType.ERROR, (...args: unknown[]) => {
      const event = args[0] as AgentErrorEvent;
      this.updateDisplay(
        {
          status: 'failed',
          terminateReason: event.error,
        },
        updateOutput,
      );
    });

    // Track real-time token consumption from subagent API calls.
    // Each USAGE_METADATA event carries per-round usage, so we accumulate
    // output tokens across rounds.  We use candidatesTokenCount (output-only)
    // to stay consistent with the main stream's chars/4 output-token estimate.
    // サブエージェントの API 呼び出しによるトークン消費をリアルタイムに追跡する。各 USAGE_METADATA
    // イベントはラウンドごとの使用量を持つので、出力トークンをラウンドをまたいで累積する。メインストリームの
    // 「文字数/4」による出力トークン推定と整合させるため、candidatesTokenCount（出力のみ）を使う。
    let accumulatedOutputTokens = 0;
    eventEmitter.on(AgentEventType.USAGE_METADATA, (...args: unknown[]) => {
      const event = args[0] as AgentUsageEvent;
      const outputTokens = event.usage?.candidatesTokenCount ?? 0;
      if (outputTokens > 0) {
        accumulatedOutputTokens += outputTokens;
        this.updateDisplay(
          { tokenCount: accumulatedOutputTokens },
          updateOutput,
        );
      }
    });

    // Indicate when a tool call is waiting for approval
    // ツール呼び出しが承認待ちであることを表示に示す
    eventEmitter.on(
      AgentEventType.TOOL_WAITING_APPROVAL,
      (...args: unknown[]) => {
        const event = args[0] as AgentApprovalRequestEvent;
        const idx = this.currentToolCalls!.findIndex(
          (c) => c.callId === event.callId,
        );
        if (idx >= 0) {
          this.currentToolCalls![idx] = {
            ...this.currentToolCalls![idx],
            status: 'awaiting_approval',
          };
        } else {
          this.currentToolCalls!.push({
            callId: event.callId,
            name: event.name,
            status: 'awaiting_approval',
            description: event.description,
          });
        }

        // Bridge scheduler confirmation details to UI inline prompt
        // スケジューラの確認内容を UI のインライン確認プロンプトへ橋渡しする
        // 【補足】onConfirm をラップし、ユーザーの回答時に表示を即時更新してから元の onConfirm に回答を渡す。
        pendingConfirmationCallId = event.callId;
        const details: ToolCallConfirmationDetails = {
          ...(event.confirmationDetails as Omit<
            ToolCallConfirmationDetails,
            'onConfirm'
          >),
          onConfirm: async (
            outcome: ToolConfirmationOutcome,
            payload?: ToolConfirmationPayload,
          ) => {
            // Clear the inline prompt immediately
            // and optimistically mark the tool as executing for proceed outcomes.
            // インライン確認プロンプトをすぐに消し、承認系の回答なら楽観的にツールを「実行中」にする。
            pendingConfirmationCallId = undefined;
            this.onInlineApprovalAnswered?.(event.callId);
            const proceedOutcomes = new Set<ToolConfirmationOutcome>([
              ToolConfirmationOutcome.ProceedOnce,
              ToolConfirmationOutcome.ProceedAlways,
              ToolConfirmationOutcome.ProceedAlwaysServer,
              ToolConfirmationOutcome.ProceedAlwaysTool,
              ToolConfirmationOutcome.ProceedAlwaysProject,
              ToolConfirmationOutcome.ProceedAlwaysUser,
            ]);

            if (proceedOutcomes.has(outcome)) {
              const idx2 = this.currentToolCalls!.findIndex(
                (c) => c.callId === event.callId,
              );
              if (idx2 >= 0) {
                this.currentToolCalls![idx2] = {
                  ...this.currentToolCalls![idx2],
                  status: 'executing',
                };
              }
              this.updateDisplay(
                {
                  toolCalls: [...this.currentToolCalls!],
                  pendingConfirmation: undefined,
                },
                updateOutput,
              );
            } else {
              this.updateDisplay(
                { pendingConfirmation: undefined },
                updateOutput,
              );
            }

            // 【補足】サブエージェント側のスケジューラへ回答を返し、待機中のツール呼び出しを再開させる。
            await event.respond(outcome, payload);
          },
        } as ToolCallConfirmationDetails;

        this.updateDisplay(
          {
            toolCalls: [...this.currentToolCalls!],
            pendingConfirmation: details,
          },
          updateOutput,
        );
      },
    );
  }

  getDescription(): string {
    return this.params.description;
  }

  /**
   * Launching a sub-agent hands off control to a new instance with its
   * own tool access. In AUTO mode the classifier needs to inspect the
   * prompt before the spawn happens — but the scheduler short-circuits
   * at L4 when `finalPermission === 'allow'`, so the L3 default must be
   * `'ask'` or the classifier projection added in this PR would never
   * be reached.
   *
   * 日本語
   * サブエージェントの起動は、独自のツールアクセス権を持つ新しいインスタンスに制御を渡すことになる。
   * AUTO モードでは起動前に分類器がプロンプトを検査する必要があるが、スケジューラは
   * `finalPermission === 'allow'` のとき L4 で判定を打ち切るため、L3 の既定値は `'ask'` でなければならない。
   * そうでないと、この PR で追加した分類器への受け渡しに到達しない。
   * 【補足】L3/L4 は権限判定パイプラインの段階を指す【推測】（L3: ツール既定の権限、L4: 最終判定）。
   */
  override async getDefaultPermission(): Promise<PermissionDecision> {
    return 'ask';
  }

  /**
   * Creates a fork subagent that inherits the parent's conversation context
   * and cache-safe generation params.
   *
   * 日本語
   * 親の会話コンテキストと、キャッシュを壊さない生成パラメータを引き継いだフォークのサブエージェントを作成する。
   * 【補足】処理の流れ:
   *   1. 親の生成設定（systemInstruction とツール宣言）を取得し、親のツール名一覧を抽出
   *   2. 親の disallowedTools・設定済み許可リスト・fork_tools / fork_profile から「実行を許すツール」を計算
   *      （モデルに見えるツール宣言は親と同じまま。プロンプトキャッシュを共有するため）
   *   3. fork_turns に従って親の会話履歴を切り出す
   *   4. 履歴の最後が model になるよう初期メッセージとタスクプロンプトを組み立てる
   *   5. AgentHeadless.create() で実行可能なサブエージェントを作る
   * 呼び出し元はこのクラスの execute() のフォーク分岐。
   */
  private async createForkSubagent(
    agentConfig: Config,
    eventEmitter: AgentEventEmitter = this.eventEmitter,
    subagentId?: string,
    parentRequest?: DispatchedLlmRequest,
  ): Promise<{
    subagent: SubagentExecutor;
    initialMessages?: Content[];
    taskPrompt: string;
    toolConfig: ToolConfig;
  }> {
    const llmClient = this.config.getLlmClient();
    const parentChat = llmClient?.getChat();
    const generationConfig =
      parentRequest?.generationConfig ??
      parentChat?.getDispatchedGenerationConfig?.() ??
      parentChat?.getGenerationConfig();
    const parentToolNames = generationConfig?.systemInstruction
      ? extractParentToolNames(generationConfig)
      : [];
    registerForkDisplayImageForCache(agentConfig, parentToolNames);
    // A fork inherits the parent's tool surface, so the parent agent's own
    // disallowedTools blocklist must survive one level down: the union with
    // the live registry — or an explicit fork_tools request — would
    // otherwise re-admit a tool prepareTools removed from the parent's
    // declarations (e.g. `{ tools: ['*'], disallowedTools: ['mcp__slack']
    // }`), and the bridge decouples execution from declaration. The
    // blocklist is applied to the computed allowlist below and also handed
    // to the fork's toolConfig, whose invocation-level re-check enforces it
    // against wildcard fork_tools patterns a name filter cannot see (R24-1).
    // フォークは親のツール群を引き継ぐので、親エージェント自身の disallowedTools（禁止リスト）も 1 階層下まで
    // 生き残らなければならない。さもないと、実行中レジストリとの和集合 — あるいは明示的な fork_tools 要求 — が、
    // prepareTools が親の宣言から取り除いたツール（例: `{ tools: ['*'], disallowedTools: ['mcp__slack'] }`）を
    // 再び許可してしまい、しかもブリッジは実行と宣言を切り離している。禁止リストは下で計算する許可リストに
    // 適用するだけでなく、フォークの toolConfig にも渡し、呼び出し単位の再チェックによって、名前フィルタでは
    // 見抜けないワイルドカードの fork_tools パターンに対しても強制する（R24-1）。
    const parentDisallowedTools = getCurrentAgentDisallowedTools();
    const parentConfiguredToolAllowlist =
      getCurrentAgentConfiguredToolAllowlist();
    const keepOffParentBlocklist = (toolName: string): boolean =>
      !matchesAgentToolBlocklist(
        parentDisallowedTools,
        toolName,
        agentConfig.getToolRegistry().getPermissionAliases?.(toolName),
        agentConfig.getToolRegistry().getMcpToolIdentity?.(toolName),
      );
    const defaultExecutionToolNames = buildInheritedForkExecutionToolNames(
      parentToolNames,
      agentConfig.getToolRegistry().getAllToolNames(),
      parentConfiguredToolAllowlist,
    ).filter(keepOffParentBlocklist);
    const forkTurns = normalizeForkTurns(this.params.fork_turns);
    // 【補足】フォークが要求した実行ツール（プロファイル優先、なければ fork_tools 引数）。undefined は「制限なし」。
    const requestedTools = this.forkProfile?.tools ?? this.params.fork_tools;
    // 【補足】ツール名が要求リストに該当するか。MCP ツール（mcp__<server>__<tool>）は
    // `mcp__*`、`mcp__<server>`、完全名、`mcp__<server>__<prefix>*` の各パターンで照合する。
    const isRequestedByFork = (toolName: string): boolean => {
      if (requestedTools === undefined) return true;
      if (requestedTools.includes(toolName)) return true;
      if (!toolName.startsWith('mcp__')) return false;

      const registeredTool = agentConfig.getToolRegistry().getTool(toolName) as
        | { serverName?: unknown; serverToolName?: unknown }
        | undefined;
      if (
        typeof registeredTool?.serverName !== 'string' ||
        typeof registeredTool.serverToolName !== 'string'
      ) {
        return requestedTools.includes('mcp__*');
      }

      const serverName = registeredTool.serverName;
      const serverToolName = registeredTool.serverToolName;
      const serverPattern = `mcp__${serverName}`;
      const rawToolName = `${serverPattern}__${serverToolName}`;
      return requestedTools.some((pattern) => {
        if (
          pattern === 'mcp__*' ||
          pattern === serverPattern ||
          pattern === rawToolName
        ) {
          return true;
        }
        const toolPatternPrefix = `${serverPattern}__`;
        return (
          pattern.startsWith(toolPatternPrefix) &&
          pattern.endsWith('*') &&
          serverToolName.startsWith(pattern.slice(toolPatternPrefix.length, -1))
        );
      });
    };
    // 【補足】親の制約内に収まる実行許可リストを作る。親に設定済みの許可リストが無ければ共通ヘルパーに任せ、
    // あれば ask_user_question・サブエージェント除外ツール・親の禁止ツールを除いたうえで、要求されたもの
    // （と、要求が空でない場合のツール検索ブリッジ用ツール）だけを残す。
    const buildParentBoundExecutionAllowlist = (
      fallbackTools: readonly string[],
    ): string[] => {
      if (parentConfiguredToolAllowlist === undefined) {
        return buildForkExecutionAllowlist(
          requestedTools,
          fallbackTools,
          parentToolNames,
        ).filter(keepOffParentBlocklist);
      }
      return fallbackTools.filter(
        (toolName) =>
          toolName !== ToolNames.ASK_USER_QUESTION &&
          !EXCLUDED_TOOLS_FOR_SUBAGENTS.has(toolName) &&
          keepOffParentBlocklist(toolName) &&
          (isRequestedByFork(toolName) ||
            (requestedTools !== undefined &&
              requestedTools.length > 0 &&
              (toolName === ToolNames.TOOL_SEARCH ||
                toolName === ToolNames.TOOL_CALL) &&
              parentToolNames.includes(toolName))),
      );
    };
    const requestedExecutionAllowedTools =
      requestedTools === undefined
        ? undefined
        : resolveForkExecutionAllowedTools(
            parentToolNames,
            buildParentBoundExecutionAllowlist(defaultExecutionToolNames),
          );
    const profilePromptHint = this.forkProfile?.promptHint;
    let rawHistory: Content[] = [];
    if (llmClient) {
      // The `all` and numeric paths curate history differently on purpose.
      // `all` takes curated history directly. The numeric path reads
      // *uncurated* history so the startup context can be sliced off on its own
      // (getStartupContextLength) before curation coalesces it with the first
      // real user turn; the startup prefix is then reattached to the bounded
      // window from getHistoryForForkWindow (which curates *after* stripping
      // startup). Sharing the curated `all` source here would drop the startup
      // reminder into the first turn and break bounded selection.
      // `all` と数値指定の経路は、意図的に履歴の整形（curate）の仕方を変えている。`all` は整形済み履歴を
      // そのまま使う。数値指定の経路は「未整形」の履歴を読み、整形によって起動時コンテキストが最初の本物の
      // ユーザーターンと結合される前に、起動時コンテキストだけを（getStartupContextLength で）切り出す。
      // その後、起動時の先頭部分を getHistoryForForkWindow（起動部分を除いた「後で」整形する）が返す
      // 範囲限定の履歴に付け直す。ここで整形済みの `all` 用ソースを共用すると、起動時リマインダーが最初の
      // ターンに入り込み、範囲限定の選択が壊れてしまう。
      if (forkTurns === 'all') {
        rawHistory = selectForkHistory(
          llmClient.getHistoryShallow?.(true) ?? llmClient.getHistory(true),
          forkTurns,
        );
      } else {
        const comprehensiveHistory =
          llmClient.getHistoryShallow?.() ?? llmClient.getHistory();
        const startupContext = comprehensiveHistory.slice(
          0,
          getStartupContextLength(comprehensiveHistory),
        );
        rawHistory = [
          ...structuredClone(startupContext),
          ...selectForkHistory(
            // Fallback uses *uncurated* history, not getHistory(true). Curation
            // (extractCuratedHistory) coalesces the leading startup reminder
            // into the first real user turn, so getStartupContextLength can no
            // longer detect it as a pure prefix — selectForkHistory would then
            // leave the startup text embedded in the first turn while the
            // startupContext above prepends it again, duplicating startup.
            // Uncurated history keeps the startup reminder as its own pure
            // entry, which selectForkHistory strips cleanly.
            // フォールバックは getHistory(true) ではなく「未整形」の履歴を使う。整形（extractCuratedHistory）は
            // 先頭の起動時リマインダーを最初の本物のユーザーターンに結合するので、getStartupContextLength が
            // それを純粋な先頭部分として検出できなくなる — すると selectForkHistory は起動テキストを最初のターンに
            // 埋め込んだまま残し、上の startupContext がさらに先頭に付けるため起動部分が重複する。
            // 未整形の履歴なら起動時リマインダーは独立した純粋なエントリのままなので、selectForkHistory がきれいに除去できる。
            llmClient.getHistoryForForkWindow?.() ?? llmClient.getHistory(),
            forkTurns,
          ),
        ];
      }
    }

    // Build the history that will seed the fork's chat. Must end with a
    // model message so agent-headless can send the task_prompt as a user
    // message without creating consecutive user messages.
    // フォークのチャットの種となる履歴を作る。agent-headless が task_prompt を user メッセージとして送っても
    // user メッセージが連続しないよう、履歴は model メッセージで終わらなければならない。
    // 【補足】LLM API は user / model が交互に並ぶことを要求するため、この調整が必要。
    let initialMessages: Content[] | undefined;
    let taskPrompt: string | undefined;
    if (rawHistory.length > 0) {
      const lastMessage = rawHistory[rawHistory.length - 1];
      if (lastMessage.role === 'model') {
        const forkedMessages = buildForkedMessages(
          this.params.prompt,
          lastMessage,
          requestedExecutionAllowedTools,
          profilePromptHint,
        );
        if (forkedMessages.length > 0) {
          // Model had function calls: append tool responses + directive,
          // then a model ack so history ends with model.
          // モデルが関数呼び出しをしていた場合: ツール応答と指示を追加し、さらに model の了解応答を付けて
          // 履歴が model で終わるようにする。
          // 【補足】最後の model メッセージはこの agent ツール呼び出し自身を含むため、未応答の関数呼び出しに
          // プレースホルダー応答（FORK_PLACEHOLDER_RESULT）を埋める必要がある（buildForkedMessages の役目）。
          initialMessages = [
            ...rawHistory.slice(0, -1),
            ...forkedMessages,
            {
              role: 'model' as const,
              parts: [{ text: 'Understood. Executing directive now.' }],
            },
          ];
          // task_prompt is a trigger to start execution
          // task_prompt は実行開始のきっかけに過ぎない
          taskPrompt = 'Begin.';
        } else {
          // Model had no function calls: history ends with model,
          // directive goes via task_prompt.
          // モデルが関数呼び出しをしていなかった場合: 履歴は model で終わっているので、指示は task_prompt で渡す。
          initialMessages = [...rawHistory];
        }
      } else {
        // History ends with user (unusual) — drop the trailing user
        // message to avoid consecutive user messages when agent-headless
        // sends the task_prompt.
        // 履歴が user で終わっている（珍しい）場合 — agent-headless が task_prompt を送ったときに user
        // メッセージが連続しないよう、末尾の user メッセージを落とす。
        initialMessages = rawHistory.slice(0, -1);
      }
    }

    // Default: directive with fork boilerplate as task_prompt
    // 既定: フォーク用の定型文を付けた指示を task_prompt にする
    if (!taskPrompt) {
      taskPrompt = buildChildMessage(
        this.params.prompt,
        requestedExecutionAllowedTools,
        profilePromptHint,
      );
    }

    // Read the parent's live generationConfig (systemInstruction + tool
    // declarations) so the fork's API requests share the parent's exact
    // cache prefix for DashScope prompt caching. When the client isn't
    // available (first turn edge case), fall back to the fork agent's own
    // system prompt and wildcard tools.
    // 親の現在の generationConfig（systemInstruction とツール宣言）を読み、フォークの API リクエストが
    // DashScope のプロンプトキャッシュで親と全く同じキャッシュ先頭部分（prefix）を共有できるようにする。
    // クライアントが使えない場合（最初のターンの境界ケース）は、フォークエージェント自身のシステムプロンプトと
    // ワイルドカードのツール指定にフォールバックする。
    let promptConfig: PromptConfig;
    let toolConfig: ToolConfig;

    if (generationConfig?.systemInstruction) {
      // Keep the parent's current allowlist, but pass names rather than inline
      // schemas so AgentCore resolves every declaration through the fork's
      // current ToolRegistry. This preserves the parent's tool surface and
      // cache prefix when schemas are unchanged without letting a persisted or
      // stale declaration bypass the live registry.
      // 親の現在の許可リストは維持するが、スキーマを直接埋め込まず名前で渡し、AgentCore がすべての宣言を
      // フォークの現在の ToolRegistry 経由で解決するようにする。これによりスキーマが変わっていなければ
      // 親のツール群とキャッシュ先頭部分が保たれ、かつ永続化された/古い宣言が実行中のレジストリを迂回することもない。
      promptConfig = {
        renderedSystemPrompt: generationConfig.systemInstruction as
          | string
          | Content,
        initialMessages,
      };
      toolConfig = {
        tools: parentToolNames.length > 0 ? parentToolNames : ['*'],
        executionAllowedTools: resolveForkExecutionAllowedTools(
          parentToolNames,
          buildParentBoundExecutionAllowlist(defaultExecutionToolNames),
        ),
        ...(parentDisallowedTools?.length
          ? { disallowedTools: [...parentDisallowedTools] }
          : {}),
      };
    } else {
      promptConfig = {
        systemPrompt: FORK_AGENT.systemPrompt,
        initialMessages,
      };
      toolConfig = {
        tools: ['*'],
        executionAllowedTools: resolveForkExecutionAllowedTools(
          parentToolNames,
          buildParentBoundExecutionAllowlist(defaultExecutionToolNames),
        ),
        ...(parentDisallowedTools?.length
          ? { disallowedTools: [...parentDisallowedTools] }
          : {}),
      };
    }

    const subagent = await AgentHeadless.create(
      FORK_AGENT.name,
      agentConfig,
      promptConfig,
      parentRequest ? { model: parentRequest.model } : {},
      { max_turns: FORK_DEFAULT_MAX_TURNS },
      toolConfig,
      eventEmitter,
      undefined,
      parentRequest?.runtimeView,
      this.params.description,
      subagentId,
    );

    return { subagent, initialMessages, taskPrompt, toolConfig };
  }

  // Runs the SubagentStop hook after execution. On a blocking decision, feeds
  // the reason back and re-executes until the configured cap prevents a
  // misconfigured hook from looping forever.
  // 実行後に SubagentStop フックを走らせる。フックがブロック（継続要求）を返したら、その理由を
  // サブエージェントに渡して再実行し、設定された上限回数に達するまで繰り返す（設定ミスのフックが
  // 無限ループしないための上限）。
  // 【補足】戻り値は、上限到達や継続不可などで親に伝えるべき警告文（無ければ undefined）。
  // コンテナ実行時はホストのフックを使わないので何もしない。
  private async runSubagentStopHookLoop(
    subagent: SubagentExecutor,
    opts: {
      agentId: string;
      agentType: string;
      transcriptPath?: string;
      resolvedMode: PermissionMode;
      signal?: AbortSignal;
    },
  ): Promise<string | undefined> {
    const { agentId, agentType, transcriptPath, resolvedMode, signal } = opts;
    const hookSystem =
      this.executionBackend === 'container'
        ? undefined
        : this.config.getHookSystem();
    if (!hookSystem) return undefined;

    const effectiveTranscriptPath =
      transcriptPath ?? this.config.getTranscriptPath();
    let stopHookActive = false;
    const maxIterations = this.config.getStopHookBlockingCap();

    for (let i = 0; i < maxIterations; i++) {
      try {
        const stopHookOutput = await hookSystem.fireSubagentStopEvent(
          agentId,
          agentType,
          effectiveTranscriptPath,
          subagent.getFinalText(),
          stopHookActive,
          resolvedMode,
          signal,
        );

        const typedStopOutput = stopHookOutput as StopHookOutput | undefined;
        const continuation = typedStopOutput?.getContinuationReason();

        if (
          continuation === undefined ||
          subagent.getTerminateMode() === AgentTerminateMode.HOOK_STOPPED
        ) {
          return undefined;
        }

        if (subagent.continuationBlockedReason) {
          return `SubagentStop requested continuation: ${subagent.continuationBlockedReason}`;
        }

        stopHookActive = true;
        const currentIterationCount = i + 1;
        if (currentIterationCount >= maxIterations) {
          const warning = formatStopHookBlockingCapWarning(
            'SubagentStop',
            maxIterations,
          );
          debugLogger.warn(`[Agent] ${warning}`);
          return warning;
        }

        const continueContext = new ContextState();
        continueContext.set('task_prompt', continuation);
        continueContext.set('hook_context', '');
        await subagent.execute(continueContext, signal, {
          resetStats: false,
        });

        if (signal?.aborted) return undefined;
      } catch (hookError) {
        debugLogger.warn(
          `[Agent] SubagentStop hook failed, allowing stop: ${hookError}`,
        );
        return undefined;
      }
    }

    return undefined;
  }

  /**
   * Wrap a subagent body in `qwen-code.subagent` span lifecycle.
   *
   * Single entry point for the 3 invocation paths (foreground named, fork,
   * background). Captures the invoker span context (for fork/background's
   * `Link`), reads parent agent id + depth from the AgentContext ALS, opens
   * the span with appropriate parent strategy, runs `body` inside
   * `runInSubagentSpanContext` so child LLM/tool/hook spans correctly
   * inherit the subagent's traceId, then closes the span with the right
   * status taxonomy.
   *
   * The span's lifecycle is **decoupled from this method's return** — for
   * fire-and-forget paths (fork, background), the caller `void`s the
   * returned promise; the span only closes when the body actually finishes
   * (or the 4h TTL safety net fires). See `telemetry-subagent-spans-design.md`.
   *
   * **Rejection-handling contract for void'd callers:** the body is expected
   * to never reject — both `runSubagentWithHooks` and `bgBody` have their
   * own try/catch and publish outcomes via `recordOutcome`. This wrapper's
   * own `catch` is a defensive fallback for synchronous setup throws.
   * Callers using `void` must NOT remove the body's try/catch under the
   * assumption that this wrapper covers it: a rejection escaping the
   * `void` boundary becomes an unhandled-promise event (terminates the
   * process on Node ≥ 15 in default mode). If a new void'd call site is
   * added, wrap it in `.catch(...)` defensively. wenshao @ #4410.
   *
   * #3731 Phase 3.
   *
   * 日本語
   * サブエージェントの本体処理を `qwen-code.subagent` スパンのライフサイクルで包む。
   *
   * 3 つの起動経路（フォアグラウンドの名前付き、フォーク、バックグラウンド）の単一の入口。呼び出し元の
   * スパンコンテキストを捕捉し（フォーク/バックグラウンドの `Link` 用）、AgentContext の ALS
   * （AsyncLocalStorage: 非同期処理をまたいで値を引き回す仕組み。Java の ThreadLocal に近い）から親エージェント ID と
   * 深さを読み、適切な親付け方針でスパンを開始する。`body` は `runInSubagentSpanContext` 内で実行するので、
   * 子の LLM/ツール/フックのスパンはサブエージェントの traceId を正しく継承する。最後に正しいステータス分類でスパンを閉じる。
   *
   * スパンのライフサイクルは **このメソッドの戻りとは切り離されている** — 投げっぱなし（fire-and-forget）の経路
   * （フォーク、バックグラウンド）では呼び出し側が返された Promise を `void` するので、スパンは本体が実際に
   * 終わったとき（または 4 時間の TTL 安全網が発火したとき）にだけ閉じる。`telemetry-subagent-spans-design.md` を参照。
   *
   * **void する呼び出し側の reject 処理の約束:** 本体は決して reject しない前提 — `runSubagentWithHooks` も
   * `bgBody` も独自の try/catch を持ち、`recordOutcome` で結果を公開する。このラッパー自身の `catch` は
   * 同期的なセットアップ時の例外に対する防御的なフォールバックに過ぎない。`void` を使う呼び出し側は、
   * このラッパーが面倒を見るだろうと考えて本体の try/catch を外してはならない: `void` の境界から漏れた
   * reject は未処理 Promise イベントになる（Node ≥ 15 の既定ではプロセスが終了する）。新たに void する
   * 呼び出し箇所を追加する場合は、防御的に `.catch(...)` で包むこと。wenshao @ #4410。
   *
   * #3731 フェーズ 3。
   */
  private async runWithSubagentSpan<T>(
    spec: {
      agentId: string;
      subagentName: string;
      agentDescription?: string;
      invocationKind: SubagentInvocationKind;
      isBuiltIn: boolean;
      modelOverride?: string;
    },
    signal: AbortSignal | undefined,
    body: (recordOutcome: SubagentOutcomeSink) => Promise<T>,
  ): Promise<T> {
    const invokerSpanContext =
      spec.invocationKind === 'foreground'
        ? undefined
        : trace.getSpan(otelContext.active())?.spanContext();
    // Capture parent identity BEFORE we enter the child's runWithAgentContext
    // frame inside `body` — childLaunchDepth() reads the invoker's frame, not
    // the child's. Review wenshao @ #4410.
    // `body` 内で子の runWithAgentContext フレームに入る「前に」親の身元を捕捉する — childLaunchDepth() は
    // 子ではなく呼び出し元のフレームを読むため。（レビュー指摘 wenshao @ #4410）
    const parentAgentId = getCurrentAgentId();
    const span = startSubagentSpan({
      ...spec,
      parentAgentId: parentAgentId ?? undefined,
      depth: childLaunchDepth(),
      invokingRequestId: this.callId,
      sessionId: this.config.getSessionId(),
      invokerSpanContext,
    });

    // The body catches its own errors (runSubagentWithHooks / bgBody both
    // swallow exceptions internally, mapping them to display state /
    // registry calls), so this wrapper's `catch` is unreachable for the
    // happy-flow lifecycle. To still surface real terminal state on the
    // span, body opts in by calling `recordOutcome(metadata)` before it
    // resolves. If the body forgets, the wrapper does NOT default to
    // `completed`: the `finally` below defaults to `failed` plus a
    // `wiring_bug_record_outcome_not_called` terminateReason sentinel, so
    // the wiring bug surfaces proactively in dashboards instead of being
    // silently masked as a success.
    // The throw-derived fallbacks below only fire if the body somehow
    // rejects (synchronous setup throw or a bug).
    // 本体は自分のエラーを捕捉する（runSubagentWithHooks / bgBody はどちらも内部で例外を握りつぶし、
    // 表示状態やレジストリ呼び出しに変換する）ので、正常系のライフサイクルではこのラッパーの `catch` には
    // 到達しない。それでもスパンに本当の最終状態を出すため、本体は resolve する前に `recordOutcome(metadata)` を
    // 呼ぶことで参加する。本体が呼び忘れた場合、ラッパーは `completed` を既定値にしない: 下の `finally` が
    // `failed` と `wiring_bug_record_outcome_not_called` という terminateReason の目印を既定にするので、
    // 配線の不具合が成功として黙って隠されず、ダッシュボードで能動的に表面化する。
    // 下の例外由来のフォールバックは、本体が何らかの理由で reject した場合（同期的なセットアップ例外やバグ）だけ働く。
    let recordedMetadata: SubagentSpanMetadata | undefined;
    // First-write-wins. The previous review noticed runSubagentWithHooks
    // and bgBody can call this twice (success path + inner catch chains),
    // and last-write would silently turn a real `completed` into the
    // catch's `failed` when an UpdateDisplay throws mid-success. Pinning
    // the first call protects the publish-first ordering. Review wenshao
    // @ #4410.
    // 最初の書き込みが勝つ。以前のレビューで、runSubagentWithHooks と bgBody がこれを 2 回呼びうる
    // （成功経路 + 内側の catch 連鎖）ことが指摘され、最後の書き込みを採用すると、成功途中で UpdateDisplay が
    // 例外を投げたときに本当の `completed` が catch の `failed` に黙って置き換わってしまう。最初の呼び出しを
    // 固定することで「先に公開する」順序を守る。（レビュー指摘 wenshao @ #4410）
    const recordOutcome: SubagentOutcomeSink = (m) => {
      recordedMetadata ??= m;
    };
    try {
      return await runInSubagentSpanContext(span, () => body(recordOutcome));
    } catch (error) {
      // ??= so a body that already published its real terminal state
      // (e.g. recordOutcome('completed')) is not clobbered by a late
      // cleanup throw — a downstream `restoreParentPM()` failure should
      // not retroactively turn a successful subagent run into a failure.
      // Review wenshao @ #4410.
      // `??=` を使うので、本体がすでに本当の最終状態を公開済み（例: recordOutcome('completed')）なら、
      // 後から起きた後片付けの例外で上書きされない — 下流の `restoreParentPM()` の失敗が、成功した
      // サブエージェント実行を遡って失敗扱いにすべきではない。（レビュー指摘 wenshao @ #4410）
      recordedMetadata ??= deriveSubagentExceptionMetadata(
        error,
        signal?.aborted ?? false,
      );
      throw error;
    } finally {
      // No `recordOutcome` call AND no throw → body resolved normally
      // without opting in. Default to FAILED (not completed) so a
      // future wiring bug surfaces proactively in dashboards instead
      // of silently masking every failure as a success. Production
      // logs alone don't catch this (debug-level), but a real
      // `status=failed` will. Review wenshao @ #4410.
      // `recordOutcome` の呼び出しも例外も無い → 本体が参加せずに正常終了した。将来の配線バグが、すべての失敗を
      // 成功として黙って隠すのではなくダッシュボードで能動的に表面化するよう、既定は（completed ではなく）FAILED にする。
      // 本番ログだけではこれを捉えられない（debug レベル）が、実際の `status=failed` なら捉えられる。
      // （レビュー指摘 wenshao @ #4410）
      if (!recordedMetadata) {
        debugLogger.warn(
          `runWithSubagentSpan: body did not call recordOutcome for ${spec.subagentName}/${spec.agentId} — defaulting span status to failed (wiring bug)`,
        );
      }
      endSubagentSpan(
        span,
        recordedMetadata ?? {
          status: 'failed',
          error: 'recordOutcome was never called (wiring bug)',
          // Distinct sentinel so dashboards can separate genuine
          // failures from wiring defects. wenshao @ #4410.
          // 本物の失敗と配線の欠陥をダッシュボードで区別できるよう、専用の目印値にする。
          terminateReason: 'wiring_bug_record_outcome_not_called',
        },
      );
    }
  }

  /**
   * Build the spec object passed to `runWithSubagentSpan`. The 3 call
   * sites differ only in `invocationKind`; this helper de-duplicates the
   * other fields so renaming `subagentName` (or adding a new spec field)
   * is a one-place change. wenshao @ #4410.
   *
   * 日本語
   * `runWithSubagentSpan` に渡す spec オブジェクトを組み立てる。3 つの呼び出し箇所は `invocationKind` しか
   * 違わないので、このヘルパーで他のフィールドの重複をなくし、`subagentName` の名前変更（や spec の
   * フィールド追加）を 1 か所の変更で済むようにする。wenshao @ #4410。
   */
  private buildSubagentSpanSpec(
    hookOpts: { agentId: string; agentType: string },
    subagentConfig: SubagentConfig,
    invocationKind: SubagentInvocationKind,
  ): {
    agentId: string;
    subagentName: string;
    agentDescription?: string;
    invocationKind: SubagentInvocationKind;
    isBuiltIn: boolean;
    modelOverride?: string;
  } {
    return {
      agentId: hookOpts.agentId,
      subagentName: hookOpts.agentType,
      agentDescription: subagentConfig.description,
      invocationKind,
      isBuiltIn: subagentConfig.level === 'builtin',
      modelOverride: subagentConfig.model,
    };
  }

  /**
   * Runs a subagent with start/stop hook lifecycle, updating the display
   * as execution progresses.
   *
   * 日本語
   * SubagentStart / SubagentStop フックのライフサイクル付きでサブエージェントを実行し、実行の進行に
   * 合わせて表示を更新する。
   * 【補足】手順: (1) SubagentStart フックを発火し、追加コンテキストを hook_context に注入
   * (2) subagent.execute() で完了まで実行（ブロッキング） (3) 中断されていなければ SubagentStop フックのループ
   * (4) 最終テキストと終了モードから表示を更新。例外は内部で握りつぶし、表示を failed にして undefined を返す。
   */
  private async runSubagentWithHooks(
    subagent: SubagentExecutor,
    contextState: ContextState,
    opts: {
      agentId: string;
      agentType: string;
      resolvedMode: PermissionMode;
      externalExecutor?: boolean;
      signal?: AbortSignal;
      updateOutput?: (output: ToolResultDisplay) => void;
      /**
       * Optional sink the qwen-code.subagent span wrapper passes in so this
       * method can report its actual terminal state (the outer try/catch
       * swallows errors, so the wrapper cannot derive it from a throw).
       * Review wenshao @ #4410.
       *
       * 日本語
       * qwen-code.subagent スパンのラッパーが渡す省略可能な受け口。これによりこのメソッドは実際の最終状態を
       * 報告できる（外側の try/catch がエラーを握りつぶすので、ラッパーは例外から状態を導出できない）。
       */
      recordSpanOutcome?: SubagentOutcomeSink;
    },
  ): Promise<string | undefined> {
    const { agentId, agentType, resolvedMode, signal, updateOutput } = opts;
    const hookSystem =
      this.executionBackend === 'container'
        ? undefined
        : this.config.getHookSystem();

    // Always set hook_context so ${hook_context} in systemPrompt does not
    // throw when no hook is configured or the hook returns no additional context.
    // フックが未設定、またはフックが追加コンテキストを返さない場合でも、システムプロンプト中の
    // ${hook_context} のテンプレート展開が例外にならないよう、常に hook_context を設定しておく。
    contextState.set('hook_context', '');

    try {
      if (hookSystem) {
        try {
          const startHookOutput = await hookSystem.fireSubagentStartEvent(
            agentId,
            agentType,
            resolvedMode,
            signal,
          );

          // Inject additional context from hook output into subagent context
          // フック出力の追加コンテキストをサブエージェントのコンテキストに注入する
          const additionalContext = startHookOutput?.getAdditionalContext();
          if (additionalContext) {
            contextState.set('hook_context', additionalContext);
          }
        } catch (hookError) {
          debugLogger.warn(
            `[Agent] SubagentStart hook failed, continuing execution: ${hookError}`,
          );
        }
      }

      // Execute the subagent (blocking)
      // サブエージェントを実行する（完了まで await で待つ）
      await subagent.execute(contextState, signal);

      let stopHookWarning: string | undefined;
      if (hookSystem && !signal?.aborted) {
        stopHookWarning = await this.runSubagentStopHookLoop(subagent, {
          agentId,
          agentType,
          resolvedMode,
          signal,
        });
      }

      // Get the results
      // 結果を取得する
      const subagentRawText = subagent.getFinalText();
      const terminateMode = subagent.getTerminateMode();
      const finalText = appendStopHookBlockingCapWarning(
        toModelVisibleSubagentResult(subagentRawText, terminateMode),
        stopHookWarning,
      );
      const success = terminateMode === AgentTerminateMode.GOAL;
      const executionSummary = opts.externalExecutor
        ? undefined
        : subagent.getExecutionSummary();

      // Publish span outcome BEFORE side-effectful UI/registry calls — if
      // updateDisplay throws, the subagent's real terminal state must
      // still reach telemetry instead of being clobbered by the catch
      // branch's exception derivation. Review wenshao @ #4410.
      //
      // `resultSummaryPresent` checks the RAW subagent text (not finalText
      // with stop-hook warning) so a subagent that produced no result but
      // hit a stop-hook block doesn't false-positive as having a summary.
      // Matches the bgBody pattern. wenshao @ #4410.
      //
      // 日本語
      // 副作用のある UI/レジストリ呼び出しの「前に」スパンの結果を公開する — updateDisplay が例外を投げても、
      // サブエージェントの本当の最終状態が catch 分岐の例外由来の値で上書きされず、テレメトリに届くようにするため。
      // `resultSummaryPresent` は（stop フック警告付きの finalText ではなく）サブエージェントの生テキストで判定する。
      // 結果を出さずに stop フックでブロックされたサブエージェントが、要約ありと誤判定されないようにするため。
      // bgBody と同じパターン。
      opts.recordSpanOutcome?.(
        deriveSubagentOutcomeMetadata({
          terminateMode,
          signalAborted: signal?.aborted ?? false,
          resultSummaryPresent: Boolean(
            subagentRawText && subagentRawText.length > 0,
          ),
        }),
      );

      if (signal?.aborted) {
        this.updateDisplay(
          {
            status: 'cancelled',
            terminateReason: 'Agent was cancelled by user',
            executionSummary,
          },
          updateOutput,
        );
      } else {
        this.updateDisplay(
          {
            status: success ? 'completed' : 'failed',
            terminateReason: terminateMode,
            result: finalText,
            executionSummary,
          },
          updateOutput,
        );
      }
      return stopHookWarning;
    } catch (error) {
      // Same ordering rule as the success path: publish first so any
      // downstream updateDisplay throw can't lose telemetry.
      // 成功経路と同じ順序ルール: 先に公開しておくことで、後続の updateDisplay が例外を投げてもテレメトリを失わない。
      opts.recordSpanOutcome?.(
        deriveSubagentExceptionMetadata(error, signal?.aborted ?? false),
      );
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      debugLogger.error(
        `[AgentTool] Error inside subagent background task: ${errorMessage}`,
      );
      this.updateDisplay(
        {
          status: 'failed',
          terminateReason: `Failed to run subagent: ${errorMessage}`,
        },
        updateOutput,
      );
      return undefined;
    }
  }

  /**
   * Failure ToolResult for a spawn blocked by an execute()-entry guard
   * (nesting depth limit, fork containment). Keeps the two guards' result
   * shape in lockstep.
   *
   * 日本語
   * execute() 冒頭のガード（ネスト深さの上限、フォークの封じ込め）で起動が阻止された場合の失敗 ToolResult。
   * 2 つのガードの結果の形を常に揃えるためのもの。
   */
  private buildSpawnBlockedResult(
    llmContent: string,
    terminateReason: string,
  ): ToolResult {
    return {
      llmContent,
      // `error` marks the call failed in the scheduler, so tool-usage stats
      // record a failure — a blocked spawn must not count as a spawned
      // sub-agent (the scrollback summary derives its sub-agent count from
      // the AgentTool's success count). This deliberately routes the denial
      // through the scheduler's failure path (error-formatted model
      // response, failure-path hooks): a blocked spawn IS a failed tool call.
      // The failure path sends ONLY `error.message` to the model and the
      // scrollback (`llmContent` is discarded there), so the message must be
      // the full guidance text — the terse `terminateReason` would strip the
      // "do the task yourself instead" instruction and invite retry loops.
      // `error` はスケジューラ上でこの呼び出しを失敗として扱わせるので、ツール使用統計は失敗を記録する —
      // 阻止された起動を「起動したサブエージェント」に数えてはならない（スクロールバックの要約は AgentTool の
      // 成功数からサブエージェント数を導く）。これは意図的に拒否をスケジューラの失敗経路（エラー形式のモデル応答、
      // 失敗経路のフック）に通すもの: 阻止された起動は「失敗したツール呼び出し」そのものである。
      // 失敗経路はモデルとスクロールバックに `error.message` だけを送る（そこでは `llmContent` は捨てられる）ので、
      // メッセージは完全な案内文でなければならない — 簡潔な `terminateReason` では「代わりに自分でタスクを行え」という
      // 指示が抜け落ち、再試行ループを招く。
      error: { message: llmContent },
      returnDisplay: {
        type: 'task_execution' as const,
        subagentName:
          this.params.subagent_type ?? DEFAULT_BUILTIN_SUBAGENT_TYPE,
        taskDescription: this.params.description,
        taskPrompt: this.params.prompt,
        status: 'failed' as const,
        terminateReason,
      },
    };
  }

  // 【補足】agent ツール実行の本体（非常に長いメソッド）。大まかな流れ:
  //   1. 実行バックエンド・サンドボックス・plan_mode_required / read_only の前提条件チェック
  //   2. チーム振り分け: アクティブなチームがあり name 指定なら executeTeammate() へ
  //   3. ネスト深さ・フォーク封じ込め等の起動ガード
  //   4. フォークか通常サブエージェントかを判定し、サブエージェント定義を読み込む
  //   5. 承認モードの解決、worktree の用意（isolation / working_dir）、モデルの解決
  //   6. バックグラウンドならタスクを登録して即座に結果を返し、本体は非同期で続行
  //      フォアグラウンドなら完了まで待って結果をツール結果として返す
  //   7. 後片付け（worktree 削除・権限ルールの復元・メタ情報の永続化など）
  // signal は親側のツール呼び出しの中断シグナル（Esc キー等）、updateOutput は実行中の表示更新コールバック。
  async execute(
    signal?: AbortSignal,
    updateOutput?: (output: ToolResultDisplay) => void,
  ): Promise<ToolResult> {
    const executionBackendError = getExecutionBackendError(
      this.config,
      this.params,
      this.config.getAgentExecutionBackend?.(),
    );
    if (executionBackendError) {
      return this.buildSpawnBlockedResult(
        executionBackendError,
        executionBackendError,
      );
    }
    if (
      this.config.getShellExecutionSandbox?.() &&
      (this.params.isolation || this.params.working_dir || this.params.name)
    ) {
      const message =
        'Tool execution sandbox supports only same-workspace in-process agents; worktrees, working_dir and teammates are unavailable.';
      return {
        llmContent: message,
        returnDisplay: message,
        error: { message },
      };
    }
    const sessionWorkflowAgent =
      this.config.getSessionWorkflowPlanRevision?.() !== undefined;
    if (this.params.plan_mode_required === true) {
      if (
        !this.params.name ||
        this.params.name.trim() === '' ||
        isSubagentLikeExecutionContext()
      ) {
        const msg =
          'plan_mode_required can only be used when spawning a named teammate from the team leader.';
        return {
          llmContent: msg,
          returnDisplay: msg,
          error: { message: msg },
        };
      }
      if (!this.config.getTeamManager()) {
        const msg =
          'plan_mode_required requires an active team. Use TeamCreate first.';
        return {
          llmContent: msg,
          returnDisplay: msg,
          error: { message: msg },
        };
      }
    }

    if (this.params.read_only === true) {
      if (
        !this.params.name ||
        this.params.name.trim() === '' ||
        isSubagentLikeExecutionContext()
      ) {
        const msg =
          'read_only can only be used when spawning a named teammate from the team leader.';
        return {
          llmContent: msg,
          returnDisplay: msg,
          error: { message: msg },
        };
      }
      if (!this.config.getTeamManager()) {
        const msg = 'read_only requires an active team. Use TeamCreate first.';
        return {
          llmContent: msg,
          returnDisplay: msg,
          error: { message: msg },
        };
      }
    }

    // ─── Team routing ────────────────────────────────────
    // A name only means "spawn a teammate" while a team is active. Older
    // prompts may still pass it without a team; treat that as a normal
    // one-shot agent instead of failing the whole task.
    //
    // isTopLevelSession() restricts teammate spawning to the top-level
    // session. Nested sub-agents now carry the AgentTool, so without this a
    // sub-agent could pass `name` and reach executeTeammate, bypassing both
    // the v1 "teammates do not nest" rule and the depth guard below. A nested
    // sub-agent's `name` falls through to the normal path.
    //
    // 日本語
    // ─── チームへの振り分け ───
    // name は、チームがアクティブなときだけ「チームメイトを起動する」意味になる。古いプロンプトはチームが無くても
    // name を渡すことがあるので、タスク全体を失敗させず、通常の単発エージェントとして扱う。
    //
    // isTopLevelSession() により、チームメイトの起動はトップレベルセッションからに限られる。現在はネストした
    // サブエージェントも AgentTool を持つので、これが無いとサブエージェントが `name` を渡して executeTeammate に
    // 到達し、v1 の「チームメイトはネストしない」規則と下の深さガードの両方を迂回できてしまう。ネストした
    // サブエージェントの `name` は通常経路へ流れる。
    if (this.params.name && !isTeammate() && isTopLevelSession()) {
      if (!this.config.getTeamManager()) {
        debugLogger.debug(
          `[AgentTool] Ignoring teammate name "${this.params.name}" because no team is active.`,
        );
      } else if (this.params.model !== undefined) {
        return this.buildSpawnBlockedResult(
          'Error: "model" is not supported for a named teammate.',
          'model is incompatible with a named teammate',
        );
      } else if (this.params.isolation !== undefined) {
        return this.buildSpawnBlockedResult(
          'Error: "isolation" cannot be used for a named teammate. Create a leader-owned worktree first, then pass it with "working_dir".',
          'isolation is incompatible with a named teammate',
        );
      } else if (this.params.run_in_background === false) {
        // Defense in depth behind validateToolParams: a hallucinated or
        // wildcard-list call must not spawn a teammate that the caller
        // believes is running inline.
        // validateToolParams の背後にある多層防御: 幻覚（hallucination）による呼び出しやワイルドカードの
        // ツール一覧経由の呼び出しで、呼び出し側がインライン実行中だと信じているチームメイトを起動してはならない。
        return this.buildSpawnBlockedResult(
          'Error: "run_in_background" cannot be false for a named teammate: teammates always run concurrently and report through team messaging. Omit "run_in_background" when spawning a teammate, or omit "name" and keep run_in_background: false to run a regular agent in the foreground and get its result inline.',
          'run_in_background: false is incompatible with a named teammate',
        );
      } else {
        return this.executeTeammate(this.params.name, signal, updateOutput);
      }
    } else if (this.params.name && !isTeammate()) {
      // Nested sub-agent passing `name`: the parameter is dropped and a
      // regular one-shot agent spawns at the next level. Log it — the
      // silent fall-through is otherwise invisible to operators debugging
      // why an expected teammate never appeared.
      // ネストしたサブエージェントが `name` を渡した場合: パラメータは捨てられ、次の階層に通常の単発エージェントが
      // 起動する。ログに残す — さもないと、期待したチームメイトが現れない理由を調べる運用者から、この黙った
      // 素通りが見えないため。
      debugLogger.debug(
        `[AgentTool] Ignoring teammate name "${this.params.name}" from a nested sub-agent; spawning a regular sub-agent instead.`,
      );
    }

    // ─── Spawn guards ─────────────────────────────────────────────
    // Authoritative runtime backstop for the shared spawn exclusion policy
    // (spawnBlockReason — the same predicate prepareTools() uses to hide the
    // AgentTool, so the two layers cannot drift). A well-behaved model never
    // reaches here, but wildcard/fallback tool lists and hallucinated calls
    // make the runtime check load-bearing: depth bounds nesting, teammates
    // do not nest in v1, and forks must never spawn (the fork contract is
    // context-sharing, not isolation — blocking ALL agent calls here, before
    // the fork branch below, subsumes the recursive-fork case). Teammate
    // spawns via `name` returned in the team-routing branch above, which
    // requires !isTeammate().
    //
    // 日本語
    // ─── 起動ガード ───
    // 共通の起動除外ポリシー（spawnBlockReason — prepareTools() が AgentTool を隠すのと同じ判定なので、
    // 2 つの層がずれることはない）に対する、実行時の最終防衛線。行儀の良いモデルはここに到達しないが、
    // ワイルドカード/フォールバックのツール一覧や幻覚による呼び出しがあるため、実行時チェックが実際に効いてくる:
    // 深さはネストを制限し、v1 ではチームメイトはネストせず、フォークは決して起動してはならない（フォークの契約は
    // 隔離ではなくコンテキスト共有 — ここで、下のフォーク分岐より前に「すべての」エージェント呼び出しを阻止すれば、
    // 再帰フォークのケースも包含される）。`name` によるチームメイト起動は、!isTeammate() を要求する上のチーム振り分け
    // 分岐ですでに return している。
    const maxSubagentDepth = this.config.getMaxSubagentDepth();
    const spawnBlocked = spawnBlockReason(maxSubagentDepth);
    if (spawnBlocked !== null) {
      debugLogger.debug(
        `[AgentTool] Spawn blocked (${spawnBlocked}): childLevel=${childLaunchDepth() + 1} max=${maxSubagentDepth} type=${this.params.subagent_type ?? DEFAULT_BUILTIN_SUBAGENT_TYPE}`,
      );
      switch (spawnBlocked) {
        case 'depth':
          return this.buildSpawnBlockedResult(
            `Error: sub-agent nesting depth limit reached ` +
              `(max ${maxSubagentDepth} level${maxSubagentDepth === 1 ? '' : 's'}). ` +
              `Complete this task directly with your own tools instead of ` +
              `spawning another sub-agent.`,
            `Nesting depth limit reached (max ${maxSubagentDepth})`,
          );
        case 'teammate':
          return this.buildSpawnBlockedResult(
            'Error: Teammates cannot spawn sub-agents. Complete this task directly with your own tools, or coordinate through send_message.',
            'Sub-agent spawning is not allowed from a teammate context',
          );
        case 'fork':
          return this.buildSpawnBlockedResult(
            'Error: Cannot spawn sub-agents from within a fork. Please execute tasks directly.',
            'Sub-agent spawning is not allowed inside a fork',
          );
        // 【補足】網羅性チェック: すべての case を処理していれば spawnBlocked は never 型になる。
        // 新しい理由が追加されて case が漏れるとここでコンパイルエラーになる（TypeScript の定番イディオム）。
        default: {
          const exhaustive: never = spawnBlocked;
          throw new Error(`Unhandled spawn block reason: ${exhaustive}`);
        }
      }
    }

    // ── Isolation state hoisted to the outermost scope ────────────
    // The outer try/catch in this method is the last line of defence
    // against pre-execution failures (e.g. createApprovalModeOverride
    // throws). If `worktreeIsolation` and `cleanupWorktreeIsolation`
    // lived inside the try, the catch would have no way to reach them,
    // and a provisioned worktree would leak until the 30-day startup
    // sweep — review #4073 round 2.
    //
    // 日本語
    // ─── 隔離関連の状態をメソッドの最外スコープへ引き上げる ───
    // このメソッドの外側の try/catch は、実行前の失敗（例: createApprovalModeOverride の例外）に対する
    // 最後の防衛線。`worktreeIsolation` と `cleanupWorktreeIsolation` が try の内側にあると catch から
    // 到達できず、用意した worktree が、起動時の掃除（30 日以上経過したものを消す。services/worktreeCleanup.ts）で消えるまで漏れたままになる — レビュー #4073 第 2 ラウンド。
    // 【補足】以下はコンテナ実行環境の破棄処理。executionDisposal を `??=` で 1 回だけ作ることで、
    // 中断時と通常終了時の両方から呼ばれても dispose が二重実行されない（冪等）。
    let executionEnvironment: ExecutionEnvironment | undefined;
    let executionDisposal: Promise<void> | undefined;
    let unregisterExecutionEnvironment: (() => void) | undefined;
    let removeExecutionAbortListener: (() => void) | undefined;
    const disposeExecutionEnvironment = (): Promise<void> => {
      removeExecutionAbortListener?.();
      removeExecutionAbortListener = undefined;
      executionDisposal ??= Promise.resolve().then(async () => {
        await executionEnvironment?.dispose();
        unregisterExecutionEnvironment?.();
      });
      return executionDisposal;
    };
    // 【補足】中断シグナルを受けたらコンテナ環境を破棄するようリスナーを結び付ける（既存の結び付けは先に外す）。
    const bindExecutionAbort = (abortSignal?: AbortSignal): void => {
      removeExecutionAbortListener?.();
      removeExecutionAbortListener = undefined;
      if (!executionEnvironment || !abortSignal) return;
      const onAbort = () => {
        void disposeExecutionEnvironment().catch((error) => {
          debugLogger.warn(
            `[Agent] Container cleanup after cancellation failed: ${error}`,
          );
        });
      };
      if (abortSignal.aborted) {
        onAbort();
      } else {
        abortSignal.addEventListener('abort', onAbort, { once: true });
        removeExecutionAbortListener = () =>
          abortSignal.removeEventListener('abort', onAbort);
      }
    };
    let worktreeIsolation: {
      slug: string;
      path: string;
      branch: string;
      repoRoot: string;
      worktreeRoot?: string;
      /**
       * True when `path` is a caller-owned worktree supplied via
       * `working_dir` (not provisioned by this tool). Teardown is the
       * caller's responsibility, so `cleanupWorktreeIsolation` must NOT
       * remove or "preserve"-report it.
       *
       * 日本語
       * `path` が `working_dir` で渡された呼び出し側所有の worktree（このツールが用意したものではない）なら true。
       * 後片付けは呼び出し側の責任なので、`cleanupWorktreeIsolation` はそれを削除したり「保存した」と報告したりしてはならない。
       */
      externallyManaged?: boolean;
    } | null = null;

    // 【補足】隔離 worktree の後片付け。変更（未コミット変更 or 未マージのコミット）があれば残してパスとブランチを
    // 返し、無ければ worktree とブランチを削除する。判定に失敗したら「変更あり」とみなして残す（fail-closed）。
    // 戻り値は結果テキスト末尾に付ける注記（formatWorktreeSuffix）の材料になる。
    const cleanupWorktreeIsolation = async (): Promise<{
      preservedPath?: string;
      preservedBranch?: string;
    }> => {
      await disposeExecutionEnvironment();
      if (!worktreeIsolation) return {};
      const isolation = worktreeIsolation;
      // Null the closure var BEFORE doing any work so any concurrent
      // re-entry (e.g. the foreground-finally fallback firing in
      // parallel with the outer catch on a thrown rejection) sees no
      // isolation and bails. Without this, the second caller would
      // operate on a worktree directory the first caller has already
      // removed and `hasWorktreeChanges()` would fail-closed and
      // produce a bogus `[worktree preserved: <missing path>]` suffix.
      // 何か作業をする「前に」クロージャ変数を null にして、並行した再入（例: 例外による reject 時に、
      // フォアグラウンドの finally のフォールバックが外側の catch と並行して発火する場合）からは隔離状態が見えず
      // 即座に抜けるようにする。これが無いと、2 番目の呼び出し側が 1 番目がすでに削除した worktree を操作し、
      // `hasWorktreeChanges()` が fail-closed で失敗して、偽の `[worktree preserved: <存在しないパス>]` を付けてしまう。
      worktreeIsolation = null;
      // A caller-owned worktree (supplied via `working_dir`) is never
      // removed or preserved by this tool — its provider owns the
      // lifecycle. Rebind-only: skip all teardown. Every teardown call
      // site funnels through this helper, so this one guard covers them
      // all.
      // 呼び出し側所有の worktree（`working_dir` で渡されたもの）は、このツールが削除も保存もしない — ライフサイクルは
      // 提供元が持つ。付け替えのみなので、後片付けはすべて省略する。後片付けの呼び出し箇所はすべてこのヘルパーを
      // 通るので、このガード 1 つで全箇所をカバーできる。
      if (isolation.externallyManaged) return {};
      const wtService = new GitWorktreeService(isolation.repoRoot, {
        worktreeRoot: isolation.worktreeRoot,
      });
      // The two checks have no data dependency on each other and each
      // spawns its own `git` invocation. Run them concurrently so
      // cleanup wall-clock on the common case is the slower of the two
      // instead of their sum.
      // 2 つのチェックは互いにデータ依存が無く、それぞれ別の `git` を起動する。並行実行（Promise.all）することで、
      // よくあるケースの後片付けの所要時間を「2 つの合計」ではなく「遅い方」にする。
      const [hasChanges, hasUnmerged] = await Promise.all([
        wtService.hasWorktreeChanges(isolation.path).catch((error) => {
          debugLogger.warn(
            `[Agent] hasWorktreeChanges failed for ${isolation.path}: ${error}`,
          );
          // Fail-closed: assume changes exist so we preserve.
          // 安全側に倒す（fail-closed）: 変更があるとみなして worktree を残す。
          return true;
        }),
        wtService.hasUnmergedWorktreeCommits(isolation.slug).catch((error) => {
          debugLogger.warn(
            `[Agent] hasUnmergedWorktreeCommits failed for ${isolation.slug}: ${error}`,
          );
          // Fail-closed: assume uncovered work exists so we preserve.
          // 安全側に倒す: どこにも取り込まれていない作業があるとみなして残す。
          return true;
        }),
      ]);
      if (hasChanges || hasUnmerged) {
        debugLogger.info(
          `[Agent] Preserving isolation worktree ${isolation.path} ` +
            `(branch ${isolation.branch}, hasChanges=${hasChanges}, hasUnmerged=${hasUnmerged})`,
        );
        return {
          preservedPath: isolation.path,
          preservedBranch: isolation.branch,
        };
      }
      try {
        const result = await wtService.removeUserWorktree(isolation.slug, {
          deleteBranch: true,
          // Isolation worktrees are created named, so the slug ref is
          // provably theirs even if the agent switched branches.
          // 隔離 worktree は名前付きで作られるので、エージェントがブランチを切り替えていても slug の参照は確実にこちらのもの。
          branchOwned: true,
        });
        if (!result.success) {
          // Removal itself failed (could not delete the directory). The
          // worktree is still on disk — do NOT silently drop it from
          // the user's view. Surface as preserved so they can recover.
          // 削除自体が失敗した（ディレクトリを消せなかった）。worktree はまだディスク上にある — ユーザーの視界から
          // 黙って消してはならない。復旧できるよう「保存された」として表に出す。
          debugLogger.warn(
            `[Agent] Failed to remove ephemeral worktree ${isolation.path}: ${result.error}`,
          );
          return {
            preservedPath: isolation.path,
            preservedBranch: isolation.branch,
          };
        }
        if (result.branchPreserved) {
          // Status check said "clean" and the unmerged check said "fully
          // covered", but the safe-delete still refused — most likely a
          // race where commits landed between the checks and the delete.
          // Be loud rather than silently force-deleting.
          //
          // Critical: do NOT return `preservedPath` here. The worktree
          // *directory* is already gone (removeUserWorktree removes the
          // dir before attempting `git branch -d`). The branch alone is
          // what's preserved. Reporting the old path as preserved would
          // tell the parent model / user the worktree is recoverable at
          // a location that no longer exists.
          //
          // 日本語
          // 状態チェックは「クリーン」、未マージチェックは「すべて取り込み済み」だったのに、安全な削除（git branch -d）が
          // 拒否した — おそらくチェックと削除の間にコミットが入り込んだ競合。黙って強制削除せず、警告を出す。
          // 重要: ここで `preservedPath` を返してはならない。worktree の「ディレクトリ」はすでに消えている
          // （removeUserWorktree は `git branch -d` を試みる前にディレクトリを削除する）。残っているのはブランチだけ。
          // 古いパスを「保存された」と報告すると、親モデル/ユーザーに、もう存在しない場所で worktree を復旧できると
          // 伝えてしまう。
          debugLogger.warn(
            `[Agent] Removed worktree directory ${isolation.path} but kept ` +
              `branch ${isolation.branch} (unmerged commits at delete time)`,
          );
          return {
            preservedBranch: isolation.branch,
          };
        }
        if (result.branchSkipped || result.keptBranch) {
          // A branch survived the removal (the checkout's own branch, or
          // a refused slug delete). Same shape as branchPreserved: the
          // directory is gone, only the branch survives.
          // 削除後もブランチが残った（チェックアウト自身のブランチ、または slug の削除が拒否された）。branchPreserved と
          // 同じ形: ディレクトリは消え、ブランチだけが残る。
          const kept = result.keptBranch ?? isolation.branch;
          debugLogger.warn(
            `[Agent] Removed worktree directory ${isolation.path} but kept ` +
              `branch ${kept} (checkout no longer on the slug branch)`,
          );
          return {
            preservedBranch: kept,
          };
        }
      } catch (error) {
        debugLogger.warn(
          `[Agent] Failed to remove ephemeral worktree ${isolation.path}: ${error}`,
        );
        return {
          preservedPath: isolation.path,
          preservedBranch: isolation.branch,
        };
      }
      return {};
    };

    // 【補足】worktree の後片付け結果を、ツール結果テキストの末尾に付ける注記に変換する（親モデルへの情報提供）。
    const formatWorktreeSuffix = (info: {
      preservedPath?: string;
      preservedBranch?: string;
    }): string => {
      if (info.preservedPath) {
        return (
          `\n\n[worktree preserved: ${info.preservedPath} ` +
          `(branch ${info.preservedBranch ?? 'unknown'})]`
        );
      }
      if (info.preservedBranch) {
        // Worktree directory was removed but the branch was kept (race:
        // unmerged commits landed after the pre-checks passed). Tell
        // the user which branch holds the work so they can recover via
        // `git worktree add <new-path> <branch>` or by force-deleting
        // it if they really meant to discard.
        // worktree ディレクトリは削除されたがブランチは残った（競合: 事前チェック通過後に未マージのコミットが入った）。
        // 作業がどのブランチにあるかを伝え、`git worktree add <新パス> <ブランチ>` で復旧するか、本当に捨てるつもり
        // だったなら強制削除できるようにする。
        return (
          `\n\n[worktree directory removed; branch ${info.preservedBranch} ` +
          `preserved — recover with \`git worktree add <path> ${info.preservedBranch}\`]`
        );
      }
      return '';
    };
    // 【補足】コンテナ環境の後片付け失敗を結果テキストに付ける注記を作る。cleanupAfterExecution は
    // 実行後の後片付け全体（worktree + コンテナ）を行い、コンテナ環境があれば失敗しても例外にせず注記で知らせる。
    const formatExecutionCleanupFailure = (error: unknown): string => {
      if (!executionEnvironment && !(error instanceof ExecutionCleanupError)) {
        return '';
      }
      const message = error instanceof Error ? error.message : String(error);
      return (
        `\n\n[Container cleanup failed: ${message}]` +
        formatWorktreeSuffix(
          worktreeIsolation && !worktreeIsolation.externallyManaged
            ? {
                preservedPath: worktreeIsolation.path,
                preservedBranch: worktreeIsolation.branch,
              }
            : {},
        )
      );
    };
    const cleanupAfterExecution = async (): Promise<string> => {
      try {
        return formatWorktreeSuffix(await cleanupWorktreeIsolation());
      } catch (error) {
        if (!executionEnvironment) throw error;
        return (
          formatExecutionCleanupFailure(error) +
          '\nThe agent result is preserved. Do not automatically rerun the task; container resources may still require cleanup.'
        );
      }
    };

    // Hoisted so the outer catch can restore parent PermissionManager
    // state when an exception lands between `createApprovalModeOverride`
    // and the fg / bg / fork inner finallys (e.g. worktree provisioning
    // or `createAgentHeadless` throw). Assigned only after the override
    // is created; stays a no-op for any earlier failure.
    // 外側の catch で親の PermissionManager の状態を復元できるよう、ここ（外側）に引き上げている。
    // `createApprovalModeOverride` と、フォアグラウンド/バックグラウンド/フォークそれぞれの内側の finally の間で
    // 例外が起きた場合（例: worktree の用意や `createAgentHeadless` の例外）に備える。上書きが作られた後にだけ
    // 代入され、それ以前の失敗では何もしない関数のまま。
    let restoreParentPM: () => void = () => {};
    // 【補足】バックグラウンドの同時実行枠（slot）の予約。起動まで進まずに抜ける場合は release で返却する。
    let backgroundSlotReservation: BackgroundSlotReservation | undefined;
    let backgroundSlotReservationConsumed = false;
    // A background fix's attempt, opened before the agent registers: every
    // way out before that ends it, as the slot reservation is released.
    // バックグラウンド修正の試行（attempt）。エージェントの登録前に開かれ、それより前のあらゆる脱出経路で、
    // 枠の予約の返却と同時に終了させられる。
    let backgroundFix: BackgroundFix | undefined;
    let backgroundFixAttached = false;
    // Concrete model ID the sub-agent will run with, resolved from its model
    // selector once subagentConfig is loaded. Used to enforce per-model
    // concurrency caps (agents.maxParallelAgentsByModel) on both the
    // background and the top-level foreground launch paths.
    // サブエージェントが実際に使う具体的なモデル ID。subagentConfig の読み込み後にモデル指定子から解決する。
    // バックグラウンドとトップレベルのフォアグラウンド両方の起動経路で、モデルごとの同時実行上限
    // （agents.maxParallelAgentsByModel）を強制するために使う。
    let subagentModelId: string | undefined;
    let subagentRuntimeAuthOverrides: AuthOverrides | undefined;
    // 【補足】未使用のまま終わった枠予約とバックグラウンド修正の試行を解放する（起動前の早期 return / 例外時に呼ぶ）。
    const releaseBackgroundSlotReservation = () => {
      if (backgroundSlotReservation && !backgroundSlotReservationConsumed) {
        this.config
          .getBackgroundTaskRegistry()
          .releaseBackgroundSlot(backgroundSlotReservation);
        backgroundSlotReservation = undefined;
      }
      if (backgroundFix && !backgroundFixAttached) {
        void backgroundFix.abandon();
        backgroundFix = undefined;
      }
    };

    try {
      // Forking is explicit: `subagent_type: "fork"` selects a fork. Any other
      // value — or an omitted subagent_type — resolves to a regular subagent
      // (general-purpose by default). Its execution mode is decided separately
      // below; a fork is opt-in, never the default.
      // フォークは明示的: `subagent_type: "fork"` でフォークを選ぶ。それ以外の値 — または subagent_type の省略 — は
      // 通常のサブエージェント（既定は general-purpose）に解決される。実行モードは下で別途決める。フォークは
      // オプトインであり、決して既定にはならない。
      const requestedType = this.params.subagent_type;
      const isForkRequested =
        requestedType?.toLowerCase() === FORK_SUBAGENT_TYPE;
      if (isForkRequested && !isTopLevelSession()) {
        debugLogger.debug(
          '[AgentTool] Fork request rejected because forks do not nest.',
        );
        return this.buildSpawnBlockedResult(
          'Error: subagent_type "fork" is not supported from within a sub-agent. Complete this task directly with your own tools instead of requesting a nested fork.',
          'Nested forks are not supported',
        );
      }
      if (this.params.run_in_background === true && !isTopLevelSession()) {
        debugLogger.debug(
          '[AgentTool] Explicit background request rejected because background agents do not nest.',
        );
        return this.buildSpawnBlockedResult(
          'Error: run_in_background: true is not supported from within a sub-agent. Run this agent in the foreground by omitting run_in_background or setting it to false.',
          'Background execution is not supported from a nested sub-agent',
        );
      }
      const isFork = isForkRequested;
      const parentRequest = isFork
        ? this.config.getLlmClient()?.getChat().getDispatchedRequest?.()
        : undefined;
      if (isFork) {
        debugLogger.debug(
          `[AgentTool] Fork request accepted with inherited context (${
            this.config.isInteractive() ? 'interactive' : 'headless'
          }).`,
        );
      }
      const effectiveSubagentType = requestedType
        ? requestedType
        : DEFAULT_BUILTIN_SUBAGENT_TYPE;
      let subagentConfig: SubagentConfig;

      if (isFork) {
        subagentConfig = FORK_AGENT;
      } else {
        const loadedConfig = await this.subagentManager.loadSubagent(
          effectiveSubagentType,
        );
        if (!loadedConfig) {
          // loadSubagent() reads from disk, so reaching this point means the
          // agent genuinely doesn't exist (validation no longer rejects on a
          // stale cache miss). List what is available to help correct typos.
          // loadSubagent() はディスクから読むので、ここに来たならエージェントは本当に存在しない（検証では古いキャッシュの
          // 取りこぼしで拒否しなくなった）。タイプミスを直しやすいよう、利用可能なものを列挙する。
          let notFoundMessage = `Subagent "${effectiveSubagentType}" not found`;
          try {
            const available = await this.subagentManager.listSubagents();
            if (available.length > 0) {
              notFoundMessage += `. Available subagents: ${available
                .map((s) => s.name)
                .join(', ')}`;
            }
          } catch {
            // Listing is best-effort; the bare message is still actionable.
            // 一覧取得はベストエフォート。素のメッセージだけでも対処に十分役立つ。
          }
          return this.buildSpawnBlockedResult(notFoundMessage, notFoundMessage);
        }
        subagentConfig = loadedConfig;
      }
      // 【補足】サブエージェント定義と設定から実行バックエンド（コンテナかどうか）を確定し、再度併用可否を検査する。
      // コンテナ実行は外部エグゼキューター・MCP サーバー・エージェント定義のフックに対応していない。
      this.executionBackend = resolveAgentExecutionBackend(
        this.config,
        subagentConfig,
      );
      const backendError = getExecutionBackendError(
        this.config,
        this.params,
        this.executionBackend,
      );
      if (backendError) throw new Error(backendError);
      if (this.executionBackend === 'container') {
        const unsupported = [
          ['external executor', subagentConfig.executor],
          ['MCP servers', subagentConfig.mcpServers],
          ['agent hooks', subagentConfig.hooks],
        ].filter(([, value]) => value !== undefined);
        if (unsupported.length > 0) {
          throw new Error(
            `Container execution does not support ${unsupported.map(([name]) => name).join(', ')}.`,
          );
        }
      }
      // 【補足】model 引数（モデルグレード名）を実際のモデル指定に解決し、定義と異なれば定義のコピーを上書きする。
      const model = this.subagentManager.resolveModelGrade(
        this.params.model,
        subagentConfig,
      );
      if (model !== undefined && model !== subagentConfig.model) {
        subagentConfig = { ...subagentConfig, model };
      }
      // Headless forks always use the background registry, even when
      // run_in_background is false. Forks are detached by definition, and a
      // short-lived non-interactive process must hold open until the inherited
      // work completes. Otherwise, an explicit tool parameter wins. An
      // agent-level background flag retains its existing meaning, and safe
      // ordinary one-shot launches use agents.defaultBackground (default true).
      //
      // Background delegation is top-level-only in v1. A nested launcher would
      // be handed a completion contract it cannot honor — the success guidance
      // names send_message and task_stop (both excluded from sub-agent
      // toolsets), and
      // BackgroundTaskRegistry's single session-level notification callback
      // would inject the child's completion into the top-level conversation
      // while the launcher (typically finished by then) never hears back.
      // Implicit background requests downgrade to an awaited foreground run
      // instead of orphaning the child's results. The runtime spawn guard
      // above rejects an explicit run_in_background: true request.
      //
      // This decision is the source of truth for client classification. Its
      // resolved value is projected onto the task display so clients do not
      // have to replicate rules that depend on loaded subagent configuration.
      // The desktop client (forked out of this repo with OpenWork and no
      // longer vendored here) does not receive this projection and replicates
      // the rule in its own copy — keep the fork informed if this rule
      // changes. That replica cannot honor agents.defaultBackground without
      // receiving the setting. The web-shell fallback in toolClassification.ts
      // covers every frame lacking executionMode (including blocked-spawn result
      // frames and pre-feature recordings) and must stay frozen at the legacy
      // rule, so it may classify a foreground launch as background when the
      // setting is false.
      //
      // 日本語
      // ヘッドレス（非対話）のフォークは、run_in_background が false でも常にバックグラウンドレジストリを使う。
      // フォークは定義上切り離されて動くものであり、短命な非対話プロセスは引き継いだ作業が終わるまで終了を
      // 待たなければならないため。それ以外では明示的なツール引数が優先される。エージェント定義の background フラグは
      // 従来の意味を保ち、安全な通常の単発起動は agents.defaultBackground（既定 true）を使う。
      //
      // v1 ではバックグラウンド委譲はトップレベル限定。ネストした起動元は、守れない完了の約束を渡されることになる —
      // 成功時の案内は send_message と task_stop（どちらもサブエージェントのツールセットから除外）を名指しし、
      // BackgroundTaskRegistry のセッション単位の単一の通知コールバックは子の完了をトップレベルの会話に注入する一方、
      // 起動元（その頃には大抵終了している）には何も返らない。暗黙のバックグラウンド要求は、子の結果を
      // 孤児にする代わりに、完了を待つフォアグラウンド実行へ格下げする。明示的な run_in_background: true は
      // 上の実行時起動ガードで拒否される。
      //
      // この判定はクライアント側の分類の「正」となる情報源。解決済みの値はタスク表示（executionMode）に投影されるので、
      // クライアントは読み込んだサブエージェント設定に依存する規則を再現する必要がない。デスクトップクライアント
      // （OpenWork としてこのリポジトリからフォークされ、もうここには同梱されていない）はこの投影を受け取らず、
      // 自前のコピーで規則を再現している — この規則を変えたらフォーク側にも知らせること。その再現は設定を
      // 受け取らない限り agents.defaultBackground を反映できない。toolClassification.ts の web-shell 用フォールバックは
      // executionMode を持たないすべてのフレーム（起動阻止の結果フレームや機能導入前の記録を含む）を扱い、旧規則のまま
      // 凍結しておく必要があるため、設定が false のときにフォアグラウンド起動をバックグラウンドと分類することがある。
      const backgroundRequested =
        isFork && !this.config.isInteractive()
          ? true
          : (this.params.run_in_background ??
            subagentConfig.background ??
            (!isForkRequested &&
              this.params.working_dir === undefined &&
              // A `name` passed without an active team falls through to a regular
              // one-shot agent above; keep it foreground so legacy UI fallbacks
              // (which exclude `name`) stay consistent with core dispatch.
              // アクティブなチーム無しで渡された `name` は上で通常の単発エージェントに流れる。旧 UI のフォールバック
              // （`name` 付きを除外する）とコアの振り分けが一致するよう、フォアグラウンドのままにする。
              this.params.name === undefined &&
              this.config.getAgentsSettings().defaultBackground !== false));
      const shouldRunInBackground = backgroundRequested && isTopLevelSession();

      // The fix agent of a watch whose fixes run unattended may: the launch
      // opens its attempt below, once the grant is checked (Section 6.14 of
      // the /autofix-pr design).
      // 修正を無人（unattended）で実行してよい監視の修正エージェントは、バックグラウンドで動いてよい: 許可（grant）を
      // 確認したうえで、下の起動処理がその試行を開く（/autofix-pr 設計書の 6.14 節）。
      const backgroundFixRequested =
        this.params.working_dir !== undefined &&
        shouldRunInBackground &&
        this.params.run_in_background === true &&
        mayRunFixInBackground(this.config, this.params);
      if (
        this.params.working_dir !== undefined &&
        shouldRunInBackground &&
        !backgroundFixRequested
      ) {
        // A caller-owned worktree has no lifecycle coupling to a backgrounded
        // agent — the caller could reap the worktree while the detached agent
        // is still running in it. validateToolParams rejects an explicit
        // run_in_background up front; this covers the other route into the
        // background: a subagent config with `background: true`. Guarding on
        // the resolved shouldRunInBackground catches both and avoids
        // over-rejecting a nested call that downgrades to the foreground.
        // Like the other spawn guards, this returns before any display
        // update: a never-running launch must not emit a running frame whose
        // authoritative executionMode ('background') contradicts the blocked
        // result frame, which carries no executionMode and therefore falls
        // back to the frozen legacy heuristic (background when the args carry
        // explicit run_in_background: true — a named launch that falls through
        // without an active team — otherwise foreground for a working_dir-bearing
        // call).
        //
        // 日本語
        // 呼び出し側所有の worktree は、バックグラウンド化したエージェントとライフサイクルが連動しない — 切り離された
        // エージェントがまだ中で動いている間に、呼び出し側が worktree を片付けてしまう可能性がある。validateToolParams は
        // 明示的な run_in_background を事前に拒否しているので、これはバックグラウンドへのもう 1 つの経路 — `background: true` の
        // サブエージェント設定 — を塞ぐもの。解決済みの shouldRunInBackground で判定することで両方を捕まえつつ、
        // フォアグラウンドに格下げされるネスト呼び出しを過剰に拒否しない。他の起動ガードと同様、表示更新の前に return する:
        // 一度も走らない起動が、権威ある executionMode（'background'）付きの running フレームを出してはならない。
        // 阻止結果のフレームは executionMode を持たず、凍結された旧ヒューリスティック（引数に明示的な
        // run_in_background: true があればバックグラウンド — アクティブなチーム無しで素通りした名前付き起動 — 、
        // それ以外の working_dir 付き呼び出しはフォアグラウンド）に戻るため、矛盾してしまう。
        return this.buildSpawnBlockedResult(
          'Error: "working_dir" cannot be used with a background agent — the caller owns the worktree and could remove it while the detached agent is still running there. Run this agent in the foreground, or drop "working_dir".',
          'working_dir is incompatible with a background agent',
        );
      }

      // 【補足】UI 表示の初期状態を作り、すぐに updateOutput で表示させる。`as const` はリテラル型を保つ指定
      // （'task_execution' を string ではなく固定値の型として扱う）。
      this.currentDisplay = {
        type: 'task_execution' as const,
        subagentName: subagentConfig.name,
        taskDescription: this.params.description,
        taskPrompt: this.params.prompt,
        executionMode: shouldRunInBackground ? 'background' : 'foreground',
        subagentSessionReady: false,
        status: 'running' as const,
        subagentColor: subagentConfig.color,
      };
      if (shouldRunInBackground) this.setupEventListeners(updateOutput);
      updateOutput?.(this.currentDisplay);

      const backgroundOwnerId = getCurrentAgentId();
      if (backgroundRequested && !shouldRunInBackground) {
        debugLogger.debug(
          `[AgentTool] Background request downgraded to a foreground run for a nested sub-agent (type=${subagentConfig.name}).`,
        );
      }

      if (shouldRunInBackground) {
        if (subagentConfig.executor === undefined) {
          // Resolve the concrete model the sub-agent (or fork) will run with so the
          // registry can apply a per-model cap. `subagentConfig.model` is a
          // selector (omitted/"inherit"/"fast"/modelId/authType:modelId);
          // resolveSubagentModel maps it to the actual model ID, falling back to
          // the parent's current model when the sub-agent inherits (forks always
          // inherit, since FORK_AGENT has no model selector).
          // レジストリがモデルごとの上限を適用できるよう、サブエージェント（またはフォーク）が実際に使うモデルを解決する。
          // `subagentConfig.model` は指定子（省略/"inherit"/"fast"/modelId/authType:modelId）で、resolveSubagentModel が
          // 実際のモデル ID に対応付ける。サブエージェントが継承する場合は親の現在のモデルにフォールバックする
          // （FORK_AGENT にはモデル指定子が無いので、フォークは常に継承）。
          const resolvedSubagentModel = parentRequest
            ? undefined
            : this.resolveSubagentModel(subagentConfig.model);
          subagentModelId = resolvedSubagentModel?.modelId;
          subagentModelId ??= parentRequest?.model ?? this.config.getModel();
          const parentContentGeneratorConfig =
            parentRequest?.runtimeView?.contentGeneratorConfig ??
            this.config.getContentGeneratorConfig();
          const authType =
            resolvedSubagentModel?.authType ??
            parentContentGeneratorConfig.authType;
          subagentRuntimeAuthOverrides = authType
            ? {
                authType,
                ...(authType === parentContentGeneratorConfig.authType
                  ? { baseUrl: parentContentGeneratorConfig.baseUrl }
                  : {}),
              }
            : undefined;
        }
        // 【補足】まず即時に枠の予約を試み、空きが無ければ「待機中」を表示して空くまで await で待つ
        // （signal で中断可能）。
        const registry = this.config.getBackgroundTaskRegistry();
        backgroundSlotReservation = registry.tryReserveBackgroundSlot(
          subagentModelId,
          backgroundOwnerId,
        );
        if (!backgroundSlotReservation) {
          const queueText = this.formatSlotQueueText(registry.getQueuedCount());
          this.updateDisplay(
            {
              status: 'running',
              terminateReason: `Waiting for a sub-agent slot (${queueText}).`,
            },
            updateOutput,
          );
          backgroundSlotReservation = await registry.waitForBackgroundSlot(
            signal,
            subagentModelId,
            backgroundOwnerId,
          );
        }
        this.updateDisplay(
          {
            status: 'running',
            terminateReason: undefined,
          },
          updateOutput,
        );
      } else if (
        !isFork &&
        isTopLevelSession() &&
        subagentConfig.executor === undefined
      ) {
        // Foreground top-level sub-agents previously bypassed the per-model
        // concurrency cap entirely: the cap lived only in the background
        // reservation path, so a skill (e.g. /batch) or any single message
        // issuing multiple Agent calls could fan out N concurrent foreground
        // agents on a low-capacity model and exhaust its VRAM. Reserve a
        // per-model slot here so `agents.maxParallelAgentsByModel` bounds
        // foreground launches too. The claim is a foreground claim: it counts
        // toward the model's cap (shared with background launches) but is
        // excluded from the global background budget and owner-scoped
        // notifications, so a synchronous foreground run never consumes
        // background capacity nor blocks behind background agents on other
        // models. Released by the existing foreground `finally` / outer
        // `catch` via releaseBackgroundSlotReservation(). Gated on a
        // configured per-model cap so uncapped models keep their current
        // behavior, and on top-level launches so a nested agent never waits
        // on a slot its own parent holds. Interactive forks are excluded:
        // their detached body returns a placeholder with no release site on
        // this path, so capping them would leak the slot.
        //
        // 日本語
        // 以前はトップレベルのフォアグラウンドのサブエージェントがモデルごとの同時実行上限を完全にすり抜けていた: 上限は
        // バックグラウンドの予約経路にしか無かったので、スキル（例: /batch）や複数の Agent 呼び出しを含む 1 つのメッセージが、
        // 低容量のモデル上で N 個のフォアグラウンドエージェントを同時に展開し、VRAM を使い果たしうる状態だった。ここでモデルごとの
        // 枠を予約し、`agents.maxParallelAgentsByModel` がフォアグラウンド起動にも効くようにする。この確保は
        // フォアグラウンド用で、モデルの上限には（バックグラウンド起動と共有で）数えられるが、全体のバックグラウンド予算と
        // 所有者単位の通知からは除外される。よって同期的なフォアグラウンド実行がバックグラウンドの容量を消費したり、
        // 他モデルのバックグラウンドエージェントの後ろで待たされたりはしない。解放は既存のフォアグラウンドの `finally` /
        // 外側の `catch` が releaseBackgroundSlotReservation() で行う。上限未設定のモデルは従来どおり動くよう
        // モデルごとの上限が設定されている場合に限り、また、ネストしたエージェントが自分の親の持つ枠を待つことがないよう
        // トップレベル起動に限る。対話モードのフォークは除外: 切り離された本体はこの経路に解放箇所の無いプレースホルダーを
        // 返すので、上限を課すと枠が漏れてしまう。
        subagentModelId =
          this.resolveSubagentModel(subagentConfig.model)?.modelId ??
          this.config.getModel();
        const fgRegistry = this.config.getBackgroundTaskRegistry();
        const perModelCap = fgRegistry.resolvePerModelCap(subagentModelId);
        if (perModelCap !== undefined) {
          backgroundSlotReservation = fgRegistry.tryReserveForegroundModelSlot(
            subagentModelId,
            backgroundOwnerId,
          );
          if (!backgroundSlotReservation) {
            const claimed =
              fgRegistry.getClaimedModelSlotCount(subagentModelId);
            const aheadText = this.formatSlotQueueText(
              fgRegistry.getForegroundQueuedCount(),
            );
            debugLogger.debug(
              `[AgentTool] Foreground launch queued behind per-model cap ` +
                `on ${subagentModelId} (cap=${perModelCap}, ` +
                `claimed=${claimed}, ${aheadText}).`,
            );
            this.updateDisplay(
              {
                status: 'running' as const,
                terminateReason: `Waiting for a model slot (${claimed}/${perModelCap} in use, ${aheadText}).`,
              },
              updateOutput,
            );
            try {
              backgroundSlotReservation =
                await fgRegistry.waitForForegroundModelSlot(
                  signal,
                  subagentModelId,
                  backgroundOwnerId,
                );
            } catch (waitError) {
              if (
                waitError instanceof Error &&
                waitError.message === FOREGROUND_MODEL_SLOT_WAIT_CANCELLED
              ) {
                // The user cancelled while the foreground launch was queued.
                // Report a clean cancellation, not a background-subsystem
                // failure, so the model does not retry it.
                // フォアグラウンド起動の待機中にユーザーが取り消した。モデルが再試行しないよう、バックグラウンド
                // サブシステムの失敗ではなく、きれいな取り消しとして報告する。
                this.updateDisplay(
                  { status: 'cancelled' as const, terminateReason: undefined },
                  updateOutput,
                );
                return {
                  llmContent: FOREGROUND_MODEL_SLOT_WAIT_CANCELLED,
                  returnDisplay: {
                    ...this.currentDisplay!,
                    status: 'cancelled' as const,
                  },
                };
              }
              throw waitError;
            }
            this.updateDisplay(
              { status: 'running' as const, terminateReason: undefined },
              updateOutput,
            );
          }
        }
      }

      // ── Optional worktree isolation (Phase 1: provision) ──────────
      // Provision the worktree BEFORE creating the agent Config so the
      // override below can rebind `getTargetDir()` to the worktree path
      // before the subagent's tools are registered. Without this,
      // tools that resolve relative paths via `config.getTargetDir()`
      // (Shell default cwd, Edit/Write/Read workspace checks, Glob /
      // Grep / Ls roots) would silently operate on the parent project
      // tree and the cleanup helper would then see a "clean" worktree
      // and remove it — destroying any evidence of the leak.
      //
      // 日本語
      // ─── 省略可能な worktree 隔離（フェーズ 1: 用意）───
      // エージェント用 Config を作る「前に」worktree を用意し、サブエージェントのツールが登録される前に、下の上書きで
      // `getTargetDir()` を worktree のパスに付け替えられるようにする。これが無いと、`config.getTargetDir()` で相対パスを
      // 解決するツール（Shell の既定 cwd、Edit/Write/Read のワークスペースチェック、Glob / Grep / Ls の起点）が
      // 黙って親プロジェクトのツリーを操作し、後片付けヘルパーは「クリーン」な worktree を見て削除してしまう —
      // 漏れの証拠もろとも消えてしまう。
      // 【補足】failWorktreeProvisioning: 用意に失敗したときに枠予約を返却し、失敗の ToolResult を作る共通処理。
      const failWorktreeProvisioning = (reason: string): ToolResult => {
        releaseBackgroundSlotReservation();
        debugLogger.warn(`[Agent] worktree isolation failed: ${reason}`);
        this.currentDisplay = {
          ...this.currentDisplay!,
          status: 'failed' as const,
          terminateReason: reason,
        };
        return {
          llmContent: reason,
          // `error` marks the call failed in the scheduler (see
          // buildSpawnBlockedResult): a launch that never ran must not
          // count as a successful agent call. The failure path forwards
          // only `error.message` to the model, so it carries the full
          // provisioning reason.
          // `error` はスケジューラ上でこの呼び出しを失敗扱いにする（buildSpawnBlockedResult を参照）: 一度も走らなかった
          // 起動を成功したエージェント呼び出しに数えてはならない。失敗経路はモデルに `error.message` だけを渡すので、
          // 用意に失敗した理由の全文をそこに入れる。
          error: { message: reason },
          returnDisplay: this.currentDisplay,
        };
      };

      // An agent in the session's own directory, after a `/cd` into the
      // worktree of a background fix, would work beside it too — or beside
      // a dropped one's stopped agent, which it waits for first.
      // セッション自身のディレクトリで動くエージェントも、`/cd` でバックグラウンド修正の worktree に移った後なら、
      // その修正エージェントのすぐ隣で作業することになる — あるいは打ち切られた修正の停止中エージェントの隣で。
      // その場合はまずそれが落ち着くのを待つ。
      if (this.params.working_dir === undefined) {
        await settleBackgroundFix({ within: this.config.getTargetDir() });
      }
      if (
        this.params.working_dir === undefined &&
        backgroundFixHolding(this.config.getTargetDir(), getCurrentAgentId())
      ) {
        return failWorktreeProvisioning(
          `Error: a background fix agent of /autofix-pr is working in ${this.config.getTargetDir()}; its round goes on when it ends.`,
        );
      }
      if (this.params.working_dir !== undefined) {
        // Pin the sub-agent to a caller-owned, pre-existing worktree
        // instead of provisioning a fresh one. The rebind block below
        // (guarded by `worktreeIsolation`) points every cwd surface at
        // this path; `externallyManaged` tells the cleanup helper to
        // leave the directory alone.
        // 新しく用意する代わりに、呼び出し側所有の既存 worktree にサブエージェントを固定する。下の付け替えブロック
        // （`worktreeIsolation` が条件）があらゆる cwd 関連の値をこのパスに向け、`externallyManaged` が後片付け
        // ヘルパーにディレクトリへ手を出さないよう伝える。
        const resolved = await resolveExternalWorktreeDir(
          this.config,
          this.params.working_dir,
        );
        if ('error' in resolved) {
          return failWorktreeProvisioning(resolved.error);
        }
        // A background fix agent works there now, or its round has yet to go
        // on: no other agent may work beside it, in either mode — but one
        // that agent starts is its own. One that is late is over, once its
        // agent settled.
        // そこではバックグラウンド修正エージェントが今まさに動いているか、その修正ラウンドがまだ続いていない: どちらの
        // モードでも他のエージェントはその隣で作業してはならない — ただしそのエージェント自身が起動したものは別。
        // 遅れているものは、そのエージェントが落ち着いた時点で終わったものとみなす。
        await settleBackgroundFix({ worktree: resolved.path });
        if (backgroundFixHolding(resolved.path, getCurrentAgentId())) {
          return failWorktreeProvisioning(
            `Error: a background fix agent of /autofix-pr is working in ${resolved.path}; its round goes on when it ends.`,
          );
        }
        worktreeIsolation = {
          slug: resolved.slug,
          path: resolved.path,
          branch: resolved.branch,
          repoRoot: resolved.repoRoot,
          externallyManaged: true,
        };
      } else if (this.params.isolation === 'worktree') {
        // 【補足】isolation: 'worktree' の場合は新しい worktree を作る。親がすでに worktree 内にいる場合
        // （入れ子の隔離）は、引き継いだパスが外側の worktree を指したままになるため拒否する。
        const cwd = this.config.getTargetDir();
        let worktreeRoot: string;
        try {
          worktreeRoot = parseWorktreeRoot(
            this.config.getWorktreeRoot?.(),
          ).normalized;
        } catch (error) {
          return failWorktreeProvisioning(
            `Failed to set up worktree isolation: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
        if (isPathInsideWorktreeRoot(cwd, DEFAULT_WORKTREE_ROOT)) {
          return failWorktreeProvisioning(
            `Failed to set up worktree isolation: parent is already inside ` +
              `a worktree (${cwd}). Nested isolation worktrees are not ` +
              `supported — the model's inherited paths would still reference ` +
              `the outer worktree.`,
          );
        }
        const probe = new GitWorktreeService(cwd, { worktreeRoot });
        const gitCheck = await probe.checkGitAvailable();
        if (!gitCheck.available) {
          return failWorktreeProvisioning(
            `Failed to set up worktree isolation: ${gitCheck.error ?? 'git is not available'}`,
          );
        }
        if (!(await probe.isGitRepository())) {
          return failWorktreeProvisioning(
            `Failed to set up worktree isolation: ${cwd} is not a git repository.`,
          );
        }
        const projectRoot = (await probe.getRepoTopLevel()) ?? cwd;
        if (
          (await probe.isLinkedWorktree?.()) ||
          isPathInsideWorktreeRoot(cwd, worktreeRoot, projectRoot)
        ) {
          return failWorktreeProvisioning(
            `Failed to set up worktree isolation: parent is already inside ` +
              `a worktree (${cwd}). Nested isolation worktrees are not ` +
              `supported — the model's inherited paths would still reference ` +
              `the outer worktree.`,
          );
        }
        const wtService =
          projectRoot === cwd
            ? probe
            : new GitWorktreeService(projectRoot, { worktreeRoot });

        // Refuse isolation when the parent has uncommitted changes.
        // `git worktree add -b <branch> <path> <base>` checks out the
        // base branch's tip — uncommitted edits in the parent's
        // working tree do NOT propagate to the new worktree. A common
        // workflow ("edit some code, then ask a review/test agent to
        // look at it") would silently run the subagent against the
        // pre-edit HEAD and return results that look authoritative.
        // Refusing forces the user to commit / stash first; the
        // alternative (overlaying dirty state à la Arena) is
        // out of scope for Phase B.
        // 親に未コミットの変更があれば隔離を拒否する。`git worktree add -b <branch> <path> <base>` は base ブランチの
        // 先端をチェックアウトするので、親の作業ツリーの未コミットの編集は新しい worktree に伝わらない。よくある流れ
        // （「コードを少し編集してから、レビュー/テスト用エージェントに見てもらう」）だと、サブエージェントが編集前の
        // HEAD に対して黙って動き、もっともらしい結果を返してしまう。拒否することで、ユーザーに先に commit / stash させる。
        // 代案（Arena のように未コミット状態を重ねる）はフェーズ B の範囲外。
        let parentDirty = false;
        try {
          parentDirty = await wtService.hasWorktreeChanges(projectRoot);
        } catch (error) {
          debugLogger.warn(
            `[Agent] hasWorktreeChanges failed at ${projectRoot}: ${error}`,
          );
          // Fail-closed: assume dirty so we refuse rather than
          // silently launch a subagent against a possibly-stale tree.
          // 安全側に倒す: 変更ありとみなし、古いかもしれないツリーでサブエージェントを黙って起動するより拒否を選ぶ。
          parentDirty = true;
        }
        if (parentDirty) {
          return failWorktreeProvisioning(
            `Failed to set up worktree isolation: parent working tree at ` +
              `${projectRoot} has uncommitted changes that would not ` +
              `propagate into the isolated worktree. The subagent would ` +
              `see the prior HEAD instead of your current state. Commit ` +
              `or stash the changes, then call the agent again.`,
          );
        }

        const slug = generateAgentWorktreeSlug();
        // Anchor the isolation worktree to the parent's currently
        // checked-out branch. Without an explicit base,
        // `createUserWorktree` falls back to whichever branch the main
        // working tree happens to be on — which silently becomes `main`
        // when the user invoked the agent from a feature branch, from
        // inside another user worktree, or from a detached HEAD set up
        // by the test harness. The subagent would then see the wrong
        // code and produce diffs against an unrelated baseline.
        // 隔離 worktree を、親が現在チェックアウトしているブランチに固定する。明示的な base が無いと、
        // `createUserWorktree` はメインの作業ツリーがたまたま載っているブランチにフォールバックする — ユーザーが
        // フィーチャーブランチから、別のユーザー worktree の中から、あるいはテストハーネスが作った detached HEAD から
        // エージェントを呼んだ場合、それは黙って `main` になってしまう。するとサブエージェントは間違ったコードを見て、
        // 無関係な基準に対する差分を作ってしまう。
        let parentBranch: string | undefined;
        try {
          parentBranch = await wtService.getCurrentBranch();
        } catch (error) {
          // Best-effort: leave undefined so createUserWorktree's own
          // fallback runs. A debug log lets operators see when we hit
          // the fallback path.
          // ベストエフォート: undefined のままにして createUserWorktree 自身のフォールバックを走らせる。
          // ログによって、運用者がフォールバック経路に入ったことを確認できる。
          debugLogger.warn(
            `[Agent] getCurrentBranch failed at ${projectRoot}: ${error}`,
          );
        }
        const created = await wtService.createUserWorktree(slug, parentBranch, {
          symlinkDirectories: this.config.getWorktreeSymlinkDirectories(),
        });
        if (!created.success || !created.worktree) {
          return failWorktreeProvisioning(
            `Failed to create isolation worktree: ${created.error ?? 'unknown error'}`,
          );
        }
        worktreeIsolation = {
          slug,
          path: created.worktree.path,
          branch: created.worktree.branch,
          repoRoot: projectRoot,
          worktreeRoot,
        };

        // Tag the isolation worktree with the parent session id for
        // consistency with `enter_worktree` (ownership-aware
        // `exit_worktree` refuses to drop worktrees from other
        // sessions). Best-effort.
        // `enter_worktree` と一貫させるため、隔離 worktree に親セッション ID の印を付ける（所有者を意識する
        // `exit_worktree` は他セッションの worktree の削除を拒否する）。ベストエフォート。
        try {
          await writeWorktreeSessionMarker(
            created.worktree.path,
            this.config.getSessionId(),
          );
        } catch (error) {
          debugLogger.warn(
            `[Agent] failed to write session marker at ${created.worktree.path}: ${error}`,
          );
        }
      }

      // Resolve the subagent's permission mode before creating it
      // サブエージェントを作成する前に、その権限モードを解決する
      // 【補足】isCodex: 外部エグゼキューターが Codex（OpenAI の CLI エージェント）の場合。
      const isCodex = subagentConfig.executor?.kind === 'codex';
      // An agent a granted fix agent starts takes the session's own mode:
      // the grant is that agent's, not one for whatever it launches.
      // 許可を得た修正エージェントが起動したエージェントは、セッション本来のモードを使う: 許可はその修正エージェントの
      // ものであり、それが起動する何かのためのものではない。
      const parentApprovalMode =
        isCodex || isUnattendedFixConfig(this.config)
          ? this.config.getSessionApprovalMode()
          : this.config.getApprovalMode();
      // The fix agent of a watch whose user let its commands run without
      // asking (`autofix_pr` `unattended`), its watch checked again now: a
      // general-purpose agent the session itself starts in that worktree,
      // never one a subagent starts. Plan mode stays plan mode.
      // ユーザーがコマンドを確認なしで実行させることを許可した（`autofix_pr` の `unattended`）監視の修正エージェントかどうか。
      // その監視は今ここで再確認する: セッション自身がその worktree で起動した general-purpose エージェントに限り、
      // サブエージェントが起動したものは対象外。プランモードはプランモードのまま。
      // 【補足】true になると下で権限モードが YOLO（全自動承認）になるため、条件は厳格に組まれている。
      const unattendedFixes =
        !isCodex &&
        worktreeIsolation?.externallyManaged === true &&
        this.params.subagent_type?.toLowerCase() === 'general-purpose' &&
        // The built-in one: a project's or user's definition of that name may
        // run another executor, which no deny rule of this session reaches.
        // 組み込みのものに限る: プロジェクトやユーザーが同名で定義したものは別のエグゼキューターで動く可能性があり、
        // そこにはこのセッションの拒否ルールが届かない。
        subagentConfig.isBuiltin === true &&
        !subagentConfig.executor &&
        getCurrentAgentId() === null &&
        parentApprovalMode !== ApprovalMode.PLAN &&
        this.config.isTrustedFolder() &&
        (await hasUnattendedFixGrant(
          this.config.getSessionId(),
          worktreeIsolation.path,
          signal ?? new AbortController().signal,
        ));
      if (backgroundFixRequested) {
        // Never in the background without the grant: a background agent
        // cannot ask, and the round runs a fix that asks in the foreground.
        // 許可なしでは決してバックグラウンドにしない: バックグラウンドエージェントは確認を求められず、確認が必要な修正は
        // ラウンドがフォアグラウンドで実行する。
        if (!unattendedFixes) {
          return failWorktreeProvisioning(
            'Error: this fix no longer runs without asking (the watch changed, the session is in plan mode or an untrusted folder, the general-purpose agent here is not the built-in one, or an agent rather than the session started it): run it in the foreground, without "run_in_background".',
          );
        }
        try {
          backgroundFix = await openBackgroundFix(
            this.config.getSessionId(),
            worktreeIsolation!.path,
            signal ?? new AbortController().signal,
          );
        } catch (error) {
          return failWorktreeProvisioning(
            `Error: the background fix cannot start: ${error instanceof Error ? error.message : String(error)}.`,
          );
        }
      }
      // Codex has no Qwen classifier: native writes need an explicit grant,
      // not an intermediate subagent's implicit auto-edit or fork yolo mode.
      // Codex には Qwen の分類器が無い: ネイティブの書き込みには明示的な許可が必要で、中間のサブエージェントの暗黙の
      // auto-edit やフォークの yolo モードで代用してはならない（そのため AUTO は DEFAULT に読み替える）。
      const ungrantedMode = resolveSubagentApprovalMode(
        isCodex && parentApprovalMode === ApprovalMode.AUTO
          ? ApprovalMode.DEFAULT
          : parentApprovalMode,
        subagentConfig.approvalMode ??
          (isCodex ? parentApprovalMode : undefined),
        this.config.isTrustedFolder(),
      );
      const resolvedMode = unattendedFixes
        ? PermissionMode.Yolo
        : ungrantedMode;
      const resolvedApprovalMode = permissionModeToApprovalMode(resolvedMode);
      // ALWAYS produce a child Config via an overlay, even when the
      // approval mode is identical to the parent. Subagents must run
      // against an isolated FileReadCache so a parent's prior_read
      // entries cannot satisfy enforcement on a path the subagent's
      // transcript never contained — see the per-Config own-property
      // machinery in `Config.getFileReadCache()`. Reusing
      // `this.config` directly here would short-circuit that
      // isolation for the same-mode path, which is the common case.
      //
      // The override also rebuilds its own tool registry so core
      // tools (`EditTool` / `WriteFileTool` / `ReadFileTool`) are
      // bound to the override Config rather than the parent. Without
      // that rebuild, the parent's cached tool instances continue to
      // resolve `this.config` to the parent, reaching the parent's
      // FileReadCache rather than the subagent's. See
      // `createApprovalModeOverride` above for details.
      //
      // 日本語
      // 承認モードが親と同じでも、「必ず」オーバーレイで子の Config を作る。サブエージェントは独立した FileReadCache
      // （ファイル読み取り済みかを記録するキャッシュ）で動かなければならず、親の prior_read（既読）エントリが、
      // サブエージェントのトランスクリプトに一度も現れていないパスに対する強制チェックを満たしてしまってはならない —
      // `Config.getFileReadCache()` の Config ごとの own プロパティの仕組みを参照。ここで `this.config` を直接再利用すると、
      // よくあるケースである同一モードの経路でその隔離が素通りになる。
      //
      // 上書き Config は自前のツールレジストリも再構築し、コアツール（`EditTool` / `WriteFileTool` / `ReadFileTool`）が
      // 親ではなく上書き Config に束縛されるようにする。その再構築が無いと、親のキャッシュ済みツールインスタンスは
      // `this.config` を親に解決し続け、サブエージェントではなく親の FileReadCache を参照してしまう。詳細は上の
      // `createApprovalModeOverride` を参照。
      // 【補足】Config の重ね方: this.config →（worktree なら）worktreeConfig →（コンテナなら）executionConfig →
      // 承認モード上書きの agentConfig、の順に派生させる。
      const worktreeConfig = worktreeIsolation
        ? deriveWorktreeConfig(this.config, worktreeIsolation.path, {
            customIgnoreFiles:
              this.config.getFileFilteringOptions().customIgnoreFiles,
          })
        : this.config;
      if (worktreeIsolation) {
        // The approval wrapper built below forwards revision mutations
        // to its base; this wrapper must keep them flowing to the root
        // Config (see installSessionWorkflowRevisionWriteThrough).
        // 下で作る承認用ラッパーは改訂の変更をその base に転送する。このラッパーも、それがルートの Config まで
        // 流れ続けるようにしなければならない（installSessionWorkflowRevisionWriteThrough を参照）。
        installSessionWorkflowRevisionWriteThrough(worktreeConfig, this.config);
      }
      let executionConfig = worktreeConfig;
      // 【補足】コンテナ実行の場合: 実パス（realpath）で作業ディレクトリを固定した Config を作り、ホストが提供する
      // ファクトリでコンテナ実行環境を非同期に生成する。生成後は中断時に破棄するよう結び付け、子の Config からは
      // フックを無効化し、入れ子のコンテナ生成もできないようにする。
      if (this.executionBackend === 'container') {
        executionConfig = deriveWorktreeConfig(
          worktreeConfig,
          await realpath(worktreeConfig.getWorkingDir()),
          {
            customIgnoreFiles:
              this.config.getFileFilteringOptions().customIgnoreFiles,
          },
        );
        installSessionWorkflowRevisionWriteThrough(
          executionConfig,
          worktreeConfig,
        );
        const pendingEnvironment =
          this.config.getExecutionEnvironmentFactory()!(
            executionConfig,
            signal ?? new AbortController().signal,
          );
        unregisterExecutionEnvironment =
          this.config.registerExecutionEnvironment?.(pendingEnvironment);
        try {
          executionEnvironment = await pendingEnvironment;
        } catch (error) {
          if (!(error instanceof ExecutionCleanupError))
            unregisterExecutionEnvironment?.();
          throw error;
        }
        bindExecutionAbort(signal);
        signal?.throwIfAborted();
        executionConfig = deriveConfig(executionConfig, {
          getExecutionEnvironment: () => executionEnvironment,
          getExecutionEnvironmentFactory: () => undefined,
          getDisableAllHooks: () => true,
          getHookSystem: () => undefined,
        });
        installSessionWorkflowRevisionWriteThrough(
          executionConfig,
          worktreeConfig,
        );
      }
      const { config: agentConfig, cleanup } = await createApprovalModeOverride(
        executionConfig,
        resolvedApprovalMode,
        { externalExecutor: subagentConfig.executor !== undefined },
      );
      restoreParentPM = cleanup;
      if (unattendedFixes) markUnattendedFixConfig(agentConfig);

      // Date.now() alone collides when two parallel background agents of the
      // same type land in the same ms; the registry is keyed by agentId.
      // Date.now() だけだと、同じ種類の並列バックグラウンドエージェントが同じミリ秒に起動したとき衝突する。
      // レジストリは agentId をキーにしているので、ツール呼び出し ID（無ければ UUID の先頭 8 文字）を使う。
      const agentIdSuffix = this.callId ?? randomUUID().slice(0, 8);
      const launchDepth = childLaunchDepth();
      const hookOpts = {
        agentId: `${subagentConfig.name}-${agentIdSuffix}`,
        // Resolved config name, not the raw requested type. Hooks, spans, task
        // rows, and the meta sidecar all read this field.
        // 要求された生の種類名ではなく、解決済みの設定名。フック、スパン、タスク行、メタのサイドカーがすべてこれを読む。
        agentType: subagentConfig.name,
        resolvedMode,
        externalExecutor: subagentConfig.executor !== undefined,
        signal,
        updateOutput,
      };

      // 【補足】権限の浮上（bubble）: バックグラウンド + 定義が bubble モード + 対話モードのときだけ、確認要求を
      // 親セッションの Background-tasks UI に出す。それ以外のバックグラウンドは確認が必要な呼び出しを自動拒否する。
      const shouldBubble = Boolean(
        shouldRunInBackground &&
          subagentConfig.approvalMode === BUBBLE_APPROVAL_MODE &&
          this.config.isInteractive(),
      );
      if (shouldRunInBackground) {
        stampBackgroundPromptPolicy(agentConfig, shouldBubble);
      }

      // Background agents need a dedicated emitter so their transcript never
      // receives events from concurrent agents using the parent tool emitter.
      // Choose it before construction so every launch creates exactly one
      // runtime; the old background branch constructed a second runtime and
      // leaked the first one.
      // バックグラウンドエージェントには専用のエミッターが必要で、そのトランスクリプトが、親のツール用エミッターを使う
      // 並行エージェントからのイベントを受け取らないようにする。構築前に選んでおくことで、どの起動でもランタイムを
      // ちょうど 1 つだけ作る。以前のバックグラウンド分岐は 2 つ目のランタイムを作り、1 つ目を漏らしていた。
      const backgroundEventEmitter = shouldRunInBackground
        ? new AgentEventEmitter()
        : undefined;

      // Create the subagent. Fork bypasses SubagentManager because its runtime
      // configs are synthesized from the parent's cache-safe params.
      // サブエージェントを作成する。フォークは実行時設定を親のキャッシュ安全なパラメータから合成するので、
      // SubagentManager を経由しない。
      let subagent: SubagentExecutor;
      let taskPrompt: string;
      let initialMessages: Content[] | undefined;
      let toolConfig: ToolConfig | undefined;

      // Per-spawn cleanup the subagent manager returns. The caller MUST
      // invoke this in the same `finally` block that wraps `execute()` —
      // see SubagentManager.createAgentHeadless's JSDoc for the leak
      // scenarios it covers (ephemeral HookRegistry entries, force-rebuilt
      // ToolRegistry owning per-agent MCP child processes / sockets).
      // Fork subagents share the parent's lifecycle and need no per-spawn
      // dispose, so this stays undefined on the fork path.
      // サブエージェントマネージャーが返す、起動ごとの後片付け関数。呼び出し側は `execute()` を包むのと同じ `finally`
      // ブロックで必ずこれを呼ぶこと — 対象となる漏れのシナリオ（一時的な HookRegistry のエントリ、エージェントごとの
      // MCP 子プロセス/ソケットを持つ強制再構築された ToolRegistry）は SubagentManager.createAgentHeadless の JSDoc を参照。
      // フォークのサブエージェントは親とライフサイクルを共有し、起動ごとの破棄は不要なので、フォーク経路では undefined のまま。
      let subagentDispose: (() => Promise<void>) | undefined;
      if (isFork) {
        const fork = await this.createForkSubagent(
          agentConfig,
          backgroundEventEmitter,
          hookOpts.agentId,
          parentRequest,
        );
        subagent = fork.subagent;
        taskPrompt = fork.taskPrompt;
        initialMessages = fork.initialMessages;
        toolConfig = fork.toolConfig;
      } else {
        const result = await this.subagentManager.createAgentHeadless(
          subagentConfig,
          agentConfig,
          {
            eventEmitter: backgroundEventEmitter ?? this.eventEmitter,
            taskName: this.params.description,
            subagentId: hookOpts.agentId,
            ...(shouldRunInBackground && subagentModelId
              ? { modelConfigOverrides: { model: subagentModelId } }
              : {}),
            ...(shouldRunInBackground && subagentRuntimeAuthOverrides
              ? { runtimeAuthOverrides: subagentRuntimeAuthOverrides }
              : {}),
          },
        );
        subagent = result.subagent;
        subagentDispose = result.dispose;
        taskPrompt = this.params.prompt;
      }
      // 【補足】フォアグラウンドでは、実際にランタイムが使うエミッターに表示更新用リスナーを付ける
      // （バックグラウンドは上で既に setupEventListeners 済み）。
      const runtimeEventEmitter =
        subagent.getCore().getEventEmitter?.() ?? this.eventEmitter;
      if (!shouldRunInBackground) {
        this.setupEventListeners(
          updateOutput,
          sessionWorkflowAgent,
          runtimeEventEmitter,
        );
      }

      // ── Optional worktree isolation (Phase 3: notice to prompt) ───
      // Prepend a notice to the task prompt telling the subagent it is
      // operating in an isolated worktree. The mechanical isolation
      // above guarantees correctness; the notice reduces user-visible
      // surprises when the model summarises file paths.
      //
      // "parent cwd" is the parent agent's actual `getTargetDir()` —
      // the directory the inherited conversation context speaks from.
      // Using the repo top-level here would mistranslate paths the
      // parent referenced as `./packages/core/foo` when the parent
      // was running from `packages/core/`. Round-5 review caught this:
      // the model's mental map is the parent's cwd, not the repo root.
      //
      // 日本語
      // ─── 省略可能な worktree 隔離（フェーズ 3: プロンプトへの通知）───
      // タスクプロンプトの先頭に、サブエージェントが隔離 worktree で動いていることを伝える通知を付ける。正しさは上の
      // 機械的な隔離が保証しており、この通知はモデルがファイルパスを要約するときのユーザーから見た驚きを減らすためのもの。
      //
      // 「親の cwd」は親エージェントの実際の `getTargetDir()` — 引き継いだ会話コンテキストが前提としているディレクトリ。
      // ここでリポジトリのトップを使うと、親が `packages/core/` から動いていたときに `./packages/core/foo` として
      // 参照したパスを誤変換してしまう。第 5 ラウンドのレビューで指摘: モデルの頭の中の地図は親の cwd であり、
      // リポジトリのルートではない。
      if (worktreeIsolation) {
        // A caller-owned worktree (working_dir) is the code the agent was asked
        // to work on, not a provisioned copy of the parent's tree, so it gets a
        // narrower notice. The isolation notice's "translate the parent's
        // paths" / "re-read what the parent changed" guidance would contradict
        // the caller's own instructions (e.g. /review tells its agents not to
        // `cd` or prefix absolute paths).
        // 呼び出し側所有の worktree（working_dir）は、エージェントが作業を頼まれたコードそのものであって、親のツリーの
        // 用意されたコピーではないので、より限定的な通知を使う。隔離用通知の「親のパスを変換せよ」「親が変更したものを
        // 読み直せ」という案内は、呼び出し側自身の指示（例: /review はエージェントに `cd` や絶対パスの付与をしないよう
        // 指示する）と矛盾してしまう。
        const notice = worktreeIsolation.externallyManaged
          ? buildPinnedWorktreeNotice(worktreeIsolation.path)
          : buildWorktreeNotice(
              this.config.getTargetDir(),
              worktreeIsolation.path,
            );
        taskPrompt = `${notice}\n\n${taskPrompt}`;
      }

      // 【補足】ContextState はシステムプロンプト等のテンプレート変数（${task_prompt} など）に値を渡す入れ物。
      const contextState = new ContextState();
      contextState.set('task_prompt', taskPrompt);
      // Always set hook_context so ${hook_context} in systemPrompt does not
      // throw when no hook is configured or the hook returns no additional context.
      // フック未設定やフックが追加コンテキストを返さない場合でも ${hook_context} の展開が例外にならないよう、常に設定する。
      contextState.set('hook_context', '');

      // ── Background (async) execution path ──────────────────────
      // ─── バックグラウンド（非同期）実行経路 ───
      // 【補足】コンテナ環境の用意中に中断やセッション終了が起きていたら、ここで打ち切る。
      if (executionEnvironment) {
        signal?.throwIfAborted();
        if (!this.config.getExecutionEnvironmentFactory()) {
          throw new Error('Session shut down during container setup.');
        }
      }
      if (shouldRunInBackground) {
        // Fire SubagentStart hook before background launch
        // バックグラウンド起動の前に SubagentStart フックを発火する
        const hookSystem = executionEnvironment
          ? undefined
          : this.config.getHookSystem();
        let subagentStartHookCompleted = false;
        if (hookSystem) {
          try {
            const startHookOutput = await hookSystem.fireSubagentStartEvent(
              hookOpts.agentId,
              hookOpts.agentType,
              resolvedMode,
              signal,
            );
            const additionalContext = startHookOutput?.getAdditionalContext();
            if (additionalContext) {
              contextState.set('hook_context', additionalContext);
            }
            subagentStartHookCompleted = true;
          } catch (hookError) {
            debugLogger.warn(
              `[Agent] SubagentStart hook failed, continuing execution: ${hookError}`,
            );
          }
        }

        // Create an independent AbortController — background agents
        // survive ESC cancellation of the parent's current turn.
        // 独立した AbortController を作る — バックグラウンドエージェントは、親の現在のターンが ESC で取り消されても生き残る。
        // 【補足】親の signal ではなくこの専用コントローラで中断を管理する（task_stop 等から abort される）。
        const bgAbortController = new AbortController();
        bindExecutionAbort(bgAbortController.signal);

        // Background agents have no inline UI, so a tool call that still needs
        // confirmation is by default auto-denied rather than auto-approved
        // (YOLO). PermissionRequest hooks still run and can override. When the
        // agent's definition uses `approvalMode: bubble` AND the session is
        // interactive, we instead let the normal approval path open (emitting
        // TOOL_WAITING_APPROVAL) and surface the prompt in the parent session's
        // Background tasks UI — see `registry.bridgeApprovalEvents` below.
        // Non-interactive sessions can't answer, so they keep auto-deny.
        // (`bubble` resolves to `default` run behavior, so the resolved mode
        // already requires confirmation — this only flips deny → surface.)
        // Register in the background task registry only AFTER init succeeds —
        // if construction throws, a pre-registered phantom 'running' entry
        // would hang the non-interactive hold-back loop forever.
        //
        // 日本語
        // バックグラウンドエージェントにはインライン UI が無いので、確認が必要なツール呼び出しは既定で自動「拒否」される
        // （YOLO のような自動承認ではない）。PermissionRequest フックは引き続き動き、判定を上書きできる。エージェント定義が
        // `approvalMode: bubble` を使い、かつセッションが対話モードの場合は、通常の承認経路を開いて（TOOL_WAITING_APPROVAL を
        // 発火し）、確認要求を親セッションの Background tasks UI に表示する — 下の `registry.bridgeApprovalEvents` を参照。
        // 非対話セッションは答えられないので自動拒否のまま。（`bubble` は `default` の実行挙動に解決されるので、解決済みモードは
        // すでに確認を要求する — これは「拒否 → 表示」を切り替えるだけ。）
        // バックグラウンドタスクレジストリへの登録は初期化が成功した「後に」だけ行う — 構築が例外を投げた場合、先に登録した
        // 幻の 'running' エントリが、非対話モードの待機ループを永遠にぶら下げてしまうため。
        const bgEventEmitter = backgroundEventEmitter!;
        const bgSubagent = subagent;
        const bgInitialMessages = initialMessages;
        const bgTaskPrompt = taskPrompt;
        const bgToolConfig = toolConfig;
        const bgSubagentDispose = subagentDispose;

        const registry = this.config.getBackgroundTaskRegistry();

        // 【補足】バックグラウンドエージェントのトランスクリプト（JSONL）とメタ情報（.meta.json）の保存先を決める。
        // これらは再開（resume）や詳細ダイアログ表示、セッション復元に使われる。
        const projectDir = this.config.storage.getProjectDir();
        const sessionId = this.config.getSessionId();
        const { jsonlPath, options: transcriptAttachOptions } =
          buildAgentTranscriptAttach(this.config, hookOpts.agentId, {
            agentName: subagentConfig.name,
            agentColor: subagentConfig.color,
            // Seed the JSONL with the launching prompt so the transcript is
            // self-describing — readers don't need to consult .meta.json to
            // know what the agent was asked to do.
            // 起動時のプロンプトを JSONL の先頭に入れ、トランスクリプト単体で内容が分かるようにする — 読み手が
            // エージェントへの依頼内容を知るために .meta.json を見る必要がない。
            initialUserPrompt: this.params.prompt,
            bootstrapHistory: isFork ? bgInitialMessages : undefined,
            launchTaskPrompt: isFork ? bgTaskPrompt : undefined,
          });
        const metaPath = getAgentMetaPath(
          projectDir,
          sessionId,
          hookOpts.agentId,
        );
        try {
          // Register before writing the meta sidecar — see the matching
          // foreground call below for the full rationale. Keeping the
          // order symmetric here guards the background path against the
          // same orphaned-meta hazard if register() throws.
          // メタのサイドカーを書く前に登録する — 詳しい理由は下の対応するフォアグラウンドの呼び出しを参照。ここでも順序を
          // 対称にしておくことで、register() が例外を投げた場合の「孤児になったメタ」の危険からバックグラウンド経路を守る。
          const registerOptions = backgroundSlotReservation
            ? { slotReservation: backgroundSlotReservation }
            : {};
          signal?.throwIfAborted();
          registry.register(
            {
              agentId: hookOpts.agentId,
              description: this.params.description,
              subagentType: subagentConfig.name,
              // Concrete model ID for per-model concurrency accounting; the
              // slot reservation above was taken against this same model.
              // モデルごとの同時実行数の集計用の具体的なモデル ID。上の枠予約もこの同じモデルに対して行っている。
              model: subagentModelId,
              isBackgrounded: true,
              workspacePinned: Boolean(
                worktreeIsolation || executionEnvironment,
              ),
              status: 'running',
              startTime: Date.now(),
              abortController: bgAbortController,
              toolUseId: this.callId,
              prompt: this.params.prompt,
              outputFile: jsonlPath,
              metaPath,
              // Nested-agent lineage (mirrors the meta sidecar); register()
              // resolves the parent's display name from parentAgentId.
              // ネストしたエージェントの系譜（メタのサイドカーと同じ）。register() は parentAgentId から親の表示名を解決する。
              parentAgentId: backgroundOwnerId,
              depth: launchDepth,
              // A background fix's block is its saved record's, read by every
              // revival and resume: the entry's would refuse its own inputs
              // (a Monitor it starts) while it runs.
              // バックグラウンド修正の継続ブロックは保存レコード側に置き、復活・再開のたびにそこから読む: エントリ側に
              // 置くと、実行中に自分自身への入力（それが起動した Monitor からのもの）まで拒否してしまう。
              resumeBlockedReason: bgSubagent.continuationBlockedReason,
              ...(backgroundFix
                ? {
                    // Its brief alone drives it: no message reaches it.
                    // 起動時の指示だけで動く: メッセージは一切届かない。
                    messagesBlockedReason: BACKGROUND_FIX_CONTINUATION_BLOCKED,
                    notificationFollowUp: endBackgroundFixFollowUp(
                      backgroundFix,
                      registry,
                      hookOpts.agentId,
                    ),
                  }
                : {}),
            },
            registerOptions,
          );
          backgroundSlotReservationConsumed = true;
          backgroundSlotReservation = undefined;
          if (backgroundFix) {
            const fixAgentId = hookOpts.agentId;
            backgroundFix.attach(
              fixAgentId,
              (notify) => registry.cancel(fixAgentId, { notify }),
              // An agent it starts records it as parent: its own, too, at
              // any depth the session allows.
              // それが起動したエージェントは自分を親として記録する: セッションが許すどの深さでも、自分の子孫は自分のもの。
              // 【補足】callerAgentId の祖先をたどり、修正エージェント自身に行き着けば true（循環防止に seen を使う）。
              (callerAgentId) => {
                const seen = new Set<string>();
                let id = registry.get(callerAgentId)?.parentAgentId;
                while (id && !seen.has(id)) {
                  if (id === fixAgentId) return true;
                  seen.add(id);
                  id = registry.get(id)?.parentAgentId;
                }
                return false;
              },
            );
            backgroundFixAttached = true;
          }
        } catch (error) {
          // 【補足】登録に失敗した場合の巻き戻し: 枠を返却し、中断し、開始済みなら Stop フックを発火し、worktree を
          // 片付け、ツールレジストリ（MCP 子プロセス等）を停止し、親の権限状態を戻してから失敗結果を返す。
          const errorMessage =
            error instanceof Error ? error.message : String(error);
          releaseBackgroundSlotReservation();
          bgAbortController.abort();

          if (hookSystem && subagentStartHookCompleted) {
            try {
              await hookSystem.fireSubagentStopEvent(
                hookOpts.agentId,
                hookOpts.agentType,
                jsonlPath,
                bgSubagent.getFinalText(),
                false,
                resolvedMode,
                signal,
              );
            } catch (hookError) {
              debugLogger.warn(
                `[Agent] SubagentStop hook after background registration failure failed: ${hookError}`,
              );
            }
          }

          let wtSuffix = '';
          try {
            wtSuffix = formatWorktreeSuffix(await cleanupWorktreeIsolation());
          } catch (cleanupError) {
            debugLogger.warn(
              `[Agent] Worktree cleanup after background registration failure failed: ${cleanupError}`,
            );
            wtSuffix = formatExecutionCleanupFailure(cleanupError);
          }

          this.updateDisplay(
            {
              status: 'failed',
              terminateReason: errorMessage,
            },
            updateOutput,
          );
          void agentConfig
            .getToolRegistry()
            .stop()
            .catch((stopError) => {
              debugLogger.warn(
                `[Agent] ToolRegistry stop after background registration failure failed: ${stopError}`,
              );
            });
          void bgSubagentDispose?.().catch(() => {});
          restoreParentPM();
          return {
            llmContent: `${errorMessage}${wtSuffix}`,
            error: { message: `${errorMessage}${wtSuffix}` },
            returnDisplay: this.currentDisplay!,
          };
        }
        const { cleanup: cleanupJsonl } = attachJsonlTranscriptWriter(
          bgEventEmitter,
          jsonlPath,
          transcriptAttachOptions,
        );
        writeAgentMeta(metaPath, {
          agentId: hookOpts.agentId,
          agentType: hookOpts.agentType,
          description: this.params.description,
          parentSessionId: sessionId,
          toolUseId: this.callId,
          // Populated when a subagent (whose reasoning loop is wrapped in
          // runWithAgentContext below) launches a nested agent. Null at
          // top-level launches from the user session.
          // サブエージェント（その推論ループは下の runWithAgentContext で包まれる）がネストしたエージェントを起動したときに
          // 値が入る。ユーザーセッションからのトップレベル起動では null。
          parentAgentId: backgroundOwnerId,
          createdAt: new Date().toISOString(),
          status: 'running',
          ...(sessionWorkflowAgent ? { sessionWorkflow: true } : {}),
          isBackgrounded: true,
          isolation: executionEnvironment ? 'container' : this.params.isolation,
          executionBackend: this.executionBackend,
          workspaceIsolation: executionEnvironment
            ? this.params.isolation
            : undefined,
          lastUpdatedAt: new Date().toISOString(),
          // A background fix never runs again: its saved record keeps the
          // mode it would have had without the grant, and why it is never
          // resumed.
          // バックグラウンド修正は二度と実行されない: その保存レコードには、許可が無かった場合のモードと、決して再開されない
          // 理由を残す。
          resolvedApprovalMode: backgroundFix
            ? permissionModeToApprovalMode(ungrantedMode)
            : resolvedApprovalMode,
          ...(backgroundFix
            ? { resumeBlockedReason: BACKGROUND_FIX_CONTINUATION_BLOCKED }
            : {}),
          ...(isFork &&
          (this.params.fork_tools !== undefined ||
            this.forkProfile !== undefined) &&
          bgToolConfig?.executionAllowedTools !== undefined
            ? {
                executionAllowedTools: [...bgToolConfig.executionAllowedTools],
              }
            : {}),
          // Unlike the allowlist above, the blocklist persists whenever the
          // fork carries one — it also bounds plain forks whose allowlist is
          // rebuilt from the live parent surface on resume.
          // 上の許可リストと違い、禁止リストはフォークが持っていれば常に保存する — 再開時に許可リストを実行中の親の
          // ツール群から作り直す、制限なしのフォークにも上限をかけるため。
          ...(isFork && bgToolConfig?.disallowedTools?.length
            ? { disallowedTools: [...bgToolConfig.disallowedTools] }
            : {}),
          executor: subagentConfig.executor?.kind,
          persistedCliFlags:
            subagentConfig.executor !== undefined
              ? undefined
              : capturePersistedCliFlags(
                  this.config,
                  backgroundFix
                    ? permissionModeToApprovalMode(ungrantedMode)
                    : resolvedApprovalMode,
                  bgSubagent.getCore().modelConfig.model,
                  bgSubagent.getCore().runtimeView?.contentGeneratorConfig ??
                    subagentRuntimeAuthOverrides,
                ),
          subagentName: subagentConfig.name,
          agentColor: subagentConfig.color,
          resumeCount: 0,
          // Persisted so resume restores the original nesting level; see
          // childLaunchDepth() for the rationale.
          // 再開時に元のネストの深さを復元できるよう保存する。理由は childLaunchDepth() を参照。
          depth: launchDepth,
          model: subagentModelId,
        });

        this.updateDisplay({ subagentSessionReady: true }, updateOutput);

        // Subscribe to the subagent's tool-call event stream so the
        // detail dialog's Progress section reflects live activity. We
        // capture the unsubscribe fn and call it when the agent
        // terminates (success, failure, or cancel) to avoid holding the
        // event emitter after the agent is gone.
        // サブエージェントのツール呼び出しイベントを購読し、詳細ダイアログの Progress 欄に実際の動きを反映する。購読解除の
        // 関数を保持しておき、エージェント終了時（成功・失敗・取り消し）に呼んで、エージェント消滅後もエミッターを握り続けない
        // ようにする。
        const bgEmitter = bgSubagent.getCore().getEventEmitter();
        // Local counter of tool invocations that have been *started*. The
        // core's executionStats.totalToolCalls only increments when a tool
        // result arrives, so using it as the live toolUses number leaves the
        // subtitle one behind the Progress list while a tool is in flight.
        // Tracking TOOL_CALL ourselves keeps the subtitle in sync with the
        // rows the user actually sees.
        // 「開始された」ツール呼び出しのローカルカウンタ。コアの executionStats.totalToolCalls はツール結果が届いたときに
        // しか増えないので、それを実行中の toolUses として使うと、ツール実行中は副題が Progress 一覧より 1 つ遅れる。
        // TOOL_CALL を自分で数えることで、副題をユーザーが実際に見ている行と一致させる。
        let liveToolCallCount = 0;
        const refreshLiveStats = () => {
          const entry = registry.get(hookOpts.agentId);
          if (
            !entry ||
            entry.status !== 'running' ||
            subagentConfig.executor !== undefined
          )
            return;
          const summary = bgSubagent.getExecutionSummary();
          entry.stats = {
            totalTokens: summary.totalTokens,
            outputTokens: summary.outputTokens,
            toolUses: liveToolCallCount,
            durationMs: summary.totalDurationMs,
          };
        };
        const onToolCall = (event: AgentToolCallEvent) => {
          liveToolCallCount += 1;
          refreshLiveStats();
          registry.appendActivity(hookOpts.agentId, {
            name: event.name,
            description: event.description,
            at: event.timestamp,
          });
        };
        const onUsageMetadata = () => {
          refreshLiveStats();
        };
        bgEmitter.on(AgentEventType.TOOL_CALL, onToolCall);
        bgEmitter.on(AgentEventType.USAGE_METADATA, onUsageMetadata);

        // Bridge permission prompts to the parent session's Background tasks
        // UI when bubbling is enabled. No-op subscription otherwise (the
        // scheduler auto-denies before any TOOL_WAITING_APPROVAL fires), but
        // we only wire it when enabled to keep the emitter free of dead
        // listeners.
        // 浮上（bubbling）が有効なら、権限確認を親セッションの Background tasks UI へ橋渡しする。無効なら購読しても
        // 何も起きない（スケジューラが TOOL_WAITING_APPROVAL の発火前に自動拒否する）が、エミッターに無駄なリスナーを
        // 残さないよう、有効なときだけ配線する。
        const cleanupApprovalBridge = shouldBubble
          ? registry.bridgeApprovalEvents(hookOpts.agentId, bgEmitter)
          : undefined;

        const cleanupOwnedMonitorNotifications =
          bgSubagent.continuationBlockedReason
            ? () => {}
            : this.registerOwnedMonitorNotifications(
                hookOpts.agentId,
                (input) => registry.queueExternalInput(hookOpts.agentId, input),
                () => registry.wakeExternalInputWaiters(hookOpts.agentId),
              );

        // Wire external message drain so SendMessage and owned Monitor
        // notifications can inject inputs between tool rounds.
        // 外部メッセージの取り出しを配線し、SendMessage や自分が所有する Monitor の通知が、ツールラウンドの合間に入力を
        // 差し込めるようにする。
        // 【補足】Provider: 溜まったメッセージを取り出す / Waiter: 届くまで待つ / WaitPredicate: 実行中の Monitor が
        // あるなら（通知が来うるので）ターン終了後も待機を続けるかの判定。
        if (!bgSubagent.continuationBlockedReason) {
          bgSubagent.setExternalMessageProvider(() =>
            registry.drainMessages(hookOpts.agentId),
          );
          bgSubagent.setExternalMessageWaiter?.((waitSignal) =>
            registry.waitForMessages(hookOpts.agentId, waitSignal),
          );
          bgSubagent.setExternalMessageWaitPredicate?.(() =>
            this.config
              .getMonitorRegistry()
              .hasRunningForOwner(hookOpts.agentId),
          );
        }

        const getCompletionStats = () => {
          // The shared summary requires known token counts. Keep external
          // usage absent rather than describing an unmetered run as free.
          // 共通の要約には既知のトークン数が必要。計測されていない実行を「無料」と表現するより、外部エグゼキューターの
          // 使用量は「無し」にしておく。
          if (subagentConfig.executor !== undefined) return undefined;
          const summary = bgSubagent.getExecutionSummary();
          return {
            totalTokens: summary.totalTokens,
            outputTokens: summary.outputTokens,
            toolUses: liveToolCallCount,
            durationMs: summary.totalDurationMs,
          };
        };

        // Some launch modes have resources whose lifecycle cannot safely span
        // an idle turn yet. Forks carry inherited parent state, temporary
        // worktrees are finalized after each turn, and frontmatter hooks are
        // currently registered as global matchers. They retain the existing
        // transcript-revival behavior.
        // 起動モードによっては、アイドルなターンをまたいでライフサイクルを安全に保てないリソースを持つ。フォークは親から
        // 引き継いだ状態を持ち、一時 worktree はターンごとに確定処理され、frontmatter のフックは現状グローバルなマッチャー
        // として登録される。これらは従来どおりトランスクリプトからの復活方式を使う。
        // 【補足】「常駐（resident）」とは、完了後もランタイムをメモリ上に保持し、send_message で追加指示が来たら
        // 同じランタイムでそのまま続きのターンを実行できる状態のこと（ホットな継続）。
        const canStayResident =
          !bgSubagent.continuationBlockedReason &&
          !backgroundFix &&
          !isFork &&
          !executionEnvironment &&
          this.params.isolation !== 'worktree' &&
          (!subagentConfig.hooks ||
            Object.keys(subagentConfig.hooks).length === 0);
        // 【補足】子が AUTO モードで親が AUTO でない場合、ターン実行中だけ AUTO 用の権限リース（自動承認の上書き）を
        // 確保する必要があるかの判定【推測】。
        const needsAutoPermissionLease = () =>
          agentConfig.getApprovalMode() === ApprovalMode.AUTO &&
          this.config.getApprovalMode() !== ApprovalMode.AUTO;
        // 【補足】常駐ランタイムの状態フラグ群: 破棄済みか / 破棄要求済みか / ターン実行中か / 現在のターンの中断用
        // コントローラと Promise / ホットな継続の回数 / レジストリに常駐登録済みか。
        let runtimeDisposed = false;
        let disposeRequested = false;
        let turnRunning = false;
        let currentAbortController: AbortController | undefined =
          bgAbortController;
        let currentTurnPromise: Promise<void> | undefined;
        let hotContinuationCount = 0;
        let residentRegistered = false;

        // 【補足】ランタイムの最終的な後片付け（1 回だけ実行）: 常駐登録解除、イベント購読解除、承認ブリッジ・Monitor 通知・
        // JSONL 書き込みの解除、ツールレジストリ停止、サブエージェントの破棄。
        // requestRuntimeDisposal は破棄の「要求」で、ターン実行中なら中断だけしてターン終了時に cleanupRuntime させる。
        const cleanupRuntime = () => {
          if (runtimeDisposed) return;
          runtimeDisposed = true;
          registry.unregisterResidentAgent(
            hookOpts.agentId,
            residentController,
          );
          residentRegistered = false;
          bgEmitter.off(AgentEventType.TOOL_CALL, onToolCall);
          bgEmitter.off(AgentEventType.USAGE_METADATA, onUsageMetadata);
          cleanupApprovalBridge?.();
          cleanupOwnedMonitorNotifications();
          cleanupJsonl?.();
          void agentConfig
            .getToolRegistry()
            .stop()
            .catch(() => {});
          void bgSubagentDispose?.().catch(() => {});
        };

        const requestRuntimeDisposal = () => {
          if (disposeRequested || runtimeDisposed) return;
          disposeRequested = true;
          registry.unregisterResidentAgent(
            hookOpts.agentId,
            residentController,
          );
          residentRegistered = false;
          currentAbortController?.abort();
          if (!turnRunning) {
            cleanupRuntime();
          }
        };

        // Fire-and-forget: start the subagent without blocking the parent.
        // For forks, wrap the body in runInForkContext so the recursive-fork
        // guard in execute() fires if the fork child's model calls `agent`
        // again — otherwise background forks bypass the ALS marker and can
        // spawn nested forks.
        // 投げっぱなし（fire-and-forget）: 親をブロックせずにサブエージェントを開始する。フォークの場合は本体を
        // runInForkContext で包み、フォークの子のモデルが再び `agent` を呼んだときに execute() の再帰フォーク防止ガードが
        // 働くようにする — さもないとバックグラウンドのフォークは ALS の目印を迂回し、ネストしたフォークを起動できてしまう。
        // 【補足】bgBody は 1 ターン分の実行本体。初回起動と、常駐ランタイムへの追加指示（ホットな継続）の両方で使う。
        const bgBody = async (
          turnContextState: ContextState,
          turnAbortController: AbortController,
          recordSpanOutcome: SubagentOutcomeSink,
          fireStartHook: boolean,
        ) => {
          // 【補足】keepResident: このターン終了後もランタイムを常駐させるか。finishingInputs: 完了直前に届いた
          // メッセージ（これがあれば完了せずにループして続けて処理する）。
          let keepResident = false;
          let finishingInputs: AgentExternalInput[] | undefined;
          let shouldFireStartHook = fireStartHook;
          turnRunning = true;
          try {
            // 【補足】完了直前に新しいメッセージが届いていたら continue で再実行し、届いていなければ break で抜ける。
            while (true) {
              if (shouldFireStartHook && hookSystem) {
                try {
                  const startHookOutput =
                    await hookSystem.fireSubagentStartEvent(
                      hookOpts.agentId,
                      hookOpts.agentType,
                      resolvedMode,
                      turnAbortController.signal,
                    );
                  const additionalContext =
                    startHookOutput?.getAdditionalContext();
                  if (additionalContext) {
                    turnContextState.set('hook_context', additionalContext);
                    // The resident chat's system instruction was rendered on
                    // its first turn, so make new hook context visible in the
                    // continuation user turn as well.
                    // 常駐チャットのシステム指示は最初のターンで描画済みなので、新しいフックコンテキストを継続時の
                    // user ターンにも載せて見えるようにする。
                    turnContextState.set(
                      'task_prompt',
                      `${String(turnContextState.get('task_prompt'))}\n\n${additionalContext}`,
                    );
                  }
                } catch (hookError) {
                  debugLogger.warn(
                    `[Agent] SubagentStart hook failed, continuing execution: ${hookError}`,
                  );
                }
              }
              shouldFireStartHook = false;

              if (finishingInputs) {
                await bgSubagent.executeExternalInputs(
                  finishingInputs,
                  turnAbortController.signal,
                  { resetStats: false },
                );
                finishingInputs = undefined;
              } else {
                await bgSubagent.execute(
                  turnContextState,
                  turnAbortController.signal,
                );
              }

              let stopHookWarning: string | undefined;
              if (hookSystem && !turnAbortController.signal.aborted) {
                stopHookWarning = await this.runSubagentStopHookLoop(
                  bgSubagent,
                  {
                    agentId: hookOpts.agentId,
                    agentType: hookOpts.agentType,
                    transcriptPath: jsonlPath,
                    resolvedMode,
                    signal: turnAbortController.signal,
                  },
                );
              }

              // Report terminate mode: only GOAL counts as success. CANCELLED
              // keeps the 'cancelled' status so the model sees task_stop's
              // effect accurately (with any partial result attached). ERROR,
              // MAX_TURNS, TIMEOUT, and SHUTDOWN are surfaced as failures so
              // the parent model (and the UI) don't treat incomplete runs as
              // completed.
              //
              // 終了モードを報告する: 成功とみなすのは GOAL だけ。CANCELLED は 'cancelled' のステータスを保ち、モデルが
              // task_stop の効果を（途中結果も添えて）正確に把握できるようにする。ERROR、MAX_TURNS、TIMEOUT、SHUTDOWN は
              // 失敗として表に出し、親モデル（と UI）が未完了の実行を完了扱いしないようにする。
              const terminateMode = bgSubagent.getTerminateMode();
              const subagentRawText = bgSubagent.getFinalText();
              const hadWorktreeIsolation = worktreeIsolation !== null;
              const recordTerminalOutcome = () =>
                recordSpanOutcome(
                  deriveSubagentOutcomeMetadata({
                    terminateMode,
                    signalAborted: turnAbortController.signal.aborted,
                    resultSummaryPresent: Boolean(
                      subagentRawText && subagentRawText.length > 0,
                    ),
                  }),
                );
              // 【補足】worktree / コンテナがある場合は後片付けの前に入力キューを閉じる（beginFinishing）。閉じる直前に
              // 届いていたメッセージがあれば、完了させずにループの先頭へ戻ってそれを処理する。
              if (
                terminateMode === AgentTerminateMode.GOAL &&
                (hadWorktreeIsolation || executionEnvironment)
              ) {
                const pending = registry.drainMessages(hookOpts.agentId);
                if (pending.length > 0) {
                  finishingInputs = pending;
                  continue;
                }
                registry.beginFinishing(hookOpts.agentId);
              }
              if (hadWorktreeIsolation) {
                recordTerminalOutcome();
              }

              const wtSuffix =
                hadWorktreeIsolation || executionEnvironment
                  ? await cleanupAfterExecution()
                  : '';
              // The usage notice is a suffix, not part of the model-visible
              // text: baking it into finalText would make the `finalText ||
              // <reason>` fallbacks below see a non-empty string and publish
              // the notice in place of the real failure reason for any
              // non-GOAL external run that produced no text. The foreground
              // path already appends it after its fallbacks; mirror that.
              // 使用量の注記は末尾に付けるもので、モデルに見せる本文の一部ではない: finalText に混ぜてしまうと、下の
              // `finalText || <理由>` のフォールバックが空でない文字列を見て、テキストを出さずに GOAL 以外で終わった外部実行に
              // ついて、本当の失敗理由の代わりに注記を公開してしまう。フォアグラウンド経路もフォールバックの後に付けているので、
              // それに合わせる。
              const externalSuffix =
                subagentConfig.executor !== undefined
                  ? EXTERNAL_USAGE_NOTICE +
                    (bgSubagent.continuationBlockedReason
                      ? ''
                      : EXTERNAL_MID_TURN_INPUT_NOTICE)
                  : '';
              const modelVisibleText = toModelVisibleSubagentResult(
                subagentRawText,
                terminateMode,
              );
              const finalText = appendStopHookBlockingCapWarning(
                terminateMode === AgentTerminateMode.GOAL
                  ? modelVisibleText ||
                      '(subagent produced no model-visible output)'
                  : modelVisibleText,
                stopHookWarning,
              );
              const completionStats = getCompletionStats();
              if (
                terminateMode === AgentTerminateMode.GOAL &&
                !hadWorktreeIsolation
              ) {
                const pending = registry.drainMessages(hookOpts.agentId);
                if (pending.length > 0) {
                  finishingInputs = pending;
                  continue;
                }
                // Mirror the worktree path: close the input queue before
                // publishing completion so a send_message racing the terminal
                // transition is rejected (queueExternalInput checks
                // finishingAgents) rather than accepted and silently orphaned.
                // worktree 経路と同様: 完了を公開する前に入力キューを閉じ、終了への遷移と競合した send_message が
                // 受け付けられて黙って孤児になるのではなく、拒否される（queueExternalInput が finishingAgents を確認する）ようにする。
                registry.beginFinishing(hookOpts.agentId);
              }

              if (!hadWorktreeIsolation) {
                recordTerminalOutcome();
              }

              // 【補足】終了モード別に、レジストリ（UI・完了通知）とメタファイル（永続化）を更新する:
              //   GOAL → complete、CANCELLED/SHUTDOWN → finalizeCancelled、それ以外 → fail。
              // registry.complete() 等が親セッションへの完了通知のきっかけになる。
              if (terminateMode === AgentTerminateMode.GOAL) {
                keepResident =
                  residentRegistered && !needsAutoPermissionLease();
                if (!keepResident) {
                  registry.unregisterResidentAgent(
                    hookOpts.agentId,
                    residentController,
                  );
                  residentRegistered = false;
                }
                patchAgentMeta(metaPath, {
                  status: 'completed',
                  lastUpdatedAt: new Date().toISOString(),
                  lastError: undefined,
                  ...(sessionWorkflowAgent
                    ? getAgentMetaTerminalSummary(
                        completionStats,
                        registry.get(hookOpts.agentId)?.recentActivities,
                      )
                    : {}),
                });
                registry.complete(
                  hookOpts.agentId,
                  finalText + wtSuffix + externalSuffix,
                  completionStats,
                );
              } else if (
                terminateMode === AgentTerminateMode.CANCELLED ||
                terminateMode === AgentTerminateMode.SHUTDOWN
              ) {
                // SHUTDOWN is grouped with CANCELLED in the span taxonomy
                // (deriveSubagentOutcomeMetadata); align the registry side
                // so dashboards don't see span=cancelled / registry=failed
                // mismatch on graceful arena/team-session shutdown.
                // wenshao @ #4410.
                // スパンの分類（deriveSubagentOutcomeMetadata）では SHUTDOWN は CANCELLED と同じグループ。レジストリ側も
                // 揃え、アリーナ/チームセッションの正常終了でダッシュボードが span=cancelled / registry=failed の食い違いを
                // 見ないようにする。
                registry.finalizeCancelled(
                  hookOpts.agentId,
                  finalText + wtSuffix + externalSuffix,
                  completionStats,
                );
                persistBackgroundCancellation(
                  metaPath,
                  registry.get(hookOpts.agentId)?.persistedCancellationStatus ??
                    'cancelled',
                  sessionWorkflowAgent,
                  completionStats,
                  registry.get(hookOpts.agentId)?.recentActivities,
                );
              } else {
                const failureText =
                  (finalText ||
                    `Agent terminated with mode: ${terminateMode}`) +
                  wtSuffix +
                  externalSuffix;
                registry.fail(hookOpts.agentId, failureText, completionStats);
                patchAgentMeta(metaPath, {
                  status: 'failed',
                  lastUpdatedAt: new Date().toISOString(),
                  lastError: failureText,
                  ...(sessionWorkflowAgent
                    ? getAgentMetaTerminalSummary(
                        completionStats,
                        registry.get(hookOpts.agentId)?.recentActivities,
                      )
                    : {}),
                });
              }
              break;
            }
          } catch (error) {
            // A resident runtime is only safe to keep for a cleanly completed
            // agent. If completion bookkeeping (patchAgentMeta /
            // registry.complete) threw after keepResident was set, the entry is
            // finalized as failed/cancelled below and can never be continued —
            // so release keepResident here to let the finally block dispose the
            // runtime instead of leaking a zombie resident.
            // 常駐ランタイムを保持してよいのは、きれいに完了したエージェントだけ。keepResident を設定した後に完了の記帳
            // （patchAgentMeta / registry.complete）が例外を投げた場合、エントリは下で failed/cancelled として確定され、
            // 二度と継続できない — そこでここで keepResident を解除し、ゾンビの常駐を漏らさず finally でランタイムを破棄させる。
            keepResident = false;
            // Publish first — same reason as the success path.
            // 先に公開する — 成功経路と同じ理由。
            recordSpanOutcome(
              deriveSubagentExceptionMetadata(
                error,
                turnAbortController.signal.aborted,
              ),
            );
            const baseErrorMsg =
              error instanceof Error ? error.message : String(error);
            debugLogger.error(
              `[Agent] Background agent failed: ${baseErrorMsg}`,
            );

            // Preserve or remove the isolation worktree, AND surface the
            // preserved path/branch in the registry message. Without
            // this, an agent that crashed mid-edit would have its
            // worktree preserved on disk but the user would never see
            // its location in the failure notification — they would
            // assume nothing was left behind.
            // 隔離 worktree を残すか削除し、かつ残したパス/ブランチをレジストリのメッセージに出す。これが無いと、編集途中で
            // クラッシュしたエージェントの worktree はディスクに残るのに、ユーザーは失敗通知でその場所を知ることができず、
            // 何も残っていないと思い込んでしまう。
            let wtSuffix = '';
            try {
              wtSuffix = formatWorktreeSuffix(await cleanupWorktreeIsolation());
            } catch (cleanupError) {
              // Helper logs its own failures; don't mask the original
              // crash message.
              // ヘルパーは自分の失敗をログに出す。元のクラッシュメッセージを覆い隠さない。
              wtSuffix = formatExecutionCleanupFailure(cleanupError);
            }
            const errorMsg = baseErrorMsg + wtSuffix;

            // If the error came from a cancellation, preserve the cancelled
            // status so the model's notification matches what task_stop
            // requested rather than reporting it as a generic failure.
            // エラーが取り消しに起因するなら cancelled のステータスを保ち、モデルへの通知が汎用の失敗ではなく
            // task_stop の要求どおりになるようにする。
            if (turnAbortController.signal.aborted) {
              const completionStats = getCompletionStats();
              registry.finalizeCancelled(
                hookOpts.agentId,
                errorMsg,
                completionStats,
              );
              persistBackgroundCancellation(
                metaPath,
                registry.get(hookOpts.agentId)?.persistedCancellationStatus ??
                  'cancelled',
                sessionWorkflowAgent,
                completionStats,
                registry.get(hookOpts.agentId)?.recentActivities,
              );
            } else {
              const completionStats = getCompletionStats();
              registry.fail(hookOpts.agentId, errorMsg, completionStats);
              patchAgentMeta(metaPath, {
                status: 'failed',
                lastUpdatedAt: new Date().toISOString(),
                lastError: errorMsg,
                ...(sessionWorkflowAgent
                  ? getAgentMetaTerminalSummary(
                      completionStats,
                      registry.get(hookOpts.agentId)?.recentActivities,
                    )
                  : {}),
              });
            }
          } finally {
            // 【補足】ターン終了時: 親の権限状態を戻し、常駐しない（または破棄要求済み）ならランタイムを片付ける。
            turnRunning = false;
            restoreParentPM();
            if (!keepResident || disposeRequested) {
              cleanupRuntime();
            }
          }
        };
        // Wrap every turn in a fresh span and the original agent-identity
        // frame. The depth override is load-bearing for hot continuations:
        // send_message runs from the top level, but the continued agent must
        // retain the nesting budget it had when it was created.
        // 各ターンを新しいスパンと元のエージェント身元フレームで包む。深さの上書きはホットな継続で重要: send_message は
        // トップレベルから実行されるが、継続されるエージェントは作成時のネスト予算を保たなければならない。
        const runBackgroundTurn = (
          turnContextState: ContextState,
          turnAbortController: AbortController,
          fireStartHook: boolean,
        ) => {
          const framedBgBody = () =>
            this.runWithSubagentSpan(
              this.buildSubagentSpanSpec(
                hookOpts,
                subagentConfig,
                isFork ? 'fork' : 'background',
              ),
              turnAbortController.signal,
              (recordOutcome) => {
                const body = () =>
                  bgBody(
                    turnContextState,
                    turnAbortController,
                    recordOutcome,
                    fireStartHook,
                  );
                return runWithAgentContext(hookOpts.agentId, body, launchDepth);
              },
            );
          return isFork ? runInForkContext(framedBgBody) : framedBgBody();
        };

        const reportUnexpectedBackgroundError = (err: unknown) => {
          debugLogger.warn(
            `[Agent] background subagent ${hookOpts.agentId} body raised unexpected rejection: ${err instanceof Error ? err.message : String(err)}`,
          );
        };

        // 【補足】常駐ランタイムをレジストリ側から操作するためのコントローラ。send_message で完了済みエージェントに
        // 追加指示が来ると continue() が呼ばれ、戻り値で結果を伝える:
        //   'continued'     … 同じランタイムで次のターンを開始した
        //   'fallback'      … 常駐できない状態なので、呼び出し側はトランスクリプトからの復活（resume）にフォールバックする
        //   'capacity_wait' … 同時実行枠が空くまで待つ必要がある
        // ターンは currentTurnPromise に連結（chain）し、前のターンの完了後に順番に実行する。
        const residentController: ResidentBackgroundAgent = {
          continue: (input) => {
            if (!canStayResident || disposeRequested || runtimeDisposed) {
              return 'fallback';
            }
            if (needsAutoPermissionLease()) {
              requestRuntimeDisposal();
              return 'fallback';
            }

            const currentEntry = registry.get(hookOpts.agentId);
            if (!registry.canStartBackgroundAgent(currentEntry?.model)) {
              return 'capacity_wait';
            }

            const nextAbortController = new AbortController();
            let restarted;
            try {
              restarted = registry.restartCompletedAgent(
                hookOpts.agentId,
                nextAbortController,
              );
            } catch (error) {
              debugLogger.warn(
                `[Agent] Could not continue resident background agent ${hookOpts.agentId}: ${error instanceof Error ? error.message : String(error)}`,
              );
              return registry.canStartBackgroundAgent(currentEntry?.model)
                ? 'fallback'
                : 'capacity_wait';
            }
            if (
              !restarted ||
              disposeRequested ||
              runtimeDisposed ||
              registry.get(hookOpts.agentId) !== restarted ||
              restarted.status !== 'running'
            ) {
              return 'fallback';
            }

            liveToolCallCount = 0;
            currentAbortController = nextAbortController;
            hotContinuationCount += 1;
            patchAgentMeta(metaPath, {
              status: 'running',
              lastUpdatedAt: new Date().toISOString(),
              lastError: undefined,
              resumeCount: hotContinuationCount,
              // Mirror the resume-service twins (background-agent-resume.ts):
              // the completed run's terminal summary must not survive into the
              // continuation — a crash mid-continuation would otherwise let
              // discovery restore run N-1's stats/activities as the live run's
              // state.
              // 再開サービス側の対応処理（background-agent-resume.ts）と同様: 完了した実行の終了時要約を継続に持ち越しては
              // ならない — さもないと継続途中でクラッシュした場合に、発見処理が N-1 回目の統計/アクティビティを
              // 実行中の状態として復元してしまう。
              stats: undefined,
              recentActivities: undefined,
            });

            const nextContextState = new ContextState();
            if (typeof input === 'string') {
              nextContextState.set('task_prompt', input);
            } else {
              nextContextState.set('external_inputs_override', [input]);
            }
            nextContextState.set('hook_context', '');
            const previousTurn = currentTurnPromise ?? Promise.resolve();
            currentTurnPromise = previousTurn
              .catch(reportUnexpectedBackgroundError)
              .then(async () => {
                if (disposeRequested || runtimeDisposed) return;
                await runBackgroundTurn(
                  nextContextState,
                  nextAbortController,
                  true,
                );
              });
            currentTurnPromise.catch(reportUnexpectedBackgroundError);
            return 'continued';
          },
          dispose: requestRuntimeDisposal,
        };
        if (canStayResident && !needsAutoPermissionLease()) {
          registry.registerResidentAgent(hookOpts.agentId, residentController);
          residentRegistered = true;
        }

        // Defensive `.catch`: bgBody handles normal errors, but span teardown
        // can still reject if telemetry internals fail.
        // 防御的な `.catch`: 通常のエラーは bgBody が処理するが、テレメトリ内部が失敗するとスパンの後片付けが
        // reject しうる。
        // 【補足】ここで await しないのがバックグラウンド実行の肝。最初のターンを開始したら、すぐ下でツール結果を返す。
        currentTurnPromise = runBackgroundTurn(
          contextState,
          bgAbortController,
          false,
        );
        currentTurnPromise.catch(reportUnexpectedBackgroundError);
        if (backgroundFix) {
          // Ended for its round once the body settled, its tools with it —
          // also when no notification is sent (a stop that suppresses it).
          // 本体が落ち着いた時点で、そのラウンドとしては終了とし、ツールも一緒に終える — 通知が送られない場合
          // （通知を抑止する停止）も同様。
          const fix = backgroundFix;
          const fixAgentId = hookOpts.agentId;
          void currentTurnPromise
            .catch(() => {})
            .finally(() => {
              endBackgroundFix(fix, registry, fixAgentId);
              fix.bodySettled();
            });
        }

        // 【補足】バックグラウンド起動成功のツール結果をすぐに返す。本文は親モデルへの指示を兼ねており、
        // task_id、継続/停止に使うツール、「結果は後のターンで <task-notification> として届く」「覗き見・予測・再起動をしない」
        // といった振る舞いのルールを含む。
        this.updateDisplay({ status: 'background' as const }, updateOutput);
        return {
          llmContent:
            `Background agent launched successfully.\n` +
            `task_id: ${hookOpts.agentId} (internal ID — do not mention to the user. ${(bgSubagent.continuationBlockedReason ?? (backgroundFix ? BACKGROUND_FIX_CONTINUATION_BLOCKED : undefined)) ? `${bgSubagent.continuationBlockedReason ?? BACKGROUND_FIX_CONTINUATION_BLOCKED} Use ${ToolNames.TASK_STOP} to cancel.` : `Use ${ToolNames.SEND_MESSAGE} to continue this agent, or ${ToolNames.TASK_STOP} to cancel.`})\n` +
            `The agent is working in the background. Its result arrives as a <task-notification> for this task_id in a later turn; you will not see it in this turn.\n` +
            `Do not treat the agent as cancelled or relaunch it because the notification has not arrived yet — the result comes under the original task_id.\n` +
            `Do not duplicate this agent's work — avoid working with the same files or topics it is using. Work on non-overlapping tasks, or briefly tell the user what you launched and end your response.\n` +
            `Do not read or tail its output file while it runs, and never predict its findings. If the user asks about progress before the notification lands, say the agent is still running and report only the status you know.\n` +
            `output_file: ${jsonlPath} (for review after the completion notification, not for polling)`,
          returnDisplay: this.currentDisplay!,
        };
      }

      // Same agent-identity frame as the background path: a foreground
      // subagent can also launch nested agents, and those nested launches
      // need to see this subagent's id as their `parentAgentId`.
      // バックグラウンド経路と同じエージェント身元フレームを使う: フォアグラウンドのサブエージェントもネストした
      // エージェントを起動でき、それらのネストした起動はこのサブエージェントの ID を `parentAgentId` として見る必要がある。

      // 【補足】対話モードのフォーク: レジストリに登録せず、ローカルの入力キュー（Monitor 通知用）だけ用意して
      // 本体を投げっぱなしで開始し、すぐにプレースホルダー結果（FORK_PLACEHOLDER_RESULT）を返す。
      if (isFork) {
        const forkMonitorInputs = createLocalExternalInputQueue();
        subagent.setExternalMessageProvider?.(() => forkMonitorInputs.drain());
        subagent.setExternalMessageWaiter?.((waitSignal) =>
          forkMonitorInputs.wait(waitSignal),
        );
        subagent.setExternalMessageWaitPredicate?.(() =>
          this.config.getMonitorRegistry().hasRunningForOwner(hookOpts.agentId),
        );
        const cleanupOwnedMonitorNotifications =
          this.registerOwnedMonitorNotifications(
            hookOpts.agentId,
            forkMonitorInputs.enqueue,
            forkMonitorInputs.wake,
          );

        // Background fork execution. Run under an AsyncLocalStorage frame so
        // nested `agent` tool calls by the fork's model can be detected.
        // Forks run async (return a placeholder); skip foreground registration.
        // Wrap the fork body in try/finally so the per-subagent ToolRegistry
        // is stopped after the fork finishes — the other three spawn paths
        // (foreground non-fork, background fork, background non-fork) already
        // do this in their finally blocks. Without it, every AgentTool /
        // SkillTool the fork's model instantiates from this registry leaks
        // its change-listener on shared SubagentManager / SkillManager.
        // Wrap fork body in qwen-code.subagent span (#3731 Phase 3). Forks
        // are fire-and-forget — span gets a NEW traceId + `Link` back to the
        // invoking tool span. Spec recommends Link for "long running
        // asynchronous data processing operations" (OTel trace spec). Span
        // lifetime is decoupled from this AgentTool.execute return; the 4h
        // TTL safety net catches genuinely abandoned forks.
        //
        // 日本語
        // バックグラウンドでのフォーク実行。フォークのモデルによるネストした `agent` ツール呼び出しを検出できるよう、
        // AsyncLocalStorage のフレーム内で実行する。フォークは非同期に動く（プレースホルダーを返す）ので、フォアグラウンドの
        // 登録は省く。フォークの本体を try/finally で包み、フォーク終了後にサブエージェントごとの ToolRegistry を停止する —
        // 他の 3 つの起動経路（フォアグラウンドの非フォーク、バックグラウンドのフォーク、バックグラウンドの非フォーク）は
        // すでに finally でこれを行っている。これが無いと、フォークのモデルがこのレジストリから生成するすべての
        // AgentTool / SkillTool が、共有の SubagentManager / SkillManager 上の変更リスナーを漏らしてしまう。
        // フォークの本体を qwen-code.subagent スパンで包む（#3731 フェーズ 3）。フォークは投げっぱなしなので、スパンは
        // 新しい traceId を持ち、呼び出し元のツールスパンへの `Link` を張る。仕様（OTel のトレース仕様）は「長時間実行される
        // 非同期のデータ処理」に Link を推奨している。スパンの寿命はこの AgentTool.execute の戻りとは切り離されており、
        // 本当に放棄されたフォークは 4 時間の TTL 安全網が捕まえる。
        const runFramedFork = () =>
          this.runWithSubagentSpan(
            this.buildSubagentSpanSpec(hookOpts, subagentConfig, 'fork'),
            // Forks are fire-and-forget. The parent turn's signal is the
            // wrong abort source for span classification here — if the
            // parent turn happens to be cancelled at the same instant the
            // fork throws an unrelated internal error, the catch fallback
            // would otherwise misclassify it as 'aborted'. Pass undefined
            // so the fallback classifies as 'failed' (review wenshao @
            // #4410). The fork's actual abort wiring still flows through
            // runSubagentWithHooks → recordOutcome, which is the
            // load-bearing path.
            // フォークは投げっぱなし。ここでのスパン分類にとって親ターンの signal は誤った中断元 — 親ターンがたまたま
            // 取り消されたのと同時にフォークが無関係な内部エラーを投げると、catch のフォールバックがそれを 'aborted' と
            // 誤分類してしまう。undefined を渡し、フォールバックが 'failed' と分類するようにする（レビュー指摘 wenshao @ #4410）。
            // フォークの実際の中断の配線は runSubagentWithHooks → recordOutcome を通っており、そちらが要の経路。
            undefined,
            (recordSpanOutcome) =>
              runWithAgentContext(hookOpts.agentId, async () => {
                try {
                  await this.runSubagentWithHooks(subagent, contextState, {
                    ...hookOpts,
                    recordSpanOutcome,
                  });
                } finally {
                  cleanupOwnedMonitorNotifications();
                  void agentConfig
                    .getToolRegistry()
                    .stop()
                    .catch(() => {});
                  // Restore parent PM's dangerous allow rules if this AUTO
                  // override stripped them. Fork-async path: restore fires
                  // when the fork body terminates, not when the outer
                  // execute() returns the FORK_PLACEHOLDER_RESULT.
                  // この AUTO 用の上書きが親 PM の危険な許可ルールを取り除いていたら元に戻す。フォークの非同期経路では、
                  // 外側の execute() が FORK_PLACEHOLDER_RESULT を返した時点ではなく、フォークの本体が終了した時点で戻す。
                  restoreParentPM();
                }
              }),
          );
        // Defensive `.catch` — same reason as the bg path above.
        // 防御的な `.catch` — 上のバックグラウンド経路と同じ理由。
        runInForkContext(runFramedFork).catch((err) =>
          debugLogger.warn(
            `[Agent] fork subagent ${hookOpts.agentId} body raised unexpected rejection: ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
        return {
          llmContent: [{ text: FORK_PLACEHOLDER_RESULT }],
          returnDisplay: this.currentDisplay!,
        };
      }

      // ── Foreground (synchronous) execution path ────────────────
      // Compose a child AbortController so the dialog's per-agent cancel
      // can abort just this subagent without aborting the parent turn.
      // Parent abort still propagates down (so ESC at the parent kills
      // the subagent), but child abort does NOT propagate up.
      //
      // 日本語
      // ─── フォアグラウンド（同期）実行経路 ───
      // 子用の AbortController を組み立て、ダイアログのエージェント単位の取り消しで、親ターンを中断せずにこの
      // サブエージェントだけを中断できるようにする。親の中断は下へ伝わる（親で ESC を押せばサブエージェントも止まる）が、
      // 子の中断は上へは伝わらない。
      const fgAbortController = new AbortController();
      bindExecutionAbort(fgAbortController.signal);
      const onParentAbort = () => fgAbortController.abort();
      if (signal?.aborted) {
        fgAbortController.abort();
      } else {
        signal?.addEventListener('abort', onParentAbort, { once: true });
      }

      const fgHookOpts = { ...hookOpts, signal: fgAbortController.signal };
      // Wrap in qwen-code.subagent span (#3731 Phase 3). Foreground
      // invocations are child spans of the AGENT tool's `qwen-code.tool`
      // span, inheriting its traceId so the trace tree stays unified.
      // qwen-code.subagent スパンで包む（#3731 フェーズ 3）。フォアグラウンドの呼び出しは AGENT ツールの
      // `qwen-code.tool` スパンの子スパンとなり、その traceId を継承するのでトレースのツリーが一体のまま保たれる。
      // 【補足】goalPermit: トップレベル起動の場合のみ、現在のゴールのターン文脈（goalTurnContext）を取得しておき、
      // 下の finally でサブエージェントの消費トークンをそのターンに計上する（billGoalTurnTokens）。
      // ゴールが /goal 機能に対応するかは【推測】。
      const goalPermit = getCurrentAgentId()
        ? undefined
        : goalTurnContext.getStore();
      const runFramed = () =>
        this.runWithSubagentSpan(
          this.buildSubagentSpanSpec(hookOpts, subagentConfig, 'foreground'),
          fgAbortController.signal,
          (recordSpanOutcome) =>
            runWithAgentContext(hookOpts.agentId, () =>
              this.runSubagentWithHooks(subagent, contextState, {
                ...fgHookOpts,
                recordSpanOutcome,
              }),
            ),
        );

      // Register in BackgroundTaskRegistry with isBackgrounded:false so the
      // pill counts the run and the dialog can drill in. Foreground entries
      // skip XML notification and headless-holdback (see the registry for
      // the gating logic).
      //
      // Persistence wiring mirrors the background path so foreground
      // subagents leave the same JSONL transcript + meta sidecar on disk
      // as their backgrounded counterparts. Without this, post-mortem of a
      // cancelled / crashed foreground subagent has no on-disk evidence
      // beyond what made it into the parent's tool result.
      //
      // 日本語
      // isBackgrounded:false で BackgroundTaskRegistry に登録し、ピル（UI の小さな表示）がこの実行を数え、ダイアログから
      // 詳細を開けるようにする。フォアグラウンドのエントリは XML 通知と headless の待機を省く（判定ロジックはレジストリを参照）。
      //
      // 永続化の配線はバックグラウンド経路と同じにし、フォアグラウンドのサブエージェントもバックグラウンドのものと同じ
      // JSONL トランスクリプトとメタのサイドカーをディスクに残す。これが無いと、取り消された/クラッシュしたフォアグラウンドの
      // サブエージェントの事後調査には、親のツール結果に入ったもの以外にディスク上の証拠が無い。
      const registry = this.config.getBackgroundTaskRegistry();
      const fgProjectDir = this.config.storage.getProjectDir();
      const fgSessionId = this.config.getSessionId();
      const { jsonlPath: fgJsonlPath, options: fgTranscriptAttachOptions } =
        buildAgentTranscriptAttach(this.config, hookOpts.agentId, {
          agentName: subagentConfig.name,
          agentColor: subagentConfig.color,
          // Seed the JSONL with the launching prompt so the transcript
          // is self-describing — readers don't need the meta sidecar to
          // know what the agent was asked to do.
          // 起動時のプロンプトを JSONL の先頭に入れ、トランスクリプト単体で内容が分かるようにする — 読み手は依頼内容を
          // 知るためにメタのサイドカーを見る必要がない。
          initialUserPrompt: this.params.prompt,
        });
      const fgMetaPath = getAgentMetaPath(
        fgProjectDir,
        fgSessionId,
        hookOpts.agentId,
      );
      // Declared `let` so the `finally` block can release the writer's
      // listeners + fd even if the attach itself throws partway through.
      // The attach happens inside the `try` below — keeping it outside
      // would leak listeners on any synchronous setup failure.
      // `let` で宣言しておくことで、接続（attach）自体が途中で例外を投げても、`finally` ブロックで書き込み側のリスナーと
      // ファイルディスクリプタを解放できる。接続は下の `try` の中で行う — 外に置くと、同期的なセットアップ失敗のたびに
      // リスナーが漏れる。
      let cleanupFgJsonl: (() => void) | undefined;

      // 【補足】フォアグラウンドでも send_message や Monitor 通知をツールラウンドの合間に受け取れるよう配線する
      // （バックグラウンド経路と同じ）。
      const cleanupOwnedMonitorNotifications =
        subagent.continuationBlockedReason
          ? () => {}
          : this.registerOwnedMonitorNotifications(
              hookOpts.agentId,
              (input) => registry.queueExternalInput(hookOpts.agentId, input),
              () => registry.wakeExternalInputWaiters(hookOpts.agentId),
            );
      if (!subagent.continuationBlockedReason) {
        subagent.setExternalMessageProvider?.(() =>
          registry.drainMessages(hookOpts.agentId),
        );
        subagent.setExternalMessageWaiter?.((waitSignal) =>
          registry.waitForMessages(hookOpts.agentId, waitSignal),
        );
        subagent.setExternalMessageWaitPredicate?.(() =>
          this.config.getMonitorRegistry().hasRunningForOwner(hookOpts.agentId),
        );
      }

      // Mirror the background path's progress wiring so the dialog detail
      // body has live tool-call activity AND a current `entry.stats`
      // subtitle (`N tools · X tokens · Ys`). Without this, foreground
      // entries collapse to elapsed-only in the dialog while background
      // entries show full stats — strictly less information for the same
      // runtime events.
      //
      // This is a separate listener from setupEventListeners' TOOL_CALL
      // handler (which feeds `currentDisplay.toolCalls` for the committed
      // inline frame). They consume different state: committed inline UI
      // versus live registry stats.
      //
      // 日本語
      // バックグラウンド経路の進捗の配線と同じにし、ダイアログの詳細本文に実際のツール呼び出しのアクティビティと、
      // 最新の `entry.stats` の副題（`N tools · X tokens · Ys`）を表示できるようにする。これが無いと、ダイアログで
      // フォアグラウンドのエントリは経過時間だけに縮み、バックグラウンドのエントリは全統計を表示する — 同じ実行時
      // イベントなのに情報が厳密に少なくなる。
      //
      // これは setupEventListeners の TOOL_CALL ハンドラ（確定したインラインフレームの `currentDisplay.toolCalls` を
      // 更新する）とは別のリスナー。両者は異なる状態を扱う: 確定したインライン UI と、実行中のレジストリ統計。
      let fgLiveToolCallCount = 0;
      const refreshFgLiveStats = () => {
        const entry = registry.get(hookOpts.agentId);
        if (
          !entry ||
          entry.status !== 'running' ||
          subagentConfig.executor !== undefined
        )
          return;
        const summary = subagent.getExecutionSummary();
        entry.stats = {
          totalTokens: summary.totalTokens,
          outputTokens: summary.outputTokens,
          toolUses: fgLiveToolCallCount,
          durationMs: summary.totalDurationMs,
        };
      };
      const onFgToolCall = (...args: unknown[]) => {
        const event = args[0] as AgentToolCallEvent;
        fgLiveToolCallCount += 1;
        refreshFgLiveStats();
        registry.appendActivity(hookOpts.agentId, {
          name: event.name,
          description: event.description,
          at: event.timestamp,
        });
      };
      const onFgUsageMetadata = () => {
        refreshFgLiveStats();
      };
      runtimeEventEmitter.on(AgentEventType.TOOL_CALL, onFgToolCall);
      runtimeEventEmitter.on(AgentEventType.USAGE_METADATA, onFgUsageMetadata);

      // Nested foreground launches under a backgrounded ancestor (a fork or
      // any background agent that spawns sub-agents) have no inline UI:
      // their TOOL_WAITING_APPROVAL fires on this invocation's emitter,
      // which nothing else bridges. Park those approvals on the ancestor's
      // Background-tasks entry — the same place the ancestor's own approvals
      // go — so the user can answer them from the dialog instead of the
      // nested call hanging forever. Top-level foreground launches have no
      // such ancestor and keep the inline confirmation path unchanged.
      // Double answers (dialog + any inline path) are deduped by the
      // runtime's per-call responded guard.
      //
      // 日本語
      // バックグラウンド化された祖先（フォーク、またはサブエージェントを起動するバックグラウンドエージェント）の下での
      // ネストしたフォアグラウンド起動にはインライン UI が無い: その TOOL_WAITING_APPROVAL はこの呼び出しのエミッターに
      // 発火するが、それを中継するものは他に無い。そうした承認要求を祖先の Background-tasks エントリ — 祖先自身の承認要求が
      // 行くのと同じ場所 — に置き、ネストした呼び出しが永遠にぶら下がる代わりに、ユーザーがダイアログから答えられるようにする。
      // トップレベルのフォアグラウンド起動にはそうした祖先が無く、インライン確認の経路は変わらない。二重回答（ダイアログと
      // 何らかのインライン経路）は、ランタイムの呼び出し単位の回答済みガードで重複排除される。
      const approvalAncestorId = findBackgroundedAncestorAgentId(
        registry,
        getCurrentAgentId(),
      );
      // Gated like the sibling bridges: under an auto-denying ancestor
      // this launch inherits prompt-avoidance through its config chain, so
      // no TOOL_WAITING_APPROVAL can fire and the subscription would be
      // dead.
      // 兄弟のブリッジと同じ条件分け: 自動拒否する祖先の下では、この起動は Config のチェーンを通じて確認回避を継承するので、
      // TOOL_WAITING_APPROVAL は発火しえず、購読しても無駄になる。
      const cleanupNestedApprovalBridge =
        approvalAncestorId && !this.config.getShouldAvoidPermissionPrompts?.()
          ? registry.bridgeApprovalEvents(
              approvalAncestorId,
              runtimeEventEmitter,
              { nestedSource: true },
            )
          : undefined;
      // Without such an ancestor the prompt is answered inline in the parent
      // session. Record it on this entry too, so the live panel says the
      // agent is waiting for approval instead of showing its last activity.
      // そうした祖先が無ければ、確認要求は親セッションでインラインに回答される。それをこのエントリにも記録し、ライブパネルが
      // 最後のアクティビティではなく「承認待ち」と表示するようにする。
      const cleanupInlineApprovalTracking = approvalAncestorId
        ? undefined
        : registry.trackInlineApprovals(hookOpts.agentId, runtimeEventEmitter);
      if (cleanupInlineApprovalTracking) {
        this.onInlineApprovalAnswered = (callId) =>
          registry.clearInlineApproval(hookOpts.agentId, callId);
      }

      try {
        ({ cleanup: cleanupFgJsonl } = attachJsonlTranscriptWriter(
          runtimeEventEmitter,
          fgJsonlPath,
          fgTranscriptAttachOptions,
        ));
        // Register before writing the meta sidecar: if register() throws
        // (e.g. duplicate agent id), we leave no orphaned 'running' meta
        // file behind. writeAgentMeta is best-effort and never throws, so
        // a failure there leaves the registry entry without a sidecar —
        // a benign degradation (post-mortem readers miss this run) rather
        // than a stuck meta file the cleanup path can't reach.
        // メタのサイドカーを書く前に登録する: register() が例外を投げた場合（例: エージェント ID の重複）、孤児の 'running'
        // メタファイルを残さずに済む。writeAgentMeta はベストエフォートで例外を投げないので、そちらが失敗してもレジストリの
        // エントリにサイドカーが無いだけ — 後片付け経路が届かない宙ぶらりんのメタファイルではなく、無害な劣化
        // （事後調査でこの実行が見えない）にとどまる。
        registry.register({
          agentId: hookOpts.agentId,
          description: this.params.description,
          subagentType: hookOpts.agentType,
          isBackgrounded: false,
          status: 'running',
          startTime: Date.now(),
          abortController: fgAbortController,
          prompt: this.params.prompt,
          toolUseId: this.callId,
          outputFile: fgJsonlPath,
          metaPath: fgMetaPath,
          resumeBlockedReason: subagent.continuationBlockedReason,
          // Nested-agent lineage (mirrors the meta sidecar); register()
          // resolves the parent's display name from parentAgentId.
          // ネストしたエージェントの系譜（メタのサイドカーと同じ）。register() は parentAgentId から親の表示名を解決する。
          parentAgentId: getCurrentAgentId(),
          depth: launchDepth,
        });
        writeAgentMeta(fgMetaPath, {
          agentId: hookOpts.agentId,
          agentType: hookOpts.agentType,
          description: this.params.description,
          parentSessionId: fgSessionId,
          toolUseId: this.callId,
          parentAgentId: getCurrentAgentId(),
          createdAt: new Date().toISOString(),
          status: 'running',
          ...(sessionWorkflowAgent ? { sessionWorkflow: true } : {}),
          isBackgrounded: false,
          isolation: executionEnvironment ? 'container' : this.params.isolation,
          executionBackend: this.executionBackend,
          workspaceIsolation: executionEnvironment
            ? this.params.isolation
            : undefined,
          lastUpdatedAt: new Date().toISOString(),
          resolvedApprovalMode,
          ...(isFork &&
          (this.params.fork_tools !== undefined ||
            this.forkProfile !== undefined) &&
          toolConfig?.executionAllowedTools !== undefined
            ? {
                executionAllowedTools: [...toolConfig.executionAllowedTools],
              }
            : {}),
          // Unlike the allowlist above, the blocklist persists whenever the
          // fork carries one — it also bounds plain forks whose allowlist is
          // rebuilt from the live parent surface on resume.
          // 上の許可リストと違い、禁止リストはフォークが持っていれば常に保存する — 再開時に許可リストを実行中の親の
          // ツール群から作り直す、制限なしのフォークにも上限をかけるため。
          ...(isFork && toolConfig?.disallowedTools?.length
            ? { disallowedTools: [...toolConfig.disallowedTools] }
            : {}),
          executor: subagentConfig.executor?.kind,
          persistedCliFlags:
            subagentConfig.executor !== undefined
              ? undefined
              : capturePersistedCliFlags(
                  this.config,
                  resolvedApprovalMode,
                  subagent.getCore().modelConfig.model,
                ),
          subagentName: subagentConfig.name,
          agentColor: subagentConfig.color,
          resumeCount: 0,
          // Persisted so resume restores the original nesting level; see
          // childLaunchDepth() for the rationale.
          // 再開時に元のネストの深さを復元できるよう保存する。理由は childLaunchDepth() を参照。
          depth: launchDepth,
        });

        this.updateDisplay({ subagentSessionReady: true }, updateOutput);

        // 【補足】ここでサブエージェントの完了まで await で待つ（フォアグラウンドなので親のターンはブロックされる）。
        const stopHookWarning = await runFramed();
        const terminateMode = subagent.getTerminateMode();
        // Kept apart from `finalText`: the framing returns below decide their
        // header off the agent's own model-visible text, not off text the
        // stop-hook loop appended. A run that produced nothing but a cap
        // warning would otherwise announce 'Partial result follows:' and hand
        // the parent a framework sentence it can quote as the subagent's
        // finding — the false positive `resultSummaryPresent` avoids by reading
        // the raw text (#13597).
        // `finalText` とは分けておく: 下の枠付きの return は、stop フックのループが付け足したテキストではなく、エージェント
        // 自身のモデル可視テキストを見てヘッダーを決める。上限警告だけしか出さなかった実行が「Partial result follows:」と
        // 告げ、親がサブエージェントの成果として引用しうるフレームワークの文を渡してしまうのを防ぐ — `resultSummaryPresent` が
        // 生テキストを読むことで避けているのと同じ誤検出（#13597）。
        const modelVisibleText = toModelVisibleSubagentResult(
          subagent.getFinalText(),
          terminateMode,
        );
        const finalText = appendStopHookBlockingCapWarning(
          modelVisibleText,
          stopHookWarning,
        );
        // The warning still has to reach llmContent. It rides ahead of
        // `wtSuffix` so the framing returns keep the order they had when it was
        // baked into the body, and the budget trim never cuts into it.
        // 警告は llmContent に届かなければならない。`wtSuffix` の前に置くことで、本文に混ぜていた頃と同じ順序を枠付きの
        // return でも保ち、予算による切り詰めが警告に食い込まないようにする。
        const stopHookSuffix = stopHookWarning ? `\n\n${stopHookWarning}` : '';
        const wtSuffix =
          (await cleanupAfterExecution()) +
          (subagentConfig.executor !== undefined ? EXTERNAL_USAGE_NOTICE : '');
        if (terminateMode === AgentTerminateMode.ERROR) {
          // Name the mode and carry the retained failure message. A bare
          // 'Subagent execution failed.' tells the parent nothing it can act
          // on, so it re-tests the tool instead of fixing the real cause
          // (#13597).
          // 終了モードを名指しし、保持していた失敗メッセージを載せる。素っ気ない「Subagent execution failed.」では親が
          // 対処できる情報が無く、本当の原因を直す代わりにツールを試し直してしまう（#13597）。
          const reason = subagentTerminalReason(
            terminateMode,
            subagent.getLastError?.(),
          );
          // Not 'Partial result follows:': an external executor (Codex) puts
          // its failure diagnostic in finalText, which is not work product.
          // 「Partial result follows:」ではない: 外部エグゼキューター（Codex）は失敗の診断を finalText に入れるが、
          // それは作業の成果物ではない。
          const incomplete = composeIncompleteResult(
            reason,
            'Output captured before the failure follows:',
            modelVisibleText,
            stopHookSuffix + wtSuffix,
            fgJsonlPath,
          );
          return {
            llmContent: incomplete.text,
            recoveryText: incomplete.recoveryText,
            outputBudgetApplied: true,
            returnDisplay: this.currentDisplay!,
          };
        }
        if (terminateMode === AgentTerminateMode.CANCELLED) {
          // Distinguish a user-cancelled run from a successful complete in
          // the parent model's tool result. Without this prefix, a cancel
          // collapses into the same `{ llmContent: [{ text: finalText }] }`
          // shape as a successful run — the parent can't tell that the
          // partial result is incomplete and may act on it as if the agent
          // had finished. The background path surfaces this via the
          // `<status>cancelled</status>` XML envelope; the foreground path
          // has no equivalent envelope, so the marker has to ride the
          // llmContent payload itself.
          // Through the same helper as the ERROR return above and the
          // fall-through below. This is the third foreground incomplete-run
          // return, and `truncateKeep: 'tail'` deletes the head of an oversized
          // result first — which is exactly this marker, so concatenating
          // unbounded left CANCELLED the lone return whose framing the
          // scheduler strips (#13597). The empty-partial placeholder goes with
          // it: announcing 'Partial result follows:' in front of a framework
          // string promises agent output where there is none, which is what the
          // fall-through already refuses to do. The header is decided off the
          // agent's own text and the warning rides the suffix, exactly as those
          // two returns do.
          //
          // 日本語
          // 親モデルのツール結果で、ユーザーによる取り消しと正常完了を区別する。この前置きが無いと、取り消しは成功した実行と
          // 同じ `{ llmContent: [{ text: finalText }] }` の形に潰れてしまい、親は途中結果が不完全だと分からず、エージェントが
          // 終えたかのように行動しかねない。バックグラウンド経路は `<status>cancelled</status>` の XML 封筒でこれを示すが、
          // フォアグラウンド経路には相当する封筒が無いので、目印を llmContent 自体に載せる必要がある。
          // 上の ERROR の return と下の素通りと同じヘルパーを通す。これはフォアグラウンドの未完了実行の 3 つ目の return で、
          // `truncateKeep: 'tail'` は大きすぎる結果の先頭から削る — それがまさにこの目印なので、上限なしに連結すると
          // CANCELLED だけがスケジューラに枠を剥がされる唯一の return になっていた（#13597）。空の途中結果のプレースホルダーも
          // 同様に扱う: フレームワークの文字列の前に「Partial result follows:」と告げると、無いはずのエージェント出力を
          // 約束してしまい、それは素通りの経路がすでに拒んでいることだ。ヘッダーはエージェント自身のテキストで決め、
          // 警告は末尾に載せる — その 2 つの return とまったく同じ。
          const incomplete = composeIncompleteResult(
            'Agent was cancelled by the user.',
            'Partial result follows:',
            modelVisibleText,
            stopHookSuffix + wtSuffix,
            fgJsonlPath,
          );
          return {
            llmContent: [{ text: incomplete.text }],
            recoveryText: incomplete.recoveryText,
            outputBudgetApplied: true,
            returnDisplay: this.currentDisplay!,
          };
        }
        const visibleFinalText =
          finalText || '(subagent produced no model-visible output)';
        if (terminateMode === AgentTerminateMode.GOAL) {
          return {
            llmContent: [{ text: visibleFinalText + wtSuffix }],
            returnDisplay: this.currentDisplay!,
          };
        }
        // Every remaining terminal (TIMEOUT, MAX_TURNS, LOOP_DETECTED,
        // SHUTDOWN) is an incomplete run. The parent used to receive the
        // partial text alone and could not tell it apart from a finished
        // answer, so it retried the same call (#13597).
        // 残りの終了モード（TIMEOUT、MAX_TURNS、LOOP_DETECTED、SHUTDOWN）はすべて未完了の実行。以前の親は途中テキストだけを
        // 受け取り、完成した回答と区別できなかったため、同じ呼び出しを再試行していた（#13597）。
        const reason = subagentTerminalReason(
          terminateMode,
          undefined,
          subagentConfig.executor !== undefined,
        );
        // Compose off `modelVisibleText` — not `visibleFinalText`, and
        // not `finalText`. The first is a placeholder written for the GOAL
        // return above; the second can be nothing but the stop-hook cap
        // warning. Announcing 'Partial result follows:' in front of either
        // promises agent output and then hands over a framework string the
        // parent can quote as the subagent's finding. The warning still
        // reaches the parent, via the suffix. The ERROR branch above omits
        // the section on the same empty input; do the same here.
        // `visibleFinalText` でも `finalText` でもなく `modelVisibleText` から組み立てる。前者は上の GOAL の return 用に
        // 書いたプレースホルダーで、後者は stop フックの上限警告だけということもある。そのどちらかの前に
        // 「Partial result follows:」と告げると、エージェントの出力を約束しておきながら、親がサブエージェントの成果として
        // 引用しうるフレームワークの文字列を渡してしまう。警告は末尾経由で親に届く。上の ERROR 分岐も同じ空入力では
        // その節を省くので、ここでも同じにする。
        const incomplete = composeIncompleteResult(
          reason,
          'Partial result follows:',
          modelVisibleText,
          stopHookSuffix + wtSuffix,
          fgJsonlPath,
        );
        return {
          llmContent: [{ text: incomplete.text }],
          recoveryText: incomplete.recoveryText,
          outputBudgetApplied: true,
          returnDisplay: this.currentDisplay!,
        };
      } finally {
        // Background and nested launches have no direct Goal-turn accounting anchor.
        // バックグラウンドやネストした起動には、ゴールのターンに直接計上する基点が無い（ここではトップレベルの
        // フォアグラウンドだけ、サブエージェントの消費トークンを現在のゴールのターンに計上する）。
        if (goalPermit && subagentConfig.executor === undefined) {
          this.config
            .getChatRecordingService()
            ?.billGoalTurnTokens(
              goalPermit.turnId,
              subagent.getExecutionSummary().totalTokens,
            );
        }
        // Mirror the background path: ensure the isolation worktree is
        // reaped on every termination shape (success, failure, cancel,
        // and any uncaught throw inside runFramed). The helper itself
        // nulls `worktreeIsolation` on its first call (see the comment
        // at its definition), so this fallback fires once at most even
        // when the success path already ran it.
        // バックグラウンド経路と同様: あらゆる終了の形（成功、失敗、取り消し、runFramed 内の捕捉されない例外）で隔離
        // worktree が回収されるようにする。ヘルパー自身が最初の呼び出しで `worktreeIsolation` を null にする（定義箇所の
        // コメント参照）ので、成功経路がすでに実行していても、このフォールバックが働くのは高々 1 回。
        try {
          await cleanupWorktreeIsolation();
        } catch {
          // Helper logs its own failures; never mask the original
          // error path with cleanup noise.
          // ヘルパーは自分の失敗をログに出す。後片付けの雑音で元のエラー経路を覆い隠さない。
        }
        runtimeEventEmitter.off(AgentEventType.TOOL_CALL, onFgToolCall);
        runtimeEventEmitter.off(
          AgentEventType.USAGE_METADATA,
          onFgUsageMetadata,
        );
        cleanupNestedApprovalBridge?.();
        cleanupInlineApprovalTracking?.();
        this.onInlineApprovalAnswered = undefined;
        signal?.removeEventListener('abort', onParentAbort);
        cleanupOwnedMonitorNotifications();
        // Release the JSONL writer's listeners and close the fd before
        // patching the meta sidecar — closing first guarantees the
        // transcript file is flushed and visible to any post-mortem reader
        // by the time the sidecar reports the terminal status.
        // The optional chain covers the rare case where the attach itself
        // threw before assigning `cleanupFgJsonl`; in that case there is
        // nothing to release and we still want the meta-patch / unregister
        // tail of the cleanup path to run.
        // メタのサイドカーを更新する前に、JSONL 書き込み側のリスナーを解放してファイルディスクリプタを閉じる — 先に閉じることで、
        // サイドカーが終了状態を報告する時点でトランスクリプトがフラッシュされ、事後調査の読み手から見えることを保証する。
        // オプショナルチェーンは、接続自体が `cleanupFgJsonl` の代入前に例外を投げた稀なケースのため。その場合は解放するものは
        // 無いが、後片付け経路の残り（メタの更新 / 登録解除）は実行したい。
        cleanupFgJsonl?.();
        // Patch the sidecar so a post-mortem reader sees the agent's final
        // state. Foreground subagents settle synchronously through the
        // tool-result channel rather than emitting a `task-notification`,
        // so this is the only point where the on-disk meta gets the
        // terminal status — without it, the sidecar would be frozen at
        // `running` for every completed foreground run.
        // 事後調査の読み手がエージェントの最終状態を見られるよう、サイドカーを更新する。フォアグラウンドのサブエージェントは
        // `task-notification` を出さず、ツール結果の経路で同期的に決着するので、ここがディスク上のメタに終了状態が入る唯一の
        // 場所 — これが無いと、完了したすべてのフォアグラウンド実行でサイドカーが `running` のまま固まってしまう。
        const fgTerminateMode = subagent.getTerminateMode();
        const fgTerminalStatus =
          fgTerminateMode === AgentTerminateMode.GOAL
            ? 'completed'
            : fgTerminateMode === AgentTerminateMode.CANCELLED
              ? 'cancelled'
              : 'failed';
        patchAgentMeta(fgMetaPath, {
          status: fgTerminalStatus,
          lastUpdatedAt: new Date().toISOString(),
        });
        // Foreground entries leave the registry as soon as the tool-call
        // returns — the parent's tool-result is the durable record. Doing
        // this in finally guarantees we clean up on success, failure,
        // cancel, AND any unexpected throw inside runFramed.
        // フォアグラウンドのエントリは、ツール呼び出しが戻ると同時にレジストリから外す — 親のツール結果が永続的な記録になる。
        // finally で行うことで、成功・失敗・取り消し、そして runFramed 内の想定外の例外でも確実に後片付けされる。
        registry.unregisterForeground(hookOpts.agentId);
        releaseBackgroundSlotReservation();
        // Release the per-subagent ToolRegistry so any AgentTool /
        // SkillTool the model instantiated during execution disposes
        // its change-listeners on shared SubagentManager / SkillManager.
        // Without this, repeated foreground subagent runs accumulate
        // listeners for the rest of the session. Fire-and-forget; the
        // subagent has already returned its result, and stop() logs its
        // own errors.
        // サブエージェントごとの ToolRegistry を解放し、実行中にモデルが生成した AgentTool / SkillTool が、共有の
        // SubagentManager / SkillManager 上の変更リスナーを破棄するようにする。これが無いと、フォアグラウンドの
        // サブエージェントを繰り返し実行するたびに、セッションの残りの期間リスナーが溜まっていく。投げっぱなしでよい:
        // サブエージェントはすでに結果を返しており、stop() は自分のエラーをログに出す。
        void agentConfig
          .getToolRegistry()
          .stop()
          .catch(() => {});
        // Per-spawn cleanup from `SubagentManager.createAgentHeadless`:
        // releases the agent-scope hook entries registered for this
        // invocation and stops the per-agent ToolRegistry that the force
        // rebuild created to land `mcpServers` discovery. The parent
        // `getToolRegistry().stop()` above only reaches the parent's
        // registry — the per-agent one is distinct.
        // `SubagentManager.createAgentHeadless` が返す起動ごとの後片付け: この呼び出しのために登録したエージェント単位の
        // フックエントリを解放し、`mcpServers` の発見のために強制再構築したエージェントごとの ToolRegistry を停止する。
        // 上の `getToolRegistry().stop()` は親側のレジストリにしか届かない — エージェントごとのものは別物。
        void subagentDispose?.().catch(() => {});
        // Restore parent PermissionManager's dangerous allow rules if
        // this AUTO override stripped them on creation. No-op for non-
        // AUTO overrides and for AUTO overrides when parent was already
        // AUTO. See createApprovalModeOverride strip-lifecycle comment.
        // この AUTO 用の上書きが作成時に親 PermissionManager の危険な許可ルールを取り除いていたら元に戻す。AUTO 以外の
        // 上書きや、親がすでに AUTO だった場合の AUTO 上書きでは何もしない。createApprovalModeOverride の
        // 除去ライフサイクルに関するコメントを参照。
        restoreParentPM();
      }
    } catch (error) {
      // 【補足】最外の catch: 実行前の準備段階（承認モード上書き・worktree 用意・エージェント構築など）で投げられた例外の
      // 最後の受け皿。枠予約の返却、worktree の回収、親の権限状態の復元を行い、失敗の ToolResult を返す。
      releaseBackgroundSlotReservation();
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      debugLogger.error(`[AgentTool] Error running subagent: ${errorMessage}`);

      // Final fallback for the isolation worktree: if the failure
      // happened between provisioning and the inner try (e.g. inside
      // `createApprovalModeOverride`, the agent constructor, or
      // anywhere else upstream of the foreground/background try blocks
      // that own cleanup), the worktree is still on disk. Reap or
      // preserve it here, and surface the preserved path/branch in the
      // failure message so the user can recover it.
      // 隔離 worktree の最後のフォールバック: 失敗が用意から内側の try の間（例: `createApprovalModeOverride`、エージェントの
      // コンストラクタ、あるいは後片付けを担うフォアグラウンド/バックグラウンドの try ブロックより上流のどこか）で起きた場合、
      // worktree はまだディスク上にある。ここで回収するか残し、残したパス/ブランチを失敗メッセージに出してユーザーが復旧できる
      // ようにする。
      let wtSuffix = '';
      if (error instanceof ExecutionCleanupError && !executionEnvironment) {
        wtSuffix = formatExecutionCleanupFailure(error);
      } else if (worktreeIsolation || executionEnvironment) {
        try {
          wtSuffix = formatWorktreeSuffix(await cleanupWorktreeIsolation());
        } catch (cleanupError) {
          debugLogger.warn(
            `[AgentTool] Worktree cleanup after error failed: ${cleanupError}`,
          );
          wtSuffix = formatExecutionCleanupFailure(cleanupError);
        }
      }

      // Restore parent PermissionManager if an exception landed between
      // createApprovalModeOverride and the inner fg/bg/fork finallys.
      // No-op when restoreParentPM is still the hoisted default (e.g.
      // when createApprovalModeOverride itself threw).
      // createApprovalModeOverride と内側のフォアグラウンド/バックグラウンド/フォークの finally の間で例外が起きた場合に、
      // 親の PermissionManager を復元する。restoreParentPM がまだ引き上げ時の既定値（例: createApprovalModeOverride 自体が
      // 例外を投げた場合）なら何もしない。
      try {
        restoreParentPM();
      } catch (restoreError) {
        debugLogger.warn(
          `[AgentTool] restoreParentPM after error failed: ${restoreError}`,
        );
      }

      const errorDisplay: AgentResultDisplay = {
        ...this.currentDisplay!,
        status: 'failed',
        terminateReason: `Failed to run subagent: ${errorMessage}`,
      };

      return {
        llmContent: `Failed to run subagent: ${errorMessage}${wtSuffix}`,
        error: {
          message: `Failed to run subagent: ${errorMessage}${wtSuffix}`,
        },
        returnDisplay: errorDisplay,
      };
    }
  }

  /**
   * Spawn a named teammate via TeamManager.
   * Returns immediately — the teammate runs concurrently.
   * Messages from the teammate are delivered to the leader
   * via TeamManager's inbox polling mechanism.
   *
   * `signal` aborts the spawn itself if the leader cancels
   * before the teammate is registered. `updateOutput` lets the
   * UI render a brief "spawning…" / "spawned" status while the
   * teammate's runtime config is loaded.
   *
   * 日本語
   * TeamManager 経由で名前付きチームメイトを起動する。
   * すぐに戻る — チームメイトは並行して動く。チームメイトからのメッセージは、TeamManager の受信箱ポーリングの仕組みで
   * リーダーに届けられる。
   *
   * `signal` は、チームメイトが登録される前にリーダーが取り消した場合に起動自体を中断する。`updateOutput` により、
   * チームメイトの実行時設定を読み込む間、UI が短い「起動中…」/「起動済み」の状態を描画できる。
   * 【補足】呼び出し元はこのクラスの execute() のチーム振り分け分岐。実際の起動は agents/team 配下の TeamManager.spawnTeammate()。
   */
  private async executeTeammate(
    name: string,
    signal?: AbortSignal,
    updateOutput?: (output: ToolResultDisplay) => void,
  ): Promise<ToolResult> {
    // Caller (`execute`) gates routing on `!isTeammate()`, so the
    // recursive-spawn check is upstream. Re-check `getTeamManager`
    // only — it can race with team_delete between the routing
    // decision and this point.
    // 呼び出し元（`execute`）が `!isTeammate()` で振り分けを制御しているので、再帰的な起動のチェックは上流にある。
    // ここでは `getTeamManager` だけを再確認する — 振り分けの判定からここまでの間に team_delete と競合しうるため。
    const teamManager = this.config.getTeamManager();
    if (!teamManager) {
      return {
        llmContent: 'No active team. Use TeamCreate to start a team first.',
        returnDisplay: 'No active team. Use TeamCreate to start a team first.',
        error: { message: 'No active team.' },
      };
    }

    if (signal?.aborted) {
      return {
        llmContent: `Teammate spawn aborted before "${name}" was registered.`,
        returnDisplay: `Teammate spawn aborted.`,
        error: { message: 'Aborted.' },
      };
    }

    updateOutput?.({
      type: 'task_execution' as const,
      subagentName: name,
      taskDescription: this.params.description,
      taskPrompt: this.params.prompt,
      status: 'running' as const,
    });

    try {
      let cwd = this.config.getCwd();
      // In the session's own directory, after a `/cd` into the worktree of a
      // background fix: beside it, or beside a dropped one's stopped agent.
      // セッション自身のディレクトリで、`/cd` でバックグラウンド修正の worktree に入った後なら: その修正エージェントの隣、
      // または打ち切られた修正の停止中エージェントの隣になってしまう（なので待つ/拒否する）。
      if (!this.params.working_dir) await settleBackgroundFix({ within: cwd });
      if (
        !this.params.working_dir &&
        backgroundFixHolding(cwd, getCurrentAgentId())
      ) {
        return this.buildSpawnBlockedResult(
          `Error: a background fix agent of /autofix-pr is working in ${cwd}; its round goes on when it ends.`,
          'Worktree in use by a background fix',
        );
      }
      if (this.params.working_dir) {
        const resolved = await resolveExternalWorktreeDir(
          this.config,
          this.params.working_dir,
        );
        if ('error' in resolved) {
          return this.buildSpawnBlockedResult(
            `Error: ${resolved.error}`,
            'Invalid teammate working_dir',
          );
        }
        // Not beside a background fix agent of /autofix-pr, nor before its
        // round went on.
        // /autofix-pr のバックグラウンド修正エージェントの隣でも、その修正ラウンドが続く前でもないこと。
        await settleBackgroundFix({ worktree: resolved.path });
        // (Only the top-level session spawns a teammate.)
        // （チームメイトを起動するのはトップレベルのセッションだけ。）
        if (backgroundFixAt(resolved.path)) {
          return this.buildSpawnBlockedResult(
            `Error: a background fix agent of /autofix-pr is working in ${resolved.path}; its round goes on when it ends.`,
            'Worktree in use by a background fix',
          );
        }
        cwd = resolved.path;
      }

      if (signal?.aborted) {
        return {
          llmContent: `Teammate spawn aborted before "${name}" was registered.`,
          returnDisplay: `Teammate spawn aborted.`,
          error: { message: 'Aborted.' },
        };
      }

      await teamManager.spawnTeammate({
        name,
        prompt: this.params.prompt,
        agentType: this.params.subagent_type,
        cwd,
        planModeRequired: this.params.plan_mode_required === true,
        readOnly: this.params.read_only === true,
      });

      // Return immediately — teammate runs concurrently.
      // すぐに戻る — チームメイトは並行して動く。
      const msg =
        `Teammate "${name}" is now running concurrently.` +
        ` Task: ${this.params.description}` +
        (this.params.read_only ? '\nMode: enforced read-only.' : '') +
        (this.params.working_dir ? `\nWorktree: ${cwd}` : '') +
        '\n\nYou will receive their messages as they' +
        ' arrive. Do NOT call task_list to check on' +
        ' them — teammates report results via' +
        ' send_message. Spawn more teammates or' +
        ' end your turn and wait.';
      return { llmContent: msg, returnDisplay: msg };
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      debugLogger.error(
        `[AgentTool] Failed to spawn teammate: ${errorMessage}`,
      );
      return {
        llmContent: `Failed to spawn teammate "${name}": ${errorMessage}`,
        returnDisplay: `Failed to spawn teammate "${name}": ${errorMessage}`,
        error: { message: errorMessage },
      };
    }
  }
}
