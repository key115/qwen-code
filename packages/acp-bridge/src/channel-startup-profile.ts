/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ACP エージェント子プロセスが initialize 応答の `_meta` に載せて返す
// 「起動プロファイル」（各起動フェーズの所要ミリ秒）を検証し、OpenTelemetry 等のテレメトリー
// 属性（BridgeTelemetryAttributes）に変換する。
// - 送信側: packages/cli/src/acp-integration/acpAgent.ts（子プロセス側で計測して _meta に格納）。
// - 受信側: channel-startup.ts がハンドシェイク後に getChannelStartupProfileAttributes を呼ぶ。
// 子プロセスから届く値は信用できない入力として扱い、型・範囲を 1 つずつ検証してから採用する。
import {
  CHANNEL_STARTUP_PROFILE_META_KEY,
  CHANNEL_STARTUP_PROFILE_VERSION,
  type ChannelStartupProfileV1,
} from './bridgeTypes.js';
import type { BridgeTelemetryAttributes } from './bridgeOptions.js';

// 【補足】1 フェーズの所要時間として受け付ける上限（10 分）。これを超える値や負の値は異常値として捨てる。
const MAX_PROFILE_DURATION_MS = 600_000;
const ATTRIBUTE_PREFIX = 'qwen-code.daemon.acp_startup';

type ProfileDurations = Record<string, number>;

// 【補足】`value is Record<...>` は型ガード（type guard）。true を返した場合、呼び出し側では
// value がその型に絞り込まれる（Java の instanceof パターンマッチに近い）。配列と null は除外する。
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// 【補足】有限・非負・上限以下の数値だけを返し、それ以外は undefined にする。
function readDuration(
  source: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = source[key];
  return typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= MAX_PROFILE_DURATION_MS
    ? value
    : undefined;
}

// 【補足】指定キーの所要時間をまとめて読む。1 つでも欠落・不正があれば complete=false にするが、
// 読めた値は values に残す（部分的なプロファイルでも可能な限りテレメトリーに載せるため）。
function readDurations(
  source: unknown,
  keys: readonly string[],
): { values: ProfileDurations; complete: boolean } {
  if (!isRecord(source)) {
    return { values: {}, complete: false };
  }
  const values: ProfileDurations = {};
  let complete = true;
  for (const key of keys) {
    const value = readDuration(source, key);
    if (value === undefined) {
      complete = false;
    } else {
      values[key] = value;
    }
  }
  return { values, complete };
}

// 【補足】キー名を camelCase から snake_case に変換して属性に追加する。
// 例: group='phase', key='argsParseMs' → 'qwen-code.daemon.acp_startup.phase.args_parse_ms'。
// unattributedMs（どのフェーズにも帰属しない時間）は別名（child.unattributed_ms）で入れるので除外する。
function addDurationAttributes(
  attributes: BridgeTelemetryAttributes,
  group: 'phase' | 'config',
  values: ProfileDurations,
): void {
  for (const [key, value] of Object.entries(values)) {
    if (group === 'phase' && key === 'unattributedMs') continue;
    const attributeKey = key.replace(
      /[A-Z]/g,
      (letter) => `_${letter.toLowerCase()}`,
    );
    attributes[`${ATTRIBUTE_PREFIX}.${group}.${attributeKey}`] = value;
  }
}

// 【補足】子プロセス起動の主要フェーズ名。`as const` で各要素をリテラル型として固定し、
// `satisfies` で「すべて ChannelStartupProfileV1['phases'] のキーであること」をコンパイル時に検査する
// （型を広げずに検査だけ行う TypeScript 4.9+ の構文。Java には直接の対応物がない）。
const PHASE_KEYS = [
  'processToProfilerReadyMs',
  'geminiImportMs',
  'argsParseMs',
  'settingsLoadMs',
  'configConstructionMs',
  'appInitializationMs',
  'acpImportMs',
  'bootstrapConfigInitializationMs',
  'transportSetupMs',
  'initializeHandlerMs',
  'unattributedMs',
] as const satisfies ReadonlyArray<keyof ChannelStartupProfileV1['phases']>;

