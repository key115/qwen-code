/* eslint-disable react/no-unknown-property */
/** @jsxImportSource @opentui/react */
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: OpenTUI 版のステータスライン（画面下部のフッター OpenTuiFooter）と、
// その設定ダイアログ（/statusline で開く OpenTuiStatusLineDialog）の挙動を、ヘッドレス描画で検査するスクリプト。
// scripts/tui-parity/component-parity.sh から `bun packages/cli/scripts/opentui-statusline-parity.tsx` で呼ばれる。
// 全 11 シナリオ（scenario() 1 回が 1 シナリオ）:
//   1. ユーザーのステータスラインコマンドが出力した ANSI（24bit 色・256 色・太字/薄字・OSC 8 リンク）の変換
//   2. フッターの色の扱い（ユーザー色 / テーマ色 / 薄字）と、最大 2 行に収める表示
//   3. コンテキスト使用率の表示と、100% 超過時の警告色
//   4〜5. ダイアログのチェックボックス・絞り込み検索・Esc でのキャンセル（設定ファイルを変更しないこと）
//   6〜10. 保存先スコープの選択（user / system / workspace / 信頼されていないフォルダ / デフォルトのみ）
//   11. 端末が小さいときの検索欄の隠し方と、1 行しかなくても全項目に到達できること
// 設定ファイルは一時ディレクトリに作り、ユーザーの実際の設定には触れない。
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { act, type ReactNode } from 'react';
import { testRender } from '@opentui/react/test-utils';
import { useTerminalDimensions } from '@opentui/react';
import {
  RGBA,
  TextAttributes,
  type CapturedSpan,
  type Renderable,
} from '@opentui/core';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import {
  LoadedSettings,
  SettingScope,
  type Settings,
} from '../src/config/settings.js';
import { OpenTuiStatusLineDialog } from '../src/ui/opentui/dialogs-statusline.js';
import {
  OpenTuiFooter,
  type OpenTuiFooterProps,
} from '../src/ui/opentui/opentui-footer.js';
import { statusLineStyledText } from '../src/ui/opentui/status-line-text.js';
import { dialogAreaWidth } from '../src/ui/opentui/dialogs-shared.js';
import { applyOpenTuiTheme } from '../src/ui/opentui/theme.js';
import { getActiveOpenTuiTheme } from '../src/ui/opentui/theme-parity.js';
import { theme } from '../src/ui/semantic-colors.js';
import { StreamingState } from '../src/ui/types.js';
import type { StatusLineState } from '../src/ui/hooks/useStatusLine.js';

type Setup = Awaited<ReturnType<typeof testRender>>;
// 【補足】1 シナリオ分の実行枠。一時ディレクトリを作り、body に「dir（一時ディレクトリ）」と
// 「mount（UI を描画してレンダラーを起動する関数）」を渡して実行する。成否に関わらず finally で
//   1. 失敗時は描画中の全画面を出力（原因調査用）
//   2. 描画した全レンダラーを破棄
//   3. 一時ディレクトリを削除し、本当に消えたか確認
// を行う。後片付けで起きた例外も `failure ??= error`（未設定なら代入）で拾い、最初の失敗を投げ直す。
async function scenario(
  name: string,
  body: (context: {
    dir: string;
    mount: (ui: ReactNode, width?: number, height?: number) => Promise<Setup>;
  }) => Promise<void>,
) {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'qwen-statusline-native-'));
  const setups: Setup[] = [];
  let failure: unknown;
  const mount = async (ui: ReactNode, width = 120, height = 34) => {
    let setup: Setup | undefined;
    await act(async () => {
      setup = await testRender(ui, { width, height, exitOnCtrlC: false });
    });
    assert.ok(setup);
    setups.push(setup);
    setup.renderer.start();
    await idle(setup);
    return setup;
  };
  try {
    await body({ dir, mount });
  } catch (error) {
    failure = error;
    console.error(`FAIL: ${name}`);
  } finally {
    for (const setup of setups) {
      try {
        if (failure) console.error(setup.captureCharFrame());
      } catch (error) {
        failure ??= error;
      }
      try {
        await act(async () => setup.renderer.destroy());
      } catch (error) {
        failure ??= error;
      }
    }
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      assert.ok(
        !fs.existsSync(dir),
        'owned settings directory was not removed',
      );
    } catch (error) {
      failure ??= error;
    }
  }
  if (failure) throw failure;
  console.log(`PASS: ${name}`);
}

