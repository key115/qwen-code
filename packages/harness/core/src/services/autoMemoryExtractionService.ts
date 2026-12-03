/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Auto-memory extraction orchestration service.
 *
 * Runs a background fork subagent after each conversation turn via
 * `runForkedAgent()` — the same `query()` code path used by compression
 * and subagent invocations. The fork inherits the parent system prompt
 * and message history for prompt-cache alignment.
 *
 * Tool scoping: tools are dispatched through the agent-scoped schema registry
 * that binds the parent's ToolRegistry + a fork-local permission context (allow
 * Read/Grep/Glob/Edit/Write only). The bridge is constructed with
 * `subscribeMcpProgress: false` so background forks do not accumulate
 * listeners on the global coreEvents emitter.
 *
 * 日本語
 * 自動記憶（auto-memory）抽出を取りまとめるサービス。
 *
 * 会話の 1 ターンが終わるたびに、`runForkedAgent()` を使ってバックグラウンドでフォークした
 * サブエージェントを実行する。これは会話圧縮（compression）やサブエージェント呼び出しと同じ
 * `query()` のコードパスである。フォークは親のシステムプロンプトとメッセージ履歴を引き継ぎ、
 * プロンプトキャッシュが効くようにしている。
 *
 * ツールの範囲制限: ツールはエージェント単位のスキーマレジストリ経由で実行される。このレジストリは
 * 親の ToolRegistry と、フォーク専用の権限コンテキスト（Read/Grep/Glob/Edit/Write のみ許可）を
 * 結び付けたもの。ブリッジは `subscribeMcpProgress: false` で作られ、バックグラウンドのフォークが
 * グローバルな coreEvents エミッターにリスナーを溜め込まないようにしている。
 */

// 【補足】このファイルの役割: 会話の中から「今後のセッションでも覚えておくべき事実」
// （ユーザーの好み、プロジェクトのコマンドやパスなど）を LLM に抽出させ、記憶ファイル
// （MEMORY.md 索引 + トピック別 .md）に書き込ませる。
// 主な呼び出し元: packages/harness/cli/src/ui/AppContainer.tsx で new AutoMemoryExtractionService(...) し、
// ターン完了時に onTurnComplete() を呼ぶ。
// 1 回の抽出（doExtraction）の流れ:
// 1. Plan モード中なら何もしない
// 2. メインのエージェントがこのターンで既に記憶ファイルを書いていれば抽出不要（スキップ）
// 3. N ターンに 1 回の頻度制御（turn interval gate）
// 4. 戦略選択: 独立モデルでの増分抽出（independent_model_incremental）か、親を複製したフォーク抽出か
// 5. フォークを実行し、成功した Write/Edit から保存されたファイルを数えて結果を通知
// 記憶整理の Dream（./autoDream/）が「定期的な整理」なのに対し、こちらは「毎ターンの追記」を担う。

import type { SystemPrompt } from '../prompts/types.js';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Config } from '../config/config.js';
import {
  createConversationMessageAccessors,
  type AgentLoopContext,
} from '../config/agent-loop-context.js';
import {
  buildMemoryExtractionDirective,
  type MemoryExtractionRoot,
} from '../agents/memory-extraction-agent.js';
import {
  runForkedAgent,
  type ForkedAgentCompletion,
} from '../core/forkedAgent.js';
import type { CacheSafeQuerySnapshot } from '../core/cache-safe-query-snapshot.js';
import { buildForkContextMessages } from '../utils/forkContextUtils.js';
import { directoryPermissionPattern } from '../tools/filesystem-permissions/pathRules.js';
import { buildModelProjectionOptions } from '../utils/modelProjectionOptions.js';
import { runLogger } from '../utils/runLogger.js';
import { isSDKMode } from '../utils/headless.js';
import {
  getKnownAutoMemoryDirs,
  getScopedAutoMemoryDirs,
  ensureAutoMemoryDir,
  listMemoryFileNames,
  getMemoryIndexPath,
  MEMORY_INDEX_FILENAME,
} from '../memory/structured-memory-store.js';
import { loadMemoryIndex } from '../memory/memory-index.js';
import type {
  Message as TranscriptMessage,
  AssistantMessage,
  Message,
  UserMessage,
} from '../protocol/transcript/message.js';
import {
  READ_FILE_TOOL_NAME,
  WRITE_FILE_TOOL_NAME,
  EDIT_TOOL_NAME,
  GLOB_TOOL_NAME,
  GREP_TOOL_NAME,
} from '../tools/tool-names.js';
import { ToolRegistry } from '../tools/tool-registry.js';
import {
  CoreToolCallStatus,
  type CompletedToolCall,
} from '../tool-executor/types.js';

import { wrapWithParentToolSchemas } from '../agents/fork-subagent.js';
import { buildPermissionContext } from '../agents/agent-context-factory.js';
import type { PermissionContext } from '../permissions/manager/types.js';
import { getForkCompletionBilling } from '../model-request/credit-usage.js';
import {
  getAutoMemoryExtractionEveryNTurns,
  isAutoMemoryTurnCompleteGenerationEnabled,
} from '../config-service/features/autoMemoryPolicy.js';
import { SessionStateStore } from './session-state-store.js';
import { IndependentModelIncrementalMemoryAgent } from './auto-memory-generation/independent-model-incremental-agent.js';
import {
  AutoMemoryGenerationStrategySession,
  type AutoMemoryGenerationSelection,
} from './auto-memory-generation/strategy-selection.js';

/** Tools the memory-extraction fork is allowed to execute. （記憶抽出フォークが実行を許されるツール。シェルは含まない） */
const MEMORY_FORK_ALLOWED_TOOLS: string[] = [
  READ_FILE_TOOL_NAME,
  WRITE_FILE_TOOL_NAME,
  EDIT_TOOL_NAME,
  GLOB_TOOL_NAME,
  GREP_TOOL_NAME,
];

/** One completed user turn plus full transcript state for a fork extraction. （フォーク抽出に渡す、完了した 1 ユーザーターンと会話記録全体の状態） */
export interface AutoMemoryTurnContext {
  prompt: string;
  response: string;
  messages: TranscriptMessage[];
  systemPrompt: SystemPrompt;
  /** Parent agent's requestSetId — explicitly threaded to avoid AsyncLocalStorage boundary loss. （親エージェントの requestSetId。AsyncLocalStorage の境界で値が失われないよう、明示的に引数で受け渡す） */
  parentRequestSetId?: string;
  /** Parent assistant model request id that triggered this extraction. （この抽出のきっかけとなった親アシスタントのモデルリクエスト ID） */
  parentRequestId?: string;
  /** 触发本次抽取的轮次上下文，由上游边界提供只读快照。 */
  // （中国語コメントの訳）今回の抽出を引き起こしたターンのコンテキスト。上流の境界から読み取り専用のスナップショットとして渡される。
  customContext?: Readonly<Record<string, string>>;
  /** Parent agent's BusinessInfo — explicitly threaded for subagent lifecycle inheritance. （親エージェントの BusinessInfo。サブエージェントのライフサイクルに引き継ぐため明示的に受け渡す） */
  // 【補足】`import('...').BusinessInfo` は型だけをその場で参照するインポート型（import type）の書き方。
  parentBusinessInfo?: Readonly<
    import('../qoder/business-info.js').BusinessInfo
  >;
  /** The SDK host callback already made the final cadence decision. （SDK ホスト側のコールバックで実行頻度の最終判断が済んでいる。true なら N ターン間隔の判定を飛ばす） */
  skipExtractionIntervalGate?: boolean;
}

