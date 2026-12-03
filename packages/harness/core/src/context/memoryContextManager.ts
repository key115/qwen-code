/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  loadJitSubdirectoryMemory,
  concatenateInstructions,
  getGlobalMemoryPaths,
  getEnvironmentMemoryPaths,
  readMemoryMdFiles,
  categorizeAndConcatenate,
  filterExcludedMemoryPaths,
  isAgentsMdExcluded,
  resolveExcludePatterns,
  extractFrontmatterGlobs,
  getEnvironmentModelDecisionRuleEntries,
  getUserModelDecisionRuleEntries,
  type MemoryFileContent,
  type FailedMemoryFileInfo,
  deduplicatePathsByFileIdentity,
  getLargeMemoryFiles,
  getFailedMemoryFiles,
  loadRuleFileStates,
  loadStaticMemoryFileStates,
  renderModelDecisionRuleEntries,
  type RuleFileState,
  type StaticMemoryFileState,
} from '../utils/memoryDiscovery.js';
import type {
  BlockedExternalImport,
  FailedImport,
} from '../utils/memoryImportProcessor.js';
import type { Config } from '../config/config.js';
import { resolveWorktreeResourcePath } from '../services/worktree/pathIdentity.js';
import { coreEvents, CoreEvent } from '../utils/events.js';
import { runLogger } from '../utils/runLogger.js';
import { inferEntrySurface } from '../utils/entry-surface.js';
import { renderUserMemory } from '../prompts/snippets.js';
import { HookEventName, type InstructionsLoadReason } from '../hooks/types.js';
import { OutputFormat } from '../output/types.js';
import {
  getAgentsMdSizePolicy,
  onAgentsMdSizePolicyChanged,
} from '../config-service/features/agentsMdSizePolicy.js';
import {
  measureAgentsMdSize,
  evaluateAgentsMdSize,
  type AgentsMdSizeSnapshot,
} from '../utils/agentsMdSize.js';
import {
  getScopedAutoMemoryDirs,
} from '../memory/structured-memory-store.js';
import {
  loadScopedMemoryIndexFileStates,
  renderScopedMemoryIndexFileStates,
  type ScopedMemoryIndexFileState,
} from '../memory/memory-index.js';
import * as path from 'node:path';
import type { Message } from '../protocol/transcript/message.js';
import { getCurrentLocalDate } from '../utils/date.js';
import { raceWithAbortSignal } from '../utils/abort-race.js';


// 【補足】このファイルの役割: 「メモリ」= AGENTS.md / QWEN.md などの指示ファイル群を探索・読み込み・
// 管理し、LLM へのシステム的なユーザーコンテキストとして提供する中核クラス MemoryContextManager。
// メモリは次の層（tier）に分かれる:
// - global: ユーザー単位（~/.qwen/ 配下など）
// - plugin: プラグイン提供（現状この経路では常に空）
// - project: プロジェクトのディレクトリ階層にある指示ファイル（信頼済みフォルダのみ）
// - local: 個人用の *.local.md（コミットしない指示）
// - JIT（Tier 3）: ツールがサブディレクトリのファイルに触れたとき、その場で追加発見される入れ子の AGENTS.md
// 他にも、自動メモリ（auto-memory）の MEMORY.md インデックス、ルールファイル（.qwen/rules/*.md）、
// モデル判断ルール（model decision rules）のインデックスを読み込む。
// 主な連携先:
// - 生成: packages/harness/core/src/config/config.ts（Config が保持）
// - getUserContext(): packages/harness/core/src/prompts/context-injection.ts がプロンプト先頭に差し込む
// - discoverContext(): packages/harness/core/src/tools/jit-context.ts（ツール実行時の JIT 読み込み）
// - 実際のファイル探索・読み込み: packages/harness/core/src/utils/memoryDiscovery.ts
// 設計上のポイント:
// 1. 状態を変更する非同期処理は enqueueStateMutation() で直列化し、競合を防ぐ
// 2. refresh() は失敗したらスナップショットに巻き戻す（トランザクション的に扱う）
// 3. プロジェクト外のファイルを読む @import（外部インポート）はユーザー承認が必要
// 4. 読み込み時に InstructionsLoaded フック（ユーザー定義の監視用フック）を、ファイルごとに 1 回だけ発火

/**
 * Resolves the effective load reason and optional globs for a memory file.
 * Files with `paths:` frontmatter use 'path_glob_match'; others use the fallback.
 *
 * 日本語
 * メモリファイルの実効的な読み込み理由（load reason）と、任意の glob パターンを決める。
 * フロントマターに `paths:` を持つファイルは 'path_glob_match'、それ以外は fallback を使う。
 * 【補足】フロントマターはファイル先頭の `---` で囲まれた YAML 部分。`paths:` は「このパスに
 * 一致するファイルを扱うときだけ適用する指示」を表す。InstructionsLoaded フックに渡す情報になる。
 */
function resolveLoadReason(
  content: string | null | undefined,
  fallback: InstructionsLoadReason,
): { loadReason: InstructionsLoadReason; globs?: string[] } {
  const globs = content ? extractFrontmatterGlobs(content) : undefined;
  return globs
    ? { loadReason: 'path_glob_match', globs }
    : { loadReason: fallback };
}

// 【補足】各処理段階（'memory.discover_paths' など）を名前付きで包んで実行する観測用関数の型。
// 呼び出し側が計測（処理時間のトレースなど）を差し込めるようにするためのもの。ジェネリック関数型
// `<T>(...) => Promise<T>` なので、包んだ処理の戻り値型がそのまま保たれる。
// 既定の runMemoryOperation は何もせず action() をそのまま実行する。
type MemoryOperationObserver = <T>(
  name: string,
  action: () => Promise<T>,
) => Promise<T>;

const runMemoryOperation: MemoryOperationObserver = (_name, action) => action();

// 【補足】層ごとに発見したメモリファイルの絶対パス一覧。
interface MemoryPathSet {
  global: string[];
  plugin: string[];
  project: string[];
  local: string[];
}

// 【補足】refresh() 開始直前の状態のコピー。refresh が途中で失敗したとき、
// restoreRefreshSnapshot() でこの状態に戻し、中途半端に更新された状態が残らないようにする。
interface MemoryRefreshSnapshot {
  loadedPaths: string[];
  loadedFileIdentities: string[];
  hookFiredPaths: string[];
  globalMemory: string;
  pluginMemory: string;
  projectMemory: string;
  localMemory: string;
  jitMemory: string;
  autoMemoryIndexContent: string;
  autoMemoryIndexFileStates: ScopedMemoryIndexFileState[];
  ruleFileStates: RuleFileState[];
  staticMemoryFileStates: StaticMemoryFileState[];
  modelDecisionRuleIndexContent: string;
  failedFiles: FailedMemoryFileInfo[];
  pendingExternalImports: BlockedExternalImport[];
  filesWithExternalImports: string[];
  lastPaths: MemoryPathSet | null;
  cachedUserContext: Record<string, string> | null;
}

