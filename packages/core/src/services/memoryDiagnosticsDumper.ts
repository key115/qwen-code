/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Writes a lightweight memory diagnostics JSON to disk when the memory
 * pressure monitor detects hard or critical pressure. The file survives
 * a subsequent OOM crash, giving maintainers actionable data from bug
 * reports without requiring the user to manually run `/doctor memory`.
 *
 * Design: diagnostics JSON is written BEFORE any expensive operation
 * (like heap snapshots) so it lands on disk even if the process crashes
 * during the heavier step.
 *
 * 日本語
 * メモリ圧迫モニターが hard または critical レベルの圧迫を検知したときに、
 * 軽量なメモリ診断 JSON をディスクに書き出す。このファイルはその後 OOM
 * （Out Of Memory）でクラッシュしても残るため、ユーザーに `/doctor memory` を
 * 手動実行してもらわなくても、バグ報告からメンテナーが調査可能なデータを得られる。
 *
 * 設計: 診断 JSON は重い処理（ヒープスナップショットなど）よりも前に書き出す。
 * こうすることで、重い処理の途中でプロセスがクラッシュしてもファイルはディスクに残る。
 */

// 【補足】このファイルの役割: メモリ逼迫時の「診断ダンプ書き出し係」。
// - 主な呼び出し元: packages/core/src/services/memoryPressureMonitor.ts の
//   MemoryPressureMonitor（hard/critical 遷移時に dump() を呼ぶ）。
// - 出力先: <プロジェクト用ストレージディレクトリ>/diagnostics/memory-<セッションID先頭8桁>-<時刻>.json
// - 詳細な診断収集は packages/core/src/utils/memoryDiagnostics.ts の
//   collectMemoryDiagnostics() に委譲している。
// - セッションあたりの回数上限とクールダウンで、ディスクを埋め尽くさないよう制御する。

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as v8 from 'node:v8';
import { collectMemoryDiagnostics } from '../utils/memoryDiagnostics.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { getErrorMessage } from '../utils/errors.js';
import type { Config } from '../config/config.js';
import type { RuntimeSample } from './memoryPressureMonitor.js';

const debugLogger = createDebugLogger('MEMORY_DUMP');

/** Maximum dumps per session to avoid disk flooding. （ディスクがあふれないよう、1 セッションあたりのダンプ回数の上限。） */
const MAX_DUMPS_PER_SESSION = 3;

/** Minimum interval between dumps (ms). （ダンプ間の最小間隔（ミリ秒）。） */
const MIN_DUMP_INTERVAL_MS = 30_000;

// 【補足】dump() 成功時の戻り値。filePath は書き出した JSON のパス、trigger は
// 'hard' / 'critical' のどちらで発火したか。呼び出し側（モニター）がユーザー通知などに使う。
export interface MemoryDumpResult {
  filePath: string;
  trigger: string;
}

// 【補足】診断ダンプを書き出すクラス。dumpCount（今セッションのダンプ回数）と
// lastDumpTime（直近ダンプ時刻）の 2 つの状態だけを持つ。
// `constructor(private readonly config: Config) {}` は TypeScript の
// 「パラメータプロパティ」構文で、引数宣言と同時に同名のフィールドを定義・代入する
// （Java でフィールド宣言＋コンストラクタ内代入を書くのと同じ効果）。
export class MemoryDiagnosticsDumper {
  private dumpCount = 0;
  private lastDumpTime = 0;

  constructor(private readonly config: Config) {}

  /**
   * Resets session-scoped state. Called when a new session starts.
   *
   * 日本語
   * セッション単位の状態をリセットする。新しいセッション開始時に呼ばれる。
   */
  resetForNewSession(): void {
    this.dumpCount = 0;
    this.lastDumpTime = 0;
  }

