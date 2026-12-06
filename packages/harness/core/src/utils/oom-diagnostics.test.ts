/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: oom-diagnostics.ts（メモリ不足 = OOM 調査用の診断機能）の単体テスト。
// 環境変数 QWEN_OOM_DIAG=1 で有効にすると、一定間隔でヒープ使用量を監視し、
// しきい値（MB）を超えたときに V8 のヒープスナップショット（.heapsnapshot）をファイルに書き出す。
// CLI 起動時に packages/core の index.ts 経由で公開された startOomDiagnostics() が呼ばれる。
// 本体は依存（setInterval, writeHeapSnapshot, mkdirSync など）を引数で差し替えられる設計なので、
// テストでは vi.fn() の偽関数を渡し、実際のタイマーやファイル書き込みを発生させずに検証する
// （Java でいうコンストラクタ注入でモックを渡すのと同じ考え方）。
//
import { afterEach, describe, expect, it, vi } from 'vitest';
import path from 'node:path';
import {
  DEFAULT_OOM_DIAG_THRESHOLDS_MB,
  parseOomDiagnosticThresholds,
  startOomDiagnostics,
  stopOomDiagnostics,
} from './oom-diagnostics.js';
import { runLogger } from './runLogger.js';

describe('OOM diagnostics', () => {
  // 【補足】診断はモジュール内のグローバル状態（タイマー）を持つため、テストごとに停止して後続テストへ影響させない。
  afterEach(() => {
    stopOomDiagnostics();
    vi.restoreAllMocks();
  });

  // 【補足】parseOomDiagnosticThresholds は QWEN_OOM_DIAG_THRESHOLDS_MB の値（"7168, 6144" など）を解釈する。
  // 最大 2 個、昇順・重複除去。不正値ならエラーにせず既定値 [2560, 3072] に戻す。
  describe('parseOomDiagnosticThresholds', () => {
    it('uses defaults when unset', () => {
      expect(parseOomDiagnosticThresholds(undefined)).toEqual([
        ...DEFAULT_OOM_DIAG_THRESHOLDS_MB,
      ]);
    });

    it('accepts one or two thresholds and normalizes their order', () => {
      expect(parseOomDiagnosticThresholds('7168, 6144')).toEqual([
        6144, 7168,
      ]);
      expect(parseOomDiagnosticThresholds('6144')).toEqual([6144]);
      expect(parseOomDiagnosticThresholds('6144,6144')).toEqual([6144]);
    });

    // 【補足】0 / 負数 / 数値でない / 末尾カンマ / 小数 / 3 個以上は、いずれも不正として既定値に戻ることを検証する。
    it.each(['0', '-1,100', 'abc', '100,', '1.5', '1,2,3'])(
      'falls back to defaults for invalid value %s',
      (raw) => {
        expect(parseOomDiagnosticThresholds(raw)).toEqual([
          ...DEFAULT_OOM_DIAG_THRESHOLDS_MB,
        ]);
      },
    );
  });

  // 【補足】環境変数で明示的に有効化しない限り、監視タイマーを開始しない（通常利用者に負荷をかけない）ことを検証する。
  it('does nothing unless explicitly enabled', () => {
    const setInterval = vi.fn();

    startOomDiagnostics({
      env: {},
      setInterval,
    });

    expect(setInterval).not.toHaveBeenCalled();
  });

  // 【補足】Bun ランタイムでは V8 のヒープスナップショット API が使えないため、有効化されていても何もしない。
  it('skips Bun without starting the collector', () => {
    const setInterval = vi.fn();

    startOomDiagnostics({
      env: { QWEN_OOM_DIAG: '1' },
      isBun: true,
      setInterval,
    });

    expect(setInterval).not.toHaveBeenCalled();
  });

  // 【補足】診断機能はあくまで補助なので、ヒープ情報の取得に失敗しても CLI の起動を失敗させず、
  // 警告ログを出してタイマーを開始しないことを検証する。出力先ディレクトリ
  // （~/<slug>-oom-diag/run-<pid>）の作成までは行われる。
  it('does not fail CLI startup when heap inspection fails', () => {
    const setInterval = vi.fn();
    const mkdirSync = vi.fn();
    const warnSpy = vi
      .spyOn(runLogger, 'warn')
      .mockImplementation(() => {});

    expect(() =>
      startOomDiagnostics({
        env: { QWEN_OOM_DIAG: '1' },
        isBun: false,
        homeDir: '/home/test',
        pid: 42,
        getHeapStatistics: () => {
          throw new Error('heap inspection failed');
        },
        mkdirSync,
        setInterval,
      }),
    ).not.toThrow();

    const slug = process.env['BRAND_TEMP_PATH_SLUG'] || 'qwen-code';
    expect(mkdirSync).toHaveBeenCalledWith(
      path.join('/home/test', `${slug}-oom-diag`, 'run-42'),
      { recursive: true },
    );
    expect(setInterval).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith(
      '[oom-diag] Failed to read heap statistics: Error: heap inspection failed',
    );
  });

  // 【補足】主要シナリオ。しきい値 100,200MB に対しヒープ 250MB の状態で監視コールバックを手動実行し、
  //   1. 1 回目: 両しきい値を超えていても、1 回のポーリングで書くスナップショットは 1 つだけ（100MB 分）。
  //   2. 2 回目: ヒープが前回スナップショット時（250MB）から増えていないので書かない。
  //   3. 260MB に増えた後: 残りのしきい値（200MB）分の 2 つ目を書く。
  //   4. 以降: すべてのしきい値を使い切ったので書かない。
  // 最後に stop で clearInterval が呼ばれることも確認する。
  // スナップショット書き出しは重い同期処理なので、何度も書かないことが重要。
  it('writes at most one snapshot per poll and one per threshold', () => {
    let checkAndDump: (() => void) | undefined;
    let heapUsedMb = 250;
    const interval = {
      unref: vi.fn(),
    } as unknown as NodeJS.Timeout;
    // 【補足】setInterval の偽物はコールバックを保存するだけ。テストから checkAndDump() を呼んで「1 回分のポーリング」を再現する。
    const setInterval = vi.fn((callback: () => void) => {
      checkAndDump = callback;
      return interval;
    });
    const clearInterval = vi.fn();
    const writeHeapSnapshot = vi
      .fn()
      .mockImplementation((target: string) => target);
    const appendFileSync = vi.fn();
    const writeFileSync = vi.fn();

    startOomDiagnostics({
      env: {
        QWEN_OOM_DIAG: '1',
        QWEN_OOM_DIAG_THRESHOLDS_MB: '100,200',
        QWEN_OOM_DIAG_DIR: '/diag/run-1',
        NODE_OPTIONS: '--max-old-space-size=512',
      },
      isBun: false,
      pid: 42,
      platform: 'win32',
      arch: 'x64',
      nodeVersion: '22.22.1',
      cliVersion: '1.2.3',
      memoryUsage: () =>
        ({
          heapUsed: heapUsedMb * 1024 * 1024,
          heapTotal: 300 * 1024 * 1024,
          rss: 350 * 1024 * 1024,
          external: 0,
          arrayBuffers: 0,
        }),
      getHeapStatistics: () =>
        ({
          heap_size_limit: 512 * 1024 * 1024,
        }) as ReturnType<typeof import('node:v8').getHeapStatistics>,
      writeHeapSnapshot,
      mkdirSync: vi.fn(),
      writeFileSync,
      appendFileSync,
      setInterval,
      clearInterval,
      getProcessLogPath: () => 'C:\\logs\\qwen.log',
      now: () => new Date('2026-07-24T01:02:03.456Z'),
    });

    // 【補足】unref() により、このタイマーが Node プロセスの終了を妨げないことを確認する。
    expect(interval.unref).toHaveBeenCalledOnce();
    expect(writeFileSync).toHaveBeenCalledWith(
      '/diag/run-1/oom-diag-info.txt',
      expect.stringContaining('thresholds: 100,200MB'),
    );

    checkAndDump?.();
    expect(writeHeapSnapshot).toHaveBeenCalledTimes(1);
    expect(writeHeapSnapshot).toHaveBeenLastCalledWith(
      '/diag/run-1/snapshot1-250MB-1784854923456.heapsnapshot',
    );

    checkAndDump?.();
    expect(writeHeapSnapshot).toHaveBeenCalledTimes(1);

    heapUsedMb = 260;
    checkAndDump?.();
    expect(writeHeapSnapshot).toHaveBeenCalledTimes(2);
    expect(writeHeapSnapshot).toHaveBeenLastCalledWith(
      '/diag/run-1/snapshot2-260MB-1784854923456.heapsnapshot',
    );

    checkAndDump?.();
    expect(writeHeapSnapshot).toHaveBeenCalledTimes(2);
    expect(appendFileSync).toHaveBeenCalledTimes(2);

    stopOomDiagnostics();
    expect(clearInterval).toHaveBeenCalledWith(interval);
  });
});