// 【補足】`A & B` は交差型（intersection type）で、両方のプロパティを併せ持つ型になる。
// 実行待ちのコンテキストに、キャッシュ一致用の親リクエストのスナップショットを足したもの。
type PendingContext = AutoMemoryTurnContext & {
  /** Parent request state captured when this turn completed. （このターンが完了した時点で取得した親リクエストの状態） */
  cacheSafeQuerySnapshot?: CacheSafeQuerySnapshot;
};
// 【補足】記憶の書き込みが誰によって行われたか（計測・結果通知用）。
// main_session = メインの会話中に直接、auto_fork = 抽出フォーク、auto_independent_agent = 独立エージェント、
// mixed = メインとフォークの両方、none = 書き込みなし。
type MemoryWriteOrigin =
  | 'main_session'
  | 'auto_fork'
  | 'auto_independent_agent'
  | 'mixed'
  | 'none';

// 【補足】記憶ファイルへの Write/Edit の試行・成功・失敗の集計結果。
interface AutoMemoryWriteStats {
  successfulPaths: string[];
  attemptCount: number;
  successCount: number;
  failedCount: number;
  failures: AutoMemoryWriteFailure[];
}

// 【補足】失敗した書き込み 1 件の情報。errorClass は失敗の分類（エラー種別、権限拒否の種類など）。
interface AutoMemoryWriteFailure {
  toolCallId: string;
  toolName: string;
  errorClass: string;
  filePath?: string;
}

// 【補足】前回処理したメッセージ（lastProcessedUuid）より後のメッセージだけを返す。
// カーソルが未設定、または履歴中に見つからない（会話圧縮で消えた等）場合は全件を返す。
function getMessagesSinceCursor(
  messages: readonly TranscriptMessage[],
  lastProcessedUuid: string | null,
): TranscriptMessage[] {
  if (!lastProcessedUuid) {
    return [...messages];
  }

  const lastProcessedIndex = messages.findIndex(
    (message) => message.uuid === lastProcessedUuid,
  );
  if (lastProcessedIndex === -1) {
    return [...messages];
  }

  return messages.slice(lastProcessedIndex + 1);
}

// 【補足】モデルに見える（user/assistant 型の）メッセージ数を数える。抽出プロンプトで
// 「直近 N 件のメッセージを対象にせよ」と伝えるのに使う。
function countModelVisibleMessages(
  messages: readonly TranscriptMessage[],
): number {
  return messages.filter(
    (message) => message.type === 'user' || message.type === 'assistant',
  ).length;
}

// 【補足】ツール引数の file_path（LLM が生成した値なので unknown 型）を絶対パスに変換する。
function getAbsoluteToolPath(
  filePath: unknown,
  cwd: string,
): string | undefined {
  if (typeof filePath !== 'string' || filePath.length === 0) {
    return undefined;
  }

  return path.resolve(cwd, filePath);
}

// 【補足】以下 2 つは型ガード。`message is X` を返す関数で true になると、TS は以降 message を X 型として扱う。
function isAssistantMessage(message: Message): message is AssistantMessage {
  return message.type === 'assistant';
}

function isUserMessage(message: Message): message is UserMessage {
  return message.type === 'user';
}

/**
 * Collects Write/Edit attempts against auto-memory files and classifies them by
 * their matching tool_result. A tool_use is intent; only a non-error result is a
 * confirmed write.
 *
 * This is the single source of truth for "which memory files did these turns
 * touch?" — used both by the skip-guard (did the main agent already write this
 * turn?) and by the post-extraction counter (what did the fork itself produce?).
 *
 * 日本語
 * 自動記憶ファイルに対する Write/Edit の試行を集め、対応する tool_result で成功/失敗に分類する。
 * tool_use は「意図」にすぎず、エラーでない結果が返ったものだけが「確定した書き込み」である。
 *
 * これは「これらのターンでどの記憶ファイルが変更されたか」の唯一の情報源であり、
 * スキップ判定（メインのエージェントがこのターンで既に書いたか）と、抽出後の集計
 * （フォーク自身が何を書いたか）の両方で使われる。
 *
 * 【補足】処理は 2 パス:
 * 1. user メッセージ内の tool_result を走査し、tool_use_id → 成功/失敗 の表と、失敗理由の表を作る。
 *    1 メッセージに複数の tool_result がある場合、toolUseResult / toolDenialKind はインデックスで対応する配列になる
 * 2. assistant メッセージ内の Write/Edit の tool_use のうち、対象パスが autoMemoryDirs 配下のものを数える。
 *    失敗理由は、引数 failureByToolUseId（フォーク実行中に記録した詳細）→ メッセージ由来 → 既定値 の順で採用
 */
function collectAutoMemoryWriteStats(
  messages: readonly TranscriptMessage[],
  autoMemoryDirs: readonly string[],
  cwd: string,
  failureByToolUseId: ReadonlyMap<string, AutoMemoryWriteFailure> = new Map(),
): AutoMemoryWriteStats {
  const resultSuccessByToolUseId = new Map<string, boolean>();
  const messageFailureByToolUseId = new Map<string, AutoMemoryWriteFailure>();
  for (const message of messages) {
    if (!isUserMessage(message) || !Array.isArray(message.message.content)) {
      continue;
    }
    const toolResultCount = message.message.content.filter(
      (block) => block.type === 'tool_result',
    ).length;
    let toolResultIndex = 0;
    for (const block of message.message.content) {
      if (block.type === 'tool_result') {
        const metadata =
          toolResultCount > 1 && Array.isArray(message.toolUseResult)
            ? message.toolUseResult[toolResultIndex]
            : message.toolUseResult;
        const denialKind = Array.isArray(message.toolDenialKind)
          ? message.toolDenialKind[toolResultIndex]
          : message.toolDenialKind;
        toolResultIndex++;
        resultSuccessByToolUseId.set(
          block.tool_use_id,
          block.is_error !== true,
        );
        if (block.is_error === true) {
          const metadataRecord =
            metadata !== null && typeof metadata === 'object'
              ? (metadata as Record<string, unknown>)
              : undefined;
          const errorType = metadataRecord?.['errorType'];
          const status = metadataRecord?.['status'];
          messageFailureByToolUseId.set(block.tool_use_id, {
            toolCallId: block.tool_use_id,
            toolName: 'unknown',
            errorClass:
              (typeof errorType === 'string' && errorType) ||
              (typeof status === 'string' && status) ||
              (denialKind ? `tool_denial_${denialKind}` : 'tool_result_error'),
          });
        }
      }
    }
  }

  const successfulPaths = new Set<string>();
  let attemptCount = 0;
  let successCount = 0;
  let failedCount = 0;
  const failures: AutoMemoryWriteFailure[] = [];

  for (const message of messages) {
    if (!isAssistantMessage(message)) {
      continue;
    }

    for (const block of message.message.content) {
      if (
        block.type !== 'tool_use' ||
        (block.name !== WRITE_FILE_TOOL_NAME && block.name !== EDIT_TOOL_NAME)
      ) {
        continue;
      }

      const filePath = getAbsoluteToolPath(
        (block.input as { file_path?: unknown })?.file_path,
        message.cwd ?? cwd,
      );
      if (!filePath) {
        continue;
      }

      if (!isPathInsideAnyDir(filePath, autoMemoryDirs)) {
        continue;
      }

      attemptCount++;
      if (resultSuccessByToolUseId.get(block.id) === true) {
        successCount++;
        successfulPaths.add(filePath);
      } else {
        failedCount++;
        const messageFailure = messageFailureByToolUseId.get(block.id);
        const failure =
          failureByToolUseId.get(block.id) ??
          (messageFailure
            ? { ...messageFailure, toolName: block.name }
            : {
                toolCallId: block.id,
                toolName: block.name,
                errorClass: resultSuccessByToolUseId.has(block.id)
                  ? 'tool_result_error'
                  : 'unknown_tool_failure',
              });
        failures.push({ ...failure, filePath });
      }
    }
  }

  return {
    successfulPaths: [...successfulPaths],
    attemptCount,
    successCount,
    failedCount,
    failures,
  };
}

