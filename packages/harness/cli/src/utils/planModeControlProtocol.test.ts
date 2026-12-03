/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  coreEvents,
  type Config,
} from '@qwen-code/core';
import {
  buildPlanModeSnapshot,
  installPlanModeEventBridge,
  setSdkPlanMode,
} from './planModeControlProtocol.js';

// 【補足】このファイルの役割: planModeControlProtocol.ts のテスト。Plan Mode（エージェントに
// 実際の編集をさせず、まず実行計画だけを立てさせるモード）を SDK から切り替える制御要求と、
// その状態変化を SDK の NDJSON ストリームへ通知するイベントブリッジを検証する。
// 呼び出し元: session/permissionMode.ts、thread-manager/thread-session/handlers/modeHandlers.ts。
// 重要な仕様: Plan Mode は権限モード（default / acceptEdits / dontAsk 等）とは独立した状態で、
// 切り替えても権限モードは変わらない。

// 【補足】Plan Mode の状態を内部変数 active で持つ偽の Config を作るヘルパー。
// enter / exit / resetPreApprovedPrompts / notifyPlanStateChanged が呼ばれた順番を calls に記録し、
// 「状態遷移 → 事前承認のリセット → 変更通知」という手順の順序をテストで確認できるようにする。
// `get isActive()` はゲッター（Java の getter メソッドをプロパティ風に書く TS/JS の構文）。

function makeConfig(options?: {
  active?: boolean;
  permissionMode?: 'default' | 'acceptEdits' | 'dontAsk';
  enabled?: boolean;
}) {
  let active = options?.active ?? false;
  const calls: string[] = [];
  const config = {
    isPlanMode: vi.fn(() => active),
    isPlanEnabled: vi.fn(() => options?.enabled ?? true),
    getPermissionMode: vi.fn(() => options?.permissionMode ?? 'default'),
    planStateManager: {
      get isActive() {
        return active;
      },
      enter: vi.fn(() => {
        calls.push('enter');
        active = true;
      }),
      exit: vi.fn(() => {
        calls.push('exit');
        active = false;
      }),
    },
    resetPreApprovedPrompts: vi.fn(() => calls.push('reset')),
    notifyPlanStateChanged: vi.fn(() => calls.push('notify')),
  } as unknown as Config;
  return { config, calls };
}

describe('Plan Mode SDK control protocol', () => {
  it('enters and exits Plan Mode without changing permission mode', () => {
    // 【補足】権限モード acceptEdits のまま Plan Mode に入り/出ても、権限モードが変わらないことを確認。
    // 入るときは enter → reset（事前承認済みプロンプトの破棄）→ notify の順、
    // 出るときは exit → notify の順で呼ばれる。
    const { config, calls } = makeConfig({
      permissionMode: 'acceptEdits',
    });

    expect(setSdkPlanMode(config, true)).toEqual({ active: true });
    expect(config.getPermissionMode()).toBe('acceptEdits');
    expect(calls).toEqual(['enter', 'reset', 'notify']);

    calls.length = 0;
    expect(setSdkPlanMode(config, false)).toEqual({ active: false });
    expect(config.getPermissionMode()).toBe('acceptEdits');
    expect(calls).toEqual(['exit', 'notify']);
  });

  it('treats repeated requests as idempotent snapshots', () => {
    // 【補足】冪等性（idempotent）: すでに Plan Mode のときに再度「入る」要求が来ても何もせず、
    // 現在の状態スナップショットだけを返す（不要な通知を出さない）。
    const { config, calls } = makeConfig({ active: true });

    expect(setSdkPlanMode(config, true)).toEqual({ active: true });
    expect(calls).toEqual([]);
    expect(buildPlanModeSnapshot(config)).toEqual({ active: true });
  });

  it('rejects entry when Plan Mode is disabled or permission mode blocks it', () => {
    // 【補足】設定で Plan Mode が無効な場合と、権限モードが dontAsk（確認なしで実行）のように
    // Plan Mode と両立しない場合は、例外で拒否する。SDK 側にはエラー応答として返る。
    const disabled = makeConfig({ enabled: false });
    expect(() => setSdkPlanMode(disabled.config, true)).toThrow(
      'Plan mode is disabled.',
    );

    const blocked = makeConfig({ permissionMode: 'dontAsk' });
    expect(() => setSdkPlanMode(blocked.config, true)).toThrow(
      'Plan mode is unavailable',
    );
  });

  it('projects PlanStateChanged as a full SDK snapshot and unsubscribes', () => {
    // 【補足】core の PlanStateChanged イベントが、差分ではなく完全なスナップショット
    // （plan_mode: { active }）を持つ system メッセージとして書き出されることを確認。
    // 購読解除後のイベントは書き出されない（呼び出し回数 1 のまま）。
    const writeNdjson = vi.fn();
    const unsubscribe = installPlanModeEventBridge({
      writeNdjson,
      sessionId: 'session-plan',
    });

    coreEvents.emitPlanStateChanged('session-plan', true);
    expect(writeNdjson).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'system',
        subtype: 'plan_mode_changed',
        plan_mode: { active: true },
        session_id: 'session-plan',
      }),
    );

    unsubscribe();
    coreEvents.emitPlanStateChanged('session-plan', false);
    expect(writeNdjson).toHaveBeenCalledTimes(1);
  });
});
