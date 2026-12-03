/** @jsxImportSource @opentui/react */
// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./dialogs-modes.tsx の 3 つのダイアログと ./dialogs-settings.tsx の
// 設定ダイアログを jsdom 上で描画し、キー入力を送って挙動を検証する。
//   - OpenTuiApprovalModeDialog（/approval-mode）: ツール実行の承認モード（plan / default /
//     auto-edit / auto / yolo）を選び、User または Workspace スコープの設定に保存する。
//     Tab で保存先スコープを選ぶ画面へ切り替わる。未信頼フォルダーでは特権モードを拒否する。
//   - OpenTuiEffortDialog（/effort）: 推論努力度（reasoning effort）の選択。
//   - OpenTuiOutputStyleDialog（/output-style）: 出力スタイル（システムプロンプトへの追加指示）の選択。
//   - OpenTuiSettingsDialog（/settings）: 設定項目一覧の表示範囲と検索。
// テストの大半は「端末の高さ（availableTerminalHeight＝領域）が小さいとき、どの部品
// （空行・フッターのヒント・スクロール矢印・一覧の行数・警告）を削り、何行を一覧に回すか」という
// 行予算（budget）の計算と、「画面に描かれていない行は数字キーや Enter で確定できない」ことの検証。
// 元の Ink 版 UI の挙動（ink parity）を基準にしており、意図的に異なる点はコメントで明記されている。
import { act, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BUILT_IN_OUTPUT_STYLES,
  type Config,
  type OutputStyleDefinition,
} from '@qwen-code/qwen-code-core';
import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import { SettingScope, type LoadedSettings } from '../../config/settings.js';
import { getCachedStringWidth } from '../utils/textUtils.js';

// 【補足】vi.mock のファクトリから共有する値を巻き上げ定義する:
// - loadSessionOutputStyles: 出力スタイル一覧の読み込み（ディスクを読まないようモック化）
// - state.keyboardHandlers / width: 登録済みキーハンドラーと端末幅
// - buildJsxRuntime: box/text を div/span に変換し、レイアウト props を data-p 属性に残す JSX ランタイム
const mocks = vi.hoisted(() => {
  const loadSessionOutputStyles = vi.fn();
  const state = {
    keyboardHandlers: [] as Array<(key: unknown) => void>,
    width: 100,
  };
  async function buildJsxRuntime() {
    const React = await import('react');
    const jsx = (
      type: unknown,
      props: { children?: unknown; key?: React.Key } | null,
      key?: React.Key,
    ) => {
      const config = key === undefined ? props : { ...props, key };
      const children = (config?.children ?? null) as React.ReactNode;
      if (type === 'box' || type === 'text') {
        // Keep the layout primitives as an attribute so the geometry tests
        // below can read what the real renderer would receive.
        // レイアウト関連の値を属性として残し、後続の寸法テストが実レンダラーに
        // 渡るはずの値を読めるようにする。
        const captured = JSON.stringify(
          Object.fromEntries(
            Object.entries(config ?? {}).filter(
              ([k, v]) =>
                k !== 'children' &&
                (typeof v === 'string' ||
                  typeof v === 'number' ||
                  typeof v === 'boolean'),
            ),
          ),
        );
        return React.createElement(
          type === 'box' ? 'div' : 'span',
          { ...(key === undefined ? {} : { key }), 'data-p': captured },
          children,
        );
      }
      return React.createElement(
        type as React.ElementType,
        config as Record<string, unknown>,
        children,
      );
    };
    return { jsx, jsxs: jsx, jsxDEV: jsx, Fragment: React.Fragment };
  }
  return { state, buildJsxRuntime, loadSessionOutputStyles };
});

vi.mock('@opentui/react', async () => {
  const React = await import('react');
  return {
    useAppContext: (
      await import('../../test-utils/opentui-catalog.js')
    ).catalogAppContext(mocks.state.keyboardHandlers),
    // opentui registers one stable listener per hook instance (useEffectEvent)
    // on an emitter that fires for every listener, so each mounted list sees
    // each key and its own `focused` flag decides whether it acts.
    //
    // 日本語
    // opentui はフックのインスタンスごとに 1 つの安定したリスナーを（useEffectEvent で）登録し、
    // そのエミッターは全リスナーに通知する。つまりマウント中の各一覧が全キーを受け取り、
    // 反応するかどうかは各自の `focused` フラグで決める。このモックもそれを再現している。
    useKeyboard: (handler: (key: unknown) => void) => {
      const latest = React.useRef(handler);
      latest.current = handler;
      const stable = React.useRef<((key: unknown) => void) | undefined>(
        undefined,
      );
      if (!stable.current) {
        stable.current = (key: unknown) => latest.current(key);
        mocks.state.keyboardHandlers.push(stable.current);
      }
    },
    useTerminalDimensions: () => ({ width: mocks.state.width }),
  };
});
vi.mock('@opentui/core', () => ({
  SyntaxStyle: { fromStyles: () => ({}) },
  MouseButton: { LEFT: 0 },
}));
vi.mock('@opentui/react/jsx-runtime', () => mocks.buildJsxRuntime());
vi.mock('@opentui/react/jsx-dev-runtime', () => mocks.buildJsxRuntime());
// 【補足】OpenTUI のキー → 旧 Ink 形式のキーへの変換（key-map.ts）を、名前・shift・sequence を
// そのまま写すだけの単純な実装に置き換える。
vi.mock('./key-map.js', () => ({
  toOriginalKey: (key: {
    name?: string;
    shift?: boolean;
    sequence?: string;
  }) => ({
    name: key.name ?? '',
    shift: key.shift ?? false,
    sequence: key.sequence ?? '',
  }),
}));
// 【補足】色定義 C は、どのキーを読んでも '#ffffff' を返す Proxy に置き換える。
vi.mock('./theme.js', () => ({
  C: new Proxy({}, { get: () => '#ffffff' }),
}));
// The dialog loads the style catalog from disk; stub just that so the test
// never depends on the developer's own ~/.qwen/output-styles.
//
// 日本語
// ダイアログは出力スタイルのカタログをディスクから読み込む。その関数だけをスタブにして、
// テストが開発者自身の ~/.qwen/output-styles に左右されないようにする
// （importOriginal で本物のモジュールを取り込み、loadSessionOutputStyles だけ差し替える部分モック）。
vi.mock('../commands/output-style-utils.js', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('../commands/output-style-utils.js')
  >()),
  loadSessionOutputStyles: mocks.loadSessionOutputStyles,
}));

import {
  OpenTuiApprovalModeDialog,
  OpenTuiEffortDialog,
  OpenTuiOutputStyleDialog,
} from './dialogs-modes.js';
import { wrappedRows } from './dialogs-core.js';
import {
  buildSettingsListItems,
  filterSettingsItems,
  OpenTuiSettingsDialog,
  SETTINGS_LIST_MAX_ITEMS,
} from './dialogs-settings.js';

// 【補足】組み込み出力スタイル 'Concise' を取得。見つからなければテストの前提が崩れているので即失敗させる。
const CONCISE = BUILT_IN_OUTPUT_STYLES.find(
  (style) => style.name === 'Concise',
);
if (!CONCISE) throw new Error('missing Concise output style');

// 【補足】1 キーを全ハンドラーへ送り、act() で再レンダーまで確定させる。
function press(name: string, shift = false) {
  if (mocks.state.keyboardHandlers.length === 0) {
    throw new Error('no keyboard handler registered');
  }
  act(() => {
    for (const handler of [...mocks.state.keyboardHandlers]) {
      // A digit's identity is its sequence: the quick-select path matches on
      // it, and a bare name would fall through as a non-numeric key.
      // 数字キーは sequence で識別される: 数字による即時選択（quick-select）は sequence で
      // 照合するので、name だけだと数字以外のキーとして素通りしてしまう。
      handler({ name, shift, sequence: name.length === 1 ? name : '' });
    }
  });
}

/** One stdin read: every key hits the handler the last render registered,
 *  with no render in between — what a held arrow key produces.
 *
 *  日本語
 *  標準入力の 1 回の読み取りを再現する: 間に再レンダーを挟まず、すべてのキーが直前のレンダーで
 *  登録されたハンドラーに届く。矢印キーを押しっぱなしにしたときに起きる状況。
 *  【補足】press() を連続で呼ぶ場合と違い、キーごとの再レンダーが無いので、ハンドラーが古い
 *  state（クロージャー）を見たまま連続処理するケースを検証できる。 */
function burst(names: string[]) {
  if (mocks.state.keyboardHandlers.length === 0) {
    throw new Error('no keyboard handler registered');
  }
  act(() => {
    for (const name of names) {
      for (const handler of [...mocks.state.keyboardHandlers]) {
        handler({
          name,
          shift: false,
          sequence: name.length === 1 ? name : '',
        });
      }
    }
  });
}

/** The row's text: marker, then the number column, then the label. （行のテキスト: カーソル記号、番号列、ラベルの順） */
function rowText(labelPrefix: string): string {
  const label = screen.getByText((content) =>
    content.startsWith(labelPrefix),
  ) as HTMLElement;
  return (label.parentElement?.parentElement?.textContent ?? '').trim();
}

// 【補足】行頭がカーソル記号 › なら、その行が選択（ハイライト）中。
function isSelected(labelPrefix: string): boolean {
  return rowText(labelPrefix).startsWith('›');
}

/** Just the label run of a row, without the marker and number columns. （記号と番号列を除いた、行のラベル部分だけ） */
function labelText(labelPrefix: string): string {
  return (
    screen.getByText((content) => content.startsWith(labelPrefix))
      .textContent ?? ''
  );
}

// 【補足】その行が描かれていれば行テキストを、描かれていなければ null を返す（存在確認用）。
function queryRow(labelPrefix: string): string | null {
  return screen.queryByText((content) => content.startsWith(labelPrefix))
    ? rowText(labelPrefix)
    : null;
}

/** The layout primitives the jsx mock captured on the element. （jsx モックが要素に記録したレイアウト値） */
function layoutOf(node: Element | null | undefined): Record<string, unknown> {
  return JSON.parse(node?.getAttribute('data-p') ?? '{}') as Record<
    string,
    unknown
  >;
}

/** What the mode step's budget bought, read off the rendered dialog.
 *
 *  日本語
 *  モード選択画面の行予算で「何が買えたか」を、描画結果から読み取って検証する。
 *  【補足】spacer: タイトル下の空行数（marginBottom）、footerHint: フッターのヒント表示有無、
 *  arrows: スクロール矢印 ▲▼ の有無、rowCount: 描かれた一覧の行数。 */
