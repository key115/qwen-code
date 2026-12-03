/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  ModelSelectContext,
  CompactModelSelectContext,
} from '../model/modelSelectContext.js';
import type {
  ModelSelection,
  ModelSelectResult,
} from '../model/modelSelection.js';
import type {
  ModelSelectionPolicy,
  PrepareModelSelection,
  ReadAgentSelectionDefaults,
} from '../model/modelSelector.js';
import type { ModelResolver } from '../model/modelResolver.js';
import type { ModelConfigurator } from '../model/modelConfigurator.js';
import { effortToThinkingBudget } from '../../utils/frontmatterParsers.js';
import { mergeModelConfig } from '../model/modelConfig.js';
import { resolveModelSelectionOverride } from '../session-model.js';
import { ModelNotFoundError } from '../../utils/httpErrors.js';
import { raceWithAbortSignal } from '../../utils/abort-race.js';
import { isFatalRoutingError } from '../../routing/errors.js';
import { isCancellationError, getErrorMessage } from '../../utils/errors.js';
import { runLogger } from '../../utils/runLogger.js';
import { redactTextForDebug } from '../../qoder/log-redaction.js';

// 【補足】このファイルの役割: セッション全体のモデル選択を調整する「上位の選択器」。
// - 生成元・利用者: modelProviderManager.ts の ModelProviderManager（select() をここに委譲する）。
// - 実際に「どのモデルにするか」の規則は各 Provider の selector（例: customModelSelector.ts）が持つ。ここでは
//   その前後で、セッション固有の事情を処理する:
//   * purpose の読み替え（side_question / fork → main や task）
//   * エージェント定義（サブエージェントの既定モデル・思考レベル）の適用
//   * Skill による一時的なモデル/思考レベル変更、出力上限の調整（adjustment）
//   * SDK ホストのモデルポリシー（policy。config/config.ts の setModelPolicyCallbacks で設定）の問い合わせ
//   * 準備処理（preparation。config/config.ts で設定）と、文字列 key → Model への解決
//   * 履歴圧縮（compact）でのモデル選択失敗時に、親（現在の）モデルへフォールバック
// - 中断（AbortSignal）やセッション切り替えに備え、各 await の後で assertCurrent() により「まだ有効な要求か」を確認する。

/** 会话选模协调；具体模型规则仍由所属 Provider 的 selector 执行。 */
// （上の中国語コメントの訳）セッションのモデル選択の調整役。具体的なモデル規則は、引き続き所属 Provider の selector が実行する。
export class SessionModelSelector {
  // 【補足】options の各要素:
  //   resolver     = key → Model の解決と、保存済み設定の読み取り（実体は ModelProviderManager）
  //   selectBase   = 担当 Provider に基本選択を依頼する関数（ModelProviderManager.selectBase）
  //   createRequestGuard = 要求がまだ有効かを確認する関数を作る（無効なら例外を投げる関数を返す）
  //   readAgentSelectionDefaults = エージェント定義からモデル/設定の既定値を読む
  // `Pick<A, 'x'> & Pick<B, 'y'>` は「A の x と B の y だけを持つ型」の交差型。必要最小限の依存だけを要求している。
  constructor(
    private readonly options: {
      resolver: Pick<ModelResolver, 'getModel'> &
        Pick<ModelConfigurator, 'getModelConfig'>;
      selectBase: (input: ModelSelectContext) => Promise<ModelSelection>;
      createRequestGuard?: (signal?: AbortSignal) => () => void;
      readAgentSelectionDefaults?: ReadAgentSelectionDefaults;
    },
  ) {}

  private policy?: ModelSelectionPolicy;
  private preparation?: PrepareModelSelection;

  setPolicy(policy: ModelSelectionPolicy | undefined): void {
    this.policy = policy;
  }

  setPreparation(preparation: PrepareModelSelection | undefined): void {
    this.preparation = preparation;
  }

