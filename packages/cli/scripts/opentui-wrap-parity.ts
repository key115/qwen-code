/**
 * Wrap-parity golden: pins the line-break positions the OpenTUI renderer
 * produces for the paragraphs whose framing drove the 0.5.8 -> 0.5.10 bump.
 * Run with: bun packages/cli/scripts/opentui-wrap-parity.ts
 * Exit 0 = the pinned renderer still breaks these lines where Ink does.
 *
 * The goldens are the break columns measured out of the Ink renderer's own
 * frames for the approval dialog and the editor dialog in the acceptance
 * matrix, and 0.5.8 breaks all three differently, so re-pinning the renderer
 * to that release turns this gate red.
 *
 * 日本語
 * 折り返し位置のパリティ用ゴールデン（golden: 期待値の正解データ）: OpenTUI レンダラーが、0.5.8 → 0.5.10 への
 * バージョン更新のきっかけとなった段落をどこで改行するかを固定（pin）する。
 * 実行: bun packages/cli/scripts/opentui-wrap-parity.ts
 * 終了コード 0 = 固定したレンダラーのバージョンが、今も Ink と同じ位置で改行している。
 *
 * ゴールデンは、受け入れ検査表（acceptance matrix）にある承認ダイアログとエディターダイアログについて、
 * Ink レンダラー自身のフレームから測った改行桁位置。0.5.8 は 3 ケースとも違う位置で改行するので、
 * レンダラーをそのリリースに戻すとこのゲートが赤（失敗）になる。
 *
 * 【補足】このファイルの役割: @opentui の依存バージョンが誤って古いもの（0.5.8）に戻される「退行」を検出する番人。
 * scripts/tui-parity/component-parity.sh から呼ばれる。各ケースは「幅 width の箱に text を入れたとき、
 * expected の各行に分かれること」を検査する。長い 1 行が 80 桁を超えているのは比較対象の文字列そのものだから。
 */
import { createElement } from 'react';
import { testRender } from '@opentui/react/test-utils';

const CASES = [
  {
    name: 'editor description, 22 columns',
    width: 22,
    text: 'note that some editors cannot be used in sandbox mode.',
    expected: ['note that some editors', 'cannot be used in', 'sandbox mode.'],
  },
  {
    name: 'approval body, 31 columns',
    width: 31,
    text: 'Approval is bound to this exact configuration — if .mcp.json changes, you will be asked again.',
    expected: [
      'Approval is bound to this exact',
      'configuration — if .mcp.json',
      'changes, you will be asked',
      'again.',
    ],
  },
  {
    name: 'approval body, 45 columns',
    width: 45,
    text: 'Approval is bound to this exact configuration — if .mcp.json changes, you will be asked again.',
    expected: [
      'Approval is bound to this exact configuration',
      '— if .mcp.json changes, you will be asked',
      'again.',
    ],
  },
];

// 【補足】キャプチャしたフレームを行配列にし、各行末の空白と空行を除く（端末幅の余りを比較から外すため）。
const lines = (frame: string) =>
  frame
    .split('\n')
    .map((l) => l.replace(/\s+$/, ''))
    .filter((l) => l !== '');

async function main() {
  let failed = 0;
  for (const c of CASES) {
    // 【補足】幅 c.width の box の中に text を置いて描画する。端末幅は box より 2 桁広く取り、
    // 端末側の幅制限ではなく box の幅で折り返しが起きるようにしている。
    const setup = await testRender(
      createElement(
        'box',
        { width: c.width },
        createElement('text', {}, c.text),
      ),
      { width: c.width + 2, height: 10 },
    );
    await (setup as { waitForVisualIdle?: () => Promise<unknown> })
      .waitForVisualIdle?.()
      .catch(() => {});
    const actual = lines(
      (setup as { captureCharFrame: () => string }).captureCharFrame(),
    );
    // 【補足】ケースごとにレンダラーを止めて後始末する（次のケースに状態を持ち越さないため）。
    (setup as { stop?: () => void }).stop?.();
    const ok = actual.join('\n') === c.expected.join('\n');
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${c.name}`);
    if (!ok) {
      failed++;
      console.log(`  expected ${JSON.stringify(c.expected)}`);
      console.log(`  actual   ${JSON.stringify(actual)}`);
    }
  }
  console.log(failed === 0 ? 'WRAP PARITY PASS' : 'WRAP PARITY FAIL');
  process.exit(failed === 0 ? 0 : 1);
}

void main();
