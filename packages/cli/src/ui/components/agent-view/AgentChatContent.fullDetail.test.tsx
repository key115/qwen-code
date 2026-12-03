/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Ctrl+O full-detail must reach the agent view's transcript items.
 *
 * Thinking blocks already honored the toggle here (HistoryItemDisplay reads
 * ThoughtExpandedContext itself), but the tool side never received
 * `fullDetail` — so `ui.showToolCallArgs` could render a truncated args row
 * advertising `(ctrl+o)` for a key that did nothing in this view.
 *
 * 日本語
 * Ctrl+O による「詳細表示（full detail）」の切り替えは、エージェントビューのトランスクリプト項目にも届かなければならない。
 *
 * 思考（thinking）ブロックはここでも既にこのトグルに従っていた（HistoryItemDisplay 自身が
 * ThoughtExpandedContext を読むため）。しかしツール側には `fullDetail` が一度も渡っておらず、
 * `ui.showToolCallArgs` を有効にすると、このビューでは何も起きないキーなのに `(ctrl+o)` と案内する
 * 切り詰められた引数行が描画されることがあった。
 *
 * 【補足】このファイルの役割: AgentChatContent.tsx（サブエージェント/チームメイトのタブに表示する会話履歴）が、
 * ThoughtExpandedContext の allExpanded（Ctrl+O で切り替わる全展開フラグ）を各 HistoryItemDisplay の
 * fullDetail prop として、確定済み領域（<Static>）とライブ領域（実行中のツール）の両方に渡すことを検証する。
 */

import { describe, it, expect, vi } from 'vitest';
import { render } from 'ink-testing-library';
import { Text } from 'ink';
import { EventEmitter } from 'node:events';
import { ThoughtExpandedProvider } from '../../contexts/ThoughtExpandedContext.js';
import type { AgentCore } from '@qwen-code/qwen-code-core';

// 【補足】モック版 HistoryItemDisplay が受け取った fullDetail を順番に記録する配列。テストではこの中身を検査する。
const receivedFullDetail: Array<boolean | undefined> = [];

// 【補足】HistoryItemDisplay を「fullDetail を記録して 'item' と描画するだけ」の偽物に置き換える。
vi.mock('../HistoryItemDisplay.js', () => ({
  HistoryItemDisplay: ({ fullDetail }: { fullDetail?: boolean }) => {
    receivedFullDetail.push(fullDetail);
    return <Text>item</Text>;
  },
}));

// 【補足】以下はいずれも AgentChatContent が依存する Context/Hook のモック。端末サイズや UI 状態を固定値にし、
// キー入力処理やエージェントビューの操作は何もしない関数にして、描画に必要な最小限の環境だけを用意する。
vi.mock('../../contexts/UIStateContext.js', () => ({
  useUIState: () => ({
    historyRemountKey: 0,
    availableTerminalHeight: 40,
    constrainHeight: false,
  }),
}));

vi.mock('../../hooks/useTerminalSize.js', () => ({
  useTerminalSize: () => ({ columns: 100, rows: 40 }),
}));

vi.mock('../../hooks/useKeypress.js', () => ({ useKeypress: () => {} }));

vi.mock('../../contexts/AgentViewContext.js', () => ({
  useAgentViewActions: () => ({ setAgentShellFocused: () => {} }),
}));

// 【補足】vi.mock を全部登録した後に動的 import（トップレベル await）で読み込むことで、モックが確実に適用された
// AgentChatContent を取得する。
const { AgentChatContent } = await import('./AgentChatContent.js');

// 【補足】AgentCore（サブエージェントの実行状態を持つコアオブジェクト。packages/core 側）の最小スタブを作る。
// getMessages() が返すメッセージ列が、そのまま画面に描画される会話履歴の元になる。
function makeCore(): AgentCore {
  const emitter = new EventEmitter();
  return {
    getEventEmitter: () => emitter,
    getMessages: () => [
      {
        role: 'assistant',
        content: 'hello from the subagent',
        timestamp: 0,
      },
      // An unmatched tool_call maps to a tool_group whose tool is still
      // Executing. `splitIndex` keeps such a group (and everything after it)
      // in the live area, so this fixture is what makes the second,
      // `isPending` render site run at all — without it the live-area
      // forwarding is unpinned.
      //
      // 日本語
      // 対応する結果（tool_result）のない tool_call は、ツールがまだ実行中（Executing）の tool_group に変換される。
      // `splitIndex` はそのようなグループ（とそれ以降のすべて）をライブ領域に残すので、このフィクスチャがあって初めて
      // 2 つ目の描画箇所（`isPending` 側）が実行される。これが無いと、ライブ領域への受け渡しは検証されないままになる。
      {
        role: 'tool_call',
        content: 'Tool call: replace',
        timestamp: 0,
        metadata: {
          callId: 'c1',
          toolName: 'replace',
          description: 'src/a.ts',
          args: { file_path: 'src/a.ts' },
        },
      },
    ],
    getPendingApprovals: () => new Map(),
    getLiveOutputs: () => new Map(),
    getShellPids: () => new Map(),
    runtimeContext: { getTargetDir: () => '' },
    modelConfig: { model: 'test-model' },
  } as unknown as AgentCore;
}

// 【補足】allExpanded を指定して描画し、各 HistoryItemDisplay が受け取った fullDetail の一覧を返すヘルパー。
const renderAt = (allExpanded: boolean) => {
  receivedFullDetail.length = 0;
  render(
    <ThoughtExpandedProvider
      value={{
        allExpanded,
        expandedHeadIds: new Set<number>(),
        toggle: () => {},
      }}
    >
      <AgentChatContent core={makeCore()} instanceKey="a@team" />
    </ThoughtExpandedProvider>,
  );
  return receivedFullDetail;
};

describe('AgentChatContent — Ctrl+O full detail', () => {
  // Both render sites must be covered: the committed <Static> tree and the
  // live area that holds executing/confirming tool groups. Pinning only the
  // former let a mutation dropping the live-area prop survive, which would
  // leave a running tool group advertising `(ctrl+o)` for a dead key.
  //
  // 日本語
  // 描画箇所は 2 つとも検証しなければならない: 確定済みの <Static> ツリーと、実行中/確認待ちのツールグループを
  // 保持するライブ領域。前者だけを固定していたときは、ライブ領域の prop を落とす変更（ミューテーション）が
  // テストをすり抜けてしまい、実行中のツールグループが効かないキーなのに `(ctrl+o)` を案内する状態が残りえた。
  const COMMITTED_AND_LIVE = 2;

  // 【補足】Ctrl+O で展開状態（allExpanded=true）なら、確定済み・ライブの両方の項目に fullDetail=true が渡ることを確認。
  it('forwards the expanded state to both committed and live items', () => {
    const seen = renderAt(true);
    expect(seen.length).toBe(COMMITTED_AND_LIVE);
    expect(seen).toEqual([true, true]);
  });

  // 【補足】トグルがオフなら両方とも fullDetail=false（折りたたみ表示）になることを確認。
  it('leaves both sites collapsed when the toggle is off', () => {
    const seen = renderAt(false);
    expect(seen.length).toBe(COMMITTED_AND_LIVE);
    expect(seen).toEqual([false, false]);
  });
});
