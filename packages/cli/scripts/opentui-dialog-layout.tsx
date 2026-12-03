/* eslint-disable react/no-unknown-property */
/** @jsxImportSource @opentui/react */
/** Native dialog geometry and resize regression checks. Run with Bun. （OpenTUI ネイティブのダイアログの寸法とリサイズに関する退行検査。Bun で実行する。） */
// 【補足】このファイルの役割: OpenTUI 版のダイアログ（スキル一覧・差分表示・サブエージェント一覧・セッション選択）が、
// 狭い／低い端末でも「割り当てられた領域からはみ出さない」「最後の行までスクロールで到達できる」
// 「端末サイズ変更（resize）に追従する」ことを、ヘッドレスのテストレンダラー上で assert する検査スクリプト。
// scripts/tui-parity/component-parity.sh から `bun packages/cli/scripts/opentui-dialog-layout.tsx` として呼ばれる。
// vitest ではなく node:assert で検査し、失敗時は例外 → main() の catch で終了コード 1 になる。
// 検査は 3 段階: boundedDialogs()（固定サイズでのはみ出し）→ scrollAndResizeDialogs()（スクロールとリサイズ）
// → pickerResize()（セッション選択画面のリサイズ）。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { act, type ReactNode } from 'react';
import { ScrollBoxRenderable, type Renderable } from '@opentui/core';
import { testRender } from '@opentui/react/test-utils';
import { useTerminalDimensions } from '@opentui/react';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import {
  OpenTuiDiffDialog,
  OpenTuiSubagentListDialog,
} from '../src/ui/opentui/dialogs-misc.js';
import { OpenTuiSkillsDialog } from '../src/ui/opentui/dialogs-stats-skills.js';
import { OpenTuiSessionPicker } from '../src/ui/opentui/session-picker.js';
import { dialogAreaWidth } from '../src/ui/opentui/dialogs-shared.js';
import type { LoadedSettings } from '../src/config/settings.js';

// 【補足】Setup: testRender() が返す Promise の中身の型。ReturnType で関数の戻り値型を取り出し、
// Awaited で Promise を剥がす（TypeScript の型演算。Java には無い、型から型を計算する機能）。
type Setup = Awaited<ReturnType<typeof testRender>>;
const noop = () => {};
const settings = { merged: {} } as LoadedSettings;
// 【補足】endMarker: 40 行あるダミーデータの最後の行の名前。スクロールして画面にこの文字が見えれば
// 「最後の内容まで到達できた」と判定できる目印。
const endMarker = '§';
const fixtureRows = Array.from({ length: 40 }, (_, index) => ({
  name: index === 39 ? endMarker : `row-${index}`,
  description: index === 39 ? '' : 'description',
}));
// 【補足】本物の Config の代わりのスタブ（stub）。ダイアログが使うメソッドだけを用意し、
// スキル一覧・サブエージェント一覧として上の 40 行のダミーデータを返す。
// `as unknown as Config` は「一度 unknown にしてから Config とみなす」二段キャストで、
// 形が合わないオブジェクトを型チェックをすり抜けて渡すためのテスト用の書き方。
const config = {
  getSkillManager: () => ({ listSkills: async () => fixtureRows }),
  getSubagentManager: () => ({ listSubagents: async () => fixtureRows }),
} as unknown as Config;

// 【補足】描画ツリー（Renderable）を再帰的に平坦化して、自分と全子孫の配列を返す。
function children(node: Renderable): Renderable[] {
  return [node, ...node.getChildren().flatMap(children)];
}
// 【補足】画面内のスクロール領域（ScrollBoxRenderable）を探して返す。ダイアログ本文がこの中にある前提。
function body(setup: Setup): ScrollBoxRenderable {
  const found = children(setup.renderer.root).find(
    (node) => node instanceof ScrollBoxRenderable,
  );
  assert(found instanceof ScrollBoxRenderable, 'missing native scrollbox');
  return found;
}
// 【補足】OpenTUI が内部で使うレイアウトエンジン Yoga（Flexbox 実装）のノードから flexShrink 値を直接読む。
// 公開 API に無い内部プロパティなので unknown 経由でキャストしている。
// flexShrink=1 なら「親より大きいときに縮む」ので、端末が小さくなってもはみ出さない。これが失われていないかの検査に使う。
function nativeShrink(node: Renderable): number {
  return (
    node as unknown as { yogaNode: { getFlexShrink: () => number } }
  ).yogaNode.getFlexShrink();
}
async function destroy(setup: Setup) {
  await act(async () => setup.renderer.destroy());
}

