/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SettingsService } from '@qwen-code/resource';

import { runLogger } from '../../utils/runLogger.js';
import {
  ModelNotAvailableError,
  ModelNotFoundError,
} from '../../utils/httpErrors.js';
import { FatalAuthenticationError } from '../../utils/errors.js';

import type { Model } from '../model/model.js';
import type { ModelConfig } from '../model/model.js';
import type { ModelListOptions } from '../model/modelResolver.js';
import type { ModelProvider } from '../modelProvider.js';
import type {
  ModelSelection,
  ModelSelectResult,
} from '../model/modelSelection.js';
import type {
  ModelSelectContext,
  CompactModelSelectContext,
} from '../model/modelSelectContext.js';
import type { ModelStreamRequest } from '../modelStreamRequest.js';
import type { ModelStreamResponse } from '../modelStreamResponse.js';
import {
  assertModelConfigSupported,
  mergeModelConfig,
  resolveSelectedModelConfig,
} from '../model/modelConfig.js';
import { SessionModelSelector } from './sessionModelSelector.js';
import type {
  ModelSelectionPolicy,
  PrepareModelSelection,
  ReadAgentSelectionDefaults,
} from '../model/modelSelector.js';
import { MainModelAnchor } from './mainModelAnchor.js';
import { CustomModelProvider } from './customModelProvider.js';
import { CustomClientImpl } from '../../client/customClientImpl.js';
import type { ModelTransportManager } from '../transport/modelTransportManager.js';
import { resolveModelName } from '../model/resolveModelName.js';
import {
  createCustomModelProviders,
  loadProjectCustomProviderConfigs,
} from './customModelProviderFactory.js';

// 【補足】このファイルの役割: セッション内のすべての ModelProvider（Qoder 公式・アカウント型・ユーザー定義のカスタム・
// プロジェクト定義のカスタム）を束ね、1 つの ModelProvider として振る舞う「複合（composite）プロバイダー」。
// - 生成元: config/config.ts（セッションの Config 初期化時に new ModelProviderManager）。
// - 推論・設定読み書きは Model.source（＝所属 providerId）で子プロバイダーに振り分ける。
// - モデル選択は sessionModelSelector.ts に委譲し、その中から selectBase() が呼ばれて実際の子プロバイダーを選ぶ。
// - 主モデル（メイン会話のモデル）の状態は mainModelAnchor.ts の MainModelAnchor が保持する。
// - start / stop / refresh（設定変更によるプロバイダー差し替え）を runLifecycle で直列化し、競合を防ぐ。
// Java で例えると、複数の Strategy 実装を持つ Composite + Facade パターンに近い。

export interface CreateModelProviderManagerOptions {
  readAgentSelectionDefaults?: ReadAgentSelectionDefaults;
  /** 沿用会话身份校验，selector 不持有完整 Config。 */
  // （上の中国語コメントの訳）セッションの同一性チェックを流用する。selector は Config 全体を保持しない。
  // 【補足】選択処理の開始時にガードを作り、終了時に戻り値の関数で解除する仕組み【推測】（sessionModelSelector.ts 参照）。
  createSelectionRequestGuard?: (signal?: AbortSignal) => () => void;
  /**
   * 会话级 provider（product 贡献 + user scope settings 解析的 custom）：
   * 装配方以工厂为每个会话新建一组实例，生命周期随本 manager 启停。
   * user 表示配置来源，不表示进程级单例；借用的 framework 资源不随之释放。
   *
   * 日本語（上の中国語コメントの訳）
   * セッション単位の provider（製品側が提供するもの + ユーザースコープ settings から解析したカスタム）。
   * 組み立て側がファクトリーでセッションごとに新しいインスタンス群を作り、ライフサイクルはこの manager の起動/停止に従う。
   * user は「設定の出どころ」を表すだけで、プロセス全体のシングルトンという意味ではない。借りているフレームワーク資源は一緒に解放しない。
   */
  userProviders: readonly ModelProvider[];
  /** 项目级 provider 的传输依赖；实例由 manager 在构造期创建。 */
  // （上の中国語コメントの訳）プロジェクトレベル provider の通信層依存。インスタンスは manager がコンストラクタで作る。
  modelTransportManager: ModelTransportManager;
  /** 会话 cwd：仅作锚点构造材料透传，供其求解项目级 settings。 */
  // （上の中国語コメントの訳）セッションの cwd。アンカーの構築材料として渡すだけで、プロジェクトレベル settings の解決に使われる。
  projectPath?: string;
  /** 进程级 settings 服务：供锚点与 Custom Provider 的偏好存储使用。 */
  // （上の中国語コメントの訳）プロセス全体の settings サービス。アンカーとカスタムプロバイダーの設定ストアが使う。
  settingsService: SettingsService;
  /** 偏好写入后回调，携带该模型写入前后的完整偏好；会话装配方据此转发变更事件。 */
  // （上の中国語コメントの訳）設定書き込み後のコールバック。そのモデルの書き込み前後の完全な設定を渡す。
  // セッションの組み立て側はこれを使って変更イベントを転送する。
  onModelConfigChange?: (
    model: Model,
    next: ModelConfig | undefined,
    previous: ModelConfig | undefined,
  ) => void;
}

