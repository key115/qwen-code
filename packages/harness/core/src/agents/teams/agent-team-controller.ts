/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: プロセス内チームメイト（in-process teammate）の「コントローラー」
// 登録と、待機中のチームメイトを起こす（wake）ためのシグナル機構を提供する。
// チームメイトはアイドル時に受信箱やタスクリストを確認し、何も無ければ
// waitForTeammateControllerSignal() で短時間眠る。新着メッセージやタスク追加があったとき、
// 送り手側が signalTeammateController() で即座に起こすことで、ポーリング間隔を待たずに応答できる。
// 主な呼び出し元:
//   - agents/subagent-tool.ts の runInProcessTeammateLoop() / waitForTeammateInput()（登録・待機）
//   - agents/teams/agent-team-tools.ts（SendMessage 後に宛先を起こす）
//   - tools/taskTools.ts（タスク割り当て時に担当者を起こす）
//   - agents/teams/agent-team-wakeup.ts（停止中チームメイトの再起動時に二重起動を防ぐ）

import { createAbortError } from '../../utils/delay.js';

// 【補足】モジュールレベルの状態（プロセス内で 1 つだけ存在するシングルトン的な変数）。
// activeControllers: 現在ループが動いているチームメイトの agentId 集合。
// wakeListeners: agentId ごとの「起こされたら呼ぶコールバック」の集合（待機中の Promise を解決する）。
const activeControllers = new Set<string>();
const wakeListeners = new Map<string, Set<() => void>>();

// 【補足】コントローラーを登録し、登録解除用の関数を返す（戻り値の関数を呼ぶと解除される）。
// 解除時には待機中のリスナーをすべて呼び出して起こすため、待っている Promise が取り残されない。

export function registerTeammateController(agentId: string): () => void {
  activeControllers.add(agentId);
  return () => {
    activeControllers.delete(agentId);
    const listeners = wakeListeners.get(agentId);
    wakeListeners.delete(agentId);
    for (const listener of listeners ?? []) {
      listener();
    }
  };
}

// 【補足】すでに同じ agentId のコントローラーが動いていれば undefined を返し、登録しない。
// 同じチームメイトのループが二重に起動するのを防ぐためのガード。
export function tryRegisterTeammateController(
  agentId: string,
): (() => void) | undefined {
  if (activeControllers.has(agentId)) return undefined;
  return registerTeammateController(agentId);
}

// 【補足】待機中のチームメイトを起こす。戻り値は「コントローラーが動いていたか」。
// false の場合、呼び出し元はチームメイトの再起動（agent-team-wakeup.ts）など別の手段を取る。
export function signalTeammateController(agentId: string): boolean {
  if (!activeControllers.has(agentId)) return false;
  for (const listener of wakeListeners.get(agentId) ?? []) {
    listener();
  }
  return true;
}

// 【補足】起こされる（signalTeammateController / 登録解除）か、timeoutMs（既定 500ms）経過するまで待つ。
// タイムアウトでも resolve するので、呼び出し側は受信箱を再確認するポーリングループとして使う。
// 中断シグナル（AbortSignal）が発火したら AbortError で reject する。
// どの終了経路でも cleanup() でタイマー・イベントリスナー・wake リスナーを外し、リークを防ぐ。
export function waitForTeammateControllerSignal(
  agentId: string,
  signal: AbortSignal,
  timeoutMs = 500,
): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(createAbortError());
  }

  return new Promise((resolve, reject) => {
    const listeners = wakeListeners.get(agentId) ?? new Set<() => void>();
    wakeListeners.set(agentId, listeners);

    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      listeners.delete(onWake);
      if (listeners.size === 0) {
        wakeListeners.delete(agentId);
      }
    };
    const finish = () => {
      cleanup();
      resolve();
    };
    const onWake = () => finish();
    const onAbort = () => {
      cleanup();
      reject(createAbortError());
    };
    // 【補足】unref() はこのタイマーだけが残っていても Node.js プロセスの終了を妨げないようにする指定。
    // `?.()` は unref が存在しない環境（ブラウザ等）では呼ばないオプショナル呼び出し。
    const timer = setTimeout(finish, timeoutMs);
    timer.unref?.();

    listeners.add(onWake);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

// 【補足】テスト専用。モジュールレベルの状態をテスト間でリセットする。
export function resetTeammateControllersForTest(): void {
  activeControllers.clear();
  wakeListeners.clear();
}
