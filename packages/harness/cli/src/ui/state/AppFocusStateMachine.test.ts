/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ui/state/AppFocusStateMachine.ts のテスト。
// この状態機械は「基底フォーカス（baseFocus、通常は Chat）」と、その上に積まれる
// 「オーバーレイ（overlayStack: Fullscreen や Dialog）」を管理し、最前面を effectiveFocus として返す。
// getActiveContexts() の結果は AppFocusContext.tsx の useAppFocusContextSync 経由で KeyboardContextRegistry に反映され、
// どのキーバインドが効くかが決まる。subscribe() は React の useSyncExternalStore 等から購読される【推測】。
import { describe, expect, it, vi } from 'vitest';

import { AppFocusStateMachine } from './AppFocusStateMachine.js';

describe('AppFocusStateMachine', () => {
  // ── Construction ──────────────────────────────────────────────────
  // 初期化。
  // 【補足】ここからは生成（Construction）直後の初期状態を確認するテスト。

  describe('construction', () => {
    it('defaults to Chat base focus with no overlays', () => {
      const sm = new AppFocusStateMachine();
      expect(sm.baseFocus).toBe('Chat');
      expect(sm.overlayStack).toEqual([]);
      expect(sm.effectiveFocus).toBe('Chat');
    });
  });

  // ── Base focus transitions ────────────────────────────────────────
  // 基底のフォーカス状態の遷移。

  describe('base focus transitions', () => {
    // 【補足】既に同じ状態への遷移は何もせず、購読者にも通知しない（無駄な再描画を防ぐ）。
    it('FOCUS_CHAT is idempotent when already Chat', () => {
      const sm = new AppFocusStateMachine();
      const listener = vi.fn();
      sm.subscribe(listener);

      sm.send({ type: 'FOCUS_CHAT' }); // already Chat（既に Chat にいる。）
      expect(listener).not.toHaveBeenCalled();
    });
  });

  // ── Overlay push/pop ──────────────────────────────────────────────
  // オーバーレイを積む操作と取り除く操作。

  describe('overlay stack', () => {
    it('pushes Fullscreen overlay', () => {
      const sm = new AppFocusStateMachine();
      sm.pushFullscreen();
      expect(sm.overlayStack).toEqual(['Fullscreen']);
      expect(sm.effectiveFocus).toBe('Fullscreen');
    });

    it('pushes Dialog overlay', () => {
      const sm = new AppFocusStateMachine();
      sm.pushDialog();
      expect(sm.overlayStack).toEqual(['Dialog']);
      expect(sm.effectiveFocus).toBe('Dialog');
    });

    it('stacks overlays — topmost wins', () => {
      const sm = new AppFocusStateMachine();
      sm.pushFullscreen();
      sm.pushDialog();
      expect(sm.overlayStack).toEqual(['Fullscreen', 'Dialog']);
      expect(sm.effectiveFocus).toBe('Dialog');
    });

    it('pops overlay returns to previous', () => {
      const sm = new AppFocusStateMachine();
      sm.pushFullscreen();
      sm.pushDialog();

      sm.popDialog();
      expect(sm.overlayStack).toEqual(['Fullscreen']);
      expect(sm.effectiveFocus).toBe('Fullscreen');

      sm.popFullscreen();
      expect(sm.overlayStack).toEqual([]);
      expect(sm.effectiveFocus).toBe('Chat'); // back to base（基底の状態に戻る。）
    });

    // 【補足】同じオーバーレイを 2 回積んでも 1 つにまとめる。二重 push で pop が 1 回足りなくなる不具合を防ぐ。
    it('deduplicates overlays', () => {
      const sm = new AppFocusStateMachine();
      sm.pushDialog();
      sm.pushDialog(); // no-op （何もしない）
      expect(sm.overlayStack).toEqual(['Dialog']);
    });

    it('pop on non-existent overlay is no-op', () => {
      const sm = new AppFocusStateMachine();
      const listener = vi.fn();
      sm.subscribe(listener);

      sm.popDialog(); // Dialog not in stack（スタックに Dialog はない。）
      expect(listener).not.toHaveBeenCalled();
    });

    it('CLEAR_OVERLAYS removes all overlays', () => {
      const sm = new AppFocusStateMachine();
      sm.pushFullscreen();
      sm.pushDialog();

      sm.send({ type: 'CLEAR_OVERLAYS' });
      expect(sm.overlayStack).toEqual([]);
      expect(sm.effectiveFocus).toBe('Chat');
    });
  });

  // ── Base focus + overlay interaction ──────────────────────────────
  // 基底のフォーカスとオーバーレイの関係。

  describe('base focus with overlays', () => {
    it('overlay remains when FOCUS_CHAT is sent', () => {
      const sm = new AppFocusStateMachine();
      sm.pushDialog();
      sm.send({ type: 'FOCUS_CHAT' });

      expect(sm.baseFocus).toBe('Chat');
      expect(sm.overlayStack).toEqual(['Dialog']);
      expect(sm.effectiveFocus).toBe('Dialog'); // overlay still on top（オーバーレイが引き続き最前面にある。）
    });

    it('popping last overlay reveals base focus', () => {
      const sm = new AppFocusStateMachine();
      sm.pushDialog();
      sm.popDialog();

      expect(sm.effectiveFocus).toBe('Chat');
    });
  });

  // ── getActiveContexts ───（有効なキーボードコンテキストの集合を求める）
  // ── getActiveContexts ─────────────────────────────────────────────

  describe('getActiveContexts', () => {
    it('Chat base → Global + Chat', () => {
      const sm = new AppFocusStateMachine();
      const contexts = sm.getActiveContexts();
      expect(contexts).toEqual(new Set(['Global', 'Chat']));
    });

    // 【補足】Dialog は「ブロッキング」なオーバーレイなので、下にある Chat のキー操作を無効にする。
    it('Dialog overlay blocks base context', () => {
      const sm = new AppFocusStateMachine();
      sm.pushDialog();
      const contexts = sm.getActiveContexts();
      expect(contexts).toEqual(new Set(['Global', 'Dialog']));
      expect(contexts.has('Chat')).toBe(false);
    });

    it('Fullscreen overlay does NOT block base context', () => {
      const sm = new AppFocusStateMachine();
      sm.pushFullscreen();
      const contexts = sm.getActiveContexts();
      // Fullscreen is non-blocking — Chat remains active for scroll etc.
      // Fullscreen は下の操作を妨げない。
      // スクロールなどのために Chat が有効なままになる。
      expect(contexts).toEqual(new Set(['Global', 'Chat', 'Fullscreen']));
    });

  });

  // ── Convenience queries ───────────────────────────────────────────
  // 状態を簡単に調べるための問い合わせ。

  describe('queries', () => {
    it('isEffective checks topmost focus', () => {
      const sm = new AppFocusStateMachine();
      expect(sm.isEffective('Chat')).toBe(true);

      sm.pushDialog();
      expect(sm.isEffective('Dialog')).toBe(true);
      expect(sm.isEffective('Chat')).toBe(false);
    });

    it('hasOverlayOf checks specific overlay', () => {
      const sm = new AppFocusStateMachine();
      expect(sm.hasOverlayOf('Dialog')).toBe(false);

      sm.pushDialog();
      expect(sm.hasOverlayOf('Dialog')).toBe(true);
      expect(sm.hasOverlayOf('Fullscreen')).toBe(false);
    });
  });

  // ── getSnapshot ───（不変のスナップショット取得）
  // ── getSnapshot ───────────────────────────────────────────────────

  describe('getSnapshot', () => {
    // 【補足】スナップショットは取得時点の値のコピーで、後の状態変化や外部からの書き換えの影響を受けないこと。
    // React はスナップショットの参照が変わったかで再描画を判断するので、不変であることが重要。
    it('returns immutable snapshot', () => {
      const sm = new AppFocusStateMachine();
      const s1 = sm.getSnapshot();
      sm.pushDialog();
      const s2 = sm.getSnapshot();

      // s1 is NOT mutated
      // s1 自体は変更されない。
      expect(s1.baseFocus).toBe('Chat');
      expect(s1.overlayStack).toEqual([]);
      expect(s2.overlayStack).toEqual(['Dialog']);
    });

    it('overlay stack is a copy', () => {
      const sm = new AppFocusStateMachine();
      sm.pushFullscreen();
      const snap = sm.getSnapshot();

      // Mutating the snapshot should not affect the machine
      // スナップショットを書き換えても状態機械に影響しないこと。
      (snap.overlayStack as string[]).push('Dialog');
      expect(sm.overlayStack).toEqual(['Fullscreen']);
    });
  });

  // ── Subscription ──────────────────────────────────────────────────
  // 状態変化の購読。

  describe('subscription', () => {
    it('notifies on state change', () => {
      const sm = new AppFocusStateMachine();
      const listener = vi.fn();
      sm.subscribe(listener);

      sm.pushDialog();
      expect(listener).toHaveBeenCalledTimes(1);
      // 【補足】リスナーは (新しい状態, 直前の状態) の 2 引数で呼ばれる。
      expect(listener).toHaveBeenCalledWith(
        expect.objectContaining({ overlayStack: ['Dialog'] }),
        expect.objectContaining({ overlayStack: [] }),
      );
    });

    it('does not notify when state does not change', () => {
      const sm = new AppFocusStateMachine();
      const listener = vi.fn();
      sm.subscribe(listener);

      sm.focusChat(); // already Chat（既に Chat にいる。）
      expect(listener).not.toHaveBeenCalled();
    });

    it('unsubscribe stops notifications', () => {
      const sm = new AppFocusStateMachine();
      const listener = vi.fn();
      const unsub = sm.subscribe(listener);

      unsub();
      sm.pushDialog();
      expect(listener).not.toHaveBeenCalled();
    });

    it('notifies on overlay changes', () => {
      const sm = new AppFocusStateMachine();
      const listener = vi.fn();
      sm.subscribe(listener);

      sm.pushFullscreen();
      expect(listener).toHaveBeenCalledTimes(1);

      sm.popFullscreen();
      expect(listener).toHaveBeenCalledTimes(2);
    });
  });

  // ── Integration: full focus lifecycle ─────────────────────────────
  // フォーカスのライフサイクル全体の統合テスト。

  describe('full lifecycle', () => {
    it('simulates typical user session', () => {
      const sm = new AppFocusStateMachine();

      // User starts in Chat
      // ユーザーは Chat から始める。
      expect(sm.effectiveFocus).toBe('Chat');

      // Dialog opens
      // Dialog が開く。
      sm.pushDialog();
      expect(sm.effectiveFocus).toBe('Dialog');
      expect(sm.baseFocus).toBe('Chat'); // base preserved（基底の状態を保持する。）

      // Dialog closes
      // Dialog が閉じる。
      sm.popDialog();
      expect(sm.effectiveFocus).toBe('Chat'); // returns to chat（Chat に戻る。）

    });
  });
});
