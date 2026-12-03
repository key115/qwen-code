/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Background dream consolidation service.
 *
 * This follows the same lifecycle shape as the CLI's Stop-hook background
 * bookkeeping: initialize once for a Config, then fire-and-forget after a main
 * session turn completes. The actual fork runs through runForkedAgent with the
 * parent's context and exact tool schemas for prompt-cache alignment, while
 * execution is restricted to read/search tools, read-only shell commands, and
 * scoped memory writes.
 *
 * 日本語
 * バックグラウンドで記憶を整理する Dream サービス。
 *
 * CLI の Stop フック（ターン終了時）で行うバックグラウンドの後処理と同じライフサイクルに従う:
 * Config ごとに一度だけ初期化し、メインセッションの 1 ターンが終わった後に「投げっぱなし」
 * （fire-and-forget、完了を待たない）で起動する。実際のフォーク（分岐エージェント）は
 * runForkedAgent で実行し、プロンプトキャッシュを効かせるために親セッションのコンテキストと
 * まったく同じツールスキーマを使う。一方で実行できる操作は、読み取り/検索ツール、
 * 読み取り専用のシェルコマンド、および記憶ディレクトリ内への書き込みに制限される。
 */

// 【補足】このファイルの役割: 「Dream」= 過去のセッション記録（transcript）を LLM に読み返させ、
// 長期記憶ファイル（MEMORY.md と各トピックファイル）を統合・修正させる自動処理の本体。
// 全体の流れ（tryRunDream）:
// 1. 有効判定（リモートワーカーでない／自動記憶が有効／Dream 設定が有効）
// 2. 記憶ルート（user スコープ・project スコープ）ごとに前回整理時刻を読み、minHours 経過したものを選ぶ
// 3. 走査の間引き（scanThrottleMinutes）を確認し、前回以降に更新されたセッション数が minSessions 以上のものを候補にする
// 4. 候補ごとにロックを取得し、ルートごとにフォークしたエージェントで整理プロンプトを実行
// 5. 成功したルートは完了マーク、失敗・未処理のルートはロックをロールバック
// 呼び出し元: packages/harness/core/src/hooks/hookSystem.ts（initAutoDream）、
// hooks/coordinators.ts（ターン完了時に executeAutoDream）、
// packages/harness/cli/src/thread-manager/thread-session/threadSession.ts（終了時に drainAutoDream）。

import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Config } from '../../config/config.js';
import {
  createConversationMessageAccessors,
  type AgentLoopContext,
} from '../../config/agent-loop-context.js';
import { buildPermissionContext } from '../../agents/agent-context-factory.js';
import { wrapWithParentToolSchemas } from '../../agents/fork-subagent.js';
import {
  runForkedAgent,
} from '../../core/forkedAgent.js';
import { buildForkCheckerMap } from '../../tools/tool-checkers/fork-restrictions.js';
import { ToolRegistry } from '../../tools/tool-registry.js';

import {
  getScopedAutoMemoryDirs,
  ensureAutoMemoryDir,
  MEMORY_INDEX_FILENAME,
  type ScopedAutoMemoryDir,
} from '../../memory/structured-memory-store.js';
import {
  EDIT_TOOL_NAME,
  GLOB_TOOL_NAME,
  GREP_TOOL_NAME,
  READ_FILE_TOOL_NAME,
  SHELL_TOOL_NAME,
  POWERSHELL_TOOL_NAME,
  WRITE_FILE_TOOL_NAME,
} from '../../tools/tool-names.js';
import { buildForkContextMessages } from '../../utils/forkContextUtils.js';
import { buildModelProjectionOptions } from '../../utils/modelProjectionOptions.js';
import { runWithAgentContext } from '../../utils/agentContext.js';
import { coreEvents } from '../../utils/events.js';
import { isRemoteWorkerMode } from '../../utils/headless.js';
import type { SystemPrompt } from '../../prompts/types.js';
import type { ModelStreamTool } from '../../provider/modelStreamRequest.js';
import { runLogger } from '../../utils/runLogger.js';