// 【補足】設定（Config）初期化の内訳フェーズ名。同様に型で bridgeTypes.ts の定義と同期させている。
const CONFIG_KEYS = [
  'extensionsInitialMs',
  'hooksMs',
  'skillsMs',
  'extensionsFinalMs',
  'hierarchicalMemoryMs',
  'toolRegistryMs',
  'ripgrepProbeMs',
  'toolWarmupMs',
  'otherMs',
] as const satisfies ReadonlyArray<keyof ChannelStartupProfileV1['config']>;

// 【補足】initialize 応答から起動プロファイルを取り出してテレメトリー属性を作る。
// - response: 子プロセスからの initialize 応答（未検証のまま unknown で受け取る）。
// - receivedAtEpochMs: デーモンが応答を受信した時刻（エポックミリ秒）。
// - initializeTimeoutMs: initialize のタイムアウト。転送時間の妥当性チェックの上限に使う。
// 戻り値: プロファイルが無い/バージョン違いなら undefined。それ以外は属性オブジェクト。
// profile.complete は、子が complete=true を申告し、かつ全キーが妥当な場合だけ true になる。
// response_transport_ms（子が応答を組み立ててから受信までの時間）は、時計のずれで負になったり
// 異常に大きくなったりし得るので、0〜initializeTimeoutMs の範囲にある場合だけ記録する。
export function getChannelStartupProfileAttributes(
  response: unknown,
  receivedAtEpochMs: number,
  initializeTimeoutMs: number,
): BridgeTelemetryAttributes | undefined {
  if (!isRecord(response) || !isRecord(response['_meta'])) {
    return undefined;
  }
  const profile = response['_meta'][CHANNEL_STARTUP_PROFILE_META_KEY];
  if (!isRecord(profile) || profile['v'] !== CHANNEL_STARTUP_PROFILE_VERSION) {
    return undefined;
  }

  const phases = readDurations(profile['phases'], PHASE_KEYS);
  const config = readDurations(profile['config'], CONFIG_KEYS);
  const processToResponseMs = readDuration(profile, 'processToResponseMs');
  const responseBuiltAtEpochMs = profile['responseBuiltAtEpochMs'];
  const childComplete = profile['complete'] === true;
  const validResponseEpoch =
    typeof responseBuiltAtEpochMs === 'number' &&
    Number.isFinite(responseBuiltAtEpochMs) &&
    responseBuiltAtEpochMs >= 0;
  const effectiveComplete =
    childComplete &&
    phases.complete &&
    config.complete &&
    processToResponseMs !== undefined &&
    validResponseEpoch;

  const attributes: BridgeTelemetryAttributes = {
    [`${ATTRIBUTE_PREFIX}.profile.version`]: CHANNEL_STARTUP_PROFILE_VERSION,
    [`${ATTRIBUTE_PREFIX}.profile.complete`]: effectiveComplete,
  };
  if (processToResponseMs !== undefined) {
    attributes[`${ATTRIBUTE_PREFIX}.child.process_to_response_ms`] =
      processToResponseMs;
  }
  if (phases.values['unattributedMs'] !== undefined) {
    attributes[`${ATTRIBUTE_PREFIX}.child.unattributed_ms`] =
      phases.values['unattributedMs'];
  }
  addDurationAttributes(attributes, 'phase', phases.values);
  addDurationAttributes(attributes, 'config', config.values);

  if (validResponseEpoch) {
    const transportMs = receivedAtEpochMs - responseBuiltAtEpochMs;
    if (
      Number.isFinite(transportMs) &&
      transportMs >= 0 &&
      transportMs <= initializeTimeoutMs
    ) {
      attributes[`${ATTRIBUTE_PREFIX}.response_transport_ms`] = transportMs;
    }
  }

  return attributes;
}