  /**
   * Writes a diagnostics snapshot to disk if within per-session limits.
   *
   * Uses a two-phase write strategy:
   * - Phase 1 (synchronous): writes a minimal JSON with process.memoryUsage()
   *   and v8.getHeapStatistics() — no fork/exec, so it lands on disk even
   *   under extreme memory pressure.
   * - Phase 2 (async): collects full diagnostics (may spawn subprocesses)
   *   and overwrites the file with the complete payload. If Phase 2 crashes,
   *   Phase 1's file still survives for debugging.
   *
   * Slot is reserved synchronously before any await to prevent concurrent
   * invocations from bypassing the cap/cooldown guards.
   *
   * 日本語
   * セッションごとの上限内であれば、診断スナップショットをディスクに書き出す。
   *
   * 2 段階の書き込み戦略を使う:
   * - フェーズ 1（同期）: process.memoryUsage() と v8.getHeapStatistics() だけの
   *   最小限の JSON を書く。fork/exec を伴わないので、極度のメモリ逼迫下でも
   *   ディスクに書き込める。
   * - フェーズ 2（非同期）: 完全な診断情報を収集し（サブプロセスを起動する場合がある）、
   *   完全なペイロードでファイルを上書きする。フェーズ 2 がクラッシュしても、
   *   フェーズ 1 のファイルはデバッグ用に残る。
   *
   * 並行呼び出しが回数上限・クールダウンのガードをすり抜けないよう、
   * await より前に同期的に「枠」を確保する。
   *
   * 【補足】JavaScript はシングルスレッドのイベントループで動くため、await までの
   * 同期部分は他の呼び出しに割り込まれない。ここで dumpCount と lastDumpTime を
   * 更新しておけば、2 回目の呼び出しは必ずガードで弾かれる。
   * 戻り値は書き出しに成功すれば MemoryDumpResult、スキップ・失敗なら undefined。
   */
  async dump(
    trigger: 'hard' | 'critical',
    recentSamples: RuntimeSample[] = [],
  ): Promise<MemoryDumpResult | undefined> {
    if (this.dumpCount >= MAX_DUMPS_PER_SESSION) {
      debugLogger.debug(
        `Skipping dump: session cap reached (${MAX_DUMPS_PER_SESSION})`,
      );
      return undefined;
    }

    const now = Date.now();
    if (now - this.lastDumpTime < MIN_DUMP_INTERVAL_MS) {
      debugLogger.debug('Skipping dump: cooldown not elapsed');
      return undefined;
    }

    // Reserve slot synchronously to prevent race between concurrent dumps
    // 並行するダンプ同士の競合を防ぐため、同期的に枠を確保する
    const dumpNumber = ++this.dumpCount;
    this.lastDumpTime = now;

    try {
      const diagnosticsDir = this.ensureDiagnosticsDir();
      const sessionId = this.config.getSessionId();
      // 【補足】ISO 文字列の ':' と '.' を置換してファイル名に使える形にする
      // （Windows ではファイル名に ':' を使えないため）。
      const timestamp = new Date()
        .toISOString()
        .replace(/:/g, '-')
        .replace(/\./g, '_');
      const fileName = `memory-${sessionId.slice(0, 8)}-${timestamp}.json`;
      const filePath = path.join(diagnosticsDir, fileName);

      // Phase 1: synchronous minimal write — survives crash during Phase 2.
      // Reuse the most recent ring sample for the memory figures instead of a
      // fresh process.memoryUsage(): this path triggers under extreme memory
      // pressure, the exact condition where a redundant syscall is most likely
      // to throw — and a throw here would lose recentSamples too. The last
      // sample carries the same rss/heap fields; arrayBuffers (absent from the
      // ring) is filled by the richer Phase 2 collection.
      //
      // 日本語
      // フェーズ 1: 同期的な最小限の書き込み。フェーズ 2 中にクラッシュしても残る。
      // メモリ値は新たに process.memoryUsage() を呼ばず、リングバッファの最新サンプルを
      // 再利用する。この処理は極度のメモリ逼迫時に発火する ― まさに余計なシステムコールが
      // 例外を投げやすい状況であり、ここで例外が出ると recentSamples まで失われてしまう。
      // 最新サンプルは同じ rss/heap 系のフィールドを持つ。arrayBuffers（リングには無い）は
      // より詳細なフェーズ 2 の収集で埋められる。
      const lastSample = recentSamples[recentSamples.length - 1];
      const memoryUsage = lastSample
        ? {
            rss: lastSample.rss,
            heapUsed: lastSample.heapUsed,
            heapTotal: lastSample.heapTotal,
            external: lastSample.external,
            arrayBuffers: 0,
          }
        : process.memoryUsage();
      const minimalPayload = {
        trigger,
        dumpNumber,
        timestamp: new Date().toISOString(),
        memoryUsage,
        v8HeapStats: v8.getHeapStatistics(),
        recentSamples,
        session: this.collectSessionStats(),
        suggestion: this.getSuggestion(trigger),
        collectionComplete: false,
      };
      fs.writeFileSync(
        filePath,
        JSON.stringify(minimalPayload, null, 2),
        'utf8',
      );

      debugLogger.info(
        `Phase 1 diagnostics written to ${filePath} (trigger=${trigger}, dump #${dumpNumber})`,
      );

      // Phase 2: full collection (may fork subprocesses — risky under pressure)
      // フェーズ 2: 完全な収集（サブプロセスを fork することがあり、逼迫下ではリスクがある）
      const diagnostics = await collectMemoryDiagnostics({
        sessionId,
        qwenVersion: this.config.getCliVersion(),
      });

      const fullPayload = {
        trigger,
        dumpNumber,
        ...diagnostics,
        recentSamples,
        session: this.collectSessionStats(),
        suggestion: this.getSuggestion(trigger),
        collectionComplete: true,
      };
      fs.writeFileSync(filePath, JSON.stringify(fullPayload, null, 2), 'utf8');

      debugLogger.info(
        `Phase 2 diagnostics written to ${filePath} (trigger=${trigger}, dump #${dumpNumber})`,
      );

      return { filePath, trigger };
    } catch (err) {
      // Slot stays consumed — a failed write should not open the door to more
      // attempts that would likely also fail under the same pressure conditions.
      // 枠は消費したままにする ― 書き込み失敗後に再試行を許すと、同じ逼迫状況下で
      // おそらく同様に失敗する試行を繰り返すことになるため。
      debugLogger.error(
        `Failed to write memory diagnostics: ${getErrorMessage(err)}`,
      );
      return undefined;
    }
  }