import type {
  AssistantMessage,
  Message as TranscriptMessage,
  UserMessage,
} from '../../protocol/transcript/message.js';
import type { BusinessInfo } from '../../qoder/business-info.js';
import { getTranscriptProjectDir } from '../transcript-paths.js';
import { resolveDreamConfig } from './config.js';
import { buildConsolidationPrompt } from './consolidationPrompt.js';
import {
  listSessionsTouchedSince,
  markConsolidationComplete,
  readLastConsolidatedAt,
  rollbackConsolidationLock,
  tryAcquireConsolidationLock,
} from './consolidationLock.js';

// 【補足】Dream のフォークエージェントに許可するツール名の一覧（許可リスト）。
// ここに無いツールは使えない。さらにシェルは読み取り専用、書き込みは記憶ディレクトリ内のみに
// buildDreamToolBridge() で登録するチェッカーが制限する（二重の防御）。
const DREAM_FORK_ALLOWED_TOOLS: string[] = [
  READ_FILE_TOOL_NAME,
  WRITE_FILE_TOOL_NAME,
  EDIT_TOOL_NAME,
  GLOB_TOOL_NAME,
  GREP_TOOL_NAME,
  SHELL_TOOL_NAME,
  POWERSHELL_TOOL_NAME,
];

// runForkedAgent defaults to one turn, while dream is a background
// consolidation pass that usually needs to read several files before writing.
//
// 日本語
// runForkedAgent の既定は 1 ターンだが、Dream は書き込む前に複数ファイルを読む必要がある
// バックグラウンド整理処理なので、上限を 50 ターンまで広げている。
const AUTO_DREAM_MAX_TURNS = 50;

// 【補足】時間ゲートとセッション数ゲートを通過した「整理候補」の記憶ルート。
// - lastConsolidatedAt: 前回整理時刻（エポックミリ秒、未実行なら 0）
// - hoursSince: 前回からの経過時間（時間）
// - sessionIds: 前回以降に更新されたセッション ID（現在のセッションは除外済み）
// `extends` は TS のインターフェース継承で、ScopedAutoMemoryDir の dir/scope を引き継ぐ。
interface AutoDreamRootCandidate extends ScopedAutoMemoryDir {
  lastConsolidatedAt: number;
  hoursSince: number;
  sessionIds: string[];
}

// 【補足】ロック取得に成功した候補。priorMtime は失敗時のロールバック先の時刻。
interface AutoDreamLockedRoot extends AutoDreamRootCandidate {
  priorMtime: number;
}

// 【補足】ターン完了時に呼び出し元（hooks/coordinators.ts）から渡される情報。
// - prompt/response: 直前ターンのユーザー入力と応答
// - messages: 会話履歴。フォークエージェントのコンテキストとして引き継ぐ
// - systemPrompt: 親と同じシステムプロンプトを使ってプロンプトキャッシュを共有するため
// - parentRequestSetId / parentBusinessInfo / customContext: 親リクエストとの紐付け・計測用のメタ情報【推測】
export interface AutoDreamTurnContext {
  prompt: string;
  response: string;
  messages: TranscriptMessage[];
  systemPrompt?: SystemPrompt;
  parentRequestSetId?: string;
  parentBusinessInfo?: Readonly<BusinessInfo>;
  customContext?: Readonly<Record<string, string>>;
}

// 【補足】実行用コンテキスト。起動時点の親ツールスキーマのスナップショットを追加で持つ。
interface AutoDreamExecutionContext extends AutoDreamTurnContext {
  readonly parentToolSchemas: readonly ModelStreamTool[] | undefined;
}

// 【補足】Dream の進行を UI などに通知するための任意コールバック。
// onMemoriesImproved は変更された記憶ファイルのパス一覧、onMemoryRefresh は
// 記憶の再読み込みを促す合図として使われる【推測】。
export interface AutoDreamCallbacks {
  onDreamStarted?: () => void;
  onDreamFinished?: () => void;
  onMemoriesImproved?: (memoryPaths: string[]) => void;
  onMemoryRefresh?: () => void;
}

