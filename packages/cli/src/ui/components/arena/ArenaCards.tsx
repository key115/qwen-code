/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// - Arena（同じタスクを複数のモデル／エージェントに並行して解かせ、結果を比較する機能）の
//   結果カードを描画する。会話履歴の 1 項目として表示される。
// - 呼び出し元: ../HistoryItemDisplay.tsx。履歴項目の type が 'arena_agent_complete' なら
//   ArenaAgentCard（エージェント 1 体の完了カード）、'arena_session_complete' なら
//   ArenaSessionCard（セッション全体の比較サマリー）を描く。
// - データ型 ArenaAgentCardData は ../../types.ts で定義される。

import type React from 'react';
import { Box, Text } from 'ink';
import { theme } from '../../semantic-colors.js';
import { formatDuration } from '../../utils/formatters.js';
import { getArenaStatusLabel } from '../../utils/displayUtils.js';
import type { ArenaAgentCardData } from '../../types.js';
import type { ArenaDiffSummary } from '@qwen-code/qwen-code-core';

// ─── Helpers ────────────────────────────────────────────────
// （ヘルパー。見出しのみで、実際のヘルパー関数はセッションカードの前に定義されている）

// ─── Agent Complete Card ────────────────────────────────────
// （エージェント完了カード）

interface ArenaAgentCardProps {
  agent: ArenaAgentCardData;
  width?: number;
}

export const ArenaAgentCard: React.FC<ArenaAgentCardProps> = ({
  agent,
  width,
}) => {
  const { icon, text, color } = getArenaStatusLabel(agent.status);
  const duration = formatDuration(agent.durationMs);
  const tokens = agent.totalTokens.toLocaleString();
  const inTokens = agent.inputTokens.toLocaleString();
  const outTokens = agent.outputTokens.toLocaleString();

  // 【補足】カードの構成（下の JSX コメントの訳を兼ねる）:
  // - 1 行目: ステータスアイコン＋ラベル＋ステータス文言＋所要時間
  // - 2 行目: トークン数（合計と入力／出力の内訳）。toLocaleString() で 3 桁区切りにしている。
  // - 3 行目: ツール呼び出し数。失敗が 1 件以上あるときだけ成功（✓）／失敗（✕）の件数を色付きで併記する。
  // - エラー行: エラーで終了した場合のみ表示。
  return (
    <Box flexDirection="column" width={width}>
      {/* Line 1: Status icon + text + label + duration */}
      <Box>
        <Text color={color}>
          {icon} {agent.label} · {text} · {duration}
        </Text>
      </Box>

      {/* Line 2: Tokens */}
      <Box marginLeft={2}>
        <Text color={theme.text.secondary}>
          Tokens: {tokens} (in {inTokens}, out {outTokens})
        </Text>
      </Box>

      {/* Line 3: Tool Calls with colored success/error counts */}
      <Box marginLeft={2}>
        <Text color={theme.text.secondary}>
          Tool Calls: {agent.toolCalls}
          {agent.failedToolCalls > 0 && (
            <>
              {' '}
              (
              <Text color={theme.status.success}>
                ✓ {agent.successfulToolCalls}
              </Text>
              <Text color={theme.text.secondary}> </Text>
              <Text color={theme.status.error}>✕ {agent.failedToolCalls}</Text>)
            </>
          )}
        </Text>
      </Box>

      {/* Error line (if terminated with error) */}
      {agent.error && (
        <Box marginLeft={2}>
          <Text color={theme.status.error}>{agent.error}</Text>
        </Box>
      )}
    </Box>
  );
};

// ─── Session Complete Card ──────────────────────────────────
// （セッション完了カード）

interface ArenaSessionCardProps {
  sessionStatus: string;
  task: string;
  totalDurationMs: number;
  agents: ArenaAgentCardData[];
  width?: number;
}

/**
 * Calculate diff stats from a unified diff string.
 * Returns the stats string and individual counts for colored rendering.
 *
 * 日本語
 * unified diff 形式の文字列から差分の統計を計算する。
 * 統計文字列（`+追加/-削除`）と、色付き描画用の個別の件数を返す。
 * 【補足】集計済みの diffSummary があればそれを優先する。無ければ diff を 1 行ずつ見て、
 * `+` / `-` で始まる行を数える（ファイルヘッダーの `+++` / `---` は除外）。
 */