// 【補足】主なフィールドの意味:
// - loadedPaths: 読み込み済み（モデルに提示済み）のファイルパス。JIT 探索で同じファイルを再読込しないために使う
// - loadedFileIdentities: ファイルの実体識別子（大文字小文字を区別しない FS やシンボリックリンク対策）
// - globalMemory / pluginMemory / projectMemory / localMemory / jitMemory: 各層の連結済みテキスト
// - sessionExternalImportApproved: このセッション中にユーザーが外部 @import を承認したか
// - lastPaths: 直近の refresh で発見した層別パス
export class MemoryContextManager {
  private readonly loadedPaths: Set<string> = new Set();
  private readonly loadedFileIdentities: Set<string> = new Set();
  /** Tracks paths for which InstructionsLoaded hook has already fired.
   *  Persists across ordinary refresh() calls to deduplicate hook triggers.
   *  Compact refreshes reset it inside their queued transaction.
   *
   *  日本語
   *  InstructionsLoaded フックをすでに発火したパスを記録する。フックの重複発火を防ぐため、
   *  通常の refresh() 呼び出しをまたいで保持される。圧縮（compact）による refresh では、
   *  キューに積まれたトランザクションの中でリセットされる。 */
  private readonly hookFiredPaths: Set<string> = new Set();
  private readonly config: Config;
  private readonly isExternalImportApproved: () => boolean;
  private sessionExternalImportApproved = false;
  private globalMemory: string = '';
  private pluginMemory: string = '';
  private projectMemory: string = '';
  private localMemory: string = '';
  private jitMemory: string = '';
  /** Rendered auto-memory MEMORY.md index block (all active scope roots,
   *  scope-labeled, each naming its absolute path), loaded once during
   *  refresh() and frozen until the next refresh — the startup baseline.
   *  In-session edits to MEMORY.md are surfaced through normal readFileState
   *  changed-file detection after the index files are seeded there.
   *
   *  日本語
   *  自動メモリ（auto-memory）の MEMORY.md インデックスを描画したブロック（有効なすべてのスコープ
   *  ルート分。スコープ名のラベルと絶対パス付き）。refresh() 中に 1 回読み込まれ、次の refresh まで
   *  固定される — 起動時の基準（baseline）。セッション中の MEMORY.md の編集は、インデックス
   *  ファイルを readFileState に登録（seed）した後、通常の「変更ファイル検出」の仕組みで伝わる。 */
  private autoMemoryIndexContent: string = '';
  /** Raw startup file states for the same MEMORY.md files, used only to seed
   *  readFileState so mid-session index writes become edited_text_file.
   *
   *  日本語
   *  同じ MEMORY.md ファイル群の起動時の生のファイル状態。readFileState への登録にだけ使い、
   *  セッション中のインデックス書き込みが edited_text_file（編集済みファイル添付）になるようにする。 */
  private autoMemoryIndexFileStates: ScopedMemoryIndexFileState[] = [];
  /** Raw startup file states for project rule files (`.qwen/rules/*.md`).
   *  Like autoMemoryIndexFileStates, these are seeded into readFileState so
   *  mid-session rule edits surface as edited_text_file — rule content is
   *  otherwise frozen at startup via prependUserContext().
   *
   *  日本語
   *  プロジェクトのルールファイル（`.qwen/rules/*.md`）の起動時の生のファイル状態。
   *  autoMemoryIndexFileStates と同様に readFileState へ登録し、セッション中のルール編集が
   *  edited_text_file として伝わるようにする — そうしないとルールの内容は prependUserContext()
   *  経由で起動時のまま固定されてしまう。 */
  private ruleFileStates: RuleFileState[] = [];
  /** Raw startup file states for static AGENTS-style memory files.
   *  Seeded into readFileState so external edits to startup-loaded AGENTS.md
   *  flow through the same edited_text_file path as JIT-loaded memory.
   *
   *  日本語
   *  静的な AGENTS 系メモリファイルの起動時の生のファイル状態。readFileState に登録し、
   *  起動時に読み込んだ AGENTS.md が外部で編集された場合も、JIT で読み込んだメモリと同じ
   *  edited_text_file の経路で伝わるようにする。 */
  private staticMemoryFileStates: StaticMemoryFileState[] = [];
  private modelDecisionRuleIndexContent: string = '';
  private failedFiles: FailedMemoryFileInfo[] = [];
  private pendingExternalImports: BlockedExternalImport[] = [];
  private filesWithExternalImports: string[] = [];
  private lastPaths: MemoryPathSet | null = null;
  /** JIT-discovered nested memory paths tracked separately from lastPaths so
   *  that tier-only callers (e.g. nested/relevant memory generator seeding)
   *  remain unaffected while the Memory management UI can still surface them.
   *
   *  日本語
   *  JIT で発見した入れ子のメモリパスを lastPaths とは別に記録する。層単位でパスを使う呼び出し元
   *  （例: nested/relevant メモリ生成器の初期登録）に影響を与えずに、メモリ管理 UI では
   *  それらを表示できるようにするため。 */
  private jitDiscoveredPaths: { project: string[]; local: string[] } = {
    project: [],
    local: [],
  };
  /** Memoized user context for prependUserContext injection. Cleared on refresh(). （prependUserContext で差し込むユーザーコンテキストのメモ化結果。refresh() で消去される） */
  private cachedUserContext: Record<string, string> | null = null;
  /**
   * Date embedded in the stable startup context. It intentionally survives
   * memory refreshes; live date changes are delivered by date_change
   * attachments without invalidating the cached prompt prefix.
   *
   * 日本語
   * 起動時の安定したコンテキストに埋め込む日付。メモリの refresh をまたいでも意図的に保持される。
   * 実行中の日付変更は date_change 添付で伝え、キャッシュ済みのプロンプト接頭辞（prefix）を
   * 無効化しない。
   * 【補足】プロンプトの先頭部分が毎回同じなら、LLM 側のプロンプトキャッシュ（prompt caching）が
   * 効いてコストと遅延が下がる。日付が変わるたびに先頭を書き換えるとキャッシュが外れるため。
   */
  private startupDate: string | undefined;
  /** Serializes async state mutations so a failed rollback cannot clobber newer state. （状態を変更する非同期処理を直列化し、失敗時のロールバックが新しい状態を上書きしないようにする） */
  // 【補足】「最後にキューに積まれた処理の Promise」を保持する。新しい処理はこれの then() に繋ぐことで、
  // 前の処理が終わってから始まる（単一スレッドの Java で言う synchronized キューに近い役割）。
  private stateMutationTail: Promise<void> = Promise.resolve();
  private agentsMdSizeSnapshot: AgentsMdSizeSnapshot | undefined;
  private unsubscribeAgentsMdSizePolicy?: () => void;
  private disposed = false;

  // 【補足】isExternalImportApproved は「外部 @import が設定などで承認済みか」を返す関数（省略時は常に false）。
  // AGENTS.md のサイズ計測が有効な場合、サイズ警告の閾値ポリシー変更を購読し、変更があれば
  // 直近の計測結果を新しいポリシーで再評価して通知する（再評価も状態変更キューに積む）。
  constructor(config: Config, isExternalImportApproved?: () => boolean) {
    this.config = config;
    this.isExternalImportApproved = isExternalImportApproved ?? (() => false);
    if (this.isAgentsMdSizeEnabled()) {
      this.unsubscribeAgentsMdSizePolicy = onAgentsMdSizePolicyChanged(
        (policy) => {
          void this.enqueueStateMutation(async () => {
            if (!this.disposed && this.agentsMdSizeSnapshot) {
              this.publishAgentsMdSize(
                evaluateAgentsMdSize(
                  this.agentsMdSizeSnapshot,
                  policy,
                  'qcs_update',
                ),
                this.agentsMdSizeSnapshot.thresholdBytes !==
                  policy.projectDocMaxBytes,
              );
            }
          }).catch((error) =>
            runLogger.warn('[AGENTS.md size] Policy evaluation failed', error),
          );
        },
      );
    }
  }

  // 【補足】AGENTS.md のサイズ計測・警告を行うか。ACP（エディタ連携）やリモートワーカーでは行わず、
  // 対話モードか stream-json 出力のときだけ有効（警告を見せる相手がいる場合のみ）。
  private isAgentsMdSizeEnabled(): boolean {
    const surface = inferEntrySurface(this.config);
    return (
      surface !== 'acp' &&
      surface !== 'remote_worker' &&
      (this.config.isInteractive?.() === true ||
        this.config.getOutputFormat?.() === OutputFormat.STREAM_JSON)
    );
  }

  // 【補足】破棄処理。ポリシー変更の購読を解除し、以後のイベント発行を止める（メモリリーク防止）。
  dispose(): void {
    this.disposed = true;
    this.unsubscribeAgentsMdSizePolicy?.();
    this.unsubscribeAgentsMdSizePolicy = undefined;
  }

  getAgentsMdSizeSnapshot(): AgentsMdSizeSnapshot | undefined {
    return this.agentsMdSizeSnapshot;
  }

  private publishAgentsMdSize(
    snapshot: AgentsMdSizeSnapshot,
    notifyWarning = true,
  ): void {
    if (this.disposed) return;
    this.agentsMdSizeSnapshot = snapshot;
    coreEvents.emit(CoreEvent.AgentsMdSizeEvaluated, {
      sessionId: this.config.getSessionId(),
      snapshot,
      notifyWarning,
    });
  }

  // 【補足】プロジェクトの AGENTS.md 群の合計サイズを計測し、ポリシー（閾値）で評価して
  // CoreEvent.AgentsMdSizeEvaluated を発行する。大きすぎる指示ファイルはコンテキストを圧迫するため、
  // UI で警告を出す材料になる。信頼済みフォルダかつ project ソースが許可されている場合だけ計測対象にする。
  private async refreshAgentsMdSize(notifyWarning: boolean): Promise<void> {
    if (!this.isAgentsMdSizeEnabled()) return;
    const sources = this.config.getAllowedAgentSources();
    const excludes = resolveExcludePatterns([
      ...this.config.getAgentsMdExcludes(),
    ]);
    const measurement = await measureAgentsMdSize({
      cwd: this.resolveMemoryPath(this.config.getTargetDir()),
      boundaryMarkers: this.config.getMemoryBoundaryMarkers(),
      fallbackFilenames: this.config.getAllContextFileNames(),
      allowed:
        this.config.isTrustedFolder() &&
        (!sources || sources.includes('project')),
      isExcluded: (file) => isAgentsMdExcluded(file, excludes),
    });
    this.publishAgentsMdSize(
      evaluateAgentsMdSize(
        measurement,
        getAgentsMdSizePolicy(),
        this.agentsMdSizeSnapshot ? 'refresh' : 'startup',
      ),
      // An internal refresh may win the startup race: the first measurement
      // must still notify, regardless of which refresh entry reached it first.
      // 内部的な refresh が起動時の競争に勝つことがある: どの refresh が先に到達したかに関係なく、
      // 最初の計測では必ず通知しなければならない。
      !this.agentsMdSizeSnapshot || notifyWarning,
    );
  }

