/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: exit-guard.ts の createExitGuard（Ctrl+C / Ctrl+D の「2 回押しで終了」判定）を検証する。
// 1 回目の押下で「armed（待機）」状態になりフッターに「もう一度押すと終了」と表示、一定時間内（既定 1 秒）に
// 同じキーをもう一度押すと「exit」。時間切れ（onWindowExpired）で待機は解除される。
// Ink 版の ctrlCPressedOnce / ctrlDPressedOnce と同じく、キーごとに独立した待機時間（ウィンドウ）を持つ。
// 誤って 1 回押しただけでセッションが終了しないようにするための仕組み。vi.useFakeTimers で時間経過を制御して検証する。
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { createExitGuard, exitGuardHint } from './exit-guard.js';

describe('createExitGuard', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('first press arms, second press inside the window exits', () => {
    const guard = createExitGuard();
    expect(guard.press('ctrl-c')).toBe('armed');
    expect(guard.armedKey()).toBe('ctrl-c');
    vi.advanceTimersByTime(500);
    expect(guard.press('ctrl-c')).toBe('exit');
    expect(guard.armedKey()).toBeNull();
  });

  it('a press after the window expired arms again instead of exiting', () => {
    const onWindowExpired = vi.fn();
    const guard = createExitGuard({ onWindowExpired });
    expect(guard.press('ctrl-c')).toBe('armed');
    vi.advanceTimersByTime(1000);
    expect(onWindowExpired).toHaveBeenCalledWith('ctrl-c');
    expect(guard.armedKey()).toBeNull();
    expect(guard.press('ctrl-c')).toBe('armed');
  });

  it('ctrl-d arms with its own hint key and confirms on the same key', () => {
    const guard = createExitGuard();
    expect(guard.press('ctrl-d')).toBe('armed');
    expect(guard.armedKey()).toBe('ctrl-d');
    expect(guard.press('ctrl-d')).toBe('exit');
  });

  it('keeps independent per-key windows (ink ctrlCPressedOnce vs ctrlDPressedOnce)', () => {
    const guard = createExitGuard();
    // A different key arms its own window without cancelling the first
    // key's pending confirmation.
    // 日本語: 別のキーは自分専用のウィンドウを開始するが、最初のキーの確認待ちは取り消さない。
    expect(guard.press('ctrl-c')).toBe('armed');
    expect(guard.press('ctrl-d')).toBe('armed');
    expect(guard.armedKey()).toBe('ctrl-d');
    // The original key still confirms inside its own window.
    // 日本語: 最初のキーは自分のウィンドウ内なら引き続き終了を確定できる。
    expect(guard.press('ctrl-c')).toBe('exit');
    expect(guard.armedKey()).toBe('ctrl-d');
    // The other key's window is untouched until its own second press.
    // 日本語: もう一方のキーのウィンドウは、そのキー自身が 2 回目に押されるまで影響を受けない。
    expect(guard.press('ctrl-d')).toBe('exit');
    expect(guard.armedKey()).toBeNull();
  });

  it('expires each per-key window independently', () => {
    const onWindowExpired = vi.fn();
    const guard = createExitGuard({ onWindowExpired });
    guard.press('ctrl-c');
    guard.press('ctrl-d');
    vi.advanceTimersByTime(1000);
    expect(onWindowExpired).toHaveBeenCalledWith('ctrl-c');
    expect(onWindowExpired).toHaveBeenCalledWith('ctrl-d');
    expect(guard.press('ctrl-c')).toBe('armed');
  });

  it('disarm cancels a pending confirmation', () => {
    const onWindowExpired = vi.fn();
    const guard = createExitGuard({ onWindowExpired });
    expect(guard.press('ctrl-c')).toBe('armed');
    guard.disarm();
    vi.advanceTimersByTime(5000);
    expect(onWindowExpired).not.toHaveBeenCalled();
    expect(guard.press('ctrl-c')).toBe('armed');
  });

  it('dispose stops the pending timer', () => {
    const onWindowExpired = vi.fn();
    const guard = createExitGuard({ onWindowExpired });
    guard.press('ctrl-c');
    guard.dispose();
    vi.advanceTimersByTime(5000);
    expect(onWindowExpired).not.toHaveBeenCalled();
  });

  it('honours a custom window length', () => {
    const guard = createExitGuard({ windowMs: 250 });
    guard.press('ctrl-c');
    vi.advanceTimersByTime(249);
    expect(guard.press('ctrl-c')).toBe('exit');
    guard.press('ctrl-c');
    vi.advanceTimersByTime(251);
    expect(guard.press('ctrl-c')).toBe('armed');
  });
});

// 【補足】フッターに表示するヒント文言が Ink 版と同じであること。
describe('exitGuardHint', () => {
  it('matches the ink footer wording per key', () => {
    expect(exitGuardHint('ctrl-c')).toBe('Press Ctrl+C again to exit.');
    expect(exitGuardHint('ctrl-d')).toBe('Press Ctrl+D again to exit.');
  });
});