function getDiffStats(
  diff: string | undefined,
  diffSummary?: ArenaDiffSummary,
): {
  text: string;
  additions: number;
  deletions: number;
} {
  if (diffSummary) {
    return {
      text: `+${diffSummary.additions}/-${diffSummary.deletions}`,
      additions: diffSummary.additions,
      deletions: diffSummary.deletions,
    };
  }
  if (!diff) return { text: '', additions: 0, deletions: 0 };
  const lines = diff.split('\n');
  let additions = 0;
  let deletions = 0;
  for (const line of lines) {
    if (line.startsWith('+') && !line.startsWith('+++')) {
      additions++;
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      deletions++;
    }
  }
  return { text: `+${additions}/-${deletions}`, additions, deletions };
}

// 【補足】ファイル一覧に表示する最大件数。超えた分は「, +N more」とまとめる。
const MAX_FILE_LIST_ITEMS = 4;

function formatFileList(files: string[] | undefined): string {
  if (!files || files.length === 0) {
    return 'none';
  }
  const visible = files.slice(0, MAX_FILE_LIST_ITEMS);
  const suffix =
    files.length > MAX_FILE_LIST_ITEMS
      ? `, +${files.length - MAX_FILE_LIST_ITEMS} more`
      : '';
  return `${visible.join(', ')}${suffix}`;
}

// 【補足】エージェントが変更したファイル一覧。modifiedFiles を優先し、無ければ diffSummary の
// ファイルパス、どちらも無ければ空配列。`??` は左辺が null/undefined のときだけ右辺を使う演算子。
function getAgentFiles(agent: ArenaAgentCardData): string[] {
  return (
    agent.modifiedFiles ??
    agent.diffSummary?.files.map((file) => file.path) ??
    []
  );
}

// 【補足】「Files Modified」欄のグループ分け。
//   1. 各ファイルを変更したエージェント数を数える（同じエージェント内の重複は Set で除く）。
//   2. 2 体以上が変更したファイルを 'common'（共通）グループにする。
//   3. 1 体だけが変更したファイルを `<ラベル>-only` グループとしてエージェントごとに追加する。
// 例: A が x,y、B が y,z を変更 → common: [y]、A-only: [x]、B-only: [z]。
function getComparisonFileGroups(
  agents: ArenaAgentCardData[],
): Array<{ label: string; files: string[] }> {
  const counts = new Map<string, number>();
  for (const agent of agents) {
    for (const file of new Set(getAgentFiles(agent))) {
      counts.set(file, (counts.get(file) ?? 0) + 1);
    }
  }

  const common = [...counts.entries()]
    .filter(([, count]) => count > 1)
    .map(([file]) => file)
    .sort();
  const groups = [{ label: 'common', files: common }];

  for (const agent of agents) {
    const unique = getAgentFiles(agent)
      .filter((file) => counts.get(file) === 1)
      .sort();
    if (unique.length > 0) {
      groups.push({ label: `${agent.label}-only`, files: unique });
    }
  }

  return groups;
}

// 【補足】ツリー表示の枝記号。最後の要素は └─、それ以外は ├─。
function getTreeBranch(index: number, total: number): string {
  return index === total - 1 ? '└─' : '├─';
}