/**
 * 组合 Provider，把推理任务按 ModelStreamRequest 派发给自管理的子 Provider。
 * 偏好读写按完整 Model 路由，写入前按模型能力校验。
 *
 * 日本語（上の中国語コメントの訳）
 * 複合 Provider。推論タスクを ModelStreamRequest に基づいて、自身が管理する子 Provider に振り分ける。
 * 設定の読み書きは Model 全体で振り分け先を決め、書き込み前にモデルの能力に照らして検証する。
 */
export class ModelProviderManager implements ModelProvider {
  readonly providerId = 'composite';
  private readonly selector: SessionModelSelector;

  /** 会话级 provider：随会话工厂创建，由 manager 启停。 */
  // （上の中国語コメントの訳）セッション単位の provider。セッションのファクトリーで作られ、manager が起動/停止する。
  private userProviders: readonly ModelProvider[];
  /** 项目级 provider：随 manager 启停，显式刷新时替换。 */
  // （上の中国語コメントの訳）プロジェクトレベルの provider。manager と一緒に起動/停止し、明示的なリフレッシュ時に差し替える。
  private localProviders: readonly ModelProvider[];
  /** 路由视图：外部贡献与内部实例按覆盖规则合并。 */
  // （上の中国語コメントの訳）振り分け用のビュー（providerId → provider）。外部提供分と内部インスタンスを上書き規則に従ってマージしたもの。
  private providers: Map<string, ModelProvider>;
  /** 主模型锚点：状态与锚定策略内聚在独立实例，manager 只转发。 */
  // （上の中国語コメントの訳）主モデルのアンカー。状態と固定の方針は独立したインスタンスにまとめ、manager は転送するだけ。
  private readonly mainModelAnchor: MainModelAnchor;
  // 【補足】主モデルやそのコンテキスト窓サイズが変わるたびに増える版番号。コンテキスト使用率の表示側が
  // 「再計算が必要か」を判断するのに使う【推測】。
  private contextUsageSelectionRevision = 0;
  /** 幂等门闩：start() 只执行一次生命周期装载。 */
  // （上の中国語コメントの訳）冪等のためのフラグ（ラッチ）。start() のライフサイクル読み込みは 1 回しか実行しない。
  private started = false;
  /** 启停按调用顺序串行，失败不阻塞下一次操作。 */
  // （上の中国語コメントの訳）起動/停止は呼び出し順に直列実行する。失敗しても次の操作はブロックしない。
  // 【補足】Promise をつないだ簡易的な直列キュー。Java の単一スレッド Executor に近い役割。
  private lifecycle: Promise<void> = Promise.resolve();
  private pendingLifecycle?: {
    operation: 'start' | 'stop' | 'refresh';
    promise: Promise<void>;
  };
  private readonly onModelConfigChange: CreateModelProviderManagerOptions['onModelConfigChange'];
  private modelAccessCheck?: (model: Model, signal?: AbortSignal) => Promise<void>;

  // 【補足】コンストラクタでは、選択器・アンカーの生成と、プロジェクト settings からのカスタムプロバイダー生成までを行う。
  // 実際の起動（設定の読み込み等）は start() で行う。
  constructor(private readonly options: CreateModelProviderManagerOptions) {
    this.selector = new SessionModelSelector({
      resolver: this,
      selectBase: (input) => this.selectBase(input),
      createRequestGuard: options.createSelectionRequestGuard,
      readAgentSelectionDefaults: options.readAgentSelectionDefaults,
    });
    this.onModelConfigChange = options.onModelConfigChange;
    this.userProviders = options.userProviders;
    this.mainModelAnchor = new MainModelAnchor({
      projectPath: options.projectPath,
      settingsService: options.settingsService,
    });
    this.localProviders = loadProjectCustomProviderConfigs(
      options.settingsService,
      options.projectPath,
    ).map(
      (config) =>
        new CustomModelProvider({
          config,
          transportManager: options.modelTransportManager,
          client: new CustomClientImpl({ customProviderConfig: config }),
          settingsService: options.settingsService,
          scope: 'project',
          cwd: options.projectPath ?? process.cwd(),
        }),
    );
    this.providers = mergeProviders(this.userProviders, this.localProviders);
  }

