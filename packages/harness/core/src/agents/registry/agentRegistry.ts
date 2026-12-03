/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// サブエージェント定義（AgentDefinition）の探索・読み込み・検証・登録を一元管理する AgentRegistry。
// 登録元と優先順位（後から登録したものが同名の定義を上書きする）:
//   1. 組み込み（built-in: general-purpose / statusline-setup / explore / plan と組み込みプラグイン由来）
//   2. ユーザー/プロジェクトのエージェントファイル（@qwen-code/resource が探索・監視した結果）
//   3. 有効なプラグインのエージェント
//   4. CLI の --agents フラグ（最優先）
// さらに SDK の initialize で渡されたエージェントを registerSdkAgents で後から追加できる。
// 生成元: packages/harness/core/src/config/config.ts（Config 初期化時に new AgentRegistry(this)）。
// 参照元の例: SubAgent ツール（エージェント一覧・定義の取得）、UI の管理パネル（getLoadErrors 等）、
// packages/harness/cli/src/thread-manager/thread-session/host/sessionHostAgents.ts（registerSdkAgents）。
// モデル変更・信頼状態変更のイベントを購読し、定義の再構築（refresh/reload）を行う。

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { normalizePluginMarketplaceMetadata } from '@qwen-code/resource';
import { readPluginMarketplaceMetadata } from '../../plugins/pluginMarketplaceMetadata.js';
import { CoreEvent, coreEvents } from '../../utils/events.js';
import type { AgentOverride, Config } from '../../config/config.js';
import type { AgentListingEntry } from '../agent-policy-view.js';
import {
  type AgentDefinition,
  type AgentSource,
  type LocalAgentDefinition,
  RESOLVED_AGENT_REASONING,
  type AgentMcpServerSpec,
} from '../types.js';
import {
  type AgentLoadError,
  agentResourceToAgentDefinition,
  loadAgentsFromPath,
  parseAgentsFromJson,
} from './agentLoader.js';
import { stripUnsafePluginFields } from './pluginAgentPolicy.js';
import {
  substitutePluginVariables,
  getLoadedPluginId,
} from '../../plugins/index.js';
import {
  emitLoadErrorSummary,
  type ConfigLoadError,
} from '../../utils/configLoadError.js';
import { GeneralPurposeAgent } from '../builtin/general-purpose-agent.js';
import { StatusLineSetupAgent } from '../builtin/statusline-setup-agent.js';
import { ExploreAgent } from '../builtin/explore-agent.js';
import { PlanAgent } from '../builtin/plan-agent.js';
import { type z } from 'zod';
import { runLogger } from '../../utils/runLogger.js';
import {
  mergeAgentModelConfig,
  resolveConfiguredAgentModel,
} from '../agentModelConfig.js';
import type { Model } from '../../provider/model/model.js';
import { ModelNotFoundError } from '../../utils/httpErrors.js';
import { debugLogger } from '../../utils/debugLogger.js';
import { isSDKMode } from '../../utils/headless.js';
import {
  FRONTMATTER_REGEX,
  coerceDescriptionToString,
  resolveAgentReasoning,
} from '../../utils/frontmatterParsers.js';
import { load as loadYaml } from 'js-yaml';
import { getErrorMessage } from '../../utils/errors.js';
import { resolvePromptBundleForModel } from '../../prompts/bundle-resolver.js';

// 【補足】モデル/effort（推論強度）検証エラーのメッセージ接頭辞。loadErrors の中から
// この種類のエラーだけを抽出する（getModelEffortLoadErrors）ための目印としても使う。
const MODEL_EFFORT_LOAD_ERROR_PREFIX = 'Model/effort validation failed:';

// 【補足】effort 'none' はユーザー向けには「disabled」と表示する。
function formatEffortForError(effort: string): string {
  return effort === 'none' ? 'disabled' : effort;
}

/**
 * Retry failed plugin agents with lenient fallback values.
 * Aligned with reference project: name falls back to filename,
 * description falls back to a generic string, body becomes system prompt.
 * Only applies to plugin agents — user/project agents keep strict validation.
 *
 * 日本語
 * 読み込みに失敗したプラグインのエージェントを、寛容なフォールバック値で再試行する。
 * 参照プロジェクトの挙動に合わせ、name はファイル名、description は汎用文字列に
 * フォールバックし、本文をシステムプロンプトにする。
 * プラグインのエージェントにのみ適用し、ユーザー/プロジェクトのエージェントは厳格な検証のまま。
 *
 * 【補足】loadAgents() のプラグイン読み込みで、ディレクトリ型ソースにエラーがあった場合に呼ばれる。
 * 名前は `プラグイン名:サブディレクトリ...:エージェント名` の形で名前空間付けされる。
 * モデルは 'inherit'（親のモデルを継承）固定で、ツール等の追加設定は付けない。
 */
async function retryFailedPluginAgents(
  errors: AgentLoadError[],
  pluginName: string,
  agentDir: string,
): Promise<LocalAgentDefinition[]> {
  const agents: LocalAgentDefinition[] = [];

  for (const err of errors) {
    if (!err.filePath || !err.filePath.endsWith('.md')) continue;

    try {
      const content = await fs.readFile(err.filePath, 'utf-8');

      const match = content.match(FRONTMATTER_REGEX);
      let body: string;
      let frontmatterName: string | undefined;
      let frontmatterDesc: string | undefined;

      if (match) {
        body = (match[2] || '').trim();
        try {
          const raw = loadYaml(match[1]) as Record<string, unknown> | undefined;
          if (raw) {
            frontmatterName =
              coerceDescriptionToString(raw['name']) ?? undefined;
            frontmatterDesc =
              coerceDescriptionToString(raw['description']) ??
              coerceDescriptionToString(raw['when-to-use']) ??
              undefined;
          }
        } catch {
          // YAML parse failed — use fallback values
          // YAML のパースに失敗した — フォールバック値を使う
        }
      } else {
        body = content.trim();
      }

      const baseName = path.basename(err.filePath).replace(/\.md$/i, '');
      const agentName = frontmatterName || baseName;
      const description = frontmatterDesc || `Agent from ${pluginName} plugin`;
      const systemPrompt = body || description;

      // Derive namespace from subdirectory path relative to agentDir
      // agentDir からの相対サブディレクトリパスから名前空間を導出する
      const relDir = path.relative(agentDir, path.dirname(err.filePath));
      const namespace = relDir && relDir !== '.' ? relDir.split(path.sep) : [];
      const nameParts = [pluginName, ...namespace, agentName];

      const agent: LocalAgentDefinition = {
        kind: 'local',
        name: nameParts.join(':'),
        description,
        promptConfig: {
          systemPrompt,
        },
        modelConfig: {
          model: 'inherit',
        },
        metadata: {
          filePath: err.filePath,
        },
      };

      agents.push(agent);
      debugLogger.log(
        `[AgentRegistry] Plugin ${pluginName}: loaded agent "${agent.name}" with lenient fallback`,
      );
    } catch (readErr) {
      debugLogger.warn(
        `[AgentRegistry] Plugin ${pluginName}: could not retry agent at ${err.filePath}: ${getErrorMessage(readErr)}`,
      );
    }
  }

  return agents;
}

