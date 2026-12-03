/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { MemoryDiagnosticsDumper } from './memoryDiagnosticsDumper.js';
import type { Config } from '../config/config.js';

// 【補足】このファイルの役割: MemoryDiagnosticsDumper（memoryDiagnosticsDumper.ts）の単体テスト。
// MemoryDiagnosticsDumper は、メモリ逼迫（hard / critical）を検知した
// MemoryPressureMonitor（memoryPressureMonitor.ts）から呼ばれ、メモリ状況の診断 JSON を
// <プロジェクトディレクトリ>/diagnostics/ に書き出すクラス。
// ここでは主に次を検証する:
// 1. 2 段階書き込み（フェーズ 1 = 同期の最小 JSON、フェーズ 2 = 非同期の完全 JSON で上書き）
// 2. 1 セッション 3 回までの上限と、ダンプ間のクールダウン（30 秒）
// 3. 並行呼び出し時にも上限が守られること（await 前の同期的な枠確保）
// 4. 直近のランタイムサンプル（RuntimeSample）の使い方
// 実ファイルを書かないよう fs をモックし、writeFileSync に渡された JSON 文字列を
// 取り出して中身を検証している。

// 【補足】vi.mock はモジュール全体を差し替える（vitest がファイル先頭に巻き上げて実行する）。
// node:fs をモックして実ディスクへの書き込みを防ぎ、呼び出し回数・引数を検証できるようにする。
vi.mock('node:fs', () => ({
  mkdirSync: vi.fn(),
  writeFileSync: vi.fn(),
}));

// 【補足】フェーズ 1 で使う V8 ヒープ統計を固定値にして、実行環境に依存しない結果にする。
vi.mock('node:v8', () => ({
  getHeapStatistics: vi.fn().mockReturnValue({
    heap_size_limit: 4_096_000_000,
    total_heap_size: 2_048_000_000,
    used_heap_size: 1_800_000_000,
    total_available_size: 2_000_000_000,
  }),
}));

// 【補足】フェーズ 2 の「完全な診断情報の収集」（本物はサブプロセス起動などを伴う）を
// 固定値を返すモックに置き換える。rss=2_000_000_000 などの値がフェーズ 2 の JSON に
// 反映されることを後のテストで確認する。
vi.mock('../utils/memoryDiagnostics.js', () => ({
  collectMemoryDiagnostics: vi.fn().mockResolvedValue({
    timestamp: '2026-05-31T00:00:00.000Z',
    memoryUsage: {
      rss: 2_000_000_000,
      heapUsed: 1_800_000_000,
      heapTotal: 2_048_000_000,
      external: 50_000_000,
      arrayBuffers: 10_000_000,
    },
    v8HeapStats: {
      heapSizeLimit: 4_096_000_000,
      totalHeapSize: 2_048_000_000,
      usedHeapSize: 1_800_000_000,
    },
  }),
}));

// 【補足】Dumper が参照する Config のメソッドだけを持つ最小限のモックを作る。
// - getSessionId: ファイル名に含めるセッション ID（先頭 8 文字程度が使われる）
// - getLlmClient().getChat().getHistoryLength(): 会話履歴の件数（session.historyEntries に入る）
// - storage.getProjectDir: 出力先ディレクトリの基点
// overrides で一部メソッドを差し替えられる（例: LLM クライアントが無い状況の再現）。
// `as unknown as Config` は、必要な部分しか持たないオブジェクトを Config 型として
// 扱わせるための二段キャスト（TypeScript では直接キャストできない型同士でも unknown 経由なら可能）。
function createMockConfig(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    getSessionId: vi.fn().mockReturnValue('test-session-id-12345678'),
    getCliVersion: vi.fn().mockReturnValue('0.17.0'),
    getLlmClient: vi.fn().mockReturnValue({
      getChat: () => ({
        getHistoryLength: () => 500,
      }),
    }),
    storage: {
      getProjectDir: vi.fn().mockReturnValue('/tmp/test-project'),
    },
    ...overrides,
  } as unknown as Config;
}