  /** 包含项目级与会话内新增的 Custom Provider，不依赖启动时的工厂快照。 */
  // （上の中国語コメントの訳）プロジェクトレベルやセッション中に追加されたカスタムプロバイダーも含めて判定する。起動時のファクトリーのスナップショットには依存しない。
  hasProviders(): boolean {
    return this.providers.size > 0;
  }

  /**
   * 显式应用已保存的有效配置。保留产品 provider 与主模型锚点；新实例就绪后
   * 一次性切换路由，再释放旧实例。与启停串行，避免关闭会话时漏掉新实例。
   *
   * 日本語（上の中国語コメントの訳）
   * 保存済みの有効な設定を明示的に適用する。製品側 provider と主モデルのアンカーは維持する。新しいインスタンスの準備が
   * できてから振り分けを一度に切り替え、その後で古いインスタンスを解放する。起動/停止と直列化し、セッション終了時に
   * 新しいインスタンスを止め忘れないようにする。
   * 【補足】手順:
   *   1. user / project の settings から新しいカスタムプロバイダー群を生成
   *   2. 起動済みなら新インスタンスを start
   *   3. 同じ providerId の旧インスタンスから、同じモデルの設定（未保存分を含む）を引き継ぐ
   *   4. 途中で失敗したら、起動した新インスタンスだけを停止してロールバックし、例外を投げる（旧インスタンスはそのまま）
   *   5. 成功したら providers マップを差し替え、最後に旧インスタンスを停止
   */
  replaceCustomProviders(
    userSettings: unknown,
    projectSettings: unknown,
  ): Promise<void> {
    return this.runLifecycle('refresh', async () => {
      const { modelTransportManager, settingsService, projectPath } =
        this.options;
      const nextUser = createCustomModelProviders(
        userSettings,
        modelTransportManager,
        settingsService,
        'user',
        undefined,
      );
      const nextLocal = createCustomModelProviders(
        projectSettings,
        modelTransportManager,
        settingsService,
        'project',
        projectPath ?? process.cwd(),
      );
      const previousUser = this.userProviders.filter(
        (provider) => provider instanceof CustomModelProvider,
      );
      const previous = [...previousUser, ...this.localProviders];
      const attempted: ModelProvider[] = [];
      try {
        if (this.started) {
          for (const provider of [...nextUser, ...nextLocal]) {
            attempted.push(provider);
            await provider.start();
          }
        }
        // 同一来源、同一模型的会话偏好（含尚未持久化的值）随配置更新保留。
        // （上の中国語コメントの訳）同じ出どころ・同じモデルのセッション設定（まだ永続化されていない値を含む）は、設定更新後も保持する。
        for (const [next, old] of [
          [nextUser, previousUser],
          [nextLocal, this.localProviders],
        ]) {
          for (const provider of next) {
            const previousProvider = old.find(
              (entry) => entry.providerId === provider.providerId,
            );
            if (!previousProvider) continue;
            for (const model of await provider.listModels()) {
              const config = previousProvider.getModelConfig(model);
              if (config) provider.setModelConfig(model, config);
            }
          }
        }
      } catch (error) {
        const failures = await this.stopProviders(attempted);
        if (failures.length) {
          throw new AggregateError(
            [error, ...failures],
            'Custom providers refresh and rollback failed.',
            { cause: error },
          );
        }
        throw error;
      }
      const userProviders = [
        ...this.userProviders.filter(
          (provider) => !(provider instanceof CustomModelProvider),
        ),
        ...nextUser,
      ];
      this.providers = mergeProviders(userProviders, nextLocal);
      this.userProviders = userProviders;
      this.localProviders = nextLocal;
      if (this.started) {
        const failures = await this.stopProviders(previous);
        if (failures.length) {
          throw new AggregateError(
            failures,
            'Custom providers cleanup after refresh failed.',
          );
        }
      }
    });
  }

