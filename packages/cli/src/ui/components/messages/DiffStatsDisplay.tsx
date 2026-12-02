/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /diff コマンドの結果（変更ファイル数・追加/削除行数・ファイルごとの統計）を
// 対話モード（Ink）で色付き表示するコンポーネント。
// データ（DiffRenderModel）は packages/cli/src/ui/commands/diffCommand.ts が作り、
// 呼び出し元は packages/cli/src/ui/components/HistoryItemDisplay.tsx。
// 非対話モード向けのプレーンテキスト版 renderDiffModelText と列幅計算（computeDiffColumnWidths）を共有し、
// 両者の見た目を揃えている。
import type React from 'react';
import { Box, Text } from 'ink';
import { theme } from '../../semantic-colors.js';
import type { DiffRenderModel, DiffRenderRow } from '../../types.js';
import { computeDiffColumnWidths } from '../../commands/diffCommand.js';
import { sanitizeFilenameForDisplay } from '../../utils/textUtils.js';
import { t } from '../../../i18n/index.js';

interface DiffStatsDisplayProps {
  model: DiffRenderModel;
}

/**
 * Colored rendering of `/diff` output for interactive mode. Mirrors the
 * layout of the plain-text fallback (see `renderDiffModelText`) so the two
 * modes stay visually aligned, but uses Ink primitives with `theme.status.*`
 * tokens instead of baking ANSI into the text.
 *
 * 日本語
 * 対話モード向けの `/diff` 出力の色付き描画。プレーンテキスト版（`renderDiffModelText` 参照）と
 * 同じレイアウトにして 2 つのモードの見た目を揃えているが、ANSI エスケープを文字列に埋め込む代わりに
 * Ink のプリミティブと `theme.status.*` の色トークンを使う。
 */
export const DiffStatsDisplay: React.FC<DiffStatsDisplayProps> = ({
  model,
}) => {
  const { filesCount, linesAdded, linesRemoved, rows, hiddenCount } = model;
  // Single source of truth shared with `renderDiffModelText`, so the
  // interactive Ink output and the non-interactive plain text never drift
  // out of column alignment.
  // `renderDiffModelText` と共有する唯一の情報源（single source of truth）。これにより
  // 対話モードの Ink 出力と非対話モードのプレーンテキストの列揃えがずれることがない。
  const { addWidth, remWidth, statColumnWidth } = computeDiffColumnWidths(rows);

  const headerLabel =
    filesCount === 1
      ? t('{{count}} file changed', { count: String(filesCount) })
      : t('{{count}} files changed', { count: String(filesCount) });

  return (
    <Box flexDirection="column">
      <Text>
        <Text color={theme.text.primary}>{headerLabel}</Text>
        <Text color={theme.text.secondary}>, </Text>
        <Text color={theme.status.success}>+{linesAdded}</Text>
        <Text color={theme.text.secondary}> / </Text>
        <Text color={theme.status.error}>-{linesRemoved}</Text>
      </Text>
      {rows.map((row) => (
        <DiffRow
          key={row.filename}
          row={row}
          addWidth={addWidth}
          remWidth={remWidth}
          statColumnWidth={statColumnWidth}
        />
      ))}
      {hiddenCount > 0 && rows.length > 0 && (
        <Box>
          <Text color={theme.text.secondary}>
            {'  '}
            {t('…and {{hidden}} more (showing first {{shown}})', {
              hidden: String(hiddenCount),
              shown: String(rows.length),
            })}
          </Text>
        </Box>
      )}
    </Box>
  );
};

interface DiffRowProps {
  row: DiffRenderRow;
  addWidth: number;
  remWidth: number;
  statColumnWidth: number;
}

const DiffRow: React.FC<DiffRowProps> = ({
  row,
  addWidth,
  remWidth,
  statColumnWidth,
}) => {
  // Sanitize hostile filenames (control chars / ANSI) the same way the
  // plain-text renderer does, so the interactive view can't be injected via a
  // crafted path.
  // 悪意あるファイル名（制御文字や ANSI エスケープ）をプレーンテキスト版と同じ方法で無害化する。
  // 細工されたパスによって対話表示が乗っ取られる（インジェクションされる）のを防ぐため。
  const safeName = sanitizeFilenameForDisplay(row.filename);
  const safeOldPath = row.oldPath
    ? sanitizeFilenameForDisplay(row.oldPath)
    : null;
  // 【補足】バイナリファイルは行数を数えられないので「~」マーカーと (binary...) の注記だけを出す。
  // 三項演算子の入れ子で 新規 / 削除 / それ以外 の注記を選んでいる。
  if (row.isBinary) {
    const marker = padRight('~', statColumnWidth);
    const suffix = row.isUntracked
      ? t('(binary, new)')
      : row.isDeleted
        ? t('(binary, deleted)')
        : t('(binary)');
    return (
      <Box>
        <Text>
          <Text color={theme.text.primary}>{'  '}</Text>
          <Text color={theme.text.secondary}>{marker}</Text>
          <Text color={theme.text.primary}>{'  '}</Text>
          {safeOldPath ? (
            <Text color={theme.text.secondary}>{safeOldPath} → </Text>
          ) : null}
          <Text color={theme.text.primary}>{safeName}</Text>
          <Text color={theme.text.secondary}> {suffix}</Text>
        </Text>
      </Box>
    );
  }
  // 【補足】padStart で右寄せし、全行の +/- の桁を揃える。
  const added = String(row.added ?? 0).padStart(addWidth);
  const removed = String(row.removed ?? 0).padStart(remWidth);
  let suffix: string | null = null;
  if (row.isUntracked) {
    suffix = row.truncated ? t('(new, partial)') : t('(new)');
  } else if (row.isDeleted) {
    suffix = t('(deleted)');
  }
  return (
    <Box>
      <Text>
        <Text color={theme.text.primary}>{'  '}</Text>
        <Text color={theme.status.success}>+{added}</Text>
        <Text color={theme.text.primary}> </Text>
        <Text color={theme.status.error}>-{removed}</Text>
        <Text color={theme.text.primary}>{'  '}</Text>
        {safeOldPath ? (
          <Text color={theme.text.secondary}>{safeOldPath} → </Text>
        ) : null}
        <Text color={theme.text.primary}>{safeName}</Text>
        {suffix && <Text color={theme.text.secondary}> {suffix}</Text>}
      </Text>
    </Box>
  );
};

// 【補足】文字列を右側の空白で指定幅まで埋める（左寄せ）。既に幅以上ならそのまま返す。
function padRight(s: string, width: number): string {
  return s.length >= width ? s : s + ' '.repeat(width - s.length);
}