function expectBudget(expected: {
  spacer: number;
  footerHint: boolean;
  arrows: boolean;
  rowCount: number;
}) {
  const title = screen.getByText(/^> Approval Mode/);
  expect(layoutOf(title.parentElement)).toMatchObject({
    marginBottom: expected.spacer,
  });
  expect(screen.queryByText(/^\(Use Enter to select/) !== null).toBe(
    expected.footerHint,
  );
  expect(screen.queryByText('▲') !== null).toBe(expected.arrows);
  expect(screen.queryByText('▼') !== null).toBe(expected.arrows);
  // One number column per rendered row, so this counts the window itself.
  // 描かれた行ごとに番号列が 1 つあるので、これで表示範囲（ウィンドウ）の行数そのものを数えられる。
  expect(screen.queryAllByText(/^\d+\.$/)).toHaveLength(expected.rowCount);
}

// 【補足】出力スタイルダイアログ用のテスト環境（ハーネス）を作る。偽の Config は
// 現在のスタイルを保持し、setOutputStyle で更新、getLlmClient().refreshSystemInstruction で
// システムプロンプトの再生成（スタイル変更をモデルへ反映する処理）を記録する。
// 戻り値のモック関数で「どこまで反映されたか」を検証する。
function createHarness(
  options: {
    current?: OutputStyleDefinition;
    systemPrompt?: string;
    setValue?: ReturnType<typeof vi.fn>;
  } = {},
) {
  let current = options.current;
  const setOutputStyle = vi.fn((style: OutputStyleDefinition | undefined) => {
    current = style;
  });
  const refreshSystemInstruction = vi.fn().mockResolvedValue(undefined);
  const setValue = options.setValue ?? vi.fn();
  const config = {
    getOutputStyle: () => current,
    getSystemPrompt: () => options.systemPrompt,
    getExperimentalZedIntegration: () => false,
    getInputFormat: () => undefined,
    isInteractive: () => true,
    getBareMode: () => false,
    isSafeMode: () => false,
    setOutputStyle,
    getLlmClient: () => ({ refreshSystemInstruction }),
  } as unknown as Config;
  const settings = {
    isTrusted: true,
    workspace: { settings: { general: {} } },
    setValue,
  } as unknown as LoadedSettings;
  return {
    config,
    settings,
    setOutputStyle,
    refreshSystemInstruction,
    setValue,
  };
}

// 【補足】承認モード選択ダイアログ（/approval-mode）の表示・操作・行予算のテスト群。
describe('OpenTuiApprovalModeDialog', () => {
  // 【補足】承認モードダイアログを描画するヘルパー。偽の Config は承認モードを変数で保持し、
  // workspaceModified=true のときは Workspace スコープに YOLO が設定済みの状態を再現する
  // （User スコープへの保存が Workspace 設定に上書きされる旨の警告が出る）。
  // rerender(h) で領域の高さだけ変えて再描画できる（端末リサイズの再現）。
  function renderModeDialog(
    options: {
      current?: ApprovalMode;
      availableTerminalHeight?: number;
      /** A workspace-scope `tools.approvalMode`, which raises ink's warning. （Workspace スコープの `tools.approvalMode`。ink の警告表示の条件） */
      workspaceModified?: boolean;
    } = {},
  ) {
    const setValue = vi.fn();
    const onClose = vi.fn();
    const onApprovalModeChanged = vi.fn();
    let approvalMode = options.current ?? ApprovalMode.DEFAULT;
    const config = {
      getApprovalMode: () => approvalMode,
      isTrustedFolder: () => true,
      setApprovalMode: (mode: ApprovalMode) => {
        approvalMode = mode;
      },
    } as unknown as Config;
    const settings = {
      isTrusted: true,
      merged: { tools: {} },
      forScope: (scope: SettingScope) => ({
        settings:
          options.workspaceModified && scope === SettingScope.Workspace
            ? { tools: { approvalMode: ApprovalMode.YOLO } }
            : {},
      }),
      setValue,
    } as unknown as LoadedSettings;
    const { container, unmount, rerender } = render(
      <OpenTuiApprovalModeDialog
        config={config}
        settings={settings}
        onClose={onClose}
        onApprovalModeChanged={onApprovalModeChanged}
        availableTerminalHeight={options.availableTerminalHeight}
      />,
    );
    return {
      setValue,
      onClose,
      onApprovalModeChanged,
      container,
      unmount,
      rerender: (availableTerminalHeight?: number) =>
        rerender(
          <OpenTuiApprovalModeDialog
            config={config}
            settings={settings}
            onClose={onClose}
            onApprovalModeChanged={onApprovalModeChanged}
            availableTerminalHeight={availableTerminalHeight}
          />,
        ),
    };
  }

  beforeEach(() => {
    mocks.state.keyboardHandlers.length = 0;
    mocks.state.width = 100;
  });

  it("labels every mode with ink's display name, description and row number", () => {
    renderModeDialog({ current: ApprovalMode.YOLO });

    // ink builds `${formatApprovalModeName} - ${formatApprovalModeDescription}`
    // and numbers the rows; a hand-written label set drifts from both.
    // ink は `${formatApprovalModeName} - ${formatApprovalModeDescription}` で文言を組み立て、
    // 行に番号を振る。手書きのラベルだと両方からずれていく。
    expect(rowText('plan mode - ')).toBe(
      '1.plan mode - Analyze only, do not modify files or execute commands',
    );
    expect(rowText('YOLO mode - ')).toBe(
      '›5.YOLO mode - Automatically approve all tools',
    );
    expect(isSelected('YOLO mode - ')).toBe(true);
  });

  // 【補足】MCP ダイアログ（端で止まる）と違い、こちらは ink の useSelectionList と同じく末尾から先頭へ回り込む。
  it('wraps from the last row to the first, like ink useSelectionList', () => {
    renderModeDialog({ current: ApprovalMode.YOLO });

    press('down');

    expect(isSelected('plan mode - ')).toBe(true);
  });

  it('persists to the scope picked in the Tab step', () => {
    const harness = renderModeDialog({ current: ApprovalMode.DEFAULT });

    press('tab');
    expect(queryRow('Workspace Settings')).not.toBeNull();
    press('down');
    press('return');

    // ink's handleScopeSelect only records the scope and steps back; the mode
    // row's Enter is what writes.
    // ink の handleScopeSelect はスコープを記録して前の画面へ戻るだけ。書き込むのはモード行での Enter。
    expect(harness.setValue).not.toHaveBeenCalled();
    expect(queryRow('Ask permissions - ')).not.toBeNull();

    press('down');
    press('return');

    expect(harness.setValue).toHaveBeenCalledWith(
      SettingScope.Workspace,
      'tools.approvalMode',
      ApprovalMode.AUTO_EDIT,
    );
    expect(harness.onApprovalModeChanged).toHaveBeenCalledWith(
      ApprovalMode.AUTO_EDIT,
    );
    expect(harness.onClose).toHaveBeenCalled();
  });

  it('restores the highlighted row after the scope trip, like ink', () => {
    renderModeDialog({ current: ApprovalMode.DEFAULT });

    press('down'); // Ask permissions → auto-accept edits （Ask permissions から auto-accept edits へ）
    expect(isSelected('auto-accept edits - ')).toBe(true);

    press('tab'); // → scope step （スコープ選択画面へ）
    press('down'); // User Settings → Workspace, so the trip actually changes the scope （User → Workspace。往復で実際にスコープが変わるようにする）
    press('return'); // → mode step, which re-syncs the list cursor （モード画面へ戻る。一覧のカーソルが再同期される）

    // ink seeds the remounted list from the mode its arrows last highlighted,
    // not from the mode the config still holds.
    // ink は作り直した一覧の初期位置を、Config がまだ保持しているモードではなく、
    // 矢印キーで最後にハイライトしたモードから決める。
    expect(isSelected('auto-accept edits - ')).toBe(true);
    expect(isSelected('Ask permissions - ')).toBe(false);
  });

  it('closes on Esc without writing', () => {
    const harness = renderModeDialog();

    press('escape');

    expect(harness.onClose).toHaveBeenCalledTimes(1);
    expect(harness.setValue).not.toHaveBeenCalled();
  });

  it('stretches to the popup region with the hint pushed to its bottom, like ink', () => {
    // ink sizes this one dialog with clampDialogHeight(availableTerminalHeight),
    // so its frame fills the region and the footer hint sits on the region's
    // last content row. Without both flexGrow values the real renderer draws a
    // content-height box, or a full-height box with the hint stranded mid-way.
    //
    // 日本語
    // ink はこのダイアログだけ clampDialogHeight(availableTerminalHeight) で高さを決めるので、
    // 枠が領域いっぱいに広がり、フッターのヒントは領域の最後の内容行に来る。外枠と内側の両方に
    // flexGrow が無いと、実レンダラーは内容の高さだけの箱を描くか、全高の箱の途中にヒントが取り残される。
    const { container } = renderModeDialog();
    const frame = container.firstElementChild;
    expect(layoutOf(frame)).toMatchObject({
      borderStyle: 'rounded',
      flexGrow: 1,
    });
    expect(layoutOf(frame?.firstElementChild)).toMatchObject({
      flexDirection: 'column',
      flexGrow: 1,
    });
  });

  it('windows the list to the region budget a short terminal hands it, like ink', () => {
    // ink's dialog manager hands this dialog the region height, and it sheds
    // chrome as the budget shrinks: at ten rows the list keeps two rows behind
    // scroll arrows and drops the footer hint. Without the explicit
    // maxItemsToShow the five rows never window, and the renderer shrinks the
    // unsized boxes to zero — overpainting neighbours while the keys still
    // commit a highlighted row the user cannot read.
    //
    // 日本語
    // ink のダイアログ管理は領域の高さをこのダイアログに渡し、予算が減るにつれて周辺部品を削る:
    // 10 行では一覧はスクロール矢印の間に 2 行を残し、フッターのヒントを消す。maxItemsToShow を明示しないと
    // 5 行は表示範囲に区切られず、レンダラーはサイズ未指定の箱を高さ 0 に縮める ― 隣の部品に重ね描きしながら、
    // キー操作ではユーザーが読めないハイライト行を確定できてしまう。
    renderModeDialog({ availableTerminalHeight: 10 });

    expect(queryRow('plan mode - ')).not.toBeNull();
    expect(queryRow('Ask permissions - ')).not.toBeNull();
    expect(queryRow('auto-accept edits - ')).toBeNull();
    expect(screen.getByText('▼')).not.toBeNull();
    expect(
      screen.queryByText('(Use Enter to select, Tab to configure scope)'),
    ).toBeNull();

    // The window follows the highlight, so every row stays reachable.
    // 表示範囲はハイライトに追従するので、すべての行に到達できる。
    press('down');
    press('down');
    expect(queryRow('auto-accept edits - ')).not.toBeNull();
  });

  it('refuses a digit that addresses a row the window did not paint', () => {
    // At region twelve the list windows to two rows. A digit still addressed
    // the full list, so pressing 5 committed YOLO — a mode the user was never
    // shown — and closed the dialog.
    //
    // 日本語
    // 領域 12 行では一覧は 2 行の表示範囲になる。以前は数字キーが一覧全体を指していたので、5 を押すと
    // ユーザーに一度も見せていない YOLO が確定され、ダイアログが閉じていた。
    // 【補足】YOLO は全ツールを自動承認する危険なモードなので、見えないまま選ばれるのは特に問題。
    const harness = renderModeDialog({ availableTerminalHeight: 12 });
    expect(screen.queryAllByText(/^\d+\.$/)).toHaveLength(2);

    press('5');

    expect(harness.setValue).not.toHaveBeenCalled();
    expect(harness.onClose).not.toHaveBeenCalled();

    // A row inside the painted window still quick-selects.
    // 描かれた範囲内の行なら、数字キーで即時選択できる。
    press('2');
    expect(harness.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'tools.approvalMode',
      ApprovalMode.DEFAULT,
    );
    expect(harness.onClose).toHaveBeenCalled();
  });

  it('refuses a digit addressing a row above the scrolled window, too', () => {
    // The window at region twelve holds two rows; walking the highlight down
    // twice scrolls it to rows 3. and 4. Both halves of the painted-window
    // guard are load-bearing: a digit below the window is refused (the case
    // above), and a digit above it must be refused just the same — row one
    // is no longer on screen.
    //
    // 日本語
    // 領域 12 行の表示範囲は 2 行。ハイライトを 2 回下げると範囲は 3. と 4. の行までスクロールする。
    // 「描かれた範囲」ガードの上下両側が必要: 範囲より下の数字は拒否され（上のテスト）、範囲より上の
    // 数字も同様に拒否されなければならない ― 1 行目はもう画面に無いのだから。
    const harness = renderModeDialog({ availableTerminalHeight: 12 });
    press('down');
    press('down');
    expect(queryRow('plan mode - ')).toBeNull();
    expect(queryRow('auto-accept edits - ')).not.toBeNull();
    expect(queryRow('Auto mode - ')).not.toBeNull();

    press('1');

    expect(harness.setValue).not.toHaveBeenCalled();
    expect(harness.onClose).not.toHaveBeenCalled();

    // A row inside the scrolled window still quick-selects.
    // スクロール後の範囲内の行なら、数字キーで即時選択できる。
    press('4');
    expect(harness.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'tools.approvalMode',
      ApprovalMode.AUTO,
    );
    expect(harness.onClose).toHaveBeenCalled();
  });

  it('re-clamps the painted window when a resize grows the budget', () => {
    // The window is a live function of the region height, and growing the
    // terminal widens it — but the scroll offset only moves when the
    // highlight leaves it, so the grown budget painted two rows of five,
    // with no arrows, and the digit guard refused the three rows it could
    // not see. The painted window clamps to the list end instead.
    //
    // 日本語
    // 表示範囲は領域の高さに応じて動的に決まり、端末を大きくすれば広がる。しかしスクロール位置は
    // ハイライトが範囲から出たときにしか動かないので、広がった予算でも 5 行中 2 行しか描かれず、矢印も出ず、
    // 数字ガードは見えない 3 行を拒否していた。現在は描画範囲を一覧の末尾に合わせて収め直す（clamp）。
    const harness = renderModeDialog({ availableTerminalHeight: 12 });
    expectBudget({ spacer: 1, footerHint: true, arrows: true, rowCount: 2 });
    press('down');
    press('down');
    press('down');
    expect(queryRow('YOLO mode - ')).not.toBeNull();
    expect(queryRow('plan mode - ')).toBeNull();

    harness.rerender(14);

    expectBudget({ spacer: 1, footerHint: true, arrows: false, rowCount: 5 });
    press('1');
    expect(harness.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'tools.approvalMode',
      ApprovalMode.PLAN,
    );
    expect(harness.onClose).toHaveBeenCalled();
  });

  it('refuses a digit that addresses an unpainted scope row', () => {
    // The scope step windows to one row at region six. The same keystroke
    // there ran adoptScope through onHighlight — retargeting the scope the
    // next Enter writes to, on a row the user never saw.
    //
    // 日本語
    // スコープ選択画面は領域 6 行では 1 行の表示範囲になる。そこでの同じキー操作は onHighlight 経由で
    // adoptScope を実行していた ― ユーザーが見ていない行で、次の Enter の書き込み先スコープを変えてしまう。
    renderModeDialog({ availableTerminalHeight: 6 });
    press('tab');
    expect(screen.getByText(/^> Apply To/)).not.toBeNull();
    expect(queryRow('Workspace Settings')).toBeNull();

    press('2');

    // Still on the scope step, still on the painted row.
    // スコープ画面のまま、描かれている行が選択されたまま。
    expect(screen.getByText(/^> Apply To/)).not.toBeNull();
    expect(isSelected('User Settings')).toBe(true);
  });

  it('clips every mode label to the columns its row leaves, like ink', () => {
    // ink gives the labels `wrap="truncate"`; at 60 columns the content width
    // is 52 and the row's own indicator and number boxes take 5, so a label
    // gets 47 columns. Left to @opentui's default word wrap, four of the five
    // labels become two physical rows each and the list overruns the frame the
    // budget sized it for.
    //
    // 日本語
    // ink はラベルに `wrap="truncate"` を指定する。60 桁では内容幅は 52 で、行の記号と番号の箱が 5 桁使うので
    // ラベルは 47 桁。@opentui 既定の単語折り返しに任せると、5 個中 4 個のラベルが物理 2 行ずつになり、
    // 一覧は予算で決めた枠からはみ出してしまう。
    mocks.state.width = 60;
    renderModeDialog();

    const labels = [
      labelText('plan mode - '),
      labelText('Ask permissions - '),
      labelText('auto-accept edits - '),
      labelText('Auto mode - '),
      labelText('YOLO mode - '),
    ];
    for (const label of labels) {
      expect(getCachedStringWidth(label)).toBeLessThanOrEqual(47);
    }
    // Four of the five are over budget and carry the ellipsis; the fifth
    // ('YOLO mode - Automatically approve all tools') still fits whole.
    // 5 個中 4 個は予算超過で省略記号 … が付く。5 個目（'YOLO mode - Automatically approve all tools'）は丸ごと収まる。
    expect(labels.filter((label) => label.endsWith('…'))).toHaveLength(4);
  });

  it('clips the title run and the footer hint to the single row each budgets', () => {
    mocks.state.width = 40;
    renderModeDialog({ workspaceModified: true });

    // 【補足】タイトル行に並ぶ '(Modified in ...)' と、フッターのヒントがそれぞれ 1 行に収まるよう切り詰められるか検証する。
    const contentWidth = 32; // dialogContentWidth(40) （幅 40 の端末での内容幅）
    const subtitle = screen.getByText(/^\(Modified in/);
    expect(
      getCachedStringWidth(subtitle.textContent ?? ''),
    ).toBeLessThanOrEqual(
      contentWidth - getCachedStringWidth('> Approval Mode '),
    );
    expect(subtitle.textContent?.endsWith('…')).toBe(true);

    const hint = screen.getByText(/^\(Use Enter to select/);
    expect(getCachedStringWidth(hint.textContent ?? '')).toBeLessThanOrEqual(
      contentWidth,
    );
    expect(hint.textContent?.endsWith('…')).toBe(true);
  });

  it('pays for the warning rows a narrow terminal wraps it into', () => {
    // ink wraps the warning and reserves a flat three rows for it. At 40
    // columns the same text needs four, and the extra row has to come out of
    // the list rather than out of the frame: without that, the region's last
    // rows are overpainted.
    //
    // 日本語
    // ink は警告を折り返し、固定で 3 行を確保する。40 桁では同じ文が 4 行必要で、その追加の 1 行は
    // 枠からではなく一覧から差し引かなければならない。そうしないと、領域の最後の行が上書きされる。
    mocks.state.width = 40;
    const narrow = renderModeDialog({
      availableTerminalHeight: 14,
      workspaceModified: true,
    });

    expect(queryRow('plan mode - ')).not.toBeNull();
    expect(queryRow('Ask permissions - ')).not.toBeNull();
    expect(queryRow('auto-accept edits - ')).toBeNull();
    narrow.unmount();

    // The same region at a width where the warning fits its ink row count
    // keeps the whole list, so the narrowing above is the wrap being paid for.
    // 同じ領域でも、警告が ink の行数に収まる幅なら一覧全体が残る。だから上で一覧が狭まったのは
    // 折り返しの分を払った結果だと分かる（対照実験）。
    mocks.state.width = 100;
    renderModeDialog({ availableTerminalHeight: 14, workspaceModified: true });
    expect(queryRow('YOLO mode - ')).not.toBeNull();
  });

  it('never budgets the warning below the three rows ink reserves for it', () => {
    // At a hundred columns the warning text fits one wrapped row, so the width
    // derivation alone would hand the budget two rows — margin plus text — and
    // show a fifth mode ink does not. ink's flat three is the floor; the
    // derivation only adds to it. The charged figure is the clip height the
    // warning box declares: one margin row plus two, not one.
    //
    // 日本語
    // 100 桁では警告文は折り返して 1 行に収まるので、幅からの計算だけだと予算は 2 行（余白 + 本文）となり、
    // ink には無い 5 個目のモードまで表示してしまう。ink の固定 3 行が下限で、幅からの計算はそれに上乗せするだけ。
    // 計上される値は警告ボックスが宣言するクリップ高さ: 余白 1 行 + 2 行（1 行ではない）。
    renderModeDialog({ availableTerminalHeight: 15, workspaceModified: true });

    const warning = screen.getByText(/Workspace approval mode exists/);
    expect(layoutOf(warning.parentElement)).toMatchObject({
      marginTop: 1,
      height: 2,
      overflow: 'hidden',
    });
    // The region affords the whole list beside the floored warning.
    // この領域なら、下限 3 行の警告と並べて一覧全体を表示できる。
    expect(queryRow('YOLO mode - ')).not.toBeNull();
  });

  it.each([
    // region rows, spacer rows, footer hint, scroll arrows, mode rows
    // At four rows the chrome alone overfills the region: no list row
    // paints. At five the row the region cannot pay borrows the frame's
    // blank bottom padding row — ink and the pre-budget code paint it there.
    //
    // 日本語
    // 各列: 領域の行数、空行数、フッターのヒント有無、スクロール矢印有無、描かれるモード行数。
    // 4 行では枠周りだけで領域を超えるので一覧の行は描かれない。5 行では、領域が払えない 1 行を枠の
    // 下パディングの空行から借りる ― ink も予算導入前のコードもそこに描いていた。
    // 【補足】it.each にテーブルを渡すと、各行の値を引数にして同じテストを繰り返す（パラメータ化テスト）。
    [4, 0, false, false, 0],
    [5, 0, false, false, 1],
    [6, 0, false, false, 1],
    [8, 0, false, true, 1],
    [9, 1, false, true, 1],
    [10, 1, false, true, 2],
    [12, 1, true, true, 2],
    [14, 1, true, false, 5],
  ])(
    'windows the mode list from the region budget it is handed (h=%i)',
    (height, spacer, footerHint, arrows, rowCount) => {
      renderModeDialog({ availableTerminalHeight: height });
      expectBudget({ spacer, footerHint, arrows, rowCount });
    },
  );

  it.each([
    // The warning's three rows come out of the same budget, so every threshold
    // below moves with them — including the footer hint's, which ink raises
    // from 10 to 12 while the warning is up, and the guard that keeps the
    // hint on screen when dropping it would only buy room for arrows.
    //
    // 日本語
    // 警告の 3 行は同じ予算から差し引かれるので、以下の各しきい値もそれに連動して動く。フッターのヒントの
    // しきい値も含め（ink は警告表示中は 10 から 12 に引き上げる）、ヒントを消しても矢印の分しか空かない
    // ときにはヒントを画面に残すガードも同様。
    [11, 1, false, false, 2],
    [12, 1, true, false, 1],
    [13, 1, true, false, 2],
    // Dropping the hint here buys the list back from one row between arrows
    // to all five modes, so the hint is what sheds.
    // ここではヒントを消すと、一覧が「矢印に挟まれた 1 行」から「5 モードすべて」に戻るので、削るのはヒントの方。
    [14, 1, false, false, 5],
  ])(
    'windows the mode list around the workspace warning (h=%i)',
    (height, spacer, footerHint, arrows, rowCount) => {
      renderModeDialog({
        availableTerminalHeight: height,
        workspaceModified: true,
      });
      expectBudget({ spacer, footerHint, arrows, rowCount });
    },
  );

  it('sheds the footer hint before letting the warning overrun the region', () => {
    // At 40 columns the wrapped warning costs four rows and the footer hint
    // two more; keeping both at region twelve paints fourteen rows into a
    // twelve-row region. The budget sheds the hint — dropping it buys the
    // list a second row back as well.
    //
    // 日本語
    // 40 桁では折り返した警告が 4 行、フッターのヒントがさらに 2 行を使う。領域 12 行で両方を残すと
    // 12 行の領域に 14 行を描いてしまう。予算はヒントを削る ― それで一覧にもう 1 行が戻ってくる。
    mocks.state.width = 40;
    renderModeDialog({ availableTerminalHeight: 12, workspaceModified: true });
    expectBudget({ spacer: 1, footerHint: false, arrows: false, rowCount: 2 });
  });

  it('caps the warning charge at what the region can pay, and clips the paint to match', () => {
    // Region ten leaves the notices three rows after the mandatory chrome and
    // the one-row list floor. The warning would charge four at this width, so
    // the budget pays three and the painted box is clipped to the same three —
    // charging three while painting four would overrun the region anyway.
    //
    // 日本語
    // 領域 10 行では、必須の枠周りと一覧の最低 1 行を引くと、通知類に残るのは 3 行。この幅では警告は 4 行を
    // 要求するので、予算は 3 行を払い、描画する箱も同じ 3 行に切り詰める ― 3 行分しか計上せずに 4 行描けば、
    // 結局領域からはみ出してしまうから。
    mocks.state.width = 40;
    renderModeDialog({ availableTerminalHeight: 10, workspaceModified: true });

    const warning = screen.getByText(/Workspace approval mode exists/);
    expect(layoutOf(warning.parentElement)).toMatchObject({
      marginTop: 1,
      height: 2,
      overflow: 'hidden',
    });
    expect(
      screen.queryByText('(Use Enter to select, Tab to configure scope)'),
    ).toBeNull();
    expectBudget({
      spacer: 1,
      footerHint: false,
      arrows: false,
      rowCount: 1,
    });
  });

  it('sheds the spacer and windows the Tab step on a short terminal', () => {
    // Deliberate divergence from ink's ScopeSelector, which keeps an
    // unconditional spacer row and an unwindowed list inside a frame that
    // clips. This frame does not clip, so at region 6 the two scope rows and
    // the spacer overpaint each other and Enter commits a scope the user
    // cannot read.
    //
    // 日本語
    // ink の ScopeSelector からの意図的な相違。ink は無条件の空行 1 行と表示範囲なしの一覧を、
    // クリップする枠の中に置いている。この枠はクリップしないので、領域 6 行では 2 つのスコープ行と空行が
    // 重なって描かれ、Enter でユーザーが読めないスコープを確定してしまう。
    renderModeDialog({ availableTerminalHeight: 6 });
    press('tab');

    const title = screen.getByText(/^> Apply To/);
    expect(layoutOf(title.parentElement)).toMatchObject({ marginBottom: 0 });
    expect(queryRow('User Settings')).not.toBeNull();
    expect(queryRow('Workspace Settings')).toBeNull();
  });

  it('paints no list row below a five-row region, and Enter commits nothing', () => {
    // Region four leaves nothing after the mandatory chrome, so the budget
    // shows the title only. Painting a row anyway overpaints the title (the
    // measured pre-fix frame), and a live Enter would commit a highlighted
    // mode the user cannot read.
    //
    // 日本語
    // 領域 4 行では必須の枠周りの後に何も残らないので、予算はタイトルだけを表示する。それでも行を描くと
    // タイトルに重なり（修正前の画面で実測）、Enter が有効なままだとユーザーが読めないハイライト中の
    // モードを確定してしまう。
    const harness = renderModeDialog({ availableTerminalHeight: 4 });
    expect(screen.getByText(/^> Approval Mode/)).not.toBeNull();
    expect(screen.queryAllByText(/^\d+\.$/)).toHaveLength(0);

    press('return');

    expect(harness.setValue).not.toHaveBeenCalled();
    expect(harness.onClose).not.toHaveBeenCalled();
  });

  it('ignores the Tab step arrows while its region paints no rows, so no scope is adopted invisibly', () => {
    // The zero-row budget refuses Enter, but the arrows reach the highlight
    // directly — and on the scope step a highlight move is the adoption, so
    // one invisible down would retarget every later write. Region four paints
    // no scope row; the move must not happen.
    //
    // 日本語
    // 0 行の予算では Enter は拒否されるが、矢印キーはハイライトを直接動かせる ― そしてスコープ画面では
    // ハイライトの移動がそのまま採用（adopt）になるので、見えない ↓ 1 回で以後のすべての書き込み先が
    // 変わってしまう。領域 4 行ではスコープ行は描かれないので、移動は起きてはならない。
    // 【補足】その後に領域を 20 行へ広げて Enter し、保存先が User のままであることで確認している。
    const harness = renderModeDialog({
      current: ApprovalMode.YOLO,
      availableTerminalHeight: 4,
    });
    press('tab');
    press('down');
    harness.rerender(20);
    press('tab');
    press('return');

    expect(harness.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'tools.approvalMode',
      ApprovalMode.YOLO,
    );
  });

  it('drops the warning box entirely when the region cannot pay a row of it', () => {
    // Region six leaves the notices nothing after the chrome and the list
    // floor, so the warning's charge is capped to zero — and the gate is what
    // keeps an empty clipped box (margin row plus height zero) off the
    // layout engine.
    //
    // 日本語
    // 領域 6 行では、枠周りと一覧の最低行数を引くと通知類には何も残らないので、警告の計上は 0 に制限される。
    // そのときに警告ボックスを出さない条件分岐（gate）があるおかげで、中身が空のクリップ箱
    // （余白 1 行 + 高さ 0）がレイアウトエンジンに渡らずに済む。
    renderModeDialog({ availableTerminalHeight: 6, workspaceModified: true });

    expect(screen.queryByText(/Workspace approval mode exists/)).toBeNull();
    expect(screen.queryAllByText(/^\d+\.$/)).toHaveLength(1);
  });

  it('paints a one-row warning charge as a text row with its margin shed', () => {
    // Region seven leaves the notices exactly one row after the mandatory
    // chrome and the list floor, so the warning's charge caps at one. A box
    // painted as margin row plus height zero would occupy that row yet show
    // nothing — the advisory that stops a shadowed User-scope write gone
    // while the budget still pays for it — so the box sheds its margin and
    // paints the text row, the way the refusal box does.
    //
    // 日本語
    // 領域 7 行では、必須の枠周りと一覧の最低行数を引くと通知類にちょうど 1 行残るので、警告の計上は 1 に制限される。
    // 箱を「余白 1 行 + 高さ 0」で描くとその 1 行を占有しながら何も表示しない ― User スコープへの書き込みが
    // Workspace 設定に隠される（shadowed）ことを知らせる注意が、予算は払っているのに消えてしまう。そこで箱は
    // 余白を省いてテキスト行を描く（拒否メッセージの箱と同じやり方）。
    renderModeDialog({ availableTerminalHeight: 7, workspaceModified: true });

    const warning = screen.getByText(/Workspace approval mode exists/);
    expect(layoutOf(warning.parentElement)).toMatchObject({
      marginTop: 0,
      height: 1,
      overflow: 'hidden',
    });
  });

  it('reads the footer hint from the step on screen, not the step it left', () => {
    // At region 11 with the warning up, the mode step's budget hides the hint
    // (the warning's rows raise its threshold to 12) while the scope step's
    // own budget shows it. Reading the mode step's budget for the scope step
    // would hide a hint the rows on screen paid for.
    //
    // 日本語
    // 領域 11 行で警告が出ているとき、モード画面の予算はヒントを隠す（警告の行がしきい値を 12 に上げるため）が、
    // スコープ画面自身の予算ではヒントを表示する。スコープ画面でモード画面の予算を読むと、画面上の行が
    // 払い済みのヒントを隠してしまう。
    renderModeDialog({ availableTerminalHeight: 11, workspaceModified: true });
    expect(
      screen.queryByText('(Use Enter to select, Tab to configure scope)'),
    ).toBeNull();

    press('tab');

    expect(
      screen.getByText('(Use Enter to apply scope, Tab to go back)'),
    ).not.toBeNull();
  });
});

// 【補足】信頼ゲート（trust gate）のテスト群。未信頼フォルダー（isTrustedFolder() が false）では、
// 悪意あるリポジトリを開いた直後に YOLO などで勝手にツールが実行されないよう、
// 特権的な承認モードの有効化・保存を拒否する。
describe('OpenTuiApprovalModeDialog trust gate', () => {
  beforeEach(() => {
    mocks.state.keyboardHandlers.length = 0;
    mocks.state.width = 100;
  });

  // 【補足】未信頼フォルダー・現在 YOLO の状態でダイアログを描画するヘルパー。
  function renderUntrusted(
    availableTerminalHeight?: number,
    workspaceModified = false,
  ) {
    const setApprovalMode = vi.fn();
    const setValue = vi.fn();
    const config = {
      getApprovalMode: () => ApprovalMode.YOLO,
      isTrustedFolder: () => false,
      setApprovalMode,
    } as unknown as Config;
    const settings = {
      merged: { tools: {} },
      forScope: (scope: SettingScope) => ({
        settings:
          workspaceModified && scope === SettingScope.Workspace
            ? { tools: { approvalMode: ApprovalMode.YOLO } }
            : {},
      }),
      setValue,
    } as unknown as LoadedSettings;
    const { unmount } = render(
      <OpenTuiApprovalModeDialog
        config={config}
        settings={settings}
        onClose={vi.fn()}
        onApprovalModeChanged={vi.fn()}
        availableTerminalHeight={availableTerminalHeight}
      />,
    );
    return { setApprovalMode, setValue, unmount };
  }

  // 【補足】保存後に Config へ反映するのは「選んだ値」ではなく、全スコープをマージした実効値
  // （merged.tools.approvalMode）であることを検証する。他スコープの設定に隠されている場合でも、
  // 実際に有効になるモードを適用・通知する。
  it('applies the effective mode after saving a shadowed user choice', () => {
    const setApprovalMode = vi.fn();
    const config = {
      getApprovalMode: () => ApprovalMode.YOLO,
      isTrustedFolder: () => true,
      setApprovalMode,
    } as unknown as Config;
    const settings = {
      merged: { tools: { approvalMode: ApprovalMode.DEFAULT } },
      forScope: () => ({ settings: {} }),
      setValue: vi.fn(),
    } as unknown as LoadedSettings;
    const onApprovalModeChanged = vi.fn();

    render(
      <OpenTuiApprovalModeDialog
        config={config}
        settings={settings}
        onClose={vi.fn()}
        onApprovalModeChanged={onApprovalModeChanged}
      />,
    );
    press('return');

    expect(setApprovalMode.mock.calls).toEqual([[ApprovalMode.DEFAULT]]);
    expect(onApprovalModeChanged).toHaveBeenCalledWith(ApprovalMode.DEFAULT);
  });

  it('does not persist a privileged mode in an untrusted folder', () => {
    const { setValue, setApprovalMode } = renderUntrusted();
    press('return');

    expect(setValue).not.toHaveBeenCalled();
    expect(setApprovalMode).not.toHaveBeenCalled();
    expect(
      screen.queryByText(
        'Cannot enable privileged approval modes in an untrusted folder.',
      ),
    ).not.toBeNull();
  });

  it('windows the list to pay for the refusal it keeps on screen', () => {
    // The refusal is a margin row plus a text row inside the same frame. The
    // budget that ignores it hands those two rows to the list, so at region 13
    // the refusal lands on rows the list also paints.
    //
    // 日本語
    // 拒否メッセージは同じ枠の中の余白 1 行 + テキスト 1 行。それを無視した予算はその 2 行を一覧に渡してしまうので、
    // 領域 13 行では拒否メッセージが一覧の描く行と重なる。
    renderUntrusted(13);
    press('return');

    expect(
      screen.getByText(
        'Cannot enable privileged approval modes in an untrusted folder.',
      ),
    ).not.toBeNull();
    // One list row between the two scroll arrows is what 13 rows leave once
    // the refusal is paid for; five unarrowed rows is what it leaves if not.
    // 拒否メッセージの分を払うと 13 行で残るのは「2 つのスクロール矢印に挟まれた 1 行」。払わなければ矢印なしの 5 行になる。
    expect(screen.getByText('▲')).not.toBeNull();
    expect(screen.getByText('▼')).not.toBeNull();
    expect(queryRow('plan mode - ')).toBeNull();
    expect(queryRow('YOLO mode - ')).not.toBeNull();
  });

  it('refuses to commit a row a held arrow walked off the painted window', () => {
    // Region 13 paints one row, YOLO. A held ↓ hands its whole burst to the
    // handler that render registered, so the cursor wraps on to DEFAULT
    // while the screen still shows YOLO highlighted — Enter must not persist
    // the mode the user never saw selected.
    //
    // 日本語
    // 領域 13 行では 1 行（YOLO）だけが描かれる。押しっぱなしの ↓ は連続入力のすべてをそのレンダーで登録された
    // ハンドラーに渡すので、画面上はまだ YOLO がハイライトされたままなのに、カーソルは回り込んで DEFAULT へ進む。
    // ユーザーが選択状態を一度も見ていないモードを、Enter で保存してはならない。
    const { setValue, setApprovalMode } = renderUntrusted(13);
    press('return');
    burst(['down', 'down', 'return']);

    expect(setValue).not.toHaveBeenCalled();
    expect(setApprovalMode).not.toHaveBeenCalled();
  });

  it('caps the refusal charge at what the region can pay, and clips the paint to match', () => {
    // At 40 columns the refusal wraps to three text rows — four charged — but
    // region ten leaves the notices three rows after the chrome and the list
    // floor, so the budget pays three and the painted box is clipped to them.
    //
    // 日本語
    // 40 桁では拒否メッセージは 3 行に折り返す（計上は余白込みで 4 行）が、領域 10 行では枠周りと一覧の最低行数を
    // 引くと通知類には 3 行しか残らない。予算は 3 行を払い、描画する箱もその 3 行に切り詰める。
    mocks.state.width = 40;
    renderUntrusted(10);
    press('return');

    const refusal = screen.getByText(
      /Cannot enable privileged approval modes in an untrusted folder/,
    );
    expect(layoutOf(refusal.parentElement)).toMatchObject({
      marginTop: 1,
      height: 2,
      overflow: 'hidden',
    });
    expect(screen.queryAllByText(/^\d+\.$/)).toHaveLength(1);
  });

  it.each([
    // region rows, refusal margin rows — shed where the cap leaves the
    // refusal exactly one row
    // 各列: 領域の行数、拒否メッセージの余白行数（上限で 1 行ちょうどしか残らない場合は余白を省く）
    [9, 1],
    [7, 0],
  ])(
    'paints the refusal ahead of the warning at region %i',
    (height, marginTop) => {
      // The warning is advisory and the refusal is what explains a rejected
      // Enter, so the refusal is charged first and keeps one painted text
      // row: at these heights the warning used to take its three-row floor
      // first and leave the refusal charged a row it paints nothing with.
      //
      // 日本語
      // 警告は単なる注意で、拒否メッセージは Enter が拒否された理由を説明するものなので、拒否の方を先に計上し、
      // 描かれるテキスト行を 1 行確保する。以前はこれらの高さで警告が先に下限 3 行を取ってしまい、拒否メッセージは
      // 何も描けない 1 行だけを計上されていた。
      renderUntrusted(height, true);
      press('return');

      const refusal = screen.getByText(
        /Cannot enable privileged approval modes in an untrusted folder/,
      );
      expect(layoutOf(refusal.parentElement)).toMatchObject({
        marginTop,
        height: 1,
        overflow: 'hidden',
      });
      // The advisory warning is what shrinks to nothing.
      // 0 まで縮むのは注意喚起の警告の方。
      expect(screen.queryByText(/Workspace approval mode exists/)).toBeNull();
    },
  );

  it('carries the refusal in the title at region six, keeping the one mode row the region pays for', () => {
    // Region six leaves one row after the mandatory chrome, and that row is
    // the list floor's: charging the refusal it anyway overcommits the region
    // by a row, and the renderer takes the overdraw out of the mode row — the
    // measured frame was the refusal's glyphs painted over where the row
    // stood. The title row — the one row every region paints — carries the
    // refusal instead, and the list keeps its row.
    //
    // 日本語
    // 領域 6 行では必須の枠周りの後に 1 行残り、その行は一覧の最低行数のもの。それでも拒否メッセージを計上すると
    // 領域を 1 行超過し、レンダラーはその超過分をモード行から削る ― 実測した画面では、行のあった場所に
    // 拒否メッセージの文字が上書きされていた。そこで、どの領域でも必ず描かれるタイトル行に拒否メッセージを載せ、
    // 一覧は自分の 1 行を保つ。
    const { setValue } = renderUntrusted(6, true);
    press('return');

    expect(setValue).not.toHaveBeenCalled();
    const refusal = screen.getByText(
      /Cannot enable privileged approval modes in an untrusted folder/,
    );
    // The title channel: the refusal shares the title's own row rather than
    // a clipped notice box of its own.
    // タイトル経由の表示: 拒否メッセージは独自のクリップ箱ではなく、タイトルと同じ行に並ぶ。
    expect(refusal.parentElement?.textContent).toContain('> Approval Mode');
    // The list keeps the one row the region pays for after the chrome.
    // 一覧は、枠周りの後に領域が払える 1 行を保つ。
    expect(screen.queryAllByText(/^\d+\.$/)).toHaveLength(1);
  });

  it('carries the refusal in the title where the region cannot pay it a row', () => {
    // Region five leaves nothing after the mandatory chrome, so no notice row
    // can be charged; the title row is the one row every region paints, and
    // a rejected Enter still owes its reason there.
    //
    // 日本語
    // 領域 5 行では必須の枠周りの後に何も残らないので、通知用の行は計上できない。タイトル行はどの領域でも
    // 描かれる唯一の行であり、拒否された Enter の理由はそこに示す必要がある。
    const { setValue } = renderUntrusted(5);
    press('return');

    expect(setValue).not.toHaveBeenCalled();
    expect(
      screen.getByText(
        /Cannot enable privileged approval modes in an untrusted folder/,
      ),
    ).not.toBeNull();
  });

  it('still paints the refusal where the title alone fills a narrow row', () => {
    // Twenty-four columns leaves the title run's own sixteen: the subtitle's
    // leftover is zero, so a gate that renders the subtitle only into the
    // leftover silences the refusal outright — and a rejected Enter whose
    // reason paints nothing reads as a dead key. The title yields half the
    // row instead.
    //
    // 日本語
    // 24 桁ではタイトル部分が自分の 16 桁を使い切り、サブタイトルの残り幅は 0 になる。そのため「残り幅にだけ
    // サブタイトルを描く」条件では拒否メッセージがまったく出なくなる ― 理由が何も描かれない拒否された Enter は、
    // キーが壊れているように見えてしまう。代わりにタイトルが行の半分を譲る。
    mocks.state.width = 24;
    const { setValue } = renderUntrusted(5);
    press('return');

    expect(setValue).not.toHaveBeenCalled();
    const refusal = screen.getByText(/^Cannot/);
    // The subtitle abuts the title run with no gap of its own, and this
    // branch's clip budget is always strict — the run's trailing separator
    // space must be budgeted outside the clip, or the row paints as one
    // unreadable '> ApprovCannot …'.
    //
    // 日本語
    // サブタイトルは独自の隙間なしでタイトル部分に接し、この分岐のクリップ予算は常に厳密。そのため
    // タイトル末尾の区切り空白はクリップの外で予算化しなければならない。そうしないと、行が
    // '> ApprovCannot …' という読めない 1 続きの文字列になってしまう。
    const titleEl = refusal.parentElement!.firstElementChild!;
    expect(titleEl.textContent).toMatch(/ $/);
    expect(titleEl.nextElementSibling).toBe(refusal);
  });

  it('clears the refusal when the highlight moves to a mode the gate allows', () => {
    // The gate reads the mode, never the scope, so the highlight move is the
    // transition that invalidates the refusal: while it stayed up beside a
    // row the gate allows, its two charged rows kept the list windowed to one.
    //
    // 日本語
    // ゲートが見るのはモードだけでスコープは見ないので、ハイライトの移動こそが拒否メッセージを無効にする遷移。
    // ゲートが許可する行の横にメッセージが残り続けていた頃は、その計上 2 行のせいで一覧は 1 行の表示範囲のままだった。
    renderUntrusted(13);
    press('return');
    expect(
      screen.getByText(
        'Cannot enable privileged approval modes in an untrusted folder.',
      ),
    ).not.toBeNull();
    expect(screen.queryAllByText(/^\d+\.$/)).toHaveLength(1);

    press('up');

    expect(
      screen.queryByText(
        'Cannot enable privileged approval modes in an untrusted folder.',
      ),
    ).toBeNull();
    // The refusal's rows are no longer charged, so the window grows back —
    // it follows the highlight, so more than the single refused row shows.
    // 拒否メッセージの行はもう計上されないので、表示範囲は元に戻る ― 範囲はハイライトに追従するので、
    // 拒否された 1 行だけでなく複数行が表示される。
    expect(screen.queryAllByText(/^\d+\.$/).length).toBeGreaterThan(1);
  });

  it('pays for the refusal without overrunning a ten-row region', () => {
    // The refusal charges two rows at this width; a footer hint on top paints
    // eleven rows into a ten-row region, so the hint sheds and the list keeps
    // the two rows the region actually leaves.
    //
    // 日本語
    // この幅で拒否メッセージは 2 行を計上する。さらにフッターのヒントを載せると 10 行の領域に 11 行を描いてしまうので、
    // ヒントを削り、一覧は領域が実際に残す 2 行を保つ。
    renderUntrusted(10);
    press('return');

    expect(
      screen.getByText(
        'Cannot enable privileged approval modes in an untrusted folder.',
      ),
    ).not.toBeNull();
    expect(
      screen.queryByText('(Use Enter to select, Tab to configure scope)'),
    ).toBeNull();
    expect(screen.queryAllByText(/^\d+\.$/)).toHaveLength(2);
  });

  it('clears the refusal when the scope moves, and the list window grows back', () => {
    // The refusal's rows are charged to the list window, so a refusal that
    // stayed after the scope it refused against moved would keep the list
    // windowed behind a message that no longer describes anything.
    //
    // 日本語
    // 拒否メッセージの行は一覧の表示範囲から差し引かれる。そのため、拒否の対象だったスコープが変わった後も
    // メッセージが残っていると、もう何の説明にもなっていないメッセージのせいで一覧が狭いままになる。
    renderUntrusted(13);
    press('return');
    expect(
      screen.getByText(
        'Cannot enable privileged approval modes in an untrusted folder.',
      ),
    ).not.toBeNull();
    expect(queryRow('plan mode - ')).toBeNull();

    press('tab');
    press('down');
    press('return');

    expect(
      screen.queryByText(
        'Cannot enable privileged approval modes in an untrusted folder.',
      ),
    ).toBeNull();
    expect(queryRow('plan mode - ')).not.toBeNull();
    expect(queryRow('YOLO mode - ')).not.toBeNull();
  });
});

// 【補足】出力スタイル選択ダイアログ（/output-style）のテスト群。出力スタイルはシステムプロンプトに
// 追加される「応答の文体・方針」の指定（Concise＝簡潔、Explanatory＝解説付き など）。
// 一覧は非同期に読み込まれる（loadSessionOutputStyles は Promise を返す）ため、
// 各テストは waitFor で行が描かれるまで待ってから検証する。
describe('OpenTuiOutputStyleDialog', () => {
  beforeEach(() => {
    mocks.state.keyboardHandlers.length = 0;
    mocks.state.width = 100;
    mocks.loadSessionOutputStyles.mockReset();
    mocks.loadSessionOutputStyles.mockResolvedValue(BUILT_IN_OUTPUT_STYLES);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('charges the title the rows it wraps into at narrow widths', async () => {
    // At width 40 the title's subtitle wraps to three rows, so the chrome is
    // 7 + 4 = 11 and the region-14 window pays the catalog one row plus the
    // arrows. A flat one-row title charge would paint all six styles and grow
    // the unshrinkable frame four rows past the region.
    //
    // 日本語
    // 幅 40 ではタイトルのサブタイトルが 3 行に折り返すので、枠周りは 7 + 4 = 11 行。領域 14 行の表示範囲は
    // カタログに 1 行と矢印分を払う。タイトルを固定 1 行として計上すると 6 スタイルすべてを描いてしまい、
    // 縮まない枠が領域から 4 行はみ出す。
    mocks.state.width = 40;
    const harness = createHarness();
    render(
      <OpenTuiOutputStyleDialog
        config={harness.config}
        settings={harness.settings}
        onClose={vi.fn()}
        notify={vi.fn()}
        availableTerminalHeight={14}
      />,
    );

    await waitFor(() => expect(queryRow('default — ')).not.toBeNull());
    expect(queryRow('Concise — ')).toBeNull();
  });

  it('bounds the title charge the same way at a thirty-column terminal', async () => {
    // The subtitle-remainder charge wedged /output-style the same way:
    // fifteen chrome rows against a fourteen-row region paid the catalog no
    // row at all.
    //
    // 日本語
    // 「サブタイトルの残り」で計上する方式は、/output-style を同じように行き詰まらせていた:
    // 14 行の領域に対して枠周りが 15 行となり、カタログには 1 行も払われなかった。
    mocks.state.width = 30;
    const harness = createHarness();
    render(
      <OpenTuiOutputStyleDialog
        config={harness.config}
        settings={harness.settings}
        onClose={vi.fn()}
        notify={vi.fn()}
        availableTerminalHeight={14}
      />,
    );

    await waitFor(() => expect(queryRow('default — ')).not.toBeNull());
    expect(queryRow('Concise — ')).not.toBeNull();
  });

  it('pays both catalog rows a twelve-row region fits at full width', async () => {
    // At width 100 the title needs its margin row only and the footer hint
    // fits one row, so the true chrome is 4 + 2 + 2 = 8 and region twelve
    // pays four rows — two catalog rows behind the arrows. A flat charge
    // one row higher (the title's margin counted twice) grants one row and
    // clips a catalog entry the region could pay for.
    //
    // 日本語
    // 幅 100 ではタイトルは余白行だけ必要で、フッターのヒントも 1 行に収まるので、実際の枠周りは
    // 4 + 2 + 2 = 8 行。領域 12 行は 4 行を払い、矢印の間にカタログ 2 行が入る。1 行多い固定値
    // （タイトルの余白を二重に数える）で計上すると 1 行しか与えず、領域が払えるはずの項目を切ってしまう。
    mocks.state.width = 100;
    const harness = createHarness();
    render(
      <OpenTuiOutputStyleDialog
        config={harness.config}
        settings={harness.settings}
        onClose={vi.fn()}
        notify={vi.fn()}
        availableTerminalHeight={12}
      />,
    );

    await waitFor(() => expect(queryRow('default — ')).not.toBeNull());
    expect(queryRow('Concise — ')).not.toBeNull();
    expect(queryRow('Proactive — ')).toBeNull();
  });

  it('clips ten-row catalog labels to the columns a two-digit number column leaves', async () => {
    // DialogSelect sizes the number box from the full list's length, so a
    // ten-row catalog spends six columns on row chrome, not five. Clipped one
    // column wider, @opentui's word wrap puts the tail on a second physical
    // row the budget never paid for — measured on the real renderer at
    // 100x24: rows overpainted while digit key 5 still committed one.
    //
    // 日本語
    // DialogSelect は番号の箱の幅を一覧全体の件数から決めるので、10 件のカタログでは行の装飾に 5 桁ではなく 6 桁を使う。
    // 1 桁広く切り詰めると @opentui の単語折り返しが末尾を 2 行目へ送り、予算が払っていない物理行ができる ―
    // 実レンダラーの 100x24 で実測: 行が重なって描かれ、それでも数字キー 5 で行を確定できてしまった。
    const customs: OutputStyleDefinition[] = [
      'Alpha',
      'Bravo',
      'Charlie',
      'Delta',
      'Echo',
    ].map((name) => ({
      name,
      description: `A ${name} style with a description long enough to need truncation at sixty columns`,
      source: 'user',
      prompt: 'Behave accordingly.',
      keepCodingInstructions: false,
    }));
    mocks.loadSessionOutputStyles.mockResolvedValue([
      ...BUILT_IN_OUTPUT_STYLES,
      ...customs,
    ]);
    mocks.state.width = 60;
    const harness = createHarness();
    render(
      <OpenTuiOutputStyleDialog
        config={harness.config}
        settings={harness.settings}
        onClose={vi.fn()}
        notify={vi.fn()}
      />,
    );

    await waitFor(() => expect(queryRow('Alpha — ')).not.toBeNull());
    // Ten rows at width 60: content width 52 minus indicator (2) and the
    // two-digit number box (4) leaves each label 46 columns.
    // 幅 60 で 10 行: 内容幅 52 から記号（2）と 2 桁番号の箱（4）を引くと、各ラベルは 46 桁。
    for (const name of [
      'default',
      'Concise',
      'Proactive',
      'Explanatory',
      'Learning',
      'Alpha',
      'Bravo',
      'Charlie',
      'Delta',
      'Echo',
    ]) {
      expect(getCachedStringWidth(labelText(`${name} — `))).toBeLessThanOrEqual(
        46,
      );
    }
  });

  it('lists a custom style and pre-selects the active one', async () => {
    // Startup style resolution is renderer-independent, so a custom style can
    // be live here. A list of built-ins alone leaves it unfound, and the
    // `-1 -> 0` clamp then highlights `default` -- one Enter persists that
    // over the user's own setting.
    //
    // 日本語
    // 起動時のスタイル解決はレンダラーに依存しないので、ここではカスタムスタイルが有効になっていることがある。
    // 組み込みスタイルだけの一覧では見つからず、`-1 -> 0` の補正で `default` がハイライトされる ―
    // そのまま Enter 1 回でユーザー自身の設定を default で上書きしてしまう。
    const custom: OutputStyleDefinition = {
      name: 'Reviewer',
      description: 'Reviews without editing',
      source: 'user',
      prompt: 'Review only.',
      keepCodingInstructions: false,
    };
    mocks.loadSessionOutputStyles.mockResolvedValue([
      ...BUILT_IN_OUTPUT_STYLES,
      custom,
    ]);
    const harness = createHarness({ current: custom });
    render(
      <OpenTuiOutputStyleDialog
        config={harness.config}
        settings={harness.settings}
        onClose={vi.fn()}
        notify={vi.fn()}
      />,
    );

    await waitFor(() => expect(isSelected('Reviewer — ')).toBe(true));
    // Labelled with its source, as the ink picker does.
    // ink のピッカーと同じく、取得元（source）を付けて表示する。
    expect(rowText('Reviewer — ')).toContain('(user)');
    expect(isSelected('default — ')).toBe(false);
  });

  it('labels a project style with its own source and leaves built-ins unlabelled', async () => {
    // The row's source is the picker's only trust-relevant provenance: a
    // prompt read from the workspace must not read as the user's own.
    //
    // 日本語
    // 行の取得元表示は、ピッカーにおける信頼性判断に関わる唯一の出所情報: ワークスペース（リポジトリ）から
    // 読み込んだプロンプトを、ユーザー自身のものと見間違えさせてはならない。
    const project: OutputStyleDefinition = {
      name: 'TeamVoice',
      description: 'Team style from the workspace',
      source: 'project',
      prompt: 'Speak for the team.',
      keepCodingInstructions: true,
    };
    mocks.loadSessionOutputStyles.mockResolvedValue([
      ...BUILT_IN_OUTPUT_STYLES,
      project,
    ]);
    const harness = createHarness();
    render(
      <OpenTuiOutputStyleDialog
        config={harness.config}
        settings={harness.settings}
        onClose={vi.fn()}
        notify={vi.fn()}
      />,
    );

    await waitFor(() => expect(queryRow('TeamVoice — ')).not.toBeNull());
    expect(rowText('TeamVoice — ')).toContain('(project)');
    expect(rowText('Concise — ')).not.toContain('(');
  });

  // 【補足】システムプロンプトが丸ごと上書きされている（systemPrompt 設定あり）場合でも、設定済みの
  // スタイル（Concise）が選択状態で表示され、Enter で 1) Config へ適用 2) システム指示の再生成
  // 3) User 設定へ保存（書き込み失敗時は例外） 4) 閉じて通知、が行われることを検証する。
  it('keeps the configured style selected while a system prompt override is active', async () => {
    const harness = createHarness({
      current: CONCISE,
      systemPrompt: 'Replace the base prompt.',
    });
    const onClose = vi.fn();
    const notify = vi.fn();
    render(
      <OpenTuiOutputStyleDialog
        config={harness.config}
        settings={harness.settings}
        onClose={onClose}
        notify={notify}
      />,
    );

    await waitFor(() => expect(isSelected('Concise — ')).toBe(true));
    press('return');

    await waitFor(() =>
      expect(harness.setOutputStyle).toHaveBeenCalledWith(CONCISE),
    );
    expect(harness.refreshSystemInstruction).toHaveBeenCalledTimes(1);
    expect(harness.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'general.outputStyle',
      'Concise',
      undefined,
      { throwOnWriteFailure: true },
    );
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(
      expect.stringContaining('Output style set to Concise'),
    );
  });

  it('moves from default to Concise and applies it on Enter', async () => {
    const harness = createHarness();
    render(
      <OpenTuiOutputStyleDialog
        config={harness.config}
        settings={harness.settings}
        onClose={vi.fn()}
        notify={vi.fn()}
      />,
    );

    await waitFor(() => expect(queryRow('Concise — ')).not.toBeNull());
    press('down');
    press('return');

    await waitFor(() =>
      expect(harness.setOutputStyle).toHaveBeenCalledWith(CONCISE),
    );
  });

  // 【補足】環境変数 QWEN_SYSTEM_MD（システムプロンプトを外部ファイルで丸ごと置き換える）が有効な場合、
  // スタイルは保存・適用されるが今のセッションでは効果が無い旨を通知することを検証する。
  // vi.stubEnv で設定した環境変数は afterEach の vi.unstubAllEnvs() で元に戻る。
  it('keeps and applies the configured style while QWEN_SYSTEM_MD is active', async () => {
    vi.stubEnv('QWEN_SYSTEM_MD', '/tmp/replacement-system.md');
    const harness = createHarness({ current: CONCISE });
    const notify = vi.fn();
    render(
      <OpenTuiOutputStyleDialog
        config={harness.config}
        settings={harness.settings}
        onClose={vi.fn()}
        notify={notify}
      />,
    );

    await waitFor(() => expect(isSelected('Concise — ')).toBe(true));
    press('return');

    await waitFor(() =>
      expect(harness.setOutputStyle).toHaveBeenCalledWith(CONCISE),
    );
    expect(harness.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'general.outputStyle',
      'Concise',
      undefined,
      { throwOnWriteFailure: true },
    );
    expect(notify).toHaveBeenCalledWith(
      expect.stringContaining('saved but has no effect in this session'),
    );
  });

  // 【補足】default を選ぶとスタイル解除（setOutputStyle(undefined)）になり、設定には 'default' が保存される。
  it('clears the configured style only after default is selected', async () => {
    const harness = createHarness({ current: CONCISE });
    render(
      <OpenTuiOutputStyleDialog
        config={harness.config}
        settings={harness.settings}
        onClose={vi.fn()}
        notify={vi.fn()}
      />,
    );

    // Wait for the selection marker, not just the row: the catalog text
    // renders with the mount-time selection (index 0) and the pre-selection
    // of the active style lands in a later commit. Pressing keys on text
    // presence alone can interleave as up-then-derive-then-return, which
    // picks Concise instead of default.
    //
    // 日本語
    // 行の出現だけでなく選択記号を待つこと: カタログの文字列はマウント時の選択（index 0）で描かれ、
    // 有効なスタイルの事前選択は後のコミットで反映される。文字列の出現だけを見てキーを押すと、
    // 「↑ → 選択の再計算 → Enter」の順に割り込まれ、default ではなく Concise を選んでしまうことがある。
    await waitFor(() => expect(isSelected('Concise — ')).toBe(true));
    press('up');
    press('return');

    await waitFor(() =>
      expect(harness.setOutputStyle).toHaveBeenCalledWith(undefined),
    );
    expect(harness.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'general.outputStyle',
      'default',
      undefined,
      { throwOnWriteFailure: true },
    );
  });

  it('closes on Esc without changing or persisting the style', async () => {
    const harness = createHarness({ current: CONCISE });
    const onClose = vi.fn();
    render(
      <OpenTuiOutputStyleDialog
        config={harness.config}
        settings={harness.settings}
        onClose={onClose}
        notify={vi.fn()}
      />,
    );

    press('escape');

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(harness.setOutputStyle).not.toHaveBeenCalled();
    expect(harness.setValue).not.toHaveBeenCalled();
  });

  // 【補足】カタログ読み込み中（Promise 未解決）は「Loading output styles…」だけを出し、Enter しても何も確定しないこと、
  // そして読み込み完了後は有効なスタイルが選択状態になるだけで勝手に適用されないことを検証する。
  // releaseLoad は外から Promise を解決するための関数で、読み込み完了のタイミングをテストが制御する。
  it('does not offer selectable rows before the catalog is ready', async () => {
    const custom: OutputStyleDefinition = {
      name: 'Reviewer',
      description: 'Reviews without editing',
      source: 'user',
      prompt: 'Review only.',
      keepCodingInstructions: false,
    };
    let releaseLoad: (() => void) | undefined;
    mocks.loadSessionOutputStyles.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseLoad = () => resolve([...BUILT_IN_OUTPUT_STYLES, custom]);
        }),
    );
    const harness = createHarness({ current: custom });
    render(
      <OpenTuiOutputStyleDialog
        config={harness.config}
        settings={harness.settings}
        onClose={vi.fn()}
        notify={vi.fn()}
      />,
    );

    expect(screen.queryByText('Loading output styles…')).not.toBeNull();
    expect(screen.queryByText(/default — /)).toBeNull();
    // The list is mounted but empty, so Enter has no row to commit.
    // 一覧はマウント済みだが空なので、Enter で確定できる行は無い。
    press('return');
    expect(harness.setOutputStyle).not.toHaveBeenCalled();

    await act(async () => {
      releaseLoad?.();
      await Promise.resolve();
    });

    await waitFor(() => expect(isSelected('Reviewer — ')).toBe(true));
    expect(harness.setOutputStyle).not.toHaveBeenCalled();
    expect(harness.setValue).not.toHaveBeenCalled();
  });

  // 【補足】カタログの読み込みが失敗（権限エラー EACCES など）したら、ダイアログを閉じてエラー通知する。
  it('closes and notifies when the catalog cannot be read', async () => {
    mocks.loadSessionOutputStyles.mockRejectedValue(new Error('EACCES'));
    const harness = createHarness();
    const onClose = vi.fn();
    const notify = vi.fn();
    render(
      <OpenTuiOutputStyleDialog
        config={harness.config}
        settings={harness.settings}
        onClose={onClose}
        notify={notify}
      />,
    );

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(notify).toHaveBeenCalledWith(
      expect.stringContaining('EACCES'),
      'error',
    );
    expect(screen.queryByText(/default — /)).toBeNull();
    expect(harness.setOutputStyle).not.toHaveBeenCalled();
    expect(harness.setValue).not.toHaveBeenCalled();
  });

  // 【補足】設定ファイルへの保存に失敗したら、エラー（原因と設定キー名）を通知し、Config への適用や
  // システム指示の再生成は行わない（保存と実行時状態が食い違わないよう、保存を先に行っている）。
  it('notifies when persistence fails', async () => {
    const setValue = vi.fn(() => {
      throw new Error('disk full');
    });
    const harness = createHarness({ current: CONCISE, setValue });
    const notify = vi.fn();
    render(
      <OpenTuiOutputStyleDialog
        config={harness.config}
        settings={harness.settings}
        onClose={vi.fn()}
        notify={notify}
      />,
    );

    await waitFor(() => expect(queryRow('Concise — ')).not.toBeNull());
    press('return');

    await waitFor(() =>
      expect(notify).toHaveBeenCalledWith(
        expect.stringContaining('disk full'),
        'error',
      ),
    );
    expect(notify).toHaveBeenCalledWith(
      expect.stringContaining('general.outputStyle'),
      'error',
    );
    expect(harness.setOutputStyle).not.toHaveBeenCalled();
    expect(harness.refreshSystemInstruction).not.toHaveBeenCalled();
  });

  it('keeps the navigated row when the shell re-renders with new callbacks', async () => {
    // The mount site passes `onClose`/`notify` as fresh inline closures on
    // every shell render. If the catalog effect depended on them, the reload
    // would land a new style array and re-derive the selection -- Enter would
    // then apply the previously active style instead of the navigated row.
    //
    // 日本語
    // マウント箇所はシェルが描画するたびに `onClose`/`notify` を新しいインラインクロージャーとして渡す。
    // カタログ読み込みの effect がそれらに依存していると、再読み込みで新しいスタイル配列が入り選択が
    // 再計算される ― すると Enter は、移動した先の行ではなく以前有効だったスタイルを適用してしまう。
    // 【補足】React の useEffect は依存配列の値が変わる（関数は毎回別オブジェクト）たびに再実行される。
    mocks.loadSessionOutputStyles.mockImplementation(async () => [
      ...BUILT_IN_OUTPUT_STYLES,
    ]);
    const harness = createHarness();
    const view = render(
      <OpenTuiOutputStyleDialog
        config={harness.config}
        settings={harness.settings}
        onClose={vi.fn()}
        notify={vi.fn()}
      />,
    );

    await waitFor(() => expect(queryRow('Concise — ')).not.toBeNull());
    press('down');
    expect(isSelected('Concise — ')).toBe(true);

    await act(async () => {
      view.rerender(
        <OpenTuiOutputStyleDialog
          config={harness.config}
          settings={harness.settings}
          onClose={vi.fn()}
          notify={vi.fn()}
        />,
      );
      // Let a reload, were one started, resolve and re-derive the selection.
      // もし再読み込みが始まっていたら、それが解決して選択を再計算するまで待つ（setTimeout 0 で 1 tick 進める）。
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(mocks.loadSessionOutputStyles).toHaveBeenCalledTimes(1);
    expect(isSelected('Concise — ')).toBe(true);
    press('return');
    await waitFor(() =>
      expect(harness.setOutputStyle).toHaveBeenCalledWith(CONCISE),
    );
  });

  it('lists the active style the reloaded catalog no longer carries', async () => {
    // The catalog is re-read on every open and skips a file it cannot parse,
    // so the live style can be missing from it. Snapping to index 0 would mark
    // `default` as active and one Enter would persist that over the setting.
    //
    // 日本語
    // カタログは開くたびに読み直され、解析できないファイルは飛ばされるので、現在有効なスタイルが含まれないことがある。
    // index 0 に合わせると `default` を有効と表示してしまい、Enter 1 回で設定を default に上書きしてしまう。
    // 【補足】そのため、カタログに無い有効スタイルも一覧に追加して選択状態にする。
    const custom: OutputStyleDefinition = {
      name: 'Reviewer',
      description: 'Reviews without editing',
      source: 'user',
      prompt: 'Review only.',
      keepCodingInstructions: false,
    };
    mocks.loadSessionOutputStyles.mockResolvedValue([
      ...BUILT_IN_OUTPUT_STYLES,
    ]);
    const harness = createHarness({ current: custom });
    render(
      <OpenTuiOutputStyleDialog
        config={harness.config}
        settings={harness.settings}
        onClose={vi.fn()}
        notify={vi.fn()}
      />,
    );

    await waitFor(() => expect(isSelected('Reviewer — ')).toBe(true));
    expect(isSelected('default — ')).toBe(false);

    press('return');
    await waitFor(() =>
      expect(harness.setOutputStyle).toHaveBeenCalledWith(custom),
    );
    expect(harness.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'general.outputStyle',
      'Reviewer',
      undefined,
      { throwOnWriteFailure: true },
    );
  });

  it('does not duplicate a catalog entry that differs only in case', async () => {
    // The catalog dedupes and looks styles up case-insensitively, so an
    // exact-equality membership test would append a second row here.
    // カタログは大文字小文字を区別せずに重複排除・検索するので、完全一致で含まれるか判定すると
    // ここで 2 行目（'Reviewer'）を追加してしまう。
    const listed: OutputStyleDefinition = {
      name: 'reviewer',
      description: 'Reviews without editing',
      source: 'user',
      prompt: 'Review only.',
      keepCodingInstructions: false,
    };
    mocks.loadSessionOutputStyles.mockResolvedValue([
      ...BUILT_IN_OUTPUT_STYLES,
      listed,
    ]);
    const harness = createHarness({ current: { ...listed, name: 'Reviewer' } });
    render(
      <OpenTuiOutputStyleDialog
        config={harness.config}
        settings={harness.settings}
        onClose={vi.fn()}
        notify={vi.fn()}
      />,
    );

    await waitFor(() => expect(isSelected('reviewer — ')).toBe(true));
    expect(
      screen.getAllByText((content) => content.startsWith('reviewer — ')),
    ).toHaveLength(1);
    expect(queryRow('Reviewer — ')).toBeNull();
  });
});

// 【補足】推論努力度ダイアログ（/effort）のテスト群。推論努力度（reasoning effort）は、モデルが回答前に
// どれだけ「考える」かの段階（low / medium / high / xhigh / max など）。選べる段階はモデルの能力情報
// （capabilities.reasoning）で決まる。ここでは high と max だけを持つモデルを想定する。
describe('OpenTuiEffortDialog', () => {
  const capability = {
    thinking: true,
    efforts: ['high', 'max'],
    defaultEffort: 'high',
    disableField: 'thinking',
  } as const;

  beforeEach(() => {
    mocks.state.keyboardHandlers.length = 0;
    mocks.state.width = 100;
  });

  // 【補足】推論努力度ダイアログを描画するヘルパー。偽の Config は適用済みの段階を変数で保持し、
  // getResolvedModelConfig() で上の capability を返す。
  function renderEffortDialog(
    reasoningEffort: string | undefined,
    availableTerminalHeight?: number,
  ) {
    const setValue = vi.fn();
    const notify = vi.fn();
    let applied = reasoningEffort;
    const setReasoningEffort = vi.fn((tier: string) => {
      applied = tier;
    });
    const config = {
      getModel: () => 'deepseek-v4-pro',
      getAuthType: () => 'openai',
      getModelPreferenceKey: () => undefined,
      getReasoningEffort: () => applied,
      setReasoningEffort,
      getResolvedModelConfig: () => ({
        capabilities: { reasoning: capability },
      }),
    } as unknown as Config;
    const settings = {
      isTrusted: true,
      user: { settings: {} },
      workspace: { settings: { general: {} } },
      merged: {},
      setValue,
    } as unknown as LoadedSettings;
    render(
      <OpenTuiEffortDialog
        config={config}
        settings={settings}
        onClose={vi.fn()}
        notify={notify}
        availableTerminalHeight={availableTerminalHeight}
      />,
    );
    return { setValue, setReasoningEffort, notify };
  }

  it('lists only the tiers the resolved model exposes, with ink labels', () => {
    renderEffortDialog(undefined);

    expect(queryRow('low — ')).toBeNull();
    expect(queryRow('medium — ')).toBeNull();
    expect(queryRow('xhigh — ')).toBeNull();
    expect(rowText('high — ')).toBe(
      '›1.high — Default — strong reasoning for hard tasks.',
    );
    // No tier is configured, so the picker says so rather than implying that
    // the highlighted row is live.
    // 段階が何も設定されていないので、ハイライト行が有効であるかのように見せず、その旨を明示する。
    expect(
      screen.getByText(
        'No effort configured — using the model/provider default.',
      ),
    ).not.toBeNull();
  });

  it('reports a configured tier the resolved model does not expose', () => {
    // A global `model.reasoningEffort` carried over from another model reaches
    // the picker; the `-1 -> 0` clamp must not pass it off as the selection.
    // 別のモデルから引き継がれたグローバルな `model.reasoningEffort` がピッカーに届くことがある。
    // `-1 -> 0` の補正で、それが選択されているかのように見せてはならない。
    renderEffortDialog('xhigh');

    expect(
      screen.getByText(/xhigh is not available for this model/),
    ).not.toBeNull();
    // ink clamps to the first row and lets that dim line carry the truth.
    // ink は先頭行に合わせ、実際の状態は薄い文字の行（「xhigh は使えない」）で伝える。
    expect(isSelected('high — ')).toBe(true);
  });

  it('wraps from the last tier to the first and persists the reached row', () => {
    const harness = renderEffortDialog('max');

    expect(isSelected('max — ')).toBe(true);
    press('down');
    expect(isSelected('high — ')).toBe(true);
    press('return');

    expect(harness.setReasoningEffort).toHaveBeenCalledWith('high');
    expect(harness.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'model.reasoningEffort',
      'high',
    );
  });

  it('reports the applied tier with ink effort-hook message', () => {
    const harness = renderEffortDialog('max');
    press('down');
    press('return');

    expect(harness.notify).toHaveBeenCalledTimes(1);
    expect(harness.notify).toHaveBeenCalledWith(
      'Reasoning effort: high (requested; the effective tier depends on the active provider/model).',
    );
  });

  it('shows the whole subtitle over as many rows as it needs, like ink', () => {
    // ink's EffortDialog renders the title run as a plain bold Text with no
    // wrap="truncate" — only ApprovalModeDialog truncates — so the
    // clamped-per-model caveat reaches a narrow terminal whole instead of
    // clipping to '(applied acr…' or dropping out entirely below it.
    //
    // 日本語
    // ink の EffortDialog はタイトル部分を wrap="truncate" なしの普通の太字 Text で描く（切り詰めるのは
    // ApprovalModeDialog だけ）。そのため「モデルごとに制限される」という但し書きは、狭い端末でも
    // '(applied acr…' のように切られたり消えたりせず、全文が表示される。
    mocks.state.width = 40;
    renderEffortDialog(undefined);

    expect(
      screen.getByText('(for the current model, within provider limits)'),
    ).not.toBeNull();
  });

  it('bounds the title charge at the width the two runs shrink into', () => {
    // At a thirty-column terminal the title run and its subtitle overflow
    // the row together and the renderer shrinks both; charging the subtitle
    // the one-column remainder instead counted seventeen title rows, the
    // chrome outgrew a twenty-row region, the window paid zero rows and
    // Enter committed nothing.
    //
    // 日本語
    // 30 桁の端末ではタイトル部分とサブタイトルが合わせて行からあふれ、レンダラーは両方を縮める。
    // サブタイトルに 1 桁の残り幅で計上していた頃はタイトルを 17 行と数え、枠周りが 20 行の領域を超え、
    // 表示範囲は 0 行になり、Enter は何も確定しなかった。
    mocks.state.width = 30;
    const harness = renderEffortDialog(undefined, 20);

    expect(queryRow('high — ')).not.toBeNull();
    press('return');
    expect(harness.setReasoningEffort).toHaveBeenCalledWith('high');
  });
});

// 【補足】設定ダイアログ（/settings）の行予算テスト群。設定ダイアログはタブバー・検索ボックス・
// 設定一覧・説明文・フッターから成り、各項目の Enter で真偽値の切り替えや値の編集を行い、
// 選択中スコープ（User/Workspace）の設定ファイルへ書き込む。ここでも「描かれていない行は
// キー操作で変更できない」ことと、それでも検索やタブ移動の経路は失わないことを確認する。
describe('OpenTuiSettingsDialog region budget', () => {
  beforeEach(() => {
    mocks.state.keyboardHandlers.length = 0;
    mocks.state.width = 100;
  });

  it('windows the settings list to the region the mount hands it', () => {
    // The mount forwards the popup region's row budget, but the dialog read
    // no height and always asked for eight rows: inside the fixed-height
    // region the unsized frame is squeezed, and on a 24-row terminal three
    // rows overpainted into illegibility while Enter kept committing the row
    // under the cursor. The list windows to the region like ink's
    // SettingsDialog does.
    //
    // 日本語
    // マウント箇所はポップアップ領域の行予算を渡していたが、ダイアログは高さを読まずに常に 8 行を要求していた。
    // 固定高さの領域の中でサイズ未指定の枠は押し潰され、24 行の端末では 3 行が重なって読めなくなる一方、
    // Enter はカーソル下の行を確定し続けた。一覧は ink の SettingsDialog と同様に領域に合わせて表示範囲を決める。
    const items = buildSettingsListItems();
    expect(items.length).toBeGreaterThan(SETTINGS_LIST_MAX_ITEMS);
    const settings = {
      isTrusted: true,
      merged: {},
      forScope: () => ({ settings: {} }),
      setValue: vi.fn(),
    } as unknown as LoadedSettings;
    render(
      <OpenTuiSettingsDialog
        settings={settings}
        onSelect={vi.fn()}
        availableTerminalHeight={19}
      />,
    );

    // Region 19 minus the dialog's chrome (frame 4, tab bar and spacer 2,
    // search box and spacer 4, scroll arrows 2, description 2, footer hint 2)
    // leaves the list three rows: the first three settings paint, the fourth
    // does not, and the row under the cursor is on screen.
    //
    // 日本語
    // 領域 19 行からダイアログの枠周り（外枠 4、タブバーと空行 2、検索ボックスと空行 4、スクロール矢印 2、
    // 説明文 2、フッターのヒント 2）を引くと一覧に 3 行残る: 先頭 3 項目が描かれ、4 項目目は描かれず、
    // カーソル下の行は画面内にある。
    expect(screen.getByText(items[0]!.label)).not.toBeNull();
    expect(screen.getByText(items[1]!.label)).not.toBeNull();
    expect(screen.getByText(items[2]!.label)).not.toBeNull();
    expect(screen.queryByText(items[3]!.label)).toBeNull();
  });

  it('re-clamps the window when the region shrinks under the highlight', () => {
    // Walking the highlight to the last painted row at region 25, then
    // shrinking the region to 19, left the window at [0,3) while the
    // highlight sat on row eight — invisible, yet Enter still committed it.
    // The window re-follows the highlight, the way useDialogSelect's
    // scroll-follow effect does.
    //
    // 日本語
    // 領域 25 行でハイライトを描かれた最後の行まで進め、その後領域を 19 行に縮めると、表示範囲は [0,3) のまま
    // ハイライトは 8 行目にあった ― 見えないのに Enter で確定できてしまった。useDialogSelect の
    // スクロール追従 effect と同様に、表示範囲がハイライトを追い直すようにした。
    const items = buildSettingsListItems();
    const settings = {
      isTrusted: true,
      merged: {},
      forScope: () => ({ settings: {} }),
      setValue: vi.fn(),
    } as unknown as LoadedSettings;
    const onSelect = vi.fn();
    const { rerender } = render(
      <OpenTuiSettingsDialog
        settings={settings}
        onSelect={onSelect}
        availableTerminalHeight={25}
      />,
    );
    for (let i = 0; i < 7; i++) press('down');
    const highlighted = items[7]!;
    expect(screen.getByText(highlighted.label)).not.toBeNull();

    rerender(
      <OpenTuiSettingsDialog
        settings={settings}
        onSelect={onSelect}
        availableTerminalHeight={19}
      />,
    );

    // The highlighted row is still painted, and Enter still targets it.
    // ハイライト行は描かれたままで、Enter もその行を対象にする。
    expect(screen.getByText(highlighted.label)).not.toBeNull();
    press('return');
    expect(onSelect).toHaveBeenCalledWith(highlighted.key, SettingScope.User);
  });

  it('paints no list row the region cannot pay for, and Enter commits nothing', () => {
    // Region thirteen leaves the list nothing once the chrome is paid: the
    // first row would land past the region, so no row may paint — and the
    // hand-rolled key handler must not keep committing the row under the
    // cursor, which is a write the user was never shown.
    //
    // 日本語
    // 領域 13 行では枠周りを払うと一覧に何も残らない: 最初の行でも領域の外に出てしまうので、どの行も描いてはならない ―
    // そして独自実装のキーハンドラーがカーソル下の行を確定し続けてはならない。それはユーザーに見せていない書き込みになる。
    const items = buildSettingsListItems();
    const setValue = vi.fn();
    const settings = {
      isTrusted: true,
      merged: {},
      forScope: () => ({ settings: {} }),
      setValue,
    } as unknown as LoadedSettings;
    const onSelect = vi.fn();
    render(
      <OpenTuiSettingsDialog
        settings={settings}
        onSelect={onSelect}
        availableTerminalHeight={13}
      />,
    );
    expect(screen.queryByText(items[0]!.label)).toBeNull();

    press('down');
    press('return');

    expect(setValue).not.toHaveBeenCalled();
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('budgets the Tab step from the region, so a zero-row window cannot retarget the scope', () => {
    // The scope step's chrome leaves region seven no row to paint: an
    // unbudgeted list still highlights Workspace on one invisible down, and
    // the highlight alone is what every later write persists to.
    //
    // 日本語
    // スコープ画面の枠周りを引くと、領域 7 行には描ける行が残らない。予算を考慮しない一覧では、見えない ↓ 1 回で
    // Workspace がハイライトされ、以後のすべての書き込みはそのハイライトだけを根拠に保存先が決まってしまう。
    const setValue = vi.fn();
    const settings = {
      isTrusted: true,
      merged: {},
      forScope: () => ({ settings: {} }),
      setValue,
    } as unknown as LoadedSettings;
    const { rerender } = render(
      <OpenTuiSettingsDialog
        settings={settings}
        onSelect={vi.fn()}
        availableTerminalHeight={7}
      />,
    );
    press('tab'); // → scope step （スコープ選択画面へ）
    press('down'); // zero-row window: nothing painted, nothing adopted （0 行の表示範囲: 何も描かれず、何も採用されない）

    rerender(
      <OpenTuiSettingsDialog
        settings={settings}
        onSelect={vi.fn()}
        availableTerminalHeight={20}
      />,
    );
    press('tab'); // → back to the settings list （設定一覧へ戻る）
    press('down'); // tools.codeModeOnly — a boolean （真偽値の設定項目）
    press('return');

    expect(setValue).toHaveBeenCalledTimes(1);
    expect(setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'tools.codeModeOnly',
      true,
    );
  });

  it('charges the scope step its footer hint, so region ten paints no scope row', () => {
    // The scope step paints the footer hint unconditionally, so its chrome is
    // ten rows, not eight: at region ten the window is zero rows — not the
    // two an eight-row charge grants — and a down there cannot move the
    // highlight onto an unpainted row whose onHighlight alone would retarget
    // every later write to Workspace.
    //
    // 日本語
    // スコープ画面はフッターのヒントを無条件に描くので、枠周りは 8 行ではなく 10 行。領域 10 行では表示範囲は
    // 0 行（8 行で計上した場合の 2 行ではない）で、そこでの ↓ は、描かれていない行へハイライトを動かせない ―
    // 動かせば onHighlight だけで以後の書き込み先がすべて Workspace に変わってしまう。
    const setValue = vi.fn();
    const settings = {
      isTrusted: true,
      merged: {},
      forScope: () => ({ settings: {} }),
      setValue,
    } as unknown as LoadedSettings;
    const { rerender } = render(
      <OpenTuiSettingsDialog
        settings={settings}
        onSelect={vi.fn()}
        availableTerminalHeight={10}
      />,
    );
    press('tab'); // → scope step （スコープ選択画面へ）

    expect(screen.queryByText('User Settings')).toBeNull();
    expect(screen.queryByText('Workspace Settings')).toBeNull();
    press('down'); // zero-row window: nothing painted, nothing adopted （0 行の表示範囲: 何も描かれず、何も採用されない）

    rerender(
      <OpenTuiSettingsDialog
        settings={settings}
        onSelect={vi.fn()}
        availableTerminalHeight={20}
      />,
    );
    press('tab'); // → back to the settings list （設定一覧へ戻る）
    press('down'); // tools.codeModeOnly — a boolean （真偽値の設定項目）
    press('return');

    expect(setValue).toHaveBeenCalledTimes(1);
    expect(setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'tools.codeModeOnly',
      true,
    );
  });

  it('lays the search box out as the one text row the chrome budget counts', () => {
    // The budget charges the bordered search box three rows; its two text
    // children lay out as a column by default, making it four — one row more
    // than the region was charged, which a resize then lands on a list row.
    //
    // 日本語
    // 予算は枠付きの検索ボックスを 3 行として計上する。その 2 つのテキスト子要素は既定では縦（column）に並ぶので
    // 4 行になってしまう ― 計上より 1 行多く、リサイズ時にその 1 行が一覧の行に重なる。
    // 【補足】そのため検索ボックスは flexDirection="row" で 1 行のテキスト行として並べる。
    const settings = {
      isTrusted: true,
      merged: {},
      forScope: () => ({ settings: {} }),
      setValue: vi.fn(),
    } as unknown as LoadedSettings;
    render(
      <OpenTuiSettingsDialog
        settings={settings}
        onSelect={vi.fn()}
        availableTerminalHeight={19}
      />,
    );

    const search = screen.getByText((t) => t.includes('Search settings'));
    expect(layoutOf(search.parentElement)).toMatchObject({
      flexDirection: 'row',
    });
  });

  it('pays for the restart prompt row out of the list window', () => {
    // Toggling a restart-required setting adds the yellow restart row inside
    // the same frame; the list window must shrink by that row, or the prompt
    // paints over the list's last row.
    //
    // 日本語
    // 再起動が必要な設定を切り替えると、同じ枠の中に黄色の再起動案内行が加わる。一覧の表示範囲はその 1 行分
    // 縮まなければならない。そうしないと案内が一覧の最後の行に重なって描かれる。
    const items = buildSettingsListItems();
    const settings = {
      isTrusted: true,
      merged: {},
      forScope: () => ({ settings: {} }),
      setValue: vi.fn(),
    } as unknown as LoadedSettings;
    render(
      <OpenTuiSettingsDialog
        settings={settings}
        onSelect={vi.fn()}
        availableTerminalHeight={19}
      />,
    );
    expect(screen.getByText(items[2]!.label)).not.toBeNull();

    press('down'); // tools.codeModeOnly — a boolean that requires restart （再起動が必要な真偽値の設定項目）
    press('return');

    expect(
      screen.getByText(/To see changes, Qwen Code must be restarted/),
    ).not.toBeNull();
    expect(screen.getByText(items[0]!.label)).not.toBeNull();
    expect(screen.getByText(items[1]!.label)).not.toBeNull();
    expect(screen.queryByText(items[2]!.label)).toBeNull();
  });

  it('charges the restart prompt the rows it wraps into, not a flat one', () => {
    // At 88 columns the frame's content width is 80 and the 83-cell prompt
    // wraps to two rows; a flat one-row charge grants the list a row the
    // region cannot pay, and the renderer takes it out of the list while the
    // keys keep committing the row under the cursor. The measured charge
    // leaves the one row that fits, and the window follows the toggled row.
    //
    // 日本語
    // 88 桁では枠の内容幅が 80 で、83 セルの案内は 2 行に折り返す。固定 1 行として計上すると、領域が払えない 1 行を
    // 一覧に与えてしまい、レンダラーはそれを一覧から削る一方で、キー操作はカーソル下の行を確定し続ける。
    // 測定して計上すれば収まる 1 行だけが残り、表示範囲は切り替えた行に追従する。
    mocks.state.width = 88;
    const items = buildSettingsListItems();
    const settings = {
      isTrusted: true,
      merged: {},
      forScope: () => ({ settings: {} }),
      setValue: vi.fn(),
    } as unknown as LoadedSettings;
    render(
      <OpenTuiSettingsDialog
        settings={settings}
        onSelect={vi.fn()}
        availableTerminalHeight={19}
      />,
    );
    // 19 - 16 chrome rows: three list rows paint before the toggle.
    // 19 - 枠周り 16 行: 切り替え前は一覧が 3 行描かれる。
    expect(screen.getByText(items[2]!.label)).not.toBeNull();

    press('down'); // tools.codeModeOnly — a boolean that requires restart （再起動が必要な真偽値の設定項目）
    press('return');

    expect(
      screen.getByText(/To see changes, Qwen Code must be restarted/),
    ).not.toBeNull();
    // The prompt paints the rows it wraps into, so the window is one row:
    // the toggled row the highlight sits on.
    // 案内は折り返した行数分を描くので、表示範囲は 1 行 ― ハイライトのある切り替えた行だけになる。
    expect(screen.getByText(items[1]!.label)).not.toBeNull();
    expect(screen.queryByText(items[0]!.label)).toBeNull();
    expect(screen.queryByText(items[2]!.label)).toBeNull();
  });

  it('paints no scroll arrows when the region leaves the list no rows', () => {
    // Region thirteen pays the chrome exactly, so the list window is zero
    // rows. The re-follow rule has no anchor in a zero-row window —
    // getSelectionScrollOffset(0, N, 0) returns 1 — and an offset walked off
    // the top row leaves both arrows painted around an empty list: two rows
    // asserting scrollback the dialog is not showing, in a region the budget
    // just decided cannot pay for one row.
    //
    // 日本語
    // 領域 13 行は枠周りをちょうど払い切るので、一覧の表示範囲は 0 行。再追従ルールには 0 行の範囲での基準点が無く
    // （getSelectionScrollOffset(0, N, 0) は 1 を返す）、先頭行からずれたオフセットでは空の一覧の上下に両方の矢印が
    // 描かれてしまう ― ダイアログが表示していないスクロールを示す 2 行が、予算が 1 行も払えないと判断した領域に現れる。
    const settings = {
      isTrusted: true,
      merged: {},
      forScope: () => ({ settings: {} }),
      setValue: vi.fn(),
    } as unknown as LoadedSettings;
    render(
      <OpenTuiSettingsDialog
        settings={settings}
        onSelect={vi.fn()}
        availableTerminalHeight={13}
      />,
    );

    expect(screen.queryAllByText('\u25b2')).toHaveLength(0);
    expect(screen.queryAllByText('\u25bc')).toHaveLength(0);
  });

  it('keeps the route to the tab bar when the region leaves the list no rows', () => {
    // Up from the top row is the only route from the list to the search box,
    // and from there to the tab bar. A zero-row guard that swallows it locks
    // Status and Stats away for as long as the dialog stays open, while the
    // tab bar keeps painting the hint that names the key.
    //
    // 日本語
    // 先頭行からの ↑ は、一覧から検索ボックスへ、さらにタブバーへ移る唯一の経路。0 行ガードがそれを飲み込むと、
    // ダイアログを開いている間ずっと Status や Stats タブへ行けなくなるのに、タブバーはそのキーを案内し続ける。
    const settings = {
      isTrusted: true,
      merged: {},
      forScope: () => ({ settings: {} }),
      setValue: vi.fn(),
    } as unknown as LoadedSettings;
    render(
      <OpenTuiSettingsDialog
        settings={settings}
        onSelect={vi.fn()}
        availableTerminalHeight={13}
      />,
    );

    press('up'); // list top row → search box （一覧の先頭行 → 検索ボックス）
    press('up'); // search box → tab bar （検索ボックス → タブバー）

    expect(
      screen.getByText('(\u2190/\u2192 to switch, \u2193 to return)'),
    ).not.toBeNull();
    expect(screen.queryByText('(\u2191 to switch tabs)')).toBeNull();
  });

  it('keeps the restart key live when the restart prompt takes the last list row', () => {
    // Region fifteen paints one list row until a restart-required toggle
    // charges the prompt's row, leaving the window zero. The prompt is not
    // row-budgeted, so it stays on screen naming the `r` key — a guard that
    // swallows that key leaves the instruction live and the key dead, and
    // the change the user just saved silently stuck.
    //
    // 日本語
    // 領域 15 行では、再起動が必要な設定を切り替えて案内行が計上されるまでは一覧が 1 行描かれ、計上後は範囲が 0 になる。
    // 案内は行予算の対象外なので `r` キーを案内したまま画面に残る ― そのキーを飲み込むガードだと、指示は出ているのに
    // キーは効かず、ユーザーが保存した変更は（再起動されずに）黙って反映待ちのまま残ってしまう。
    const setValue = vi.fn();
    const onRestartRequest = vi.fn();
    const settings = {
      isTrusted: true,
      merged: {},
      forScope: () => ({ settings: {} }),
      setValue,
    } as unknown as LoadedSettings;
    render(
      <OpenTuiSettingsDialog
        settings={settings}
        onSelect={vi.fn()}
        onRestartRequest={onRestartRequest}
        availableTerminalHeight={15}
      />,
    );

    press('down'); // tools.codeModeOnly — a boolean that requires restart （再起動が必要な真偽値の設定項目）
    press('return');
    expect(setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'tools.codeModeOnly',
      true,
    );
    expect(
      screen.getByText(/To see changes, Qwen Code must be restarted/),
    ).not.toBeNull();

    press('r');

    expect(onRestartRequest).toHaveBeenCalledTimes(1);
  });

  it('still refuses the keys that would move the highlight to a row nothing paints', () => {
    // The zero-row exemption opens up from the top row only — the route to
    // the search box. With the highlight deeper in the list the move keys
    // (the arrow and its k/j aliases alike) still move nothing: the move
    // would be invisible, and the description painted under the list is the
    // tell that it must not happen.
    //
    // 日本語
    // 0 行時の例外は先頭行からの ↑ だけ（検索ボックスへの経路）。ハイライトが一覧の奥にあるときは、移動キー
    // （矢印も、その別名 k/j も）は何も動かさない: 動いても見えないからで、一覧の下に描かれる説明文が
    // 「動いていないこと」の目印になる。
    const items = buildSettingsListItems();
    expect(items[1]!.key).toBe('tools.codeModeOnly');
    expect(items[1]!.description).toBeTruthy();
    // The description line paints clipped to the frame's content width (ink's
    // wrap="truncate-end" parity), so the tell matches on a prefix.
    // 説明文の行は枠の内容幅で切り詰めて描かれる（ink の wrap="truncate-end" と同じ）ので、先頭部分で照合する。
    const descriptionPaints = (index: number) =>
      screen.queryByText((content) =>
        content.startsWith(items[index]!.description!.slice(0, 24)),
      ) !== null;
    const settings = {
      isTrusted: true,
      merged: {},
      forScope: () => ({ settings: {} }),
      setValue: vi.fn(),
    } as unknown as LoadedSettings;
    render(
      <OpenTuiSettingsDialog
        settings={settings}
        onSelect={vi.fn()}
        availableTerminalHeight={15}
      />,
    );
    press('down'); // tools.codeModeOnly （tools.codeModeOnly へ移動）
    press('return'); // the restart prompt takes the last row — window is zero （再起動案内が最後の行を取り、表示範囲は 0 に）
    expect(descriptionPaints(1)).toBe(true);

    press('up');
    press('j'); // the down alias: each move key gets its own assertion,
    // because a j/k pair would move the highlight down and back
    // j は ↓ の別名。j と k を続けて押すと下がって戻るだけで検出できないので、移動キーごとに個別に検証する。
    expect(descriptionPaints(1)).toBe(true);
    expect(descriptionPaints(0)).toBe(false);
    expect(descriptionPaints(2)).toBe(false);

    press('k');
    expect(descriptionPaints(1)).toBe(true);
    expect(descriptionPaints(0)).toBe(false);
  });

  it('keeps type-to-search live when the region leaves the list no rows', () => {
    // A printable key addresses no row: it moves focus to the search box and
    // starts the query. The zero-row guard must not swallow it — the search
    // box is exactly how a list too tall for the region gets narrowed.
    //
    // 日本語
    // 印字可能なキーはどの行も指さない: 検索ボックスへフォーカスを移し、検索語の入力を始める。0 行ガードはこれを
    // 飲み込んではならない ― 領域に対して長すぎる一覧を絞り込む手段こそが検索ボックスなのだから。
    const settings = {
      isTrusted: true,
      merged: {},
      forScope: () => ({ settings: {} }),
      setValue: vi.fn(),
    } as unknown as LoadedSettings;
    render(
      <OpenTuiSettingsDialog
        settings={settings}
        onSelect={vi.fn()}
        availableTerminalHeight={13}
      />,
    );

    press('a');

    expect(screen.queryByText(/Search settings/)).toBeNull();
    expect(screen.getByText('a')).not.toBeNull();
  });

  it('refuses the space bar when the region leaves the list no rows', () => {
    // A real space bar arrives as { name: 'space', sequence: ' ' }: the
    // sequence is a printable blank, so a type-to-search exemption keyed on
    // the sequence alone classifies it as search input — while the
    // commit branch reads the name and toggles the row under the cursor. At
    // a zero-row window that is a write the user was never shown. The scope
    // file below holds the key, so a toggle back to the default is still a
    // real write (an empty scope stub would make the second toggle a skipped
    // write and the probe blind).
    //
    // 日本語
    // 本物のスペースキーは { name: 'space', sequence: ' ' } で届く: sequence は印字可能な空白なので、sequence だけで
    // 判定する「入力で検索」の例外は検索入力として扱ってしまう ― 一方、確定処理の分岐は name を読んでカーソル下の行を
    // 切り替える。0 行の表示範囲では、それはユーザーに見せていない書き込み。下のスコープ設定はキーを保持しているので、
    // 既定値へ戻す切り替えも実際の書き込みになる（空のスコープのスタブだと 2 回目の切り替えは書き込みが省略され、
    // この検証が何も検出できなくなる）。
    const setValue = vi.fn();
    const settings = {
      isTrusted: true,
      merged: {},
      forScope: () => ({ settings: { tools: { codeModeOnly: false } } }),
      setValue,
    } as unknown as LoadedSettings;
    render(
      <OpenTuiSettingsDialog
        settings={settings}
        onSelect={vi.fn()}
        availableTerminalHeight={15}
      />,
    );

    press('down'); // tools.codeModeOnly — a boolean that requires restart （再起動が必要な真偽値の設定項目）
    press('return');
    expect(setValue).toHaveBeenCalledTimes(1);
    expect(setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'tools.codeModeOnly',
      true,
    );
    // The restart prompt takes the last list row — the window is now zero.
    // 再起動案内が一覧の最後の行を取り、表示範囲は 0 になった。
    expect(
      screen.getByText(/To see changes, Qwen Code must be restarted/),
    ).not.toBeNull();

    // Not press(): its synthesized sequence for 'space' is '', which cannot
    // reproduce the real key's printable blank.
    // press() は使わない: 'space' に対して合成する sequence は '' なので、本物のキーの印字可能な空白を再現できない。
    act(() => {
      for (const handler of [...mocks.state.keyboardHandlers]) {
        handler({ name: 'space', shift: false, sequence: ' ' });
      }
    });

    // No second toggle: the row under the cursor is one nothing paints.
    // 2 回目の切り替えは起きない: カーソル下の行は何も描かれていない行だから。
    expect(setValue).toHaveBeenCalledTimes(1);
  });

  it('cancels an in-flight edit when the region collapses under it', () => {
    // The edit commit path sits above the zero-row guard and never consults
    // the window: an edit opened while the region still painted rows kept
    // committing on Escape after the budget collapsed — a write over a frame
    // that no longer shows the row, its value, or the modified marker. The
    // collapse drops the edit instead. The collapse boundary is region 14:
    // below the fourteen chrome rows the list gets nothing.
    //
    // 日本語
    // 編集の確定処理は 0 行ガードより前にあり、表示範囲を一切参照しない: 領域がまだ行を描いていたときに開いた編集は、
    // 予算が崩れた後も Escape で確定され続けた ― 行も値も変更マークももう表示していない画面での書き込みである。
    // 崩れた時点で編集を破棄するようにした。境界は領域 14 行: 枠周りの 14 行を下回ると一覧には何も残らない。
    // 【補足】この UI では数値設定の編集中に Escape を押すと値が確定（保存）される。
    const setValue = vi.fn();
    const onSelect = vi.fn();
    const settings = {
      isTrusted: true,
      merged: {},
      forScope: () => ({ settings: {} }),
      setValue,
    } as unknown as LoadedSettings;
    const { rerender } = render(
      <OpenTuiSettingsDialog
        settings={settings}
        onSelect={onSelect}
        availableTerminalHeight={19}
      />,
    );

    for (const ch of 'maxpersession') press(ch);
    press('return'); // search box → list, the numeric row under the cursor （検索ボックス → 一覧。カーソル下は数値の設定行）
    press('7'); // opens the inline edit with '7' in its buffer （'7' を入力済みの状態でインライン編集が開く）
    expect(screen.getByText('7')).not.toBeNull();

    rerender(
      <OpenTuiSettingsDialog
        settings={settings}
        onSelect={onSelect}
        availableTerminalHeight={14}
      />,
    );
    press('escape');

    expect(setValue).not.toHaveBeenCalled();

    // The edit is really gone: the next Escape reaches the dialog's own
    // close path, not a stale edit buffer.
    // 編集は本当に消えている: 次の Escape は古い編集バッファーではなく、ダイアログ自身の閉じる処理に届く。
    press('escape');
    expect(onSelect).toHaveBeenCalledWith(undefined, SettingScope.User);
  });

  it('still refuses a digit that would open a blind edit on a numeric row', () => {
    // Type-to-search is live at a zero-row window, but on a numeric row a
    // digit is row-addressing: it opens an inline edit on a row nothing
    // paints, where Enter then commits a value the user never saw.
    //
    // 日本語
    // 0 行の表示範囲でも「入力で検索」は有効だが、数値の行では数字キーは行を対象にする操作: 何も描かれていない行で
    // インライン編集を開き、続く Enter でユーザーが見ていない値を確定してしまう。
    const numericFirst = filterSettingsItems(
      buildSettingsListItems(),
      'maxpersession',
      () => undefined,
    );
    expect(numericFirst[0]?.key).toBe('tools.webSearch.maxPerSession');
    const setValue = vi.fn();
    const settings = {
      isTrusted: true,
      merged: {},
      forScope: () => ({ settings: {} }),
      setValue,
    } as unknown as LoadedSettings;
    render(
      <OpenTuiSettingsDialog
        settings={settings}
        onSelect={vi.fn()}
        availableTerminalHeight={13}
      />,
    );

    for (const ch of 'maxpersession') press(ch);
    press('return'); // search box → list, the numeric row under the cursor （検索ボックス → 一覧。カーソル下は数値の設定行）
    press('1');
    press('return');

    expect(setValue).not.toHaveBeenCalled();
  });

  it('re-clamps the offset when the window grows, so the grown window paints in full', () => {
    // Walking to the last row at a two-row window parks the offset at
    // items − 2. A resize that grows the window to eight left the offset
    // parked — the follow rule only moves it when the highlight leaves the
    // window — and the slice painted two rows in the eight-row window until
    // enough Ups refilled it. The effect now clamps the offset to the grown
    // window's last full start.
    //
    // 日本語
    // 2 行の表示範囲で最後の行まで進むと、オフセットは「項目数 − 2」に止まる。範囲を 8 行に広げるリサイズでもオフセットは
    // そのまま残り（追従ルールはハイライトが範囲から出たときしか動かさない）、8 行の範囲に 2 行しか描かれず、
    // ↑ を十分押すまで埋まらなかった。現在は effect が、オフセットを広がった範囲の「最後まで埋まる開始位置」に収める。
    const items = buildSettingsListItems();
    const settings = {
      isTrusted: true,
      merged: {},
      forScope: () => ({ settings: {} }),
      setValue: vi.fn(),
    } as unknown as LoadedSettings;
    const view = (availableTerminalHeight: number) => (
      <OpenTuiSettingsDialog
        settings={settings}
        onSelect={vi.fn()}
        availableTerminalHeight={availableTerminalHeight}
      />
    );
    const { rerender } = render(view(16));

    // Region 16 pays the list two rows; walk the highlight to the last row.
    // 領域 16 行は一覧に 2 行を払う。ハイライトを最後の行まで進める。
    for (let i = 0; i < items.length - 1; i++) press('down');
    expect(screen.getByText(items[items.length - 1]!.label)).toBeTruthy();
    expect(screen.queryByText(items[items.length - 3]!.label)).toBeNull();

    rerender(view(30));

    // Region 30 pays eight rows: the last eight paint, the ninth back does
    // not.
    // 領域 30 行は 8 行を払う: 最後の 8 行が描かれ、後ろから 9 番目は描かれない。
    expect(screen.getByText(items[items.length - 1]!.label)).toBeTruthy();
    expect(screen.getByText(items[items.length - 8]!.label)).toBeTruthy();
    expect(screen.queryByText(items[items.length - 9]!.label)).toBeNull();
  });
});

describe('DialogFrame fill flag (Decision 66)', () => {
  // ink stretches only the approval-mode dialog to the region it is given;
  // the effort and output-style dialogs stay content-height, so their frames
  // must not carry the grow flag. The approval half is pinned by the stretch
  // case above; reverting either dialog to `fill` fails the matching half.
  //
  // 日本語
  // ink が与えられた領域いっぱいに引き伸ばすのは承認モードダイアログだけ。effort と output-style のダイアログは
  // 内容の高さのままなので、それらの枠には伸長フラグ（flexGrow）を付けてはならない。承認モード側は上の
  // 「引き伸ばし」テストで固定済みで、どちらかのダイアログを `fill` に戻すと対応する側のテストが失敗する。
  // 【補足】Decision 66 は docs/design/2026-09-10-opentui-parity-defect-sweep.md の設計判断
  // 「ポップアップ枠は ink と同じ固定・クリップ領域で、伸長するのは ink で伸長するダイアログだけ」を指す。

  it('leaves the effort frame content-height', () => {
    const config = {
      getModel: () => 'deepseek-v4-pro',
      getAuthType: () => 'openai',
      getReasoningEffort: () => undefined,
      setReasoningEffort: () => {},
      getResolvedModelConfig: () => ({
        capabilities: {
          reasoning: {
            thinking: true,
            efforts: ['high'],
            defaultEffort: 'high',
            disableField: 'thinking',
          },
        },
      }),
    } as unknown as Config;
    const { container } = render(
      <OpenTuiEffortDialog
        config={config}
        settings={{ merged: {} } as unknown as LoadedSettings}
        onClose={() => {}}
      />,
    );

    expect(layoutOf(container.firstElementChild)).toMatchObject({
      flexGrow: 0,
    });
  });

  it('leaves the output-style frame content-height', () => {
    mocks.loadSessionOutputStyles.mockResolvedValue(BUILT_IN_OUTPUT_STYLES);
    const harness = createHarness();
    const { container } = render(
      <OpenTuiOutputStyleDialog
        config={harness.config}
        settings={harness.settings}
        onClose={vi.fn()}
        notify={vi.fn()}
      />,
    );

    expect(layoutOf(container.firstElementChild)).toMatchObject({
      flexGrow: 0,
    });
  });
});

// 【補足】dialogs-core.ts の wrappedRows（文字列を指定幅で折り返したときの行数）のテスト群。
// 行予算の計算はすべてこの関数に依存するので、全角文字・改行・先頭空白・特殊記号の幅を
// 実レンダラーと同じに数えないと、計上と実際の描画行数がずれて枠がはみ出す。
describe('wrappedRows (the row count a wrapped notice pays for)', () => {
  it('packs a spaceless CJK run by cell width, never splitting a glyph', () => {
    // The shipped zh workspace warning is 28 full-width characters with no
    // spaces, and the renderer cannot split a two-cell glyph across the
    // boundary, so a 19-column row holds nine of them — not the ten a
    // whole-width division predicts. The space-split model budgets four rows
    // where the renderer paints five, and the warning's last row is lost.
    //
    // 日本語
    // 出荷されている中国語のワークスペース警告は、空白なしの全角 28 文字。レンダラーは 2 セル幅の文字を境界で
    // 分割できないので、19 桁の行には（幅の単純な割り算が予測する 10 文字ではなく）9 文字しか入らない。
    // 空白区切りのモデルでは 4 行と見積もるがレンダラーは 5 行描き、警告の最後の行が失われる。
    expect(
      wrappedRows(
        '⚠ 工作区审批模式已存在并具有优先级。用户级别的更改将无效。',
        19,
      ),
    ).toBe(5);
  });

  it('counts a newline as a row break', () => {
    expect(wrappedRows('a\nb', 40)).toBe(2);
  });

  it('charges the spaces a run begins with', () => {
    // The arena guidance block's two bullet runs each begin with two spaces.
    // A separator charged only once the row already holds something pays
    // neither of them, so the block under-charges a row and the unshrinkable
    // frame grows past the region that clips it.
    //
    // 日本語
    // arena の案内ブロックにある 2 つの箇条書きは、それぞれ空白 2 つで始まる。行に何か入ってから初めて区切りを
    // 計上する方式では、そのどちらも払わないので、ブロックは 1 行少なく計上され、縮まない枠はそれをクリップする
    // 領域からはみ出す。
    expect(wrappedRows(' ab', 2)).toBe(2);
    expect(wrappedRows('  - Or configure x', 8)).toBe(3);
  });

  it('measures the warning glyph the one column the renderer paints it in', () => {
    // string-width counts the warning sign as two columns; this renderer's
    // width table paints it in one. Charging two wraps the shipped English
    // warning onto a fourth row at a 32-column content width and the budget
    // overpays the list a row it never gets back.
    //
    // 日本語
    // string-width は警告記号 ⚠ を 2 桁と数えるが、このレンダラーの幅テーブルでは 1 桁で描く。2 桁で計上すると、
    // 出荷されている英語の警告は内容幅 32 桁で 4 行目に折り返したことになり、予算は一覧から取り返せない 1 行を
    // 余分に払ってしまう。
    expect(
      wrappedRows(
        '⚠ Workspace approval mode exists and takes priority. User-level change will have no effect.',
        32,
      ),
    ).toBe(3);
  });
});
