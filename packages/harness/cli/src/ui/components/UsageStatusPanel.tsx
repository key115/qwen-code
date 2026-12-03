/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /usage と /status コマンド（ui/commands/usageCommand.tsx, statusCommand.tsx）が開く、セッション情報のパネル。
// 「Usage」タブ: API の合計所要時間・実経過時間・追加/削除した行数。
// 「Status」タブ: 使用中モデル・CLI バージョン・セッション ID・作業ディレクトリ・ピア接続用ソケットのアドレス。
// 行の組み立て（buildSessionUsageRows / buildSessionStatusRows）と描画（UsageStatusRows）を export しており、
// 別ビルドのパネルからも再利用できるようにしている【推測】。
import type React from 'react';
import { useState } from 'react';
import { useConfig, useModel } from '../contexts/ConfigContext.js';
import { Text, Box } from 'ink';
import { theme } from '../semantic-colors.js';
import { BaseTabDialog } from './shared/BaseTabDialog.js';
import type { SessionStats } from '@qwen-code/core';
import {
  BRAND_CLI_NAME,
  boundPeerIdentity,
  getDisplayString,
} from '@qwen-code/core';

/** One `label: value` line of the usage/status panel. */
// 使用量と状態のパネルで、項目名と値を並べて表示する1行。
// 【補足】`readonly [label: string, value: string]` は要素数と型が固定された読み取り専用のタプル型（名前付き要素）。
// Java なら 2 項目だけのレコード（record Row(String label, String value)）に相当する。
export type UsageStatusRow = readonly [label: string, value: string];

interface UsageStatusPanelProps {
  /** Which tab to show first */
  // 最初に表示するタブ。
  initialTab: 'usage' | 'status';
  /** Current model key for display in status tab */
  // 状態タブに表示する現在のモデルのキー。
  currentModel?: string;
  /** Session start time for duration calculation */
  // 経過時間の計算に使うセッションの開始時刻。
  sessionStartTime?: Date;
  /** Session ID (UUID) */
  // セッションの識別子（UUID）。
  sessionId?: string;
  /** Session stats for duration/code change stats */
  // 実行時間とコード変更量の表示に使うセッションの統計。
  sessionStats?: SessionStats;
  /** CLI version string */
  // CLI のバージョン文字列。
  cliVersion?: string;
  /** Callback to close this panel */
  // このパネルを閉じるためのコールバック。
  onClose: () => void;
}