  /**
   * Registers a provider created after the session started (e.g. a sign-in
   * that happened mid-session). Replaces the previous instance with the same
   * providerId and keeps settings-driven rebuilds from dropping it.
   *
   * 日本語
   * セッション開始後に作られた provider（例: セッション途中でのサインイン）を登録する。同じ providerId の
   * 既存インスタンスを置き換え、settings 起因の再構築（replaceCustomProviders）でも消えないようにする。
   * 【補足】userProviders に CustomModelProvider ではないインスタンスとして入るため、replaceCustomProviders の
   * 「非カスタムは維持」の規則で保持される。
   */
  registerAccountProvider(provider: ModelProvider): Promise<void> {
    return this.runLifecycle('refresh', async () => {
      const previous = this.userProviders.find(
        (entry) => entry.providerId === provider.providerId,
      );
      if (previous === provider) return;
      if (this.started) {
        await provider.start();
      }
      const userProviders = [
        ...this.userProviders.filter(
          (entry) => entry.providerId !== provider.providerId,
        ),
        provider,
      ];
      this.userProviders = userProviders;
      this.providers = mergeProviders(userProviders, this.localProviders);
      if (this.started && previous) {
        await previous.stop().catch((error: unknown) => {
          runLogger.warn(
            `[model-provider] stopping replaced provider ${provider.providerId} failed: ${error}`,
          );
        });
      }
    });
  }

  /**
   * 生命周期装载：启动会话级 provider 与内部项目 provider，再装载默认锚点。
   * 幂等。会话级实例由装配方按会话新建，必须由本 manager 启动，否则它们的
   * start() 装载（如偏好 hydration）永远不会执行。
   *
   * 日本語（上の中国語コメントの訳）
   * ライフサイクルの読み込み: セッション単位の provider と内部のプロジェクト provider を起動し、その後で既定のアンカーを読み込む。
   * 冪等。セッション単位のインスタンスは組み立て側がセッションごとに新規作成するので、この manager が起動しなければ
   * それらの start() による読み込み（設定の hydration など）は永遠に実行されない。
   * 【補足】途中で失敗したら、それまでに起動を試みたものだけを逆順に停止してロールバックする。
   */
  start(): Promise<void> {
    return this.runLifecycle('start', async () => {
      if (this.started) return;
      const attempted: ModelProvider[] = [];
      let anchorAttempted = false;
      try {
        for (const provider of [
          ...this.userProviders,
          ...this.localProviders,
        ]) {
          attempted.push(provider);
          await provider.start();
        }
        anchorAttempted = true;
        this.mainModelAnchor.start();
        this.started = true;
      } catch (error) {
        // 失败实例也可能已分配资源；未执行启动的实例不参与回滚。
        // （上の中国語コメントの訳）起動に失敗したインスタンスも資源を確保している可能性があるので停止対象に含める。起動を試みていないインスタンスはロールバックに含めない。
        if (anchorAttempted) this.mainModelAnchor.stop();
        const failures = await this.stopProviders(attempted);
        if (failures.length) {
          throw new AggregateError(
            [error, ...failures],
            'Model providers startup and rollback failed.',
            { cause: error },
          );
        }
        throw error;
      }
    });
  }

  /**
   * 生命周期卸载：清空锚点并逆序停掉会话级与内部项目 provider。
   *
   * 日本語（上の中国語コメントの訳）
   * ライフサイクルの解放: アンカーを消去し、セッション単位と内部プロジェクトの provider を逆順に停止する。
   * 【補足】一部の停止に失敗しても残りは停止を続け、失敗はまとめて AggregateError（複数の例外を束ねる標準エラー）で投げる。
   */
  stop(): Promise<void> {
    return this.runLifecycle('stop', async () => {
      if (!this.started) return;
      this.started = false;
      this.mainModelAnchor.stop();
      const failures = await this.stopProviders([
        ...this.userProviders,
        ...this.localProviders,
      ]);
      if (failures.length) {
        throw new AggregateError(failures, 'Model providers shutdown failed.');
      }
    });
  }