  /**
   * Refreshes the memory by reloading global, extension, and project memory.
   * Internal context updates may suppress only the new size notification;
   * measurement, diagnostics and existing memory warnings are unchanged.
   *
   * 日本語
   * global・拡張（plugin）・プロジェクトのメモリを再読み込みしてメモリを更新する。
   * 内部的なコンテキスト更新では、新たなサイズ警告の通知だけを抑制できる。計測・診断・
   * 既存のメモリ警告はそのまま。
   *
   * 【補足】loadReason は再読み込みの理由（'session_start'、'compact' など）で、フックに伝わる。
   * 実処理は refreshTransaction() で、状態変更キューに積んで直列実行する。
   * 呼ばれる場面の例: セッション開始、フォルダの信頼状態の変更、MCP コンテキストの更新、圧縮後。
   */
  refresh(
    loadReason: InstructionsLoadReason = 'session_start',
    options: {
      notifyAgentsMdSizeWarning?: boolean;
      observeOperation?: MemoryOperationObserver;
    } = {},
  ): Promise<void> {
    return this.enqueueStateMutation(() =>
      this.refreshTransaction(
        loadReason,
        options.notifyAgentsMdSizeWarning !== false,
        options.observeOperation,
      ),
    );
  }

  // 【補足】非同期処理の直列化キュー。
  // 1. 直前の処理（stateMutationTail）が終わってから operation を実行する Promise を作る
  // 2. tail は「成功でも失敗でも undefined で解決する」形に付け替える
  //    → 前の処理が失敗してもキューが止まらない
  // 3. 呼び出し元には operation 本来の結果（失敗なら reject）をそのまま返す
  private enqueueStateMutation<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.stateMutationTail.then(operation);
    this.stateMutationTail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async refreshTransaction(
    loadReason: InstructionsLoadReason,
    notifyAgentsMdSizeWarning = true,
    observe: MemoryOperationObserver = runMemoryOperation,
  ): Promise<void> {
    const snapshot = this.captureRefreshSnapshot();
    if (loadReason === 'compact') {
      this.hookFiredPaths.clear();
    }
    try {
      await this.refreshUnchecked(loadReason, observe);
    } catch (error) {
      this.restoreRefreshSnapshot(snapshot);
      throw error;
    }
    // Diagnostic-only: never roll back successfully loaded instructions because size reporting failed.
    // 診断専用: サイズ報告が失敗したからといって、正常に読み込めた指示をロールバックしてはならない。
    // 【補足】そのため本体の読み込み（上の try）とは別の try で囲み、失敗は警告ログだけにする。
    try {
      await observe('memory.measure_agents_md', () =>
        this.refreshAgentsMdSize(notifyAgentsMdSizeWarning),
      );
    } catch (error) {
      runLogger.warn('[AGENTS.md size] Measurement failed', error);
    }
  }

  // 【補足】配列・Set はスプレッドでコピーを取る（後で元の配列が変更されても影響しないように）。
  // 文字列や null は不変値なのでそのまま代入でよい。
  private captureRefreshSnapshot(): MemoryRefreshSnapshot {
    return {
      loadedPaths: [...this.loadedPaths],
      loadedFileIdentities: [...this.loadedFileIdentities],
      hookFiredPaths: [...this.hookFiredPaths],
      globalMemory: this.globalMemory,
      pluginMemory: this.pluginMemory,
      projectMemory: this.projectMemory,
      localMemory: this.localMemory,
      jitMemory: this.jitMemory,
      autoMemoryIndexContent: this.autoMemoryIndexContent,
      autoMemoryIndexFileStates: [...this.autoMemoryIndexFileStates],
      ruleFileStates: [...this.ruleFileStates],
      staticMemoryFileStates: [...this.staticMemoryFileStates],
      modelDecisionRuleIndexContent: this.modelDecisionRuleIndexContent,
      failedFiles: [...this.failedFiles],
      pendingExternalImports: [...this.pendingExternalImports],
      filesWithExternalImports: [...this.filesWithExternalImports],
      lastPaths: this.lastPaths,
      cachedUserContext: this.cachedUserContext,
    };
  }

  private restoreRefreshSnapshot(snapshot: MemoryRefreshSnapshot): void {
    this.loadedPaths.clear();
    snapshot.loadedPaths.forEach((filePath) => this.loadedPaths.add(filePath));
    this.loadedFileIdentities.clear();
    snapshot.loadedFileIdentities.forEach((identity) =>
      this.loadedFileIdentities.add(identity),
    );
    this.hookFiredPaths.clear();
    snapshot.hookFiredPaths.forEach((filePath) =>
      this.hookFiredPaths.add(filePath),
    );
    this.globalMemory = snapshot.globalMemory;
    this.pluginMemory = snapshot.pluginMemory;
    this.projectMemory = snapshot.projectMemory;
    this.localMemory = snapshot.localMemory;
    this.jitMemory = snapshot.jitMemory;
    this.autoMemoryIndexContent = snapshot.autoMemoryIndexContent;
    this.autoMemoryIndexFileStates = snapshot.autoMemoryIndexFileStates;
    this.ruleFileStates = snapshot.ruleFileStates;
    this.staticMemoryFileStates = snapshot.staticMemoryFileStates;
    this.modelDecisionRuleIndexContent = snapshot.modelDecisionRuleIndexContent;
    this.failedFiles = snapshot.failedFiles;
    this.pendingExternalImports = snapshot.pendingExternalImports;
    this.filesWithExternalImports = snapshot.filesWithExternalImports;
    this.lastPaths = snapshot.lastPaths;
    this.cachedUserContext = snapshot.cachedUserContext;
  }

  // 【補足】refresh の本体（直列化・ロールバックは呼び出し側が担当するので "Unchecked"）。手順:
  // 1. ユーザーコンテキストのキャッシュを捨て、JIT で見つけたパスを退避して読み込み状態をクリア
  // 2. メモリファイルのパスを層ごとに探索し、除外パターン（agentsMdExcludes）で絞り込む
  // 3. ファイル内容を読み込み（@import 展開を含む）、層ごとの文字列に分類
  // 4. ルールファイル・静的メモリファイルの状態、モデル判断ルールの索引、自動メモリ索引を読み込む
  // 5. 退避した JIT パスを読み込み済みに戻す
  // 6. 大きすぎる/読めなかったファイルを UI に通知し、ブロックした外部 @import を警告
  // 7. InstructionsLoaded フックを発火（結果は待たない）
  private async refreshUnchecked(
    loadReason: InstructionsLoadReason,
    observe: MemoryOperationObserver,
  ): Promise<void> {
    // Invalidate the memoized user context so the next getUserContext() call
    // rebuilds it from the freshly loaded memory tiers.
    // メモ化したユーザーコンテキストを無効化し、次の getUserContext() 呼び出しで、
    // 新しく読み込んだメモリ層から作り直されるようにする。
    this.clearUserContextCache();

    // Preserve JIT-discovered nested memory state across refresh() so that
    // trust-change / MCP-context refreshes don't drop nested AGENTS.md files
    // from the Memory UI.
    // Those files have already been disclosed in the transcript via
    // relevant_memories attachments; the model still "knows" about them.
    // We re-mark them as loaded after tier discovery so the delta tracker in
    // getRelevantMemoriesAttachments continues to treat them as seen.
    // refresh() をまたいで JIT で発見した入れ子メモリの状態を保持し、信頼状態の変更や MCP コンテキストの
    // 更新による refresh で、入れ子の AGENTS.md がメモリ UI から消えないようにする。
    // それらのファイルはすでに relevant_memories 添付で会話記録（transcript）に開示されており、
    // モデルは引き続きその内容を「知っている」。層の探索の後で読み込み済みとして付け直すことで、
    // getRelevantMemoriesAttachments の差分トラッカーがそれらを既出として扱い続けるようにする
    // （同じ内容を再度モデルに送らないため）。
    const preservedJitPaths = [
      ...this.jitDiscoveredPaths.project,
      ...this.jitDiscoveredPaths.local,
    ];

    this.loadedPaths.clear();
    this.loadedFileIdentities.clear();
    this.pendingExternalImports = [];
    this.filesWithExternalImports = [];
    this.jitMemory = '';
    this.staticMemoryFileStates = [];

    const rawPaths = await observe('memory.discover_paths', () =>
      this.discoverMemoryPaths(),
    );
    const paths = filterExcludedMemoryPaths(rawPaths, [
      ...this.config.getAgentsMdExcludes(),
    ]);
    this.lastPaths = paths;
    const { contentsMap, allContents, importParentMap } = await observe(
      'memory.read_contents',
      () => this.loadMemoryContents(paths),
    );

    this.categorizeMemoryContents(paths, contentsMap);

    // Capture raw on-disk state for rule files (project `.qwen/rules/*.md` and
    // eager user-scope `~/.qwen/rules/*.md`) so mid-session edits flow through
    // the same edited_text_file path as MEMORY.md (seeded into readFileState by
    // seedStaticMemoryPaths). Their injected content is otherwise frozen for the
    // session. Non-rule paths are filtered out inside loadRuleFileStates.
    // ルールファイル（プロジェクトの `.qwen/rules/*.md` と、即時読み込みされるユーザー単位の
    // `~/.qwen/rules/*.md`）のディスク上の生の状態を記録し、セッション中の編集が MEMORY.md と同じ
    // edited_text_file の経路（seedStaticMemoryPaths で readFileState に登録される）で伝わるようにする。
    // そうしないと、差し込まれた内容はセッション中ずっと固定される。ルール以外のパスは
    // loadRuleFileStates の中で除外される。
    this.ruleFileStates = await observe('memory.load_rules', () =>
      loadRuleFileStates([...paths.global, ...paths.project], contentsMap),
    );
    this.staticMemoryFileStates = await observe(
      'memory.load_static_state',
      () => loadStaticMemoryFileStates([...this.loadedPaths], contentsMap),
    );

    this.modelDecisionRuleIndexContent = await observe(
      'memory.load_rule_index',
      () => this.loadModelDecisionRuleIndex(),
    );

    await observe('memory.load_auto_memory_index', () =>
      this.loadAutoMemoryIndex(),
    );

    // Re-add preserved JIT paths to loadedPaths. jitDiscoveredPaths itself
    // was kept untouched above — Memory UI will continue to surface them.
    // 退避しておいた JIT パスを loadedPaths に戻す。jitDiscoveredPaths 自体は上で手を付けていない
    // — メモリ UI では引き続き表示される。
    for (const p of preservedJitPaths) {
      this.loadedPaths.add(p);
    }

    const largeFiles = getLargeMemoryFiles(allContents);
    this.failedFiles = getFailedMemoryFiles(allContents);
    this.emitMemoryChanged(largeFiles, this.failedFiles);

    // Emit warnings for blocked external imports.
    // Note: failed @import warnings (e.g. ENOENT) are intentionally NOT surfaced
    // to the TUI on load/refresh — npm scoped-package mentions like
    // `@scope/pkg/file.js` get misread as file imports and produce noisy false
    // positives. They are still recorded in debug logs.
    // ブロックした外部 @import の警告を出す。
    // 注: 失敗した @import の警告（例: ENOENT = ファイルが無い）は、読み込み/refresh 時には意図的に
    // TUI に出さない — `@scope/pkg/file.js` のような npm のスコープ付きパッケージの記述が
    // ファイルの import と誤認され、うるさい誤検知になるため。デバッグログには引き続き記録される。
    this.emitBlockedExternalImportWarning(this.pendingExternalImports);

    // Fire InstructionsLoaded hook for each loaded file (fire-and-forget, observability only)
    // 読み込んだファイルごとに InstructionsLoaded フックを発火する（結果を待たない fire-and-forget。観測専用）
    this.fireInstructionsLoadedHooks(
      paths,
      contentsMap,
      loadReason,
      importParentMap,
    );

  }

