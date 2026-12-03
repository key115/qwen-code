/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Model } from '../model/model.js';
import type { ModelConfig } from '../model/model.js';
import type { ModelSelection } from '../model/modelSelection.js';
import type {
  ModelPurpose,
  ModelSelectContext,
} from '../model/modelSelectContext.js';
import type { ModelSelector } from '../model/modelSelector.js';
import type { ModelConfigurator } from '../model/modelConfigurator.js';
import type { CustomProviderConfig } from './customProviderConfig.js';
import type { CustomProviderRoutingPurpose } from '../custom/types.js';
import { isAccountProviderId } from '../custom/types.js';
import { mergeModelConfig } from '../model/modelConfig.js';
import { ModelNotFoundError } from '../../utils/httpErrors.js';

// 【補足】このファイルの役割: カスタムプロバイダー（および Qwen サブスクリプション等のアカウント型プロバイダー）が
// 「この用途（purpose）にはどのモデルを、どの設定（思考レベル・コンテキスト長・出力上限）で使うか」を決める。
// - 生成元: customModelProvider.ts のコンストラクタ（CustomModelProvider.select() から委譲される）。
// - purpose の例: main=メイン会話、task=サブエージェント、compact=履歴圧縮、title=セッションタイトル生成、
//   summary=要約、suggestion=入力候補、web_fetch 等=補助的な小タスク（utility）。
// - 戻り値 ModelSelection は { model, config }。config は複数の設定を mergeModelConfig で後勝ちマージした結果。

/**
 * 单一选模策略（候选池 = 本 provider 的 models）：
 * - 显式 key：池内兑换，查无报错；task/compact 与父同模型时沿用父 config；
 * - main/hook_prompt/task/compact 有父：沿用父选择（task/compact 配了 routing 时走 routing）；
 * - 其余：查 routing 表，未配置或查无此模型回落主模型。
 *
 * 日本語（上の中国語コメントの訳）
 * 単一のモデル選択戦略（候補プール = この provider の models）:
 * - 明示的な key 指定: プール内で探し、見つからなければエラー。task/compact が親と同じモデルなら親の config を引き継ぐ。
 * - main/hook_prompt/task/compact で親がある場合: 親の選択を引き継ぐ（task/compact に routing が設定されていれば routing を使う）。
 * - その他: routing 表を引き、未設定またはモデルが見つからなければ主モデルにフォールバックする。
 * 【注意: 実装との差異】select() の実装では、明示指定時に親 config を引き継ぐ purpose は task/compact だけでなく
 * main/hook_prompt/suggestion も含む。また親がある task/compact は routing を見ずに常に親を引き継ぎ、親が無い
 * task/compact はエラーになるため、routing 表の compact/subagent はこのクラスからは参照されない。
 */
export class CustomModelSelector implements ModelSelector {
  private readonly config: CustomProviderConfig;

  // 【補足】preferences は利用者のモデル設定（ModelConfigurator）。実体は CustomModelProvider 自身
  // （getModelConfig で modelConfigStore.ts から読む）。`private readonly preferences` はパラメータプロパティ。
  constructor(
    config: CustomProviderConfig,
    private readonly preferences: ModelConfigurator,
  ) {
    this.config = config;
  }

  // 【補足】判定の順序:
  //   1. 基準となる主モデル（mainModel）を決める
  //   2. 明示指定（overrideSelection）があれば、そのモデルをプールから探して返す
  //   3. 親選択を引き継ぐ purpose なら親をそのまま返す
  //   4. task/compact なのに親が無ければエラー
  //   5. main/hook_prompt は主モデル + 利用者設定、それ以外は routing 先（無ければ主モデル）+ 能力から導出した設定
  async select(context: ModelSelectContext): Promise<ModelSelection> {
    // 会话锚点可属于其他 Provider；本 Provider 的默认选择以自己的父模型为基础。
    // （上の中国語コメントの訳）セッションのアンカー（主モデル）は別の Provider に属することがある。その場合、
    // この Provider の既定選択は自分側の親モデルを基準にする。
    const mainModel =
      context.mainModel?.source === this.config.providerId
        ? context.mainModel
        : (context.parentSelection?.model ?? context.mainModel);
    if (!mainModel) {
      throw new Error('Model selection requires a main model in context');
    }
    const parent = context.parentSelection;
    // 【補足】明示指定は 2 形式: { model }（Model オブジェクト）か { key }（この provider 内の key）。
    // `'model' in obj` はプロパティの存在確認で、ユニオン型の絞り込みにも使われる。
    if (
      context.overrideSelection &&
      ('model' in context.overrideSelection ||
        context.overrideSelection.key !== undefined)
    ) {
      const override = context.overrideSelection;
      const target =
        'model' in override
          ? override.model
          : { key: override.key, source: this.config.providerId };
      const model = this.config.models.find(
        (entry) => entry.key === target.key && entry.source === target.source,
      );
      if (!model) {
        return Promise.reject(
          new ModelNotFoundError(`Model '${target.key}' is unavailable.`, 404),
        );
      }
      // 【補足】親と同じモデルを明示指定された場合は、親の設定（思考レベル等）を引き継いだうえで指定 config を上書きする。
      if (
        parent &&
        parent.model.key === model.key &&
        (inheritsParent(context.purpose) || context.purpose === 'suggestion')
      ) {
        return Promise.resolve({
          model,
          config: mergeModelConfig(
            this.outputTokenDefaults(model),
            parent.config,
            context.overrideSelection.config,
          ),
        });
      }
      return Promise.resolve({
        model,
        config: mergeModelConfig(
          usesSessionPreference(context.purpose)
            ? mergeModelConfig(
                model.defaultModelConfig,
                this.preferences.getModelConfig(model),
              )
            : this.deriveModelConfig(model),
          context.overrideSelection.config,
        ),
      });
    }
    if (parent && inheritsParent(context.purpose)) {
      return Promise.resolve({
        model: parent.model,
        config: mergeModelConfig(
          this.outputTokenDefaults(parent.model),
          parent.config,
          context.overrideSelection?.config,
        ),
      });
    }
    if (context.purpose === 'task' || context.purpose === 'compact') {
      return Promise.reject(
        new Error(
          `Model selection for "${context.purpose}" requires a parent resolution`,
        ),
      );
    }
    const model = usesSessionPreference(context.purpose)
      ? mainModel
      : (this.selectRoutingTarget(context) ?? mainModel);
    return Promise.resolve({
      model,
      config: mergeModelConfig(
        usesSessionPreference(context.purpose)
          ? mergeModelConfig(
              model.defaultModelConfig,
              this.preferences.getModelConfig(model),
            )
          : this.deriveModelConfig(model),
        context.overrideSelection?.config,
      ),
    });
  }

