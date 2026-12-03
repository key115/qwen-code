/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Runtime reproduction of the agent-tab stale-viewport root cause (#9507).
 *
 * On an agent tab AppContainer sizes the transcript viewport from
 *   availableTerminalHeight = terminalHeight - controlsHeight - tabBarHeight
 * where `controlsHeight` is measured from the controls box (which contains
 * AgentComposer) inside a useLayoutEffect gated by a dependency array. The
 * agent footer grows when the agent reaches a terminal status (the
 * Completed/Failed row appears) or messages are queued while it streams, but
 * those changes live inside AgentComposer (agent events / local queue state)
 * and never touch AppContainer's own deps. So unless the composer-synced
 * layout key is part of the deps, the effect does not re-run: controlsHeight
 * stays stale-high and — once the transcript fills the viewport — the column
 * (viewport + grown composer + tab bar) lands past the terminal's last row.
 *
 * This test mirrors that measurement contract on a minimal component — real
 * ink render, real measureElement, real getAgentComposerLayoutKey — and shows
 * that WITHOUT the key in the deps a growing footer leaves the available
 * height stale, while WITH it the re-measure shrinks the reserved room by
 * exactly the growth. A real AppContainer cannot be exercised here because
 * ink-testing-library's rerender remounts it (re-running every mount effect
 * regardless of deps); see app-container-controls-dep.test.ts for the
 * source-level guard on the actual deps array.
 *
 * 日本語
 * エージェントタブで表示領域（ビューポート）の高さが古いまま残る不具合の根本原因を、実行時に再現するテスト（#9507）。
 *
 * エージェントタブでは、AppContainer がトランスクリプトのビューポートの高さを
 *   availableTerminalHeight = terminalHeight - controlsHeight - tabBarHeight
 * で決める。`controlsHeight` は操作領域の Box（AgentComposer を含む）を、依存配列で実行が制御される
 * useLayoutEffect の中で計測した値である。エージェントのフッターは、エージェントが終了状態に達したとき
 * （Completed/Failed の行が出る）や、ストリーミング中にメッセージがキューに入ったときに高くなるが、
 * それらの変化は AgentComposer の内部（エージェントのイベント / ローカルのキュー状態）にあり、
 * AppContainer 自身の依存値には一切触れない。そのため composer から同期されるレイアウトキーが依存配列に
 * 含まれていない限り effect は再実行されず、controlsHeight は古い値のまま残り、トランスクリプトがビューポートを
 * 埋めた時点で、列全体（ビューポート + 大きくなった composer + タブバー）が端末の最終行より下にはみ出してしまう。
 * 【注意: 実装との差異】原文は controlsHeight が "stale-high" と書いているが、実際に古いまま残るのは増加前の
 * 「小さい」controlsHeight で、高すぎる（過大）になるのは availableTerminalHeight の方（下のテストの検証内容を参照）。
 *
 * このテストは最小限のコンポーネントでその計測の契約を再現する — 本物の Ink 描画、本物の measureElement、
 * 本物の getAgentComposerLayoutKey を使い、依存配列にキーが「無い」とフッターが大きくなっても利用可能な高さが
 * 古いまま残り、キーが「ある」と再計測によって確保領域がちょうど増えた分だけ縮むことを示す。
 * 本物の AppContainer はここでは動かせない。ink-testing-library の rerender は AppContainer を再マウントし
 * （依存値に関係なくすべてのマウント時 effect を再実行する）ためである。実際の依存配列に対するソースレベルの
 * ガードは app-container-controls-dep.test.ts を参照。
 *
 * 【補足】useLayoutEffect は DOM（Ink では仮想的なレイアウトツリー）の確定直後、画面に反映する前に同期的に走る effect。
 * 第 2 引数の依存配列の値が前回と変わったときだけ再実行される（空配列ならマウント時の 1 回だけ）。
 */

import { describe, it, expect } from 'vitest';
import { useLayoutEffect, useRef, useState } from 'react';
import { render } from 'ink-testing-library';
import { Box, Text, measureElement, type DOMElement } from 'ink';
import { StreamingState } from '../../types.js';
import { getAgentComposerLayoutKey } from './AgentComposer.js';