// 【補足】設定のスコープ（どの settings.json か）4 種。System（管理者による強制設定）、SystemDefaults
// （システムの既定値）、User（~/.qwen/settings.json）、Workspace（プロジェクトの .qwen/settings.json）。
// preset: テスト用のステータスライン設定（model 項目だけ表示するプリセット）。
const scopes = [
  SettingScope.System,
  SettingScope.SystemDefaults,
  SettingScope.User,
  SettingScope.Workspace,
];
const preset = {
  type: 'preset' as const,
  items: ['model'],
  useThemeColors: false,
  hideContextIndicator: true,
};
// 【補足】一時ディレクトリにスコープごとの設定ファイル（<scope>.json）を書き出し、それらを読み込んだ
// LoadedSettings を作る。populated に含まれるスコープだけに preset を入れる。trusted はフォルダが信頼済みか
// （信頼されていないと Workspace 設定は無視される）。structuredClone はオブジェクトの深いコピー。
function settingsAt(
  dir: string,
  populated = [SettingScope.User],
  trusted = true,
) {
  const files = scopes.map((scope) => {
    const settings = {
      $version: 4,
      ...(populated.includes(scope)
        ? { ui: { statusLine: structuredClone(preset) } }
        : {}),
    } as Settings;
    const file = path.join(dir, `${scope}.json`);
    fs.writeFileSync(file, JSON.stringify(settings, null, 2) + '\n');
    return {
      path: file,
      settings,
      originalSettings: structuredClone(settings),
    };
  });
  return new LoadedSettings(
    files[0],
    files[1],
    files[2],
    files[3],
    trusted,
    new Set(),
  );
}
// 【補足】全スコープの設定ファイルの中身（文字列）を取得する。操作前後で比べて「書き換わっていない」ことの確認に使う。
const bytes = (settings: LoadedSettings) =>
  Object.fromEntries(
    scopes.map((scope) => [
      scope,
      fs.readFileSync(settings.forScope(scope).path, 'utf8'),
    ]),
  );
// 【補足】フッター・ダイアログに渡すセッション統計と状態のダミー値。
// lastPromptTokenCount=250 と、configFor() の contextWindowSize=1000 から、コンテキスト使用率は 25.0% になる。
const stats = {
  sessionId: 'u3-native-session',
  lastPromptTokenCount: 250,
  metrics: { models: {}, files: { totalLinesAdded: 0, totalLinesRemoved: 0 } },
} as StatusLineState['sessionStats'];
const state: StatusLineState = {
  sessionStats: stats,
  currentModel: 'u3-native-model',
  branchName: 'main',
  activeWorktree: null,
  streamingState: StreamingState.Idle,
};
// 【補足】Config のスタブ。record は会話記録サービスの recordSlashCommand に渡され、
// ダイアログが「/statusline の結果」を会話ログへ記録したかを観測するためのコールバック。
function configFor(record: (v: unknown) => void = () => {}) {
  return {
    getTargetDir: () => '/owned/project',
    getCliVersion: () => 'native-fixture',
    getModel: () => 'u3-native-model',
    getModelDisplayName: () => 'U3 Native Model',
    getContentGeneratorConfig: () => ({ contextWindowSize: 1000 }),
    getShellExecutionSandbox: () => undefined,
    getChatRecordingService: () => ({ recordSlashCommand: record }),
  } as unknown as Config;
}

