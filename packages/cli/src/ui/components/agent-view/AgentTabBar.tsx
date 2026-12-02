/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview AgentTabBar — horizontal tab strip for in-process agent views.
 *
 * Rendered at the top of the terminal whenever in-process agents are registered.
 *
 * On the main tab, Left/Right switch tabs when the input buffer is empty.
 * On agent tabs, the tab bar uses an exclusive-focus model:
 *   - Down arrow at the input's bottom edge focuses the tab bar
 *   - Left/Right switch tabs only when the tab bar is focused
 *   - Up arrow: on Main with bg sub-agents → live agent panel; otherwise
 *     (agent tab, or no roster) → input. Typing also returns focus to input.
 *   - Down arrow: descends into the background-tasks pill when one is shown
 *     (a bg task / workflow is active); otherwise a no-op — the tab bar is
 *     then the bottom of the focus chain
 *
 * Tab indicators:  running,  idle/completed,  failed,  cancelled
 *
 * 日本語
 * AgentTabBar — プロセス内（in-process）エージェントのビューを切り替える横並びのタブ列。
 *
 * プロセス内エージェントが登録されている間、端末に描画される。
 *
 * メインタブでは、入力バッファが空のとき左右キーでタブを切り替える。
 * エージェントタブでは、タブバーは排他的フォーカス方式を取る:
 *   - 入力欄の最下行で ↓ を押すとタブバーにフォーカスが移る
 *   - 左右キーでのタブ切り替えはタブバーにフォーカスがあるときだけ
 *   - ↑: メインタブでバックグラウンドのサブエージェントがいればライブエージェントパネルへ、
 *     それ以外（エージェントタブ、または一覧が無い）なら入力欄へ。文字を打っても入力欄に戻る。
 *   - ↓: バックグラウンドタスクのピルが表示されている（バックグラウンドタスク／ワークフローが
 *     動いている）ならそこへ降りる。そうでなければ何もしない（タブバーがフォーカス連鎖の最下部）
 *
 * タブのインジケーター: 実行中、待機中／完了、失敗、中止
 * 【補足】上の英語行は記号が欠落しているが、実際の記号は statusIndicator() の ●（実行中＝警告色、
 * 待機中＝成功色）・✓（完了）・✗（失敗）・○（中止）。
 * 【注意: 実装との差異】このファイルの useKeypress は agentTabBarFocused が true のときだけ反応する。
 * メインタブでも、空の入力欄で ↓ を押してタブバーにフォーカスを移してから左右キーで切り替える
 * （InputPrompt.tsx の descendFromComposer()）。入力が空のときに左右キーで直接切り替える処理は見当たらない。
 */

// 【補足】このファイルの役割:
// - packages/cli/src/ui/layouts/DefaultAppLayout.tsx で、エージェントが 1 つ以上登録され
//   ダイアログが出ていないときに `<AgentTabBar />` として描画される。
// - 状態（activeView・agents・各種フォーカス）は AgentViewContext、タブ切り替えも
//   AgentViewContext の switchToNext()/switchToPrevious() が担う。このファイルは表示とキー操作だけ。
// - BackgroundTaskViewContext と連携し、↑/↓ でライブエージェントパネルやピルへフォーカスを渡す。

import { Box, Text } from 'ink';
import { useState, useEffect, useCallback } from 'react';
import { AgentEventType } from '@qwen-code/qwen-code-core/agents/runtime/agent-events.js';
import { AgentStatus } from '@qwen-code/qwen-code-core/agents/runtime/agent-types.js';
import {
  useAgentViewState,
  useAgentViewActions,
  type RegisteredAgent,
} from '../../contexts/AgentViewContext.js';
import {
  useBackgroundTaskViewState,
  useBackgroundTaskViewActions,
} from '../../contexts/BackgroundTaskViewContext.js';
import { useKeypress } from '../../hooks/useKeypress.js';
import { useUIState } from '../../contexts/UIStateContext.js';
import { useContextMenu } from '../../context-menu/ContextMenuContext.js';
import { theme } from '../../semantic-colors.js';
import { isLiveAgentPanelVisibleEntry } from '../background-view/liveAgentPanelVisibility.js';

// ─── Status Indicators ──────────────────────────────────────
// （ステータスインジケーター）
// 【補足】エージェントの現在のステータスから、タブ名の横に出す記号と色を決める。
// '\u25CF' などは Unicode エスケープで、行末コメントの記号そのもの。

