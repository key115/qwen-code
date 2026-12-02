/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// - `/arena status` で開く Arena の進行状況ダイアログ。セッションの状態とタスク、各エージェントの
//   ステータス・経過時間・出力トークン数・ラウンド数・ツール呼び出し数を表形式で表示する。
// - 呼び出し元: ../DialogManager.tsx（uiState.activeArenaDialog === 'status' かつ ArenaManager が存在）。
// - 一定間隔のタイマーで再描画し、ArenaManager から最新状態を読み直す（ポーリング方式）。
// - Esc / q / Enter で閉じる。

import type React from 'react';
import { useEffect, useMemo, useState } from 'react';
import { Box, Text } from 'ink';
import type { ArenaManager } from '@qwen-code/qwen-code-core/agents/arena/ArenaManager.js';
import { ArenaSessionStatus } from '@qwen-code/qwen-code-core/agents/arena/types.js';
import type { ArenaAgentState } from '@qwen-code/qwen-code-core/agents/arena/types.js';
import type { InProcessBackend } from '@qwen-code/qwen-code-core/agents/backends/InProcessBackend.js';
import { DISPLAY_MODE } from '@qwen-code/qwen-code-core/agents/backends/types.js';
import type { AgentStatsSummary } from '@qwen-code/qwen-code-core/agents/runtime/agent-statistics.js';
import { isSettledStatus } from '@qwen-code/qwen-code-core/agents/runtime/agent-types.js';
import { theme } from '../../semantic-colors.js';
import { useKeypress } from '../../hooks/useKeypress.js';
import { formatDuration } from '../../utils/formatters.js';
import { getArenaStatusLabel } from '../../utils/displayUtils.js';

// 【補足】再描画の間隔。プロセス内（in-process）バックエンドはメモリ上の統計を直接読めるので 1 秒、
// それ以外（ファイル経由で状態をポーリングするバックエンド）は 2 秒。
const STATUS_REFRESH_INTERVAL_MS = 2000;
const IN_PROCESS_REFRESH_INTERVAL_MS = 1000;

interface ArenaStatusDialogProps {
  manager: ArenaManager;
  closeArenaDialog: () => void;
  width?: number;
}

// 【補足】maxLen を超える文字列を末尾「…」付きで maxLen 文字に切り詰める。
function truncate(str: string, maxLen: number): string {
  if (str.length <= maxLen) return str;
  return str.slice(0, maxLen - 1) + '…';
}

// 【補足】表の列を揃えるため、len 文字に満たなければ空白で埋める（right なら右寄せ）。超える場合は切り詰める。
function pad(
  str: string,
  len: number,
  align: 'left' | 'right' = 'left',
): string {
  if (str.length >= len) return str.slice(0, len);
  const padding = ' '.repeat(len - str.length);
  return align === 'right' ? padding + str : str + padding;
}

// 【補足】経過時間。処理を終えた（settled＝終了状態か IDLE）エージェントは確定済みの所要時間、
// 実行中なら開始時刻から現在までの時間を返す。
function getElapsedMs(agent: ArenaAgentState): number {
  if (isSettledStatus(agent.status)) {
    return agent.stats.durationMs;
  }
  return Date.now() - agent.startedAt;
}

// 【補足】セッション全体のステータスを表示文言と色に変換する（エージェント単位の表示は
// ../../utils/displayUtils.ts の getArenaStatusLabel() が担う）。
function getSessionStatusLabel(status: ArenaSessionStatus): {
  text: string;
  color: string;
} {
  switch (status) {
    case ArenaSessionStatus.RUNNING:
      return { text: 'Running', color: theme.status.success };
    case ArenaSessionStatus.INITIALIZING:
      return { text: 'Initializing', color: theme.status.warning };
    case ArenaSessionStatus.IDLE:
      return { text: 'Idle', color: theme.status.success };
    case ArenaSessionStatus.COMPLETED:
      return { text: 'Completed', color: theme.status.success };
    case ArenaSessionStatus.CANCELLED:
      return { text: 'Cancelled', color: theme.status.warning };
    case ArenaSessionStatus.FAILED:
      return { text: 'Failed', color: theme.status.error };
    default:
      return { text: String(status), color: theme.text.secondary };
  }
}

