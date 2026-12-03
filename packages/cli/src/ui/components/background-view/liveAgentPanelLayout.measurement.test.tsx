/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Runtime reproduction of the non-VP overflow flicker root cause.
 *
 * AppContainer reserves room for the footer with
 *   availableTerminalHeight = terminalHeight - controlsHeight - ...
 * where `controlsHeight` is measured from the controls box (which contains the
 * LiveAgentPanel) inside a `useLayoutEffect` gated by a dependency array. The
 * panel grows as agents launch, but the panel's only self-driven re-render is a
 * per-second elapsed-time tick that never changes the roster. So unless the
 * roster is part of the measurement effect's deps, the effect does not re-run
 * when an agent launches: `controlsHeight` stays stale, `availableTerminalHeight`
 * stays too large, the pending region overflows the terminal, and every repaint
 * forces the view back to the bottom with a flicker.
 *
 * This test faithfully mirrors that exact measurement contract on a minimal
 * component — real ink render, real `measureElement`, real
 * `getLiveAgentPanelLayoutKey` — and shows that:
 *   - WITHOUT the roster key in the deps, a roster that grows leaves the
 *     measured controls height (and thus availableHeight) stale; and
 *   - WITH the roster key in the deps, the controls are re-measured and the
 *     reserved room shrinks to match — which is exactly the one-line fix
 *     applied in AppContainer.
 *
 * 日本語
 * 非 VP モードで起きていた「はみ出し（overflow）によるちらつき（flicker）」の根本原因を、実行時に再現するテスト。
 *
 * AppContainer はフッターの領域を次の式で確保している:
 *   availableTerminalHeight = terminalHeight - controlsHeight - ...
 * ここで `controlsHeight` は、LiveAgentPanel を含むコントロール領域（controls box）を、依存配列付きの
 * `useLayoutEffect` 内で計測した値である。エージェントが起動するとパネルは伸びるが、パネル自身が
 * 引き起こす再描画は「毎秒の経過時間更新（tick）」だけで、これは一覧（roster）を変えない。
 * そのため、一覧が計測 effect の依存配列（deps）に入っていないと、エージェント起動時に effect が再実行されず、
 * `controlsHeight` が古いまま → `availableTerminalHeight` が大きすぎるまま → 描画中の領域がターミナルからはみ出し、
 * 再描画のたびに表示が最下部へ引き戻されてちらつく。
 *
 * このテストは、その計測の仕組みを最小限のコンポーネントで忠実に再現する（本物の ink の描画、
 * 本物の `measureElement`、本物の `getLiveAgentPanelLayoutKey` を使用）。そして次を示す:
 *   - 一覧キーを deps に入れない場合、一覧が増えても計測されたコントロール高さ（とそこから求める
 *     availableHeight）が古いまま残る。
 *   - 一覧キーを deps に入れた場合、コントロールが再計測され、確保領域もそれに合わせて縮む。
 *     これがまさに AppContainer に適用した 1 行の修正である。
 *
 * 【補足】useLayoutEffect は React の副作用フックで、描画結果が画面に反映される直前に同期的に実行される。
 * 第 2 引数の依存配列の要素が前回から変化したときだけ再実行される（空配列なら初回のみ）。
 * テスト名の「BUG:」「FIX:」は、修正前の振る舞いと修正後の振る舞いをそれぞれ固定（pin）している意味。
 */

import { describe, it, expect } from 'vitest';
import { useLayoutEffect, useRef, useState } from 'react';
import { render } from 'ink-testing-library';
import { Box, Text, measureElement, type DOMElement } from 'ink';
import { getLiveAgentPanelLayoutKey } from './liveAgentPanelVisibility.js';
import type { AgentDialogEntry } from '../../hooks/useBackgroundTaskView.js';

// 【補足】仮想ターミナルの高さ（行数）。availableHeight = TERMINAL_HEIGHT - controlsHeight の計算に使う。
const TERMINAL_HEIGHT = 24;

// 【補足】実行中エージェント 1 件分の一覧項目を作る。テストに不要なフィールドは省略して
// `as unknown as` で型を合わせている（型チェックを意図的に迂回するキャスト）。

const agent = (id: string): AgentDialogEntry =>
  ({
    kind: 'agent',
    id,
    description: 'desc',
    status: 'running',
    startTime: 0,
    abortController: new AbortController(),
  }) as unknown as AgentDialogEntry;