async function idle(s: Setup) {
  await act(async () => s.waitForVisualIdle({ maxFrames: 30 }));
}
// 【補足】キー入力の模擬。ESC だけは特別扱いする。端末では ESC は他のキー（Alt+x や矢印など）の
// 先頭バイトでもあるため、デコーダーは少し待ってから「単独の ESC」と判断する。そのため ESC の keypress
// イベントが実際に発生するまで（最大 1 秒）待ってから次へ進む。待たないと後続の検査が先走って失敗する。
async function key(s: Setup, value: string) {
  await act(async () => {
    if (value !== 'ESCAPE') {
      s.mockInput.pressKey(value);
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const finish = (event: { name: string }) => {
        if (event.name !== 'escape') return;
        clearTimeout(timer);
        s.renderer.keyInput.off('keypress', finish);
        resolve();
      };
      const timer = setTimeout(() => {
        s.renderer.keyInput.off('keypress', finish);
        reject(new Error('Escape decoder did not emit within 1s'));
      }, 1000);
      s.renderer.keyInput.on('keypress', finish);
      s.mockInput.pressKey('ESCAPE');
    });
  });
  await idle(s);
}
async function type(s: Setup, value: string) {
  for (const char of value) await key(s, char);
}
const frame = (s: Setup) => s.captureCharFrame();
// 【補足】画面上で指定文字を含む「スパン」（同じ色・属性で描かれた文字列の塊）を 1 つ取り出す。
// 文字がちょうど 1 か所にだけ現れることも assert する（色を調べる対象を取り違えないため）。
// rgb() は色オブジェクトを [R, G, B] の数値配列にする（アルファ値は捨てる）。
function span(s: Setup, char: string): CapturedSpan {
  const matches = s
    .captureSpans()
    .lines.flatMap((line) => line.spans)
    .filter((v) => v.text.includes(char));
  assert.equal(matches.length, 1, `native glyph ${char} must have one span`);
  assert.equal(
    matches[0].text.split(char).length - 1,
    1,
    `native glyph ${char} must be unique`,
  );
  return matches[0];
}
const rgb = (color: CapturedSpan['fg']) => color.toInts().slice(0, 3);
function nodes(r: Renderable): Renderable[] {
  return [r, ...r.getChildren().flatMap(nodes)];
}
// 【補足】ダイアログが region 行の領域に収まっていることの検査。領域より下に描画が無いこと、
// ダイアログの高さが region 以下であること（overflow で切り取られて「収まって見える」だけでは不合格）、
// どの描画要素も端末幅を超えないこと、の 3 点を確かめる。
function regionGeometry(s: Setup, region: number) {
  assert.ok(
    !frame(s)
      .split('\n')
      .slice(region)
      .some((line) => line.trim()),
    'paint escaped owned dialog region',
  );
  const outer = s.renderer.root.getChildren()[0],
    content = outer?.getChildren()[0];
  assert.ok(content);
  assert.ok(
    content.height <= region,
    `dialog height ${content.height} exceeds ${region}, overflow clip cannot count as fit`,
  );
  for (const n of nodes(content))
    assert.ok(
      n.width <= s.renderer.width,
      `renderable width ${n.width} exceeds terminal`,
    );
}
// 【補足】ダイアログを「端末の高さ - 4 行」の領域に置くラッパー。端末サイズに追従する。
// 型の Omit<..., 'availableTerminalHeight'> は「ダイアログの props から availableTerminalHeight を除いた型」
// （このラッパーが自分で計算して渡すため）。
function DialogRegion(
  props: Omit<
    Parameters<typeof OpenTuiStatusLineDialog>[0],
    'availableTerminalHeight'
  >,
) {
  const { width, height } = useTerminalDimensions();
  return (
    <box
      height={height - 4}
      width={dialogAreaWidth(width)}
      marginLeft={2}
      flexDirection="column"
      overflow="hidden"
    >
      <OpenTuiStatusLineDialog
        {...props}
        availableTerminalHeight={height - 4}
      />
    </box>
  );
}
// 【補足】label を含むチェックボックス行（[ ] または [x]）を探し、チェック状態が selected と一致するか検査する。
function checked(s: Setup, label: string, selected: boolean) {
  const row = frame(s)
    .split('\n')
    .find((line) => line.includes(label) && /\[[ x]\]/.test(line));
  assert.ok(row, `missing checkbox ${label}`);
  assert.equal(row.includes('[x]'), selected);
}

// 【補足】現在有効なテーマを OpenTUI に適用してから検査を始める（テーマ色の比較が正しく行えるように）。
applyOpenTuiTheme(getActiveOpenTuiTheme());

// 【補足】シナリオ 1: statusLineStyledText() が、ステータスラインのコマンド出力に含まれる ANSI エスケープを
// OpenTUI の装飾付きテキストへ正しく変換するか。
//   - 24bit 前景色 / 背景色（38;2 / 48;2）、太字+薄字（1;2）と解除（22）、全リセット（0）後は元の色に戻ること
//   - OSC 8 ハイパーリンク（BEL 終端と ST 終端の両方）がリンクとして付き、閉じた後は付かないこと
//   - 8bit CSI（\u009b）やコロン区切り（38:2::R:G:B）も解釈し、画面消去（\x1b[2J）などの危険な制御は捨てること
//   - 256 色（38;5;n）は 0〜255 だけ受け付け、範囲外は無視すること
// 各変換結果は実際に描画して、文字が正しく画面に出ることも確かめる。

