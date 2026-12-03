/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: mouse.ts のテスト。端末はマウス操作（クリック・ホイール・移動）を
// エスケープシーケンス（ESC で始まる制御文字列）として標準入力に送ってくる。それを解析してイベントに変換する処理を検証する
// （contexts/MouseContext.tsx と contexts/KeypressContext.tsx で使われる）。
// 形式は 2 種類ある。
// - SGR 形式: `ESC [ < ボタン ; 列 ; 行 M`（押下）または `m`（解放）。数値を 10 進数の文字列で送る新しい形式。
// - X11 形式: `ESC [ M` の後に 3 バイト（ボタン・列・行のそれぞれに 32 を足した文字）。古い形式で、座標 223 までしか表せない。
import { describe, it, expect } from 'vitest';
import {
  parseSGRMouseEvent,
  parseX11MouseEvent,
  isIncompleteMouseSequence,
  parseMouseEvent,
} from './mouse.js';
import { ESC } from './input.js';

describe('mouse utils', () => {
  // 【補足】SGR 形式の解析。ボタン番号のビットには修飾キー（Shift 4、Meta 8、Ctrl 16）や移動（32）、
  // ホイール（64 以上）の情報も含まれる。result.length は消費した文字数で、呼び出し側が入力から取り除く量になる。
  describe('parseSGRMouseEvent', () => {
    it('parses a valid SGR mouse press', () => {
      // Button 0 (left), col 37, row 25, press (M)
      // ボタン 0（左）、列 37、行 25、押下（M）。
      const input = `${ESC}[<0;37;25M`;
      const result = parseSGRMouseEvent(input);
      expect(result).not.toBeNull();
      expect(result!.event).toEqual({
        name: 'left-press',
        col: 37,
        row: 25,
        shift: false,
        meta: false,
        ctrl: false,
        button: 'left',
      });
      expect(result!.length).toBe(input.length);
    });

    it('parses a valid SGR mouse release', () => {
      // Button 0 (left), col 37, row 25, release (m)
      // ボタン 0（左）、列 37、行 25、解放（m）。
      const input = `${ESC}[<0;37;25m`;
      const result = parseSGRMouseEvent(input);
      expect(result).not.toBeNull();
      expect(result!.event).toEqual({
        name: 'left-release',
        col: 37,
        row: 25,
        shift: false,
        meta: false,
        ctrl: false,
        button: 'left',
      });
    });

    it('parses SGR with modifiers', () => {
      // Button 0 + Shift(4) + Meta(8) + Ctrl(16) = 0 + 4 + 8 + 16 = 28
      // ボタン 0 に Shift(4)、Meta(8)、Ctrl(16) を加えると、0 + 4 + 8 + 16 = 28。
      const input = `${ESC}[<28;10;20M`;
      const result = parseSGRMouseEvent(input);
      expect(result).not.toBeNull();
      expect(result!.event).toEqual({
        name: 'left-press',
        col: 10,
        row: 20,
        shift: true,
        meta: true,
        ctrl: true,
        button: 'left',
      });
    });

    it('parses SGR move event', () => {
      // Button 0 + Move(32) = 32
      // ボタン 0 に移動を表す 32 を加えると 32。
      const input = `${ESC}[<32;10;20M`;
      const result = parseSGRMouseEvent(input);
      expect(result).not.toBeNull();
      expect(result!.event.name).toBe('move');
      expect(result!.event.button).toBe('left');
    });

    // 【補足】64 はホイールを上に、65 は下に回したイベント。
    it('parses SGR scroll events', () => {
      expect(parseSGRMouseEvent(`${ESC}[<64;1;1M`)!.event.name).toBe(
        'scroll-up',
      );
      expect(parseSGRMouseEvent(`${ESC}[<65;1;1M`)!.event.name).toBe(
        'scroll-down',
      );
    });

    // 【補足】数値が欠けているなど形式に合わないものは null（マウスイベントではない）。
    it('returns null for invalid SGR', () => {
      expect(parseSGRMouseEvent(`${ESC}[<;1;1M`)).toBeNull();
      expect(parseSGRMouseEvent(`${ESC}[<0;1;M`)).toBeNull();
      expect(parseSGRMouseEvent(`not sgr`)).toBeNull();
    });
  });

  // 【補足】X11 形式の解析。3 バイトがそろわなければ null。
  describe('parseX11MouseEvent', () => {
    it('parses a valid X11 mouse press', () => {
      // Button 0 (left) + 32 = ' ' (space)
      // Col 1 + 32 = '!'
      // Row 1 + 32 = '!'
      // ボタン 0（左）に 32 を加えると空白。
      // 列 1、行 1 にそれぞれ 32 を加えると、どちらも「!」。
      const input = `${ESC}[M !!`;
      const result = parseX11MouseEvent(input);
      expect(result).not.toBeNull();
      expect(result!.event).toEqual({
        name: 'left-press',
        col: 1,
        row: 1,
        shift: false,
        meta: false,
        ctrl: false,
        button: 'left',
      });
      expect(result!.length).toBe(6);
    });

    it('returns null for incomplete X11', () => {
      expect(parseX11MouseEvent(`${ESC}[M !`)).toBeNull();
    });
  });

  // 【補足】入力が「マウスのシーケンスの途中」かを判定する。端末からの入力は分割されて届くことがあるため、
  // 途中なら続きが来るまで待ち、キー入力として誤って処理しないようにする。
  describe('isIncompleteMouseSequence', () => {
    it('returns true for prefixes', () => {
      expect(isIncompleteMouseSequence(ESC)).toBe(true);
      expect(isIncompleteMouseSequence(`${ESC}[`)).toBe(true);
      expect(isIncompleteMouseSequence(`${ESC}[<`)).toBe(true);
      expect(isIncompleteMouseSequence(`${ESC}[M`)).toBe(true);
    });

    it('returns true for partial SGR', () => {
      expect(isIncompleteMouseSequence(`${ESC}[<0;10;20`)).toBe(true);
    });

    it('returns true for partial X11', () => {
      expect(isIncompleteMouseSequence(`${ESC}[M `)).toBe(true);
      expect(isIncompleteMouseSequence(`${ESC}[M !`)).toBe(true);
    });

    it('returns false for complete SGR', () => {
      expect(isIncompleteMouseSequence(`${ESC}[<0;10;20M`)).toBe(false);
    });

    it('returns false for complete X11', () => {
      expect(isIncompleteMouseSequence(`${ESC}[M !!!`)).toBe(false);
    });

    // 【補足】普通の文字や矢印キーのシーケンスはマウスではないので、待たずにすぐ処理する。
    it('returns false for non-mouse sequences', () => {
      expect(isIncompleteMouseSequence('a')).toBe(false);
      expect(isIncompleteMouseSequence(`${ESC}[A`)).toBe(false); // Arrow up（上矢印キー。）
    });

    // 【補足】マウスのように始まったが長すぎるものは、途中ではなく壊れた入力とみなす。いつまでも待ち続けて入力が止まるのを防ぐ。
    it('returns false for garbage that started like a mouse sequence but got too long (SGR)', () => {
      const longGarbage = `${ESC}[<` + '0'.repeat(100);
      expect(isIncompleteMouseSequence(longGarbage)).toBe(false);
    });
  });

  // 【補足】SGR と X11 のどちらの形式でも解析できる入口の関数。
  describe('parseMouseEvent', () => {
    it('parses SGR', () => {
      expect(parseMouseEvent(`${ESC}[<0;1;1M`)).not.toBeNull();
    });
    it('parses X11', () => {
      expect(parseMouseEvent(`${ESC}[M !!!`)).not.toBeNull();
    });
  });
});