// 【補足】Config 1 つにつき 1 インスタンス作られるサービス本体（後述の runners WeakMap で管理）。
// - currentPromise: 実行中の Dream。非 null の間は新たな Dream を起動しない（同時実行防止）
// - lastSessionScanAt: 最後にセッション記録ディレクトリを走査した時刻。走査の間引きに使う
class AutoDreamService {
  private currentPromise: Promise<void> | null = null;
  private lastSessionScanAt = 0;

  constructor(
    private readonly config: Config,
    private readonly callbacks: AutoDreamCallbacks = {},
  ) {}

  // 【補足】メインセッションのターン完了ごとに呼ばれる入口。
  // 同一プロセス内での多重起動はここで防ぎ、プロセス間の多重起動はロックファイルで防ぐ。
  async onTurnComplete(ctx: AutoDreamTurnContext): Promise<void> {
    if (this.currentPromise) {
      runLogger.debug('[AutoDream] skip; consolidation already in progress');
      return;
    }

    // Bind the triggering request before any asynchronous scan or lock wait.
    // A later foreground turn may replace the session's current snapshot.
    //
    // 日本語
    // 非同期の走査やロック待ちに入る前に、起動のきっかけとなったリクエストの情報を確定させておく。
    // 後続のフォアグラウンドのターンが、セッションの現在のスナップショットを置き換える可能性があるため。
    // 【補足】`[...parentToolSchemas]` で配列をコピーし、親側の配列が後で変わっても影響されないようにしている。
    const parentToolSchemas = this.config.getParentToolSchemas?.();
    const executionContext: AutoDreamExecutionContext = {
      ...ctx,
      parentToolSchemas: parentToolSchemas && [...parentToolSchemas],
    };

    // Tool hooks still run, but their events belong to this background agent
    // so the main session's hook status row can ignore them.
    //
    // 日本語
    // ツールのフック（hook）はそのまま実行されるが、そのイベントはこのバックグラウンドエージェントに
    // 属するものとして扱う。これによりメインセッションのフック状態表示行は無視できる。
    // 【補足】runWithAgentContext は AsyncLocalStorage 的な仕組みで「どのエージェントの処理か」を
    // 非同期の呼び出し連鎖全体に伝播させる（Java の ThreadLocal に近いが、async/await を跨いで有効）。
    this.currentPromise = runWithAgentContext(
      { agentId: `auto-dream-${randomUUID()}`, agentType: 'auto_dream' },
      () => this.runDream(executionContext),
    );
    try {
      await this.currentPromise;
    } finally {
      this.currentPromise = null;
    }
  }

  // 【補足】実行中の Dream の終了を待つ（セッション終了時などに使われる）。
  // timeoutMs を指定すると、その時間で待つのを諦める（Dream 自体は止めない）。
  // `.unref()` は「このタイマーだけが残っていてもプロセス終了を妨げない」ようにする Node.js の指定。
  async drain(timeoutMs?: number): Promise<void> {
    if (!this.currentPromise) return;
    if (timeoutMs === undefined) {
      await this.currentPromise;
      return;
    }
    await Promise.race([
      this.currentPromise,
      new Promise<void>((resolve) => setTimeout(resolve, timeoutMs).unref()),
    ]);
  }

