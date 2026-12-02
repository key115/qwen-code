/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { performance } from 'node:perf_hooks';
import {
  CHANNEL_STARTUP_PROFILE_VERSION,
  type ChannelStartupProfileV1,
} from '@qwen-code/acp-bridge/bridgeTypes';

// 【補足】このファイルの役割: ACP モード（`qwen --acp`、IDE やチャネル連携から子プロセスとして起動される形態）の
// 起動処理の各段階に時刻マークを打ち、所要時間のプロファイル（ChannelStartupProfileV1）を組み立てる。
// 流れ:
//   1. cli.ts が `--acp` 起動時だけ動的 import して initializeAcpStartupProfiler() を呼ぶ（それ以外では無効のまま）。
//   2. 起動経路の各所（cli.ts、llm.tsx、acp-integration/acpAgent.ts）が markAcpStartup() で時刻を記録する。
//      Config 初期化中の内部イベントは llm.tsx から recordAcpConfigStartupEvent() 経由で届く。
//   3. acpAgent.ts の initialize ハンドラーが応答を作った直後に buildAndFreezeAcpStartupProfile() を呼び、
//      クライアントが要求していればその結果を応答の _meta に載せる。以降は凍結（frozen）され記録しない。
// 時刻は performance.now()（プロセス開始（timeOrigin）からの経過ミリ秒、高精度・単調増加）を使う。
// 状態はモジュールスコープの変数（let）で持つ。Java でいう static フィールドを持つシングルトンに相当する。

// 【補足】記録できるマーク名を文字列リテラルのユニオン型で列挙する（Java の enum に相当する役割を型だけで表す）。
// 原則として xxxStart / xxxEnd の対で、差分が各段階の所要時間になる。
export type AcpStartupMark =
  | 'profilerReady'
  | 'geminiImportStart'
  | 'geminiImportEnd'
  | 'argsParseStart'
  | 'argsParseEnd'
  | 'settingsLoadStart'
  | 'settingsLoadEnd'
  | 'configConstructionStart'
  | 'configConstructionEnd'
  | 'appInitializationStart'
  | 'appInitializationEnd'
  | 'acpImportStart'
  | 'acpImportEnd'
  | 'bootstrapConfigInitializationStart'
  | 'bootstrapConfigInitializationEnd'
  | 'transportSetupStart'
  | 'transportSetupEnd'
  | 'initializeHandlerStart'
  | 'initializeHandlerEnd'
  | 'responseBuilt'
  | 'extensionsInitialStart'
  | 'extensionsInitialEnd'
  | 'hooksStart'
  | 'hooksEnd'
  | 'skillsStart'
  | 'skillsEnd'
  | 'extensionsFinalStart'
  | 'extensionsFinalEnd'
  | 'hierarchicalMemoryStart'
  | 'hierarchicalMemoryEnd'
  | 'toolRegistryStart'
  | 'toolRegistryEnd'
  | 'ripgrepProbeStart'
  | 'ripgrepProbeEnd'
  | 'toolWarmupStart'
  | 'toolWarmupEnd';

// 【補足】core の Config 初期化が発行するイベント名 → このファイルのマーク名への対応表。
// `as const` で値をリテラル型として固定し、`satisfies Record<string, AcpStartupMark>` で
// 「値がすべて有効なマーク名であること」を型検査させる（satisfies は型を広げずに検査だけする TS 4.9+ の構文）。
const CONFIG_EVENT_MARKS = {
  config_initialize_extensions_initial_start: 'extensionsInitialStart',
  config_initialize_extensions_initial_end: 'extensionsInitialEnd',
  config_initialize_hooks_start: 'hooksStart',
  config_initialize_hooks_end: 'hooksEnd',
  config_initialize_skills_start: 'skillsStart',
  config_initialize_skills_end: 'skillsEnd',
  config_initialize_extensions_final_start: 'extensionsFinalStart',
  config_initialize_extensions_final_end: 'extensionsFinalEnd',
  config_initialize_hierarchical_memory_start: 'hierarchicalMemoryStart',
  config_initialize_hierarchical_memory_end: 'hierarchicalMemoryEnd',
  config_initialize_tool_registry_start: 'toolRegistryStart',
  config_initialize_tool_registry_end: 'toolRegistryEnd',
  config_initialize_ripgrep_probe_start: 'ripgrepProbeStart',
  config_initialize_ripgrep_probe_end: 'ripgrepProbeEnd',
  config_initialize_tool_warmup_start: 'toolWarmupStart',
  config_initialize_tool_warmup_end: 'toolWarmupEnd',
} as const satisfies Record<string, AcpStartupMark>;