  // 【補足】git worktree で作業中の場合、パスを worktree 上の対応するパスに読み替える
  // （worktree 側の AGENTS.md を読むため）。worktree を使っていなければそのまま。
  private resolveMemoryPath(filePath: string): string {
    return resolveWorktreeResourcePath(
      filePath,
      this.config.getWorktreeSettings(),
    );
  }

  // 【補足】メモリファイルのパスを層ごとに探索する。
  // - allowedAgentSources 設定で読み込み元（user / project / plugin）を制限できる（未設定なら全許可）
  // - project 層は信頼済みフォルダ（trusted folder）でのみ探索する。信頼していないリポジトリの
  //   AGENTS.md による指示の注入（プロンプトインジェクション）を防ぐため
  // - global と project の探索は Promise.all で並列実行
  private async discoverMemoryPaths() {
    const allowedSources = this.config.getAllowedAgentSources();
    const isAllowed = (source: 'user' | 'project' | 'plugin'): boolean =>
      !allowedSources || allowedSources.includes(source);

    const [global, envResult] = await Promise.all([
      isAllowed('user')
        ? getGlobalMemoryPaths(this.config.getAllContextFileNames())
        : Promise.resolve([]),
      isAllowed('project') && this.config.isTrustedFolder()
        ? getEnvironmentMemoryPaths(
            this.config
              .getWorkspaceContext()
              .getDirectories()
              .map((directory) => this.resolveMemoryPath(directory)),
            this.config.getAllContextFileNames(),
            this.config.getMemoryBoundaryMarkers(),
            this.resolveMemoryPath(this.config.getTargetDir()),
          )
        : Promise.resolve({ project: [] as string[], local: [] as string[] }),
    ]);

    if (allowedSources) {
      runLogger.debug(
        '[DEBUG] [MemoryDiscovery] Filtering sources by allowedAgentSources:',
        allowedSources.join(', '),
        `(global: ${global.length}, project: ${envResult.project.length})`,
      );
    }

    return {
      global,
      plugin: [],
      project: envResult.project,
      local: envResult.local,
    };
  }

  private async loadMemoryContents(paths: MemoryPathSet) {
    // Split paths into two groups:
    // 1. Global/plugin: always allow external imports
    // 2. Project/local: gate external imports behind approval
    // パスを 2 つのグループに分ける:
    // 1. global/plugin: 外部 @import を常に許可する（ユーザー自身が置いたファイルなので信頼できる）
    // 2. project/local: 外部 @import は承認が必要（リポジトリ由来のファイルが、プロジェクト外の
    //    ファイル（例: ~/.ssh 配下）を読み込ませるのを防ぐ）
    const alwaysExternalPaths = Array.from(
      new Set([...paths.global, ...paths.plugin]),
    );
    const gatedPaths = Array.from(new Set([...paths.project, ...paths.local]));

    // Remove any overlap (global/plugin paths that also appear in project/local)
    // 重複を除く（project/local にも現れる global/plugin のパスは global/plugin 側として扱う）
    const alwaysExternalSet = new Set(alwaysExternalPaths);
    const dedupedGatedPaths = gatedPaths.filter(
      (p) => !alwaysExternalSet.has(p),
    );

    const allPathsStringDeduped = [
      ...alwaysExternalPaths,
      ...dedupedGatedPaths,
    ];

    // deduplicate by file identity to handle case-insensitive filesystems
    // 大文字小文字を区別しないファイルシステムに対応するため、ファイルの実体（identity）で重複を除く
    const { paths: allPaths, identityMap: pathIdentityMap } =
      await deduplicatePathsByFileIdentity(allPathsStringDeduped);

    // Partition the identity-deduped paths back into the two groups
    // 実体で重複を除いたパスを、再び 2 つのグループに振り分ける
    const alwaysExternalDeduped = allPaths.filter((p) =>
      alwaysExternalSet.has(p),
    );
    const gatedDeduped = allPaths.filter((p) => !alwaysExternalSet.has(p));

    const importFormat = this.config.getImportFormat();
    const boundaryMarkers = this.config.getMemoryBoundaryMarkers();
    const contextFileNames = this.config.getAllContextFileNames();
    const externalApproved =
      this.isExternalImportApproved() || this.sessionExternalImportApproved;

    // Read both batches in parallel
    // 2 つのグループを並列に読み込む（行末コメント: global/extension/userProject は常に外部 import を許可、
    // もう一方は承認状態で制御する）
    const [alwaysExternalContents, gatedContents] = await Promise.all([
      alwaysExternalDeduped.length > 0
        ? readMemoryMdFiles(
            alwaysExternalDeduped,
            importFormat,
            boundaryMarkers,
            true, // always allow external imports for global/extension/userProject （global/拡張/ユーザー単位のファイルは常に外部 import を許可）
            contextFileNames,
          )
        : Promise.resolve([]),
      gatedDeduped.length > 0
        ? readMemoryMdFiles(
            gatedDeduped,
            importFormat,
            boundaryMarkers,
            externalApproved, // gate by approval status （承認状態に応じて許可/ブロック）
            contextFileNames,
          )
        : Promise.resolve([]),
    ]);

    const allContents = [...alwaysExternalContents, ...gatedContents];

    // Collect blocked external imports from gated paths
    // 承認制のパスでブロックされた外部 @import を集める（後でユーザーに承認を求める材料になる）
    for (const content of gatedContents) {
      if (
        content.blockedExternalImports &&
        content.blockedExternalImports.length > 0
      ) {
        this.pendingExternalImports.push(...content.blockedExternalImports);
        this.filesWithExternalImports.push(content.filePath);
      }
    }

    const loadedFilePaths = allContents
      .filter((c) => c.content !== null)
      .map((c) => c.filePath);
    this.markAsLoaded(loadedFilePaths);

    // Cache file identities for performance optimization
    // 性能最適化のため、ファイルの実体識別子をキャッシュする
    for (const filePath of loadedFilePaths) {
      const identity = pathIdentityMap.get(filePath);
      if (identity) {
        this.loadedFileIdentities.add(identity);
      }
    }

    // Track resolved @import paths so JIT discovery skips files already inlined
    // Also aggregate importParentMap for InstructionsLoaded 'include' hooks
    // 解決済みの @import パスを記録し、すでに本文に展開済みのファイルを JIT 探索で読み直さないようにする。
    // また、InstructionsLoaded の 'include' フック用に importParentMap（子ファイル → 親ファイル）を集約する。
    const resolvedImportPaths: string[] = [];
    const aggregatedImportParentMap = new Map<string, string>();
    for (const content of allContents) {
      if (
        content.resolvedImportPaths &&
        content.resolvedImportPaths.length > 0
      ) {
        resolvedImportPaths.push(...content.resolvedImportPaths);
      }
      if (content.importParentMap) {
        for (const [child, parent] of content.importParentMap) {
          aggregatedImportParentMap.set(child, parent);
        }
      }
    }
    if (resolvedImportPaths.length > 0) {
      this.markAsLoaded(resolvedImportPaths);
      const { identityMap: importIdentityMap } =
        await deduplicatePathsByFileIdentity(resolvedImportPaths);
      for (const identity of importIdentityMap.values()) {
        this.loadedFileIdentities.add(identity);
      }
    }

    return {
      contentsMap: new Map(allContents.map((c) => [c.filePath, c])),
      allContents,
      importParentMap: aggregatedImportParentMap,
    };
  }

