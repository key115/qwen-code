/* eslint-disable no-control-regex */
/** @jsxImportSource @opentui/react */
/**
 * Real-component cross-renderer parity snapshot (M5): renders the ORIGINAL ink
 * StatsDisplay (inside SessionStatsProvider) and the OpenTUI port
 * (OpenTuiStatsDialog) with the SAME (reset) uiTelemetryService, then asserts
 * the shared Session rows/labels appear in BOTH frames. Whole-frame equality is
 * the wrong assertion for a port (cosmetic chrome differs); row-level presence
 * of the same data is the meaningful cross-renderer check.
 * Run: bun packages/cli/scripts/opentui-stats-parity.tsx  (exit 0 = parity)
 *
 * 日本語
 * 実コンポーネントでのレンダラー間パリティ・スナップショット（M5）: 本物の Ink 版 StatsDisplay
 * （SessionStatsProvider の中）と OpenTUI 移植版（OpenTuiStatsDialog）を、同じ（リセット済みの）
 * uiTelemetryService で描画し、共通のセッション行・ラベルが「両方の」フレームに出ていることを確認する。
 * 移植版に対して画面全体の一致を求めるのは誤った検査（枠などの見た目は違ってよい）であり、
 * 同じデータの行が両方にあることこそが意味のあるレンダラー間の比較である。
 * 実行: bun packages/cli/scripts/opentui-stats-parity.tsx （終了コード 0 = パリティ）
 *
 * 【補足】このファイルの役割: /stats で開く統計表示が OpenTUI でも同じ項目を出すかを確かめる。
 * scripts/tui-parity/component-parity.sh から呼ばれる。uiTelemetryService はトークン数・ツール呼び出し数などを
 * 集計する core のシングルトン（@qwen-code/qwen-code-core）で、両 UI はここから値を読む。
 * 最初に reset() してゼロ状態に揃えることで、実行環境の残り値に左右されない比較にしている。
 */
import { createElement } from 'react';
import { render as inkRender } from 'ink-testing-library';
import { uiTelemetryService } from '@qwen-code/qwen-code-core';
import { testRender } from '@opentui/react/test-utils';
import { SessionStatsProvider } from '../src/ui/contexts/SessionContext.js';
import { SessionTab } from '../src/ui/components/StatsSessionTab.js';
import { OpenTuiStatsDialog } from '../src/ui/opentui/dialogs-stats-skills.js';

const stripAnsi = (s: string) =>
  s.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '').replace(/\x1b\][^\x07]*\x07/g, '');

// 【補足】両方のフレームに含まれていなければならないラベル文字列。
const LABELS = [
  'Interaction Summary',
  'Performance',
  'Session ID:',
  'Tool Calls:',
  'Success Rate:',
  'Tokens',
];

async function main() {
  uiTelemetryService.reset();

  // 【補足】Ink 版: セッション統計の Context Provider で SessionTab を包んで描画する
  // （SessionTab は Provider から統計を読むので、Provider が無いと描画できない）。
  const ink = inkRender(
    createElement(SessionStatsProvider, null, createElement(SessionTab)),
  );
  const inkFrame = stripAnsi(ink.lastFrame() ?? '');

  // 【補足】OpenTUI 版: config は不要なので undefined、onClose は何もしない関数を渡す。
  const setup = await testRender(
    <OpenTuiStatsDialog config={undefined} onClose={() => {}} />,
    { width: 90, height: 40 },
  );
  await (setup as { waitForVisualIdle?: () => Promise<unknown> })
    .waitForVisualIdle?.()
    .catch(() => {});
  const otFrame = stripAnsi(
    (setup as { captureCharFrame: () => string }).captureCharFrame(),
  );

  let ok = true;
  for (const label of LABELS) {
    const inInk = inkFrame.includes(label);
    const inOt = otFrame.includes(label);
    console.log(
      `${label.padEnd(22)} ink=${inInk ? 'Y' : 'N'} opentui=${inOt ? 'Y' : 'N'}`,
    );
    if (!inInk || !inOt) ok = false;
  }
  console.log(ok ? 'STATS PARITY PASS' : 'STATS PARITY FAIL');
  process.exit(ok ? 0 : 1);
}

void main();