// 【補足】enabled: プロファイラーが有効か / frozen: プロファイル確定後で記録を止めたか /
// bootstrapConfigActive: ブートストラップ用 Config の初期化中か（この間だけ Config イベントを受け付ける）/
// marks: マーク名 → 記録時刻。`Partial<Record<K, V>>` は「全キーが省略可能なマップ型」。
let enabled = false;
let frozen = false;
let bootstrapConfigActive = false;
let marks: Partial<Record<AcpStartupMark, number>> = {};

// 【補足】小数第 2 位で丸める（0.01ms 単位）。
function roundMs(value: number): number {
  return Math.round(value * 100) / 100;
}

// 【補足】start〜end の所要時間。どちらかが未記録、または順序が逆なら undefined（測定不能）とする。
function duration(
  start: AcpStartupMark,
  end: AcpStartupMark,
): number | undefined {
  const startMs = marks[start];
  const endMs = marks[end];
  return startMs === undefined || endMs === undefined || endMs < startMs
    ? undefined
    : roundMs(endMs - startMs);
}

// 【補足】すべて記録済みのときだけ合計を返し、1 つでも undefined があれば undefined。
// `(value): value is number => ...` は every のコールバックを型ガードにして、以降 values を number[] と扱うための書き方。
function sumDurations(
  values: ReadonlyArray<number | undefined>,
): number | undefined {
  return values.every((value): value is number => value !== undefined)
    ? values.reduce((sum, value) => sum + value, 0)
    : undefined;
}

// 【補足】有効化と初期状態の設定。二重呼び出しは無視する。最初のマーク profilerReady を打つ。
export function initializeAcpStartupProfiler(): void {
  if (enabled) return;
  enabled = true;
  frozen = false;
  bootstrapConfigActive = false;
  marks = { profilerReady: performance.now() };
}

export function isAcpStartupProfilerEnabled(): boolean {
  return enabled;
}

// 【補足】同じマークは最初の 1 回だけ記録する（後から上書きしない）。無効時・凍結後は何もしない。
export function markAcpStartup(mark: AcpStartupMark): void {
  if (!enabled || frozen || marks[mark] !== undefined) return;
  marks[mark] = performance.now();
}

// 【補足】acpAgent.ts がブートストラップ用 Config の初期化を始める前後で begin/end を呼ぶ。
// この区間内に届いた Config イベントだけを記録する（セッションごとの Config 初期化などを混ぜないため【推測】）。
export function beginAcpBootstrapConfigProfiling(): void {
  if (!enabled || frozen) return;
  bootstrapConfigActive = true;
  markAcpStartup('bootstrapConfigInitializationStart');
}

export function endAcpBootstrapConfigProfiling(): void {
  if (!enabled || frozen) return;
  markAcpStartup('bootstrapConfigInitializationEnd');
  bootstrapConfigActive = false;
}

// 【補足】未知のイベント名は対応表に無いので無視される。
export function recordAcpConfigStartupEvent(name: string): void {
  if (!enabled || frozen || !bootstrapConfigActive) return;
  const mark = CONFIG_EVENT_MARKS[name as keyof typeof CONFIG_EVENT_MARKS];
  if (mark) markAcpStartup(mark);
}