// 【補足】filePath がいずれかのディレクトリの「配下」にあるか（ディレクトリ自身は含まない）。
function isPathInsideAnyDir(
  filePath: string,
  dirs: readonly string[],
): boolean {
  return dirs.some((dir) => {
    const relative = path.relative(dir, filePath);
    return (
      relative.length > 0 &&
      !relative.startsWith('..') &&
      !path.isAbsolute(relative)
    );
  });
}

// 【補足】複数の集計結果を合算する（undefined は無視）。`...stats` は可変長引数（Java の varargs 相当）。
function mergeAutoMemoryWriteStats(
  ...stats: Array<AutoMemoryWriteStats | undefined>
): AutoMemoryWriteStats {
  const successfulPaths = new Set<string>();
  let attemptCount = 0;
  let successCount = 0;
  let failedCount = 0;
  const failures: AutoMemoryWriteFailure[] = [];

  for (const stat of stats) {
    if (!stat) continue;
    attemptCount += stat.attemptCount;
    successCount += stat.successCount;
    failedCount += stat.failedCount;
    failures.push(...stat.failures);
    for (const filePath of stat.successfulPaths) {
      successfulPaths.add(filePath);
    }
  }

  return {
    successfulPaths: [...successfulPaths],
    attemptCount,
    successCount,
    failedCount,
    failures,
  };
}

function memoryWriteOrigin(params: {
  mainSessionAttempted: boolean;
  autoForkAttempted: boolean;
}): MemoryWriteOrigin {
  if (params.mainSessionAttempted && params.autoForkAttempted) return 'mixed';
  if (params.mainSessionAttempted) return 'main_session';
  if (params.autoForkAttempted) return 'auto_fork';
  return 'none';
}

// 【補足】末尾から遡って、最後のアシスタントメッセージのリクエスト ID を探す（結果通知の紐付け用）。
function getLastAssistantRequestId(
  messages: readonly TranscriptMessage[],
): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.type === 'assistant' && message.requestId) {
      return message.requestId;
    }
  }
  return undefined;
}

// 【補足】例外からエラー種別名（例: 'TypeError'）を取り出す。Error でなければ typeof の結果を使う。
function getErrorClass(error: unknown): string {
  if (error instanceof Error) {
    return error.name || error.constructor.name || 'Error';
  }
  return typeof error;
}

/**
 * Builds a schema registry scoped to the memory-extraction fork's allowed tools.
 *
 * Inlined here (previously a session-level bridge in agent-context-factory)
 * because this is the sole caller. `subscribeMcpProgress: false` — background
 * forks have no UI surface for progress and subscribing would accumulate
 * listeners on the singleton coreEvents emitter.
 *
 * 日本語
 * 記憶抽出フォークに許可されたツールだけに絞ったスキーマレジストリを作る。
 *
 * 呼び出し元がここだけなので、ここにインライン化した（以前は agent-context-factory の
 * セッション単位のブリッジだった）。`subscribeMcpProgress: false` にしているのは、
 * バックグラウンドのフォークには進捗を表示する UI が無く、購読するとシングルトンの
 * coreEvents エミッターにリスナーが溜まり続けてしまうため。
 *
 * 【補足】権限の組み立て:
 * - allow: 許可ツールの基本ルール + 各記憶ルートへの Read（read-write のルートは Edit も）
 * - deny / ask: 親セッションのルールをそのまま引き継ぐ（ユーザーが禁止したパスはフォークでも禁止）
 * - additionalDirectories: 記憶ルートを信頼済みディレクトリとして追加（ワークスペース外でも確認を求めない）
 * onTerminalToolCall は、ツール呼び出しが完了するたびに呼ばれるコールバック（失敗理由の記録に使う）。
 */
function buildMemoryForkBridge(
  config: Config,
  roots: readonly SdkAutoMemoryRoot[],
  onTerminalToolCall?: (call: CompletedToolCall) => void,
): { toolRegistry: ToolRegistry; agentContext: AgentLoopContext } {
  const promptId = `memory-fork-${randomUUID().slice(0, 8)}`;

  const toolRegistry = new ToolRegistry(config);

  const parentRegistry = config.getToolRegistry();
  for (const tool of parentRegistry.getAllTools()) {
    if (MEMORY_FORK_ALLOWED_TOOLS.includes(tool.name)) {
      toolRegistry.registerTool(tool.clone());
    }
  }
  toolRegistry.sortTools();

  const baseContext = buildPermissionContext(MEMORY_FORK_ALLOWED_TOOLS);
  const parentRules = config.permission?.getRules();
  const rootPatterns = roots.flatMap((root) => {
    const pattern = directoryPermissionPattern(root.dir);
    return root.access === 'read-write'
      ? [`Read(${pattern})`, `Edit(${pattern})`]
      : [`Read(${pattern})`];
  });

  // The parent's deny and ask rules come along: a rule the user wrote about a
  // path binds the fork too, and the fork must not become a way around it.
  //
  // 日本語
  // 親の deny（拒否）ルールと ask（確認）ルールは引き継ぐ: ユーザーがあるパスについて書いたルールは
  // フォークにも適用され、フォークがそれを回避する抜け道になってはならない。
  const permissionContext: PermissionContext = {
    ...baseContext,
    rules: {
      allow: {
        session: [...(baseContext.rules?.allow.session ?? []), ...rootPatterns],
      },
      deny: { ...(parentRules?.deny ?? {}) },
      ask: { ...(parentRules?.ask ?? {}) },
    },
    // The roots are trusted directories for this fork; that is what keeps the
    // workspace-boundary check from asking about paths inside them.
    //
    // 日本語
    // 記憶ルートはこのフォークにとって信頼済みディレクトリである。これによって、ワークスペース境界の
    // チェックがルート内のパスについて（ユーザーに）確認を求めないようになる。
    // 【補足】バックグラウンド処理には確認に答えるユーザーがいないため、確認が出ると処理が進まない。
    additionalDirectories: roots.map((root) => root.dir),
  };

  const context: AgentLoopContext = {
    config,
    promptId,
    toolRegistry,
    toolCallSnapshots: config.toolCallSnapshots,
    permission: config.permission,
    permissionContext: () => permissionContext,
    onCompletedToolCall: onTerminalToolCall,
    ...createConversationMessageAccessors(config),
  };

  return { toolRegistry, agentContext: context };
}

