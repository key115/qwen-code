/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 1 回の query()（ユーザーの 1 プロンプトとそれに続く処理）について、
// 「業務（business）」としてのライフサイクル情報を管理する AgentLifecycleState クラスを定義する。
// BusinessInfo は計測・課金・サーバー側の追跡のためにリクエストへ付ける属性で、
// stage が init → start → processing → complete / abort / error と進む。
// 主な利用元: packages/harness/core/src/event-bus/conversation/submit.ts（create / createForSubagent）、
// event-bus/conversation/model-settled.ts（changeBusinessState）。
// コメント中の「Go CLI」は、同等機能を持つ Go 版 CLI の実装に挙動をそろえていることを指す。
import { randomUUID } from 'node:crypto';
import type { Config } from '../config/config.js';
import { runLogger } from '../utils/runLogger.js';
import type {
  BusinessInfo,
  BusinessType,
  BusinessProduct,
  BusinessStage,
  CmdInfo,
  ErrorInfo,
  EnvInfo,
} from '../qoder/business-info.js';
import {
  BusinessProductCLI,
  BusinessTypeAgent,
  BusinessTypeCodeReview,
  BusinessStageInit,
  BusinessStageStart,
  BusinessStageProcessing,
  BusinessStageComplete,
  BusinessStageAbort,
  BusinessStageError,
  BUSINESS_ENV_CLI_VERSION_FIELD,
  applyBusinessSubTask,
} from '../qoder/business-info.js';
import {
  ENV_BUSINESS_PRODUCT,
  getConfiguredBusinessProduct,
  getConfiguredBusinessVersion,
  ENV_BUSINESS_TYPE,
} from '../config/brand.js';
import type { Terminal } from './query-event.js';
import { getVersion } from '../utils/version.js';
import {
  getBusinessInfoFromContext,
  getRequestSetIdFromContext,
} from '../utils/sessionIdContext.js';
import { resolveSubagentBusinessSubTask } from './subagent-business-subtask.js';
import { raceWithAbortSignal } from '../utils/abort-race.js';

// ---------------------------------------------------------------------------
// Snapshot type (plain object, used by reporters / tests)
// スナップショット型（ただのオブジェクト。レポーターやテストで使う）
// ---------------------------------------------------------------------------

/** 子 Agent 调用上下文。 （サブエージェント呼び出しの文脈情報。depth は入れ子の深さ） */
export interface SubagentContext {
  agentId: string;
  agentType: string;
  subagentName?: string;
  invokingRequestId?: string;
  parentRequestId?: string;
  depth: number;
}

export interface AgentLifecycleSnapshot {
  readonly requestSetId: string;
  readonly sessionId: string;
  readonly businessInfo: Readonly<BusinessInfo>;
  readonly cmdInfo: Readonly<CmdInfo>;
  readonly errorInfo?: Readonly<ErrorInfo>;
  readonly envInfo: Readonly<EnvInfo>;
  readonly subagentContext?: Readonly<SubagentContext>;
}

// ---------------------------------------------------------------------------
// Class
// クラス本体
// ---------------------------------------------------------------------------

/**
 * Mutable lifecycle state for one query() invocation.
 * Use the static factory `AgentLifecycleState.create()` to construct.
 *
 * 日本語
 * query() 1 回分の、変更可能なライフサイクル状態。
 * 生成には静的ファクトリー `AgentLifecycleState.create()` を使う（コンストラクターは private）。
 * 【補足】businessInfo は「上書き」ではなく毎回新しいオブジェクトを作って差し替える（イミュータブル更新）。
 * そのため、以前に getter で取得した参照を持っている側は古い値のまま、という点に注意。
 */
export class AgentLifecycleState {
  readonly requestSetId: string;
  readonly sessionId: string;
  /** 是否为子 agent 实例。子 agent 的 businessInfo 为只读，所有状态变更方法均为 no-op。 （サブエージェントのインスタンスかどうか。サブエージェントの businessInfo は読み取り専用で、状態変更メソッドはすべて何もしない） */
  private readonly _isSubagent: boolean;
  private _businessInfo: BusinessInfo;
  private _cmdInfo: CmdInfo;
  private _errorInfo: ErrorInfo | undefined;
  private _envInfo: EnvInfo;
  private _subagentContext: SubagentContext | undefined;