await scenario('styles-rgb-bg-dim-reset-osc8', async ({ mount }) => {
  const ansi =
    'P\x1b[38;2;12;34;56mF\x1b[48;2;65;43;21mB\x1b[1;2mD\x1b[22mN\x1b[0mR\x1b]8;;https://example.invalid/u3\x07L\x1b]8;;\x07U';
  const styled = statusLineStyledText(ansi, { dim: false });
  assert.equal(styled.chunks.map((c) => c.text).join(''), 'PFBDNRLU');
  assert.equal(
    styled.chunks.find((c) => c.text.includes('L'))?.link?.url,
    'https://example.invalid/u3',
  );
  assert.equal(
    styled.chunks.find((c) => c.text.includes('U'))?.link,
    undefined,
  );
  const s = await mount(<text content={styled} />, 40, 8);
  assert.deepEqual(rgb(span(s, 'F').fg), [12, 34, 56]);
  assert.deepEqual(rgb(span(s, 'B').bg), [65, 43, 21]);
  assert.equal(
    span(s, 'D').attributes & (TextAttributes.BOLD | TextAttributes.DIM),
    TextAttributes.BOLD | TextAttributes.DIM,
  );
  assert.equal(
    span(s, 'N').attributes & (TextAttributes.BOLD | TextAttributes.DIM),
    0,
  );
  assert.deepEqual(rgb(span(s, 'R').fg), rgb(span(s, 'P').fg));
  assert.deepEqual(rgb(span(s, 'R').bg), rgb(span(s, 'P').bg));
  const colon = statusLineStyledText(
    '\u009b38:2::12:34:56mC\u009b0mZ\x1b[2JX\x1b]8;;https://example.invalid/st\x1b\\T\x1b]8;;\x1b\\V',
    { dim: false },
  );
  assert.deepEqual(
    colon.chunks
      .find((c) => c.text.includes('C'))
      ?.fg?.toInts()
      .slice(0, 3),
    [12, 34, 56],
  );
  assert.equal(colon.chunks.map((c) => c.text).join(''), 'CZXTV');
  assert.equal(
    colon.chunks.find((c) => c.text.includes('T'))?.link?.url,
    'https://example.invalid/st',
  );
  assert.equal(colon.chunks.find((c) => c.text.includes('V'))?.link, undefined);
  await mount(<text content={colon} />, 24, 8);
  const indexed = statusLineStyledText(
    '\x1b[31;44mA\x1b[38;5;196;48;5;21mI\x1b[39;49mZ',
    { dim: false },
  );
  const first = indexed.chunks.find((c) => c.text.includes('A')),
    second = indexed.chunks.find((c) => c.text.includes('I'));
  assert.equal(first?.fg?.intent, 'indexed');
  assert.equal(first?.fg?.slot, 1);
  assert.equal(first?.bg?.slot, 4);
  assert.equal(second?.fg?.slot, 196);
  assert.equal(second?.bg?.slot, 21);
  assert.equal(indexed.chunks.find((c) => c.text.includes('Z'))?.fg, undefined);
  assert.equal(indexed.chunks.find((c) => c.text.includes('Z'))?.bg, undefined);
  await mount(<text content={indexed} />, 24, 8);
  for (const [sgr, slot] of [
    ['\x1b[38;5;0m', 0],
    ['\x1b[38;5;255m', 255],
    ['\x1b[38;5;256m', null],
    ['\x1b[38;5;999m', null],
    ['\x1b[48:5:300m', null],
  ] as const) {
    const value = statusLineStyledText(`${sgr}X\x1b[0mZ`, { dim: false });
    assert.equal(value.chunks.map((c) => c.text).join(''), 'XZ');
    if (slot !== null) {
      assert.equal(value.chunks[0]?.fg?.intent, 'indexed');
      assert.equal(value.chunks[0]?.fg?.slot, slot);
    } else {
      assert.equal(value.chunks[0]?.fg, undefined);
      assert.equal(value.chunks[0]?.bg, undefined);
    }
    assert.equal(value.chunks.at(-1)?.fg, undefined);
    assert.equal(value.chunks.at(-1)?.bg, undefined);
    const rendered = await mount(<text content={value} />, 20, 4);
    assert.match(frame(rendered), /XZ/);
  }
});