  // 【補足】選択のメイン処理。大まかな流れ:
  //   1. 再利用: compact の準備済み選択や、fork / side_question の親選択があればそのまま返す（reusedSelection）
  //   2. ポリシー対象か（requestSelection）、compact 要求かを判定し、要求ガードを用意
  //   3. 入力を正規化（エージェント既定値 → Skill/調整の反映）し、Provider に渡さない項目を取り除き、purpose を読み替える
  //   4. 基本選択（selectBase）。compact では先に親（main）選択を確定させる
  //   5. ポリシーがあれば問い合わせ、key/config の上書き指示があれば再選択
  //   6. compact で失敗した場合のみ（ポリシー無し・致命的でない・キャンセルでない）親モデルへフォールバック
  async select(
    input: ModelSelectContext | CompactModelSelectContext,
  ): Promise<ModelSelectResult> {
    const { signal, adjustment } = input;
    signal?.throwIfAborted();
    const reused = adjustment
      ? undefined
      : input.purpose === 'compact'
        ? (input as CompactModelSelectContext).compactSelection
        : input.purpose === 'fork' || input.purpose === 'side_question'
          ? input.parentSelection
          : undefined;
    if (reused)
      return {
        model: reused.model,
        config: reused.config,
        reusedSelection: true,
      };

    // fork 首次选模及纯配置调整不咨询宿主；Skill 换模型仍执行原策略。
    // （上の中国語コメントの訳）fork の初回選択や、設定だけの調整ではホスト（SDK 側ポリシー）に問い合わせない。Skill によるモデル変更では従来どおりポリシーを実行する。
    const requestSelection =
      input.request &&
      (adjustment
        ? adjustment.kind === 'skill-model'
        : input.purpose !== 'fork');
    const policy = requestSelection ? this.policy : undefined;
    // 普通 purpose-only 调用仍走基础选模；原请求级压缩才有准备和本地降级。
    // （上の中国語コメントの訳）purpose だけを指定した通常の呼び出しは基本選択を通る。準備処理やローカルでの格下げ（親モデルへのフォールバック）があるのは、
    // 元々リクエスト単位で行われる履歴圧縮だけ。
    const compact =
      input.purpose === 'compact' && input.request && !adjustment
        ? (input as CompactModelSelectContext)
        : undefined;
    const assertCurrent = requestSelection
      ? (this.options.createRequestGuard?.(signal) ??
        (() => signal?.throwIfAborted()))
      : () => signal?.throwIfAborted();
    // 【補足】wait は「中断されたら即座に抜ける await」。Promise と AbortSignal を競争させ、完了後に要求がまだ有効か確認する。
    const wait = async <T>(pending: Promise<T>): Promise<T> => {
      const result = await raceWithAbortSignal(pending, signal);
      assertCurrent();
      return result;
    };
    assertCurrent();
    // 请求事实和准备阶段仅属于会话 selector，不交给子 Provider 重复执行。
    // （上の中国語コメントの訳）リクエストに関する情報や準備段階はセッション selector だけのもので、子 Provider に渡して重複実行させない。
    // 【補足】分割代入で不要なプロパティを `_xxx` 変数に取り出し、残り（...baseContext）だけを使う「除外コピー」のイディオム。
    const {
      request: _request,
      modelResolution: _modelResolution,
      adjustment: _adjustment,
      parentOverride: _parentOverride,
      prepareParent: _prepareParent,
      compactSelection: _compactSelection,
      ...baseContext
    } = this.selectionInput(this.agentSelectionInput(input)) as ModelSelectContext &
      Pick<
        CompactModelSelectContext,
        'parentOverride' | 'prepareParent' | 'compactSelection'
      >;
    // 【補足】Provider は side_question / fork を知らないので読み替える: side_question → main、
    // fork → main（ただし調整中でエージェント ID がある場合は task）。
    const providerInput: ModelSelectContext = {
      ...baseContext,
      purpose:
        input.purpose === 'side_question'
          ? 'main'
          : input.purpose === 'fork'
            ? adjustment && input.request?.agentId
              ? 'task'
              : 'main'
            : input.purpose,
    };
    let parent = providerInput.parentSelection;
    let baseInput: ModelSelectContext = providerInput;
    // SDK 换模型时只延续显式配置，不把父模型展开的默认值带到新模型。
    // （上の中国語コメントの訳）SDK がモデルを変更する際は明示的な設定だけを引き継ぎ、親モデル側で展開された既定値を新しいモデルに持ち込まない。
    const requestConfig = mergeModelConfig(
      providerInput.overrideSelection?.config,
      compact?.parentOverride?.config,
    );
    // 【補足】基本選択を行う内部関数。compact の場合は手順が増える:
    //   1. parentOverride（親のスナップショットが無い場合の元のモデル名と設定）があれば、それを main として選び親にする
    //   2. 親が無ければ、セッション設定に基づいて main を選び親にする
    //   3. 親を parentSelection に入れて compact 用の選択を行う（parentOnly=true なら親だけ返す）
    // compact 以外はそのまま selectPrepared に渡す。
    const selectBase = async (parentOnly = false) => {
      if (compact?.parentOverride) {
        const override = await wait(
          resolveModelSelectionOverride(
            this.options.resolver,
            compact.parentOverride.key,
            requestConfig,
          ),
        );
        parent ??= await this.selectPrepared(
          {
            ...providerInput,
            purpose: 'main',
            parentSelection: undefined,
            overrideSelection: override,
          },
          wait,
        );
      }
      // 会话偏好只参与基础选择，不作为 SDK 换模型后的显式覆盖。
      // （上の中国語コメントの訳）セッションの設定は基本選択にだけ使い、SDK がモデルを変更した後の明示的な上書きとしては扱わない。
      if (compact && !parent && !compact.parentOverride) {
        parent = await this.selectPrepared(
          {
            ...providerInput,
            purpose: 'main',
            parentSelection: undefined,
            overrideSelection: undefined,
          },
          wait,
        );
      }
      if (compact) {
        baseInput = {
          ...providerInput,
          parentSelection: parent,
          overrideSelection:
            compact.parentOverride && input.overrideSelection && parent
              ? {
                  model: parent.model,
                  config: input.overrideSelection.config ?? {},
                }
              : input.overrideSelection,
        };
        if (parentOnly && parent) return parent;
      }
      return this.selectPrepared(baseInput, wait);
    };

    try {
      let selection: ModelSelection | undefined;
      let baseError: unknown;
      try {
        selection = await selectBase(compact?.prepareParent);
        if (compact?.prepareParent) {
          return {
            model: selection.model,
            config: selection.config,
            preparedParentOnly: true,
          };
        }
      } catch (error) {
        assertCurrent();
        // 【補足】ポリシーがあり、かつ「モデルが見つからない（404）」なら、ポリシーが別モデルを指示してくれる可能性があるので
        // エラーを保留して続行する。それ以外はそのまま投げる。
        if (!policy || !isRecoverableModelMiss(error)) throw error;
        baseError = error;
      }
      // 【補足】ポリシー（SDK ホスト側のコールバック）に基本選択の結果を見せ、上書き指示（key / config / labels）を受け取る。
      const patch = policy ? await wait(policy(input, selection)) : undefined;
      const overridden =
        patch?.key !== undefined || patch?.config !== undefined;
      if (overridden) {
        if (!selection && patch.key === undefined)
          selection = await selectBase();
        const config = mergeModelConfig(requestConfig, patch.config);
        const overrideSelection =
          patch.key !== undefined
            ? { key: patch.key, config }
            : { model: selection!.model, config };
        selection = await this.selectPrepared(
          {
            ...baseInput,
            parentSelection: selection ?? baseInput.parentSelection,
            overrideSelection,
          },
          wait,
        );
      } else if (!selection && baseError) {
        // 空响应也可能已补齐目录；重试原始意图，prepareParent 的恢复需完成 compact。
        // （上の中国語コメントの訳）ポリシーが空の応答を返した場合でも、その間にモデル一覧が補完されている可能性がある。元の意図のまま再試行する。
        // prepareParent からの回復では compact まで完了させる必要がある（parentOnly を付けずに呼ぶ）。
        selection = await selectBase();
      }
      assertCurrent();
      if (!selection) throw baseError ?? new Error('Model selection failed.');
      return {
        model: selection.model,
        config: selection.config,
        ...(policy ? { policy: { labels: patch?.labels, overridden } } : {}),
      };
    } catch (error) {
      assertCurrent();
      // 【補足】フォールバックは compact 専用。履歴圧縮用モデルが使えなくても、現在の会話モデル（親）で圧縮できれば
      // セッションを続行できるため。ポリシー有り・致命的なルーティングエラー・キャンセルの場合はフォールバックしない。
      if (
        !compact ||
        !parent ||
        policy ||
        isFatalRoutingError(error) ||
        isCancellationError(error, signal)
      )
        throw error;
      runLogger.warn(
        `[CompactModel] Selection failed, falling back to current model: ${redactTextForDebug(getErrorMessage(error))}`,
      );
      return {
        model: parent.model,
        config: parent.config,
        fallbackToParent: true,
      };
    }
  }