/**
 * The registry stores agents with heterogeneous output schemas and does not
 * inspect their schema-specific output values. Erase the output type once at
 * this storage boundary instead of widening individual return values.
 *
 * 日本語
 * レジストリは出力スキーマが異なるエージェントを混在して保持し、スキーマ固有の出力値は
 * 参照しない。個々の戻り値の型を広げる代わりに、この保存境界で一度だけ出力型を消去する。
 *
 * 【補足】AgentDefinition<TOutput> はジェネリクス型。Java のワイルドカード `AgentDefinition<?>` に
 * 近い意図で `any` を使っており、そのため直下の行で ESLint の no-explicit-any を無効化している。
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type RegistryAgentDefinition = AgentDefinition<any>;

/**
 * Manages the discovery, loading, validation, and registration of
 * AgentDefinitions.
 *
 * 日本語
 * AgentDefinition の探索・読み込み・検証・登録を管理する。
 */
export class AgentRegistry {
  private readonly agents = new Map<string, RegistryAgentDefinition>(); // 运行时真正可调用集合 （実行時に実際に呼び出せるエージェントの集合）
  private readonly allDefinitions = new Map<string, RegistryAgentDefinition>(); // 所有定义，包括被禁用的、校验失败的、同名定义最后发现的 （無効化・検証失敗も含むすべての定義。同名なら最後に見つかったもの）
  /** Flat list of every discovered definition, including shadowed duplicates. （上書きされて隠れた同名の重複も含む、発見したすべての定義のフラットな一覧） */
  private readonly discoveredList: RegistryAgentDefinition[] = []; // 全部来源和全部同名版本 （全ソース・全同名バージョン）
  /** Errors encountered during the last load/reload cycle. （直近の load/reload サイクルで発生したエラー） */
  private loadErrors: ConfigLoadError[] = []; // 解析失败 （解析失敗）

  /**
   * Write-target for register methods. During loadAgents()/refreshAgents()
   * this points to a temporary buffer; outside those methods it points to
   * the live fields.
   *
   * 日本語
   * register 系メソッドの書き込み先。loadAgents()/refreshAgents() の実行中は一時バッファを指し、
   * それ以外のときは実際の（ライブの）フィールドを指す。
   *
   * 【補足】ダブルバッファリング: 再読み込み中も既存の agents は参照可能なまま保ち、
   * 完了時に _applySnapshot で一括置き換えする（_withBuffer を参照）。
   */

  private _defaultTarget: {
    agents: Map<string, RegistryAgentDefinition>;
    allDefinitions: Map<string, RegistryAgentDefinition>;
    discoveredList: RegistryAgentDefinition[];
    loadErrors: ConfigLoadError[];
  } = {
    agents: this.agents,
    allDefinitions: this.allDefinitions,
    discoveredList: this.discoveredList,
    loadErrors: this.loadErrors,
  };
  private _target = this._defaultTarget;

  /**
   * Agent definitions injected by the SDK host at runtime. They have no
   * re-readable source, so reload() must re-register them after the buffer
   * swap. Keep registration order, including shadowed and disabled definitions.
   * CLI --agents definitions are excluded: loadAgents() re-parses those.
   *
   * 日本語
   * SDK ホストが実行時に注入したエージェント定義。再読み込みできるソースを持たないので、
   * reload() はバッファ切り替え後にこれらを再登録しなければならない。登録順を保ち、
   * 隠れた（shadowed）定義や無効化された定義も含めて保持する。
   * CLI の --agents の定義は対象外（loadAgents() が再パースするため）。
   */
  private readonly sdkInjectedAgents: RegistryAgentDefinition[] = [];
  // 【補足】以下は reload / refresh の多重実行を抑止（coalesce）するための状態。
  // InFlight は実行中の Promise、Pending は「実行中に追加要求が来たのでもう一度回す」フラグ。
  private _reloadInFlight: Promise<void> | null = null;
  private _reloadPendingAfter = false;
  private _agentRefreshInFlight: Promise<void> | null = null;
  private _agentRefreshPending = false;
  private _reportModelEffortErrorsAfterRefresh = false;
  private readonly reportedModelEffortErrors = new Set<string>();

  constructor(private readonly config: Config) {}

  /**
   * Discovers and loads agents.
   *
   * 日本語
   * エージェントを探索して読み込む。
   *
   * 【補足】モデル変更・モデル情報変更・信頼状態（trust）変更のイベントを購読してから初回読み込みを行う。
   * 初回のみ emitToFeed: true で読み込みエラーの要約をフィード（UI）へ通知する。
   */
  async initialize(): Promise<void> {
    coreEvents.on(CoreEvent.ModelChanged, this.onModelChanged);
    coreEvents.on(CoreEvent.ModelInfoChanged, this.onModelInfoChanged);
    coreEvents.on(CoreEvent.TrustChanged, this.onTrustChanged);

    await this.loadAgents({ emitToFeed: true });
  }

  // 【補足】イベントハンドラはアロー関数のフィールドとして定義している。アロー関数は this を
  // 定義時に束縛するので、coreEvents.on/off にそのまま渡しても this が AgentRegistry を指す
  // （Java のメソッド参照 this::method に近い）。
  // - モデル変更: 'inherit' 以外のモデル指定や effort の妥当性が変わるため定義を再構築する。
  // - 信頼変更: 読み込めるソース（プロジェクト等）が変わるため完全な reload を行う。
  private onModelChanged = () => {
    this.scheduleAgentRefresh(false);
  };

  private onTrustChanged = () => {
    this.reload().catch((e) => {
      runLogger.error(
        '[AgentRegistry] Failed to reload agents on trust change:',
        e,
      );
    });
  };

  private onModelInfoChanged = () => {
    if (!this.config.isAgentsEnabled()) {
      return;
    }
    this.scheduleAgentRefresh(true);
  };