// 【補足】シナリオ 2: フッターでの色の方針。respectUserColors（ユーザー指定色をそのまま使う）/
// useThemeColors（テーマのアクセント色で塗る）/ どちらも無効（薄字 DIM で表示）の 3 通りを検査する。
// 後半は、全角・絵文字の長い 1 行目 + 3 行の出力を与えても表示は 2 行までに切り詰められ、
// 3 行目や長い行の末尾が出ず、文字化け（�）も起きないことを、リサイズ後も含めて確かめる。
await scenario(
  'footer-real-styledtext-color-policy-and-geometry',
  async ({ dir, mount }) => {
    const settings = settingsAt(dir);
    for (const [, respectUserColors, useThemeColors] of [
      ['user', true, false],
      ['theme', false, true],
      ['dim', false, false],
    ] as const) {
      const props: OpenTuiFooterProps = {
        config: configFor(),
        settings,
        sessionStats: stats,
        activeWorktree: null,
        streaming: false,
        statusLine: {
          lines: ['P\x1b[38;2;12;34;56mF\x1b[0mR'],
          respectUserColors,
          useThemeColors,
          hideContextIndicator: true,
        },
      };
      const s = await mount(<OpenTuiFooter {...props} />, 80, 12);
      assert.deepEqual(rgb(span(s, 'F').fg), [12, 34, 56]);
      assert.equal(
        Boolean(span(s, 'P').attributes & TextAttributes.DIM),
        !respectUserColors && !useThemeColors,
      );
      assert.deepEqual(rgb(span(s, 'R').fg), rgb(span(s, 'P').fg));
      if (useThemeColors)
        assert.deepEqual(
          rgb(span(s, 'P').fg),
          rgb(RGBA.fromHex(theme.text.accent)),
        );
    }
    const long = '甲🙂 '.repeat(80) + 'TAIL_NOT_ON_FIRST_TWO_ROWS';
    for (const [width, height] of [
      [24, 8],
      [80, 12],
      [120, 30],
    ]) {
      const s = await mount(
        <OpenTuiFooter
          config={configFor()}
          settings={settings}
          sessionStats={stats}
          activeWorktree={null}
          streaming={false}
          statusLine={{
            lines: [long, 'SECOND_SOURCE_ROW', 'THIRD_SOURCE_ROW'],
            respectUserColors: true,
            useThemeColors: false,
            hideContextIndicator: true,
          }}
        />,
        width,
        height,
      );
      const lines = frame(s)
        .split('\n')
        .filter((v) => v.trim());
      assert.equal(lines.length, 2);
      assert.ok(!frame(s).includes('THIRD_SOURCE_ROW'));
      assert.ok(!frame(s).includes('TAIL_NOT_ON_FIRST_TWO_ROWS'));
      assert.ok(!frame(s).includes('�'));
      await act(async () => s.resize(120, 30));
      await idle(s);
      assert.equal(
        frame(s)
          .split('\n')
          .filter((line) => line.trim()).length,
        2,
      );
      assert.ok(!frame(s).includes('THIRD_SOURCE_ROW'));
      assert.ok(!frame(s).includes('TAIL_NOT_ON_FIRST_TWO_ROWS'));
      assert.ok(!frame(s).includes('�'));
    }
  },
);

// 【補足】シナリオ 3: コンテキスト使用率の表示文言が Ink 版と同じであること。250/1000 → '25.0% context used'
// （通常の副次色）、1250/1000 → '>100% context used'（エラー色）になることを確かめる。
await scenario(
  'footer-context-ink-text-and-warning-color',
  async ({ dir, mount }) => {
    const settings = settingsAt(dir);
    for (const used of [250, 1250]) {
      const s = await mount(
        <OpenTuiFooter
          config={configFor()}
          settings={settings}
          sessionStats={{ ...stats, lastPromptTokenCount: used }}
          activeWorktree={null}
          streaming={false}
          statusLine={{
            lines: [],
            respectUserColors: false,
            useThemeColors: true,
            hideContextIndicator: false,
          }}
        />,
        120,
        8,
      );
      assert.equal(
        frame(s).trim(),
        used === 250 ? '25.0% context used' : '>100% context used',
      );
      const expected = used === 250 ? theme.text.secondary : theme.status.error;
      assert.deepEqual(rgb(span(s, '%').fg), rgb(RGBA.fromHex(expected)));
    }
  },
);