  // 【補足】プロジェクト用ディレクトリ配下に diagnostics/ を作成（既存なら何もしない）してパスを返す。
  private ensureDiagnosticsDir(): string {
    const projectDir = this.config.storage.getProjectDir();
    const diagnosticsDir = path.join(projectDir, 'diagnostics');
    fs.mkdirSync(diagnosticsDir, { recursive: true });
    return diagnosticsDir;
  }

  // 【補足】会話履歴の件数などセッション統計を集める。`?.()` はオプショナル呼び出しで、
  // メソッド自体が存在しなければ undefined を返す（Java の null チェックを省略記法にしたもの）。
  // 診断処理そのものが失敗の原因にならないよう、例外はすべて握りつぶして { available: false } を返す。
  private collectSessionStats(): Record<string, unknown> {
    try {
      const llmClient = this.config.getLlmClient?.();
      if (!llmClient) return { available: false };
      const historyLength = llmClient.getChat?.()?.getHistoryLength?.() ?? 0;
      return {
        historyEntries: historyLength,
      };
    } catch {
      return { available: false };
    }
  }

  // 【補足】JSON に含めるユーザー向けの対処提案文。`'hard' | 'critical'` は文字列リテラルの
  // ユニオン型で、Java の enum に近い役割を果たす。
  private getSuggestion(trigger: 'hard' | 'critical'): string {
    if (trigger === 'critical') {
      return 'Memory is critically high. Consider running /compress or starting a fresh session to avoid OOM.';
    }
    return 'Memory pressure detected. Running /compress may help reduce memory usage.';
  }
}