/** Format seconds with one decimal: "399.0s" */
// 秒数を小数点以下1桁で表示する。
// たとえば「399.0s」。
// 【注意: 実装との差異】説明は「秒を整形」だが、引数はミリ秒（ms）で、関数内で 1000 で割って秒にしている。
function formatSecondsFixed(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

/** Session rows of the Usage tab: API time, wall time and code changes. */
// 使用量タブのセッション情報は、API の所要時間、実経過時間、コード変更量を示す。
export function buildSessionUsageRows({
  sessionStartTime,
  sessionStats,
}: {
  sessionStartTime?: Date;
  sessionStats?: SessionStats;
}): UsageStatusRow[] {
  // Total Duration (API) — sum of all model API latency
  // API の合計所要時間は、全モデルの API 応答時間の総和。
  // 【補足】sessionStats.models は「モデル名 → そのモデルの統計」のオブジェクト。Object.values で値の配列にし、
  // reduce（畳み込み。Java の Stream.reduce と同じ）で各モデルの API 応答時間を合計する。
  const totalApiDurationMs = sessionStats
    ? Object.values(sessionStats.models).reduce(
        (sum, m) => sum + m.api.totalLatencyMs,
        0,
      )
    : 0;
  const totalApiDuration = sessionStats
    ? formatSecondsFixed(totalApiDurationMs)
    : '0.0s';

  // Total Duration (wall) — wall clock since session start
  // 実経過時間は、セッション開始からの時計上の経過時間。
  const totalWallDuration = sessionStartTime
    ? formatSecondsFixed(Date.now() - sessionStartTime.getTime())
    : '0.0s';

  // Total Code Changes
  // コード変更量の合計
  const linesAdded = sessionStats?.files?.totalLinesAdded ?? 0;
  const linesRemoved = sessionStats?.files?.totalLinesRemoved ?? 0;
  const codeChanges = `${linesAdded} lines added, ${linesRemoved} lines removed`;

  return [
    ['Total Duration (API)', totalApiDuration],
    ['Total Duration (wall)', totalWallDuration],
    ['Total Code Changes', codeChanges],
  ];
}

/** Session rows of the Status tab: version, session, cwd and peer socket. */
// 状態タブのセッション情報は、バージョン、セッション、作業ディレクトリ、ピア接続用ソケットを示す。
export function buildSessionStatusRows({
  sessionId,
  cliVersion,
}: {
  sessionId?: string;
  cliVersion?: string;
}): UsageStatusRow[] {
  // Ambient process state like the cwd, and fixed for the life of the
  // process: the socket binds once at startup and unbinds only at teardown.
  // 作業ディレクトリなどと同様、プロセスの実行環境から得る情報。
  // このソケットは起動時に1回だけバインドし、終了時に解除するまで同じものを使う。
  // 【補足】boundPeerIdentity() は、他のプロセス（別の CLI セッションなど）からメッセージを受けるための
  // ソケットにバインド済みならその情報を返し、未バインドなら undefined を返す。無いときは行自体を出さない。
  const peer = boundPeerIdentity();
  return [
    ['Version', cliVersion || 'unknown'],
    ['Session ID', sessionId || 'unknown'],
    ['Working Directory', process.cwd()],
    // The socket this session listens on — what lsof and
    // --messaging-socket-path show.
    // このセッションが待ち受けるソケット。
    // lsof と --messaging-socket-path でも同じものを確認できる。
    ...(peer ? [['Peer address', peer.address] as const] : []),
  ];
}

/** Aligned `label: value` lines, as used by both panel tabs. */
// 両方のタブで使う、項目名と値の位置をそろえた行。
export function UsageStatusRows({
  rows,
  labelWidth,
}: {
  rows: readonly UsageStatusRow[];
  labelWidth: number;
}): React.JSX.Element {
  return (
    <Box paddingLeft={1} flexDirection="column">
      {rows.map(([label, value]) => (
        <Box key={label} flexDirection="row">
          <Box width={labelWidth}>
            <Text color={theme.text.secondary}>{label}</Text>
          </Box>
          <Text color={theme.text.secondary}>{': '}</Text>
          <Text color={theme.text.primary}>{value}</Text>
        </Box>
      ))}
    </Box>
  );
}

/**
 * Session-only panel for /usage and /status.
 *
 * Both commands open this component; the difference is which tab is focused
 * on mount. It shows what the CLI knows locally about the session; a product
 * build replaces both commands with a panel that adds account details.
 */
// /usage と /status が共用する、セッション専用のパネル。
// どちらのコマンドでも同じ画面を開き、初期選択のタブだけが異なる。
// ここには CLI がローカルで把握している情報を表示する。
// 製品向けのビルドでは両方のコマンドがアカウント情報も加えたパネルに置き換わる。
export function UsageStatusPanel({
  initialTab,
  currentModel,
  sessionStartTime,
  sessionId,
  sessionStats,
  cliVersion,
  onClose,
}: UsageStatusPanelProps): React.JSX.Element {
  // 【補足】useModel は現在のモデルキーから、表示名などを含むモデル定義を取得するフック。モデル未指定なら「Auto」と表示する。
  // `'usage' as const` は文字列を string ではなくリテラル型 'usage' として扱わせる指定（タブキーの型を厳密にするため）。
  const [activeTab, setActiveTab] = useState<'usage' | 'status'>(initialTab);
  const config = useConfig();
  const listed = useModel(config, currentModel);

  const tabs = [
    { key: 'usage' as const, label: 'Usage' },
    { key: 'status' as const, label: 'Status' },
  ];

  return (
    <BaseTabDialog
      title={BRAND_CLI_NAME}
      tabs={tabs}
      activeKey={activeTab}
      onTabChange={(key) => {
        if (key === 'usage' || key === 'status') setActiveTab(key);
      }}
      onClose={onClose}
      equalizeTabHeight
      tabPanels={{
        usage: (
          <Box flexDirection="column">
            <Box paddingLeft={1} marginBottom={1}>
              <Text color={theme.text.secondary} dimColor>
                Session usage for the current conversation.
              </Text>
            </Box>
            <UsageStatusRows
              labelWidth={26}
              rows={buildSessionUsageRows({ sessionStartTime, sessionStats })}
            />
          </Box>
        ),
        status: (
          <Box flexDirection="column">
            <Box paddingLeft={1} marginBottom={1}>
              <Text color={theme.text.secondary} dimColor>
                Current model, session info, and runtime environment details.
              </Text>
            </Box>
            <UsageStatusRows
              labelWidth={22}
              rows={[
                [
                  'Model',
                  currentModel
                    ? getDisplayString(listed, currentModel)
                    : 'Auto',
                ],
                ...buildSessionStatusRows({ sessionId, cliVersion }),
              ]}
            />
          </Box>
        ),
      }}
    >
      {null}
    </BaseTabDialog>
  );
}