  // 【補足】refreshAgents() の多重実行を 1 本にまとめるスケジューラ。
  // 1. 実行中なら Pending フラグを立てて戻る（実行中のループがもう一周する）
  // 2. 実行中でなければ非同期 IIFE（即時実行の async 関数）でループを開始し、
  //    Pending が立っている限り refreshAgents() を繰り返す
  // 3. reportModelEffortErrors が一度でも true なら、最後に AgentsRefreshed を通知し、
  //    新しく発生したモデル/effort エラーだけをフィードに出す
  // 4. finally で、ループ終了と競合して取りこぼした要求があれば再スケジュールする
  // `||=` は「左辺が falsy のときだけ代入」する論理代入演算子。
  private scheduleAgentRefresh(reportModelEffortErrors: boolean): void {
    this._reportModelEffortErrorsAfterRefresh ||= reportModelEffortErrors;
    if (this._agentRefreshInFlight) {
      this._agentRefreshPending = true;
      return;
    }

    this._agentRefreshInFlight = (async () => {
      let shouldReportModelEffortErrors = false;
      do {
        this._agentRefreshPending = false;
        shouldReportModelEffortErrors ||=
          this._reportModelEffortErrorsAfterRefresh;
        this._reportModelEffortErrorsAfterRefresh = false;
        await this.refreshAgents();
      } while (this._agentRefreshPending);

      if (shouldReportModelEffortErrors) {
        coreEvents.emitAgentsRefreshed(this.config.getSessionId());
        this.emitNewModelEffortLoadErrors();
      }
    })()
      .catch((e) => {
        runLogger.error(
          '[AgentRegistry] Failed to refresh agents after model update:',
          e,
        );
      })
      .finally(() => {
        this._agentRefreshInFlight = null;
        if (
          this._agentRefreshPending ||
          this._reportModelEffortErrorsAfterRefresh
        ) {
          this._agentRefreshPending = false;
          this.scheduleAgentRefresh(false);
        }
      });
  }

  /**
   * Clears the current registry and re-scans for agents.
   * Uses a coalescing guard so concurrent reload requests are collapsed.
   *
   * 日本語
   * 現在のレジストリをクリアし、エージェントを再走査する。
   * 合流ガード（coalescing guard）により、同時に来た reload 要求は 1 つにまとめられる。
   *
   * 【補足】実行中に呼ばれた場合は「後でもう一度」フラグを立てて実行中の reload の完了を待つ。
   * 実行側は do-while でフラグが立っている間 _doReload を繰り返すので、途中の変更も取りこぼさない。
   */
  async reload(): Promise<void> {
    if (this._reloadInFlight) {
      this._reloadPendingAfter = true;
      await this._reloadInFlight;
      return;
    }

    do {
      this._reloadPendingAfter = false;
      this._reloadInFlight = this._doReload();
      try {
        await this._reloadInFlight;
      } finally {
        this._reloadInFlight = null;
      }
    } while (this._reloadPendingAfter);
  }

  private async _doReload(): Promise<void> {
    await this.config.reloadAgents();

    // SDK-injected agents live only in memory and would otherwise be wiped by
    // loadAgents()'s _withBuffer swap. CLI --agents agents are re-parsed by
    // loadAgents() itself, so only SDK injections are re-registered here.
    // SDK から注入されたエージェントはメモリ上にしか存在しないため、そのままだと
    // loadAgents() の _withBuffer による入れ替えで消えてしまう。CLI の --agents は
    // loadAgents() 自身が再パースするので、ここで再登録するのは SDK 注入分だけ。
    // 【補足】config.reloadAgents() でまずリソース側（ファイル）の再探索を行ってから読み込む。
    await this.loadAgents({ emitToFeed: false });

    for (const def of [...this.sdkInjectedAgents]) {
      try {
        await this.registerAgent(def);
      } catch (e) {
        runLogger.warn(
          `[AgentRegistry] Failed to re-register SDK agent "${def.name}" after reload:`,
          e,
        );
      }
    }

    coreEvents.emitAgentsRefreshed(this.config.getSessionId());
  }

  /**
   * Disposes of resources and removes event listeners.
   *
   * 日本語
   * リソースを破棄し、イベントリスナーを解除する。
   */
  dispose(): void {
    coreEvents.off(CoreEvent.ModelChanged, this.onModelChanged);
    coreEvents.off(CoreEvent.ModelInfoChanged, this.onModelInfoChanged);
    coreEvents.off(CoreEvent.TrustChanged, this.onTrustChanged);
  }

  /**
   * Returns errors encountered during the last load/reload cycle.
   * Used by UI panels to display error banners.
   *
   * 日本語
   * 直近の load/reload サイクルで発生したエラーを返す。
   * UI パネルがエラーバナーを表示するのに使う。
   */
  getLoadErrors(): readonly ConfigLoadError[] {
    return this.loadErrors;
  }

  // 【補足】以下 4 メソッドは「モデル/effort 検証エラー」の重複通知を防ぐ仕組み。
  // エラーを (name, filePath, message) を NUL 文字（\u0000）で連結した署名で識別し、
  // 通知済みの署名を reportedModelEffortErrors に記録して、新規分だけをフィードに出す。
  private getModelEffortLoadErrors(): ConfigLoadError[] {
    return this.loadErrors.filter((error) =>
      error.message.startsWith(MODEL_EFFORT_LOAD_ERROR_PREFIX),
    );
  }

  private getModelEffortLoadErrorSignature(error: ConfigLoadError): string {
    return `${error.name ?? ''}\u0000${error.filePath}\u0000${error.message}`;
  }

  private rememberReportedModelEffortLoadErrors(): void {
    this.reportedModelEffortErrors.clear();
    for (const error of this.getModelEffortLoadErrors()) {
      this.reportedModelEffortErrors.add(
        this.getModelEffortLoadErrorSignature(error),
      );
    }
  }

  private emitNewModelEffortLoadErrors(): void {
    const currentErrors = this.getModelEffortLoadErrors();
    const newErrors = currentErrors.filter(
      (error) =>
        !this.reportedModelEffortErrors.has(
          this.getModelEffortLoadErrorSignature(error),
        ),
    );

    if (newErrors.length > 0) {
      emitLoadErrorSummary(newErrors, 'agent', (severity, message) =>
        coreEvents.emitFeedback(severity, message),
      );
    }
    this.rememberReportedModelEffortLoadErrors();
  }

