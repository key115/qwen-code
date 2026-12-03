/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import {
  getLiveAgentPanelLayoutKey,
  getLiveAgentPanelVpMaxRows,
  isLiveAgentPanelVisibleEntry,
  TERMINAL_VISIBLE_MS,
} from './liveAgentPanelVisibility.js';
import type {
  AgentDialogEntry,
  DialogEntry,
} from '../../hooks/useBackgroundTaskView.js';

// 【補足】このファイルの役割:
// - ./liveAgentPanelVisibility.ts の純粋関数（LiveAgentPanel = 入力欄の下に出る実行中サブエージェント一覧の
//   表示判定・行数計算・レイアウトキー）の単体テスト。
// - getLiveAgentPanelLayoutKey は「パネルの高さが変わったか」を表す文字列キーで、AppContainer.tsx が
//   これの変化を見てフッターの高さを測り直す。キーが変わるべき時に変わり、変わるべきでない時
//   （毎秒の経過時間更新）には変わらないことが重要。
// - 下の agentEntry / shellEntry は一覧の 1 項目（DialogEntry）を作るテスト用ファクトリ。
//   kind で 'agent'（サブエージェント）と 'shell'（バックグラウンドシェル）を区別する判別共用体
//   （discriminated union）で、overrides で必要なフィールドだけ上書きする。

function agentEntry(
  overrides: Partial<AgentDialogEntry> = {},
): AgentDialogEntry {
  return {
    kind: 'agent',
    id: 'a',
    description: 'desc',
    status: 'running',
    startTime: 0,
    abortController: new AbortController(),
    ...overrides,
  } as AgentDialogEntry;
}

function shellEntry(overrides: Partial<DialogEntry> = {}): DialogEntry {
  return {
    kind: 'shell',
    shellId: 'bg_x',
    command: 'sleep 60',
    cwd: '/tmp',
    status: 'running',
    startTime: 0,
    outputPath: '/tmp/x.out',
    abortController: new AbortController(),
    ...overrides,
  } as DialogEntry;
}

// 【補足】パネルの行数（＝高さ）に影響する変化でキーが変わるかを網羅的に確認する。
describe('getLiveAgentPanelLayoutKey', () => {
  // 【補足】エージェントが増える → 行が増えて高さが伸びるのでキーが変わる。
  it('changes when an agent is added (panel grows)', () => {
    const before = getLiveAgentPanelLayoutKey([], false);
    const after = getLiveAgentPanelLayoutKey([agentEntry({ id: 'a1' })], false);
    expect(after).not.toBe(before);
  });

  // 【補足】エージェントが減る → 高さが縮むのでキーが変わる。
  it('changes when an agent is removed (panel shrinks)', () => {
    const two = getLiveAgentPanelLayoutKey(
      [agentEntry({ id: 'a1' }), agentEntry({ id: 'a2' })],
      false,
    );
    const one = getLiveAgentPanelLayoutKey([agentEntry({ id: 'a1' })], false);
    expect(one).not.toBe(two);
  });

  // 【補足】状態が running → completed に変わると行の表示内容（と表示期限）が変わるのでキーが変わる。
  it('changes when an agent status flips (running -> completed)', () => {
    const running = getLiveAgentPanelLayoutKey(
      [agentEntry({ id: 'a1', status: 'running' })],
      false,
    );
    const done = getLiveAgentPanelLayoutKey(
      [agentEntry({ id: 'a1', status: 'completed', endTime: 1 })],
      false,
    );
    expect(done).not.toBe(running);
  });

  // 【補足】パネルにフォーカスが当たると操作ヒント行が 1 行増えるので、第 2 引数（focus）でもキーが変わる。
  it('changes when panel focus toggles (adds the navigation hint row)', () => {
    const entries = [agentEntry({ id: 'a1' })];
    expect(getLiveAgentPanelLayoutKey(entries, true)).not.toBe(
      getLiveAgentPanelLayoutKey(entries, false),
    );
  });

  it('is STABLE across per-second elapsed-time ticks (no height change)', () => {
    // The panel re-renders every second to refresh elapsed time, but that
    // tick never touches the roster — the key must not churn, or AppContainer
    // would needlessly re-measure the footer every second.
    //
    // 日本語
    // パネルは経過時間を更新するため毎秒再描画されるが、その更新で一覧（roster）自体は変わらない。
    // ここでキーが無駄に変化すると、AppContainer が毎秒フッターを不必要に測り直してしまう。
    const entries = [
      agentEntry({ id: 'a1', status: 'running', startTime: 0 }),
      agentEntry({ id: 'a2', status: 'running', startTime: 0 }),
    ];
    const k1 = getLiveAgentPanelLayoutKey(entries, false);
    const k2 = getLiveAgentPanelLayoutKey(entries, false);
    expect(k2).toBe(k1);
  });

  // 【補足】パネルが描くのはエージェントのみ。シェル項目だけの一覧は空一覧と同じキーになる。
  it('ignores non-agent entries (panel renders only agents)', () => {
    const onlyShell = getLiveAgentPanelLayoutKey([shellEntry()], false);
    const empty = getLiveAgentPanelLayoutKey([], false);
    expect(onlyShell).toBe(empty);
  });
});