// 【補足】Arena セッション全体の比較サマリーカード。
// - sessionStatus が idle / completed のときだけ、ステータス一覧・変更ファイル・アプローチ要約・
//   トークン効率の各欄を表示する。cancelled / それ以外（失敗）ではタイトルとヒント枠のみ。
// - props の task と totalDurationMs は HistoryItemDisplay から渡されるが、ここでは分割代入で
//   取り出しておらず表示に使っていない。
// - 末尾のヒント（下の JSX コメント「Hint」）: idle なら「/arena select で詳細な差分を見るか勝者を選ぶ」、
//   completed なら「/arena select で勝者を選ぶ」を案内する。
// - 「Title - neutral color (not green)」: タイトルは成功色（緑）ではなく中立色で表示する。
export const ArenaSessionCard: React.FC<ArenaSessionCardProps> = ({
  sessionStatus,
  agents,
  width,
}) => {
  const titleLabel =
    sessionStatus === 'idle' || sessionStatus === 'completed'
      ? 'Arena Comparison Summary'
      : sessionStatus === 'cancelled'
        ? 'Arena Cancelled'
        : 'Arena Failed';

  return (
    <Box
      borderStyle="round"
      borderColor={theme.border.default}
      flexDirection="column"
      paddingX={2}
      paddingY={1}
      width={width}
    >
      {/* Title - neutral color (not green) */}
      <Box>
        <Text bold color={theme.text.primary}>
          {titleLabel}
        </Text>
      </Box>

      <Box height={1} />

      {(sessionStatus === 'idle' || sessionStatus === 'completed') && (
        <>
          <Box flexDirection="column">
            <Text bold color={theme.text.primary}>
              Status Summary:
            </Text>
            {agents.map((agent, index) => {
              const { text: statusText, color } = getArenaStatusLabel(
                agent.status,
              );
              return (
                <Box key={agent.label} marginLeft={2}>
                  <Text color={theme.text.secondary}>
                    {index === agents.length - 1 ? '└─' : '├─'} {agent.label}
                    :{' '}
                  </Text>
                  <Text color={color}>{statusText}</Text>
                </Box>
              );
            })}
          </Box>

          <Box height={1} />

          <Box flexDirection="column">
            <Text bold color={theme.text.primary}>
              Files Modified:
            </Text>
            {getComparisonFileGroups(agents).map((group, index, groups) => (
              <Box key={group.label} marginLeft={2}>
                <Text color={theme.text.secondary}>
                  {getTreeBranch(index, groups.length)} {group.label}:{' '}
                </Text>
                <Text color={theme.text.primary}>
                  {formatFileList(group.files)}
                </Text>
              </Box>
            ))}
          </Box>

          <Box height={1} />

          <Box flexDirection="column">
            <Text bold color={theme.text.primary}>
              Approach Summary:
            </Text>
            {agents.map((agent, index) => {
              const diffStats = getDiffStats(agent.diff, agent.diffSummary);
              const files = getAgentFiles(agent).length;
              const branch = index === agents.length - 1 ? '└─' : '├─';
              const summary =
                agent.approachSummary ?? 'No approach summary available.';
              return (
                <Box key={agent.label} marginLeft={2}>
                  <Text>
                    <Text color={theme.text.secondary}>
                      {branch} {agent.label}:{' '}
                    </Text>
                    <Text color={theme.text.primary}>{summary} </Text>
                    <Text color={theme.text.secondary}>(</Text>
                    <Text color={theme.text.accent}>{files}</Text>
                    <Text color={theme.text.secondary}>
                      {files === 1 ? ' file, ' : ' files, '}
                    </Text>
                    <Text color={theme.status.success}>
                      +{diffStats.additions}
                    </Text>
                    <Text color={theme.text.secondary}> </Text>
                    <Text color={theme.status.error}>
                      -{diffStats.deletions}
                    </Text>
                    <Text color={theme.text.secondary}> lines, </Text>
                    <Text color={theme.text.accent}>{agent.toolCalls}</Text>
                    <Text color={theme.text.secondary}>
                      {agent.toolCalls === 1 ? ' tool call)' : ' tool calls)'}
                    </Text>
                  </Text>
                </Box>
              );
            })}
          </Box>

          <Box height={1} />

          <Box flexDirection="column">
            <Text bold color={theme.text.primary}>
              Token Efficiency:
            </Text>
            {agents.map((agent, index) => (
              <Box key={agent.label} marginLeft={2}>
                <Text color={theme.text.secondary}>
                  {index === agents.length - 1 ? '└─' : '├─'} {agent.label}
                  :{' '}
                </Text>
                <Text color={theme.text.primary}>
                  {agent.outputTokens.toLocaleString()} tokens · runtime{' '}
                  {formatDuration(agent.durationMs)}
                </Text>
              </Box>
            ))}
          </Box>
        </>
      )}

      <Box height={1} />

      {/* Hint */}
      {sessionStatus === 'idle' && (
        <Box flexDirection="column">
          <Text color={theme.text.secondary}>
            Run <Text color={theme.text.accent}>/arena select</Text> to view
            detailed diff or pick a winner.
          </Text>
        </Box>
      )}
      {sessionStatus === 'completed' && (
        <Box>
          <Text color={theme.text.secondary}>
            Run <Text color={theme.text.accent}>/arena select</Text> to pick a
            winner.
          </Text>
        </Box>
      )}
    </Box>
  );
};