// 【補足】React の act() で包んで描画する。act は状態更新やエフェクトを全部処理し終えてから戻るので、
// 描画途中の不安定な状態で検査してしまうのを防ぐ（React のテストで警告を出さないためにも必要）。
async function render(
  node: ReactNode,
  options: Parameters<typeof testRender>[1],
) {
  let setup: Setup | undefined;
  await act(async () => {
    setup = await testRender(node, options);
  });
  assert(setup);
  return setup;
}

// 【補足】検査 1: 幅 4 通り × 高さ 11 通り × ダイアログ 3 種 = 132 ケース。各ケースで、
//   1. 高さ region の箱にダイアログを入れて描画
//   2. ダイアログの枠（frame）の高さが region 以下であること（レイアウト上の寸法）
//   3. 実際に描かれた文字で、region より下の行が空であること（はみ出して描かれていない）
// を確かめる。2 だけでは、枠線が親の外側に描かれてしまうバグは検出できないため 3 も見る。
async function boundedDialogs() {
  for (const width of [11, 20, 40, 100]) {
    for (const region of [1, 2, 3, 4, 5, 6, 7, 8, 12, 15, 40]) {
      for (const Dialog of [
        OpenTuiSkillsDialog,
        OpenTuiDiffDialog,
        OpenTuiSubagentListDialog,
      ]) {
        const label = `${Dialog.name} ${width} columns, ${region} rows`;
        const setup = await render(
          <box
            height={region}
            width={dialogAreaWidth(width)}
            marginLeft={2}
            overflow="hidden"
            flexDirection="column"
          >
            <Dialog
              config={config}
              settings={settings}
              onClose={noop}
              availableTerminalHeight={region}
            />
          </box>,
          { width, height: 50 },
        );
        try {
          await act(async () => setup.waitForVisualIdle());
          const frame = setup.renderer.root.getChildren()[0].getChildren()[0];
          assert(frame, `${label}: missing frame`);
          assert(
            frame.height <= region,
            `${label}: frame is ${frame.height} rows`,
          );
          // Geometry alone cannot detect a border painting outside its parent.
          // 寸法だけでは、枠線が親の外側に描かれてしまうことは検出できない（だから描画結果も見る）。
          const painted = setup.captureCharFrame().split('\n');
          assert(
            painted.slice(region).every((row) => row.trim() === ''),
            `${label}: overpaint below region`,
          );
        } finally {
          await destroy(setup);
        }
      }
    }
  }
  console.log('PASS: 132 native short/narrow dialog cases');
}

// 【補足】検査 2: 端末サイズに追従するダイアログ（Responsive）を描画し、
//   1. レンダラーを動かしてダミーデータ 40 行が読み込まれるまで待つ（listSkills などは非同期）
//   2. 高さを 7 → 20 → 4 → 12 と変えるたびに、
//      - スクロール領域が作り直されていること（古いノードの再利用はサイズ不整合の原因になるため）
//      - flexShrink=1 が保たれていること
//      - 枠の高さが端末の高さ以下であること
//      - 一番下までスクロールすると endMarker が見えること（最後の内容に到達できる）
// を確かめる。
async function scrollAndResizeDialogs() {
  for (const width of [20, 40, 100]) {
    for (const Dialog of [
      OpenTuiSkillsDialog,
      OpenTuiDiffDialog,
      OpenTuiSubagentListDialog,
    ]) {
      // 【補足】useTerminalDimensions() は端末サイズを返す OpenTUI のフック。resize すると再描画される。
      function Responsive() {
        const { height, width } = useTerminalDimensions();
        return (
          <box
            height={height}
            width={dialogAreaWidth(width)}
            marginLeft={2}
            overflow="hidden"
            flexDirection="column"
          >
            <Dialog
              config={config}
              settings={settings}
              onClose={noop}
              availableTerminalHeight={height}
            />
          </box>
        );
      }
      const setup = await render(<Responsive />, { width, height: 15 });
      try {
        // 【補足】start() でレンダラーのループを動かして非同期読み込みを反映させ、揃ったら pause() で止めて
        // 以降は手動（renderOnce / waitForVisualIdle）で 1 フレームずつ確定させる。
        setup.renderer.start();
        await setup.waitFor(() => body(setup).scrollHeight >= 40, {
          maxPasses: 100,
        });
        setup.renderer.pause();
        for (const height of [7, 20, 4, 12]) {
          const before = body(setup);
          await act(async () => setup.resize(width, height));
          await act(async () => setup.waitForVisualIdle());
          const after = body(setup);
          assert.notEqual(
            after,
            before,
            `${Dialog.name}: resize did not remount`,
          );
          assert.equal(
            nativeShrink(after),
            1,
            `${Dialog.name}: lost native shrink`,
          );
          assert(
            setup.renderer.root.getChildren()[0].getChildren()[0].height <=
              height,
            `${Dialog.name}: resize frame overflow`,
          );
          after.scrollTo(after.scrollHeight);
          await setup.renderOnce();
          assert(
            setup.captureCharFrame().includes(endMarker),
            `${Dialog.name}: last content is unreachable after resize to ${height}`,
          );
        }
      } finally {
        await destroy(setup);
      }
    }
  }
  console.log(
    'PASS: native short/narrow scroll-to-last content and shrink/grow resize',
  );
}