  /** 相邻的同类启停共享结果；刷新逐次执行，保留每次设置与启停的顺序。 */
  // （上の中国語コメントの訳）連続した同種の起動/停止は結果を共有する。リフレッシュは毎回実行し、各設定と起動/停止の順序を保つ。
  // 【補足】例: start() が実行待ちのうちに再度 start() が呼ばれたら、同じ Promise を返して二重実行しない。
  // lifecycle には「成功でも失敗でも次へ進む」Promise をつなぎ、呼び出し側には元の Promise（失敗なら reject）を返す。
  private runLifecycle(
    operation: 'start' | 'stop' | 'refresh',
    action: () => Promise<void>,
  ): Promise<void> {
    if (
      operation !== 'refresh' &&
      this.pendingLifecycle?.operation === operation
    ) {
      return this.pendingLifecycle.promise;
    }
    const promise = this.lifecycle.then(action);
    const pending = { operation, promise };
    this.pendingLifecycle = pending;
    const settle = () => {
      if (this.pendingLifecycle === pending) this.pendingLifecycle = undefined;
    };
    // 对调用方保留原始拒绝，只让内部队列在失败后继续。
    // （上の中国語コメントの訳）呼び出し側には元の reject をそのまま見せ、内部のキューだけが失敗後も続行できるようにする。
    this.lifecycle = promise.then(settle, settle);
    return promise;
  }

  /** 逐个逆序清理；某项失败也继续释放其余实例。 */
  // （上の中国語コメントの訳）1 つずつ逆順に後始末する。どれかが失敗しても残りのインスタンスの解放を続ける。戻り値は失敗の一覧。
  private async stopProviders(
    providers: readonly ModelProvider[],
  ): Promise<unknown[]> {
    const failures: unknown[] = [];
    for (const provider of [...providers].reverse()) {
      try {
        await provider.stop();
      } catch (error) {
        failures.push(error);
      }
    }
    return failures;
  }

  /**
   * 按显式模型、父选择、会话主模型的顺序定位 owner，不将父选择转换为覆盖。
   * 将会话主模型传给 owner，在自己的候选池内结合偏好按 purpose 选出基础结果 →
   * 叠加调用方 config → 按所选模型能力裁剪。产出的 config 即最终值。
   *
   * 日本語（上の中国語コメントの訳）
   * 明示指定のモデル → 親の選択 → セッションの主モデルの順に担当（owner）provider を特定する。親の選択を明示指定（override）
   * には変換しない。セッションの主モデルを owner に渡し、owner は自分の候補プール内で設定を考慮しつつ purpose に応じた
   * 基本結果を選ぶ → 呼び出し側の config を重ねる → 選ばれたモデルの能力に合わせて切り詰める。出力された config が最終値になる。
   * 【補足】実処理は SessionModelSelector.select()（sessionModelSelector.ts）で、その内部から selectBase() が呼ばれる。
   */
  select(
    input: ModelSelectContext | CompactModelSelectContext,
  ): Promise<ModelSelectResult> {
    return this.selector.select(input);
  }

  setSelectionPreparation(
    preparation: PrepareModelSelection | undefined,
  ): void {
    this.selector.setPreparation(preparation);
  }

  setSelectionPolicy(policy: ModelSelectionPolicy | undefined): void {
    this.selector.setPolicy(policy);
  }

  /** 产品调用层绑定模型准入；Provider 不接收账号或权益依赖。 */
  // （上の中国語コメントの訳）製品側の呼び出し層がモデルの利用可否チェックを束縛する。Provider 自体はアカウントや権利（契約プラン等）に依存しない。
  // 【補足】チェック関数は利用不可なら例外を投げる。select / inference / listModels / getModel / getMainModel で使われる。
  setModelAccessCheck(
    check: ((model: Model, signal?: AbortSignal) => Promise<void>) | undefined,
  ): void {
    this.modelAccessCheck = check;
  }

