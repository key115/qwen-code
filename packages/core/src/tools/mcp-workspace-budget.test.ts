/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { McpBudgetEvent, McpBudgetMode } from './mcp-client-manager.js';
import { WorkspaceMcpBudget } from './mcp-workspace-budget.js';

// 【補足】このファイルの役割: WorkspaceMcpBudget（ワークスペース全体で同時に起動できる MCP サーバー数の
// 「予算（上限）」を管理するクラス、mcp-workspace-budget.ts）の単体テスト。
// 実運用では mcp-transport-pool.ts の McpTransportPool が接続確保（acquire）/解放（release）のたびに
// tryReserve()/release() を呼び、上限超過時は接続を拒否したりイベントで警告したりする。
// モードは 3 種類: 'enforce'（上限を超えたら拒否）、'warn'（拒否せず計測・警告のみ）、'off'（何もしない）。
// 検証の柱:
//   1. 予約（tryReserve）の戻り値 'reserved' / 'already_held' / 'refused'
//   2. 解放（release）で枠が空くこと
//   3. 75% 到達時の警告が 1 回だけ出て、37.5% を下回るまで再発火しない（ヒステリシス）こと
//   4. 一括起動パス（bulk pass）中の拒否を 1 つの refused_batch イベントにまとめること

/** A budget; the `onEvent` key is present only when a listener is given. */
// テスト用に予算オブジェクトを作るヘルパー。`onEvent` キーはリスナーが渡されたときだけ設定される。
// 【補足】`...(onEvent && { onEvent })` は onEvent が undefined ならスプレッド対象が falsy になり
// 何も追加されない、という TypeScript/JavaScript の慣用句。キー自体を「無い」状態にしたいときに使う。
const mk = (clientBudget: number, mode: McpBudgetMode, onEvent?: () => void) =>
  new WorkspaceMcpBudget({ clientBudget, mode, ...(onEvent && { onEvent }) });

// 【補足】複数のサーバー名を順に予約するだけのヘルパー（戻り値は見ない）。
const reserve = (budget: WorkspaceMcpBudget, ...names: string[]) =>
  names.forEach((name) => budget.tryReserve(name));