  private categorizeMemoryContents(
    paths: MemoryPathSet,
    contentsMap: Map<string, MemoryFileContent>,
  ) {
    const hierarchicalMemory = categorizeAndConcatenate(paths, contentsMap);

    this.globalMemory = hierarchicalMemory.global || '';
    this.pluginMemory = hierarchicalMemory.plugin || '';
    this.localMemory = hierarchicalMemory.local || '';

    // MCP instructions are now injected via delta attachments
    // (mcp_instructions_delta) instead of being baked into project memory.
    // See packages/core/src/attachments/generators/mcp-generators.ts
    // MCP の指示（instructions）は、プロジェクトメモリに焼き込むのではなく、差分添付
    // （mcp_instructions_delta）で差し込むようになった。
    // packages/core/src/attachments/generators/mcp-generators.ts を参照。
    // 【補足】現在のパスは packages/harness/core/src/attachments/generators/mcp-generators.ts。
    // 信頼していないフォルダでは project 層のメモリを空にする（安全のため）。
    this.projectMemory = this.config.isTrustedFolder()
      ? hierarchicalMemory.project || ''
      : '';
  }

  /**
   * Read the auto-memory MEMORY.md of every active scope root once and freeze
   * the rendered block for prependUserContext() injection. No-op when
   * auto-memory is disabled or all indexes are missing/empty.
   *
   * 日本語
   * 有効なすべてのスコープルートの自動メモリ MEMORY.md を 1 回だけ読み込み、prependUserContext()
   * で差し込むために描画済みブロックを固定する。自動メモリが無効な場合や、すべての索引が
   * 存在しない/空の場合は何もしない。
   * 【補足】自動メモリは、エージェントが会話から学んだことを自動で書き溜めるメモ。MEMORY.md は
   * その目次（索引）で、旧形式の索引（includeLegacyIndex）も対象に含める。
   */
  private async loadAutoMemoryIndex(): Promise<void> {
    this.autoMemoryIndexContent = '';
    this.autoMemoryIndexFileStates = [];
    if (!this.config.isAutoMemoryConsumptionEnabled?.()) return;
    if (!this.config.storage) return;

    this.autoMemoryIndexFileStates = await loadScopedMemoryIndexFileStates(
      getScopedAutoMemoryDirs(this.config, { includeLegacyIndex: true }),
    );
    this.autoMemoryIndexContent = renderScopedMemoryIndexFileStates(
      this.autoMemoryIndexFileStates,
    );
  }

  // 【補足】モデル判断ルール（model decision rules）の索引テキストを作る。
  // 【推測】常時読み込むのではなく、モデルが必要と判断したときに参照するルールの一覧（名前・説明・パス）
  // をプロンプトに載せるためのもの。user と project（信頼済みフォルダのみ）から集め、
  // project 側は除外パターンで絞り込んでから描画する。
  private async loadModelDecisionRuleIndex(): Promise<string> {
    const allowedSources = this.config.getAllowedAgentSources();
    const isAllowed = (source: 'user' | 'project'): boolean =>
      !allowedSources || allowedSources.includes(source);

    const [userRules, rawProjectRules] = await Promise.all([
      isAllowed('user')
        ? getUserModelDecisionRuleEntries()
        : Promise.resolve([]),
      isAllowed('project') && this.config.isTrustedFolder()
        ? getEnvironmentModelDecisionRuleEntries(
            [this.resolveMemoryPath(this.config.getTargetDir())],
            this.config.getMemoryBoundaryMarkers(),
          )
        : Promise.resolve([]),
    ]);

    const excludePatterns = [...this.config.getAgentsMdExcludes()];
    const expandedExcludes =
      excludePatterns.length > 0 ? resolveExcludePatterns(excludePatterns) : [];
    const projectRules =
      expandedExcludes.length > 0
        ? rawProjectRules.filter(
            (entry) => !isAgentsMdExcluded(entry.filePath, expandedExcludes),
          )
        : rawProjectRules;

    return renderModelDecisionRuleEntries([...userRules, ...projectRules]);
  }

  /**
   * Fire InstructionsLoaded hook for each loaded memory file (fire-and-forget, observability only).
   * Deduplicates by filePath until an explicit reset or a compact refresh.
   *
   * 日本語
   * 読み込んだメモリファイルごとに InstructionsLoaded フックを発火する（fire-and-forget、観測専用）。
   * 明示的なリセットか圧縮による refresh があるまで、filePath 単位で重複発火を抑止する。
   *
   * 【補足】InstructionsLoaded はユーザーが設定できるフックイベントで、「どの指示ファイルが、どの層
   * （User/Managed/Project/Local）として、どんな理由で読み込まれたか」を外部スクリプトに通知する。
   * フック未設定なら即 return（高速パス）。@import で取り込まれた子ファイルは、親と同じ層・
   * 理由 'include' で通知する。フックの失敗はデバッグログに残すだけで、メモリ読み込みには影響させない。
   */
  private fireInstructionsLoadedHooks(
    paths: MemoryPathSet,
    contentsMap: Map<string, MemoryFileContent>,
    loadReason: InstructionsLoadReason = 'session_start',
    importParentMap?: Map<string, string>,
  ): void {
    const hookSystem = this.config.getHookSystem();
    if (!hookSystem) {
      return;
    }

    // Fast-path: skip entirely when no InstructionsLoaded hooks are configured
    // 高速パス: InstructionsLoaded フックが 1 つも設定されていなければ丸ごとスキップする
    const registry = hookSystem.getRegistry();
    if (
      registry.getHooksForEvent(HookEventName.InstructionsLoaded).length === 0
    ) {
      return;
    }

    const memoryTypeMap = new Map<string, string>();
    for (const p of paths.global) memoryTypeMap.set(p, 'User');
    for (const p of paths.plugin) memoryTypeMap.set(p, 'Managed');
    for (const p of paths.project) memoryTypeMap.set(p, 'Project');
    for (const p of paths.local) memoryTypeMap.set(p, 'Local');

    for (const [filePath, content] of contentsMap) {
      if (content.content === null) continue;
      // Dedup: skip paths that have already fired since the last reset.
      // 重複排除: 前回のリセット以降すでに発火済みのパスはスキップする。
      if (this.hookFiredPaths.has(filePath)) continue;
      this.hookFiredPaths.add(filePath);

      const memoryType = memoryTypeMap.get(filePath) ?? 'Project';

      const { loadReason: effectiveLoadReason, globs } = resolveLoadReason(
        content.content,
        loadReason,
      );

      const hookCall = globs
        ? hookSystem.fireInstructionsLoadedEvent(
            filePath,
            memoryType,
            effectiveLoadReason,
            { globs },
          )
        : hookSystem.fireInstructionsLoadedEvent(
            filePath,
            memoryType,
            effectiveLoadReason,
          );
      void hookCall.catch((err) =>
        runLogger.debug(
          `InstructionsLoaded hook error for ${filePath}: ${err}`,
        ),
      );
    }

    // Fire hooks for @imported child files with loadReason 'include'
    // @import で取り込まれた子ファイルについて、loadReason 'include' でフックを発火する
    if (importParentMap && importParentMap.size > 0) {
      for (const [childPath, parentPath] of importParentMap) {
        if (this.hookFiredPaths.has(childPath)) continue;
        this.hookFiredPaths.add(childPath);

        // Imported files inherit the memoryType of their parent
        // import されたファイルは親ファイルの memoryType（層）を引き継ぐ
        const memoryType = memoryTypeMap.get(parentPath) ?? 'Project';
        void hookSystem
          .fireInstructionsLoadedEvent(childPath, memoryType, 'include', {
            parentFilePath: parentPath,
          })
          .catch((err) =>
            runLogger.debug(
              `InstructionsLoaded hook error for imported ${childPath}: ${err}`,
            ),
          );
      }
    }
  }