  /** 查 routing 表；无映射、映射目标不在候选池时返回 undefined（回落主模型）。 */
  // （上の中国語コメントの訳）routing 表を引く。対応が無い、または対応先が候補プールに無い場合は undefined を返す（主モデルへフォールバック）。
  // 【補足】routing の値は完全な key（"providerId/modelId"）でも modelId だけでもよい。まず完全一致、次に
  // 最初の '/' 以降（modelId 部分）で一致を探す。
  private selectRoutingTarget(context: ModelSelectContext): Model | undefined {
    const purpose = routingPurposeFor(context.purpose);
    if (!purpose) return undefined;
    const modelId = this.config.routing[purpose];
    if (!modelId) return undefined;
    return (
      this.config.models.find((model) => model.key === modelId) ??
      this.config.models.find(
        (model) => model.key.slice(model.key.indexOf('/') + 1) === modelId,
      )
    );
  }

  /** 选模配置派生：优先模型内禀默认，缺省按 capabilities 推导。 */
  // （上の中国語コメントの訳）選択時の設定を導出する。モデル固有の既定値を優先し、無ければ能力（capabilities）から推定する。
  // 【補足】マージ順（後勝ち）: 推定値（思考対応なら effort=medium、最大のコンテキスト窓）→ モデル既定値 → 出力トークン上限。
  // 利用者のセッション設定は使わない（補助用途で利用者の重い設定が適用されないようにするため【推測】）。
  private deriveModelConfig(model: Model): ModelConfig {
    const windows = model.capabilities.contextWindows.map(
      ({ tokens }) => tokens,
    );
    return mergeModelConfig(
      {
        reasoning: {
          effort: model.capabilities.reasoning.supported ? 'medium' : 'none',
        },
        context: {
          contextWindow: windows.length
            ? Math.max(...windows)
            : model.limits.maxContextTokens,
        },
      },
      model.defaultModelConfig,
      this.outputTokenDefaults(model),
    );
  }

  /** 账号 provider 也复用此 selector；只有 custom BYOK 扩展输出偏好的用途范围。 */
  // （上の中国語コメントの訳）アカウント型 provider もこの selector を再利用する。出力設定を適用する用途の範囲を
  // 広げるのはカスタム BYOK の場合だけ。
  // 【補足】利用者が保存した maxOutputTokens（無ければモデル既定値）を返す。アカウント型なら undefined（何も上書きしない）。
  private outputTokenDefaults(model: Model): ModelConfig | undefined {
    if (isAccountProviderId(this.config.providerId)) return undefined;
    return {
      context: {
        maxOutputTokens:
          this.preferences.getModelConfig(model)?.context?.maxOutputTokens ??
          model.defaultModelConfig?.context?.maxOutputTokens,
      },
    };
  }
}

/** 有父选择时沿用父的 purpose。 */
// （上の中国語コメントの訳）親の選択があればそれを引き継ぐ purpose。
function inheritsParent(purpose: ModelPurpose): boolean {
  return (
    purpose === 'main' ||
    purpose === 'hook_prompt' ||
    purpose === 'task' ||
    purpose === 'compact'
  );
}

/** 基础 config 读用户偏好的 purpose；其余由 provider 按能力推导。 */
// （上の中国語コメントの訳）基本 config に利用者の設定を読み込む purpose。それ以外は provider が能力から推定する。
function usesSessionPreference(purpose: ModelPurpose): boolean {
  return purpose === 'main' || purpose === 'hook_prompt';
}

/** 新栈 ModelPurpose 到 provider routing 表用途的映射；无映射的用主模型。 */
// （上の中国語コメントの訳）新スタックの ModelPurpose から provider の routing 表の用途への対応付け。対応が無いものは主モデルを使う。
// 【補足】settings 側の routing キー（utility / session_title / summary / compact / subagent）は粗い分類なので、
// 細かい purpose をここでまとめる。例: insights・suggestion・web_fetch などはすべて 'utility'。
function routingPurposeFor(
  purpose: ModelPurpose,
): CustomProviderRoutingPurpose | undefined {
  switch (purpose) {
    case 'compact':
      return 'compact';
    case 'task':
      return 'subagent';
    case 'title':
      return 'session_title';
    case 'summary':
      return 'summary';
    case 'auto_permission':
    case 'insights':
    case 'suggestion':
    case 'generate':
    case 'hook_prompt':
    case 'web_fetch':
      return 'utility';
    default:
      return undefined;
  }
}
