/* eslint-disable react/no-unknown-property */
/** @jsxImportSource @opentui/react */
/** Real native frames with mocked keyboard input; this is not a PTY test. （本物のネイティブ描画フレームに、模擬したキーボード入力を与える検査。PTY を使うテストではない。） */
// 【補足】このファイルの役割: OpenTUI 版の /hooks ダイアログ（OpenTuiHooksDialog）と /diff ダイアログ
// （OpenTuiDiffDialog）が、狭い・低い領域でも内容を取りこぼさず、領域外にはみ出さないことを検査する。
// scripts/tui-parity/component-parity.sh から `bun packages/cli/scripts/opentui-hook-content.tsx` で呼ばれる。
// 共通の手法: 端末の高さを「検査したい領域の高さ + 60」にし、ダイアログを高さ region の箱に入れる。
// こうすると、ダイアログが領域外（下の 60 行）に描いてしまった場合に検出できる（summary() で判定）。
// 検査の流れ（main と末尾のトップレベル処理）:
//   1. emptyHooks(): フックが 1 つも無いときの説明文が、狭い幅でも単語単位で読めること
//   2. /diff: サンドボックス有効時の注意文を End/Home でスクロールできること、無効時の空表示、リサイズ、Esc で閉じること
//   3. /hooks: 4 段階の画面（events → matchers → handlers → detail）それぞれでリサイズ・スクロール・Esc の戻りを検査
// 各ケースの結果は JSON 1 行ずつ標準出力に出し、失敗は assert の例外として終了コード 1 にする。
import { act } from 'react';
import { DISPLAY_HOOK_EVENTS } from '../src/ui/components/hooks/constants.js';
import { HookEventName } from '@qwen-code/qwen-code-core/hooks/types.js';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type { LoadedSettings } from '../src/config/settings.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { testRender } from '@opentui/react/test-utils';
import { useTerminalDimensions } from '@opentui/react';
import { ScrollBoxRenderable, type Renderable } from '@opentui/core';
import { OpenTuiDiffDialog } from '../src/ui/opentui/dialogs-misc.js';
import { OpenTuiHooksDialog } from '../src/ui/opentui/dialogs-hooks.js';
import { dialogAreaWidth } from '../src/ui/opentui/dialogs-shared.js';
// 【補足】Setup: testRender() の戻り値（Promise の中身）の型。steps: /hooks ダイアログの画面遷移の段階名
// （Enter で次の段階へ進み、Esc で 1 段戻る）。
type Setup = Awaited<ReturnType<typeof testRender>>;
const settings = { merged: {} } as LoadedSettings;
const steps = ['events', 'matchers', 'handlers', 'detail'];
// 【補足】literal: フックの command に入れる意地悪な長文。全角（漢字・カナ・ハングル）、キリル文字 80 種
// （U+0400〜）、記号 § ¶ ¤ を含み、改行も多い。詳細画面でスクロールすれば、これら全ての文字に
// 必ず到達できる（折り返しや切り捨てで消えない）ことを検査するための目印として使う。
const literal =
  '§ 甲乙丙 カナ 한글 ' +
  Array.from(
    { length: 80 },
    (_, i) => String.fromCharCode(0x400 + i) + ' ' + 'word '.repeat(4),
  ).join('\n') +
  ' ¶ ' +
  'word '.repeat(80) +
  '¤';