  /**
   * Discovers and loads context for a specific accessed path (Tier 3 - JIT).
   * Traverses upwards from the accessed path to the project root.
   *
   * 日本語
   * アクセスされた特定のパスに対するコンテキストを発見・読み込みする（Tier 3 - JIT）。
   * アクセスされたパスからプロジェクトルートに向かって上方向にたどる。
   *
   * 【補足】例: ツールが `src/api/handler.ts` を読んだとき、`src/api/AGENTS.md` や `src/AGENTS.md` の
   * うちまだ読み込んでいないものを見つけ、その内容（文字列）を返す。返した内容は呼び出し元
   * （packages/harness/core/src/tools/jit-context.ts）がツール結果などに添えてモデルに伝える。
   * raceWithAbortSignal で中断シグナルと競争させ、中断されたら待たずに抜ける。
   */
  discoverContext(
    accessedPath: string,
    trustedRoots: string[],
    signal?: AbortSignal,
  ): Promise<string> {
    return this.enqueueStateMutation(() =>
      raceWithAbortSignal(
        this.discoverContextUnchecked(accessedPath, trustedRoots, signal),
        signal,
      ),
    );
  }

  // 【補足】JIT 探索の本体。手順:
  // 1. 信頼していないフォルダなら何もしない
  // 2. loadJitSubdirectoryMemory() で未読の指示ファイルを探す（loadedPaths 等のコピーを渡し、既読を除外）
  // 3. 除外パターンで絞り込む
  // 4. 中断されていないことを確認してから状態をコミット（読み込み済みに登録、JIT パスとして記録）
  // 5. InstructionsLoaded フックを発火（理由 'nested_traversal'、@import 子は 'include'）
  // 6. 警告を出し、内容を連結して jitMemory に追記（/memory show 用）、UI に変更を通知して内容を返す
  private async discoverContextUnchecked(
    accessedPath: string,
    trustedRoots: string[],
    signal?: AbortSignal,
  ): Promise<string> {
    signal?.throwIfAborted();
    if (!this.config.isTrustedFolder()) {
      return '';
    }
    const result = await loadJitSubdirectoryMemory(
      this.resolveMemoryPath(accessedPath),
      trustedRoots.map((directory) => this.resolveMemoryPath(directory)),
      new Set(this.loadedPaths),
      this.config.getAllContextFileNames(),
      new Set(this.loadedFileIdentities),
      this.config.getMemoryBoundaryMarkers(),
      this.isExternalImportApproved() || this.sessionExternalImportApproved,
    );

    signal?.throwIfAborted();
    if (result.files.length === 0) {
      this.emitBlockedExternalImportWarning(result.blockedExternalImports);
      return '';
    }

    const excludePatterns = [...this.config.getAgentsMdExcludes()];
    if (excludePatterns.length > 0) {
      const expanded = resolveExcludePatterns(excludePatterns);
      result.files = result.files.filter(
        (f) => !isAgentsMdExcluded(f.path, expanded),
      );
      if (result.files.length === 0) {
        return '';
      }
    }

    // 所有异步准备完成并确认调用仍有效后，才提交 JIT 状态和触发 Hook。
    // 日本語: すべての非同期の準備が終わり、呼び出しがまだ有効（中断されていない）と確認できてから、
    // JIT の状態をコミットしてフックを発火する。
    // 【補足】途中で中断されたのに「読み込み済み」と記録すると、内容がモデルに届かないまま
    // 二度と読み込まれなくなるため。
    const importIdentities = result.resolvedImportPaths?.length
      ? await deduplicatePathsByFileIdentity(result.resolvedImportPaths)
      : undefined;
    signal?.throwIfAborted();
    const newFilePaths = result.files.map((f) => f.path);
    this.markAsLoaded(newFilePaths);
    this.trackJitDiscoveredPaths(newFilePaths);

    // Fire InstructionsLoaded hook for JIT-discovered files (fire-and-forget)
    // JIT で発見したファイルについて InstructionsLoaded フックを発火する（結果は待たない）
    const jitHookSystem = this.config.getHookSystem();
    if (jitHookSystem) {
      const fileContentMap = new Map<string, string>();
      for (const f of result.files) {
        fileContentMap.set(f.path, f.content);
      }

      for (const filePath of newFilePaths) {
        if (this.hookFiredPaths.has(filePath)) continue;
        this.hookFiredPaths.add(filePath);

        const content = fileContentMap.get(filePath);
        const { loadReason: effectiveLoadReason, globs } = resolveLoadReason(
          content,
          'nested_traversal',
        );

        const hookCall = globs
          ? jitHookSystem.fireInstructionsLoadedEvent(
              filePath,
              'Project',
              effectiveLoadReason,
              {
                triggerFilePath: accessedPath,
                globs,
              },
            )
          : jitHookSystem.fireInstructionsLoadedEvent(
              filePath,
              'Project',
              effectiveLoadReason,
              {
                triggerFilePath: accessedPath,
              },
            );
        void hookCall.catch((err) =>
          runLogger.debug(
            `InstructionsLoaded hook error for ${filePath}: ${err}`,
          ),
        );
      }
    }

    // Fire hooks for @imported files discovered via JIT with loadReason 'include'
    // JIT 経由で見つかった @import ファイルについて、loadReason 'include' でフックを発火する
    if (result.importParentMap && result.importParentMap.size > 0) {
      for (const [childPath, parentPath] of result.importParentMap) {
        if (this.hookFiredPaths.has(childPath)) continue;
        this.hookFiredPaths.add(childPath);

        void this.config
          .getHookSystem()
          ?.fireInstructionsLoadedEvent(childPath, 'Project', 'include', {
            parentFilePath: parentPath,
            triggerFilePath: accessedPath,
          })
          .catch((err) =>
            runLogger.debug(
              `InstructionsLoaded hook error for imported ${childPath}: ${err}`,
            ),
          );
      }
    }

    // Cache identities for newly loaded files
    // 新たに読み込んだファイルの実体識別子をキャッシュする
    if (result.fileIdentities) {
      for (const identity of result.fileIdentities) {
        this.loadedFileIdentities.add(identity);
      }
    }

    // Track resolved @import paths from JIT-loaded files
    // JIT で読み込んだファイルから解決された @import パスを記録する
    if (result.resolvedImportPaths && result.resolvedImportPaths.length > 0) {
      this.markAsLoaded(result.resolvedImportPaths);
      for (const identity of importIdentities?.identityMap.values() ?? []) {
        this.loadedFileIdentities.add(identity);
      }
    }

    this.emitBlockedExternalImportWarning(result.blockedExternalImports);
    this.emitFailedImportWarningFromJit(result.failedImports);
    const jitContent = concatenateInstructions(
      result.files.map((f) => ({ filePath: f.path, content: f.content })),
    );

    // Accumulate JIT content for /memory show visibility
    // /memory show で見えるよう、JIT の内容を蓄積する
    if (jitContent) {
      this.jitMemory = this.jitMemory
        ? `${this.jitMemory}\n${jitContent}`
        : jitContent;
    }

    // Notify UI of updated file count
    // 更新されたファイル数を UI に通知する
    this.emitMemoryChanged();

    return jitContent;
  }

  // 【補足】CoreEvent.MemoryChanged を発行し、UI（読み込みファイル数の表示、大きすぎる/読めない
  // ファイルの警告）を更新させる。空の配列は undefined にして「該当なし」を表す。
  private emitMemoryChanged(
    largeFiles?: Array<{ path: string; characterCount: number }>,
    failedFiles?: FailedMemoryFileInfo[],
  ): void {
    coreEvents.emit(CoreEvent.MemoryChanged, {
      sessionId: this.config.getSessionId(),
      fileCount: this.loadedPaths.size,
      largeFiles: largeFiles && largeFiles.length > 0 ? largeFiles : undefined,
      failedFiles:
        failedFiles && failedFiles.length > 0 ? failedFiles : undefined,
    });
  }

  private emitBlockedExternalImportWarning(
    blocked?: BlockedExternalImport[],
  ): void {
    if (!blocked || blocked.length === 0) return;
    const paths = blocked.map((b) => b.resolvedPath).join(', ');
    coreEvents.emitFeedback(
      'warning',
      `${blocked.length} external @import(s) blocked in AGENTS.md: ${paths}. ` +
        'Run with approved external imports or update settings to allow them.',
    );
  }

  private emitFailedImportWarningFromJit(failed?: FailedImport[]): void {
    if (!failed || failed.length === 0) return;
    const details = failed
      .map((f) => `${f.importPath} (from ${f.sourceFile}): ${f.error}`)
      .join('; ');
    coreEvents.emitFeedback(
      'warning',
      `${failed.length} @import(s) failed in AGENTS.md: ${details}`,
    );
  }

  getGlobalMemory(): string {
    return this.globalMemory;
  }