describe('WorkspaceMcpBudget', () => {
  // 【補足】予約処理の基本動作。同じ名前の 2 回目は枠を消費しない（キーはサーバー名）ことも確認する。
  describe('tryReserve', () => {
    it('returns reserved on first acquire of a name', () => {
      const budget = mk(3, 'enforce');
      expect(budget.tryReserve('foo')).toBe('reserved');
      expect(budget.getReservedCount()).toBe(1);
    });

    it('returns already_held on second acquire of same name', () => {
      const budget = mk(3, 'enforce');
      budget.tryReserve('foo');
      expect(budget.tryReserve('foo')).toBe('already_held');
      expect(budget.getReservedCount()).toBe(1);
    });

    it('returns refused under enforce mode when cap is full', () => {
      const budget = mk(2, 'enforce');
      expect(budget.tryReserve('a')).toBe('reserved');
      expect(budget.tryReserve('b')).toBe('reserved');
      expect(budget.tryReserve('c')).toBe('refused');
      expect(budget.getReservedCount()).toBe(2);
    });

    // 【補足】warn モードは「計測のみ」なので上限を超えても予約を許可し、カウントは増え続ける。
    it('still reserves under warn mode past cap (measure-only)', () => {
      const budget = mk(2, 'warn');
      reserve(budget, 'a', 'b');
      expect(budget.tryReserve('c')).toBe('reserved');
      expect(budget.getReservedCount()).toBe(3);
    });

    // 【補足】off モードでは常に 'reserved' を返すが、何も記録しない（カウントは 0 のまま）。
    it('off mode is a no-op (no slot tracked)', () => {
      const budget = mk(1, 'off');
      expect(budget.tryReserve('a')).toBe('reserved');
      expect(budget.getReservedCount()).toBe(0);
    });
  });

  // 【補足】解放処理。未予約の名前を解放しても例外にせず false を返す（冪等: 何度呼んでも安全）。
  describe('release', () => {
    it('clears the slot and returns true if held', () => {
      const budget = mk(2, 'enforce');
      budget.tryReserve('foo');
      expect(budget.release('foo')).toBe(true);
      expect(budget.getReservedCount()).toBe(0);
    });

    it('returns false if not held (idempotent)', () => {
      expect(mk(2, 'enforce').release('never-reserved')).toBe(false);
    });

    it('frees capacity for a fresh reservation', () => {
      const budget = mk(2, 'enforce');
      reserve(budget, 'a', 'b');
      expect(budget.tryReserve('c')).toBe('refused');
      budget.release('a');
      expect(budget.tryReserve('c')).toBe('reserved');
    });
  });

  // 【補足】ヒステリシス（hysteresis）付き警告: 使用率が 75% を上方向にまたいだときに 1 回だけ
  // budget_warning を出し、37.5%（75% の半分）を下回るまで「再武装（re-arm）」しない。
  // 75% 付近で予約/解放を繰り返したときに警告が連発するのを防ぐための仕組み。
  describe('hysteresis warning', () => {
    it('fires once on upward 75% crossing', () => {
      const onEvent = vi.fn();
      const budget = mk(4, 'enforce', onEvent);
      reserve(budget, 'a', 'b'); // 25%, 50% — no fire （25%・50% では発火しない）
      expect(onEvent).not.toHaveBeenCalled();
      budget.tryReserve('c'); // 75% — fires （75% で発火）
      expect(onEvent).toHaveBeenCalledTimes(1);
      expect(onEvent.mock.calls[0]?.[0]).toMatchObject({
        kind: 'budget_warning',
        reservedCount: 3,
        budget: 4,
        thresholdRatio: 0.75,
      });
    });

    it('does not re-fire while above threshold', () => {
      const onEvent = vi.fn();
      // 'c' reaches 75% and fires once; 'd' at 100% does not fire.
      // 'c' で 75% に達して 1 回発火し、'd' で 100% になっても再発火しない。
      reserve(mk(4, 'enforce', onEvent), 'a', 'b', 'c', 'd');
      expect(onEvent).toHaveBeenCalledTimes(1);
    });

    it('re-arms only after dropping below 37.5%', () => {
      const onEvent = vi.fn();
      const budget = mk(4, 'enforce', onEvent);
      reserve(budget, 'a', 'b', 'c'); // 75% — fires （発火）
      budget.release('a'); // 50% — still over 37.5%, doesn't re-arm （まだ 37.5% 超なので再武装しない）
      budget.release('b'); // 25% — drops below 37.5%, re-arms （37.5% 未満になり再武装）
      budget.tryReserve('a'); // 50% — armed but below 75%, no fire （武装済みだが 75% 未満なので発火しない）
      budget.tryReserve('b'); // 75% — fires again （再び発火）
      expect(onEvent).toHaveBeenCalledTimes(2);
    });

    it('off mode is a hard no-op (no events ever)', () => {
      const onEvent = vi.fn();
      reserve(mk(1, 'off', onEvent), 'a', 'b', 'c');
      expect(onEvent).not.toHaveBeenCalled();
    });
  });

  // 【補足】拒否のまとめ通知: 起動時などに全 MCP サーバーを一括で発見・接続する処理
  // （mcp-client-manager.ts の discoverAllMcpTools* パス）では、beginBulkPass()〜endBulkPass() の間に
  // recordRefusal() で記録した拒否を、endBulkPass() 時に 1 つの refused_batch イベントにまとめて通知する。
  // サーバーごとに通知すると UI やログが大量の警告で埋まるのを防ぐため。
  describe('refused batch coalescing', () => {
    it('coalesces per-pass refusals into one refused_batch event', () => {
      const onEvent = vi.fn();
      const budget = mk(1, 'enforce', onEvent);
      budget.beginBulkPass();
      budget.tryReserve('a'); // reserved （予約される）
      onEvent.mockClear(); // ignore the warning event from a's reservation （a の予約で出た警告イベントは無視する）
      budget.tryReserve('b'); // refused （拒否される）
      budget.recordRefusal('b', 'stdio');
      budget.tryReserve('c'); // refused （拒否される）
      budget.recordRefusal('c', 'sse');
      budget.tryReserve('d'); // refused （拒否される）
      budget.recordRefusal('d', 'stdio');
      // No event yet — bulk pass open.
      // バルクパスがまだ開いているので、この時点ではイベントは出ない。
      expect(onEvent).not.toHaveBeenCalled();
      budget.endBulkPass();
      expect(onEvent).toHaveBeenCalledTimes(1);
      expect(onEvent.mock.calls[0]?.[0]).toMatchObject({
        kind: 'refused_batch',
        budget: 1,
        mode: 'enforce',
      });
      const batch = onEvent.mock.calls[0]?.[0] as McpBudgetEvent & {
        refusedServers: Array<{ name: string; transport: string }>;
      };
      expect(batch.refusedServers.map((r) => r.name)).toEqual(['b', 'c', 'd']);
    });

    it('exposes refused names via getRefusedServerNames', () => {
      const budget = mk(1, 'enforce');
      budget.beginBulkPass();
      budget.tryReserve('a');
      budget.recordRefusal('b', 'stdio');
      budget.recordRefusal('c', 'stdio');
      budget.endBulkPass();
      expect(budget.getRefusedServerNames()).toEqual(['b', 'c']);
    });

    it('clears refused names at start of next bulk pass', () => {
      const budget = mk(1, 'enforce');
      budget.beginBulkPass();
      budget.tryReserve('a');
      budget.recordRefusal('b', 'stdio');
      budget.endBulkPass();
      expect(budget.getRefusedServerNames()).toEqual(['b']);
      budget.beginBulkPass();
      // Snapshot path between begin and end should see empty.
      // begin と end の間に状態を取得する経路では、空（前回分はクリア済み）に見えるべき。
      expect(budget.getRefusedServerNames()).toEqual([]);
      budget.endBulkPass();
    });
  });

  describe('getters', () => {
    it('reports configured mode + budget unchanged', () => {
      const budget = mk(5, 'warn');
      expect(budget.getMode()).toBe('warn');
      expect(budget.getBudget()).toBe(5);
    });

    // 【補足】getReservedSlots は内部配列そのものではなくコピーを返すこと（外から書き換えても内部状態が壊れない、
    // Java でいう防御的コピー）を確認する。
    it('returns fresh array from getReservedSlots', () => {
      const budget = mk(3, 'enforce');
      reserve(budget, 'a', 'b');
      budget.getReservedSlots().push('mutate-me');
      expect(budget.getReservedSlots()).toEqual(['a', 'b']);
    });
  });
});
