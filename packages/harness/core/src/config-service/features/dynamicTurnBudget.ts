/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Model } from '../../provider/model/model.js';
import { QODER_PROVIDER_ID } from '../../provider/modelProvider.js';
import { runLogger } from '../../utils/runLogger.js';
import {
  ensureConfigReadyForRequest,
  getConfigValue,
  subscribeConfigValue,
} from '../index.js';
import { parseObjectGateValue } from './gateParseUtils.js';

// 【補足】このファイルの役割: 動的ターン予算（dynamic turn budget＝エージェントループのターン数に段階的な上限を設け、
// 節目ごとにモデルへ残り予算の案内を差し込む仕組み）の機能ゲート 'dynamic_turn_budget' を解釈する。
// モデルごとに有効化と段階上限（limits）を指定できる。対象は Qoder プロバイダーのモデルのみ。
// 利用元: packages/harness/core/src/core/turn-budget-reminders.ts（メインエージェントのクエリ開始時に
// resolveDynamicTurnLimits() を呼び、得られた上限を turn-budget.ts の createDynamicTurnBudget() に渡す）。

export const DYNAMIC_TURN_BUDGET_GATE = 'dynamic_turn_budget';
// 【補足】モデル設定で limits が省略されたときの既定の段階上限（ターン数）。
export const DEFAULT_DYNAMIC_TURN_LIMITS: readonly number[] = [24, 48, 96, 192, 384];

// 【補足】解析結果。キーはモデルキー（model.key）、値はそのモデルの段階上限（昇順の正の整数配列）。
interface DynamicTurnBudgetConfig {
  readonly models: Readonly<Record<string, readonly number[]>>;
}

// 【補足】期待するペイロード例:
//   { "enabled": true, "models": { "<modelKey>": { "enabled": true, "limits": [24, 48, 96] } } }
// 全体の enabled が true でなければ undefined（機能無効）。モデルごとのエントリは、
// キーが空/前後空白付き、enabled !== true、limits が空・非整数・0 以下・狭義単調増加でない、のいずれかなら
// そのモデルだけ黙ってスキップ（他のモデルは有効のまま）。limits は [...limits] でコピーして外部からの変更を防ぐ。
function parseConfig(value: unknown): DynamicTurnBudgetConfig | undefined {
  const record = parseObjectGateValue(value);
  if (record?.['enabled'] !== true) return undefined;
  const models = record['models'];
  if (!models || typeof models !== 'object' || Array.isArray(models))
    return undefined;
  const enabledModels: Array<[string, number[]]> = [];
  for (const [key, policy] of Object.entries(models)) {
    if (
      !key ||
      key.trim() !== key ||
      !policy ||
      typeof policy !== 'object' ||
      Array.isArray(policy) ||
      policy.enabled !== true
    )
      continue;
    const limits =
      policy.limits === undefined ? DEFAULT_DYNAMIC_TURN_LIMITS : policy.limits;
    if (
      !Array.isArray(limits) ||
      limits.length === 0 ||
      !limits.every(
        (limit, index) =>
          Number.isSafeInteger(limit) &&
          limit > 0 &&
          (index === 0 || limit > limits[index - 1]),
      )
    )
      continue;
    enabledModels.push([key, [...limits]]);
  }
  return { models: Object.fromEntries(enabledModels) };
}

/** Resolve against the selected Qoder model, then freeze the limits for one query. （選択中の Qoder モデルに対して解決し、1 回のクエリの間は上限を固定する） */
// 【補足】処理の流れ:
// 1. Qoder プロバイダー以外のモデルなら undefined（機能対象外）。
// 2. ensureConfigReadyForRequest() でこのリクエスト用の設定準備を待つ。失敗した場合、
//    中断（AbortSignal）が原因なら throwIfAborted() で例外を再送出し、それ以外は警告して undefined（機能を使わない）。
// 3. 最新値を解析し、モデルキーが設定に含まれていれば（Object.hasOwn でプロトタイプ由来キーを除外）その上限を返す。
export async function resolveDynamicTurnLimits(
  model: Model,
  signal?: AbortSignal,
): Promise<readonly number[] | undefined> {
  if (model.source !== QODER_PROVIDER_ID) return undefined;
  try {
    await ensureConfigReadyForRequest({ signal });
  } catch (error) {
    signal?.throwIfAborted();
    runLogger.warn(
      '[config-service] Dynamic turn budget configuration unavailable',
      error,
    );
    return undefined;
  }
  const config = parseConfig(getConfigValue(DYNAMIC_TURN_BUDGET_GATE));
  return config && Object.hasOwn(config.models, model.key)
    ? config.models[model.key]
    : undefined;
}

// 【補足】購読は解析結果をログに出すだけ（`...config` はスプレッド構文でオブジェクトのプロパティを展開）。
export function registerDynamicTurnBudgetFeature(): void {
  subscribeConfigValue(DYNAMIC_TURN_BUDGET_GATE, (value) => {
    const config = parseConfig(value);
    runLogger.log(
      '[config-service] dynamic_turn_budget feature gate value received',
      {
        enabled: config !== undefined,
        ...config,
      },
    );
  });
}