  // 【補足】全ソースからエージェントを読み込む中核処理。_withBuffer 内で一時バッファに登録し、
  // 成功したら一括でライブ状態に反映する。手順:
  // 1. 組み込みエージェント（エージェント機能が無効でも組み込みだけは登録される）
  // 2. ユーザー/プロジェクトのファイル由来（resource 側のエラーも loadErrors に転記）
  // 3. プラグイン由来（ポリシー適用・所有プラグイン情報の付与・変数置換をしてから登録）
  // 4. CLI --agents のインライン JSON（最後に登録するので同名を上書きする = 最優先）
  private async loadAgents(
    opts: { emitToFeed: boolean } = { emitToFeed: true },
  ): Promise<void> {
    await this._withBuffer(async (buffer) => {
      await this.loadBuiltInAgents();

      if (!this.config.isAgentsEnabled()) {
        return;
      }

      const allowedSources = this.config.getAllowedAgentSources();
      if (allowedSources) {
        runLogger.log(
          `[AgentRegistry] Filtering agent sources: ${allowedSources.join(', ')}`,
        );
      }

      // User/project files are discovered and watched by @qwen-code/resource.
      // Consume the un-deduplicated snapshot so the CLI can preserve its
      // existing diagnostics and precedence projection.
      // ユーザー/プロジェクトのファイルは @qwen-code/resource が探索・監視している。
      // 重複排除前のスナップショットを使うことで、CLI は既存の診断情報と優先順位の
      // 解決（どの定義が勝つか）をそのまま維持できる。
      for (const error of this.config.getResourceAgentLoadErrors()) {
        this._target.loadErrors.push({
          name: undefined,
          filePath: error.filePath,
          message: error.message,
          configType: 'agent',
          source: error.source,
        });
      }
      for (const resource of this.config.getResourceAgentDefinitions()) {
        const agent = agentResourceToAgentDefinition(resource);
        try {
          AgentRegistry.tagSource(agent, resource.metadata.source);
          await this.registerAgent(agent);
        } catch (e) {
          runLogger.warn(
            `[AgentRegistry] Error registering ${resource.metadata.source} agent "${agent.name}":`,
            e,
          );
          this._target.loadErrors.push({
            name: agent.name,
            filePath: resource.metadata.filePath,
            message: `Error registering agent: ${e instanceof Error ? e.message : String(e)}`,
            configType: 'agent',
            source: resource.metadata.source,
          });
        }
      }

      // Load agents from plugins (from agentsPath / agentsPaths directories)
      // プラグインからエージェントを読み込む（agentsPath / agentsPaths のディレクトリから）
      // 【補足】Promise.allSettled は全 Promise の完了を待ち、一部が失敗しても全体を reject しない
      // （Promise.all との違い）。各エージェントの登録失敗は個別にログとフィードに出す。
      if (this.config.isAgentSourceAllowed('plugin')) {
        for (const plugin of this.config.getEnabledPlugins()) {
          const marketplace = await readPluginMarketplaceMetadata(plugin.path);
          const agentEntries: string[] = [];
          if (plugin.agentsPath) agentEntries.push(plugin.agentsPath);
          if (plugin.agentsPaths) agentEntries.push(...plugin.agentsPaths);

          for (const agentEntry of agentEntries) {
            try {
              const loadResult = await loadAgentsFromPath(agentEntry, {
                pluginName: plugin.name,
              });
              if (!loadResult) continue;

              if (
                loadResult.sourceType === 'directory' &&
                loadResult.errors.length > 0
              ) {
                const lenientAgents = await retryFailedPluginAgents(
                  loadResult.errors,
                  plugin.name,
                  agentEntry,
                );
                loadResult.agents.push(...lenientAgents);
              }

              await Promise.allSettled(
                loadResult.agents.map(async (agent) => {
                  try {
                    AgentRegistry.applyPluginAgentPolicy(agent);
                    // Registration knows the trusted owner; retain it here so
                    // Post hooks never infer ownership from names/frontmatter
                    // or query the live plugin list during execution.
                    // 登録時点では信頼できる所有者（プラグイン）が分かっているので、ここで保持しておく。
                    // これにより Post フックが名前やフロントマターから所有者を推測したり、
                    // 実行中にライブのプラグイン一覧を問い合わせたりせずに済む。
                    // 【補足】`agent.metadata!` の `!` は非 null アサーション（null でないとコンパイラに伝える）。
                    agent.metadata!.plugin = { ...marketplace };
                    agent.metadata!.pluginName = plugin.name;
                    AgentRegistry.applyPluginAgentContentSubstitution(
                      agent,
                      plugin.path,
                      getLoadedPluginId(plugin),
                    );
                    await this.registerAgent(agent);
                  } catch (e) {
                    runLogger.warn(
                      `[AgentRegistry] Error registering plugin agent "${agent.name}" from ${plugin.name}:`,
                      e,
                    );
                    coreEvents.emitFeedback(
                      'error',
                      `Error registering plugin agent "${agent.name}": ${e instanceof Error ? e.message : String(e)}`,
                    );
                  }
                }),
              );
              for (const err of loadResult.errors) {
                runLogger.warn(
                  `[AgentRegistry] Plugin ${plugin.name} agent load error:`,
                  err.message,
                );
              }
            } catch (e) {
              runLogger.warn(
                `[AgentRegistry] Error loading plugin agents from ${agentEntry}:`,
                e,
              );
            }
          }
        }
      }

      // Register inline agents from --agents CLI flag (highest priority — overrides all others)
      // CLI の --agents フラグのインラインエージェントを登録する（最優先 — 他のすべてを上書きする）
      const inlineJson = this.config.getInlineAgentsJson();
      if (inlineJson) {
        try {
          const flagAgents = parseAgentsFromJson(inlineJson);
          for (const agent of flagAgents) {
            AgentRegistry.tagSource(agent, 'flag');
            await this.registerLocalAgent(agent);
          }
          if (this.config.getDebugMode()) {
            runLogger.log(
              `[AgentRegistry] Registered ${flagAgents.length} flag agent(s) from --agents flag.`,
            );
          }
        } catch (e) {
          runLogger.warn(
            '[AgentRegistry] Error parsing flag agents from --agents flag:',
            e,
          );
          this._target.loadErrors.push({
            name: undefined,
            filePath: '--agents flag',
            message: `Error parsing --agents flag: ${e instanceof Error ? e.message : String(e)}`,
            configType: 'agent',
            source: 'inline',
          });
        }
      }

      if (this.config.getDebugMode()) {
        runLogger.log(
          `[AgentRegistry] Loaded with ${buffer.agents.size} agents.`,
        );
      }
    });

    // Emit a summarized feed-stream warning for any load errors (only on initial load)
    // 読み込みエラーがあれば、要約した警告をフィードストリームへ出す（初回読み込み時のみ）
    if (opts.emitToFeed) {
      emitLoadErrorSummary(this.loadErrors, 'agent', (severity, message) =>
        coreEvents.emitFeedback(severity, message),
      );
      this.rememberReportedModelEffortLoadErrors();
    }
  }