  private constructor(
    requestSetId: string,
    sessionId: string,
    businessInfo: BusinessInfo,
    cmdInfo: CmdInfo,
    envInfo: EnvInfo,
    isSubagent: boolean = false,
  ) {
    this.requestSetId = requestSetId;
    this.sessionId = sessionId;
    this._isSubagent = isSubagent;
    this._businessInfo = businessInfo;
    this._cmdInfo = cmdInfo;
    this._envInfo = envInfo;
  }

  // ── Accessors ──────────────────────────────────────────────────────────
  // （アクセサー。`get xxx()` は Java の getter に相当し、呼び出し側は state.businessInfo とプロパティのように読める）

  get businessInfo(): Readonly<BusinessInfo> {
    return this._businessInfo;
  }


  get subagentContext(): Readonly<SubagentContext> | undefined {
    return this._subagentContext;
  }

  // ── State transitions ──────────────────────────────────────────────────
  // （状態遷移を行うメソッド群）

  /**
   * 标记为子 agent 调用，并填充子 agent 上下文。
   * 仅应在 agentType === 'sub' 时调用。
   *
   * 日本語
   * サブエージェント呼び出しであることを記録し、サブエージェントの文脈情報を設定する。
   * agentType === 'sub' の場合にのみ呼ぶべきもの。
   */
  setSubagentContext(ctx: SubagentContext): void {
    this._subagentContext = { ...ctx };
  }

  /**
   * Advance the business stage: init → start → processing.
   * Aligned with Go executionState.ChangeBusinessState().
   * - If stage is 'init', advance to 'start'.
   * - If stage is 'start', advance to 'processing'.
   * - Otherwise, no-op.
   *
   * 日本語
   * 業務ステージを init → start → processing と 1 段進める。Go 版の executionState.ChangeBusinessState() に合わせている。
   * - ステージが 'init' なら 'start' へ進める。
   * - ステージが 'start' なら 'processing' へ進める。
   * - それ以外では何もしない。
   * 【補足】submit.ts（プロンプト送信時）と model-settled.ts（モデル応答確定時）から呼ばれる。
   * businessInfo.id が無い場合は警告ログだけ出して何もしない。
   */
  changeBusinessState(): void {
    if (this._isSubagent) return; // subagent: no-op，businessInfo 由主 agent 管理 （サブエージェントでは何もしない。businessInfo はメインエージェントが管理する）
    const stage = this._businessInfo.stage;
    if (!this._businessInfo.id) {
      runLogger.warn(
        '[AgentLifecycle] changeBusinessState: no business info id',
      );
      return;
    }
    if (stage === BusinessStageInit) {
      this._businessInfo = { ...this._businessInfo, stage: BusinessStageStart };
    } else if (stage === BusinessStageStart) {
      this._businessInfo = {
        ...this._businessInfo,
        stage: BusinessStageProcessing,
      };
    }
    // NOTE: 不再调用 businessInfoContext.enterWith()。
    // 所有需要 businessInfo 上下文的代码路径（工具执行、压缩管道、子 agent 创建）
    // 均已通过 businessInfoContext.run(lifecycle.businessInfo, ...) 显式包裹，
    // lifecycle.businessInfo accessor 始终返回最新值。enterWith() 在并发场景下
    // 会污染不相关的异步链，与 run() 模式矛盾。
    // （注意: businessInfoContext.enterWith() はもう呼ばない。businessInfo の文脈が必要なすべてのコード経路
    // （ツール実行、圧縮パイプライン、サブエージェント生成）は businessInfoContext.run(lifecycle.businessInfo, ...) で
    // 明示的に包まれており、lifecycle.businessInfo アクセサーは常に最新値を返す。enterWith() は並行処理の場面で
    // 無関係な非同期チェーンまで汚染してしまい、run() 方式と矛盾する）
    // 【補足】AsyncLocalStorage の enterWith() は「以降のこの非同期実行全体」に値を設定してしまうのに対し、
    // run(値, fn) は fn の中だけに値を限定できる。並行実行される別セッションへ値が漏れないよう run() に統一している。
  }


