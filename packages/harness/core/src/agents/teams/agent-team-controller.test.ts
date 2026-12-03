/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: agent-team-controller.ts（チームメイトのコントローラー登録と
// 「待機中のチームメイトを起こす」シグナル機構）のテスト。
// 起こす・中断で待機を打ち切る・二重起動を防ぐ、の 3 つの基本動作を確認する。
import { afterEach, describe, expect, it } from 'vitest';
import {
  registerTeammateController,
  resetTeammateControllersForTest,
  signalTeammateController,
  tryRegisterTeammateController,
  waitForTeammateControllerSignal,
} from './agent-team-controller.js';

describe('agent team controller', () => {
    // 【補足】コントローラーはモジュールレベルの共有状態（Set/Map）に登録されるため、
    // テスト間で状態が漏れないよう毎回リセットする。
  afterEach(() => {
    resetTeammateControllersForTest();
  });

    // 【補足】登録済みチームメイトを signal で起こすと待機 Promise が resolve されること、
    // および登録解除後は signal が false（＝起こす相手がいない）を返すことを検証する。
    // false のとき呼び出し側は「新しいランナーを起動して再開する」別経路に進むため、この戻り値が重要。
  it('wakes a registered teammate without creating another runner', async () => {
    const unregister = registerTeammateController('agent-reviewer');
        // 【補足】タイムアウトを 60 秒と長くし、「タイムアウトで resolve した」のではなく
        // 「signal で起こされて resolve した」ことを確かめる。
    const waiting = waitForTeammateControllerSignal(
      'agent-reviewer',
      new AbortController().signal,
      60_000,
    );

    expect(signalTeammateController('agent-reviewer')).toBe(true);
    await expect(waiting).resolves.toBeUndefined();
    unregister();
    expect(signalTeammateController('agent-reviewer')).toBe(false);
  });

    // 【補足】チームの停止などで AbortController が中断されると、待機中の Promise が
    // AbortError で reject されることを検証する。中断できないと停止したはずのチームメイトが待ち続けてしまう。
  it('rejects an idle wait when the teammate lifecycle is stopped', async () => {
    const controller = new AbortController();
    registerTeammateController('agent-reviewer');
    const waiting = waitForTeammateControllerSignal(
      'agent-reviewer',
      controller.signal,
      60_000,
    );

    controller.abort();

    await expect(waiting).rejects.toMatchObject({ name: 'AbortError' });
  });

    // 【補足】tryRegisterTeammateController は同じ agentId に対して 1 つしか登録できないことを検証する。
    // 2 回目は undefined（登録失敗）になり、1 回目の解除関数を呼んだ後は再び登録できる。
    // 同じチームメイトのループが二重に動いてメッセージを取り合うのを防ぐためのガード。
  it('allows only one resumed runner to own a teammate', () => {
    const first = tryRegisterTeammateController('agent-reviewer');
    const second = tryRegisterTeammateController('agent-reviewer');

    expect(first).toBeTypeOf('function');
    expect(second).toBeUndefined();

    // 【補足】`first?.()` は first が undefined でなければ呼ぶ、という意味のオプショナル呼び出し。
    first?.();
    expect(tryRegisterTeammateController('agent-reviewer')).toBeTypeOf(
      'function',
    );
  });
});
