/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { runLogger } from '../../utils/runLogger.js';
import { getConfigValue, subscribeConfigValue } from '../index.js';
import { clamp, parseBoolean, parseFiniteInteger } from './gateParseUtils.js';

// 【補足】このファイルの役割: モデル応答ストリーミングの診断ログ（一定間隔・一定チャンク数ごとの進捗記録や、
// エラー時のリソーススナップショット）を出すかどうかの機能ゲート 'model_stream_diagnostics' を解釈する。
// 【推測】現時点でこのリポジトリ内に getModelStreamDiagnosticsConfig() の本番コードからの呼び出しは見当たらない
// （features/index.ts での登録とテストのみ）。

export const MODEL_STREAM_DIAGNOSTICS_GATE = 'model_stream_diagnostics';

// 【補足】progressIntervalMs: 進捗ログの時間間隔（ミリ秒）。progressChunkEvery: 何チャンクごとに進捗ログを出すか。
// includeResourceSnapshotOnError: エラー時にメモリ等のリソース状況を記録するか。
export interface ModelStreamDiagnosticsConfig {
  enabled: boolean;
  progressIntervalMs: number;
  progressChunkEvery: number;
  includeResourceSnapshotOnError: boolean;
}

export const DEFAULT_MODEL_STREAM_DIAGNOSTICS_CONFIG: ModelStreamDiagnosticsConfig =
  {
    enabled: false,
    progressIntervalMs: 15_000,
    progressChunkEvery: 128,
    includeResourceSnapshotOnError: true,
  };

// 【補足】設定値が極端でも暴走しないよう、clamp() で収める上下限。
const MIN_PROGRESS_INTERVAL_MS = 1_000;
const MAX_PROGRESS_INTERVAL_MS = 300_000;
const MIN_PROGRESS_CHUNK_EVERY = 1;
const MAX_PROGRESS_CHUNK_EVERY = 10_000;

let currentGateValue: ModelStreamDiagnosticsConfig =
  DEFAULT_MODEL_STREAM_DIAGNOSTICS_CONFIG;
// 【補足】前回解析した生の値。同じ値なら再解析を省くための簡易キャッシュ（参照/値の === 比較）。
let lastResolvedRawValue: unknown;

// 【補足】受け付ける形:
// - null/undefined/空文字 → 既定値
// - 真偽値または 'true'/'1' 等の文字列 → 既定値の enabled だけ差し替え
// - JSON オブジェクト（文字列でも可）→ 各フィールドを snake_case → camelCase（→ 別名）の順で探し、
//   無ければ既定値。数値は上下限で clamp する
// - それ以外（JSON 解析失敗・数値 2 など）→ undefined（不正）
function parseGateValue(
  value: unknown,
): ModelStreamDiagnosticsConfig | undefined {
  if (value == null) {
    return DEFAULT_MODEL_STREAM_DIAGNOSTICS_CONFIG;
  }

  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '') return DEFAULT_MODEL_STREAM_DIAGNOSTICS_CONFIG;
    const enabled = parseBoolean(trimmed);
    if (enabled !== undefined) {
      return { ...DEFAULT_MODEL_STREAM_DIAGNOSTICS_CONFIG, enabled };
    }
    try {
      value = JSON.parse(trimmed);
    } catch {
      return undefined;
    }
  }

  const enabled = parseBoolean(value);
  if (enabled !== undefined) {
    return { ...DEFAULT_MODEL_STREAM_DIAGNOSTICS_CONFIG, enabled };
  }

  if (typeof value !== 'object' || value === null) {
    return undefined;
  }

  const record = value as Record<string, unknown>;
  const parsedEnabled =
    parseBoolean(record['enabled']) ??
    DEFAULT_MODEL_STREAM_DIAGNOSTICS_CONFIG.enabled;
  const parsedIncludeResourceSnapshotOnError =
    parseBoolean(record['include_resource_snapshot_on_error']) ??
    parseBoolean(record['includeResourceSnapshotOnError']) ??
    parseBoolean(record['resourceSnapshotOnError']) ??
    DEFAULT_MODEL_STREAM_DIAGNOSTICS_CONFIG.includeResourceSnapshotOnError;
  const progressIntervalMs =
    parseFiniteInteger(record['progress_interval_ms']) ??
    parseFiniteInteger(record['progressIntervalMs']) ??
    DEFAULT_MODEL_STREAM_DIAGNOSTICS_CONFIG.progressIntervalMs;
  const progressChunkEvery =
    parseFiniteInteger(record['progress_chunk_every']) ??
    parseFiniteInteger(record['progressChunkEvery']) ??
    DEFAULT_MODEL_STREAM_DIAGNOSTICS_CONFIG.progressChunkEvery;

  return {
    enabled: parsedEnabled,
    progressIntervalMs: clamp(
      progressIntervalMs,
      MIN_PROGRESS_INTERVAL_MS,
      MAX_PROGRESS_INTERVAL_MS,
    ),
    progressChunkEvery: clamp(
      progressChunkEvery,
      MIN_PROGRESS_CHUNK_EVERY,
      MAX_PROGRESS_CHUNK_EVERY,
    ),
    includeResourceSnapshotOnError: parsedIncludeResourceSnapshotOnError,
  };
}