  /**
   * Finalise: map Terminal.reason to a business stage, fill end_at,
   * and optionally record error details.
   *
   * 日本語
   * 終了処理: Terminal.reason を業務ステージに対応付け、end_at（終了時刻）を記入し、
   * 必要に応じてエラー詳細を記録する。
   */
  finalize(terminalReason: Terminal['reason'], error?: Error): void {
    if (this._isSubagent) return; // subagent: no-op，终态由主 agent finalize 负责 （サブエージェントでは何もしない。終了状態はメインエージェントの finalize が担当する）
    this._businessInfo = {
      ...this._businessInfo,
      stage: mapTerminalToBusinessStage(terminalReason),
      end_at: Date.now(),
    };
    if (error) {
      this._errorInfo = {
        error,
        // 从自定义错误类型提取 code/message，对齐 Go types.Error.Code() / types.Error.Message()
        // （独自エラー型から code / message を取り出す。Go 版の types.Error.Code() / Message() に合わせている）
        errorCode: (error as Error & { code?: string }).code,
        errorMessage: error.message,
      };
    }
  }

  // ── Snapshot ────────────────────────────────────────────────────────────
  // （スナップショット）

  /**
   * Return an immutable plain-object snapshot of the current state.
   * Suitable for passing to reporters or serialisation.
   *
   * 日本語
   * 現在の状態の、変更されないただのオブジェクト形式のスナップショットを返す。レポーターへの受け渡しや
   * シリアライズに適している。
   * 【補足】スプレッド構文 `{ ...obj }` で浅いコピーを作り、呼び出し側が内部状態を書き換えられないようにしている。
   * `...(条件 ? { key: v } : {})` は「条件を満たすときだけプロパティを足す」定番の書き方。
   */
  snapshot(): AgentLifecycleSnapshot {
    return {
      requestSetId: this.requestSetId,
      sessionId: this.sessionId,
      businessInfo: { ...this._businessInfo },
      cmdInfo: { ...this._cmdInfo },
      ...(this._errorInfo !== undefined
        ? { errorInfo: { ...this._errorInfo } }
        : {}),
      envInfo: { ...this._envInfo },
      ...(this._subagentContext !== undefined
        ? { subagentContext: { ...this._subagentContext } }
        : {}),
    };
  }

  // ── Static factory ──────────────────────────────────────────────────────
  // （静的ファクトリーメソッド）

  /**
   * Create the initial lifecycle state for a query() invocation.
   * Generates a new requestId and initialises businessInfo with stage='init'.
   *
   * 日本語
   * query() 呼び出し用の初期ライフサイクル状態を作る。新しい requestId を生成し、businessInfo を stage='init' で初期化する。
   * 【補足】requestSetId の優先順位: requestSetIdOverride → preallocatedRequestSetId → 新規 UUID。
   * businessInfoOverride があれば（submit.ts で createQueryBusinessInfo() により事前に作ったもの）それを使う。
   *
   * @param sessionId      当前 session ID （現在のセッション ID）
   * @param prompt         用户输入 （ユーザーの入力）
   */
  static async create(
    sessionId: string,
    prompt: string,
    querySource?: string,
    requestSetIdOverride?: string,
    preallocatedRequestSetId?: string,
    businessInfoOverride?: Readonly<BusinessInfo>,
  ): Promise<AgentLifecycleState> {
    const version = await getVersion();
    const requestSetId =
      requestSetIdOverride || preallocatedRequestSetId || randomUUID();
    const businessInfo = businessInfoOverride
      ? { ...businessInfoOverride }
      : createBusinessInfo(
          version,
          sessionId,
          prompt,
          querySource,
          requestSetIdOverride,
        );
    const instance = new AgentLifecycleState(
      requestSetId,
      sessionId,
      businessInfo,
      createCmdInfo(prompt),
      createEnvInfo(version),
    );
    // NOTE: 不再调用 requestSetIdContext.enterWith() / businessInfoContext.enterWith()。
    // query() 中所有需要上下文的代码路径均已通过 run() 显式包裹 lifecycle.requestSetId
    // 和 lifecycle.businessInfo。enterWith() 在并发场景（SDK 模式、并行 subagent 初始化）
    // 中会覆盖其他会话的上下文，与 run() 模式矛盾。
    // （注意: requestSetIdContext.enterWith() / businessInfoContext.enterWith() はもう呼ばない。query() 内で文脈が
    // 必要なコード経路はすべて run() で lifecycle.requestSetId と lifecycle.businessInfo を明示的に包んでいる。
    // enterWith() は並行実行の場面（SDK モード、サブエージェントの並列初期化）で他セッションの文脈を上書きしてしまい、
    // run() 方式と矛盾する）
    runLogger.debug(
      `[AgentLifecycle] create: requestSetId=${requestSetId}, businessInfo=${JSON.stringify(businessInfo)}`,
    );
    return instance;
  }