  // 【補足】サブエージェント（task）や fork のリクエストに、エージェント定義の既定モデル・設定を適用する。
  // - 対象外（task/fork 以外、request 無し、fork の調整、skill-model 以外の調整）ならそのまま返す
  // - fork: 明示的なモデル指定が無ければ、エージェント定義の key を指定に加える
  // - task: 思考レベルは親の選択（無ければ親モデルの保存設定）を基準に、エージェント定義 → 明示指定の順で上書き。
  //   エージェント定義のモデルが親と同じなら key を省き、親モデル（＝同じ Provider）をそのまま使わせる
  private agentSelectionInput(input: ModelSelectContext): ModelSelectContext {
    if (
      (input.purpose !== 'task' && input.purpose !== 'fork') ||
      !input.request ||
      (input.adjustment &&
        (input.purpose === 'fork' || input.adjustment.kind !== 'skill-model'))
    )
      return input;
    const defaults = this.options.readAgentSelectionDefaults?.(
      input.request,
      input.purpose,
    );
    if (!defaults) return input;

    const parent = input.parentSelection;
    const override = input.overrideSelection;
    if (input.purpose === 'fork') {
      return {
        ...input,
        overrideSelection:
          override && ('model' in override || override.key !== undefined)
            ? override
            : { ...override, key: defaults.key },
      };
    }
    const config = mergeModelConfig(
      {
        reasoning: {
          effort:
            parent?.config.reasoning?.effort ??
            (parent
              ? this.options.resolver.getModelConfig(parent.model)?.reasoning
                  ?.effort
              : undefined),
        },
      },
      defaults.config,
      override?.config,
    );
    // 同模型沿用父对象及 owner；独立模型也保留原入口的父 effort 兜底。
    // （上の中国語コメントの訳）同じモデルなら親の Model オブジェクトと owner をそのまま使う。別のモデルでも、元の入口と同じく親の effort を最終的な既定値として残す。
    return {
      ...input,
      overrideSelection:
        override && 'model' in override
          ? { model: override.model, config }
          : {
              key:
                override?.key ??
                (defaults.key === parent?.model.key ? undefined : defaults.key),
              config,
            },
    };
  }

