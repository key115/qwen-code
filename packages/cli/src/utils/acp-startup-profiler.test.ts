/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { performance } from 'node:perf_hooks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  beginAcpBootstrapConfigProfiling,
  buildAndFreezeAcpStartupProfile,
  endAcpBootstrapConfigProfiling,
  initializeAcpStartupProfiler,
  isAcpStartupProfilerEnabled,
  markAcpStartup,
  recordAcpConfigStartupEvent,
  resetAcpStartupProfilerForTesting,
} from './acp-startup-profiler.js';

// 【補足】このファイルの役割: acp-startup-profiler.ts（`qwen --acp` 起動時の段階別所要時間を計測し、
// initialize 応答の _meta に載せる ChannelStartupProfileV1 を組み立てるモジュール）の単体テスト。
// 検証している性質:
//   - initializeAcpStartupProfiler() を呼ぶまでは無効（ACP 以外の起動経路で余計な記録をしない）
//   - 全マークが揃えば complete=true で、各段階・Config 内訳の時間が正しく計算される
//   - 同じマークは最初の 1 回だけ記録し、build 後（凍結後）のマークは無視する
//   - Config イベントは begin/endAcpBootstrapConfigProfiling() の間だけ受け付ける
// 時刻は performance.now() をモックし「呼ばれるたびに 10ms 進む」偽の時計にしているので、
// 期待値は「何回 now() が呼ばれたか × 10」で決まる。

// 【補足】core の Config 初期化が発行するイベント名をすべて並べたもの（start/end の対）。
// recordCompleteProfile() で順に流し込み、Config 内訳がすべて埋まる状態を作るために使う。
// `as const` で readonly なリテラル型の配列にしている（Java の不変リストに近い）。
const CONFIG_EVENTS = [
  'config_initialize_extensions_initial_start',
  'config_initialize_extensions_initial_end',
  'config_initialize_hooks_start',
  'config_initialize_hooks_end',
  'config_initialize_skills_start',
  'config_initialize_skills_end',
  'config_initialize_extensions_final_start',
  'config_initialize_extensions_final_end',
  'config_initialize_hierarchical_memory_start',
  'config_initialize_hierarchical_memory_end',
  'config_initialize_tool_registry_start',
  'config_initialize_ripgrep_probe_start',
  'config_initialize_ripgrep_probe_end',
  'config_initialize_tool_registry_end',
  'config_initialize_tool_warmup_start',
  'config_initialize_tool_warmup_end',
] as const;

// 【補足】実際の ACP 起動順（cli.ts → llm.tsx → acpAgent.ts）と同じ順番で全マークを打つヘルパー。
// 各呼び出しで performance.now() が 1 回呼ばれ、時計が 10ms 進む。
// begin〜end の間に Config イベント 16 個を流すので、ブートストラップ Config 初期化は
// begin(1) + イベント 16 + end(1) の間隔 17 個 = 170ms になる（下のテストの期待値）。
function recordCompleteProfile(): void {
  markAcpStartup('geminiImportStart');
  markAcpStartup('geminiImportEnd');
  markAcpStartup('argsParseStart');
  markAcpStartup('argsParseEnd');
  markAcpStartup('settingsLoadStart');
  markAcpStartup('settingsLoadEnd');
  markAcpStartup('configConstructionStart');
  markAcpStartup('configConstructionEnd');
  markAcpStartup('appInitializationStart');
  markAcpStartup('appInitializationEnd');
  markAcpStartup('acpImportStart');
  markAcpStartup('acpImportEnd');
  beginAcpBootstrapConfigProfiling();
  for (const event of CONFIG_EVENTS) recordAcpConfigStartupEvent(event);
  endAcpBootstrapConfigProfiling();
  markAcpStartup('transportSetupStart');
  markAcpStartup('transportSetupEnd');
  markAcpStartup('initializeHandlerStart');
  markAcpStartup('initializeHandlerEnd');
  markAcpStartup('responseBuilt');
}

