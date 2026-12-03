/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { BRAND_FIXED_ENV_PREFIX } from '../../config/brand.js';

import { runLogger } from '../../utils/runLogger.js';
import { getConfigValue, subscribeConfigValue } from '../index.js';
import { parseBoolean, parseObjectGateValue } from './gateParseUtils.js';

/**
 * QCS: { enabled: false, transports: ['legacy'], min_body_chars: 4096, level: 1 }.
 * The retired 'http' entry is still accepted from QCS and ignored.
 * QWEN_ZSTD_REQUEST_BODIES=1/0 overrides rollout targeting; LEVEL and MIN_CHARS
 * use QWEN_ZSTD_REQUEST_BODY_* variables and otherwise inherit the QCS values.
 * Thresholds count UTF-16 code units in the final body (String.length).
 * Compression levels 1–22 are supported; level 1 favors request latency.
 *
 * 日本語
 * QCS の値の形: { enabled: false, transports: ['legacy'], min_body_chars: 4096, level: 1 }。
 * 廃止された 'http' エントリは QCS から来ても受け付けるが無視する。
 * QWEN_ZSTD_REQUEST_BODIES=1/0 は展開対象の指定（rollout targeting）を上書きする。LEVEL と MIN_CHARS は
 * QWEN_ZSTD_REQUEST_BODY_* 環境変数を使い、未設定なら QCS の値を引き継ぐ。
 * しきい値は最終的なリクエストボディの UTF-16 コード単位数（String.length）で数える。
 * 圧縮レベルは 1〜22 に対応し、レベル 1 はリクエストの遅延（latency）を優先する。
 *
 * 【補足】このファイルの役割: モデル API へのリクエストボディを zstd（Zstandard）で圧縮するかの機能ゲート
 * 'model_request_zstd' を解釈する。QWEN_ は既定ブランドでの BRAND_FIXED_ENV_PREFIX の値。
 * 【推測】現時点でこのリポジトリ内に getModelRequestZstdConfig() の本番コードからの呼び出しは見当たらない
 * （features/index.ts での登録とテストのみ）。
 */
export const MODEL_REQUEST_ZSTD_GATE = 'model_request_zstd';
// 【補足】圧縮対象の通信アダプター種別。現在は 'legacy' のみ（'http' は廃止済み）。
export type ZstdModelTransport = 'legacy';

// 【補足】解決済みの圧縮設定。source は値の出所（既定値 / QCS / 環境変数で 1 つ以上上書き）。
export interface ModelRequestZstdConfig {
  readonly enabled: boolean;
  readonly transports: readonly ZstdModelTransport[];
  /** Final request body String.length, measured in UTF-16 code units. （最終的なリクエストボディの String.length。UTF-16 コード単位で数える） */
  readonly minBodyChars: number;
  readonly level: number;
  readonly source: 'default' | 'qcs' | 'env';
}

const DEFAULT_CONFIG: ModelRequestZstdConfig = {
  enabled: false,
  transports: ['legacy'],
  minBodyChars: 4096,
  level: 1,
  source: 'default',
};
// 【補足】最後に有効だった QCS 設定と、警告済みの不正な環境変数値（変数名 → 値）。
// 同じ不正値で毎リクエスト警告ログが出るのを防ぐ重複抑止用。
let currentConfig = DEFAULT_CONFIG;
const invalidEnvironmentValues = new Map<string, string>();

// 【補足】数値または数値文字列を、[min, max] 範囲内の安全な整数として解釈する（範囲外・小数・空文字は undefined）。
// `max = Number.MAX_SAFE_INTEGER` はデフォルト引数（Java のオーバーロードの代わり）。
function integer(
  value: unknown,
  min: number,
  max = Number.MAX_SAFE_INTEGER,
): number | undefined {
  if (typeof value !== 'number' && typeof value !== 'string') return undefined;
  if (typeof value === 'string' && value.trim() === '') return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= min && parsed <= max
    ? parsed
    : undefined;
}