// 【補足】テストで想定する端末の高さ（行数）。
const TERMINAL_HEIGHT = 24;
// The agent tab always renders a 1-row tab bar under the controls box;
// AppContainer subtracts it separately from availableTerminalHeight.
//
// 日本語
// エージェントタブでは、操作領域の Box の下に常に 1 行のタブバーが描画される。
// AppContainer はそれを availableTerminalHeight から別途差し引く。
const TAB_BAR_HEIGHT = 1;

// 【補足】getAgentComposerLayoutKey() に渡す、フッターの高さを左右する状態の組（AgentComposer.tsx 側と同じ形）。
interface FooterShape {
  streamingState: StreamingState;
  statusLabel: string;
  queuedMessageCount: number;
  inputText: string;
}

/** Rows the stand-in renders for the queued-message display. */
// 訳: キュー待ちメッセージ表示として、代役コンポーネントが描画する行数。
function queuedRows(count: number): number {
  if (count === 0) return 0;
  // 1 margin row + up to 3 previews + a "more" row, as in QueuedMessageDisplay
  // 訳: 余白 1 行 + 最大 3 件のプレビュー + 「さらに N 件」の行（QueuedMessageDisplay と同じ構成）。
  return 1 + Math.min(count, 3) + (count > 3 ? 1 : 0);
}

/**
 * Minimal stand-in for AppContainer's footer-measurement contract on the
 * agent tab. The controls box renders one row per height-shifting part of
 * AgentComposer (loading row, terminal status row, queued-message rows,
 * input line, footer row), measures itself into `controlsHeight` via a
 * useLayoutEffect, and reports the resulting available height.
 * `wireComposerKeyDep` toggles whether the composer layout key is part of
 * the effect deps — i.e. buggy vs fixed.
 *
 * 日本語
 * エージェントタブにおける AppContainer のフッター計測の契約を最小限に再現する代役。操作領域の Box は、
 * AgentComposer の高さを変えうる部品（読み込み中の行、終了状態の行、キュー待ちメッセージの行、入力行、フッター行）
 * ごとに 1 行を描画し、useLayoutEffect で自分自身を計測して `controlsHeight` に入れ、その結果の利用可能な高さを報告する。
 * `wireComposerKeyDep` は composer のレイアウトキーを effect の依存配列に含めるかどうか、つまり
 * バグありの状態か修正済みの状態かを切り替える。
 */