describe('MemoryDiagnosticsDumper', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】初回ダンプの基本動作。diagnostics ディレクトリが作られ、writeFileSync が
  // 2 回（フェーズ 1 / フェーズ 2）呼ばれ、それぞれの JSON の中身が期待どおりかを確認する。
  // mock.calls[0][1] は「1 回目の呼び出しの第 2 引数（= 書き込む文字列）」を意味する。
  it('writes diagnostics JSON on first dump', async () => {
    const config = createMockConfig();
    const dumper = new MemoryDiagnosticsDumper(config);

    const result = await dumper.dump('hard');

    expect(result).toBeDefined();
    expect(result!.trigger).toBe('hard');
    expect(result!.filePath).toContain(
      path.join('/tmp/test-project', 'diagnostics') + path.sep,
    );
    expect(result!.filePath).toContain('memory-test-ses');
    expect(fs.mkdirSync).toHaveBeenCalledWith(
      expect.stringContaining('diagnostics'),
      { recursive: true },
    );
    // Two-phase write: Phase 1 (minimal) + Phase 2 (full)
    // 2 段階書き込み: フェーズ 1（最小限）+ フェーズ 2（完全）
    expect(fs.writeFileSync).toHaveBeenCalledTimes(2);

    const phase1Content = JSON.parse(
      vi.mocked(fs.writeFileSync).mock.calls[0][1] as string,
    );
    expect(phase1Content.trigger).toBe('hard');
    expect(phase1Content.dumpNumber).toBe(1);
    expect(phase1Content.collectionComplete).toBe(false);
    expect(phase1Content.memoryUsage).toBeDefined();
    expect(phase1Content.v8HeapStats).toBeDefined();

    const phase2Content = JSON.parse(
      vi.mocked(fs.writeFileSync).mock.calls[1][1] as string,
    );
    expect(phase2Content.trigger).toBe('hard');
    expect(phase2Content.dumpNumber).toBe(1);
    expect(phase2Content.collectionComplete).toBe(true);
    expect(phase2Content.memoryUsage.rss).toBe(2_000_000_000);
    expect(phase2Content.session.historyEntries).toBe(500);
    expect(phase2Content.suggestion).toContain('/compress');
  });

  // 【補足】1 セッションあたり 3 回の上限（MAX_DUMPS_PER_SESSION）を検証する。
  // 上限が無いと、メモリ逼迫が続く間ディスクに診断ファイルが溜まり続けてしまう。
  it('respects per-session cap of 3 dumps', async () => {
    const config = createMockConfig();
    const dumper = new MemoryDiagnosticsDumper(config);

    // Bypass cooldown by mocking Date.now
    // Date.now をモックしてクールダウンを回避する
    // 【補足】呼ばれるたびに 60 秒進む時計にすることで、30 秒のクールダウンに
    // 引っかからず「回数上限」だけを検証できる。
    let mockNow = 1000000;
    vi.spyOn(Date, 'now').mockImplementation(() => {
      mockNow += 60_000;
      return mockNow;
    });

    const r1 = await dumper.dump('hard');
    const r2 = await dumper.dump('critical');
    const r3 = await dumper.dump('hard');
    const r4 = await dumper.dump('critical');

    expect(r1).toBeDefined();
    expect(r2).toBeDefined();
    expect(r3).toBeDefined();
    expect(r4).toBeUndefined();
    // 3 successful dumps × 2 writes each (Phase 1 + Phase 2)
    // 成功した 3 回のダンプ × 各 2 回の書き込み（フェーズ 1 + フェーズ 2）
    expect(fs.writeFileSync).toHaveBeenCalledTimes(6);
  });

  // 【補足】クールダウン（MIN_DUMP_INTERVAL_MS = 30 秒）の検証。時計を固定値にして
  // 同時刻に 2 回呼ぶと、2 回目はスキップされ undefined になる。
  it('respects cooldown between dumps', async () => {
    const config = createMockConfig();
    const dumper = new MemoryDiagnosticsDumper(config);

    const mockNow = 1000000;
    vi.spyOn(Date, 'now').mockReturnValue(mockNow);

    const r1 = await dumper.dump('hard');
    const r2 = await dumper.dump('hard');

    expect(r1).toBeDefined();
    expect(r2).toBeUndefined();
    // 1 successful dump × 2 writes (Phase 1 + Phase 2)
    // 成功した 1 回のダンプ × 2 回の書き込み（フェーズ 1 + フェーズ 2）
    expect(fs.writeFileSync).toHaveBeenCalledTimes(2);
  });

  // 【補足】resetForNewSession() で回数上限がリセットされ、新しいセッションでは
  // 再びダンプできることを検証する（/clear などで新セッションに切り替わるケースを想定）。
  it('resets state on new session', async () => {
    const config = createMockConfig();
    const dumper = new MemoryDiagnosticsDumper(config);

    let mockNow = 1000000;
    vi.spyOn(Date, 'now').mockImplementation(() => {
      mockNow += 60_000;
      return mockNow;
    });

    await dumper.dump('hard');
    await dumper.dump('hard');
    await dumper.dump('hard');

    // Cap reached
    // 上限に到達
    const r4 = await dumper.dump('hard');
    expect(r4).toBeUndefined();

    // Reset
    // リセット
    dumper.resetForNewSession();

    const r5 = await dumper.dump('critical');
    expect(r5).toBeDefined();
    expect(r5!.trigger).toBe('critical');
  });

  // 【補足】trigger が 'critical' のとき、JSON の suggestion（ユーザー向けの対処提案）が
  // 'critically high' を含む critical 用の文面になることを検証する。
  it('includes critical suggestion for critical pressure', async () => {
    const config = createMockConfig();
    const dumper = new MemoryDiagnosticsDumper(config);

    await dumper.dump('critical');

    // Phase 2 (full payload) is the second write
    // フェーズ 2（完全なペイロード）は 2 回目の書き込み
    const writtenContent = JSON.parse(
      vi.mocked(fs.writeFileSync).mock.calls[1][1] as string,
    );
    expect(writtenContent.suggestion).toContain('critically high');
    expect(writtenContent.collectionComplete).toBe(true);
  });

  // 【補足】フェーズ 1 が「最初の await より前」に同期で書き込まれることを検証する。
  // メモリ逼迫が極限だとフェーズ 2 の途中でプロセスが落ちる可能性があるため、
  // その前に最低限の情報がディスクに残っていることが重要。
  it('writes Phase 1 synchronously before any await (survives crash during Phase 2)', async () => {
    const config = createMockConfig();
    const dumper = new MemoryDiagnosticsDumper(config);

    // Fire dump() but do not await — Phase 1 must have already written to disk
    // because async functions execute synchronously up to the first await.
    //
    // 日本語
    // dump() を呼ぶが await はしない。async 関数は最初の await までは同期的に実行されるので、
    // この時点でフェーズ 1 はすでにディスクへ書き込み済みのはず。
    const promise = dumper.dump('hard');

    // At this point Phase 2 has not run yet (its await is pending), but Phase 1
    // must have completed its writeFileSync call.
    //
    // 日本語
    // この時点でフェーズ 2 はまだ実行されていない（その await が保留中）が、
    // フェーズ 1 の writeFileSync 呼び出しは完了しているはず。
    expect(fs.writeFileSync).toHaveBeenCalledTimes(1);
    const phase1Content = JSON.parse(
      vi.mocked(fs.writeFileSync).mock.calls[0][1] as string,
    );
    expect(phase1Content.collectionComplete).toBe(false);

    await promise;
    // Phase 2 has now overwritten the file
    // ここでフェーズ 2 がファイルを上書きした
    expect(fs.writeFileSync).toHaveBeenCalledTimes(2);
  });

  // 【補足】4 つの dump() を await せずに同時発行しても、成功は 3 件に制限されることを検証する。
  // 枠確保（dumpCount の加算）が await 後に行われる実装だと、4 件とも上限チェックを
  // 通過してしまう競合（race condition）が起きる。
  it('reserves slot synchronously to prevent concurrent dumps from bypassing cap', async () => {
    const config = createMockConfig();
    const dumper = new MemoryDiagnosticsDumper(config);

    let mockNow = 1000000;
    vi.spyOn(Date, 'now').mockImplementation(() => {
      mockNow += 60_000;
      return mockNow;
    });

    // Fire 4 concurrent dumps without awaiting between them. The synchronous
    // slot reservation must enforce the cap of 3 even though all 4 calls happen
    // before any of them complete their async Phase 2.
    //
    // 日本語
    // 4 つのダンプを、間で await せずに同時に発行する。4 回の呼び出しすべてが
    // 非同期のフェーズ 2 を終える前に行われても、同期的な枠確保によって上限 3 が守られる必要がある。
    // 【補足】Date.now は呼ばれるたびに 60 秒進むので、クールダウンではなく回数上限で弾かれる。
    const results = await Promise.all([
      dumper.dump('hard'),
      dumper.dump('hard'),
      dumper.dump('hard'),
      dumper.dump('hard'),
    ]);

    const successful = results.filter((r) => r !== undefined);
    expect(successful).toHaveLength(3);
    expect(results[3]).toBeUndefined();
  });

  // 【補足】LLM クライアントがまだ初期化されていない（null）状況でも例外にならず、
  // session.available = false として記録されることを検証する。
  // 起動直後など、どのタイミングでメモリ逼迫が起きても診断を残せるようにするため。
  it('handles missing llmClient gracefully', async () => {
    const config = createMockConfig({
      getLlmClient: vi.fn().mockReturnValue(null),
    });
    const dumper = new MemoryDiagnosticsDumper(config);

    const result = await dumper.dump('hard');

    expect(result).toBeDefined();
    // Phase 2 (full payload) is the second write
    // フェーズ 2（完全なペイロード）は 2 回目の書き込み
    const writtenContent = JSON.parse(
      vi.mocked(fs.writeFileSync).mock.calls[1][1] as string,
    );
    expect(writtenContent.session.available).toBe(false);
  });

  // 【補足】フェーズ 1 は、MemoryPressureMonitor が定期的に集めているリングバッファ
  // （ring buffer: 一定件数を循環的に保持するバッファ）の最新サンプルを memoryUsage として使う。
  // すでに手元にある値を使うことで、逼迫中に余計な処理をしない設計。
  it('Phase 1 uses last ring sample for memoryUsage instead of calling process.memoryUsage()', async () => {
    const config = createMockConfig();
    const dumper = new MemoryDiagnosticsDumper(config);

    const fakeSamples = [
      {
        ts: 1000000,
        rss: 111_111_111,
        heapUsed: 222_222_222,
        heapTotal: 333_333_333,
        external: 44_444_444,
        cpuPercent: 12.5,
      },
    ];

    await dumper.dump('hard', fakeSamples);

    const phase1Content = JSON.parse(
      vi.mocked(fs.writeFileSync).mock.calls[0][1] as string,
    );
    // Phase 1 should use the last sample's fields, not process.memoryUsage()
    // フェーズ 1 は process.memoryUsage() ではなく、最新サンプルのフィールドを使うはず
    expect(phase1Content.memoryUsage.rss).toBe(111_111_111);
    expect(phase1Content.memoryUsage.heapUsed).toBe(222_222_222);
    expect(phase1Content.memoryUsage.heapTotal).toBe(333_333_333);
    expect(phase1Content.memoryUsage.external).toBe(44_444_444);
    // arrayBuffers is not in ring samples, filled with 0
    // arrayBuffers はリングサンプルに含まれないので 0 で埋める
    expect(phase1Content.memoryUsage.arrayBuffers).toBe(0);
  });

  // 【補足】サンプルが空配列のときは process.memoryUsage()（実プロセスの値）にフォールバックする。
  // モニター起動直後でまだサンプルが無い場合に相当する。
  it('Phase 1 falls back to process.memoryUsage() when no samples provided', async () => {
    const config = createMockConfig();
    const dumper = new MemoryDiagnosticsDumper(config);

    await dumper.dump('hard', []);

    const phase1Content = JSON.parse(
      vi.mocked(fs.writeFileSync).mock.calls[0][1] as string,
    );
    // With empty samples array, should fall back to process.memoryUsage()
    // which returns real values (not the fake ring sample values)
    //
    // 日本語
    // サンプル配列が空なら process.memoryUsage() にフォールバックするはずで、
    // それは（偽のリングサンプル値ではなく）実際の値を返す。
    expect(phase1Content.memoryUsage).toBeDefined();
    expect(phase1Content.memoryUsage.rss).toBeGreaterThan(0);
  });

  // 【補足】直近サンプル（recentSamples）がフェーズ 1・フェーズ 2 の両方の JSON に
  // そのまま含まれることを検証する。メモリ増加の推移を後から追えるようにするため。
  it('includes recentSamples in both Phase 1 and Phase 2 payloads', async () => {
    const config = createMockConfig();
    const dumper = new MemoryDiagnosticsDumper(config);

    const fakeSamples = [
      {
        ts: 1000000,
        rss: 500_000_000,
        heapUsed: 400_000_000,
        heapTotal: 600_000_000,
        external: 10_000_000,
        cpuPercent: 15.5,
      },
    ];

    await dumper.dump('hard', fakeSamples);

    const phase1 = JSON.parse(
      vi.mocked(fs.writeFileSync).mock.calls[0][1] as string,
    );
    expect(phase1.recentSamples).toEqual(fakeSamples);
    expect(phase1.collectionComplete).toBe(false);

    const phase2 = JSON.parse(
      vi.mocked(fs.writeFileSync).mock.calls[1][1] as string,
    );
    expect(phase2.recentSamples).toEqual(fakeSamples);
    expect(phase2.collectionComplete).toBe(true);
  });
});