/**
 * Minimal stand-in for AppContainer's footer-measurement contract. The controls
 * box renders one row per agent (so its real measured height grows with the
 * roster), measures itself into `controlsHeight` via a useLayoutEffect, and
 * reports the resulting availableHeight. `wireRosterDep` toggles whether the
 * roster signal is part of the effect deps — i.e. buggy vs fixed.
 *
 * 日本語
 * AppContainer のフッター計測の仕組みを最小限に置き換えたもの。コントロール領域はエージェント 1 件につき
 * 1 行を描画し（そのため実測の高さは一覧に応じて伸びる）、useLayoutEffect で自分自身を計測して
 * `controlsHeight` に格納し、その結果の availableHeight を報告する。`wireRosterDep` は一覧の
 * 変化シグナルを effect の deps に入れるかどうか、すなわち「バグあり版」か「修正版」かを切り替える。
 *
 * 【補足】setControlsHeight に関数を渡し、値が同じなら prev をそのまま返して無駄な再描画を避けている。
 * report は描画のたびに呼ばれ、テスト側の変数へ最新の availableHeight を書き出すコールバック。
 */
function ControlsMeasured({
  entries,
  wireRosterDep,
  report,
}: {
  entries: readonly AgentDialogEntry[];
  wireRosterDep: boolean;
  report: (availableHeight: number) => void;
}) {
  const ref = useRef<DOMElement>(null);
  const [controlsHeight, setControlsHeight] = useState(0);

  const rosterKey = getLiveAgentPanelLayoutKey(entries, false);
  const deps = wireRosterDep ? [rosterKey] : [];

  useLayoutEffect(() => {
    if (!ref.current) return;
    const { height } = measureElement(ref.current);
    setControlsHeight((prev) => (prev === height ? prev : height));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);

  report(Math.max(0, TERMINAL_HEIGHT - controlsHeight));

  return (
    <Box flexDirection="column" ref={ref}>
      <Text>main</Text>
      {entries.map((e) => (
        <Text key={e.id}>{e.id} · running</Text>
      ))}
    </Box>
  );
}

// 【補足】一覧が空 → 3 件に増えたときの availableHeight の前後を測る。
// render 後に setTimeout(20ms) で待つのは、ink の描画と useLayoutEffect 内の state 更新による
// 再描画が完了するのを待つため。
async function measureGrowth(
  wireRosterDep: boolean,
): Promise<{ before: number; after: number }> {
  let availableHeight = -1;
  const report = (v: number) => {
    availableHeight = v;
  };

  const { rerender, unmount } = render(
    <ControlsMeasured
      entries={[]}
      wireRosterDep={wireRosterDep}
      report={report}
    />,
  );
  await new Promise((r) => setTimeout(r, 20));
  const before = availableHeight;

  // Three agents launch → the controls box is now three rows taller.
  // エージェントが 3 つ起動 → コントロール領域が 3 行高くなる。
  rerender(
    <ControlsMeasured
      entries={[agent('a1'), agent('a2'), agent('a3')]}
      wireRosterDep={wireRosterDep}
      report={report}
    />,
  );
  await new Promise((r) => setTimeout(r, 20));
  const after = availableHeight;

  unmount();
  return { before, after };
}

describe('LiveAgentPanel growth → controls re-measurement', () => {
  it('BUG: without the roster in the measurement deps, reserved room goes stale on growth', async () => {
    const { before, after } = await measureGrowth(false);
    // Footer was measured once with an empty roster and never again, so the
    // reserved room does not shrink even though the panel grew by three rows.
    // フッターは一覧が空のときに 1 回計測されたきりなので、パネルが 3 行伸びても確保領域は縮まない。
    expect(before).toBeGreaterThan(0);
    expect(after).toBe(before);
  });

  it('FIX: wiring the roster key into the deps re-measures, shrinking reserved room', async () => {
    const { before, after } = await measureGrowth(true);
    // The taller controls footprint is now reflected: less room is left for the
    // main content, so it can no longer overflow the terminal.
    // 背の高くなったコントロール領域が反映され、メインコンテンツに残る領域が減るので、
    // ターミナルからはみ出さなくなる。
    expect(after).toBeLessThan(before);
    expect(before - after).toBe(3); // exactly the three new agent rows （新しいエージェント 3 行分ちょうど）
  });
});