// Guard the assumption the layout key relies on: a finished agent stays
// visible (so its row keeps occupying height) for the eviction window, and
// only then shrinks the panel — the "safe" direction the key intentionally
// does not track.
//
// 日本語
// レイアウトキーが前提としている仮定を守るためのテスト: 終了したエージェントは退避（eviction）期間中
// 表示され続け（＝その行は高さを占め続け）、期間が過ぎてから初めてパネルが縮む。
// 縮む方向は「安全」な変化なので、キーはあえてこれを追跡していない。
// 【補足】isLiveAgentPanelVisibleEntry(entry, nowMs) は「現在時刻 nowMs においてその項目を表示するか」を返す。
describe('isLiveAgentPanelVisibleEntry (eviction window)', () => {
  // 【補足】シェル項目はパネルに出さない。
  it('returns false for non-agent entries', () => {
    expect(isLiveAgentPanelVisibleEntry(shellEntry(), 1000)).toBe(false);
  });

  // 【補足】実行中・一時停止中は endTime が無いので、時刻に関係なく常に表示。
  it('keeps running agents visible unconditionally (no endTime)', () => {
    expect(
      isLiveAgentPanelVisibleEntry(agentEntry({ status: 'running' }), 1000),
    ).toBe(true);
  });

  it('keeps paused agents visible unconditionally (no endTime)', () => {
    expect(
      isLiveAgentPanelVisibleEntry(agentEntry({ status: 'paused' }), 1000),
    ).toBe(true);
  });

  it('returns false for a terminal agent missing endTime (guards NaN)', () => {
    // nowMs - undefined would be NaN, and NaN <= window is false — assert the
    // explicit endTime guard short-circuits before that comparison.
    //
    // 日本語
    // nowMs - undefined は NaN になり、NaN <= window は false になる（偶然 false になるだけ）。
    // ここでは、その比較より前に明示的な endTime チェックで判定が打ち切られることを確認する。
    const entry = agentEntry({ status: 'completed' });
    expect(isLiveAgentPanelVisibleEntry(entry, 1000)).toBe(false);
  });

  // 【補足】境界値テスト: 終了から TERMINAL_VISIBLE_MS（8 秒）ちょうどまでは表示、1ms 超えたら非表示。
  it('keeps a terminal agent visible within the window, evicts after', () => {
    const entry = agentEntry({ status: 'completed', endTime: 1000 });
    expect(isLiveAgentPanelVisibleEntry(entry, 1000)).toBe(true);
    expect(
      isLiveAgentPanelVisibleEntry(entry, 1000 + TERMINAL_VISIBLE_MS),
    ).toBe(true);
    expect(
      isLiveAgentPanelVisibleEntry(entry, 1000 + TERMINAL_VISIBLE_MS + 1),
    ).toBe(false);
  });
});

// 【補足】VP（仮想化ビューポート）モードで、ターミナル高さからパネル最大行数を決める計算のテスト。
// 低い/普通/高い/不正値（0・負数・NaN）の各ケースで [3, 5] に収まることを確認する。
describe('getLiveAgentPanelVpMaxRows', () => {
  it('returns min rows (3) for short terminals', () => {
    expect(getLiveAgentPanelVpMaxRows(15)).toBe(3);
    expect(getLiveAgentPanelVpMaxRows(24)).toBe(3);
  });

  it('grows with terminal height', () => {
    // clamp(floor(h/10), 3, 5)
    // （高さを 10 で割って切り捨て、3〜5 の範囲に収める）
    expect(getLiveAgentPanelVpMaxRows(30)).toBe(3);
    expect(getLiveAgentPanelVpMaxRows(40)).toBe(4);
    expect(getLiveAgentPanelVpMaxRows(50)).toBe(5);
  });

  it('caps at max rows (5) for tall terminals', () => {
    expect(getLiveAgentPanelVpMaxRows(80)).toBe(5);
    expect(getLiveAgentPanelVpMaxRows(100)).toBe(5);
  });

  it('returns min rows for invalid heights', () => {
    expect(getLiveAgentPanelVpMaxRows(0)).toBe(3);
    expect(getLiveAgentPanelVpMaxRows(-1)).toBe(3);
    expect(getLiveAgentPanelVpMaxRows(Number.NaN)).toBe(3);
  });
});