  // 【補足】組み込みエージェントを登録する。statusline-setup や一部のプラグイン提供エージェントは
  // SDK モードでは不要なため skipInSdkMode で除外される（isSkippedInSdkMode）。
  private async loadBuiltInAgents(): Promise<void> {
    await this.registerLocalAgent(
      AgentRegistry.tagSource(GeneralPurposeAgent(this.config), 'built-in'),
    );

    const statuslineSetup = StatusLineSetupAgent(this.config);
    if (!this.isSkippedInSdkMode(statuslineSetup)) {
      await this.registerLocalAgent(
        AgentRegistry.tagSource(statuslineSetup, 'built-in'),
      );
    }

    // Register Plan Mode built-in agents.
    // ExploreAgent MUST be registered before PlanAgent because PlanAgent's toolConfig
    // references ExploreAgent via Agent(explore), requiring it to already be registered.
    // Plan モード用の組み込みエージェントを登録する。
    // PlanAgent の toolConfig は Agent(explore) で ExploreAgent を参照しているため、
    // ExploreAgent は必ず PlanAgent より先に登録しなければならない。
    await this.registerLocalAgent(
      AgentRegistry.tagSource(ExploreAgent(this.config), 'built-in'),
    );
    await this.registerLocalAgent(
      AgentRegistry.tagSource(PlanAgent(this.config), 'built-in'),
    );

    // Agents contributed by the product's builtin plugins are registered as
    // built-ins, so user/project definitions with the same name still win.
    // Definitions are re-read on every load (nothing is cached here); plugin
    // change notifications currently refresh tools/hooks/skills, not agents.
    // 製品の組み込みプラグインが提供するエージェントは built-in として登録されるので、
    // 同名のユーザー/プロジェクト定義がある場合はそちらが優先される。
    // 定義は読み込みのたびに読み直す（ここではキャッシュしない）。プラグインの変更通知は
    // 現状ツール/フック/スキルを更新するだけで、エージェントは更新しない。
    const builtinContributions = this.config.getBuiltinPluginContributions();
    const contributedAgents = builtinContributions?.isReady()
      ? builtinContributions.getAgentDefinitions()
      : [];
    for (const agent of contributedAgents) {
      if (this.isSkippedInSdkMode(agent)) continue;
      await this.registerLocalAgent(
        AgentRegistry.tagSource(agent, 'built-in'),
      );
    }
  }

  private isSkippedInSdkMode(agent: LocalAgentDefinition): boolean {
    return agent.skipInSdkMode === true && isSDKMode();
  }

  private async refreshAgents(): Promise<void> {
    // Snapshot from discoveredList (the full, un-deduplicated list) so that
    // shadowed agents (e.g. personal/foo overridden by project/foo) survive
    // the rebuild. Using `agents` (the deduplicated winner map) would lose them.
    // discoveredList（重複排除前の完全な一覧）からスナップショットを取ることで、
    // 隠れたエージェント（例: project/foo に上書きされた personal/foo）も再構築後に残る。
    // `agents`（重複排除後の勝者だけの Map）を使うとそれらが失われてしまう。
    // 【補足】refreshAgents はファイルを読み直さず、既知の定義を現在のモデル情報で
    // 再検証・再登録するだけの軽量版（モデル変更時に scheduleAgentRefresh から呼ばれる）。
    const nonBuiltInDiscovered = this.discoveredList.filter(
      (agent) => agent.metadata?.source !== 'built-in',
    );

    await this._withBuffer(async () => {
      await this.loadBuiltInAgents();
      await Promise.allSettled(
        nonBuiltInDiscovered.map(async (agent) => {
          await this.registerAgent(agent);
        }),
      );
    });
  }

  /**
   * Runs `fn` with `_target` pointing to a fresh buffer.
   * After `fn` completes, the buffer is atomically swapped into the live
   * instance fields; on error the live state is left untouched.
   *
   * 日本語
   * `_target` を新しいバッファに向けた状態で `fn` を実行する。
   * `fn` が完了したらバッファの内容をライブのインスタンスフィールドへ一括で入れ替える。
   * エラー時はライブの状態に手を付けない。
   *
   * 【補足】`typeof this._target` は「_target フィールドと同じ型」を表す TypeScript の型クエリ。
   * finally で必ず _target を元に戻すので、例外時も書き込み先がバッファのまま残らない。
   */
  private async _withBuffer(
    fn: (buffer: typeof this._target) => Promise<void>,
  ): Promise<void> {
    const buffer: typeof this._target = {
      agents: new Map<string, RegistryAgentDefinition>(),
      allDefinitions: new Map<string, RegistryAgentDefinition>(),
      discoveredList: [],
      loadErrors: [],
    };
    const prevTarget = this._target;
    this._target = buffer; // 二者指向同一个变量，在执行 fn 期间，修改 this._target 会映射到 buffer （両者は同じオブジェクトを指すので、fn 実行中に this._target を変更すると buffer に反映される）
    try {
      await fn(buffer);
      this._applySnapshot(buffer);
    } finally {
      this._target = prevTarget;
    }
  }

  /** Atomically swap buffer contents into live fields. （バッファの内容をライブのフィールドへ一括で入れ替える） */
  // 【補足】フィールドは readonly で再代入できないため、同じ Map/配列インスタンスの中身を
  // 入れ替える。外部（_defaultTarget など）が保持している参照もそのまま有効になる。
  // JavaScript はシングルスレッドで、この同期処理の途中に他の処理が割り込まないので「一括」になる。
  private _applySnapshot(snapshot: typeof this._target): void {
    this.agents.clear();
    for (const [k, v] of snapshot.agents) this.agents.set(k, v);

    this.allDefinitions.clear();
    for (const [k, v] of snapshot.allDefinitions) this.allDefinitions.set(k, v);

    this.discoveredList.length = 0;
    for (const item of snapshot.discoveredList) this.discoveredList.push(item);

    this.loadErrors.length = 0;
    for (const item of snapshot.loadErrors) this.loadErrors.push(item);
  }