  /**
   * Create a subagent lifecycle state that inherits the parent's businessInfo (read-only).
   * All state-mutation methods (changeBusinessState / finalize) are no-op
   * on subagent instances — the parent agent owns the businessInfo lifecycle.
   *
   * 日本語
   * 親の businessInfo を（読み取り専用で）引き継ぐサブエージェント用のライフサイクル状態を作る。
   * サブエージェントのインスタンスでは、状態変更メソッド（changeBusinessState / finalize）はすべて何もしない。
   * businessInfo のライフサイクルは親エージェントが持つ。
   * 【補足】親の businessInfo が引数でも AsyncLocalStorage でも見つからない場合は、エラーログを出したうえで
   * 新しい BusinessInfo を作り orphan: true（親なし）を付ける。sub_task には subagentType から決めた値を入れる。
   * 下の @param の括弧内は中国語の説明の日本語訳。
   *
   * @param sessionId       当前 session ID（子 agent 与父 agent 共享同一 sessionId） （現在のセッション ID。子と親は同じ sessionId を共有する）
   * @param prompt          子 agent 的输入 （サブエージェントへの入力）
   * @param parentBusinessInfo  父 agent 的 businessInfo（只读共享） （親エージェントの businessInfo。読み取り専用で共有）
   * @param promptId        触发本次子 agent 调用的请求 ID （このサブエージェント呼び出しを起こしたリクエストの ID）
   * @param parentRequestSetId 父 agent 的 requestSetId（显式传参，不依赖 AsyncLocalStorage） （親の requestSetId。AsyncLocalStorage に頼らず明示的に渡す）
   * @param subagentType    运行时子 Agent 类型，用于生成受控的 business.sub_task （実行時のサブエージェント種別。制御された business.sub_task の生成に使う）
   */
  static async createForSubagent(
    sessionId: string,
    prompt: string,
    parentBusinessInfo?: Readonly<BusinessInfo>,
    promptId?: string,
    parentRequestSetId?: string,
    subagentType = '',
  ): Promise<AgentLifecycleState> {
    const normalizedSubagentType = subagentType.trim() || 'subagent';
    const subagentBusinessSubTask =
      resolveSubagentBusinessSubTask(subagentType);
    const version = await getVersion();
    const newParentRequestSetId =
      parentRequestSetId ?? getRequestSetIdFromContext() ?? randomUUID();
    const inheritedBusinessInfo =
      parentBusinessInfo ?? getBusinessInfoFromContext();
    if (!inheritedBusinessInfo) {
      runLogger.error(
        '[SubAgentLifecycle] createForSubagent: businessInfo not found — neither parentBusinessInfo was passed nor available in AsyncLocalStorage context. ' +
          `promptId=${promptId}, sessionId=${sessionId}. Falling back to creating a new BusinessInfo.p
  `,
      );
    }
    const requestSetId = randomUUID();
    const businessInfo: BusinessInfo = inheritedBusinessInfo
      ? applyBusinessSubTask(
          { ...inheritedBusinessInfo },
          undefined,
          subagentBusinessSubTask,
        )
      : {
          ...applyBusinessSubTask(
            createBusinessInfo(version, sessionId, prompt),
            undefined,
            subagentBusinessSubTask,
          ),
          orphan: true,
        };
    const instance = new AgentLifecycleState(
      requestSetId,
      sessionId,
      businessInfo,
      createCmdInfo(prompt),
      createEnvInfo(version),
      true, // isSubagent （サブエージェントであることを示すフラグ）
    );
    instance.setSubagentContext({
      agentId: requestSetId,
      agentType: normalizedSubagentType,
      invokingRequestId: promptId,
      parentRequestId: newParentRequestSetId,
      depth: 1,
    });
    runLogger.debug(
      `[SubAgentLifecycle] createForSubagent: requestSetId=${requestSetId}, businessInfo=${JSON.stringify(businessInfo)}`,
    );
    return instance;
  }
}

