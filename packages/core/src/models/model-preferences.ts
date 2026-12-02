/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: モデルごとのユーザー設定（設定キー model.preferences）
// ── 推論（reasoning）の有効／無効・推論の強さ（effort）・コンテキストウィンドウサイズ ── を扱う。
// - getModelPreferenceKey: 設定を保存する際のキー（認証種別 + モデル ID + エンドポイントのハッシュ）
// - readModelPreference / copyModelPreferences: 保存値を検証して正規化したコピーを作る
// - resolveModelPreferenceReasoning: 既定値・保存値・フォールバックから最終的な推論設定を決める
// 主な呼び出し元: packages/core/src/config/config.ts（applyModelPreferences 等）、
// packages/cli/src/acp-integration/acpAgent.ts・session/Session.ts（copyModelPreferences）。
import { createHash } from 'node:crypto';
import type { ContentGeneratorConfig } from '../core/contentGenerator.js';
import {
  normalizeReasoningEffort,
  type ReasoningEffort,
} from '../core/reasoning-effort.js';
import { stripRuntimeSnapshotPrefix } from '../utils/runtimeModelPrefix.js';

export interface ModelPreference {
  reasoning?: { enabled?: boolean; effort?: ReasoningEffort };
  contextWindow?: number;
}

// 【補足】キー（getModelPreferenceKey の戻り値）→ 設定値 のマップ型。
// Record<string, T> は Java の Map<String, T> に相当するオブジェクト型。Partial で値が
// undefined でもよいことを、Readonly で変更不可であることを表している。
export type ModelPreferences = Readonly<
  Partial<Record<string, ModelPreference>>
>;

// 【補足】設定のキーを作る。形式: "<authType>/<URL エンコードしたモデル ID>[#<endpoint の SHA-256>]"。
// モデル ID からはランタイムスナップショットの接頭辞を除く。同じモデル ID でも接続先（endpoint）が
// 違えば別の設定として保存できるよう、エンドポイントをハッシュ化して付ける（URL をそのまま
// キーにしないので、設定ファイルにエンドポイントが平文で残らない【推測】）。
export function getModelPreferenceKey(
  authType: string,
  modelId: string,
  endpoint: string | undefined,
): string {
  const id = encodeURIComponent(stripRuntimeSnapshotPrefix(modelId));
  const suffix = endpoint
    ? `#${createHash('sha256').update(endpoint).digest('hex')}`
    : '';
  return `${authType}/${id}${suffix}`;
}

// 【補足】保存されている設定値を検証し、有効な項目だけを含む新しいオブジェクトを返す。
// - reasoning.enabled は boolean のときだけ、effort は normalizeReasoningEffort で正規化できたときだけ採用
// - contextWindow は正の安全な整数のときだけ採用
// 有効な項目が 1 つも無ければ undefined。
// 【補足】`...(cond ? { enabled } : {})` は条件付きでプロパティを追加するスプレッド構文の定番パターン。
export function readModelPreference(
  preference: ModelPreference | undefined,
): ModelPreference | undefined {
  const enabled = preference?.reasoning?.enabled;
  const effort = normalizeReasoningEffort(preference?.reasoning?.effort);
  const window = preference?.contextWindow;
  const copy: ModelPreference = {};
  if (typeof enabled === 'boolean' || effort !== undefined) {
    copy.reasoning = {
      ...(typeof enabled === 'boolean' ? { enabled } : {}),
      ...(effort ? { effort } : {}),
    };
  }
  if (
    typeof window === 'number' &&
    Number.isSafeInteger(window) &&
    window > 0
  ) {
    copy.contextWindow = window;
  }
  return copy.reasoning || copy.contextWindow !== undefined ? copy : undefined;
}

// 【補足】設定マップ全体を検証済みコピーにする。"/" を含まないキー（getModelPreferenceKey の
// 形式でないもの）と、有効な値が残らない項目は捨てる。
export function copyModelPreferences(
  preferences: ModelPreferences | undefined,
): ModelPreferences {
  const values: Record<string, ModelPreference> = {};
  for (const [key, preference] of Object.entries(preferences ?? {})) {
    if (!key.includes('/')) continue;
    const copy = readModelPreference(preference);
    if (copy) values[key] = copy;
  }
  return values;
}

// 【補足】最終的な推論（reasoning）設定を決める。戻り値 false は「推論を無効化」。
// 引数: baseline = 設定の既定値、preference = ユーザーが保存した値、fallback = 既定の effort
// （'none' は無効を意味する）、canDisable = モデルが推論の無効化を許すか、capability = モデルの既定動作。
// 判定順:
// 1. 無効化可能で、ユーザーが明示的に無効にした（またはユーザー設定が無く fallback が 'none'）なら false。
// 2. ユーザーが明示的に有効にしたなら baseline が無くても {} から始める。
// 3. effort は「保存値 → fallback → （明示的に有効化され、既定では推論しないモデルなら）モデル既定の effort」
//    の優先順で決める（`??` は左辺が null/undefined のときだけ右辺を使う）。
// 4. effort が決まり、推論が無効でなければ effort を上書きしたコピーを返す。
// 呼び出し元: packages/core/src/config/config.ts の applyModelPreferences()。
export function resolveModelPreferenceReasoning(
  baseline: ContentGeneratorConfig['reasoning'],
  preference: ModelPreference['reasoning'],
  fallback: ReasoningEffort | 'none' | undefined,
  canDisable: boolean,
  capability?: { defaultEnabled?: boolean; defaultEffort?: ReasoningEffort },
): ContentGeneratorConfig['reasoning'] {
  const savedEffort = normalizeReasoningEffort(preference?.effort);
  const enabled = preference?.enabled;
  if (
    canDisable &&
    (enabled === false ||
      (enabled === undefined &&
        savedEffort === undefined &&
        fallback === 'none'))
  ) {
    return false;
  }
  const reasoning = enabled === true ? baseline || {} : baseline;
  const effort =
    savedEffort ??
    (fallback === 'none' ? undefined : fallback) ??
    (enabled === true &&
    reasoning &&
    reasoning.effort === undefined &&
    capability?.defaultEnabled === false
      ? capability.defaultEffort
      : undefined);
  return effort && reasoning !== false ? { ...reasoning, effort } : reasoning;
}
