/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { ConversationRuntimeActivityGate } from './conversation-runtime-activity.js';

// 【補足】このファイルの役割: ConversationRuntimeActivityGate（デーモン終了時に
// 「新規処理の受付停止＋実行中処理の完了待ち」を行うゲート）の単体テスト。
// ゲート本体は conversation-runtime-activity.ts。run-qwen-serve.ts のシャットダウン処理が
// sealAndWait() を使うため、ここが壊れると終了時に処理が途中で打ち切られたり、
// 逆に終了が永遠に待たされたりする。

describe('ConversationRuntimeActivityGate', () => {
  // 【補足】検証内容: (1) seal 前に受け付けた処理は最後まで待たれる、(2) seal 後の run() は
  // code 'daemon_draining'（DaemonDrainingError）で即拒否される、の 2 点。
  // 手順: 1. 外から resolve できる Promise（finish）で「終わらない処理」を走らせる
  //       2. sealAndWait() で封鎖 → 3. 新規 run() が拒否されることを確認
  //       4. マイクロタスクを 1 回進めても drain がまだ解決していないことを確認
  //       5. finish() で処理を完了させると drain が解決することを確認
  it('waits for admitted work and rejects work after sealing', async () => {
    const gate = new ConversationRuntimeActivityGate();
    // 【補足】`!` は確定代入アサーション。Promise コンストラクタ内で同期的に代入される。
    let finish!: () => void;
    const task = gate.run(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const drain = gate.sealAndWait();

    await expect(gate.run(async () => undefined)).rejects.toMatchObject({
      code: 'daemon_draining',
    });
    let drained = false;
    void drain.then(() => {
      drained = true;
    });
    // 【補足】await Promise.resolve() でマイクロタスクキューを 1 回分進め、
    // 「処理が残っている間は drain が早まって解決しない」ことを確かめる。
    await Promise.resolve();
    expect(drained).toBe(false);

    finish();
    await task;
    await drain;
    expect(drained).toBe(true);
  });

  // 【補足】タスクが例外で終わっても finally で active カウントが戻ることを検証する。
  // これが無いと、失敗した処理が 1 件あるだけで sealAndWait() が永遠に解決せず、
  // デーモンが終了できなくなる。
  it('releases activity when a task fails', async () => {
    const gate = new ConversationRuntimeActivityGate();

    await expect(
      gate.run(async () => {
        throw new Error('failed');
      }),
    ).rejects.toThrow('failed');
    await expect(gate.sealAndWait()).resolves.toBeUndefined();
  });
});