  // 【補足】調整（adjustment）や継承設定を overrideSelection に反映した入力を作る。分岐:
  //   - skill-model: Skill がモデルを指定 → 親を外し、その key を明示指定にする
  //   - skill-effort / output-limit: 現在の選択（modelResolution）を親かつ明示モデルにし、思考レベル（と思考予算）または
  //     最大出力トークンだけを上書きする
  //   - 親モデルを引き継ぐ task: 親の思考レベルを引き継いだ config だけを指定する
  //   - task で親と同じ key が指定された: 親の Model オブジェクトに置き換え、同じ key で別 Provider のモデルを拾わないようにする
  private selectionInput(input: ModelSelectContext): ModelSelectContext {
    const adjustment = input.adjustment;
    const override = input.overrideSelection;
    // 跟随父模型的 Agent 可另外指定生成配置；SDK / Skill 换模型仍保留其 effort 要求。
    // （上の中国語コメントの訳）親モデルに従うエージェントは、生成設定を別途指定できる。SDK / Skill によるモデル変更でも、その effort の要求は保持する。
    const inheritedConfig =
      input.purpose === 'task' &&
      input.request &&
      (!adjustment || adjustment.kind === 'skill-model') &&
      (!override ||
        (!('model' in override) &&
          override.key === undefined &&
          !override.config?.reasoning?.thinking)) &&
      input.parentSelection
        ? mergeModelConfig(
            {
              reasoning: {
                effort:
                  override?.config?.reasoning?.effort ??
                  input.parentSelection.config.reasoning?.effort ??
                  this.options.resolver.getModelConfig(
                    input.parentSelection.model,
                  )?.reasoning?.effort,
              },
            },
            override?.config,
          )
        : undefined;
    if (adjustment?.kind === 'skill-model') {
      return {
        ...input,
        parentSelection: undefined,
        overrideSelection: {
          key: adjustment.key,
          config: inheritedConfig ?? override?.config,
        },
      };
    }
    if (adjustment) {
      // 【補足】`!`（非 null アサーション）: adjustment があるとき modelResolution は必ず設定されている前提。
      // effortToThinkingBudget は思考レベルを予算トークン数に変換し、0 なら思考オフとして扱う。
      const current = input.modelResolution!;
      const budget =
        adjustment.kind === 'skill-effort'
          ? effortToThinkingBudget(adjustment.effort)!
          : undefined;
      return {
        ...input,
        parentSelection: current,
        overrideSelection: {
          model: current.model,
          config:
            adjustment.kind === 'output-limit'
              ? { context: { maxOutputTokens: adjustment.maxOutputTokens } }
              : {
                  reasoning: {
                    effort: adjustment.effort,
                    thinking:
                      budget === 0
                        ? { type: 'disabled' }
                        : { type: 'enabled', budgetTokens: budget! },
                  },
                },
        },
      };
    }
    if (inheritedConfig) {
      return {
        ...input,
        overrideSelection: { config: inheritedConfig },
      };
    }
    // 普通子 Agent 已带父模型对象，保留其 owner，避免同 key 重新查到其他 Provider。
    // （上の中国語コメントの訳）通常のサブエージェントは既に親の Model オブジェクトを持っているので、その owner を維持し、同じ key で別の Provider のモデルが引き直されるのを防ぐ。
    if (
      input.purpose === 'task' &&
      input.request &&
      override &&
      !('model' in override) &&
      input.parentSelection &&
      override.key === input.parentSelection.model.key
    ) {
      return {
        ...input,
        overrideSelection: {
          model: input.parentSelection.model,
          config: override.config ?? {},
        },
      };
    }
    return input;
  }

  // 【補足】準備処理（preparation。config/config.ts から設定される）を適用 → 明示指定が key 文字列なら Model に解決
  // （resolveModelSelectionOverride）→ ModelProviderManager.selectBase に渡す。各段階を wait で中断可能にしている。
  private async selectPrepared(
    input: ModelSelectContext,
    wait: <T>(pending: Promise<T>) => Promise<T>,
  ): Promise<ModelSelection> {
    const prepared = this.preparation
      ? await wait(this.preparation(input))
      : input;
    const override = prepared.overrideSelection;
    const overrideSelection =
      override && !('model' in override) && override.key !== undefined
        ? await wait(
            resolveModelSelectionOverride(
              this.options.resolver,
              override.key,
              override.config,
            ),
          )
        : override;
    return wait(this.options.selectBase({ ...prepared, overrideSelection }));
  }
}

// 【補足】「モデルが見つからない（404）」エラーか判定する。ルーティングエラーに包まれている場合は cause を見る。
// これに該当すると、ポリシーによる別モデル指定で回復できる可能性がある。
function isRecoverableModelMiss(error: unknown): boolean {
  const cause = isFatalRoutingError(error) ? error.cause : error;
  return cause instanceof ModelNotFoundError && cause.code === 404;
}