  // 【補足】SessionModelSelector から呼ばれる「基本選択」。手順:
  //   1. 担当 provider（owner）を、明示指定モデル → 親選択 → 主モデルの source で決める
  //   2. 親選択が別 provider のものなら渡さない
  //   3. owner.select() を呼び、返ってきたモデルが owner 自身のものか検証
  //   4. 利用可否チェック後、呼び出し側 config を重ね、モデル能力で調整（resolveSelectedModelConfig）して返す
  private async selectBase(input: ModelSelectContext): Promise<ModelSelection> {
    const overrideSelection = input.overrideSelection;
    const mainModel = await this.getMainModel();
    const owner = this.getProvider(
      overrideSelection && 'model' in overrideSelection
        ? overrideSelection.model.source
        : (input.parentSelection?.model.source ?? mainModel.source),
    );
    // 不将其他 Provider 的父选择传给本次 owner。
    // （上の中国語コメントの訳）他の Provider の親選択は、今回の owner には渡さない。
    const parentSelection =
      input.parentSelection?.model.source === owner.providerId
        ? input.parentSelection
        : undefined;
    // Provider 扩展上下文原样透传；主模型取会话锚点，父选择按归属规范化。
    // （上の中国語コメントの訳）Provider 向けの拡張コンテキストはそのまま渡す。主モデルはセッションのアンカーから取り、親選択は所属に合わせて正規化する。
    const context: ModelSelectContext = {
      ...input,
      mainModel,
      overrideSelection,
      parentSelection,
    };
    const selected = await owner.select(context);
    if (selected.model.source !== owner.providerId) {
      throw new ModelNotFoundError(
        `Model '${selected.model.key}' is outside the selected provider '${owner.providerId}'.`,
      );
    }
    await this.modelAccessCheck?.(selected.model, input.signal);
    return {
      model: selected.model,
      config: resolveSelectedModelConfig(
        selected.model,
        mergeModelConfig(selected.config, input.overrideSelection?.config),
      ),
    };
  }

  getContextUsageSelectionRevision(): number {
    return this.contextUsageSelectionRevision;
  }

  /** 按 Model.source 精确读取所属 provider 的偏好，不依赖主模型锚点。 */
  // （上の中国語コメントの訳）Model.source で所属 provider を正確に特定して設定を読む。主モデルのアンカーには依存しない。
  getModelConfig(model: Model): ModelConfig | undefined {
    return this.getProvider(model.source).getModelConfig(model);
  }

  /**
   * 合并写入偏好：按 Model 能力校验后路由到 owner，不支持的 effort /
   * contextWindow 直接抛错；persist 整体委托给 owner，manager 不感知存储实现。
   * 返回 false 只表示落盘失败，内存态已更新并已通知。
   *
   * 日本語（上の中国語コメントの訳）
   * 設定をマージして書き込む: Model の能力で検証してから owner に振り分ける。対応していない effort / contextWindow は
   * そのまま例外を投げる。persist は丸ごと owner に委ね、manager は保存の実装を知らない。
   * false を返すのはディスク書き込みに失敗した場合だけで、メモリ上の状態は更新済み・通知済みである。
   * 【補足】主モデルのコンテキスト窓サイズが変わった場合は contextUsageSelectionRevision を増やす。
   */
  setModelConfig(model: Model, patch: ModelConfig, persist?: boolean): boolean {
    assertModelConfigSupported(model, patch);
    const provider = this.getProvider(model.source);
    const previous = provider.getModelConfig(model);
    const previousWindow = previous?.context?.contextWindow;
    const saved = provider.setModelConfig(model, patch, persist);
    const current = provider.getModelConfig(model);
    const main = this.mainModelAnchor.current();
    if (
      main?.providerId === model.source &&
      main.modelKey === model.key &&
      previousWindow !== current?.context?.contextWindow
    ) {
      this.contextUsageSelectionRevision++;
    }
    this.onModelConfigChange?.(model, current, previous);
    return saved;
  }

  /** 聚合目录并应用调用层准入；缓存和刷新由 Provider 管理。 */
  // （上の中国語コメントの訳）全 provider のモデル一覧を集約し、呼び出し層の利用可否チェックを適用する。キャッシュと更新は各 Provider が管理する。
  // 【補足】チェックで例外になったモデルは一覧から除外する（[model] / [] を返して最後に flat() で平らにするイディオム）。
  async listModels(options?: ModelListOptions): Promise<Model[]> {
    const models = await this.listAllModels(options);
    const check = this.modelAccessCheck;
    if (!check) return models;
    const visible = await Promise.all(models.map(async (model) => {
      try {
        await check(model);
        return [model];
      } catch {
        return [];
      }
    }));
    return visible.flat();
  }

  private async listAllModels(options?: ModelListOptions): Promise<Model[]> {
    const lists = await Promise.all(
      [...this.providers.values()].map((provider) =>
        provider.listModels(options),
      ),
    );
    return lists.flat();
  }