// 【補足】Agent 列に表示するモデル名の最大文字数。
const MAX_MODEL_NAME_LENGTH = 35;

export function ArenaStatusDialog({
  manager,
  closeArenaDialog,
  width,
}: ArenaStatusDialogProps): React.JSX.Element {
  const [tick, setTick] = useState(0);

  // Detect in-process backend for live stats reading
  // （ライブ統計を読むため、プロセス内（in-process）バックエンドかどうかを判定する）
  // 【補足】`backend as InProcessBackend` は型アサーション（Java のキャストに近いが実行時検査は無い）。
  // 直前の type 判定で安全が確認済みのため使っている。
  const backend = manager.getBackend();
  const isInProcess = backend?.type === DISPLAY_MODE.IN_PROCESS;
  const inProcessBackend = isInProcess ? (backend as InProcessBackend) : null;

  // 【補足】setInterval で定期的に tick を増やして再描画させる。クリーンアップで clearInterval し、
  // ダイアログを閉じた後にタイマーが残らないようにする。
  useEffect(() => {
    const interval = isInProcess
      ? IN_PROCESS_REFRESH_INTERVAL_MS
      : STATUS_REFRESH_INTERVAL_MS;
    const timer = setInterval(() => {
      setTick((prev) => prev + 1);
    }, interval);
    return () => clearInterval(timer);
  }, [isInProcess]);

  // Force re-read on every tick
  // （tick ごとに強制的に読み直す）
  // 【補足】`void tick;` は値を使わない式文で、tick を参照していることを明示するだけのもの。
  // 実際の読み直しは、tick による再描画のたびに下の manager.getXxx() が呼ばれることで起きる。
  void tick;

  const sessionStatus = manager.getSessionStatus();
  const sessionLabel = getSessionStatusLabel(sessionStatus);
  const agents = manager.getAgentStates();
  const task = manager.getTask() ?? '';

  // For in-process mode, read live stats directly from AgentInteractive
  // （プロセス内モードでは、AgentInteractive からライブ統計を直接読む）
  // 【補足】agentId → 統計 の Map を作る。依存配列に tick を入れて tick ごとに作り直す。
  const liveStats = useMemo(() => {
    if (!inProcessBackend) return null;
    const statsMap = new Map<string, AgentStatsSummary>();
    for (const agent of agents) {
      const interactive = inProcessBackend.getAgent(agent.agentId);
      if (interactive) {
        statsMap.set(agent.agentId, interactive.getStats());
      }
    }
    return statsMap;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inProcessBackend, agents, tick]);

  const maxTaskLen = 60;
  const displayTask =
    task.length > maxTaskLen ? task.slice(0, maxTaskLen - 1) + '…' : task;

  // 【補足】各列の幅（文字数）。Agent 列だけは flexGrow で残り幅を使う。
  const colStatus = 14;
  const colTime = 8;
  const colTokens = 10;
  const colRounds = 8;
  const colTools = 8;

  useKeypress(
    (key) => {
      if (key.name === 'escape' || key.name === 'q' || key.name === 'return') {
        closeArenaDialog();
      }
    },
    { isActive: true },
  );

  // Inner content width: total width minus border (2) and paddingX (2*2)
  // （内側の幅: 全体の幅から枠線（2）と左右パディング（2×2）を引いたもの。区切り線の長さに使う）
  // 【補足】描画の構成（下の JSX コメントの訳を兼ねる）: Title＝タイトル（「Arena Status」＋セッション状態）、
  // Task＝タスク（60 文字超は切り詰め）、Table header＝表の見出し、Separator＝区切り線、
  // Agent rows＝エージェントごとの行。エージェントが 0 件ならその旨を表示する。
  // Tools 列は失敗が 1 件以上あれば「成功数/失敗数」を色分けし、無ければ合計数を表示する。
  const innerWidth = (width ?? 80) - 6;

  return (
    <Box
      borderStyle="round"
      borderColor={theme.border.default}
      flexDirection="column"
      paddingX={2}
      paddingY={1}
      width="100%"
    >
      {/* Title */}
      <Box>
        <Text bold color={theme.text.primary}>
          Arena Status
        </Text>
        <Text color={theme.text.secondary}> · </Text>
        <Text color={sessionLabel.color}>{sessionLabel.text}</Text>
      </Box>

      <Box height={1} />

      {/* Task */}
      <Box>
        <Text>
          <Text color={theme.text.secondary}>Task: </Text>
          <Text color={theme.text.primary}>&quot;{displayTask}&quot;</Text>
        </Text>
      </Box>

      <Box height={1} />

      {/* Table header */}
      <Box>
        <Box flexGrow={1}>
          <Text bold color={theme.text.secondary}>
            Agent
          </Text>
        </Box>
        <Box width={colStatus} justifyContent="flex-end">
          <Text bold color={theme.text.secondary}>
            Status
          </Text>
        </Box>
        <Box width={colTime} justifyContent="flex-end">
          <Text bold color={theme.text.secondary}>
            Time
          </Text>
        </Box>
        <Box width={colTokens} justifyContent="flex-end">
          <Text bold color={theme.text.secondary}>
            Tokens
          </Text>
        </Box>
        <Box width={colRounds} justifyContent="flex-end">
          <Text bold color={theme.text.secondary}>
            Rounds
          </Text>
        </Box>
        <Box width={colTools} justifyContent="flex-end">
          <Text bold color={theme.text.secondary}>
            Tools
          </Text>
        </Box>
      </Box>

      {/* Separator */}
      <Box>
        <Text color={theme.border.default}>{'─'.repeat(innerWidth)}</Text>
      </Box>

      {/* Agent rows */}
      {agents.map((agent) => {
        const label = agent.model.modelId;
        const { text: statusText, color } = getArenaStatusLabel(agent.status);
        const elapsed = getElapsedMs(agent);

        // Use live stats from AgentInteractive when in-process, otherwise
        // fall back to the cached ArenaAgentState.stats (file-polled).
        // （プロセス内なら AgentInteractive のライブ統計を使い、それ以外はキャッシュされた
        // ArenaAgentState.stats（ファイルをポーリングして得たもの）にフォールバックする）
        const live = liveStats?.get(agent.agentId);
        const outputTokens = live?.outputTokens ?? agent.stats.outputTokens;
        const rounds = live?.rounds ?? agent.stats.rounds;
        const toolCalls = live?.totalToolCalls ?? agent.stats.toolCalls;
        const successfulToolCalls =
          live?.successfulToolCalls ?? agent.stats.successfulToolCalls;
        const failedToolCalls =
          live?.failedToolCalls ?? agent.stats.failedToolCalls;

        return (
          <Box key={agent.agentId} flexDirection="column">
            <Box>
              <Box flexGrow={1}>
                <Text color={theme.text.primary}>
                  {truncate(label, MAX_MODEL_NAME_LENGTH)}
                </Text>
              </Box>
              <Box width={colStatus} justifyContent="flex-end">
                <Text color={color}>{statusText}</Text>
              </Box>
              <Box width={colTime} justifyContent="flex-end">
                <Text color={theme.text.primary}>
                  {pad(formatDuration(elapsed), colTime - 1, 'right')}
                </Text>
              </Box>
              <Box width={colTokens} justifyContent="flex-end">
                <Text color={theme.text.primary}>
                  {pad(outputTokens.toLocaleString(), colTokens - 1, 'right')}
                </Text>
              </Box>
              <Box width={colRounds} justifyContent="flex-end">
                <Text color={theme.text.primary}>
                  {pad(String(rounds), colRounds - 1, 'right')}
                </Text>
              </Box>
              <Box width={colTools} justifyContent="flex-end">
                {failedToolCalls > 0 ? (
                  <Text>
                    <Text color={theme.status.success}>
                      {successfulToolCalls}
                    </Text>
                    <Text color={theme.text.secondary}>/</Text>
                    <Text color={theme.status.error}>{failedToolCalls}</Text>
                  </Text>
                ) : (
                  <Text
                    color={
                      toolCalls > 0 ? theme.status.success : theme.text.primary
                    }
                  >
                    {pad(String(toolCalls), colTools - 1, 'right')}
                  </Text>
                )}
              </Box>
            </Box>
          </Box>
        );
      })}

      {agents.length === 0 && (
        <Box>
          <Text color={theme.text.secondary}>No agents registered yet.</Text>
        </Box>
      )}
    </Box>
  );
}
