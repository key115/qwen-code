/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: pty-input-queue.ts の getPtyInputQueueBytes()（PTY へ書き込んだが
// まだ子プロセスに届いていないバイト数を、node-pty / Bun の内部フィールドから推定する関数）の単体テスト。
// 実際の PTY は使わず、内部フィールドの形を模したプレーンなオブジェクトを渡して、
// 各バックエンド（Bun / POSIX / Windows / 旧 POSIX ソケット）の分岐と、
// 想定外の形のときに undefined（計測不能）を返す防御的な挙動を確認する。
// この値は web-terminal-registry.ts の入力受け付け判定（背圧制御）に使われるため、
// 誤った数値を返すと入力が無制限に溜まったり、逆に入力が止まったりする。

import { describe, expect, it } from 'vitest';
import {
  getPtyInputQueueBytes,
  MAX_PTY_INPUT_QUEUE_TASKS,
  type PtyInputQueueInternals,
} from './pty-input-queue.js';

describe('getPtyInputQueueBytes', () => {
  // 【補足】Bun 実行時は公開 API の stats.writeQueuedBytes を読む。getter で値を変えて、
  // キャッシュせず毎回最新値を読むこと（drain に追従すること）を確認している。
  it('reads the Bun public queued/in-flight byte counter as it drains', () => {
    let pending = 300 * 1024;
    const pty = {
      get stats() {
        return { writeQueuedBytes: pending };
      },
    };
    expect(getPtyInputQueueBytes(pty)).toBe(pending);
    pending = 0;
    expect(getPtyInputQueueBytes(pty)).toBe(0);
  });

  // 【補足】it.each は同じテストを引数を変えて繰り返す（JUnit の @ParameterizedTest 相当）。
  // 負数・非数・小数・安全な整数範囲外など、バイト数としてあり得ない値は undefined になることを確認。
  it.each([undefined, -1, NaN, Infinity, 0.5, Number.MAX_SAFE_INTEGER + 1])(
    'rejects invalid Bun queued-byte count %s',
    (writeQueuedBytes) => {
      expect(
        getPtyInputQueueBytes({ stats: { writeQueuedBytes } }),
      ).toBeUndefined();
    },
  );

  // 【補足】POSIX キューのタスク数が上限以上なら、中身を走査せず 'saturated'（飽和）を返すことを確認。
  // buffer を読むと例外を投げる getter を仕込み、「走査していないこと」を検出できるようにしている。
  // その後キューを空にしたり 1 件にしたりして、上限未満では通常どおり合計されることも確かめる。
  // 'é' は UTF-8 で 2 バイトなので offset 1 なら残り 1 バイト。
  it.each([MAX_PTY_INPUT_QUEUE_TASKS, MAX_PTY_INPUT_QUEUE_TASKS * 4])(
    'treats %s queued tasks as saturated without inspecting entries',
    (length) => {
      const queue = Array.from({ length }, () => ({
        get buffer(): Buffer {
          throw new Error('A saturated queue must not be scanned');
        },
        offset: 0,
      }));
      const pty = { _writeStream: { _writeQueue: queue } };
      expect(getPtyInputQueueBytes(pty)).toBe('saturated');
      queue.length = 0;
      expect(getPtyInputQueueBytes(pty)).toBe(0);
      queue.push({ buffer: Buffer.from('é'), offset: 1 });
      expect(getPtyInputQueueBytes(pty)).toBe(1);
    },
  );

  // 【補足】各タスクの未送信バイト数（buffer.length - offset）の合計を返すことを確認。
  // バイト数は文字数ではなく UTF-8 のバイト長で数える:
  //   '你好😀' = 3+3+4 = 10 バイト、offset 4 → 残り 6
  //   'é' = 2 バイト、offset 0 → 残り 2
  //   'done' = 4 バイト、offset 4 → 残り 0（送信済み）
  //   合計 8。offset を 10 に進めると 0+2+0 = 2 になる。
  it('sums the remaining bytes across POSIX tasks', () => {
    const queue = [
      { buffer: Buffer.from('你好😀'), offset: 4 },
      { buffer: Buffer.from('é'), offset: 0 },
      { buffer: Buffer.from('done'), offset: 4 },
    ];
    const pty = { _writeStream: { _writeQueue: queue } };
    expect(getPtyInputQueueBytes(pty)).toBe(8);
    queue[0].offset = 10;
    expect(getPtyInputQueueBytes(pty)).toBe(2);
    queue.splice(0);
    expect(getPtyInputQueueBytes(pty)).toBe(0);
  });

  // 【補足】offset が不正（負数・非整数・buffer 長 1 を超える 2 など）なら計測不能として undefined。
  it.each([-1, NaN, Infinity, 0.5, Number.MAX_SAFE_INTEGER + 1, 2])(
    'rejects invalid task offset %s',
    (offset) => {
      expect(
        getPtyInputQueueBytes({
          _writeStream: {
            _writeQueue: [{ buffer: Buffer.from('x'), offset }],
          },
        }),
      ).toBeUndefined();
    },
  );

  // 【補足】_writeStream はあるが中身の形が壊れているケース（キューが配列でない、要素が null、
  // buffer/offset が欠けている、buffer が Buffer でない）はすべて undefined になることを確認。
  // node-pty のバージョンアップで内部構造が変わったときに、誤った値ではなく「不明」を返すための保護。
  it.each([
    { _writeStream: {} },
    { _writeStream: { _writeQueue: {} } },
    { _writeStream: { _writeQueue: [null] } },
    { _writeStream: { _writeQueue: [{ offset: 0 }] } },
    { _writeStream: { _writeQueue: [{ buffer: 'x', offset: 0 }] } },
    { _writeStream: { _writeQueue: [{ buffer: Buffer.from('x') }] } },
  ])('rejects malformed POSIX queue %j', (pty) => {
    expect(
      getPtyInputQueueBytes(pty as unknown as PtyInputQueueInternals),
    ).toBeUndefined();
  });

  // 【補足】先頭タスクだけで既に大きな値（1MiB）になっていても途中で打ち切らず、
  // 末尾の不正なタスクまで検証して undefined を返すことを確認（部分的な数値を信用しない）。
  it('rejects a malformed tail even after a head exceeds the admission limit', () => {
    expect(
      getPtyInputQueueBytes({
        _writeStream: {
          _writeQueue: [
            { buffer: Buffer.alloc(1024 * 1024), offset: 0 },
            { buffer: Buffer.from('x'), offset: -1 },
          ],
        },
      }),
    ).toBeUndefined();
  });

  // 【補足】Windows（_agent がある）では入力ソケット _agent.inSocket を使い、
  // 出力用の _socket は見ないことを確認。inSocket が無ければ _socket に逃げずに undefined。
  it('uses the Windows input socket instead of its output socket', () => {
    expect(
      getPtyInputQueueBytes({
        _agent: { inSocket: { writableLength: 9 } },
        _socket: { writableLength: 0 },
      }),
    ).toBe(9);
    expect(
      getPtyInputQueueBytes({ _agent: {}, _socket: { writableLength: 0 } }),
    ).toBeUndefined();
  });

  // 【補足】_agent が存在しない場合のみ旧来の POSIX ソケット（_socket）を使う。
  // どのフィールドも無ければ undefined。
  it('supports a legacy socket only when no Windows agent exists', () => {
    expect(
      getPtyInputQueueBytes({
        _agent: undefined,
        _socket: { writableLength: 7 },
      }),
    ).toBe(7);
    expect(getPtyInputQueueBytes({ _socket: { writableLength: 0 } })).toBe(0);
    expect(getPtyInputQueueBytes({})).toBeUndefined();
  });

  // 【補足】Windows の inSocket・旧 POSIX の _socket のどちらでも、writableLength が不正なら undefined。
  it.each([undefined, -1, NaN, Infinity, 0.5, Number.MAX_SAFE_INTEGER + 1])(
    'rejects invalid socket count %s in either backend',
    (writableLength) => {
      expect(
        getPtyInputQueueBytes({ _agent: { inSocket: { writableLength } } }),
      ).toBeUndefined();
      expect(
        getPtyInputQueueBytes({ _socket: { writableLength } }),
      ).toBeUndefined();
    },
  );
});