  /**
   * Registers an agent definition. If an agent with the same name exists,
   * it will be overwritten, respecting the precedence established by the
   * initialization order.
   *
   * 日本語
   * エージェント定義を登録する。同名のエージェントが既にあれば上書きされ、
   * 初期化（登録）順で決まる優先順位が守られる。
   *
   * 【補足】戻り値 true は実際に呼び出し可能な agents へ登録されたことを示す。
   * 現状は registerLocalAgent への単純な委譲。
   */
  protected async registerAgent<TOutput extends z.ZodTypeAny>(
    definition: AgentDefinition<TOutput>,
  ): Promise<boolean> {
    return this.registerLocalAgent(definition);
  }

  /**
   * Registers a local agent definition synchronously.
   *
   * 日本語
   * ローカルエージェント定義を同期的に登録する。
   *
   * 【注意: 実装との差異】コメントは「同期的（synchronously）」だが、実装は async で、
   * モデル/effort 検証（validateConfiguredModelEffort）を await する非同期処理になっている。
   *
   * 【補足】登録手順:
   * 1. プラグインのマーケットプレイス情報を正規化（source が plugin 以外なら空にする）
   * 2. name/description が無ければスキップ
   * 3. allDefinitions / discoveredList には無効なものも含めて必ず記録
   * 4. settings の overrides で無効化されていればスキップ
   * 5. overrides を適用 → effort から推論設定（reasoning）を解決 → モデル/effort を検証
   * 6. 検証の await 中にモデルが変わった、または同名定義が後から登録された場合は結果を捨てる
   *    （古い結果で上書きしないための競合対策）
   * 7. 検証エラーなら loadErrors に追加して登録しない。問題なければ agents に登録
   */
  protected async registerLocalAgent<TOutput extends z.ZodTypeAny>(
    definition: AgentDefinition<TOutput>,
  ): Promise<boolean> {
    const target = this._target;
    definition.metadata = {
      ...definition.metadata,
      plugin: normalizePluginMarketplaceMetadata(
        definition.metadata?.source === 'plugin'
          ? definition.metadata.plugin
          : undefined,
      ),
    };
    const identity = this.config.getModelRequestIdentity();
    // Basic validation
    // 基本的な検証
    if (!definition.name || !definition.description) {
      runLogger.warn(
        `[AgentRegistry] Skipping invalid agent definition. Missing name or description.`,
      );
      return false;
    }

    target.allDefinitions.set(definition.name, definition);
    target.discoveredList.push(definition);

    const settingsOverrides =
      this.config.getAgentsSettings().overrides?.[definition.name];

    if (!this.isAgentEnabled(definition, settingsOverrides)) {
      if (this.config.getDebugMode()) {
        runLogger.log(
          `[AgentRegistry] Skipping disabled agent '${definition.name}'`,
        );
      }
      return false;
    }

    if (target.agents.has(definition.name) && this.config.getDebugMode()) {
      runLogger.log(`[AgentRegistry] Overriding agent '${definition.name}'`);
    }

    const mergedDefinition = this.applyOverrides(definition, settingsOverrides);
    const resolvedDefinition = this.resolveReasoning(mergedDefinition);
    const modelEffortError =
      await this.validateConfiguredModelEffort(resolvedDefinition);
    if (
      identity !== this.config.getModelRequestIdentity() ||
      target.allDefinitions.get(definition.name) !== definition
    )
      return false;
    if (modelEffortError) {
      const loadError: ConfigLoadError = {
        name: resolvedDefinition.name,
        filePath: resolvedDefinition.metadata?.filePath ?? 'local agent',
        message: `${MODEL_EFFORT_LOAD_ERROR_PREFIX} ${modelEffortError}`,
        configType: 'agent',
        source: resolvedDefinition.metadata?.source ?? 'unknown',
      };
      target.loadErrors.push(loadError);
      runLogger.warn(
        `[AgentRegistry] ${loadError.message} Agent "${resolvedDefinition.name}" was not registered.`,
      );
      return false;
    }

    target.agents.set(resolvedDefinition.name, resolvedDefinition);
    return true;
  }

  // 【補足】エージェントに明示されたモデルと effort の組み合わせが有効かを検証する。
  // 戻り値: 問題なければ undefined、問題があればエラーメッセージ文字列。
  // effort 未指定、モデル未指定または 'inherit' の場合は検証しない。
  // モデル一覧がまだ空（読み込み中）なら判定を保留して undefined を返し、後の refresh で再検証する。
  private async validateConfiguredModelEffort<TOutput extends z.ZodTypeAny>(
    definition: LocalAgentDefinition<TOutput>,
  ): Promise<string | undefined> {
    const configuredModel = definition.modelConfig.model?.trim();
    if (
      definition.effort === undefined ||
      !configuredModel ||
      configuredModel === 'inherit'
    ) {
      return undefined;
    }

    const reasoningEffort =
      definition[RESOLVED_AGENT_REASONING]?.reasoningEffort;
    if (reasoningEffort === undefined) {
      return `could not resolve configured effort for model "${configuredModel}".`;
    }

    const manager = this.config.getModelProviderManager();
    let model: Model | undefined;
    try {
      model = await resolveConfiguredAgentModel(manager, configuredModel);
    } catch (error) {
      if (error instanceof ModelNotFoundError) return error.message;
      throw error;
    }
    if (!model) {
      // Nothing listed yet: the model list is still loading.
      // まだ何も一覧にない: モデル一覧が読み込み中である。
      if ((await manager.listModels()).length === 0) {
        return undefined;
      }
      return `configured model "${configuredModel}" was not found in the current model list.`;
    }

    const effortLabel = formatEffortForError(reasoningEffort);
    const supportedEfforts = model.capabilities.reasoning.supportedEfforts;
    if (supportedEfforts.length === 0) {
      return `configured model "${configuredModel}" does not support configurable reasoning effort.`;
    }
    if (!supportedEfforts.includes(reasoningEffort)) {
      return (
        `configured model "${configuredModel}" does not support effort "${effortLabel}". ` +
        `Supported efforts: ${supportedEfforts.map(formatEffortForError).join(', ')}.`
      );
    }

    return undefined;
  }

  // 【補足】experimental なエージェントは既定で無効。settings の overrides.enabled があればそれが優先。
  private isAgentEnabled<TOutput extends z.ZodTypeAny>(
    definition: AgentDefinition<TOutput>,
    overrides?: AgentOverride,
  ): boolean {
    const isExperimental = definition.experimental === true;
    let isEnabled = !isExperimental;

    if (overrides && overrides.enabled !== undefined) {
      isEnabled = overrides.enabled;
    }

    return isEnabled;
  }

