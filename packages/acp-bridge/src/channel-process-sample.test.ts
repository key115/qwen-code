/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  parseProcStat,
  sampleChannelProcess,
} from './channel-process-sample.js';

// 【補足】このファイルの役割: channel-process-sample.ts の単体テスト。
// - parseProcStat(): Linux の `/proc/<pid>/stat` の 1 行から状態（state）と CPU ティック（utime+stime）を
//   取り出す純粋関数。固定文字列で境界ケースを検証する。
// - sampleChannelProcess(): 実際に /proc を読む関数。不正な pid や非 Linux では undefined を返すこと、
//   Linux 上では自プロセス（process.pid）を読んで妥当な値が得られることを検証する。
// 結果は channel-liveness.ts の生存監視で「応答は無いが CPU を使っている＝忙しいだけ」の判定に使われる。

// Field layout after "<pid> (<comm>) ": state=0, utime=11, stime=12.
// （"<pid> (<comm>) " の後のフィールド位置: state=0, utime=11, stime=12）
// 【補足】STAT_PLAIN は utime=11, stime=22 → cpuTicks=33。STAT_TRICKY_COMM はプロセス名（comm）に
// 空白と ')' を含む意地悪なケースで、utime=5, stime=7 → cpuTicks=12。
const STAT_PLAIN =
  '1234 (node) R 1 1234 1234 0 -1 4194560 100 200 0 0 11 22 0 0 20 0 1 0 500';
const STAT_TRICKY_COMM =
  '1234 (my ) proc) S 1 1234 1234 0 -1 4194560 100 200 0 0 5 7 0 0 20 0 1 0 500';

// 【補足】パーサーの正常系（通常/意地悪なプロセス名）と異常系（')' 無し、フィールド不足、
// 数値でない CPU フィールド）を検証する。異常時は推測せず undefined を返すことが重要
// （生存監視が誤った CPU 差分で猶予を与えないため）。
describe('parseProcStat', () => {
  it('reads state and utime+stime after a plain comm', () => {
    expect(parseProcStat(STAT_PLAIN)).toEqual({ state: 'R', cpuTicks: 33 });
  });

  // 【補足】最初の ')' で区切ると "proc)" 以降がずれて誤読するので、最後の ')' を基準にすることを確認。
  it('anchors on the last ) when comm contains spaces and parens', () => {
    expect(parseProcStat(STAT_TRICKY_COMM)).toEqual({
      state: 'S',
      cpuTicks: 12,
    });
  });

  it('rejects a line without a comm terminator', () => {
    expect(parseProcStat('1234 node R 1 2 3')).toBeUndefined();
  });

  it('rejects a truncated field list', () => {
    expect(parseProcStat('1234 (node) R 1 2 3')).toBeUndefined();
  });

  it('rejects non-numeric CPU fields', () => {
    const raw =
      '1234 (node) R 1 1234 1234 0 -1 4194560 100 200 0 0 x 22 0 0 20 0 1 0 500';
    expect(parseProcStat(raw)).toBeUndefined();
  });
});

describe('sampleChannelProcess', () => {
  // 【補足】pid が undefined・0・負数・小数・NaN のときは /proc を読まずに undefined（全 OS 共通）。
  it('returns undefined for invalid pids on every platform', () => {
    expect(sampleChannelProcess(undefined)).toBeUndefined();
    expect(sampleChannelProcess(0)).toBeUndefined();
    expect(sampleChannelProcess(-1)).toBeUndefined();
    expect(sampleChannelProcess(1.5)).toBeUndefined();
    expect(sampleChannelProcess(Number.NaN)).toBeUndefined();
  });

  // 【補足】process.platform のゲッターを spyOn で 'darwin'（macOS）に偽装し、Linux 以外では
  // 有効な pid でも undefined になることを確認。finally で必ず元に戻す。
  it('returns undefined off Linux', () => {
    const spy = vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    try {
      expect(sampleChannelProcess(process.pid)).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });

  // 【補足】以下 2 つは `it.runIf(条件)` により Linux 上でだけ実行される（他 OS ではスキップ）。
  // 存在しない pid では /proc/<pid>/stat が読めないので undefined になることを確認。
  it.runIf(process.platform === 'linux')(
    'returns undefined for a pid that does not exist',
    () => {
      expect(sampleChannelProcess(999_999_999)).toBeUndefined();
    },
  );

  // 【補足】テスト実行中の自プロセスを実際にサンプリングし、各フィールドがもっともらしい値
  // （状態が R/S/D/T/Z のいずれか、CPU ティックが有限の 0 以上、RSS が正、wchan が文字列）であることを確認。
  // `sample!` の `!` は「undefined ではない」と断言する非 null アサーション。
  it.runIf(process.platform === 'linux')(
    'samples the calling process with plausible fields',
    () => {
      const sample = sampleChannelProcess(process.pid);
      expect(sample).toBeDefined();
      expect(sample!.state).toMatch(/^[RSDTZ]$/);
      expect(Number.isFinite(sample!.cpuTicks)).toBe(true);
      expect(sample!.cpuTicks).toBeGreaterThanOrEqual(0);
      expect(sample!.rssBytes).toBeGreaterThan(0);
      expect(typeof sample!.wchan).toBe('string');
    },
  );
});
