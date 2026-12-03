/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /stats model で表示する「モデル別の利用統計」の表。
// 列＝このセッションで実際に呼び出したモデル、行＝統計項目で、次のセクションに分かれる:
// - API: リクエスト数、エラー数（エラー率）、平均レイテンシ
// - Tokens: 合計 / 入力 / キャッシュ読み取り（ヒット率）/ 思考（thinking）/ ツール / 出力
// - Roles: 呼び出し元の役割（LlmRole: main＝メイン会話、subagent、圧縮用 utility_compressor など）ごとの内訳
// 統計値は contexts/SessionContext の useSessionStats() から取得（core の session-stats.ts が集計）。
// 呼び出し元は components/HistoryItemDisplay.tsx（履歴項目として表示される）。
import type React from 'react';
import { Box, Text } from 'ink';
import { theme } from '../semantic-colors.js';
import { formatDuration } from '../utils/formatters.js';
import {
  calculateAverageLatency,
  calculateCacheHitRate,
  calculateErrorRate,
} from '../utils/computeStats.js';
import {
  useSessionStats,
  type ModelStats,
} from '../contexts/SessionContext.js';
import { Table, type Column } from './Table.js';
import { useSettings } from '../contexts/SettingsContext.js';
import { useConfig, useModel } from '../contexts/ConfigContext.js';
import {
  getDisplayString,
  isAutoModel,
  LlmRole,
} from '@qwen-code/core';
import { BaseTabDialog } from './shared/BaseTabDialog.js';

// 【補足】表の 1 行分。label 等の固定キーに加え、「モデル名 → セルの値」を動的キーで持つ。
// `[key: string]: ...` はインデックスシグネチャで、Java の Map<String, Object> をオブジェクトに混ぜたような型。
interface StatRowData {
  label: string;
  isSection?: boolean;
  isSubtle?: boolean;
  // Dynamic keys for model values
  // 各モデルの値に使う動的なキー
  [key: string]: string | React.ReactNode | boolean | undefined | number;
}

// 【補足】ModelStats['roles'][LlmRole] から null/undefined を除いた型（＝ 1 つのロールの統計）。
// NonNullable<T> は T から null と undefined を取り除くユーティリティ型。
type RoleStats = NonNullable<NonNullable<ModelStats['roles']>[LlmRole]>;

interface ModelStatsDisplayProps {
  selectedAuthType?: string;
  userEmail?: string;
  currentModel?: string;
}