// 【補足】シナリオ 4: ダイアログの基本操作。スペースでチェック切り替え、文字入力で項目を絞り込み、
// 絞り込み中の Esc は検索のクリア（ダイアログは閉じない）、該当なしの表示、該当なしでの Enter は何もしない、
// BACKSPACE / DELETE で検索語を編集、最後の Esc でダイアログを閉じる。最後まで保存はしていないので、
// 設定ファイルは不変・通知（addItem）も会話記録（recorded）も無いことを確かめる。
await scenario(
  'dialog-checkbox-filter-noresults-escape-cancel',
  async ({ dir, mount }) => {
    const settings = settingsAt(dir),
      initial = bytes(settings),
      added: unknown[] = [],
      recorded: unknown[] = [];
    let closed = 0;
    const s = await mount(
      <DialogRegion
        settings={settings}
        config={configFor((v) => recorded.push(v))}
        state={state}
        addItem={(v) => {
          added.push(v);
          return 1;
        }}
        onClose={() => {
          closed++;
        }}
      />,
    );
    checked(s, 'Use theme colors', false);
    await key(s, ' ');
    checked(s, 'Use theme colors', true);
    await type(s, 'total-input');
    checked(s, 'total-input-tokens', false);
    assert.ok(!frame(s).includes('git-branch'));
    await key(s, ' ');
    checked(s, 'total-input-tokens', true);
    assert.ok(frame(s).includes('0 total in'));
    await key(s, 'ESCAPE');
    assert.equal(closed, 0);
    assert.ok(frame(s).includes('git-branch'));
    await type(s, 'zzzzzz');
    assert.ok(frame(s).includes('No preset items match.'));
    await key(s, 'RETURN');
    assert.equal(closed, 0);
    assert.deepEqual(bytes(settings), initial);
    await key(s, 'BACKSPACE');
    assert.ok(frame(s).includes('> zzzzz'));
    await key(s, 'DELETE');
    assert.ok(frame(s).includes('> zzzz'));
    await key(s, 'ESCAPE');
    assert.equal(closed, 0);
    await key(s, 'ESCAPE');
    assert.equal(closed, 1);
    assert.deepEqual(bytes(settings), initial);
    assert.deepEqual(added, []);
    assert.deepEqual(recorded, []);
  },
);

// 【補足】シナリオ 5: 端末が低くて検索欄が隠れた状態（'Type to search' が見えない）では、
// 見えない検索語をクリアするのではなく、Esc 1 回でダイアログを閉じる（キャンセル）ことを確かめる。
// 見えない状態を Esc で消すだけだと、ユーザーには「Esc が効かない」ように見えてしまうため。
await scenario(
  'dialog-compact-escape-cancels-hidden-query',
  async ({ dir, mount }) => {
    const settings = settingsAt(dir),
      before = bytes(settings);
    let closed = 0;
    const s = await mount(
      <DialogRegion
        settings={settings}
        config={configFor()}
        state={state}
        addItem={() => {
          throw new Error('cancel must not add feedback');
        }}
        onClose={() => {
          closed++;
        }}
      />,
    );
    await key(s, ' ');
    await type(s, 'identifier');
    await act(async () => s.resize(80, 9));
    await idle(s);
    assert.ok(!frame(s).includes('Type to search'));
    await key(s, 'ESCAPE');
    assert.equal(closed, 1);
    assert.deepEqual(bytes(settings), before);
  },
);