  /** 按 key 委派各 provider 查询，不依赖主模型锚点。 */
  // （上の中国語コメントの訳）key で各 provider に問い合わせを委ねる。主モデルのアンカーには依存しない。
  // 【補足】手順:
  //   1. 各 provider の getModel(key) を順に試す。認証エラー（FatalAuthenticationError）だけは握りつぶして最初の 1 件を記憶
  //   2. 見つからなければ全モデル一覧から大文字小文字を無視して探す
  //   3. 利用可否チェックがあれば、表示名解決（resolveModelName）で該当する候補に対してチェックを実行（利用不可なら例外）
  //   4. それでも見つからず認証エラーがあれば、その認証エラーを投げる
  async getModel(key: string): Promise<Model | undefined> {
    let authenticationError: FatalAuthenticationError | undefined;
    for (const provider of this.providers.values()) {
      let model: Model | undefined;
      try {
        model = await provider.getModel(key);
      } catch (error) {
        if (!(error instanceof FatalAuthenticationError)) throw error;
        authenticationError ??= error;
      }
      if (model !== undefined) {
        await this.modelAccessCheck?.(model);
        return model;
      }
    }
    const models = await this.listAllModels();
    const model = models.find(
      (model) => model.key.toLowerCase() === key.toLowerCase(),
    );
    if (this.modelAccessCheck) {
      // 启动展示名解析由 Config 保持原语义；先保留候选模型的准入错误，避免回退。
      // （上の中国語コメントの訳）起動時の表示名の解決は Config 側が元の意味のまま保持する。ここでは先に候補モデルの利用可否エラーを
      // 出しておき、別モデルへの黙ったフォールバックを避ける。
      const match = resolveModelName(models, key.trim());
      for (const candidate of match.model ? [match.model] : match.ambiguous ?? [])
        await this.modelAccessCheck(candidate);
    }
    if (!model && authenticationError) throw authenticationError;
    return model;
  }

  // 【補足】推論はモデルの source で担当 provider を決めて委譲するだけ（その前に利用可否チェック）。
  async inference(request: ModelStreamRequest): Promise<ModelStreamResponse> {
    await this.modelAccessCheck?.(request.resolution.model, request.control?.signal);
    return this.getProvider(request.resolution.model.source).inference(request);
  }

  /**
   * 锚定 mainModel：从 Model 取权威二元组（source + key）连同 persist
   * 意图透传给锚点实例；persist 的内存更新/落盘裁决内聚在锚点里。
   *
   * 日本語（上の中国語コメントの訳）
   * mainModel を固定する: Model から正式な 2 つ組（source + key）を取り出し、persist の意図と一緒にアンカーへ渡す。
   * メモリ更新とディスク書き込みの判断はアンカー側にまとまっている。
   */
  setMainModel(model: Model, persist?: boolean): boolean {
    const previous = this.mainModelAnchor.current();
    if (previous?.providerId !== model.source || previous.modelKey !== model.key) {
      this.contextUsageSelectionRevision++;
    }
    return this.mainModelAnchor.switchTo(
      { providerId: model.source, modelKey: model.key },
      persist,
    );
  }

  /**
   * 按 key 锚定 mainModel：用于目录里查不到对应 Model（待后端校验的透传
   * key）但仍须记住选择的场景；归属由锚点从 key 还原。过渡写面，与
   * getMainModelKey() 对称，待收敛到 setMainModel()。
   *
   * 日本語（上の中国語コメントの訳）
   * key で mainModel を固定する: モデル一覧に対応する Model が無い（バックエンドの検証待ちでそのまま通す key）が、選択は
   * 覚えておく必要がある場面で使う。所属はアンカーが key から復元する。過渡的な書き込み口で、getMainModelKey() と対になる。
   * いずれ setMainModel() に統一する予定。
   */
  setMainModelKey(modelKey: string, persist?: boolean): boolean {
    const previous = this.mainModelAnchor.current();
    const saved = this.mainModelAnchor.switchToKey(modelKey, persist);
    const current = this.mainModelAnchor.current();
    if (
      previous?.providerId !== current?.providerId ||
      previous?.modelKey !== current?.modelKey
    ) {
      this.contextUsageSelectionRevision++;
    }
    return saved;
  }

  /**
   * 读主模型 key：同步读锚点，不查目录。未锚定（start 前或 stop 后）返
   * 空串。过渡读面——调用方只需 key 时免去兑换，待收敛到 getMainModel()。
   *
   * 日本語（上の中国語コメントの訳）
   * 主モデルの key を読む: アンカーを同期的に読むだけで、モデル一覧は引かない。未固定（start 前や stop 後）なら空文字を返す。
   * 過渡的な読み取り口。呼び出し側が key だけ必要なときに Model への変換を省ける。いずれ getMainModel() に統一する予定。
   */
  getMainModelKey(): string {
    return this.mainModelAnchor.current()?.modelKey ?? '';
  }