export const ModelStatsDisplay: React.FC<ModelStatsDisplayProps> = ({
  selectedAuthType,
  userEmail,
  currentModel,
}) => {
  const { stats } = useSessionStats();
  const config = useConfig();
  const listed = useModel(config, currentModel);

  const { models } = stats.stats;
  const settings = useSettings();
  const showUserIdentity = settings.merged.ui.showUserIdentity;
  // 【補足】1 回以上リクエストしたモデルだけを列にする。Object.entries は [キー, 値] の配列を返す。
  const activeModels = Object.entries(models).filter(
    ([, stats]) => stats.api.totalRequests > 0,
  );

  if (activeModels.length === 0) {
    return (
      <BaseTabDialog
        title="Model Stats"
        tabs={[]}
        activeKey=""
        onTabChange={() => {}}
      >
        <Text color={theme.text.primary}>
          No API calls have been made in this session.
        </Text>
      </BaseTabDialog>
    );
  }

  const modelNames = activeModels.map(([name]) => name);

  // 【補足】どのモデルでも 0 の項目（思考 / ツール / キャッシュ）は行ごと省き、表を簡潔にする。
  const hasThoughts = activeModels.some(
    ([, stats]) => stats.tokens.thoughts > 0,
  );
  const hasTool = activeModels.some(([, stats]) => stats.tokens.tool > 0);
  const hasCached = activeModels.some(
    ([, stats]) => stats.tokens.cached > 0,
  );

  // 【補足】全モデルに現れたロール名を重複なく集め（Set）、LlmRole として正しいものだけに絞り、
  // main を先頭、残りをアルファベット順に並べる。filter の `role is LlmRole` は型ガードで、以降は LlmRole 型になる。
  const allRoles = [
    ...new Set(
      activeModels.flatMap(([, stats]) => Object.keys(stats.roles ?? {})),
    ),
  ]
    .filter((role): role is LlmRole => {
      const validRoles: string[] = Object.values(LlmRole);
      return validRoles.includes(role);
    })
    .sort((a, b) => {
      if (a === b) return 0;
      if (a === LlmRole.MAIN) return -1;
      if (b === LlmRole.MAIN) return 1;
      return a.localeCompare(b);
    });

  // Helper to create a row with values for each model
  // モデルごとの値を並べた行を作る補助関数。
  const createRow = (
    label: string,
    getValue: (
      stats: (typeof activeModels)[0][1],
    ) => string | React.ReactNode,
    options: { isSection?: boolean; isSubtle?: boolean } = {},
  ): StatRowData => {
    const row: StatRowData = {
      label,
      isSection: options.isSection,
      isSubtle: options.isSubtle,
    };
    activeModels.forEach(([name, stats]) => {
      row[name] = getValue(stats);
    });
    return row;
  };

  const rows: StatRowData[] = [];

  // API Section
  // API の項目
  rows.push({ label: 'API', isSection: true });
  rows.push(createRow('Requests', (m) => m.api.totalRequests.toLocaleString()));
  rows.push(
    createRow('Errors', (m) => {
      const errorRate = calculateErrorRate(m);
      return (
        <Text
          color={
            m.api.totalErrors > 0 ? theme.status.error : theme.text.primary
          }
        >
          {m.api.totalErrors.toLocaleString()} ({errorRate.toFixed(1)}%)
        </Text>
      );
    }),
  );
  rows.push(
    createRow('Avg Latency', (m) => formatDuration(calculateAverageLatency(m))),
  );

  // Spacer
  // 余白（空行）を入れる。
  rows.push({ label: '' });

  // Tokens Section
  // トークン数の項目
  rows.push({ label: 'Tokens', isSection: true });
  rows.push(
    createRow('Total', (m) => (
      <Text color={theme.text.secondary}>
        {m.tokens.total.toLocaleString()}
      </Text>
    )),
  );
  rows.push(
    createRow(
      'Input',
      (m) => (
        <Text color={theme.text.primary}>
          {m.tokens.input.toLocaleString()}
        </Text>
      ),
      { isSubtle: true },
    ),
  );

  if (hasCached) {
    rows.push(
      createRow(
        'Cache Reads',
        (m) => {
          const cacheHitRate = calculateCacheHitRate(m);
          return (
            <Text color={theme.text.secondary}>
              {m.tokens.cached.toLocaleString()} ({cacheHitRate.toFixed(1)}%)
            </Text>
          );
        },
        { isSubtle: true },
      ),
    );
  }

  if (hasThoughts) {
    rows.push(
      createRow(
        'Thoughts',
        (m) => (
          <Text color={theme.text.primary}>
            {m.tokens.thoughts.toLocaleString()}
          </Text>
        ),
        { isSubtle: true },
      ),
    );
  }

  if (hasTool) {
    rows.push(
      createRow(
        'Tool',
        (m) => (
          <Text color={theme.text.primary}>
            {m.tokens.tool.toLocaleString()}
          </Text>
        ),
        { isSubtle: true },
      ),
    );
  }

  rows.push(
    createRow(
      'Output',
      (m) => (
        <Text color={theme.text.primary}>
          {m.tokens.candidates.toLocaleString()}
        </Text>
      ),
      { isSubtle: true },
    ),
  );

  // Roles Section
  // ロール別の項目
  if (allRoles.length > 0) {
    // Spacer
    // 余白（空行）を入れる。
    rows.push({ label: '' });
    rows.push({ label: 'Roles', isSection: true });

    allRoles.forEach((role) => {
      // Role Header Row
      // ロールの見出し行
      const roleHeaderRow: StatRowData = {
        label: role,
        isSection: true,
        color: theme.text.primary,
      };
      // We don't populate model values for the role header row
      // ロールの見出し行にはモデル別の値を入れない。
      rows.push(roleHeaderRow);

      const addRoleStat = (
        label: string,
        getValue: (r: RoleStats) => string | React.ReactNode,
      ) => {
        const row: StatRowData = {
          label,
          isSubtle: true,
        };
        activeModels.forEach(([name, stats]) => {
          const roleStats = stats.roles?.[role];
          if (roleStats) {
            row[name] = getValue(roleStats);
          } else {
            row[name] = <Text color={theme.text.secondary}>-</Text>;
          }
        });
        rows.push(row);
      };

      addRoleStat('Requests', (r) => r.totalRequests.toLocaleString());
      addRoleStat('Input', (r) => (
        <Text color={theme.text.primary}>
          {r.tokens.input.toLocaleString()}
        </Text>
      ));
      addRoleStat('Output', (r) => (
        <Text color={theme.text.primary}>
          {r.tokens.candidates.toLocaleString()}
        </Text>
      ));
      addRoleStat('Cache Reads', (r) => (
        <Text color={theme.text.secondary}>
          {r.tokens.cached.toLocaleString()}
        </Text>
      ));
    });
  }

  // 【補足】列定義。先頭は項目名の列（サブ項目は「↳」で字下げ）、残りはモデルごとの列。
  // セル値が文字列/数値なら Text で包み、すでに React 要素ならそのまま描画する。
  const columns: Array<Column<StatRowData>> = [
    {
      key: 'label',
      header: 'Stat',
      width: 28,
      renderCell: (row) => (
        <Text
          bold={row.isSection}
          color={row.isSection ? theme.text.primary : theme.text.link}
        >
          {row.isSubtle ? `  ↳ ${row.label}` : row.label}
        </Text>
      ),
    },
    ...modelNames.map((name) => ({
      key: name,
      header: name,
      flexGrow: 1,
      renderCell: (row: StatRowData) => {
        // Don't render anything for section headers in model columns
        // セクションの見出し行ではモデルの欄を空ける。
        if (row.isSection) return null;
        const val = row[name];
        if (val === undefined || val === null) return null;
        if (typeof val === 'string' || typeof val === 'number') {
          return <Text color={theme.text.primary}>{val}</Text>;
        }
        return val as React.ReactNode;
      },
    })),
  ];

  // 【補足】自動モデル選択（auto）を使っている場合は、タイトルを「<auto モデルの表示名> Stats」にする。
  // 認証方式（とメールアドレス）は設定 ui.showUserIdentity が有効なときだけ表示する（個人情報への配慮）。
  const isAuto = currentModel && isAutoModel(currentModel);
  const statsTitle = isAuto
    ? `${getDisplayString(listed, currentModel)} Stats`
    : 'Model Stats';

  return (
    <BaseTabDialog
      title={statsTitle}
      tabs={[]}
      activeKey=""
      onTabChange={() => {}}
    >
      {showUserIdentity && selectedAuthType && (
        <Box>
          <Box width={28}>
            <Text color={theme.text.link}>Auth Method:</Text>
          </Box>
          <Text color={theme.text.primary}>
            {userEmail ? `${selectedAuthType} (${userEmail})` : selectedAuthType}
          </Text>
        </Box>
      )}
      {(showUserIdentity || isAuto) && <Box height={1} />}

      <Table data={rows} columns={columns} />
    </BaseTabDialog>
  );
};