describe('ACP startup profiler', () => {
  // 【補足】プロファイラーの状態はモジュールスコープ（static 相当）なので、各テストの前後でリセットする。
  // performance.now() は呼ばれるたびに 10 ずつ増える決定的な値を返すようにモックし、
  // 実時間に依存しない（環境によって揺れない）期待値で比較できるようにしている。
  beforeEach(() => {
    resetAcpStartupProfilerForTesting();
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => {
      now += 10;
      return now;
    });
  });

  afterEach(() => {
    resetAcpStartupProfilerForTesting();
    vi.restoreAllMocks();
  });

  // 【補足】初期化前にマークを打っても記録されず、build も undefined を返すことを確認する。
  // 通常の対話モード（非 ACP）で計測コストや不要なデータが生じないことの保証。
  it('is disabled until the ACP route initializes it', () => {
    markAcpStartup('argsParseStart');

    expect(isAcpStartupProfilerEnabled()).toBe(false);
    expect(buildAndFreezeAcpStartupProfile()).toBeUndefined();
  });

  // 【補足】全マークが揃ったときのプロファイル内容を検証する。
  // - processToProfilerReadyMs=10: initialize 時の now() が 1 回目（=10）
  // - toolRegistryMs=30: tool_registry の start〜end の間に ripgrep_probe の start/end が挟まるため 3 間隔分
  // - otherMs / unattributedMs は「合計との差分」なので 0 以上であることだけ確認する
  // - JSON 化して 2048 文字未満: 応答の _meta に載せるデータが肥大化しない（bounded）ことの確認
  it('builds a complete bounded profile with nested Config phases', () => {
    initializeAcpStartupProfiler();
    recordCompleteProfile();

    const profile = buildAndFreezeAcpStartupProfile();

    expect(profile).toMatchObject({
      v: 1,
      complete: true,
      phases: {
        processToProfilerReadyMs: 10,
        geminiImportMs: 10,
        bootstrapConfigInitializationMs: 170,
        transportSetupMs: 10,
        initializeHandlerMs: 10,
      },
      config: {
        extensionsInitialMs: 10,
        hooksMs: 10,
        skillsMs: 10,
        extensionsFinalMs: 10,
        hierarchicalMemoryMs: 10,
        toolRegistryMs: 30,
        ripgrepProbeMs: 10,
        toolWarmupMs: 10,
      },
    });
    expect(profile!.config.otherMs).toBeGreaterThanOrEqual(0);
    expect(profile!.phases.unattributedMs).toBeGreaterThanOrEqual(0);
    expect(JSON.stringify(profile).length).toBeLessThan(2048);
  });

  // 【補足】(1) geminiImportStart を 2 回打っても 2 回目は無視され、最初の時刻が使われる。
  // (2) build 後（凍結後）に打ったマークは無視され、再度 build しても前回と同じ内容になる。
  // initialize 応答を作った後の処理で値が書き換わらないことの保証。
  it('keeps the first mark and ignores marks after freezing', () => {
    initializeAcpStartupProfiler();
    markAcpStartup('geminiImportStart');
    markAcpStartup('geminiImportStart');
    markAcpStartup('geminiImportEnd');
    markAcpStartup('responseBuilt');

    const before = buildAndFreezeAcpStartupProfile();
    markAcpStartup('argsParseStart');
    markAcpStartup('argsParseEnd');
    const after = buildAndFreezeAcpStartupProfile();

    expect(before!.phases.geminiImportMs).toBe(10);
    expect(after).toEqual(before);
    expect(after!.phases.argsParseMs).toBeUndefined();
  });

  // 【補足】beginAcpBootstrapConfigProfiling() を呼ばずに Config イベントを送っても記録されないことを確認する。
  // ブートストラップ以外（例: 後から作られるセッション用 Config）の初期化イベントが混ざって
  // 起動時間の内訳を汚さないための制限。内訳が欠けるので complete は false になる。
  it('ignores Config events outside the bootstrap window', () => {
    initializeAcpStartupProfiler();
    recordAcpConfigStartupEvent('config_initialize_extensions_initial_start');
    recordAcpConfigStartupEvent('config_initialize_extensions_initial_end');
    markAcpStartup('responseBuilt');

    const profile = buildAndFreezeAcpStartupProfile();

    expect(profile!.complete).toBe(false);
    expect(profile!.config.extensionsInitialMs).toBeUndefined();
  });
});