// 【補足】/hooks ダイアログ用の Config スタブ。フック機能は有効・信頼済みフォルダとし、PreToolUse イベントに
// 15 個のフック（matcher は 'Read' と 'matcher-1'〜'matcher-14'）を返す。各フックの statusMessage '※' も
// 到達確認用の目印。
const config = {
  getDisableAllHooks: () => false,
  isSafeMode: () => false,
  getBareMode: () => false,
  isTrustedFolder: () => true,
  getSessionId: () => undefined,
  getHookSystem: () => ({
    getAllHooks: () =>
      Array.from({ length: 15 }, (_, i) => ({
        eventName: 'PreToolUse',
        matcher: i === 0 ? 'Read' : `matcher-${i}`,
        enabled: true,
        source: 'user',
        config: {
          type: 'command',
          command: literal,
          timeout: 123,
          async: true,
          statusMessage: '※',
        },
      })),
  }),
} as unknown as Config;
function all(n: Renderable): Renderable[] {
  return [n, ...n.getChildren().flatMap(all)];
}
// 【補足】現在の画面を検査・要約する。
//   - region 行目より下に文字が描かれていないこと（はみ出し無し）
//   - ダイアログの枠の高さが region 以下であること
// を assert し、ログ出力用に枠の高さ・描画された行・スクロール領域の状態（高さ・内容の高さ・スクロール位置）を返す。
function summary(s: Setup, region: number) {
  const painted = s.captureCharFrame().split('\n');
  const nodes = all(s.renderer.root);
  assert(
    !painted.slice(region).some((r: string) => r.trim()),
    `paint outside region ${region}: ${JSON.stringify(painted.slice(region).filter((r: string) => r.trim()))}`,
  );
  const frame = s.renderer.root.getChildren()[0]?.getChildren()[0];
  assert(
    frame && frame.height <= region,
    `native frame ${frame?.height} exceeds ${region}`,
  );
  return {
    frameHeight: s.renderer.root.getChildren()[0]?.getChildren()[0]?.height,
    overpaint: painted.slice(region).some((r: string) => r.trim()),
    outside: painted.slice(region).filter((r: string) => r.trim()),
    drawn: painted.slice(0, region),
    scrolls: nodes
      .filter((n) => n instanceof ScrollBoxRenderable)
      .map((n) => ({
        height: n.height,
        scrollHeight: n.scrollHeight,
        scrollTop: n.scrollTop,
      })),
  };
}
// 【補足】/diff ダイアログを固定サイズで描画する。sandboxed=true のときは「サンドボックス中は差分を出せない」旨の
// 注意文が出る（getShellExecutionSandbox だけを持つ Config スタブで切り替える）。
async function renderDiff(width: number, region: number, sandboxed: boolean) {
  let s: Setup | undefined;
  await act(async () => {
    s = await testRender(
      <box
        height={region}
        width={dialogAreaWidth(width)}
        marginLeft={2}
        overflow="hidden"
        flexDirection="column"
      >
        <OpenTuiDiffDialog
          config={
            { getShellExecutionSandbox: () => sandboxed } as unknown as Config
          }
          settings={settings}
          onClose={() => {}}
          availableTerminalHeight={region}
        />
      </box>,
      { width, height: 60 },
    );
  });
  assert(s);
  const setup = s;
  setup.renderer.start();
  await act(async () => setup.waitForVisualIdle());
  return s;
}
// 【補足】検査 1: フックが登録されていない状態（config を渡さない）で /hooks を開き、PreToolUse と Stop の
// イベントをそれぞれ選んで Enter し、いろいろな幅・高さにリサイズする。40×15 のときは 1 行ずつスクロールし、
// 'event' と 'settings.json' という単語が途中で折り返されずに丸ごと見えるフレームがあることを確かめる。
async function emptyHooks() {
  for (const event of [HookEventName.PreToolUse, HookEventName.Stop]) {
    let setup: Setup | undefined;
    function Responsive() {
      const { width, height } = useTerminalDimensions();
      return (
        <box
          height={height - 60}
          width={dialogAreaWidth(width)}
          marginLeft={2}
          overflow="hidden"
          flexDirection="column"
        >
          <OpenTuiHooksDialog
            settings={settings}
            onClose={() => {}}
            availableTerminalHeight={height - 60}
          />
        </box>
      );
    }
    await act(async () => {
      setup = await testRender(<Responsive />, { width: 100, height: 100 });
    });
    assert(setup);
    const ready = setup;
    ready.renderer.start();
    try {
      await act(async () => ready.waitForVisualIdle());
      // 【補足】イベント一覧の表示順（DISPLAY_HOOK_EVENTS）で目的のイベントの位置まで ↓ を押してから Enter。
      for (let i = 0; i < DISPLAY_HOOK_EVENTS.indexOf(event); i++) {
        await act(async () => ready.mockInput.pressKey('ARROW_DOWN'));
      }
      await act(async () => ready.mockInput.pressEnter());
      await act(async () => ready.waitForVisualIdle());
      for (const width of [20, 40, 100])
        for (const region of [1, 2, 3, 4, 5, 6, 11, 12, 15, 40]) {
          await act(async () => ready.resize(width, region + 60));
          await act(async () => ready.waitForVisualIdle());
          if (width === 40 && region === 15) {
            const sb = all(ready.renderer.root).find(
              (n): n is ScrollBoxRenderable => n instanceof ScrollBoxRenderable,
            );
            assert(sb, 'missing empty scrollbox');
            const wordFrames: Record<string, string> = {};
            const words = ['event', 'settings.json'];
            for (let top = 0; top <= sb.scrollHeight; top++) {
              sb.scrollTo(top);
              await ready.renderOnce();
              summary(ready, region);
              const frame = ready.captureCharFrame();
              for (const word of words) {
                if (frame.includes(word)) wordFrames[word] ??= frame;
              }
            }
            console.log(
              JSON.stringify({
                case: 'empty-word-boundaries',
                event,
                width,
                region,
                wordFrames,
              }),
            );
            assert(
              words.every((word) => wordFrames[word]?.includes(word)),
              'empty 40x15: event/settings.json must be visible as complete words',
            );
          }
          console.log(
            JSON.stringify({
              case: 'empty-hooks',
              event,
              width,
              region,
              ...summary(ready, region),
            }),
          );
        }
    } finally {
      await act(async () => ready.renderer.destroy());
    }
  }
}