// 【補足】QCS 値を解析する。null/undefined/空文字 → 既定値。各フィールドは省略時に既定値を使うが、
// 指定されていて不正（enabled が真偽値でない、範囲外の数値、transports に 'legacy'/'http' 以外）なら
// 全体を undefined（不正）とする。'http' は検証では許容し、結果からは filter で取り除く。
function parseConfig(value: unknown): ModelRequestZstdConfig | undefined {
  if (value == null || value === '') return DEFAULT_CONFIG;
  const record = parseObjectGateValue(value);
  if (!record) return undefined;
  const enabled =
    record['enabled'] === undefined ? false : parseBoolean(record['enabled']);
  const minBodyChars =
    record['min_body_chars'] === undefined
      ? DEFAULT_CONFIG.minBodyChars
      : integer(record['min_body_chars'], 1);
  const level =
    record['level'] === undefined
      ? DEFAULT_CONFIG.level
      : integer(record['level'], 1, 22);
  const transports = record['transports'] ?? DEFAULT_CONFIG.transports;
  if (
    enabled === undefined ||
    minBodyChars === undefined ||
    level === undefined ||
    !Array.isArray(transports) ||
    !transports.every(
      (transport: unknown) => transport === 'legacy' || transport === 'http',
    )
  )
    return undefined;
  return {
    enabled,
    minBodyChars,
    level,
    transports: transports.filter(
      (transport): transport is ZstdModelTransport => transport === 'legacy',
    ),
    source: 'qcs',
  };
}

// 【補足】環境変数 name を parse で解釈して返すジェネリック関数（<T> は戻り値の型パラメーター）。
// 未設定なら undefined。不正値なら undefined を返し、同じ不正値については初回だけ警告する。
// 正しい値になったら警告記録を消し、次に不正値になったとき再び警告できるようにする。
function environmentOverride<T>(
  name: string,
  parse: (value: string) => T | undefined,
): T | undefined {
  const raw = process.env[name];
  if (raw === undefined) return undefined;
  const parsed = parse(raw);
  if (parsed === undefined) {
    if (invalidEnvironmentValues.get(name) !== raw) {
      invalidEnvironmentValues.set(name, raw);
      runLogger.warn(`[config-service] Ignoring invalid ${name} value`);
    }
  } else {
    invalidEnvironmentValues.delete(name);
  }
  return parsed;
}

/** Snapshot once per logical request; retries must use the same policy. （論理リクエストごとに 1 回スナップショットを取ること。リトライは同じポリシーを使わなければならない） */
// 【補足】処理の流れ:
// 1. 最新の QCS 値を解析し、有効なら currentConfig を更新（不正なら前回値を維持）
// 2. 3 つの環境変数（有効/無効、最小文字数、レベル）を個別に読み、指定があればフィールド単位で上書き
// 3. 環境変数で明示的に有効化された場合は、transports を QCS の対象指定に関係なく全対応アダプターにする
// 4. 環境変数で 1 つでも上書きしたら source は 'env'
// transports は配列をコピーして返し、呼び出し側が変更しても内部状態に影響しないようにしている。
export function getModelRequestZstdConfig(): ModelRequestZstdConfig {
  const fresh = getConfigValue(MODEL_REQUEST_ZSTD_GATE);
  const parsed = parseConfig(fresh);
  if (parsed) currentConfig = parsed;
  const enabled = environmentOverride(
    `${BRAND_FIXED_ENV_PREFIX}ZSTD_REQUEST_BODIES`,
    parseBoolean,
  );
  const minBodyChars = environmentOverride(
    `${BRAND_FIXED_ENV_PREFIX}ZSTD_REQUEST_BODY_MIN_CHARS`,
    (value) => integer(value, 1),
  );
  const level = environmentOverride(
    `${BRAND_FIXED_ENV_PREFIX}ZSTD_REQUEST_BODY_LEVEL`,
    (value) => integer(value, 1, 22),
  );
  return {
    ...currentConfig,
    enabled: enabled ?? currentConfig.enabled,
    // An explicit enable covers every supported adapter, independently of rollout targeting.
    // 明示的な有効化は、展開対象の指定とは無関係に、対応するすべてのアダプターに適用される。
    transports:
      enabled === true
        ? [...DEFAULT_CONFIG.transports]
        : [...currentConfig.transports],
    minBodyChars: minBodyChars ?? currentConfig.minBodyChars,
    level: level ?? currentConfig.level,
    source:
      enabled !== undefined || minBodyChars !== undefined || level !== undefined
        ? 'env'
        : currentConfig.source,
  };
}

// 【補足】更新を購読する。undefined（削除）は parseConfig で既定値になり、既定値に戻る。不正値は警告して無視。
export function registerModelRequestZstdFeature(): void {
  subscribeConfigValue(MODEL_REQUEST_ZSTD_GATE, (value) => {
    const parsed = parseConfig(value);
    if (!parsed) {
      runLogger.warn(
        '[config-service] Ignoring invalid model_request_zstd feature gate value',
      );
      return;
    }
    currentConfig = parsed;
    runLogger.log(
      '[config-service] model_request_zstd feature gate value received',
      parsed,
    );
  });
}
