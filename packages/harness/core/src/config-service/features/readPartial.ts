/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { getConfigValue } from '../index.js';
import { parseObjectGateValue } from './gateParseUtils.js';

// 【補足】このファイルの役割: Read ツールが大きなファイルを自動で部分読み込み（partial read＝切り詰め）するかを決める機能ゲート。
// 利用元: packages/harness/core/src/tools/read-file.ts（メインエージェント・TUI・ローカル CLI ホストのときだけ eligible=true で呼ぶ）。
// 判定の優先順位:
// 1. 環境変数 OPEN_READ_PARTIAL があれば最優先（'1' で有効、'0' で無効、それ以外は無効かつ source='invalid_env'）
// 2. 対象外（eligible=false）なら無効
// 3. 設定サービスの 'read_partial'（{ enabled: boolean } 形式）。読めない/無い/不正なら無効
// source は判定理由で、ログや計測で「なぜ有効/無効か」を追えるようにするためのもの。

export const READ_PARTIAL_FEATURE_GATE = 'read_partial';
export interface ReadPartialDecision {
  enabled: boolean;
  source: 'env' | 'invalid_env' | 'qcs' | 'missing' | 'invalid' | 'unavailable' | 'ineligible';
}

/** Synchronous cache lookup on each Read; never retains a previous enablement. （Read のたびに同期的にキャッシュを引く。以前の有効状態は保持しない） */
// 【補足】`ReadPartialDecision['source']` はインデックスアクセス型で、インターフェースの source プロパティの型
// （文字列リテラルのユニオン）を取り出している。off() は無効判定を作る小さなヘルパー。
export function resolveReadPartialGate(eligible: boolean): ReadPartialDecision {
  const env = process.env['OPEN_READ_PARTIAL'];
  if (env !== undefined) {
    return { enabled: env === '1', source: env === '0' || env === '1' ? 'env' : 'invalid_env' };
  }
  const off = (source: ReadPartialDecision['source']): ReadPartialDecision =>
    ({ enabled: false, source });
  if (!eligible) return off('ineligible');
  let raw: unknown;
  try { raw = getConfigValue(READ_PARTIAL_FEATURE_GATE); }
  catch { return off('unavailable'); }
  if (raw === undefined || raw === null) return off('missing');
  const value = parseObjectGateValue(raw);
  if (!value || typeof value['enabled'] !== 'boolean') return off('invalid');
  return { enabled: value['enabled'], source: 'qcs' };
}