// 【補足】main: 検査 1 の後、/diff と /hooks の検査を順に行う。
async function main() {
  await emptyHooks();
  // 【補足】検査 2a: /diff を固定サイズで描画。サンドボックス時は注意文の末尾（'tool.'）まで End で到達でき、
  // 内容が領域より長ければ実際にスクロールしたこと、Home で先頭に戻ることを確かめる。
  for (const sandboxed of [true, false])
    for (const width of [20, 40, 100])
      for (const region of [1, 2, 3, 4, 5, 6, 15]) {
        const setup = await renderDiff(width, region, sandboxed);
        try {
          console.log(
            JSON.stringify({
              case: 'diff',
              sandboxed,
              width,
              region,
              ...summary(setup, region),
            }),
          );
          if (sandboxed) {
            const scroll = all(setup.renderer.root).find(
              (node): node is ScrollBoxRenderable =>
                node instanceof ScrollBoxRenderable,
            );
            assert(scroll, 'sandbox notice has no scrollbox');
            await act(async () => setup.mockInput.pressKey('END'));
            await act(async () => setup.waitForVisualIdle());
            assert(
              setup.captureCharFrame().includes('tool.'),
              `sandbox ${width}x${region}: End cannot reach the notice tail`,
            );
            if (scroll.scrollHeight > scroll.height) {
              assert(scroll.scrollTop > 0, 'End did not scroll the notice');
            }
            await act(async () => setup.mockInput.pressKey('HOME'));
            await act(async () => setup.waitForVisualIdle());
            assert.equal(
              scroll.scrollTop,
              0,
              'Home returns to the notice head',
            );
            summary(setup, region);
          }
        } finally {
          await act(async () => setup.renderer.destroy());
        }
      }
  // 【補足】検査 2b: /diff を端末サイズに追従させ、何段階かリサイズしても領域内に収まること、
  // Esc で onClose がちょうど 1 回呼ばれることを確かめる。
  for (const sandboxed of [true, false]) {
    let closes = 0;
    let s: Setup | undefined;
    function Responsive() {
      const { width, height } = useTerminalDimensions();
      return (
        <box
          height={height - 60}
          width={dialogAreaWidth(width)}
          marginLeft={2}
          overflow="hidden"
          flexDirection="column"
        >
          <OpenTuiDiffDialog
            config={
              { getShellExecutionSandbox: () => sandboxed } as unknown as Config
            }
            settings={settings}
            onClose={() => closes++}
            availableTerminalHeight={height - 60}
          />
        </box>
      );
    }
    await act(async () => {
      s = await testRender(<Responsive />, { width: 100, height: 100 });
    });
    assert(s);
    const setup = s;
    setup.renderer.start();
    await act(async () => setup.waitForVisualIdle());
    try {
      for (const [width, region] of [
        [20, 6],
        [40, 15],
        [100, 2],
        [40, 40],
      ]) {
        await act(async () => setup.resize(width, region + 60));
        await act(async () => setup.waitForVisualIdle());
        console.log(
          JSON.stringify({
            case: 'diff-resize',
            sandboxed,
            width,
            region,
            ...summary(setup, region),
          }),
        );
      }
      await act(async () => setup.mockInput.pressEscape());
      await act(async () => setup.waitForVisualIdle());
      assert.equal(closes, 1, 'Diff Esc closes');
      console.log(JSON.stringify({ case: 'diff-escape', sandboxed, closes }));
    } finally {
      await act(async () => setup.renderer.destroy());
    }
  }
  // 【補足】検査 3: /hooks を各段階まで Enter で進めてから、幅 5 通り × 高さ 8 通りにリサイズして検査する。
  // 幅 28 と 29 を両方入れているのは、レイアウトが切り替わる境目の前後を確かめるため【推測】。
  for (const step of steps) {
    let closes = 0;
    let s: Setup | undefined;
    function ResponsiveHooks() {
      const { width, height } = useTerminalDimensions();
      return (
        <box
          height={height - 60}
          width={dialogAreaWidth(width)}
          marginLeft={2}
          overflow="hidden"
          flexDirection="column"
        >
          <OpenTuiHooksDialog
            config={config}
            settings={settings}
            onClose={() => closes++}
            availableTerminalHeight={height - 60}
          />
        </box>
      );
    }
    await act(async () => {
      s = await testRender(<ResponsiveHooks />, { width: 100, height: 100 });
    });
    assert(s);
    const setup = s;
    setup.renderer.start();
    await act(async () => setup.waitForVisualIdle());
    try {
      for (let j = 0; j < steps.indexOf(step); j++) {
        await act(async () => setup.mockInput.pressEnter());
        await act(async () => setup.waitForVisualIdle());
      }
      console.log(
        JSON.stringify({
          case: 'hooks-step-entry',
          step,
          frame: setup.captureCharFrame(),
        }),
      );
      for (const width of [20, 28, 29, 40, 100])
        for (const region of [1, 2, 3, 4, 5, 6, 15, 40]) {
          await act(async () => setup.resize(width, region + 60));
          await act(async () => setup.waitForVisualIdle());
          console.log(
            JSON.stringify({
              case: 'hooks-resize',
              width,
              region,
              step,
              ...summary(setup, region),
            }),
          );
          // 【補足】matcher 一覧（100×15）: 表示枠に収まるのは matcher-2 まで（matcher-3 は出ない）。
          // ↓ を 14 回押して最後の 15 番目（matcher-14）が選択マーク › 付きで見え、Enter でそれが確定されることを確かめる。
          // 検査後は Esc で matcher 一覧に戻し、後続のリサイズ検査に影響しないようにする。
          if (step === 'matchers' && width === 100 && region === 15) {
            assert(
              setup.captureCharFrame().includes('matcher-2'),
              'last budgeted matcher absent',
            );
            assert(
              !setup.captureCharFrame().includes('matcher-3'),
              'matcher exceeds paid window',
            );
            for (let index = 0; index < 14; index++) {
              await act(async () => setup.mockInput.pressKey('ARROW_DOWN'));
              await act(async () => setup.waitForVisualIdle());
            }
            assert.match(
              setup.captureCharFrame(),
              /›\s+15\.\s+matcher-14/,
              'final matcher must be visibly selected',
            );
            await act(async () => setup.mockInput.pressEnter());
            await act(async () => setup.waitForVisualIdle());
            assert(
              setup.captureCharFrame().includes('Matcher: matcher-14'),
              'Enter did not commit the visibly selected matcher',
            );
            summary(setup, region);
            await act(async () => setup.mockInput.pressEscape());
            await act(async () => setup.waitForVisualIdle());
          }
          // 【補足】詳細画面: リサイズ直後はスクロール位置が先頭に戻ること、高さ 1 行のときは見出しを省いて
          // 'Event:' から表示すること、1 行ずつ全範囲をスクロールすれば literal の全ての目印文字に到達できることを確かめる。
          if (step === 'detail') {
            const sb: ScrollBoxRenderable | undefined = all(
              setup.renderer.root,
            ).find(
              (n): n is ScrollBoxRenderable => n instanceof ScrollBoxRenderable,
            );
            const seen = Object.fromEntries(
              [
                '§',
                '甲',
                '乙',
                '丙',
                'カ',
                'ナ',
                '한',
                '글',
                '¶',
                '¤',
                '※',
                ...Array.from({ length: 80 }, (_, i) =>
                  String.fromCharCode(0x400 + i),
                ),
              ].map((k) => [k, false]),
            );
            let settingsWordFrame: string | undefined;
            const scan = () => {
              const f = setup.captureCharFrame();
              if (f.includes('settings.json')) settingsWordFrame ??= f;
              for (const k of Object.keys(seen))
                seen[k as keyof typeof seen] ||= f.includes(k);
            };
            scan();
            assert(
              sb instanceof ScrollBoxRenderable,
              'missing detail scrollbox',
            );
            assert.equal(sb.scrollTop, 0, 'resize resets detail to head');
            if (region === 1) {
              assert(
                setup.captureCharFrame().includes('Event:'),
                'one-row detail starts with a hook field',
              );
              assert(
                !setup.captureCharFrame().includes('Hook details'),
                'one-row detail sheds its heading',
              );
            }
            for (let top = 0; top <= sb.scrollHeight; top++) {
              sb.scrollTo(top);
              await setup.renderOnce();
              scan();
            }
            assert(sb, `detail ${width}x${region}: no native scrollbox`);
            assert(
              Object.values(seen).every(Boolean),
              `detail ${width}x${region}: unreachable glyphs ${Object.entries(
                seen,
              )
                .filter(([, v]) => !v)
                .map(([k]) => k)
                .join('')}`,
            );
            if (width === 29 && region === 15) {
              console.log(
                JSON.stringify({
                  case: 'detail-word-boundaries',
                  width,
                  region,
                  frame: settingsWordFrame,
                }),
              );
              assert(
                settingsWordFrame?.includes('settings.json'),
                'detail 29x15: settings.json must be visible as a complete word',
              );
            }
            // 【補足】高さ 40 のときはキー操作によるスクロールを検査する: Home=先頭、↓/↑=1 行、
            // \x1b[6~ / \x1b[5~ = PageDown / PageUp（1 画面分）、End=末尾。さらに表示領域が変わらない
            // リサイズではスクロール位置が保たれること、案内文の末尾（'help.'）まで表示できることも確かめる
            // （枠線の罫線文字と空白を取り除いてから探すのは、折り返しで単語の間に枠が挟まっても見つけるため）。
            if (region === 40) {
              const press = async (key: string) => {
                await act(async () => setup.mockInput.pressKey(key));
                await act(async () => setup.waitForVisualIdle());
              };
              await press('HOME');
              assert.equal(sb.scrollTop, 0);
              await press('ARROW_DOWN');
              assert.equal(sb.scrollTop, 1);
              await press('ARROW_UP');
              assert.equal(sb.scrollTop, 0);
              await press('\x1b[6~');
              assert.equal(sb.scrollTop, sb.height);
              await press('\x1b[5~');
              assert.equal(sb.scrollTop, 0);
              await press('END');
              assert(sb.scrollTop > 0);
              const previousTop = sb.scrollTop;
              await act(async () => setup.resize(width, 110));
              await act(async () => setup.waitForVisualIdle());
              summary(setup, 50);
              const unchanged = all(setup.renderer.root).find(
                (node): node is ScrollBoxRenderable =>
                  node instanceof ScrollBoxRenderable,
              );
              assert.equal(
                unchanged?.scrollTop,
                previousTop,
                'unchanged viewport preserves scroll',
              );
              await act(async () => setup.resize(width, 100));
              await act(async () => setup.waitForVisualIdle());
              assert(
                s
                  .captureCharFrame()
                  .replace(/[│╭╰╯╮─▀▄█\s]/g, '')
                  .includes('help.'),
                'instruction tail unreachable',
              );
            }
            console.log(
              JSON.stringify({
                case: 'literal',
                width,
                region,
                seen,
                hasScrollbox: Boolean(sb),
              }),
            );
          }
        }
      // 【補足】Esc を段階数 + 1 回押す。最後の 1 回で初めてダイアログが閉じ（closes が 1）、
      // それまでは 1 段ずつ前の画面に戻るだけ（closes は 0 のまま）であることを確かめる。
      for (let j = 0; j <= steps.indexOf(step); j++) {
        await act(async () => setup.mockInput.pressEscape());
        await act(async () => setup.waitForVisualIdle());
        assert.equal(
          closes,
          j === steps.indexOf(step) ? 1 : 0,
          `hooks ${step} Esc ${j + 1}`,
        );
        console.log(
          JSON.stringify({
            case: 'hooks-escape',
            step,
            back: j + 1,
            closes,
            frame: setup.captureCharFrame(),
          }),
        );
      }
    } finally {
      await act(async () => setup.renderer.destroy());
    }
  }
}
const originalCwd = process.cwd();
const originalGitCeiling = process.env['GIT_CEILING_DIRECTORIES'];
const emptyCwd = await mkdtemp(join(tmpdir(), 'qwen-hook-content-'));
try {
  // The non-sandbox case is an empty preview, independent of local changes.
  // サンドボックスなしのケースは、手元の変更に左右されない「空のプレビュー」にする。
  // 【補足】空の一時ディレクトリへ移動し、GIT_CEILING_DIRECTORIES でその親より上へ git がリポジトリを
  // 探しに行かないようにする。これで /diff は常に「差分なし」になり、実行環境の作業ツリーに結果が左右されない。
  // finally で作業ディレクトリと環境変数を元に戻し、一時ディレクトリを削除する。
  process.env['GIT_CEILING_DIRECTORIES'] = dirname(emptyCwd);
  process.chdir(emptyCwd);
  await main();
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  process.chdir(originalCwd);
  if (originalGitCeiling === undefined) {
    delete process.env['GIT_CEILING_DIRECTORIES'];
  } else {
    process.env['GIT_CEILING_DIRECTORIES'] = originalGitCeiling;
  }
  await rm(emptyCwd, { recursive: true, force: true });
}