// 【補足】UI（AppContainer.tsx）などへ抽出の進行を知らせるためのコールバック群。すべて任意。
export interface AutoMemoryCallbacks {
  /**
   * Invoked once the service has decided to run a background memory fork for
   * the current turn. Skipped when the turn already wrote memory files itself.
   *
   * 日本語
   * 現在のターンについてバックグラウンドの記憶フォークを実行すると決めた時点で、一度呼ばれる。
   * ターン自身が既に記憶ファイルを書いている場合は呼ばれない。
   */
  onExtractionStarted?: () => void;
  /**
   * Invoked after a started background memory fork finishes, even when it
   * saves no files or fails. Lets the UI clear transient progress state.
   *
   * 日本語
   * 開始したバックグラウンドの記憶フォークが終わった後に呼ばれる。ファイルを 1 つも保存しなかった場合や
   * 失敗した場合でも呼ばれる。UI が一時的な進捗表示を消せるようにするため。
   */
  onExtractionFinished?: (result?: AutoMemoryExtractionResult) => void;
  /**
   * Invoked after a background extraction that saved memories, with the absolute
   * paths of the topic files the fork wrote this run (the MEMORY.md index is
   * already excluded). The display layer derives its transient saved-item count
   * from this source of truth.
   *
   * 日本語
   * 記憶を保存したバックグラウンド抽出の後に、今回フォークが書いたトピックファイルの絶対パス一覧
   * （MEMORY.md 索引は除外済み）を渡して呼ばれる。表示層は、一時的に表示する保存件数をこの情報から求める。
   */
  onMemoriesSaved?: (memoryPaths: string[]) => void;
  // 【補足】onMemoryRefresh: 記憶の再読み込み（システムプロンプトへの反映など）を促す合図【推測】。
  // onGenerationResult: スキップ・失敗も含め、1 回の判定の結果を詳細に通知する（主に SDK 向け）。
  onMemoryRefresh?: () => void;
  onGenerationResult?: (result: AutoMemoryGenerationResult) => void;
}

// 【補足】SDK から指定される記憶ルート。id は結果通知で使う識別子、access は読み取り専用か読み書き可か。
export interface SdkAutoMemoryRoot {
  id: string;
  dir: string;
  access: 'read' | 'read-write';
  /** Relative path treated as this root's index. Omit when every file is content. （このルートの索引ファイルとして扱う相対パス。すべてのファイルが内容ファイルなら省略する） */
  indexFile?: string;
}

// 【補足】SDK 制御時の生成設定。prompt は抽出フォークに渡す SDK 側の指示文。
// configureSdkGeneration() で設定されると、ネイティブの記憶ディレクトリや MEMORY.md 前提の指示の代わりに使われる。
export interface SdkAutoMemoryGenerationConfig {
  roots: SdkAutoMemoryRoot[];
  prompt: string;
}

// 【補足】onGenerationResult で通知する結果。status の意味:
// saved = 全部書けた / partial = 一部失敗 / no_change = 実行したが書く必要が無かった /
// skipped = 条件により実行しなかった / failed = 失敗。
// writtenFiles / failedFiles はどのルート（rootId）のどのファイルかを示す。
export interface AutoMemoryGenerationResult {
  status: 'saved' | 'partial' | 'no_change' | 'skipped' | 'failed';
  attemptId: string;
  reason?: string;
  origin: 'main_session' | 'turn_complete';
  sourceRequestIds?: string[];
  modelRequestIds?: string[];
  writtenFiles: Array<{ rootId: string; path: string }>;
  failedFiles: Array<{
    rootId: string;
    path: string;
    error?: string;
  }>;
  indexUpdated?: boolean;
  contentUpdated?: boolean;
  durationMs: number;
  usage?: ForkedAgentCompletion['totalUsage'];
  credits?: number;
}

// 【補足】判別可能なユニオン型（discriminated union）。status の値で、どちらの形かを TS が判別できる
// （failed のときだけ error がある）。Java の sealed interface + record に近い。
export type AutoMemoryExtractionResult =
  | { status: 'completed'; parentRequestSetId?: string }
  | { status: 'failed'; error: string; parentRequestSetId?: string };

/**
 * Orchestrates background memory extraction after each conversation turn.
 * Coalescing: if extraction is in progress, the latest context is stashed
 * and processed after the current run finishes (while loop, not recursion).
 *
 * 日本語
 * 会話の各ターンの後に行うバックグラウンドの記憶抽出を取りまとめる。
 * 合流（coalescing）: 抽出の実行中に新しいターンが来たら、最新のコンテキストだけを退避しておき、
 * 現在の実行が終わってから処理する（再帰ではなく while ループで）。
 *
 * 【補足】例: ターン1で抽出開始 → 実行中にターン2・ターン3が完了 → pendingContext はターン3で上書き →
 * ターン1の抽出が終わるとターン3のコンテキストで 1 回だけ追加実行（ターン2の内容もカーソル以降なので含まれる）。
 * 主なフィールド:
 * - inProgress / currentPromise: 実行中フラグと、その Promise（drain で待つため）
 * - lastProcessedMessageUuid: どこまでのメッセージを処理済みかのカーソル
 * - turnsSinceLastExtraction: N ターンに 1 回の頻度制御用カウンタ
 * - generationStrategySession / independentIncrementalAgent: 抽出戦略の選択と、独立エージェント（遅延生成）
 * - sdkGenerationConfig: SDK から設定された場合の記憶ルートと指示
 */
export class AutoMemoryExtractionService {
  private inProgress = false;
  private pendingContext: PendingContext | null = null;
  private currentPromise: Promise<void> | null = null;
  private lastProcessedMessageUuid: string | null = null;
  private turnsSinceLastExtraction = 0;
  private readonly generationStrategySession =
    new AutoMemoryGenerationStrategySession();
  private independentIncrementalAgent?: IndependentModelIncrementalMemoryAgent;
  private readonly callbacks: AutoMemoryCallbacks;
  private sdkGenerationConfig?: SdkAutoMemoryGenerationConfig;

  constructor(
    private readonly config: Config,
    callbacks: AutoMemoryCallbacks = {},
  ) {
    this.callbacks = callbacks;
  }

  // 【補足】SDK からの生成設定を登録／解除（undefined）する。
  configureSdkGeneration(
    config: SdkAutoMemoryGenerationConfig | undefined,
  ): void {
    this.sdkGenerationConfig = config;
  }