// 【補足】シナリオ 6〜10: Enter で保存したときの保存先スコープ。各要素は
// [ラベル, preset を入れておくスコープ, フォルダを信頼するか, 期待する保存先]。
// 既にステータスライン設定を持つスコープのうち優先度が最も高いもの（System > Workspace > User）に保存し、
// 信頼されていないフォルダでは Workspace を使わず User に、SystemDefaults にしか無い場合も User に保存する。
// 保存先以外のファイルは変わらないこと、保存の通知メッセージと /statusline の会話記録が 1 件ずつ残ることも確かめる。
for (const [label, populated, trusted, expected] of [
  ['user', [SettingScope.User], true, SettingScope.User],
  [
    'system',
    [SettingScope.System, SettingScope.User, SettingScope.Workspace],
    true,
    SettingScope.System,
  ],
  [
    'workspace',
    [SettingScope.Workspace, SettingScope.User],
    true,
    SettingScope.Workspace,
  ],
  [
    'untrusted',
    [SettingScope.Workspace, SettingScope.User],
    false,
    SettingScope.User,
  ],
  ['defaults-only', [SettingScope.SystemDefaults], true, SettingScope.User],
] as const)
  await scenario(`dialog-save-${label}`, async ({ dir, mount }) => {
    const settings = settingsAt(dir, [...populated], trusted),
      before = bytes(settings),
      added: unknown[] = [],
      recorded: unknown[] = [];
    let closed = 0;
    const s = await mount(
      <DialogRegion
        settings={settings}
        config={configFor((v) => recorded.push(v))}
        state={state}
        addItem={(v) => {
          added.push(v);
          return 1;
        }}
        onClose={() => {
          closed++;
        }}
      />,
    );
    await key(s, ' ');
    await key(s, 'RETURN');
    assert.equal(closed, 1);
    const saved = JSON.parse(
      fs.readFileSync(settings.forScope(expected).path, 'utf8'),
    ).ui.statusLine;
    assert.deepEqual(saved, {
      type: 'preset',
      useThemeColors: true,
      items: ['model'],
      ...(label === 'defaults-only' ? {} : { hideContextIndicator: true }),
    });
    const after = bytes(settings);
    for (const scope of scopes)
      if (scope !== expected) assert.equal(after[scope], before[scope]);
    assert.equal(added.length, 1);
    assert.deepEqual(added[0], {
      type: 'info',
      text: `Status line preset saved to ${expected.toLowerCase()} settings.`,
    });
    assert.deepEqual(recorded, [
      { phase: 'result', rawCommand: '/statusline', outputHistoryItems: added },
    ]);
  });

// 【補足】シナリオ 11: 'identifier' で絞り込んでから何段階かリサイズし、領域内に収まること、
// 検索欄は領域が 16 行以上のときだけ表示されること（その場合は検索語と結果も表示）を確かめる。
// 次に Esc で検索をクリアして領域 1 行に縮め、↓ を押しながら全 17 項目が 1 行の窓に順に現れる
// （スクロールで到達できる）ことを確認し、最後の session-id を選んで保存した結果も検査する。
await scenario(
  'dialog-resize-hidden-query-and-one-row-reachability',
  async ({ dir, mount }) => {
    const settings = settingsAt(dir);
    let closed = 0;
    const s = await mount(
      <DialogRegion
        settings={settings}
        config={configFor()}
        state={state}
        addItem={() => 1}
        onClose={() => {
          closed++;
        }}
      />,
    );
    await type(s, 'identifier');
    assert.ok(frame(s).includes('session-id'));
    assert.ok(!frame(s).includes('project-name'));
    for (const [width, region] of [
      [24, 1],
      [80, 5],
      [120, 15],
      [80, 16],
      [120, 30],
    ]) {
      await act(async () => s.resize(width, region + 4));
      await idle(s);
      regionGeometry(s, region);
      assert.equal(frame(s).includes('Type to search'), region >= 16);
      if (region >= 16) {
        assert.ok(frame(s).includes('> identifier'));
        assert.ok(frame(s).includes('session-id'));
      }
    }
    await key(s, 'ESCAPE');
    await act(async () => s.resize(80, 5));
    await idle(s);
    regionGeometry(s, 1);
    const labels = [
      'Use theme colors',
      'project-name',
      'git-branch',
      'model-with-reasoning',
      'model-only',
      'context-remaining',
      'total-input-tokens',
      'total-output-tokens',
      'current-dir',
      'pull-request-number',
      'branch-changes',
      'context-used',
      'run-state',
      'qwen-version',
      'context-window-size',
      'used-tokens',
      'session-id',
    ];
    // Filtering may have left the cursor on session-id; one down wraps to first.
    // 絞り込みの影響でカーソルが session-id に残っている場合がある。↓ を 1 回押すと先頭に折り返す。
    if (frame(s).includes('session-id')) await key(s, 'ARROW_DOWN');
    for (let i = 0; i < labels.length; i++) {
      assert.ok(frame(s).includes(labels[i]), `unreachable ${labels[i]}`);
      regionGeometry(s, 1);
      if (i + 1 < labels.length) await key(s, 'ARROW_DOWN');
    }
    await key(s, ' ');
    assert.ok(frame(s).includes('[x]'));
    await key(s, 'RETURN');
    assert.equal(closed, 1);
    assert.deepEqual(
      settings.forScope(SettingScope.User).settings.ui?.statusLine,
      { ...preset, items: ['model', 'session-id'] },
    );
  },
);

console.log('statusline native: all 11 scenarios passed');