  // 【補足】settings の agents.overrides[エージェント名] を定義に適用した新しいオブジェクトを返す
  // （元の定義は変更しない）。runConfig はマージ、modelConfig は mergeAgentModelConfig でマージ、
  // tools は置き換え、mcpServers は既存の後ろに追加。
  private applyOverrides<TOutput extends z.ZodTypeAny>(
    definition: LocalAgentDefinition<TOutput>,
    overrides?: AgentOverride,
  ): LocalAgentDefinition<TOutput> {
    if (!overrides) {
      return definition;
    }

    const mcpOverrideSpecs: AgentMcpServerSpec[] | undefined =
      overrides.mcpServers
        ? Object.entries(overrides.mcpServers).map(([name, config]) => ({
            [name]: config,
          }))
        : undefined;

    // Preserve getter descriptors (e.g. lazy toolConfig) from the original
    // definition while applying specific overrides as plain value properties.
    // 元の定義が持つ getter ディスクリプタ（例: 遅延評価の toolConfig）を保ったまま、
    // 特定の上書き項目だけを通常の値プロパティとして適用する。
    // 【補足】通常のスプレッド `{...definition}` だと getter が評価されて値に固定されてしまうため、
    // Object.getOwnPropertyDescriptors + Object.defineProperties でプロパティ定義ごとコピーしている。
    const overrideValues: Partial<LocalAgentDefinition<TOutput>> = {
      ...(overrides.runConfig && {
        runConfig: { ...definition.runConfig, ...overrides.runConfig },
      }),
      ...(overrides.modelConfig && {
        modelConfig: mergeAgentModelConfig(
          definition.modelConfig,
          overrides.modelConfig,
        ),
      }),
      ...(overrides.tools && { toolConfig: { tools: overrides.tools } }),
      ...(mcpOverrideSpecs && {
        mcpServers: [...(definition.mcpServers ?? []), ...mcpOverrideSpecs],
      }),
    };

    return Object.defineProperties({} as LocalAgentDefinition<TOutput>, {
      ...Object.getOwnPropertyDescriptors(definition),
      ...Object.getOwnPropertyDescriptors(overrideValues),
    });
  }

  // 【補足】effort（推論強度）と thinkingBudget（思考トークン予算）から推論設定を解決し、
  // RESOLVED_AGENT_REASONING（Symbol キー）として定義に付与する。
  // thinkingBudget が明示されていなければ、解決結果の予算を modelConfig に書き込む。
  private resolveReasoning<TOutput extends z.ZodTypeAny>(
    definition: LocalAgentDefinition<TOutput>,
  ): LocalAgentDefinition<TOutput> {
    const configuredThinkingBudget =
      definition.modelConfig.generateContentConfig?.thinkingConfig
        ?.thinkingBudget;
    const resolvedReasoning = resolveAgentReasoning(
      definition.effort,
      configuredThinkingBudget,
    );
    if (!resolvedReasoning) {
      return definition;
    }

    // Materialize a frontmatter-derived budget only after all configuration
    // sources have been resolved. This keeps main-thread agent model aliases
    // compatible while preserving the source distinction during loading.
    // フロントマター由来の予算は、すべての設定ソースが解決された後でのみ実体化する。
    // これにより、メインスレッドのエージェントのモデルエイリアスとの互換性を保ちつつ、
    // 読み込み中は設定の出どころの区別を維持できる。
    const modelConfig =
      configuredThinkingBudget === undefined
        ? mergeAgentModelConfig(definition.modelConfig, {
            generateContentConfig: {
              thinkingConfig: {
                thinkingBudget: resolvedReasoning.thinkingBudget,
              },
            },
          })
        : definition.modelConfig;

    return Object.defineProperties({} as LocalAgentDefinition<TOutput>, {
      ...Object.getOwnPropertyDescriptors(definition),
      ...Object.getOwnPropertyDescriptors({
        modelConfig,
      }),
      // An enumerable Symbol survives immutable object spreads in execution
      // code but does not leak into JSON or management UI payloads.
      // 列挙可能（enumerable）な Symbol プロパティは、実行コードでのイミュータブルな
      // オブジェクトスプレッドでも引き継がれる一方、JSON や管理 UI のペイロードには漏れない。
      // 【補足】JSON.stringify は Symbol キーを無視するため。
      [RESOLVED_AGENT_REASONING]: {
        value: resolvedReasoning,
        enumerable: true,
        configurable: true,
        writable: true,
      },
    });
  }

  /**
   * Retrieves an agent definition by name.
   *
   * 日本語
   * 名前でエージェント定義を取得する（有効で登録済みのもののみ）。
   */
  getDefinition(name: string): RegistryAgentDefinition | undefined {
    return this.agents.get(name);
  }

  /**
   * Returns all active agent definitions.
   *
   * 日本語
   * 有効なすべてのエージェント定義を返す。
   */
  getAllDefinitions(): RegistryAgentDefinition[] {
    return Array.from(this.agents.values());
  }

  /**
   * Returns `{ name, description }` for every active agent.
   *
   * Satisfies `AttachmentExternalContext.agentRegistry` structurally, so hosts
   * can pass the registry itself instead of re-deriving this projection.
   *
   * 日本語
   * 有効なすべてのエージェントについて `{ name, description }` を返す。
   *
   * `AttachmentExternalContext.agentRegistry` を構造的に満たすので、ホストはこの射影を
   * 自前で作り直さずにレジストリそのものを渡せる。
   *
   * 【補足】TypeScript は構造的型付け（structural typing）なので、implements 宣言が無くても
   * メソッドの形が合えばそのインターフェースとして渡せる（Java の名目的型付けとの違い）。
   * モデルが 'lean' プロンプトバンドルを使う場合は短い説明（descriptionLean）を優先する。
   */
  getAgentListing(modelId?: string): AgentListingEntry[] {
    const bundle = resolvePromptBundleForModel(modelId);
    return this.getAllDefinitions().map(
      ({ name, description, descriptionLean }) => ({
        name,
        description:
          bundle === 'lean' && descriptionLean ? descriptionLean : description,
      }),
    );
  }

  /**
   * Returns a list of all registered agent names.
   *
   * 日本語
   * 登録済み（有効）のすべてのエージェント名の一覧を返す。
   */
  getAllAgentNames(): string[] {
    return Array.from(this.agents.keys());
  }

