/* eslint-disable no-control-regex, react/no-unknown-property */
/** @jsxImportSource @opentui/react */
/**
 * Component-level parity snapshot (M5): renders the SAME logical fragment under
 * the original Ink renderer (ink-testing-library lastFrame) and the OpenTUI
 * port (headless test renderer captureCharFrame), strips ANSI, and compares
 * layout/text. Run with: bun packages/cli/scripts/opentui-component-parity.tsx
 * Exit 0 = parity, 1 = drift.
 *
 * 日本語
 * コンポーネント単位のパリティ・スナップショット（M5）: 同じ論理的な UI 断片を、従来の Ink レンダラー
 * （ink-testing-library の lastFrame）と OpenTUI 移植版（ヘッドレスのテストレンダラーの captureCharFrame）の
 * 両方で描画し、ANSI エスケープを取り除いてレイアウトと文字を比較する。
 * 実行: bun packages/cli/scripts/opentui-component-parity.tsx
 * 終了コード 0 = 一致（パリティ）、1 = ずれ（drift）。
 *
 * 【補足】このファイルの役割: Ink 版と OpenTUI 版で「ラベル列を 28 桁に固定して値を並べる」という
 * 基本レイアウトの描画結果が文字単位で一致するかを確かめる、最小の比較スクリプト。
 * scripts/tui-parity/component-parity.sh から呼ばれる（CI: .github/workflows/tui-parity.yml）。
 * 1 行目の eslint-disable は、制御文字を含む正規表現と OpenTUI 独自の JSX 属性（flexGrow 等）を
 * lint に咎められないためのもの。2 行目の @jsxImportSource プラグマは、このファイルの JSX（<box> 等）を
 * React DOM ではなく @opentui/react の JSX ランタイムで解釈させる指定。
 */
import { createElement } from 'react';
import { render as inkRender } from 'ink-testing-library';
import { Box as IBox, Text as IText } from 'ink';
import { testRender } from '@opentui/react/test-utils';

// 【補足】端末の色・カーソル制御などの ANSI エスケープを除去する。1 つ目の正規表現は CSI シーケンス
// （例: \x1b[31m）、2 つ目は OSC シーケンス（例: ハイパーリンク \x1b]8;;url\x07）にマッチする。
// norm() はさらに各行の末尾空白と空行を捨てて、レンダラー間で本質的でない差（余白の埋め方）を無視できる形にする。
const stripAnsi = (s: string) =>
  s.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '').replace(/\x1b\][^\x07]*\x07/g, '');
const norm = (s: string) =>
  stripAnsi(s)
    .split('\n')
    .map((l) => l.trimEnd())
    .filter((l) => l.trim() !== '')
    .join('\n');

// Reference: the ink StatsDisplay StatRow shape (28-wide label gutter + value).
// 基準（正解）側: Ink 版 StatsDisplay の StatRow と同じ形（幅 28 のラベル欄 + 値）。
// 【補足】JSX ではなく createElement で書いているのは、このファイルの JSX が OpenTUI 用に設定されているため
// （Ink の <Box> を JSX で書くと OpenTUI のランタイムで解釈されてしまう）。
const inkNode = createElement(
  IBox,
  null,
  createElement(IBox, { width: 28 }, createElement(IText, null, 'Session ID:')),
  createElement(IText, null, 'abc-123'),
);

// The OpenTUI port equivalent (Row in dialogs-stats-skills).
// OpenTUI 移植版での同等品（src/ui/opentui/dialogs-stats-skills.tsx の Row と同じ構造）。
const opentuiNode = (
  <box flexDirection="row">
    <box width={28}>
      <text>{'Session ID:'}</text>
    </box>
    <box flexGrow={1}>
      <text>{'abc-123'}</text>
    </box>
  </box>
);

// 【補足】処理の流れ:
//   1. Ink 版を ink-testing-library で描画し、最後のフレーム文字列を取得
//   2. OpenTUI 版を testRender（幅 60 × 高さ 5 の仮想端末）で描画
//   3. 描画が落ち着くまで待つ（waitForVisualIdle はバージョンによって無い可能性があるので ?. で任意呼び出し。
//      失敗しても .catch で無視して比較に進む）
//   4. 両フレームを正規化して文字列比較し、結果を終了コードで返す
// `as { ... }` のキャストは、testRender の戻り値型にこれらのメソッドが公開型として無い場合に備えたもの。
async function main() {
  const ink = inkRender(inkNode as never);
  const inkFrame = norm(ink.lastFrame() ?? '');
  const setup = await testRender(opentuiNode as never, {
    width: 60,
    height: 5,
  });
  await (setup as { waitForVisualIdle?: () => Promise<unknown> })
    .waitForVisualIdle?.()
    .catch(() => {});
  const otFrame = norm(
    (setup as { captureCharFrame: () => string }).captureCharFrame(),
  );
  console.log('--- ink ---\n' + inkFrame);
  console.log('--- opentui ---\n' + otFrame);
  const pass = inkFrame === otFrame;
  console.log(pass ? 'PARITY PASS' : 'PARITY FAIL');
  process.exit(pass ? 0 : 1);
}

void main();