  // 【補足】ターン完了時の入口。
  // 1. SDK 制御でもなく、ターン完了時の自動生成も無効なら何もしない
  // 2. 親リクエストのキャッシュ安全なスナップショットがあれば、配列をコピーして固定する
  //    （後続のターンで中身が書き換わっても影響を受けないように）
  // 3. 実行中なら pendingContext に退避して戻る（合流）。そうでなければ抽出ループを開始して完了を待つ
  async onTurnComplete(ctx: AutoMemoryTurnContext): Promise<void> {
    const sdkControlled =
      isSDKMode() ||
      this.sdkGenerationConfig !== undefined ||
      this.config.isSdkMemoryRequestActive?.() === true;
    if (!sdkControlled && !isAutoMemoryTurnCompleteGenerationEnabled()) return;

    const cacheSafeQuerySnapshot = this.config.getCacheSafeQuerySnapshot?.();
    const pendingContext: PendingContext = cacheSafeQuerySnapshot
      ? {
          ...ctx,
          cacheSafeQuerySnapshot: {
            ...cacheSafeQuerySnapshot,
            forkContextMessages: [
              ...cacheSafeQuerySnapshot.forkContextMessages,
            ],
            toolSchemas: [...cacheSafeQuerySnapshot.toolSchemas],
          },
        }
      : ctx;

    if (this.inProgress) {
      this.pendingContext = pendingContext;
      return;
    }

    this.currentPromise = this.runExtractionLoop(pendingContext);
    await this.currentPromise;
  }

  // 【補足】実行中の抽出（フォーク版と独立エージェント版の両方）の終了を待つ。
  // timeoutMs 指定時はその時間で待つのを諦める。unref() はタイマーがプロセス終了を妨げないようにする指定。
  async drain(timeoutMs?: number): Promise<void> {
    const drainPromise = Promise.all([
      this.currentPromise ?? Promise.resolve(),
      this.independentIncrementalAgent?.drain() ?? Promise.resolve(),
    ]).then(() => undefined);
    if (timeoutMs === undefined) {
      await drainPromise;
      return;
    }
    await Promise.race([
      drainPromise,
      new Promise<void>((resolve) => setTimeout(resolve, timeoutMs).unref()),
    ]);
  }

  // 【補足】独立モデルによる増分抽出エージェントを初回だけ生成して使い回す。
  // `Extract<Union, {kind: ...}>` はユニオン型から該当する型だけを取り出す TS のユーティリティ型。
  private getOrCreateIndependentIncrementalAgent(
    selection: Extract<
      AutoMemoryGenerationSelection,
      { kind: 'independent_model_incremental' }
    >,
  ): IndependentModelIncrementalMemoryAgent {
    if (this.independentIncrementalAgent) {
      return this.independentIncrementalAgent;
    }
    const sessionStateStore = new SessionStateStore({
      projectRoot: this.config.getSessionArtifactProjectRoot(),
      sessionId: this.config.getSessionId(),
      persist: this.config.getSessionPersistence(),
    });
    runLogger.log('[AutoMemoryGeneration] selected A strategy', {
      model: selection.model,
    });
    this.independentIncrementalAgent =
      new IndependentModelIncrementalMemoryAgent({
        config: this.config,
        sessionStateStore,
        model: selection.model,
      });
    return this.independentIncrementalAgent;
  }

  // 【補足】合流処理の本体。1 回抽出するたびに pendingContext を確認し、あれば続けて処理する。
  // 2 回目以降は isTrailingRun = true（頻度制御を通さず即実行）。個々の失敗はログに残して続行する。
  private async runExtractionLoop(ctx: PendingContext): Promise<void> {
    this.inProgress = true;
    try {
      let current: PendingContext | null = ctx;
      let isTrailingRun = false;
      while (current) {
        try {
          await this.doExtraction(current, isTrailingRun);
        } catch (err) {
          runLogger.debug(
            '[AutoMemory] extraction error:',
            err instanceof Error ? err.message : String(err),
          );
        }
        current = this.pendingContext;
        this.pendingContext = null;
        isTrailingRun = current !== null;
      }
    } finally {
      this.inProgress = false;
      this.currentPromise = null;
    }
  }

  /**
   * Shared Turn Complete cadence for every Auto Memory generation strategy.
   * A trailing coalesced run and an SDK-approved turn bypass the interval,
   * matching the existing extraction behavior.
   *
   * 日本語
   * すべての自動記憶生成戦略で共通の、ターン完了時の実行頻度（cadence）判定。
   * 合流した後続実行（trailing run）と、SDK が承認したターンは間隔判定を通さない
   * （既存の抽出の挙動に合わせている）。
   * 【補足】通常のターンではカウンタを 1 増やし、N（getAutoMemoryExtractionEveryNTurns()）未満なら false。
   * 実行すると決まったらカウンタを 0 に戻す。
   */
  private shouldRunForTurnCompleteInterval(
    ctx: Pick<AutoMemoryTurnContext, 'skipExtractionIntervalGate'>,
    isTrailingRun: boolean,
  ): boolean {
    if (!isTrailingRun && !ctx.skipExtractionIntervalGate) {
      this.turnsSinceLastExtraction += 1;
      if (
        this.turnsSinceLastExtraction < getAutoMemoryExtractionEveryNTurns()
      ) {
        return false;
      }
    }
    this.turnsSinceLastExtraction = 0;
    return true;
  }