/**
 * Resolve the effective gate config, tolerating reads that happen before a
 * config source exists. getConfigValue() returns undefined on those early
 * startup paths; the guard below then short-circuits and leaves currentGateValue
 * untouched, so callers keep getting the safe default (enabled: false) instead of
 * a throw. Once the source is installed the subscription in
 * registerModelStreamDiagnosticsFeature() — or the next resolve call — picks up
 * the real value, making this default-safe and eventually-correct.
 *
 * 日本語
 * 有効なゲート設定を解決する。設定ソースが存在する前の読み取りも許容する。そうした起動初期の経路では
 * getConfigValue() が undefined を返し、下のガードで処理を打ち切って currentGateValue を変更しないので、
 * 呼び出し側は例外ではなく安全な既定値（enabled: false）を受け取り続ける。ソースが導入されると、
 * registerModelStreamDiagnosticsFeature() の購読（または次回の解決呼び出し）が実際の値を取り込む。
 * これにより「既定では安全、いずれ正しくなる（eventually-correct）」動作になる。
 */
function resolveCurrentGateValue(): ModelStreamDiagnosticsConfig {
  const freshValue = getConfigValue(MODEL_STREAM_DIAGNOSTICS_GATE);
  if (freshValue !== undefined && freshValue !== lastResolvedRawValue) {
    lastResolvedRawValue = freshValue;
    const parsed = parseGateValue(freshValue);
    if (parsed !== undefined) {
      currentGateValue = parsed;
    }
  }
  return currentGateValue;
}

export function getModelStreamDiagnosticsConfig(): ModelStreamDiagnosticsConfig {
  return resolveCurrentGateValue();
}

// 【補足】更新を購読する。undefined は無視、不正値は警告して前回値を維持、有効な値なら反映してログを出す。
export function registerModelStreamDiagnosticsFeature(): void {
  subscribeConfigValue(MODEL_STREAM_DIAGNOSTICS_GATE, (value) => {
    if (value === undefined) {
      return;
    }

    const parsed = parseGateValue(value);
    if (parsed === undefined) {
      runLogger.warn(
        '[config-service] Ignoring invalid model_stream_diagnostics feature gate value',
        { value },
      );
      return;
    }

    currentGateValue = parsed;
    runLogger.log(
      '[config-service] model_stream_diagnostics feature gate value received',
      {
        enabled: parsed.enabled,
        progressIntervalMs: parsed.progressIntervalMs,
        progressChunkEvery: parsed.progressChunkEvery,
        includeResourceSnapshotOnError:
          parsed.includeResourceSnapshotOnError,
      },
    );
  });
}

/** @internal test-only （テスト専用） */
export function _resetModelStreamDiagnosticsFeatureForTesting(): void {
  currentGateValue = DEFAULT_MODEL_STREAM_DIAGNOSTICS_CONFIG;
  lastResolvedRawValue = undefined;
}