// 【補足】検査 3: セッション選択画面（/resume 等で使う OpenTuiSessionPicker）を、一覧表示とプレビュー表示
// （スペースキーで切り替え）の両方で描画し、リサイズのたびに
//   - 最上位ノードが作り直され、flexShrink=1 が保たれること
//   - 高さが端末の高さ - 1 になること（1 行は下部の余白などに使う前提）
// を確かめる。sessionService=null とし、initialSessions で表示用データを直接与えている。
async function pickerResize() {
  for (const preview of [false, true]) {
    const setup = await render(
      <OpenTuiSessionPicker
        sessionService={null}
        initialSessions={[
          {
            sessionId: 'native-id',
            prompt: 'Native picker',
            mtime: 0,
            startTime: '2026-01-01T00:00:00Z',
            cwd: '.',
            filePath: 'native.jsonl',
          },
        ]}
        onSelect={noop}
        onCancel={noop}
        enablePreview
      />,
      { width: 100, height: 40 },
    );
    try {
      await setup.renderOnce();
      if (preview) {
        await act(async () => setup.mockInput.pressKey(' '));
        await setup.renderOnce();
        assert(setup.captureCharFrame().includes('Enter to resume'));
      } else {
        assert(setup.captureCharFrame().includes('Resume Session'));
      }
      for (const [width, height] of [
        [80, 37],
        [70, 33],
        [100, 40],
      ]) {
        const before = setup.renderer.root.getChildren()[0];
        assert.equal(nativeShrink(before), 1);
        await act(async () => setup.resize(width, height));
        await setup.renderOnce();
        const after = setup.renderer.root.getChildren()[0];
        assert.notEqual(before, after, 'picker sized node was reused');
        assert.equal(
          nativeShrink(after),
          1,
          'picker native shrink was cleared',
        );
        assert.equal(after.height, height - 1);
      }
    } finally {
      await destroy(setup);
    }
  }
  console.log('PASS: real session picker list/preview native resize');
}

// 【補足】main: 一時ディレクトリに git リポジトリを作り、ファイルを 1 つ登録してから中身を書き換える。
// これで OpenTuiDiffDialog（git の差分を表示）が 40 行の差分を表示できる状態になる。
// process.chdir で作業ディレクトリをそこへ移し、finally で必ず元に戻して一時ディレクトリを削除する。
async function main() {
  const originalDirectory = process.cwd();
  const fixture = mkdtempSync(join(tmpdir(), 'qwen-dialog-layout-'));
  try {
    process.chdir(fixture);
    execFileSync('git', ['init', '--quiet']);
    writeFileSync('diff-fixture.txt', 'original\n');
    execFileSync('git', ['add', 'diff-fixture.txt']);
    writeFileSync(
      'diff-fixture.txt',
      fixtureRows.map((row) => row.name).join('\n') + '\n',
    );
    await boundedDialogs();
    await scrollAndResizeDialogs();
    await pickerResize();
  } finally {
    process.chdir(originalDirectory);
    rmSync(fixture, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