  getPluginMemory(): string {
    return this.pluginMemory;
  }

  /** @deprecated Alias for getPluginMemory(). （getPluginMemory() の別名。非推奨） */
  getExtensionMemory(): string {
    return this.pluginMemory;
  }

  // 【補足】メソッド名は Environment だが、返すのは project 層のメモリ。
  getEnvironmentMemory(): string {
    return this.projectMemory;
  }

  getLocalMemory(): string {
    return this.localMemory;
  }

  getAutoMemoryIndexFileStates(): readonly ScopedMemoryIndexFileState[] {
    return this.autoMemoryIndexFileStates;
  }

  getRuleFileStates(): readonly RuleFileState[] {
    return this.ruleFileStates;
  }

  getStaticMemoryFileStates(): readonly StaticMemoryFileState[] {
    return this.staticMemoryFileStates;
  }

  /**
   * Returns a memoized user context record for prependUserContext() injection.
   * The result is cached and reused across turns within a session.
   * Cleared on refresh() (e.g. trust change, MCP context refresh).
   *
   * 日本語
   * prependUserContext() で差し込むための、メモ化したユーザーコンテキストのレコードを返す。
   * 結果はキャッシュされ、セッション内のターンをまたいで再利用される。
   * refresh() 時（例: 信頼状態の変更、MCP コンテキストの更新）に消去される。
   *
   * 【補足】戻り値のキーと内容:
   * - agentsMd: 各層の AGENTS.md 等を描画したテキスト（空なら無し）
   * - autoMemory: 自動メモリの索引（空なら無し）
   * - modelDecisionRules: モデル判断ルールの索引（空なら無し）
   * - currentDate: "Today's date is <起動時の日付>."
   * 呼び出し元: packages/harness/core/src/prompts/context-injection.ts（メイン会話）、
   * packages/harness/core/src/agents/run-agent.ts（サブエージェント）など。
   * 毎ターン同じオブジェクトを返すことで、プロンプト先頭が安定しキャッシュが効く。
   */
  getUserContext(): Record<string, string> {
    if (this.cachedUserContext) return this.cachedUserContext;

    const rendered = renderUserMemory({
      global: this.globalMemory,
      plugin: this.pluginMemory,
      project: this.projectMemory,
      local: this.localMemory,
    });

    const context: Record<string, string> = {};
    if (rendered.trim().length > 0) {
      context['agentsMd'] = rendered;
    }
    if (this.autoMemoryIndexContent.trim()) {
      // Already rendered with per-scope "Contents of <path> ..." headers.
      // スコープごとの "Contents of <path> ..." 見出し付きで描画済み。
      context['autoMemory'] = this.autoMemoryIndexContent.trim();
    }
    if (this.modelDecisionRuleIndexContent.trim()) {
      context['modelDecisionRules'] = this.modelDecisionRuleIndexContent.trim();
    }
    context['currentDate'] = `Today's date is ${this.getStartupDate()}.`;

    this.cachedUserContext = context;
    return context;
  }

  /** Return the immutable date used by the startup user-context prefix. （起動時のユーザーコンテキスト接頭辞で使う、変化しない日付を返す） */
  // 【補足】`??=` は「左辺が null/undefined のときだけ代入」する演算子。初回呼び出し時の日付で固定される。
  getStartupDate(): string {
    this.startupDate ??= getCurrentLocalDate();
    return this.startupDate;
  }

  clearUserContextCache(): void {
    this.cachedUserContext = null;
  }

  getJitMemory(): string {
    return this.jitMemory;
  }

  getJitDiscoveredPaths(): {
    project: readonly string[];
    local: readonly string[];
  } {
    return this.jitDiscoveredPaths;
  }

  getFailedFiles(): readonly FailedMemoryFileInfo[] {
    return this.failedFiles;
  }

  /**
   * Returns external imports that were blocked because they reference paths
   * outside the project root. These are only from project/local memory files.
   *
   * 日本語
   * プロジェクトルート外のパスを参照していたためにブロックされた外部 import を返す。
   * これらは project/local メモリファイル由来のものだけ。
   * 【補足】UI はこの一覧を見て、ユーザーに外部 import を許可するか尋ねる。
   */
  getPendingExternalImports(): readonly BlockedExternalImport[] {
    return this.pendingExternalImports;
  }

  /**
   * Re-reads the memory files that had blocked external imports, this time
   * with includeExternal=true, and updates the memory contents accordingly.
   * Should be called after the user approves external imports.
   *
   * 日本語
   * 外部 import がブロックされていたメモリファイルを、今度は includeExternal=true で読み直し、
   * それに応じてメモリ内容を更新する。ユーザーが外部 import を承認した後に呼ぶこと。
   * 【補足】呼び出し元: packages/harness/cli/src/ui/hooks/useLocalTuiSessionOrchestrator.ts。
   * 承認はセッション単位で記録され、以後の JIT 探索でも外部 import が許可される。
   */
  resolveExternalImports(): Promise<void> {
    return this.enqueueStateMutation(() =>
      this.resolveExternalImportsUnchecked(),
    );
  }

  private async resolveExternalImportsUnchecked(): Promise<void> {
    if (this.filesWithExternalImports.length === 0 || !this.lastPaths) {
      return;
    }

    // Mark session-level approval so JIT discovery also allows external imports
    // セッション単位の承認を記録し、JIT 探索でも外部 import を許可する
    this.sessionExternalImportApproved = true;

    runLogger.debug(
      '[DEBUG] [MemoryContextManager] Resolving external imports for:',
      this.filesWithExternalImports.join(', '),
    );

    // Re-read only the affected files with includeExternal=true
    // 影響を受けたファイルだけを includeExternal=true で読み直す
    const affectedContents = await readMemoryMdFiles(
      this.filesWithExternalImports,
      this.config.getImportFormat(),
      this.config.getMemoryBoundaryMarkers(),
      true, // includeExternal （外部 import を含める）
      this.config.getAllContextFileNames(),
    );

    // Build a new contentsMap by re-reading all paths (to ensure consistency)
    // but reuse cached contents for non-affected files
    // （整合性を保つため）全パスを読み直して新しい contentsMap を作るが、影響を受けていない
    // ファイルにはキャッシュした内容を再利用する。
    // 【注意: 実装との差異】実際の loadMemoryContentsWithOverrides() は、影響を受けていない
    // ファイルもディスクから読み直しており、キャッシュは再利用していない（上書き対象は
    // affectedContents のみ）。
    const paths = this.lastPaths;
    this.loadedPaths.clear();
    this.loadedFileIdentities.clear();
    this.pendingExternalImports = [];
    this.filesWithExternalImports = [];

    const { contentsMap, allContents } =
      await this.loadMemoryContentsWithOverrides(paths, affectedContents);

    this.categorizeMemoryContents(paths, contentsMap);
    this.clearUserContextCache();

    const largeFiles = getLargeMemoryFiles(allContents);
    this.failedFiles = getFailedMemoryFiles(allContents);
    this.emitMemoryChanged(largeFiles, this.failedFiles);
  }

  /**
   * Loads memory contents, but overrides specific file contents with
   * pre-loaded results (used during external import resolution).
   *
   * 日本語
   * メモリ内容を読み込むが、特定のファイルの内容だけは事前に読み込んだ結果で置き換える
   * （外部 import の解決時に使う）。
   * 【補足】loadMemoryContents() とほぼ同じ手順だが、ユーザー承認済みなので全ファイルを
   * includeExternal=true で読む点と、ブロックされた import の収集・importParentMap の集約を
   * しない点が異なる。
   */
  private async loadMemoryContentsWithOverrides(
    paths: MemoryPathSet,
    overrides: MemoryFileContent[],
  ) {
    const overrideMap = new Map(overrides.map((c) => [c.filePath, c]));

    const alwaysExternalPaths = Array.from(
      new Set([...paths.global, ...paths.plugin]),
    );
    const gatedPaths = Array.from(new Set([...paths.project, ...paths.local]));
    const alwaysExternalSet = new Set(alwaysExternalPaths);
    const dedupedGatedPaths = gatedPaths.filter(
      (p) => !alwaysExternalSet.has(p),
    );
    const allPathsStringDeduped = [
      ...alwaysExternalPaths,
      ...dedupedGatedPaths,
    ];

    const { paths: allPaths, identityMap: pathIdentityMap } =
      await deduplicatePathsByFileIdentity(allPathsStringDeduped);

    // Split into overridden vs non-overridden
    // 置き換え対象とそれ以外に分ける
    const pathsToRead = allPaths.filter((p) => !overrideMap.has(p));
    const overriddenPaths = allPaths.filter((p) => overrideMap.has(p));

    // Read non-overridden paths (all with includeExternal=true since user approved)
    // 置き換え対象外のパスを読む（ユーザーが承認済みなので、すべて includeExternal=true）
    const freshContents =
      pathsToRead.length > 0
        ? await readMemoryMdFiles(
            pathsToRead,
            this.config.getImportFormat(),
            this.config.getMemoryBoundaryMarkers(),
            true, // includeExternal since user approved （ユーザーが承認済みなので外部 import を含める）
            this.config.getAllContextFileNames(),
          )
        : [];

    // Combine overrides with fresh reads
    // 置き換え結果と新たに読んだ結果を結合する
    // 【補足】`overrideMap.get(p)!` の `!` は非 null アサーション（直前の filter で存在確認済み）。
    const allContents = [
      ...overriddenPaths.map((p) => overrideMap.get(p)!),
      ...freshContents,
    ];

    const loadedFilePaths = allContents
      .filter((c) => c.content !== null)
      .map((c) => c.filePath);
    this.markAsLoaded(loadedFilePaths);

    for (const filePath of loadedFilePaths) {
      const identity = pathIdentityMap.get(filePath);
      if (identity) {
        this.loadedFileIdentities.add(identity);
      }
    }

    // Track resolved @import paths so JIT discovery skips files already inlined
    // 解決済みの @import パスを記録し、本文に展開済みのファイルを JIT 探索で読み直さないようにする
    const resolvedImportPaths: string[] = [];
    for (const content of allContents) {
      if (
        content.resolvedImportPaths &&
        content.resolvedImportPaths.length > 0
      ) {
        resolvedImportPaths.push(...content.resolvedImportPaths);
      }
    }
    if (resolvedImportPaths.length > 0) {
      this.markAsLoaded(resolvedImportPaths);
      const { identityMap: importIdentityMap } =
        await deduplicatePathsByFileIdentity(resolvedImportPaths);
      for (const identity of importIdentityMap.values()) {
        this.loadedFileIdentities.add(identity);
      }
    }

    return {
      contentsMap: new Map(allContents.map((c) => [c.filePath, c])),
      allContents,
    };
  }