  // 【補足】1 回分の抽出処理。前半で各種情報と内部関数を用意し、後半（try ブロック）で実行する。
  // - runtimeRoots: 対象の記憶ルート。SDK 設定があればそれ、なければネイティブの user/project ルート
  // - writableRoots: そのうち書き込み可能なもの
  // - knownMemoryDirs: 「メインセッションが記憶を書いたか」の判定に使う既知の記憶ディレクトリ
  // - newMessages: 前回処理以降のメッセージ
  private async doExtraction(
    ctx: PendingContext,
    isTrailingRun = false,
  ): Promise<void> {
    const lastMessage = ctx.messages.at(-1);
    const nativeScopedDirs = getScopedAutoMemoryDirs(this.config);
    const runtimeRoots: SdkAutoMemoryRoot[] = this.sdkGenerationConfig
      ? this.sdkGenerationConfig.roots
      : nativeScopedDirs.map(({ scope, dir }) => ({
          id: scope,
          dir,
          access: 'read-write',
        }));
    const writableRoots = runtimeRoots.filter(
      (root) => root.access === 'read-write',
    );
    const knownMemoryDirs = this.sdkGenerationConfig
      ? runtimeRoots.map(({ dir }) => ({ scope: 'project' as const, dir }))
      : getKnownAutoMemoryDirs(this.config);
    const newMessages = getMessagesSinceCursor(
      ctx.messages,
      this.lastProcessedMessageUuid,
    );
    const newMessageCount = countModelVisibleMessages(newMessages);
    const requestId =
      ctx.parentRequestId ?? getLastAssistantRequestId(newMessages);
    const attemptId = randomUUID();
    const startedAtMs = Date.now();
    let generationCompletion: ForkedAgentCompletion | undefined;

    // 【補足】索引ファイル（ネイティブでは MEMORY.md、SDK では各ルートの indexFile）かどうか。
    // 索引の更新は「記憶を保存した件数」には数えない。
    const isIndexPath = (filePath: string): boolean => {
      if (!this.sdkGenerationConfig) {
        return path.basename(filePath) === MEMORY_INDEX_FILENAME;
      }
      const absoluteFilePath = path.resolve(filePath);
      return runtimeRoots.some(
        (root) =>
          root.indexFile !== undefined &&
          path.resolve(root.dir, root.indexFile) === absoluteFilePath,
      );
    };

    // 【補足】ファイルを含むルートのうち、最も深い（パスが長い）ものを返す（ルートが入れ子の場合に対応）。
    const findMostSpecificRoot = (
      filePath: string,
    ): SdkAutoMemoryRoot | undefined =>
      runtimeRoots
        .filter(({ dir }) => {
          const relative = path.relative(dir, filePath);
          return (
            relative !== '' &&
            !relative.startsWith('..') &&
            !path.isAbsolute(relative)
          );
        })
        .sort((left, right) => right.dir.length - left.dir.length)[0];

    // 【補足】結果を onGenerationResult で通知する内部関数。内部の status（success/skipped/failed）を
    // 外部向けの status（saved/partial/no_change/skipped/failed）に変換し、書けたファイル・失敗したファイルを
    // ルート単位に整理し、所要時間・トークン使用量・クレジット（課金）も添える。
    // 失敗リストからは、別の試行で最終的に書けたファイルを除外している。
    const reportResult = async (params: {
      status: 'success' | 'skipped' | 'failed';
      skipReason?: string;
      errorClass?: string;
      errorMessage?: string;
      memoryPaths?: string[];
      writtenPaths?: string[];
      writeOrigin?: MemoryWriteOrigin;
      writeStats?: AutoMemoryWriteStats;
      generationMethod?: 'auto_fork' | 'auto_independent_incremental';
    }) => {
      const memoryPaths = params.memoryPaths ?? [];
      const writtenPaths = params.writtenPaths ?? memoryPaths;
      const writeStats = params.writeStats;
      const durationMs = Date.now() - startedAtMs;
      const billing = generationCompletion
        ? getForkCompletionBilling(generationCompletion)
        : undefined;
      const writtenFileResults = writtenPaths.flatMap((filePath) => {
        const root = findMostSpecificRoot(filePath);
        return root ? [{ rootId: root.id, path: filePath }] : [];
      });
      const successfulPaths = new Set(
        writtenPaths.map((filePath) => path.resolve(filePath)),
      );
      const failedFilesByPath = new Map<
        string,
        AutoMemoryGenerationResult['failedFiles'][number]
      >();
      for (const failure of writeStats?.failures ?? []) {
        if (!failure.filePath) continue;
        const absolutePath = path.resolve(failure.filePath);
        if (successfulPaths.has(absolutePath)) continue;
        const root = findMostSpecificRoot(absolutePath);
        if (!root) continue;
        failedFilesByPath.set(absolutePath, {
          rootId: root.id,
          path: absolutePath,
          error: failure.errorClass,
        });
      }
      const failedFiles = [...failedFilesByPath.values()];
      const indexUpdated = writtenPaths.some(isIndexPath);
      const contentUpdated = writtenPaths.some(
        (filePath) => !isIndexPath(filePath),
      );
      const origin =
        params.writeOrigin === 'main_session'
          ? ('main_session' as const)
          : ('turn_complete' as const);
      const sdkStatus: AutoMemoryGenerationResult['status'] =
        writtenFileResults.length > 0
          ? failedFiles.length > 0
            ? 'partial'
            : 'saved'
          : params.status === 'failed'
            ? 'failed'
            : params.skipReason === 'no_memory_written'
              ? 'no_change'
              : 'skipped';
      this.callbacks.onGenerationResult?.({
        status: sdkStatus,
        attemptId,
        reason:
          sdkStatus === 'saved'
            ? undefined
            : sdkStatus === 'partial'
              ? 'Some memory files could not be written'
              : (params.skipReason ?? params.errorMessage ?? params.errorClass),
        origin,
        sourceRequestIds: requestId ? [requestId] : undefined,
        modelRequestIds: generationCompletion?.modelRequestIds,
        writtenFiles: writtenFileResults,
        failedFiles,
        indexUpdated,
        contentUpdated,
        durationMs,
        usage: generationCompletion?.totalUsage,
        credits: billing?.credits,
      });
    };

    // 【補足】Plan モード（計画のみでファイルを変更しないモード）中は抽出しない。
    // カーソルは進めるので、Plan モード中の会話は後で抽出対象にならない。
    if (this.config.isPlanMode?.()) {
      runLogger.debug('[AutoMemory] skipping extraction; plan mode is active');
      if (lastMessage?.uuid) {
        this.lastProcessedMessageUuid = lastMessage.uuid;
      }
      await reportResult({
        status: 'skipped',
        skipReason: 'plan_mode_active',
      });
      return;
    }

    let directWriteStats: AutoMemoryWriteStats | undefined;
    let directActiveScopeWriteStats: AutoMemoryWriteStats | undefined;
    let extractionError: string | undefined;
    let extractionStarted = false;

    try {
      // Active memory roots may contain PROJECT, USER, or both.
      // 有効な記憶ルートは PROJECT、USER、またはその両方の場合がある。（書き込み前にディレクトリを用意する）
      await Promise.all(
        runtimeRoots.map(({ dir }) => ensureAutoMemoryDir(dir)),
      );

      directWriteStats =
        newMessages.length > 0
          ? collectAutoMemoryWriteStats(
              newMessages,
              knownMemoryDirs.map(({ dir }) => dir),
              this.config.getWorkingDir(),
            )
          : undefined;
      directActiveScopeWriteStats =
        newMessages.length > 0
          ? collectAutoMemoryWriteStats(
              newMessages,
              writableRoots.map(({ dir }) => dir),
              this.config.getWorkingDir(),
            )
          : undefined;

      // 【補足】メインのエージェントがこのターンで既に（書き込み可能な）記憶ルートへの書き込みに成功していれば、
      // 重複して抽出しないようスキップする。ユーザーが「これを覚えて」と頼んだ場合などが該当。
      if (
        directActiveScopeWriteStats &&
        directActiveScopeWriteStats.successCount > 0
      ) {
        const directReportStats =
          directWriteStats ?? directActiveScopeWriteStats;
        runLogger.debug(
          '[AutoMemory] skipping extraction; current turn already wrote memory files',
        );
        if (lastMessage?.uuid) {
          this.lastProcessedMessageUuid = lastMessage.uuid;
        }
        await reportResult({
          status: 'skipped',
          skipReason: 'main_session_direct_memory_write',
          memoryPaths: directReportStats.successfulPaths.filter(
            (filePath) => !isIndexPath(filePath),
          ),
          writtenPaths: directReportStats.successfulPaths,
          writeOrigin: 'main_session',
          writeStats: directReportStats,
        });
        return;
      }

      // Match the native extraction cadence: count only eligible turns. Keep
      // the cursor unchanged while throttled so the eventual run sees all
      // model-visible messages accumulated across the N turns. A context that
      // arrived while a fork was already running is committed work and runs
      // immediately rather than being throttled a second time.
      //
      // 日本語
      // ネイティブの抽出頻度に合わせる: 条件を満たしたターンだけを数える。間引かれている間はカーソルを
      // 動かさないので、最終的に実行されたときには N ターン分に溜まったモデル可視メッセージがすべて見える。
      // フォークの実行中に届いたコンテキストは「確定した作業」であり、二重に間引かず即座に実行する。
      if (!this.shouldRunForTurnCompleteInterval(ctx, isTrailingRun)) {
        await reportResult({
          status: 'skipped',
          skipReason: 'turn_interval_gate',
        });
        return;
      }

      const sdkControlled =
        isSDKMode() ||
        this.sdkGenerationConfig !== undefined ||
        this.config.isSdkMemoryRequestActive?.() === true;
      // 【補足】SDK 制御でない場合は抽出戦略を選ぶ。independent_model_incremental（独立した別モデルで
      // 増分抽出する「A 戦略」）が選ばれたら、その実行を予約（schedule）してここで戻る。
      // 結果はコールバックで受け取り、フォーク版と同じ形式で reportResult() に流す。
      if (!sdkControlled) {
        const selection = this.generationStrategySession.resolve(false);
        if (selection.kind === 'independent_model_incremental') {
          this.getOrCreateIndependentIncrementalAgent(selection).schedule(
            ctx,
            async (result) => {
              generationCompletion = {
                model: result.model,
                requestId: result.modelRequestIds.at(-1),
                modelRequestIds: result.modelRequestIds,
                modelRequests: result.modelRequests,
                modelRequestResults: result.modelRequestResults,
                totalUsage: result.totalUsage,
                durationMs: result.durationMs,
                success: result.status === 'completed',
              };
              const memoryPaths = result.writtenPaths.filter(
                (filePath) => path.basename(filePath) !== MEMORY_INDEX_FILENAME,
              );
              const status =
                result.status === 'completed'
                  ? memoryPaths.length > 0
                    ? 'success'
                    : result.writeStats.failedCount > 0
                      ? 'failed'
                      : 'skipped'
                  : 'failed';
              // Route the independent incremental agent's terminal outcome
              // through the shared auto-memory generation result callback.
              // 独立増分エージェントの最終結果を、共通の自動記憶生成結果コールバックに流す。
              await reportResult({
                status,
                skipReason:
                  status === 'skipped' ? 'no_memory_written' : undefined,
                errorClass:
                  status === 'failed'
                    ? result.status === 'stopped'
                      ? 'aborted'
                      : 'independent_memory_agent_failed'
                    : undefined,
                errorMessage: result.error,
                memoryPaths,
                writtenPaths: result.writtenPaths,
                writeOrigin:
                  result.writeStats.attemptCount > 0
                    ? 'auto_independent_agent'
                    : 'none',
                writeStats: result.writeStats,
                generationMethod: 'auto_independent_incremental',
              });
              if (result.status === 'completed' && memoryPaths.length > 0) {
                this.callbacks.onMemoriesSaved?.(memoryPaths);
                this.callbacks.onMemoryRefresh?.();
              }
            },
          );
          return;
        }
      }

      // 【補足】フォークに渡す指示文（directive）を作る。SDK 制御なら SDK の prompt とルート一覧、
      // ネイティブなら既存の MEMORY.md 索引とファイル一覧を読み込んで buildMemoryExtractionDirective() で生成する。
      let directive: string;
      if (this.sdkGenerationConfig) {
        directive = [
          'You are now acting as the memory extraction subagent.',
          '',
          this.sdkGenerationConfig.prompt,
          '',
          'SDK-controlled memory roots:',
          ...runtimeRoots.map(
            (root) =>
              `- ${root.id}: ${root.dir} (${root.access}${
                root.indexFile ? `; index: ${root.indexFile}` : ''
              })`,
          ),
          '',
          'Use only these roots. Do not access a root parent or sibling path.',
        ].join('\n');
      } else {
        // Native mode keeps the existing MEMORY.md index and manifest prompt.
        // ネイティブモードでは、既存の MEMORY.md 索引とファイル一覧（manifest）のプロンプトを維持する。
        const roots: MemoryExtractionRoot[] = await Promise.all(
          nativeScopedDirs.map(async ({ scope, dir }) => {
            const [index, files] = await Promise.all([
              loadMemoryIndex(getMemoryIndexPath(dir)),
              listMemoryFileNames(dir),
            ]);
            return { scope, dir, index, files };
          }),
        );
        directive = buildMemoryExtractionDirective(roots, newMessageCount);
      }

      const parentSnapshot = ctx.cacheSafeQuerySnapshot;
      const extractionModel = parentSnapshot?.model ?? this.config.getModel();
      // Prefer the completed parent request's exact API-ready prefix. The
      // legacy reconstruction remains for session owners that have not wired
      // cache-safe snapshots yet.
      //
      // 日本語
      // 完了した親リクエストの「API にそのまま送れる」正確なプレフィックス（先頭部分）を優先して使う。
      // 従来の再構築方式は、キャッシュ安全なスナップショットをまだ配線していないセッション所有者のために残している。
      // 【補足】LLM のプロンプトキャッシュは先頭からの完全一致で効くため、親と同じバイト列を送れるほど安く速くなる。
      const forkContextMessages =
        parentSnapshot?.forkContextMessages ??
        buildForkContextMessages(
          ctx.messages,
          this.config.getMemoryContextManager?.()?.getUserContext(),
          buildModelProjectionOptions(this.config, extractionModel),
        );

      // 【補足】フォーク内で Write/Edit が失敗・キャンセルされたら、その理由を tool_use ID ごとに記録しておく。
      // 後で collectAutoMemoryWriteStats() に渡し、失敗理由をより正確に報告するため。
      const forkFailureByToolUseId = new Map<string, AutoMemoryWriteFailure>();
      const {
        toolRegistry: childSchemaRegistry,
        agentContext: memoryAgentContext,
      } = buildMemoryForkBridge(this.config, runtimeRoots, (call) => {
        const toolName = call.request.name;
        if (toolName !== WRITE_FILE_TOOL_NAME && toolName !== EDIT_TOOL_NAME) {
          return;
        }
        if (
          call.status === CoreToolCallStatus.Success &&
          call.response.isError !== true
        ) {
          return;
        }
        forkFailureByToolUseId.set(call.request.callId, {
          toolCallId: call.request.callId,
          toolName,
          errorClass:
            call.response.errorType ??
            (call.status === CoreToolCallStatus.Cancelled
              ? 'cancelled'
              : 'tool_result_error'),
        });
      });
      // Advertise parent's exact tool schemas so the fork's prefix (system +
      // tools + history) is byte-identical to the parent's — enabling prompt
      // cache hits on the replayed history. Execution is still restricted to
      // MEMORY_FORK_ALLOWED_TOOLS via the child bridge's permission context.
      //
      // 日本語
      // 親とまったく同じツールスキーマを LLM に提示し、フォークのプレフィックス（システム + ツール + 履歴）を
      // 親とバイト単位で一致させる。これにより再送する履歴でプロンプトキャッシュがヒットする。
      // ただし実際に実行できるのは、子ブリッジの権限コンテキストにより MEMORY_FORK_ALLOWED_TOOLS に限られる。
      const toolRegistry =
        wrapWithParentToolSchemas(
          parentSnapshot?.toolSchemas ?? this.config.getParentToolSchemas?.(),
          this.config,
          childSchemaRegistry,
        ) ?? childSchemaRegistry;

      this.callbacks.onExtractionStarted?.();
      extractionStarted = true;

      const rootSessionId = this.config.getSessionId();
      // 【補足】`Awaited<ReturnType<typeof f>>` は「関数 f の戻り値の Promise を解いた型」を得る TS の型演算。
      // 最大 5 ターン、親スナップショットがあれば出力トークン上限や思考予算なども親と揃える。
      let forkResult: Awaited<ReturnType<typeof runForkedAgent>>;
      try {
        forkResult = await runForkedAgent({
          config: this.config,
          parentSelection:
            parentSnapshot?.model === extractionModel
              ? parentSnapshot.modelResolution
              : undefined,
          prompt: directive,
          sessionId: rootSessionId,
          promptId: 'memory-fork',
          systemPrompt: parentSnapshot
            ? parentSnapshot.systemPrompt
            : ctx.systemPrompt,
          forkContextMessages,
          forkLabel: 'memory-fork',
          maxTurns: 5,
          ...(parentSnapshot
            ? {
                maxOutputTokens: parentSnapshot.maxOutputTokens,
                thinkingBudget: parentSnapshot.thinkingBudget,
                reasoningEffort: parentSnapshot.reasoningEffort,
                generation: parentSnapshot.generation,
                contextWindow: parentSnapshot.contextWindow,
              }
            : {}),
          toolRegistry,
          toolExecutor: this.config.getToolExecutor(),
          agentContext: memoryAgentContext,
          parentRequestSetId: ctx.parentRequestSetId,
          parentBusinessInfo: ctx.parentBusinessInfo,
          customContext: ctx.customContext,
          skipCacheWrite: true,
          workdirs: this.config.getWorkspaceContext().getDirectories(),
          sessionScopeId: rootSessionId,
          onCompleted: (completion) => {
            generationCompletion = completion;
          },
        });
      } finally {
        toolRegistry.dispose();
      }
      if (lastMessage?.uuid) {
        this.lastProcessedMessageUuid = lastMessage.uuid;
      }

      // 【補足】フォークが終わったのでカーソルを進める（上の if）。
      // Count only what THIS fork successfully wrote, derived from its own result
      // messages —
      // never from a directory file-count snapshot. A before/after directory diff
      // races with concurrent foreground memory writes: while this fork is in
      // flight, the next user turn (coalesced into pendingContext) can save memory
      // files itself, inflating the "after" count and making the banner claim the
      // background extraction saved memories it never wrote. Reading the fork's own
      // successful Write/Edit tool results isolates its contribution. Native and
      // explicitly declared custom index touches are excluded from content files.
      //
      // 日本語
      // 「このフォーク」が書き込みに成功したものだけを、フォーク自身の結果メッセージから数える。
      // ディレクトリのファイル数のスナップショットから数えてはならない。実行前後のディレクトリ差分は、
      // フォアグラウンドでの同時の記憶書き込みと競合する: このフォークの実行中に、次のユーザーターン
      // （pendingContext に合流したもの）が自分で記憶ファイルを保存することがあり、「後」の数が増えて、
      // バックグラウンド抽出が書いてもいない記憶を保存したとバナーが表示してしまう。フォーク自身の
      // 成功した Write/Edit のツール結果を読むことで、その寄与だけを切り出せる。ネイティブの索引や、
      // 明示的に宣言されたカスタム索引への変更は、内容ファイルの数から除外する。
      // 【補足】SDK 制御時は索引の更新も「保存した変更」として数える（savedChanges）。
      const forkWriteStats = collectAutoMemoryWriteStats(
        forkResult.messages,
        writableRoots.map(({ dir }) => dir),
        this.config.getWorkingDir(),
        forkFailureByToolUseId,
      );
      const writtenPaths = forkWriteStats.successfulPaths;
      const memoryPaths = writtenPaths.filter(
        (filePath) => !isIndexPath(filePath),
      );
      const newMemories = memoryPaths.length;
      const savedChanges = this.sdkGenerationConfig
        ? writtenPaths.length
        : newMemories;
      const writeOrigin = memoryWriteOrigin({
        mainSessionAttempted: (directWriteStats?.attemptCount ?? 0) > 0,
        autoForkAttempted: forkWriteStats.attemptCount > 0,
      });
      const writeStats = mergeAutoMemoryWriteStats(
        directWriteStats,
        forkWriteStats,
      );
      const status =
        savedChanges > 0
          ? 'success'
          : writeStats.failedCount > 0
            ? 'failed'
            : 'skipped';
      await reportResult({
        status,
        skipReason: status === 'skipped' ? 'no_memory_written' : undefined,
        errorClass: status === 'failed' ? 'memory_write_failed' : undefined,
        memoryPaths,
        writtenPaths,
        writeOrigin,
        writeStats,
      });
      if (savedChanges > 0) {
        runLogger.log(
          `[AutoMemory] Saved ${savedChanges} memory change${savedChanges === 1 ? '' : 's'}: ${writtenPaths
            .map((filePath) => path.basename(filePath))
            .join(', ')}`,
        );
        // Hand only content-file paths to the display layer so its transient
        // success count excludes native or explicitly declared index writes.
        // 表示層には内容ファイルのパスだけを渡し、一時的な成功件数にネイティブや明示宣言された索引の書き込みを含めない。
        if (memoryPaths.length > 0) {
          this.callbacks.onMemoriesSaved?.(memoryPaths);
        }
        this.callbacks.onMemoryRefresh?.();
      }
    } catch (err) {
      // 【補足】失敗を通知してから再送出する（runExtractionLoop() 側でログに残される）。
      // finally では、開始通知を出していた場合に限り、必ず終了通知を出して UI の進捗表示を消させる。
      extractionError = err instanceof Error ? err.message : String(err);
      await reportResult({
        status: 'failed',
        errorClass: getErrorClass(err),
        errorMessage: extractionError,
        writeOrigin:
          (directWriteStats?.attemptCount ?? 0) > 0 ? 'main_session' : 'none',
        writeStats: directWriteStats,
      });
      throw err;
    } finally {
      if (extractionStarted) {
        this.callbacks.onExtractionFinished?.(
          extractionError
            ? {
                status: 'failed',
                error: extractionError,
                parentRequestSetId: ctx.parentRequestSetId,
              }
            : {
                status: 'completed',
                parentRequestSetId: ctx.parentRequestSetId,
              },
        );
      }
    }
  }
}