function statusIndicator(agent: RegisteredAgent): {
  symbol: string;
  color: string;
} {
  const status = agent.interactiveAgent.getStatus();
  switch (status) {
    case AgentStatus.RUNNING:
    case AgentStatus.INITIALIZING:
      return { symbol: '\u25CF', color: theme.status.warning }; // ● running （実行中を表す）
    case AgentStatus.IDLE:
      return { symbol: '\u25CF', color: theme.status.success }; // ● idle (ready) （待機中＝入力を受け付けられる）
    case AgentStatus.COMPLETED:
      return { symbol: '\u2713', color: theme.status.success }; // ✓ completed （完了を表す）
    case AgentStatus.FAILED:
      return { symbol: '\u2717', color: theme.status.error }; // ✗ failed （失敗を表す）
    case AgentStatus.CANCELLED:
      return { symbol: '\u25CB', color: theme.text.secondary }; // ○ cancelled （中止を表す）
    default:
      return { symbol: '\u25CB', color: theme.text.secondary }; // ○ fallback （想定外の値のときの既定表示）
  }
}

// ─── Component ──────────────────────────────────────────────
// （コンポーネント本体）

export const AgentTabBar: React.FC = () => {
  const { activeView, agents, agentShellFocused, agentTabBarFocused } =
    useAgentViewState();
  const { switchToNext, switchToPrevious, setAgentTabBarFocused } =
    useAgentViewActions();
  const { entries: bgEntries } = useBackgroundTaskViewState();
  const { setLivePanelFocused, setPillFocused } =
    useBackgroundTaskViewActions();
  const { embeddedShellFocused } = useUIState();
  // An open right-click menu owns the arrow keys. KeypressContext broadcasts to
  // every subscriber and discards return values, so the overlay cannot consume
  // a key for us — without this the tab bar keeps switching tabs (remounting
  // the active tab, away from a teammate awaiting approval) and keeps releasing
  // its own focus under the menu, and nothing restores it afterwards.
  //
  // 日本語
  // 右クリックメニューが開いている間は、矢印キーはメニューのもの。KeypressContext は全購読者に
  // 配信して戻り値を捨てるので、オーバーレイがキーを消費してくれることはない。これが無いと、
  // タブバーがタブを切り替え続け（アクティブなタブを再マウントし、承認待ちのチームメイトから
  // 離れてしまう）、メニューの下で自分のフォーカスを解放し続け、その後それを戻す処理も無い。
  // 【補足】hasVisibleBgAgentRoster は、ライブエージェントパネルに表示される
  // バックグラウンドのサブエージェントが 1 つでもあるかを、呼ばれた時点の時刻で判定する関数。
  const { menu: contextMenu } = useContextMenu();
  const hasVisibleBgAgentRoster = () =>
    bgEntries.some((e) => isLiveAgentPanelVisibleEntry(e, Date.now()));

  // 【補足】タブバーのキー処理。埋め込みシェル操作中（メイン・エージェントどちらも）と、
  // タブバーにフォーカスが無いときは何もしない。←/→ でタブ切り替え、↑/Ctrl+P で上へ、
  // ↓/Ctrl+N でピルへ、印字可能文字で入力欄へフォーカスを返す。
  useKeypress(
    (key) => {
      if (embeddedShellFocused || agentShellFocused) return;
      if (!agentTabBarFocused) return;

      if (key.name === 'left') {
        switchToPrevious();
      } else if (key.name === 'right') {
        switchToNext();
      } else if (key.name === 'up' || (key.ctrl && key.name === 'p')) {
        setAgentTabBarFocused(false);
        // On Main, ascend to the live agent panel above the tab bar. On agent
        // tabs the panel isn't rendered, so ↑ just returns to the composer
        // (keeping AgentComposer's ↓/↑ round-trip symmetric).
        // （メインタブでは、タブバーの上にあるライブエージェントパネルへ上がる。エージェントタブでは
        // パネルが描画されないので、↑ は入力欄に戻るだけ（AgentComposer の ↓/↑ の往復を対称に保つ）。）
        if (activeView === 'main' && hasVisibleBgAgentRoster()) {
          setLivePanelFocused(true);
        }
      } else if (key.name === 'down' || (key.ctrl && key.name === 'n')) {
        // The tab bar is normally the bottom of the chain (input → panel →
        // tab bar; the panel is reached via ↑). But when the background-tasks
        // pill is also shown (a bg task / workflow is active), ↓ descends one
        // more step into the pill so it stays keyboard-reachable even with an
        // Arena roster present — completing the chain BackgroundTasksPill.tsx
        // documents (Composer ↓ → AgentTabBar ↓ → Pill ↓ → Dialog). Match
        // InputPrompt's descendFromComposer pill branch: shown ⇔ bgEntries > 0.
        //
        // 日本語
        // 通常タブバーはフォーカス連鎖の最下部（入力欄 → パネル → タブバー。パネルへは ↑ で行く）。
        // ただしバックグラウンドタスクのピルも表示されている（バックグラウンドタスク／ワークフローが
        // 動いている）場合は、↓ でさらに 1 段ピルへ降り、Arena の一覧があってもピルにキーボードで
        // 到達できるようにする。これで BackgroundTasksPill.tsx に書かれた連鎖
        // （Composer ↓ → AgentTabBar ↓ → Pill ↓ → Dialog）が完成する。判定は InputPrompt の
        // descendFromComposer のピル分岐と合わせる: 表示されている ⇔ bgEntries が 1 件以上。
        if (bgEntries.length > 0) {
          setAgentTabBarFocused(false);
          setPillFocused(true);
        }
      } else if (
        key.sequence &&
        key.sequence.length === 1 &&
        !key.ctrl &&
        !key.meta
      ) {
        // Printable character → return focus to input (key falls through
        // to BaseTextInput's useKeypress and gets typed normally)
        // （印字可能文字 → フォーカスを入力欄に戻す。キーはそのまま BaseTextInput の
        // useKeypress にも届き、通常どおり入力される）
        setAgentTabBarFocused(false);
      }
    },
    { isActive: contextMenu === null },
  );

  // Subscribe to STATUS_CHANGE events from all agents so the tab bar
  // re-renders when an agent's status transitions (e.g. RUNNING → COMPLETED).
  // Without this, status indicators would be stale until the next unrelated render.
  //
  // 日本語
  // 全エージェントの STATUS_CHANGE イベントを購読し、エージェントのステータスが遷移したとき
  // （例: RUNNING → COMPLETED）にタブバーを再描画する。これが無いと、無関係な再描画が起きるまで
  // ステータス表示が古いままになる。
  // 【補足】effect 内で各エミッターにリスナーを登録し、解除関数を cleanups 配列に集めて、
  // クリーンアップ時（agents が変わったとき・アンマウント時）にまとめて解除する。
  const [, setTick] = useState(0);
  const forceRender = useCallback(() => setTick((t) => t + 1), []);

  useEffect(() => {
    const cleanups: Array<() => void> = [];
    for (const [, agent] of agents) {
      const emitter = agent.interactiveAgent.getEventEmitter();
      if (emitter) {
        emitter.on(AgentEventType.STATUS_CHANGE, forceRender);
        cleanups.push(() =>
          emitter.off(AgentEventType.STATUS_CHANGE, forceRender),
        );
      }
    }
    return () => cleanups.forEach((fn) => fn());
  }, [agents, forceRender]);

  const isFocused = agentTabBarFocused;

  // Navigation hint varies by context
  // （操作ヒントは状況で変わる。フォーカス中は「←/→ 切り替え ↑ 入力欄」、それ以外は「↓ タブへ」）
  // 【補足】描画: 「Main」タブ、区切り線、各エージェントのタブ（モデル ID ＋ステータス記号）、
  // 操作ヒントの順に横へ並べる（下の JSX コメント Main tab / Separator / Agent tabs /
  // Navigation hint はそれぞれ メインタブ／区切り線／エージェントタブ／操作ヒント）。
  // タブバーにフォーカスが無い間は dimColor で全体を薄く表示する。
  const hint = isFocused ? '\u2190/\u2192 switch  \u2191 input' : '\u2193 tabs';

  return (
    <Box flexDirection="row" paddingX={1}>
      {/* Main tab */}
      <Box marginRight={1}>
        <Text
          bold={activeView === 'main'}
          dimColor={!isFocused}
          backgroundColor={
            activeView === 'main' ? theme.border.default : undefined
          }
          color={
            activeView === 'main' ? theme.text.primary : theme.text.secondary
          }
        >
          {' Main '}
        </Text>
      </Box>

      {/* Separator */}
      <Text dimColor={!isFocused} color={theme.border.default}>
        {'\u2502'}
      </Text>

      {/* Agent tabs */}
      {[...agents.entries()].map(([agentId, agent]) => {
        const isActive = activeView === agentId;
        const { symbol, color: indicatorColor } = statusIndicator(agent);

        return (
          <Box key={agentId} marginLeft={1}>
            <Text
              bold={isActive}
              dimColor={!isFocused}
              backgroundColor={isActive ? theme.border.default : undefined}
              color={isActive ? undefined : agent.color || theme.text.secondary}
            >
              {` ${agent.modelId} `}
            </Text>
            <Text dimColor={!isFocused} color={indicatorColor}>
              {` ${symbol}`}
            </Text>
          </Box>
        );
      })}

      {/* Navigation hint */}
      <Box marginLeft={2}>
        <Text color={theme.text.secondary}>{hint}</Text>
      </Box>
    </Box>
  );
};