  /**
   * Returns a list of all discovered agent names, regardless of whether they are enabled.
   *
   * 日本語
   * 有効かどうかに関係なく、発見したすべてのエージェント名の一覧を返す。
   */
  getAllDiscoveredAgentNames(): string[] {
    return Array.from(this.allDefinitions.keys());
  }

  /**
   * Retrieves a discovered agent definition by name.
   *
   * 日本語
   * 名前で発見済みのエージェント定義を取得する（無効なものも含む）。
   */
  getDiscoveredDefinition(name: string): RegistryAgentDefinition | undefined {
    return this.allDefinitions.get(name);
  }

  /**
   * Returns all discovered agent definitions including shadowed duplicates.
   * When multiple sources define an agent with the same name, all versions
   * are returned so callers can display shadowed entries.
   *
   * 日本語
   * 隠れた重複も含め、発見したすべてのエージェント定義を返す。
   * 複数のソースが同名のエージェントを定義している場合、そのすべてのバージョンを返すので、
   * 呼び出し元は隠れた（shadowed）エントリも表示できる。
   */
  getAllDiscoveredDefinitions(): RegistryAgentDefinition[] {
    return [...this.discoveredList];
  }

  /**
   * Tags an agent definition with a source identifier.
   *
   * 日本語
   * エージェント定義にソース識別子（built-in / user / project / plugin / flag など）を付ける。
   *
   * 【補足】引数のオブジェクトを直接変更し、同じオブジェクトを返す（メソッドチェーン用）。
   */
  static tagSource<TOutput extends z.ZodTypeAny>(
    def: AgentDefinition<TOutput>,
    source: AgentSource,
  ): AgentDefinition<TOutput> {
    if (!def.metadata) {
      def.metadata = {};
    }
    def.metadata.source = source;
    return def;
  }

  /**
   * Single entry point for plugin-shipped agents: drops unsafe frontmatter
   * fields, then tags the source. Keeping these two steps in one helper makes
   * "plugin agent" the only place that knows the policy exists.
   *
   * 日本語
   * プラグイン同梱エージェントの唯一の入口: 安全でないフロントマター項目を取り除き、
   * そのうえでソースをタグ付けする。この 2 手順を 1 つのヘルパーにまとめることで、
   * 「プラグインエージェント」だけがこのポリシーの存在を知る場所になる。
   *
   * 【補足】除外される項目は registry/pluginAgentPolicy.ts の stripUnsafePluginFields を参照
   * （サードパーティのプラグインに権限モードやフック等を勝手に設定させないためのセキュリティ対策）。
   */
  static applyPluginAgentPolicy(def: AgentDefinition): void {
    stripUnsafePluginFields(def);
    AgentRegistry.tagSource(def, 'plugin');
  }

  /**
   * Inline-substitute branded plugin root/data variables (and the
   * `${CLAUDE_*}` aliases) in a plugin agent's system prompt so the agent can
   * reference files bundled with its plugin.
   *
   * 日本語
   * プラグインエージェントのシステムプロンプト内で、ブランド付きのプラグインルート/データ変数
   * （および `${CLAUDE_*}` エイリアス）をその場で置換する。これによりエージェントは
   * プラグインに同梱されたファイルを参照できる。
   */
  static applyPluginAgentContentSubstitution(
    def: AgentDefinition,
    pluginRoot: string,
    pluginId: string,
  ): void {
    const systemPrompt = def.promptConfig?.systemPrompt;
    if (!systemPrompt || !pluginRoot) return;
    def.promptConfig.systemPrompt = substitutePluginVariables(systemPrompt, {
      path: pluginRoot,
      pluginId,
    });
  }

  /**
   * Register agent definitions received from the SDK via the initialize
   * control_request. Tagged source='flag' (same as --agents CLI flag).
   *
   * Uses incremental registration (not _withBuffer) which is safe because
   * this runs during handleInitialize before any query/turn starts.
   * Per-agent try/catch isolates failures. Emits AgentsRefreshed after
   * successful registrations to trigger AgentTool description refresh.
   *
   * 日本語
   * SDK から initialize の control_request で受け取ったエージェント定義を登録する。
   * ソースは 'flag'（CLI の --agents と同じ）としてタグ付けする。
   *
   * 増分登録（_withBuffer を使わない）を行うが、これは何らかのクエリ/ターンが始まる前の
   * handleInitialize 中に実行されるため安全である。
   * エージェントごとの try/catch で失敗を分離する。登録に成功したものがあれば
   * AgentsRefreshed を発行し、AgentTool の説明文の更新を促す。
   *
   * 【補足】呼び出し元: packages/harness/cli/src/thread-manager/thread-session/host/sessionHostAgents.ts。
   * 戻り値は登録できた名前の一覧と、失敗した名前と理由の一覧。
   */
  async registerSdkAgents(defs: AgentDefinition[]): Promise<{
    registered: string[];
    failed: Array<{ name?: string; error: string }>;
  }> {
    const registered: string[] = [];
    const failed: Array<{ name?: string; error: string }> = [];

    for (const def of defs) {
      try {
        AgentRegistry.tagSource(def, 'flag');
        const didRegister = await this.registerAgent(def);
        // Record only after registration completes without throwing. A false
        // result can still be a discovered definition (disabled or awaiting a
        // compatible model), which must survive reload for later revalidation.
        // 登録処理が例外なく完了した後でのみ記録する。結果が false でも、それは発見済みの定義
        // （無効化されている、または互換モデル待ち）である可能性があり、後で再検証できるよう
        // reload 後も残す必要がある。
        if (def.name && def.description) {
          this.sdkInjectedAgents.push(def);
        }
        if (didRegister) {
          registered.push(def.name);
        } else {
          const loadError = [...this.loadErrors]
            .reverse()
            .find((error) => error.name === def.name);
          failed.push({
            name: def.name,
            error: loadError?.message ?? 'Agent was not registered.',
          });
        }
      } catch (e) {
        failed.push({
          name: def.name,
          error: e instanceof Error ? e.message : String(e),
        });
      }
    }

    if (registered.length > 0) {
      coreEvents.emitAgentsRefreshed(this.config.getSessionId());
    }

    if (this.config.getDebugMode()) {
      runLogger.log(
        `[AgentRegistry] SDK agents: registered=[${registered.join(', ')}]` +
          (failed.length > 0
            ? ` failed=[${failed.map((f) => f.name ?? '?').join(', ')}]`
            : ''),
      );
    }

    return { registered, failed };
  }
}
