/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { Box, Text } from 'ink';
import type {
  FindingsResultDisplay,
  ReportedFinding,
} from '@qwen-code/qwen-code-core';
import { Colors } from '../colors.js';
import { ICON } from '../constants.js';

// 【補足】このファイルの役割: コードレビュー系ツール（core の tools/report-findings.ts）が返す
// 「指摘一覧（findings）」の表示。ツール結果の表示種別が 'findings_list'（FindingsResultDisplay）のとき、
// components/messages/ToolMessage.tsx から呼ばれる。
// 1 行 = 1 指摘で「アイコン 重要度 ID ファイル:行 要約 (結果)」の形。修正済み/変更不要の指摘は
// 緑のチェックと取り消し線で表示する。
// セキュリティ上の要点: 指摘の文字列は LLM が生成した（信頼できない）データなので、terminalSafe() で
// 制御文字を除去してから描画する。

interface FindingsDisplayProps {
  data: FindingsResultDisplay;
}

// 【補足】`ReportedFinding['severity']` はインデックスアクセス型で、ReportedFinding の severity プロパティの型
// （'Critical' | 'Suggestion' | 'Nice to have'）を取り出す。値を関数にしているのは、Colors がテーマ切り替えで
// 変わり得るため、描画時点の色を取得するためと思われる【推測】。
const SEVERITY_COLORS: Record<ReportedFinding['severity'], () => string> = {
  Critical: () => Colors.AccentRed,
  Suggestion: () => Colors.AccentYellow,
  'Nice to have': () => Colors.Gray,
};

// Every interpolated value renders through this: `outcomeNote` legitimately
// carries line whitespace, and any control character that survived the
// validator could forge or overwrite lines that read as trusted findings.
//
// 日本語
// 埋め込むすべての値はこの関数を通して描画する: `outcomeNote` は正当に行内の空白を含み得るし、
// バリデーターをすり抜けた制御文字があれば、信頼できる指摘に見える行を偽造したり上書きしたりできてしまう。
// 【補足】C0 制御文字（\u0000-\u001f）、DEL（\u007f）、C1 制御文字（\u0080-\u009f）を空白に置き換え、
// 連続する空白（改行含む）を 1 つにまとめる。ESC（\u001b）も消えるので ANSI エスケープによる表示操作も防げる。
// 下の eslint-disable/enable は、正規表現に制御文字を書くことを禁止する lint ルールを、この箇所だけ解除するもの。
function terminalSafe(text: string): string {
  /* eslint-disable no-control-regex -- C0/DEL/C1 controls are exactly what this strips */
  const withoutControls = text.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ');
  /* eslint-enable no-control-regex */
  return withoutControls.replace(/\s+/g, ' ').trim();
}

// 【補足】指摘への対応結果（outcome）の表示ラベル。NonNullable<T> は T から null/undefined を除いた型。
const OUTCOME_LABELS: Record<
  NonNullable<ReportedFinding['outcome']>,
  string
> = {
  fixed: 'fixed',
  skipped: 'skipped',
  no_change_needed: 'no change needed',
};

export const FindingsDisplay: React.FC<FindingsDisplayProps> = ({ data }) => (
  // The unverified banner precedes the empty-state branch: an empty list is
  // still the product of the pass that reported it, and a low-effort "no
  // findings" that renders without the marker reads as a verified clean bill.
  //
  // 日本語
  // 「未検証」バナーは空状態の分岐より前に置く: 空のリストもそれを報告したレビューの結果であり、
  // 低エフォート（level === 'low'）のレビューによる「指摘なし」が注記なしで表示されると、
  // 検証済みで問題なしというお墨付きに見えてしまう。
  // 【補足】omittedFindings は、履歴の圧縮（compaction）でツール結果を縮めた際に削られた指摘の数。
  <Box flexDirection="column">
    {data.level === 'low' && (
      <Box minHeight={1}>
        <Text color={Colors.Gray}>
          (low-effort pass — findings are unverified)
        </Text>
      </Box>
    )}
    {data.findings.length === 0 ? (
      <Text color={Colors.Gray}>No findings.</Text>
    ) : (
      data.findings.map((finding, index) => (
        <FindingRow
          key={finding.id ?? `${finding.file}:${finding.line ?? ''}:${index}`}
          finding={finding}
        />
      ))
    )}
    {data.omittedFindings !== undefined && data.omittedFindings > 0 && (
      <Text color={Colors.Gray}>
        {`(+${data.omittedFindings} more finding${data.omittedFindings === 1 ? '' : 's'} removed by history compaction)`}
      </Text>
    )}
  </Box>
);

// 【補足】指摘 1 件の行。アイコンは outcome 未設定=●、解決済み（fixed / no_change_needed）=✓、skipped=○。
// skipped の場合だけ理由（outcomeNote）を括弧内に付ける。
const FindingRow: React.FC<{ finding: ReportedFinding }> = ({ finding }) => {
  const severityColor = SEVERITY_COLORS[finding.severity]();
  const resolved =
    finding.outcome === 'fixed' || finding.outcome === 'no_change_needed';
  const icon =
    finding.outcome === undefined
      ? ICON.CIRCLE_FILLED
      : resolved
        ? ICON.CHECK
        : ICON.CIRCLE_EMPTY;
  const where = terminalSafe(
    `${finding.file}${finding.line !== undefined ? `:${finding.line}` : ''}`,
  );

  return (
    <Box flexDirection="row" minHeight={1}>
      <Box width={3} flexShrink={0}>
        <Text color={resolved ? Colors.AccentGreen : severityColor}>
          {icon}
        </Text>
      </Box>
      <Box flexGrow={1}>
        <Text wrap="wrap">
          <Text color={severityColor} bold={finding.severity === 'Critical'}>
            {finding.severity}
          </Text>
          <Text color={Colors.Gray}>
            {finding.id ? ` ${terminalSafe(finding.id)}` : ''}{' '}
          </Text>
          <Text color={Colors.AccentCyan}>{where}</Text>
          <Text color={Colors.Foreground} strikethrough={resolved}>
            {' '}
            {terminalSafe(finding.shortSummary)}
          </Text>
          {finding.confidence === 'low' && (
            <Text color={Colors.Gray}> (low confidence)</Text>
          )}
          {finding.outcome && (
            <Text color={resolved ? Colors.AccentGreen : Colors.AccentYellow}>
              {' '}
              ({OUTCOME_LABELS[finding.outcome]}
              {finding.outcome === 'skipped' && finding.outcomeNote
                ? `: ${terminalSafe(finding.outcomeNote)}`
                : ''}
              )
            </Text>
          )}
        </Text>
      </Box>
    </Box>
  );
};