  /**
   * 读主模型完整对象：锚点定位 owner 后现查兑换；未锚定或 key 已下架/
   * 目录未就绪时抛错。
   *
   * 日本語（上の中国語コメントの訳）
   * 主モデルの完全なオブジェクトを読む: アンカーで owner を特定してから、その場で問い合わせて変換する。未固定、または key が
   * 提供終了・一覧が未準備の場合は例外を投げる。
   * 【補足】エラーメッセージには、原因となった settings の値（describeMainModelSettings）と /auth・/model による対処法を含める。
   */
  async getMainModel(): Promise<Model> {
    const current = this.mainModelAnchor.current();
    if (current === undefined) {
      throw new Error('MainModelAnchor has no main model anchored.');
    }
    const { providerId, modelKey } = current;
    const settingsHint = this.describeMainModelSettings();
    const provider = this.providers.get(providerId);
    if (provider === undefined) {
      throw new ModelNotFoundError(
        `Main model "${modelKey}" belongs to provider "${providerId}", which is not available in this session.${settingsHint} Run /auth to sign in again, or /model to choose another model.`,
        404,
      );
    }
    const model = await provider.getModel(modelKey);
    if (model === undefined) {
      throw new ModelNotAvailableError(
        `Main model "${modelKey}" of provider "${providerId}" not found in its catalog.${settingsHint} Run /auth to sign in again, or /model to choose another model.`,
      );
    }
    await this.modelAccessCheck?.(model);
    return model;
  }

  /** Name the persisted settings behind a dangling main-model reference. （宙に浮いた主モデル参照の原因になっている保存済み settings の値を示す） */
  // 【補足】例: " Current settings: security.auth.selectedType="openai", model.name="foo/bar"." を返す。読めなければ空文字。
  private describeMainModelSettings(): string {
    if (this.options.settingsService === undefined || this.options.projectPath === undefined) {
      return '';
    }
    try {
      const merged = this.options.settingsService.resolve({
        projectPath: this.options.projectPath,
      }).merged as {
        model?: { name?: string };
        security?: { auth?: { selectedType?: string } };
      };
      const parts: string[] = [];
      const selectedType = merged.security?.auth?.selectedType;
      if (selectedType !== undefined) {
        parts.push(`security.auth.selectedType="${selectedType}"`);
      }
      const modelName = merged.model?.name;
      if (modelName !== undefined) {
        parts.push(`model.name="${modelName}"`);
      }
      return parts.length > 0 ? ` Current settings: ${parts.join(', ')}.` : '';
    } catch {
      return '';
    }
  }

  /** 归属查表：Model.source 直接承载 owner providerId，O(1) 命中，miss 抛错。 */
  // （上の中国語コメントの訳）所属の表引き: Model.source がそのまま owner の providerId なので O(1) で見つかる。見つからなければ例外。
  private getProvider(source: string): ModelProvider {
    const provider = this.providers.get(source);
    if (!provider) {
      throw new Error(
        `ModelProviderManager has no provider "${source}" in its child set.`,
      );
    }
    return provider;
  }
}

/** 合并顺序即覆盖方向：项目级 custom 覆盖同名的工厂 provider，但不能覆盖产品 provider。 */
// （上の中国語コメントの訳）マージの順序がそのまま上書きの方向。プロジェクトレベルのカスタムは同名のファクトリー由来 provider を
// 上書きするが、製品側 provider は上書きできない。
// 【補足】例: user にカスタム "my-llm"、project にもカスタム "my-llm" → project 側が勝つ（警告ログ）。
// 製品 provider "qoder" と同名のカスタムを定義しても無視される（警告ログ）。
function mergeProviders(
  userProviders: readonly ModelProvider[],
  localProviders: readonly ModelProvider[],
): Map<string, ModelProvider> {
  const providers = new Map<string, ModelProvider>();
  for (const provider of [...userProviders, ...localProviders]) {
    const existing = providers.get(provider.providerId);
    if (
      existing &&
      !(existing instanceof CustomModelProvider) &&
      provider instanceof CustomModelProvider
    ) {
      runLogger.warn(
        `[model-provider-manager] custom provider cannot override product provider "${provider.providerId}".`,
      );
      continue;
    }
    if (existing) {
      runLogger.warn(
        `[model-provider-manager] provider "${provider.providerId}" overrides an earlier provider of the same id.`,
      );
    }
    providers.set(provider.providerId, provider);
  }
  return providers;
}