  // 【補足】バックグラウンド処理なので、例外は呼び出し元へ伝えずデバッグログに残すだけにする
  // （Dream の失敗でメインの会話が壊れないようにするため）。
  private async runDream(ctx: AutoDreamExecutionContext): Promise<void> {
    try {
      await this.tryRunDream(ctx);
    } catch (error) {
      runLogger.debug(
        '[AutoDream] error:',
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  // 【補足】Dream の判定〜実行の本体。条件を満たさない場合は何もせず return する（早期リターンの連続）。
  private async tryRunDream(ctx: AutoDreamExecutionContext): Promise<void> {
    if (isRemoteWorkerMode()) {
      return;
    }
    if (!this.config.isAutoMemoryEnabled()) {
      return;
    }

    const dreamConfig = resolveDreamConfig(this.config);
    if (!dreamConfig.enabled) {
      return;
    }

    const scopedDirs = getScopedAutoMemoryDirs(this.config);
    if (scopedDirs.length === 0) {
      return;
    }

    // 【補足】手順 2: 記憶ルートごとに前回整理時刻を並行で読み、経過時間（時間単位）を計算する。
    // 3_600_000 は 1 時間のミリ秒数（数値リテラル中の `_` は読みやすさのための区切り）。
    const rootStates = await Promise.all(
      scopedDirs.map(async (root) => {
        const lastConsolidatedAt = await readLastConsolidatedAt(root.dir);
        return {
          ...root,
          lastConsolidatedAt,
          hoursSince: (Date.now() - lastConsolidatedAt) / 3_600_000,
        };
      }),
    );
    const rootsPastTimeGate = rootStates.filter(
      (root) => root.hoursSince >= dreamConfig.minHours,
    );
    if (rootsPastTimeGate.length === 0) {
      return;
    }

    // 【補足】手順 3: ディレクトリ走査はターンごとに走ると無駄なので、前回走査から
    // scanThrottleMinutes 未満なら見送る（初回 lastSessionScanAt=0 のときは必ず走査）。
    const scanThrottleMs = dreamConfig.scanThrottleMinutes * 60 * 1000;
    const elapsedSinceScan = Date.now() - this.lastSessionScanAt;
    if (this.lastSessionScanAt > 0 && elapsedSinceScan < scanThrottleMs) {
      runLogger.debug(
        `[AutoDream] scan throttle; last scan was ${Math.round(
          elapsedSinceScan / 1000,
        )}s ago`,
      );
      return;
    }
    this.lastSessionScanAt = Date.now();

    const transcriptDir = getTranscriptProjectDir(
      this.config.getSessionArtifactProjectRoot(),
    );
    // 【補足】現在進行中のセッションは記録が未完成なので、数にも整理対象にも含めない。
    const currentSessionId = this.config.getSessionId();
    const candidates: AutoDreamRootCandidate[] = [];
    for (const root of rootsPastTimeGate) {
      const sessionIds = (
        await listSessionsTouchedSince(transcriptDir, root.lastConsolidatedAt)
      ).filter((sessionId) => sessionId !== currentSessionId);

      if (sessionIds.length < dreamConfig.minSessions) {
        runLogger.debug(
          `[AutoDream] skip ${root.scope} root; ${sessionIds.length} sessions since last consolidation, need ${dreamConfig.minSessions}`,
        );
        continue;
      }

      candidates.push({ ...root, sessionIds });
    }

    if (candidates.length === 0) {
      return;
    }

    // 【補足】手順 4: ロックを取れたルートだけを実行対象にする（他プロセスが実行中のルートは飛ばす）。
    const lockedRoots: AutoDreamLockedRoot[] = [];
    for (const candidate of candidates) {
      const priorMtime = await tryAcquireConsolidationLock(candidate.dir);
      if (priorMtime === null) {
        continue;
      }
      await ensureAutoMemoryDir(candidate.dir);
      lockedRoots.push({ ...candidate, priorMtime });
    }

    if (lockedRoots.length === 0) {
      return;
    }

    const maxSessionCount = Math.max(
      ...lockedRoots.map((root) => root.sessionIds.length),
    );
    runLogger.debug(
      `[AutoDream] firing; ${lockedRoots
        .map(
          (root) =>
            `${root.scope}=${root.hoursSince.toFixed(1)}h/${root.sessionIds.length}s`,
        )
        .join(', ')}`,
    );

    // 【補足】ここから実際の整理。開始・完了・失敗を coreEvents で UI 等に通知する。
    // ルートは順番に処理し、completedRootCount で「どこまで成功したか」を数えておく。
    // finally では未完了のルート（slice(completedRootCount) 以降）だけロックをロールバックする。
    // 例: 2 ルート中 1 つ目成功・2 つ目で例外 → 1 つ目は完了マーク済み、2 つ目だけ元の mtime に戻す。
    const dreamStartedAt = Date.now();
    let completedRootCount = 0;
    coreEvents.emitAutoDreamStatus({
      stage: 'started',
      sessionCount: maxSessionCount,
      memoryDir: lockedRoots.length === 1 ? lockedRoots[0]?.dir : undefined,
      rootCount: lockedRoots.length,
    });
    this.callbacks.onDreamStarted?.();
    try {
      const memoryPaths: string[] = [];
      for (const root of lockedRoots) {
        const rootMemoryPaths = await this.runDreamForRoot(
          ctx,
          transcriptDir,
          root,
        );
        await markConsolidationComplete(root.dir);
        memoryPaths.push(...rootMemoryPaths);
        completedRootCount += 1;
      }

      if (memoryPaths.length > 0) {
        runLogger.log(
          `[AutoDream] Improved ${memoryPaths.length} memor${
            memoryPaths.length === 1 ? 'y' : 'ies'
          }: ${memoryPaths.map((filePath) => path.basename(filePath)).join(', ')}`,
        );
        this.callbacks.onMemoriesImproved?.(memoryPaths);
        this.callbacks.onMemoryRefresh?.();
      } else {
        runLogger.debug('[AutoDream] completed; no memory files changed');
      }
      coreEvents.emitAutoDreamStatus({
        stage: 'completed',
        sessionCount: maxSessionCount,
        memoryDir: lockedRoots.length === 1 ? lockedRoots[0]?.dir : undefined,
        memoryPaths,
        durationMs: Date.now() - dreamStartedAt,
        rootCount: lockedRoots.length,
      });
    } catch (error) {
      coreEvents.emitAutoDreamStatus({
        stage: 'failed',
        sessionCount: maxSessionCount,
        memoryDir: lockedRoots.length === 1 ? lockedRoots[0]?.dir : undefined,
        durationMs: Date.now() - dreamStartedAt,
        rootCount: lockedRoots.length,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    } finally {
      for (const root of lockedRoots.slice(completedRootCount)) {
        await rollbackConsolidationLock(root.dir, root.priorMtime);
      }
      this.callbacks.onDreamFinished?.();
    }
  }

  // 【補足】1 つの記憶ルートに対して、フォークしたエージェントで整理プロンプトを実行する。
  // 戻り値は、エージェントが実際に書き込みに成功した記憶ファイルのパス（索引 MEMORY.md は除く）。
  private async runDreamForRoot(
    ctx: AutoDreamExecutionContext,
    transcriptDir: string,
    root: AutoDreamLockedRoot,
  ): Promise<string[]> {
    const attemptId = randomUUID();
    const extra = `Tool constraints for this run: ${READ_FILE_TOOL_NAME}, ${GREP_TOOL_NAME}, and ${GLOB_TOOL_NAME} are unrestricted read-only tools. ${SHELL_TOOL_NAME}/${POWERSHELL_TOOL_NAME}, when available, are restricted to read-only commands. Anything that writes, redirects to a file, or modifies state will be denied. ${WRITE_FILE_TOOL_NAME}/${EDIT_TOOL_NAME} may only write inside ${root.dir}. Plan your exploration with this in mind; do not probe with rm or other mutation commands.

Sessions since last consolidation for this ${root.scope} memory root (${root.sessionIds.length}):
${root.sessionIds.map((id) => `- ${id}`).join('\n')}`;

    // 【補足】scene はこの実行専用の権限チェッカーを登録する識別子。finally で必ず登録解除し、
    // 一時的に作ったツールレジストリも dispose() して後片付けする。
    const rootSessionId = this.config.getSessionId();
    const scene = `fork:auto-dream:${attemptId}`;
    let forkResult;
    let dreamSchemaRegistry: ToolRegistry | undefined;
    try {
      const { toolRegistry, agentContext: dreamAgentContext } =
        buildDreamToolBridge(
          this.config,
          root.dir,
          scene,
          ctx.parentToolSchemas,
        );
      dreamSchemaRegistry = toolRegistry;
      forkResult = await runForkedAgent({
        config: this.config,
        prompt: buildConsolidationPrompt(
          root.dir,
          root.scope,
          transcriptDir,
          extra,
        ),
        sessionId: rootSessionId,
        model: this.config.getModel(),
        promptId: `dream-${root.scope}`,
        systemPrompt: ctx.systemPrompt,
        forkContextMessages: buildForkContextMessages(
          ctx.messages,
          this.config.getMemoryContextManager?.()?.getUserContext(),
          buildModelProjectionOptions(this.config, this.config.getModel()),
        ),
        forkLabel: 'auto_dream',
        querySource: 'auto_dream',
        maxTurns: AUTO_DREAM_MAX_TURNS,
        toolRegistry,
        toolExecutor: this.config.getToolExecutor(),
        agentContext: dreamAgentContext,
        parentRequestSetId: ctx.parentRequestSetId,
        parentBusinessInfo: ctx.parentBusinessInfo,
        customContext: ctx.customContext,
        // 【補足】バックグラウンド処理の結果でプロンプトキャッシュを書き換えない指定【推測】。
        skipCacheWrite: true,
        workdirs: this.config.getWorkspaceContext().getDirectories(),
        sessionScopeId: rootSessionId,
      });
    } finally {
      dreamSchemaRegistry?.dispose();
      this.config.getProcessPermissionManager()?.unregisterSceneCheckers(scene);
    }

    // 【補足】フォーク結果のメッセージ履歴から、成功した Write/Edit の対象パスを抽出する。
    const memoryPaths = collectAutoMemoryWritePaths(
      forkResult.messages,
      root.dir,
      this.config.getWorkingDir(),
    ).filter((filePath) => path.basename(filePath) !== MEMORY_INDEX_FILENAME);
    return memoryPaths;
  }
}

// 【補足】Config → サービスの対応表。WeakMap はキー（Config）が他から参照されなくなると
// エントリごと GC される（Java の WeakHashMap に相当）。Config ごとに独立した状態を持たせつつ、
// 明示的な破棄処理を不要にしている。
const runners = new WeakMap<Config, AutoDreamService>();

// 【補足】Config ごとに Dream サービスを登録する。hooks/hookSystem.ts から呼ばれる。
export function initAutoDream(
  config: Config,
  callbacks: AutoDreamCallbacks = {},
): void {
  runners.set(config, new AutoDreamService(config, callbacks));
}

// 【補足】ターン完了時に Dream を試行する。init されていない Config では `?.` により何もしない。
export async function executeAutoDream(
  config: Config,
  ctx: AutoDreamTurnContext,
): Promise<void> {
  await runners.get(config)?.onTurnComplete(ctx);
}

// 【補足】実行中の Dream の終了を待つ。セッション終了処理（threadSession.ts）から呼ばれる。
export async function drainAutoDream(
  config: Config,
  timeoutMs?: number,
): Promise<void> {
  await runners.get(config)?.drain(timeoutMs);
}

// 【補足】Dream 専用のツールレジストリと、エージェントループ用コンテキストを組み立てる。
// 1. 親のツールを clone() して新しいレジストリに登録（親の状態を汚さない）
// 2. scene 単位で権限チェッカーを登録: 読み取りは無制限、シェルは読み取り専用、書き込みは memoryDir のみ
// 3. 権限コンテキストは親のルールを継承せず、DREAM_FORK_ALLOWED_TOOLS だけを許可する
// 4. 親のツールスキーマで包み（wrapWithParentToolSchemas）、LLM に見せるツール定義を親と一致させる
//    → プロンプトキャッシュが効く。包めない場合は素のレジストリを使う
function buildDreamToolBridge(
  config: Config,
  memoryDir: string,
  scene: string,
  parentToolSchemas: readonly ModelStreamTool[] | undefined,
): { toolRegistry: ToolRegistry; agentContext: AgentLoopContext } {
  const promptId = `auto-dream-${randomUUID().slice(0, 8)}`;
  const toolRegistry = new ToolRegistry(config);

  const parentRegistry = config.getToolRegistry();
  for (const tool of parentRegistry.getAllTools()) {
    toolRegistry.registerTool(tool.clone());
  }
  toolRegistry.sortTools();

  config.getProcessPermissionManager()?.registerSceneCheckers(
    scene,
    buildForkCheckerMap({
      unrestrictedRead: true,
      readOnlyShell: true,
      writeDirectory: memoryDir,
      label: scene,
    }),
  );

  const context: AgentLoopContext = {
    config,
    promptId,
    toolRegistry,
    toolCallSnapshots: config.toolCallSnapshots,
    permission: config.permission,
    // Dream owns an isolated permission policy: it may look anywhere, run only
    // read-only commands, and write only into its own memory directory. Parent
    // session rules are intentionally replaced rather than inherited; the
    // allowlist and checker table below are the complete worker boundary.
    //
    // 日本語
    // Dream は独立した権限ポリシーを持つ: どこでも読めるが、実行できるのは読み取り専用コマンドだけで、
    // 書き込めるのは自分の記憶ディレクトリ内のみ。親セッションのルールはあえて継承せず置き換えている。
    // 下の許可リストと（上で登録した）チェッカー表が、このワーカーの境界のすべてである。
    permissionContext: () => ({
      ...buildPermissionContext(DREAM_FORK_ALLOWED_TOOLS),
      scene,
    }),
    ...createConversationMessageAccessors(config),
  };

  const forkRegistry =
    wrapWithParentToolSchemas(parentToolSchemas, config, toolRegistry) ??
    toolRegistry;
  return { toolRegistry: forkRegistry, agentContext: context };
}

// 【補足】ツール引数の file_path を絶対パスに変換する。文字列でない／空なら undefined。
// 引数は LLM が生成した値なので unknown として受け取り、型を確認してから使う。
function getAbsoluteToolPath(
  filePath: unknown,
  cwd: string,
): string | undefined {
  if (typeof filePath !== 'string' || filePath.length === 0) {
    return undefined;
  }

  return path.resolve(cwd, filePath);
}

// 【補足】以下 2 つは型ガード（`message is X`）。true を返したブロック内では TS が
// message を AssistantMessage / UserMessage 型として扱えるようになる（Java の instanceof + キャストに近い）。
function isAssistantMessage(
  message: TranscriptMessage,
): message is AssistantMessage {
  return message.type === 'assistant';
}

function isUserMessage(message: TranscriptMessage): message is UserMessage {
  return message.type === 'user';
}

// 【補足】ユーザーメッセージ内の tool_result（ツール実行結果）のうち、エラーでないものの
// tool_use_id を集める。ツール呼び出し（tool_use）が実際に成功したかを判定するために使う。
function collectSuccessfulToolResultIds(
  messages: readonly TranscriptMessage[],
): Set<string> {
  const ids = new Set<string>();
  for (const message of messages) {
    if (!isUserMessage(message) || !Array.isArray(message.message.content)) {
      continue;
    }

    for (const block of message.message.content) {
      if (block.type === 'tool_result' && !block.is_error) {
        ids.add(block.tool_use_id);
      }
    }
  }
  return ids;
}

// 【補足】フォークエージェントの会話履歴から「記憶ディレクトリ内に書き込みが成功したファイル」を抽出する。
// 判定条件:
// 1. アシスタントの tool_use で、ツール名が Write または Edit
// 2. 対応する tool_result がエラーでない（権限で拒否された呼び出し等を除外）
// 3. file_path を（メッセージの cwd 基準で）絶対パス化し、memoryDir の配下にある
//    （path.relative の結果が空でなく `..` で始まらず絶対パスでもない = 配下）
// Set で重複を除いて配列で返す。テストからも使えるよう export されている【推測】。
export function collectAutoMemoryWritePaths(
  messages: readonly TranscriptMessage[],
  memoryDir: string,
  cwd: string,
): string[] {
  const paths = new Set<string>();
  const successfulToolResultIds = collectSuccessfulToolResultIds(messages);

  for (const message of messages) {
    if (!isAssistantMessage(message)) continue;

    for (const block of message.message.content) {
      if (
        block.type !== 'tool_use' ||
        (block.name !== WRITE_FILE_TOOL_NAME && block.name !== EDIT_TOOL_NAME)
      ) {
        continue;
      }
      if (!successfulToolResultIds.has(block.id)) {
        continue;
      }

      const filePath = getAbsoluteToolPath(
        (block.input as { file_path?: unknown })?.file_path,
        message.cwd ?? cwd,
      );
      if (!filePath) continue;

      const relative = path.relative(memoryDir, filePath);
      if (
        relative.length > 0 &&
        !relative.startsWith('..') &&
        !path.isAbsolute(relative)
      ) {
        paths.add(filePath);
      }
    }
  }

  return [...paths];
}