function AgentFooterMeasured({
  shape,
  wireComposerKeyDep,
  report,
}: {
  shape: FooterShape;
  wireComposerKeyDep: boolean;
  report: (availableHeight: number) => void;
}) {
  const ref = useRef<DOMElement>(null);
  const [controlsHeight, setControlsHeight] = useState(0);

  const composerKey = getAgentComposerLayoutKey(shape);
  const deps = wireComposerKeyDep ? [composerKey] : [];

  // 【補足】計測して高さが変わったときだけ state を更新する（同じ値なら prev を返して不要な再描画を防ぐ）。
  // deps が [] だと、この effect はマウント時の 1 回しか走らない = バグの再現。
  useLayoutEffect(() => {
    if (!ref.current) return;
    const { height } = measureElement(ref.current);
    setControlsHeight((prev) => (prev === height ? prev : height));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);

  report(Math.max(0, TERMINAL_HEIGHT - controlsHeight - TAB_BAR_HEIGHT));

  return (
    <Box flexDirection="column" ref={ref}>
      {shape.streamingState !== StreamingState.Idle && <Text>Thinking…</Text>}
      {shape.statusLabel !== '' && <Text>{shape.statusLabel}</Text>}
      {Array.from({ length: queuedRows(shape.queuedMessageCount) }, (_, i) => (
        <Text key={`queued-${i}`}>queued</Text>
      ))}
      <Text>{shape.inputText}</Text>
      <Text>footer</Text>
    </Box>
  );
}

// 【補足】(1) ストリーミング中の状態で描画して利用可能な高さ（before）を記録し、
// (2) 完了行とキュー 2 件が加わった状態で再描画して、再度の値（after）を返す。setTimeout(20) は描画と effect の反映待ち。
async function availableAfterGrowth(
  wireComposerKeyDep: boolean,
): Promise<{ before: number; after: number }> {
  let availableHeight = -1;
  const report = (v: number) => {
    availableHeight = v;
  };

  const streamingShape: FooterShape = {
    streamingState: StreamingState.Responding,
    statusLabel: '',
    queuedMessageCount: 0,
    inputText: 'hi',
  };

  const { rerender, unmount } = render(
    <AgentFooterMeasured
      shape={streamingShape}
      wireComposerKeyDep={wireComposerKeyDep}
      report={report}
    />,
  );
  await new Promise((r) => setTimeout(r, 20));
  const before = availableHeight;

  // The agent finishes (Completed status row appears) and two messages were
  // queued while it streamed: the footer grows by 1 + queuedRows(2) rows.
  //
  // 日本語
  // エージェントが終了し（Completed の状態行が出る）、ストリーミング中に 2 件のメッセージがキューに入っていた:
  // フッターは 1 + queuedRows(2) 行だけ大きくなる。
  rerender(
    <AgentFooterMeasured
      shape={{
        ...streamingShape,
        statusLabel: 'Completed',
        queuedMessageCount: 2,
      }}
      wireComposerKeyDep={wireComposerKeyDep}
      report={report}
    />,
  );
  await new Promise((r) => setTimeout(r, 20));
  const after = availableHeight;
  unmount();
  return { before, after };
}

// 【補足】依存配列へのキーの有無で、フッターが大きくなった後の再計測が起きるかどうかを比較する。
describe('agent composer footer re-measurement (#9507)', () => {
  // 【補足】キーが依存配列に無いと、フッターが大きくなっても利用可能な高さが変わらない（= バグの状態）ことを確認。
  it('leaves the available height stale without the composer key dep', async () => {
    const { before, after } = await availableAfterGrowth(false);
    // The footer objectively grew, but the measurement effect never
    // re-runs: the reserved room stays overestimated by exactly the growth.
    //
    // 日本語
    // フッターは実際に大きくなったのに計測 effect が再実行されないので、確保領域はちょうど増加分だけ過大評価されたままになる。
    expect(after).toBe(before);
  });

  // 【補足】キーが依存配列にあれば再計測され、利用可能な高さがちょうど増加分だけ減ることを確認（= 修正済みの状態）。
  it('re-measures and shrinks the reserved room with the composer key dep', async () => {
    const growth = 1 + queuedRows(2); // Completed row + queued display （訳: Completed 行 + キュー表示）
    const { before, after } = await availableAfterGrowth(true);
    expect(after).toBe(before - growth);
  });
});

// 【補足】レイアウトキーが、フッターの高さを変えうる各要素の変化に反応し、変化が無ければ同じ値になることを確認する。
// キーが変わらないと再計測されず、逆に毎回変わると無駄な再計測が走るため、両方向の性質が重要。
describe('getAgentComposerLayoutKey', () => {
  const base: FooterShape = {
    streamingState: StreamingState.Idle,
    statusLabel: '',
    queuedMessageCount: 0,
    inputText: '',
  };

  // 【補足】状態が同じなら（別オブジェクトでも）同じキーになることを確認。
  it('is stable for unchanged footer state', () => {
    expect(getAgentComposerLayoutKey(base)).toBe(
      getAgentComposerLayoutKey({ ...base }),
    );
  });

  // 【補足】終了状態の行が出たらキーが変わることを確認。
  it('changes when the terminal status row appears', () => {
    expect(
      getAgentComposerLayoutKey({ ...base, statusLabel: 'Completed' }),
    ).not.toBe(getAgentComposerLayoutKey(base));
  });

  // 【補足】メッセージがキューに入ったらキーが変わることを確認。
  it('changes when messages are queued', () => {
    expect(
      getAgentComposerLayoutKey({ ...base, queuedMessageCount: 2 }),
    ).not.toBe(getAgentComposerLayoutKey(base));
  });

  // 【補足】入力テキストが伸びたら（折り返しで高さが変わりうるので）キーが変わることを確認。
  it('changes when the input text grows', () => {
    expect(getAgentComposerLayoutKey({ ...base, inputText: 'hello' })).not.toBe(
      getAgentComposerLayoutKey(base),
    );
  });

  // 【補足】読み込み中の行の表示/非表示（ストリーミング状態）が切り替わったらキーが変わることを確認。
  it('changes when the loading row toggles (streaming state)', () => {
    expect(
      getAgentComposerLayoutKey({
        ...base,
        streamingState: StreamingState.Responding,
      }),
    ).not.toBe(getAgentComposerLayoutKey(base));
  });
});