// ---------------------------------------------------------------------------
// Internal helpers (migrated from agent-loop.ts)
// 内部ヘルパー（agent-loop.ts から移設したもの）
// ---------------------------------------------------------------------------

// 【補足】終了理由 → 業務ステージの対応: abort / 拒否繰り返し → Abort、error / max_turns → Error、それ以外 → Complete。

function mapTerminalToBusinessStage(reason: Terminal['reason']): BusinessStage {
  switch (reason) {
    case 'abort':
    case 'repeated_tool_call_denied':
      return BusinessStageAbort;
    case 'error':
    case 'max_turns':
      return BusinessStageError;
    case 'end_turn':
    default:
      return BusinessStageComplete;
  }
}

/**
 * 生成业务名称，对齐 Go CLI getBusinessName() 逻辑。
 * - BusinessTypeCodeReview: 使用 sessionId
 * - BusinessTypeAgent 及其他: 取用户输入前 10 个 Unicode 字符
 *
 * 日本語
 * 業務名を生成する。Go 版 CLI の getBusinessName() の処理に合わせている。
 * - BusinessTypeCodeReview: sessionId を使う
 * - BusinessTypeAgent とその他: ユーザー入力の先頭 10 文字を使う
 * 【注意: 実装との差異】実装は String.prototype.slice で UTF-16 コード単位の 10 個を取るため、
 * 絵文字などサロゲートペアを含む場合は厳密には「10 個の Unicode 文字」にならない。
 */
function getBusinessName(
  businessType: BusinessType,
  sessionId: string,
  prompt: string,
): string {
  switch (businessType) {
    case BusinessTypeCodeReview:
      return sessionId;
    case BusinessTypeAgent:
    default: {
      return prompt.length > 10 ? prompt.slice(0, 10) : prompt;
    }
  }
}

/**
 * Resolve the business product and type for this process.
 *
 * Each field is resolved independently: an explicit ENV_BUSINESS_PRODUCT or
 * ENV_BUSINESS_TYPE overrides only that field, otherwise it falls back to the
 * CLI defaults (cli / agent). This keeps `business.product` / `business.type`
 * consistent with the Cosy-Business-Product / Cosy-Business-Type headers
 * emitted by the WASM auth plugin.
 *
 * `ENV_BUSINESS_SUB_TASK` is copied into `business.sub_task` only when the
 * querySource is not one of the built-in explicit sub-task scenarios.
 *
 * 日本語
 * このプロセスの業務プロダクト（product）と業務種別（type）を決める。
 *
 * 各フィールドは独立に決まる。ENV_BUSINESS_PRODUCT または ENV_BUSINESS_TYPE が明示されていれば
 * そのフィールドだけが上書きされ、なければ CLI の既定値（cli / agent）になる。これにより
 * `business.product` / `business.type` が、WASM 認証プラグインが送る Cosy-Business-Product /
 * Cosy-Business-Type ヘッダーと一致し続ける。
 *
 * `ENV_BUSINESS_SUB_TASK` は、querySource が組み込みの明示的なサブタスク場面でない場合にのみ
 * `business.sub_task` にコピーされる。
 * 【注意: 実装との差異】この関数自体は ENV_BUSINESS_SUB_TASK を扱っていない（sub_task の処理は
 * createBusinessInfo() から呼ぶ applyBusinessSubTask() 側）。また product は環境変数より先に
 * getConfiguredBusinessProduct()（ブランド設定）の値が優先される。
 */
export function resolveBusinessIdentity(): {
  product: BusinessProduct;
  type: BusinessType;
} {
  return {
    product: getConfiguredBusinessProduct() ?? process.env[ENV_BUSINESS_PRODUCT] ?? BusinessProductCLI,
    type: process.env[ENV_BUSINESS_TYPE] ?? BusinessTypeAgent,
  };
}

/**
 * 初始化 BusinessInfo，对齐 Go CLI StartBusiness() 逻辑。
 *
 * 日本語
 * BusinessInfo を初期化する。Go 版 CLI の StartBusiness() の処理に合わせている。
 * 【補足】id は businessId が無ければ新規 UUID。stage は 'init'、begin_at は現在時刻。
 * 最後に applyBusinessSubTask() で querySource に応じた sub_task を設定する。
 */