// 【補足】記録済みマークからプロファイルを組み立て、以後の記録を止める（凍結）。無効時は undefined。
// - phases: プロセス起動から initialize 応答までのトップレベル段階ごとの時間。
//   unattributedMs = 応答までの総時間 − 各段階の合計（どの段階にも属さない時間）。
// - config: ブートストラップ Config 初期化の内訳。otherMs = Config 初期化時間 − 内訳の合計。
//   【推測】ripgrepProbeMs が合計から除かれているのは、他の処理（ツール登録など）と重なって計測されるため二重計上を避けている。
// - complete: すべての値が揃っているか。どこかの段階が欠けたら false になり、受け手は不完全なデータと判断できる。
export function buildAndFreezeAcpStartupProfile():
  | ChannelStartupProfileV1
  | undefined {
  if (!enabled) return undefined;

  const phases: ChannelStartupProfileV1['phases'] = {
    processToProfilerReadyMs:
      marks.profilerReady === undefined
        ? undefined
        : roundMs(marks.profilerReady),
    geminiImportMs: duration('geminiImportStart', 'geminiImportEnd'),
    argsParseMs: duration('argsParseStart', 'argsParseEnd'),
    settingsLoadMs: duration('settingsLoadStart', 'settingsLoadEnd'),
    configConstructionMs: duration(
      'configConstructionStart',
      'configConstructionEnd',
    ),
    appInitializationMs: duration(
      'appInitializationStart',
      'appInitializationEnd',
    ),
    acpImportMs: duration('acpImportStart', 'acpImportEnd'),
    bootstrapConfigInitializationMs: duration(
      'bootstrapConfigInitializationStart',
      'bootstrapConfigInitializationEnd',
    ),
    transportSetupMs: duration('transportSetupStart', 'transportSetupEnd'),
    initializeHandlerMs: duration(
      'initializeHandlerStart',
      'initializeHandlerEnd',
    ),
  };

  const config: ChannelStartupProfileV1['config'] = {
    extensionsInitialMs: duration(
      'extensionsInitialStart',
      'extensionsInitialEnd',
    ),
    hooksMs: duration('hooksStart', 'hooksEnd'),
    skillsMs: duration('skillsStart', 'skillsEnd'),
    extensionsFinalMs: duration('extensionsFinalStart', 'extensionsFinalEnd'),
    hierarchicalMemoryMs: duration(
      'hierarchicalMemoryStart',
      'hierarchicalMemoryEnd',
    ),
    toolRegistryMs: duration('toolRegistryStart', 'toolRegistryEnd'),
    ripgrepProbeMs: duration('ripgrepProbeStart', 'ripgrepProbeEnd'),
    toolWarmupMs: duration('toolWarmupStart', 'toolWarmupEnd'),
  };

  const processToResponseMs =
    marks.responseBuilt === undefined
      ? undefined
      : roundMs(marks.responseBuilt);
  const topLevelSum = sumDurations([
    phases.processToProfilerReadyMs,
    phases.geminiImportMs,
    phases.argsParseMs,
    phases.settingsLoadMs,
    phases.configConstructionMs,
    phases.appInitializationMs,
    phases.acpImportMs,
    phases.bootstrapConfigInitializationMs,
    phases.transportSetupMs,
    phases.initializeHandlerMs,
  ]);
  if (processToResponseMs !== undefined && topLevelSum !== undefined) {
    phases.unattributedMs = roundMs(
      Math.max(0, processToResponseMs - topLevelSum),
    );
  }

  const configSum = sumDurations([
    config.extensionsInitialMs,
    config.hooksMs,
    config.skillsMs,
    config.extensionsFinalMs,
    config.hierarchicalMemoryMs,
    config.toolRegistryMs,
    config.toolWarmupMs,
  ]);
  if (
    phases.bootstrapConfigInitializationMs !== undefined &&
    configSum !== undefined
  ) {
    config.otherMs = roundMs(
      Math.max(0, phases.bootstrapConfigInitializationMs - configSum),
    );
  }

  const complete =
    processToResponseMs !== undefined &&
    marks.responseBuilt !== undefined &&
    Object.values(phases).every((value) => value !== undefined) &&
    Object.values(config).every((value) => value !== undefined);
  const profile: ChannelStartupProfileV1 = {
    v: CHANNEL_STARTUP_PROFILE_VERSION,
    complete,
    phases,
    config,
    // 【補足】`...(条件 ? {} : { key })` は、値があるときだけプロパティを足す慣用句（undefined のキーを作らない）。
    // responseBuiltAtEpochMs は timeOrigin（プロセス開始時の UNIX 時刻）を足してエポックミリ秒に変換した値。
    ...(processToResponseMs === undefined ? {} : { processToResponseMs }),
    ...(marks.responseBuilt === undefined
      ? {}
      : {
          responseBuiltAtEpochMs: roundMs(
            performance.timeOrigin + marks.responseBuilt,
          ),
        }),
  };

  frozen = true;
  bootstrapConfigActive = false;
  return profile;
}

// 【補足】テスト専用: モジュールスコープの状態を初期化する（テスト間で状態が漏れないように）。
export function resetAcpStartupProfilerForTesting(): void {
  enabled = false;
  frozen = false;
  bootstrapConfigActive = false;
  marks = {};
}
