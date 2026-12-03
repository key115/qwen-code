/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/** Live evaluation settings, validated so a misconfigured run fails loudly. （live 評価の設定。設定ミスのある実行が明確に失敗するよう検証する。） */
// 【補足】このファイルの役割: live.test.ts が環境変数から実モデルの接続設定とケースの選択を読み取る。
// 単体テストは live-config.test.ts。「中途半端な設定は黙って無視せず例外にする」のが設計方針。

import type { LiveModel } from './harness.js';

const MODEL_FIELDS = ['BASE_URL', 'API_KEY', 'MODEL'] as const;

/**
 * The model configured under `prefix`, or `undefined` when none of its
 * variables is set. A partial set throws: a typo must not silently drop the
 * gating model and leave nothing measured.
 *
 * 日本語
 * `prefix` の下に設定されたモデル。そのどの変数も設定されていなければ `undefined`。
 * 一部だけ設定されている場合は例外を投げる: タイプミスで判定対象（gating）のモデルが黙って外れ、
 * 何も計測されないという事態を防ぐため。
 * 【補足】例: prefix = 'QWEN_GENERATED_UI_LIVE' なら、QWEN_GENERATED_UI_LIVE_BASE_URL /
 * _API_KEY / _MODEL の 3 つを読む。空文字は `|| undefined` で未設定扱いにする。
 * ラベルは `gating:<モデル ID>` のような形になり、レポートの Model 列に出る。
 */
export function modelFrom(
  env: Record<string, string | undefined>,
  prefix: string,
  label: string,
): LiveModel | undefined {
  const [baseUrl, apiKey, model] = MODEL_FIELDS.map(
    (field) => env[`${prefix}_${field}`] || undefined,
  );
  if (!baseUrl && !apiKey && !model) return undefined;
  const missing = MODEL_FIELDS.filter(
    (_, index) => ![baseUrl, apiKey, model][index],
  );
  if (missing.length) {
    throw new Error(
      `${prefix} is incomplete: set ${missing.map((field) => `${prefix}_${field}`).join(', ')}`,
    );
  }
  return {
    label: `${label}:${model}`,
    baseUrl: baseUrl!,
    apiKey: apiKey!,
    model: model!,
  };
}

/** The gating model (required) and the optional comparison model. （判定対象のモデル（必須）と、任意の比較用モデル。） */
export function liveModels(env: Record<string, string | undefined>) {
  const gating = modelFrom(env, 'QWEN_GENERATED_UI_LIVE', 'gating');
  if (!gating) {
    throw new Error(
      'QWEN_GENERATED_UI_LIVE=1 needs QWEN_GENERATED_UI_LIVE_BASE_URL, _API_KEY and _MODEL',
    );
  }
  const comparison = modelFrom(env, 'QWEN_GENERATED_UI_COMPARE', 'comparison');
  return comparison ? [gating, comparison] : [gating];
}

/** The selected case names; every name must exist. Empty selects all. （選択されたケース名。すべて実在する名前でなければならない。空ならすべてを選ぶ。） */
// 【補足】戻り値は available の並び順を保つ（指定した順ではない）。未知の名前があれば例外を投げる。
export function selectCases(available: string[], raw = ''): string[] {
  const selected = raw
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean);
  const unknown = selected.filter((name) => !available.includes(name));
  if (unknown.length) {
    throw new Error(
      `unknown QWEN_GENERATED_UI_LIVE_CASES: ${unknown.join(', ')} (available: ${available.join(', ')})`,
    );
  }
  return selected.length
    ? available.filter((name) => selected.includes(name))
    : available;
}
