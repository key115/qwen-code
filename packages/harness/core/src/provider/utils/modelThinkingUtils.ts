/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「思考（thinking / reasoning）モード」を有効にするか、どの強さ（effort）で
// 送るかを決める共通ルール。
// - 呼び出し元: transport/impl/*-factory/request/*StreamReqFactory.ts の各リクエスト組み立て。
// - 思考モードとは、モデルが回答前に内部で推論を行う機能（OpenAI の reasoning_effort、
//   Anthropic の thinking.budget_tokens など）。プロトコルごとに指定方法が異なるが、
//   判断基準はここに集約してずれを防ぐ。

import type {
  Model,
  ModelConfig,
  ReasoningEffortLevel,
} from '../model/model.js';

/**
 * 思考开关的判定规则，供各协议工厂共用，避免各自重算出现分叉。
 * 档位与思考模式的支持域校验归 select，这里只看配置与模型能力。
 *
 * 日本語
 * 思考（thinking）オン/オフの判定ルール。各プロトコルのファクトリーで共用し、
 * それぞれが独自に計算して結果が食い違うのを防ぐ。
 * 強さ（effort）の段階や思考モードが「そのモデルで使えるか」の検証はモデル選択（select）側の責務で、
 * ここでは設定値とモデルの能力だけを見る。
 */
export class ModelThinkingUtils {
  /** 配置显式关闭思考：档位为 none 或思考模式为 disabled，关闭优先于其余档位。 （設定で思考が明示的にオフか: effort が none、または thinking.type が disabled。オフ指定は他の段階指定より優先される。） */
  static isDisabled(config: ModelConfig): boolean {
    return (
      config.reasoning?.effort === 'none' ||
      config.reasoning?.thinking?.type === 'disabled'
    );
  }

  /** 本次请求实际开启思考：模型支持思考且配置未显式关闭。 （今回のリクエストで実際に思考を有効にするか: モデルが思考に対応し、かつ設定で明示的にオフにされていない場合。） */
  static isEnabled(model: Model, config: ModelConfig): boolean {
    return (
      model.capabilities.reasoning.supported &&
      !ModelThinkingUtils.isDisabled(config)
    );
  }

  /**
   * 只收档位的协议（如 Responses）用的单一档位：显式关闭为 none，其次取显式档位，
   * 最后由固定预算推导；均缺省返回 undefined。
   *
   * 日本語
   * 強さ（effort）の段階しか受け付けないプロトコル（例: Responses）向けに、単一の段階を決める。
   * 明示的にオフなら none、次に明示された effort、最後にトークン予算（budgetTokens）から推定する。
   * どれも指定がなければ undefined（= リクエストに含めずサーバーの既定に任せる）。
   */
  static resolveEffort(config: ModelConfig): ReasoningEffortLevel | undefined {
    if (ModelThinkingUtils.isDisabled(config)) return 'none';
    const reasoning = config.reasoning;
    if (reasoning?.effort !== undefined) {
      return reasoning.effort;
    }
    return reasoning?.thinking?.type === 'enabled'
      ? ModelThinkingUtils.effortFromBudget(reasoning.thinking.budgetTokens)
      : undefined;
  }

  /** 预算到档位的分段，与旧栈 reasoningEffortFromThinkingBudget 同界。 （トークン予算から段階への区分け。旧実装の reasoningEffortFromThinkingBudget と同じ境界値。） */
  // 【補足】例: budget=4000 → 'medium'、budget=30000 → 'xhigh'、budget=100000 → 'max'。
  private static effortFromBudget(budget: number): ReasoningEffortLevel {
    if (budget <= 0) return 'none';
    if (budget <= 1024) return 'low';
    if (budget <= 8192) return 'medium';
    if (budget <= 24576) return 'high';
    if (budget <= 49152) return 'xhigh';
    return 'max';
  }
}