  private markAsLoaded(paths: string[]): void {
    paths.forEach((p) => this.loadedPaths.add(p));
  }

  /**
   * Track JIT-discovered nested memory paths separately from tier-loaded
   * paths. Exposed to the Memory management UI via getCategorizedPathsWithJit()
   * so nested AGENTS.md files that were JIT-injected still appear in the list.
   * Classifies by filename: *.local.md -> local, otherwise -> project.
   *
   * 日本語
   * JIT で発見した入れ子メモリのパスを、層の読み込みで得たパスとは別に記録する。
   * getCategorizedPathsWithJit() を通じてメモリ管理 UI に公開し、JIT で差し込まれた入れ子の
   * AGENTS.md も一覧に表示されるようにする。
   * ファイル名で分類する: *.local.md → local、それ以外 → project。
   */
  private trackJitDiscoveredPaths(newPaths: string[]): void {
    if (newPaths.length === 0) return;
    const localFilenames = new Set(this.config.getAllLocalContextFileNames());
    const existingProject = new Set(this.jitDiscoveredPaths.project);
    const existingLocal = new Set(this.jitDiscoveredPaths.local);
    let changed = false;
    for (const p of newPaths) {
      if (localFilenames.has(path.basename(p))) {
        if (!existingLocal.has(p)) {
          this.jitDiscoveredPaths.local.push(p);
          existingLocal.add(p);
          changed = true;
        }
      } else {
        if (!existingProject.has(p)) {
          this.jitDiscoveredPaths.project.push(p);
          existingProject.add(p);
          changed = true;
        }
      }
    }
    // Silence lint: `changed` kept for future debugging / event emission.
    // lint の警告を抑えるため: `changed` は将来のデバッグやイベント発行のために残している。
    void changed;
  }

  /**
   * Manually resets hook dedup state. Compact refreshes reset it atomically
   * inside refreshTransaction(), so their callers do not need this method.
   *
   * 日本語
   * フックの重複排除状態を手動でリセットする。圧縮による refresh は refreshTransaction() の中で
   * 不可分にリセットするので、その呼び出し元はこのメソッドを使う必要がない。
   */
  resetHookDedup(): void {
    this.hookFiredPaths.clear();
  }

  getLoadedPaths(): ReadonlySet<string> {
    return this.loadedPaths;
  }

  /**
   * Re-hydrate JIT-discovered nested memory paths from a resumed transcript's
   * relevant_memories (or legacy relevant_memories) attachments. Called after
   * session resume so that:
   *   - getRelevantMemoriesAttachments() does not re-emit previously-disclosed
   *     JIT files on the first post-resume turn (they'll land in the first-turn
   *     seed via getLoadedPaths()).
   *   - The Memory management UI surfaces nested AGENTS.md files that were
   *     JIT-injected in the prior session.
   *
   * 日本語
   * 再開した会話記録（transcript）の relevant_memories（または旧形式の relevant_memories）添付から、
   * JIT で発見した入れ子メモリのパスを復元する。セッション再開後に呼ばれ、次のようにする:
   *   - getRelevantMemoriesAttachments() が、以前に開示済みの JIT ファイルを再開後最初のターンで
   *     再送しない（それらは getLoadedPaths() を通じて最初のターンの初期登録に含まれる）。
   *   - 前のセッションで JIT により差し込まれた入れ子の AGENTS.md を、メモリ管理 UI に表示する。
   *
   * 【補足】呼び出し元: packages/harness/cli/src/thread-manager/thread-session/query/sessionQueryRunner.ts、
   * packages/harness/cli/src/ui/hooks/useLocalTuiSessionOrchestrator.ts。
   * 添付の型は実行時に信用できないので、type/files/filePath を 1 つずつ検査してから使う。
   */
  restoreJitPathsFromMessages(messages: readonly Message[]): void {
    const restored: string[] = [];
    for (const m of messages) {
      if (m.type !== 'attachment') continue;
      const attachment = m.attachment as
        | { type?: string; files?: Array<{ filePath?: unknown }> }
        | undefined;
      if (!attachment || attachment.type !== 'relevant_memories') continue;
      if (!Array.isArray(attachment.files)) continue;
      for (const f of attachment.files) {
        if (typeof f?.filePath === 'string' && f.filePath.length > 0) {
          restored.push(f.filePath);
        }
      }
    }
    if (restored.length === 0) return;
    this.markAsLoaded(restored);
    this.trackJitDiscoveredPaths(restored);
    this.emitMemoryChanged();
  }

  /**
   * Returns the categorized memory paths from the last refresh.
   * Used by the TUI to display memory files with proper type labels.
   *
   * 日本語
   * 直近の refresh で得た、層ごとに分類したメモリのパスを返す（refresh 前なら null）。
   * TUI がメモリファイルを正しい種別ラベル付きで表示するのに使う。
   */
  getCategorizedPaths(): {
    global: readonly string[];
    plugin: readonly string[];
    project: readonly string[];
    local: readonly string[];
  } | null {
    if (!this.lastPaths) return null;
    return {
      global: this.lastPaths.global,
      plugin: this.lastPaths.plugin,
      project: this.lastPaths.project,
      local: this.lastPaths.local,
    };
  }

  /**
   * Like getCategorizedPaths() but also includes JIT-discovered nested memory
   * paths merged into project/local. Used by the Memory management UI so that
   * nested AGENTS.md files injected via JIT are visible to the user.
   * Tier-oriented callers (memory attachment generators) must
   * keep using getCategorizedPaths() — mixing JIT paths in there would cause
   * getRelevantMemoriesAttachments to suppress legitimate JIT emissions.
   *
   * 日本語
   * getCategorizedPaths() と同様だが、JIT で発見した入れ子メモリのパスも project/local に
   * マージして返す。メモリ管理 UI が使い、JIT で差し込まれた入れ子の AGENTS.md もユーザーに
   * 見えるようにする。層を前提とする呼び出し元（メモリ添付の生成器）は getCategorizedPaths() を
   * 使い続けなければならない — そこに JIT パスを混ぜると、getRelevantMemoriesAttachments が
   * 本来出すべき JIT の添付を抑制してしまうため。
   * 【補足】呼び出し元: packages/harness/core/src/config/config.ts（Config 経由で UI に提供）。
   * 追加分が無ければ元の配列をそのまま返し、不要なコピーを避ける。
   */
  getCategorizedPathsWithJit(): {
    global: readonly string[];
    plugin: readonly string[];
    project: readonly string[];
    local: readonly string[];
  } | null {
    if (!this.lastPaths) return null;
    const existingProject = new Set(this.lastPaths.project);
    const existingLocal = new Set(this.lastPaths.local);
    const projectExtra = this.jitDiscoveredPaths.project.filter(
      (p) => !existingProject.has(p),
    );
    const localExtra = this.jitDiscoveredPaths.local.filter(
      (p) => !existingLocal.has(p),
    );
    return {
      global: this.lastPaths.global,
      plugin: this.lastPaths.plugin,
      project:
        projectExtra.length > 0
          ? [...this.lastPaths.project, ...projectExtra]
          : this.lastPaths.project,
      local:
        localExtra.length > 0
          ? [...this.lastPaths.local, ...localExtra]
          : this.lastPaths.local,
    };
  }
}