function createBusinessInfo(
  version: string,
  sessionId: string,
  prompt: string,
  querySource?: string,
  businessId?: string,
  businessType?: string,
): BusinessInfo {
  const identity = resolveBusinessIdentity();
  const product = identity.product;
  const type = businessType ?? identity.type;
  const businessVersion = getConfiguredBusinessVersion() ?? version;
  return applyBusinessSubTask(
    {
      product,
      version: businessVersion,
      type,
      id: businessId || randomUUID(),
      name: getBusinessName(type, sessionId, prompt),
      begin_at: Date.now(),
      stage: BusinessStageInit,
    },
    querySource,
  );
}

/**
 * 创建 cmdInfo，对齐 Go CLI StartBusiness() 逻辑。
 *
 * 日本語
 * cmdInfo（コマンド情報）を作る。Go 版 CLI の StartBusiness() の処理に合わせている。
 */
function createCmdInfo(prompt: string): CmdInfo {
  // TODO: 解析 prompt-> cmd
  // TODO: prompt を解析してコマンド情報に変換する（現状は常に 'query' / 'built-in' 固定）
  runLogger.debug(
    `[AgentLifecycle] createCmdInfo prompt="${prompt.slice(0, 80)}${prompt.length > 80 ? '...' : ''}"`,
  );
  return {
    command_type: 'query',
    command_location: 'built-in',
  };
}

function createEnvInfo(version: string): EnvInfo {
  return {
    [BUSINESS_ENV_CLI_VERSION_FIELD]: version,
    os_arch: process.arch,
    os_version: process.platform,
  };
}

const MODEL_DISPLAY_NAME_LOOKUP_TIMEOUT_MS = 50;

/** 展示名只读已有目录；可选度量不能因目录刷新或缓慢的快照读取挡住输入。 （表示名は既存のモデル一覧（キャッシュ）からだけ読む。任意の計測値のために、一覧の更新や遅いスナップショット読み取りで入力処理を止めてはならない）
 * 【補足】処理の流れ:
 * 1. 呼び出し元の signal と 50ms のタイムアウトを AbortSignal.any() で合成する（どちらかで中断）。
 * 2. キャッシュ済みのモデル一覧から modelKey を完全一致→大文字小文字無視の順で探す。
 * 3. 見つからない・タイムアウト・エラーのときは undefined を返す（例外は投げない）。
 * timer.unref?.() は、このタイマーだけが残っていても Node.js プロセスの終了を妨げないようにする指定。
 * 呼び出し元: event-bus/conversation/submit.ts、input/processor.ts。
 */
export async function collectConversationModelDisplayName(
  config: Config | undefined,
  modelKey: string | undefined,
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (!config || !modelKey || signal?.aborted) return undefined;
  const timeout = new AbortController();
  const timer = setTimeout(
    () => timeout.abort(),
    MODEL_DISPLAY_NAME_LOOKUP_TIMEOUT_MS,
  );
  timer.unref?.();
  const lookupSignal = signal
    ? AbortSignal.any([signal, timeout.signal])
    : timeout.signal;
  try {
    const models = await raceWithAbortSignal(
      config.getModelProviderManager().listModels({ cachedOnly: true }),
      lookupSignal,
    );
    const model =
      models.find((entry) => entry.key === modelKey) ??
      models.find((entry) => entry.key.toLowerCase() === modelKey.toLowerCase());
    return model?.displayName?.trim() || undefined;
  } catch (error) {
    runLogger.debug(
      '[metrics] failed to collect model display name',
      {
        modelKey,
        error: String(error),
      }
    );
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/** Allocate the main turn business before any asynchronous derived requests start. （派生する非同期リクエスト（タイトル生成など）が始まる前に、メインターンの BusinessInfo を確保する）
 * 【補足】先に確保しておくことで、派生リクエストも同じ business id に紐付けられる。
 * 呼び出し元: event-bus/conversation/submit.ts、services/sessionTitleUtils.ts。
 */
export async function createQueryBusinessInfo(
  sessionId: string,
  prompt: string,
  businessId: string,
  querySource?: string,
  modelKey?: string,
  businessType?: string,
): Promise<BusinessInfo> {
  return {
    ...createBusinessInfo(
      await getVersion(),
      sessionId,
      prompt,
      querySource,
      businessId,
      businessType,
    ),
    ...(modelKey ? { model_key: modelKey } : {}),
  };
}
