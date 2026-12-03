/** @jsxImportSource @opentui/react */
// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Burst safety of the two free-text fields in `/permissions`. The renderer
 * hands every key of one stdin read to the handler the last render registered,
 * so a pasted path followed by Enter used to submit the buffer as it stood
 * before the paste — i.e. nothing — and the dialog stayed put.
 *
 * 日本語
 * `/permissions` ダイアログにある 2 つの自由入力欄（ルール入力・ディレクトリ入力）の
 * 「バースト（burst）耐性」を検証する。レンダラーは 1 回の stdin 読み取りに含まれる全キーを、
 * 直前のレンダーで登録されたハンドラーにまとめて渡す。そのため以前は、パスを貼り付けて
 * Enter を押すと「貼り付け前のバッファ（＝空）」が送信され、ダイアログが先へ進まなかった。
 */

// 【補足】このファイルの役割: dialogs-permissions.tsx の OpenTuiPermissionsDialog を、
// ネイティブの OpenTUI レンダラーを起動せずに jsdom + React Testing Library で描画し、
// 「1 回の読み取りで複数キーが届く」状況（貼り付け・高速入力）でも入力内容が正しく扱われるかを検証する。
// 主な検証観点:
//   1. 領域の高さ（availableTerminalHeight）に合わせたリストのウィンドウ化（描画された行だけが選べる）
//   2. バースト入力時にルール文字列／ディレクトリパスが最新のバッファで送信されること
//   3. 送信・キャンセル後に同じ読み取り内の後続キーや貼り付けがフォームを汚さないこと
//   4. 画面幅変更・保存コールバックの例外・Ctrl+C（クリア）/Ctrl+Z（取り消し）との組み合わせ
// 【補足】Java の JUnit と違い、vitest の vi.mock() はファイル先頭へ巻き上げ（hoist）られ、
// import より前に実行される。モック内で使う値は vi.hoisted() で用意する必要がある。
import { act, render, screen } from '@testing-library/react';
import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import { tmpdir } from 'node:os';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SettingScope } from '../../config/settings.js';

// 【補足】OpenTUI のキーイベントを模したテスト用の型。実物の KeyEvent の必要なフィールドだけを持つ。
interface RawKey {
  name?: string;
  sequence?: string;
  ctrl?: boolean;
  meta?: boolean;
  option?: boolean;
  super?: boolean;
  shift?: boolean;
  paste?: boolean;
}

// 【補足】vi.hoisted() 内の値はモックファクトリーから参照できる共有状態。
// keyboardHandlers / pasteHandlers に登録されたハンドラーを burst() 等から直接呼ぶことで、
// 実際の stdin 入力を介さずにキー入力・貼り付けを再現する。width は useTerminalDimensions の幅。
// buildJsxRuntime() は OpenTUI 用の JSX ランタイムの代用品で、<box>/<text> を DOM の div/span に置き換える。
const mocks = vi.hoisted(() => {
  const state = {
    keyboardHandlers: [] as Array<(key: RawKey) => void>,
    pasteHandlers: [] as Array<
      (event: { bytes: Uint8Array; preventDefault: () => void }) => void
    >,
    width: 100,
  };
  async function buildJsxRuntime() {
    const React = await import('react');
    const jsx = (
      type: unknown,
      props: { children?: unknown } | null,
      key?: React.Key,
    ) => {
      const config = key === undefined ? props : { ...props, key };
      const children = (config?.children ?? null) as React.ReactNode;
      if (type === 'box' || type === 'text') {
        // Keep the layout primitives as an attribute so a frame's declared
        // geometry is readable without booting the native renderer.
        // 日本語: レイアウト用の属性（文字列・数値・真偽値のプロパティ）を
        // data-p 属性に JSON で残しておき、ネイティブレンダラーなしでもフレームの宣言済みジオメトリを読めるようにする。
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
          {
            ...(key === undefined ? {} : { key }),
            'data-p': captured,
          },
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
  return { state, buildJsxRuntime };
});

// 【補足】@opentui/react のフックを差し替えるモック。
// useKeyboard は「最初のレンダーで一度だけ安定したラッパーを登録し、中身は ref で最新のハンドラーを呼ぶ」。
// これにより、同じ読み取り内の連続キーは同じ登録ハンドラーへ届く（実レンダラーと同じ振る舞い）。
// usePaste は useEffect でマウント時に登録・アンマウント時に解除する。
vi.mock('@opentui/react', async () => {
  const React = await import('react');
  return {
    useAppContext: (
      await import('../../test-utils/opentui-catalog.js')
    ).catalogAppContext(mocks.state.keyboardHandlers),
    useKeyboard: (handler: (key: RawKey) => void) => {
      const latest = React.useRef(handler);
      latest.current = handler;
      const stable = React.useRef<((key: RawKey) => void) | undefined>(
        undefined,
      );
      if (!stable.current) {
        stable.current = (key: RawKey) =>
          latest.current({ ...key, sequence: key.sequence ?? '' });
        mocks.state.keyboardHandlers.push(stable.current);
      }
    },
    usePaste: (
      handler: (event: {
        bytes: Uint8Array;
        preventDefault: () => void;
      }) => void,
    ) => {
      const latest = React.useRef(handler);
      latest.current = handler;
      React.useEffect(() => {
        const fn = (event: { bytes: Uint8Array; preventDefault: () => void }) =>
          latest.current(event);
        mocks.state.pasteHandlers.push(fn);
        return () => {
          const index = mocks.state.pasteHandlers.indexOf(fn);
          if (index >= 0) mocks.state.pasteHandlers.splice(index, 1);
        };
      }, []);
    },
    useTerminalDimensions: () => ({ width: mocks.state.width, height: 40 }),
  };
});
// 【補足】@opentui/core のうち、テスト対象が参照する最小限（構文スタイル・マウスボタン定数・貼り付けバイトのデコード）だけを差し替える。
vi.mock('@opentui/core', () => ({
  SyntaxStyle: { fromStyles: () => ({}) },
  MouseButton: { LEFT: 0 },
  decodePasteBytes: (bytes: Uint8Array) => Buffer.from(bytes).toString('utf8'),
}));
vi.mock('@opentui/react/jsx-runtime', () => mocks.buildJsxRuntime());
vi.mock('@opentui/react/jsx-dev-runtime', () => mocks.buildJsxRuntime());
// 【補足】key-map.js の toOriginalKey（OpenTUI のキー → 既存 Ink 版のキー形式への変換）を単純化したもの。
// option/super も meta として扱う点は本物に合わせている【推測】。
vi.mock('./key-map.js', () => ({
  toOriginalKey: (key: RawKey) => ({
    name: key.name ?? '',
    ctrl: !!key.ctrl,
    meta: !!(key.meta || key.option || key.super),
    shift: !!key.shift,
    paste: !!key.paste,
    sequence: key.sequence ?? '',
  }),
}));

import { OpenTuiPermissionsDialog } from './dialogs-permissions.js';
import { getCachedStringWidth } from '../utils/textUtils.js';

/** The layout primitives the jsx mock captured on the element. （jsx モックが要素に記録したレイアウト属性を取り出す） */
function layoutOf(node: Element | null): Record<string, unknown> {
  return JSON.parse(node?.getAttribute('data-p') ?? '{}') as Record<
    string,
    unknown
  >;
}

// 【補足】act() でまとめて包むため、React の状態更新はすべてのキー処理が終わってから反映される。
// つまり各キーの処理時点では、画面（state）はバースト開始前のまま。これがバースト問題の再現条件。
/** One stdin read: every key hits the same handler closure, no render between. （1 回の stdin 読み取りを再現: 全キーが同じハンドラーのクロージャに届き、間に再レンダーが入らない） */
function burst(keys: RawKey[]) {
  if (mocks.state.keyboardHandlers.length === 0) {
    throw new Error('no keyboard handler registered');
  }
  act(() => {
    for (const key of keys) {
      for (const handler of [...mocks.state.keyboardHandlers]) {
        handler({ ...key });
      }
    }
  });
}

/** One key per stdin read, which is what a slow typist produces. （1 回の読み取りにつき 1 キー。ゆっくり打つ人の入力に相当） */
function press(key: RawKey) {
  burst([key]);
}

function text(char: string): RawKey {
  return { name: char, sequence: char };
}

const ENTER: RawKey = { name: 'return', sequence: '\r' };
const TAB: RawKey = { name: 'tab', sequence: '\t' };

// 【補足】空のルール・ディレクトリでダイアログを描画し、追加系コールバックのモックを返すヘルパー。
function renderDialog(availableTerminalHeight?: number) {
  const onAddRule = vi.fn();
  const onAddDirectory = vi.fn();
  render(
    <OpenTuiPermissionsDialog
      availableTerminalHeight={availableTerminalHeight}
      rules={[]}
      directories={[]}
      initialDirectories={[]}
      onAddRule={onAddRule}
      onDeleteRule={vi.fn()}
      onAddDirectory={onAddDirectory}
      onRemoveDirectory={vi.fn()}
      onExit={vi.fn()}
    />,
  );
  return { onAddRule, onAddDirectory };
}

/** Open the rule form on the Allow tab: 'Add a new rule…' is the first row. （Allow タブでルール入力フォームを開く。先頭行が「Add a new rule…」） */
function openRuleInput() {
  press(ENTER);
  expect(screen.getByText('Enter permission rule…')).toBeTruthy();
}

/** Open the directory form: Workspace is the fourth tab, its first row adds. （ディレクトリ入力フォームを開く。Workspace は 4 番目のタブで、先頭行が追加） */
function openDirInput() {
  press(TAB);
  press(TAB);
  press(TAB);
  press(ENTER);
  expect(screen.getByText('Enter directory path…')).toBeTruthy();
}

// 【補足】各テストの前に登録済みハンドラー・画面幅・DOM をリセットし、テスト間の干渉を防ぐ。
beforeEach(() => {
  mocks.state.keyboardHandlers.length = 0;
  mocks.state.pasteHandlers.length = 0;
  mocks.state.width = 100;
  document.body.innerHTML = '';
});

// 【補足】ダイアログに与えられた高さ（領域予算 region budget）に応じて、リストが描画できる行数だけに
// 絞られる（ウィンドウ化）ことを検証する。はみ出して描画されない行を Enter で確定できてしまう不具合の再発防止。
describe('OpenTuiPermissionsDialog region budget', () => {
  it('windows the rule list to the region, so Enter only commits a painted row', () => {
    // Region nineteen pays the rule view's chrome — tab bar 1, description
    // and margin 2, search box and margin 4, spacer 1, footer hint 2 — and
    // leaves the list nine rows, not the constant fifteen whose tail the
    // region's clip took while the keys kept committing the clipped rows.
    // 日本語
    // 高さ 19 の領域から、ルール画面の枠部分（タブバー 1、説明と余白 2、検索ボックスと余白 4、
    // スペーサー 1、フッターのヒント 2）を差し引くと、リストには 9 行が残る。以前は固定の 15 行を使っていたため、
    // 末尾は領域のクリップで隠れていたのに、キー操作ではその隠れた行を確定できてしまっていた。
    const rules = Array.from({ length: 20 }, (_, i) => ({
      raw: `WebFetch(domain-${i}.example.com)`,
      toolName: 'WebFetch',
      type: 'allow' as const,
      scope: 'user',
    }));
    render(
      <OpenTuiPermissionsDialog
        rules={rules}
        directories={[]}
        initialDirectories={[]}
        onAddRule={vi.fn()}
        onDeleteRule={vi.fn()}
        onAddDirectory={vi.fn()}
        onRemoveDirectory={vi.fn()}
        onExit={vi.fn()}
        availableTerminalHeight={19}
      />,
    );

    // The window is the nine rows the region pays for: 'Add a new rule…'
    // plus the first eight rules; the ninth rule does not paint.
    // 日本語: ウィンドウは領域が確保した 9 行（「Add a new rule…」＋先頭 8 ルール）。9 番目のルールは描画されない。
    expect(screen.getByText('WebFetch(domain-7.example.com)')).toBeTruthy();
    expect(screen.queryByText('WebFetch(domain-8.example.com)')).toBeNull();

    // Eight downs land on the window's last painted row, and Enter commits
    // exactly that rule's confirmation.
    // 日本語: 8 回下へ移動するとウィンドウ内で最後に描画された行に止まり、Enter はまさにそのルールの確認画面を開く。
    for (let i = 0; i < 8; i++) press({ name: 'down' });
    press(ENTER);
    expect(screen.getByText('Delete allow rule?')).toBeTruthy();
    expect(
      screen.getAllByText('WebFetch(domain-7.example.com)').length,
    ).toBeGreaterThan(0);
  });
});

// 【補足】「charged」= 枠や説明文などに行数を「課金（charge）」して残りをリストに割り当てる計算。
// 実際に描画される行数と予算計算の行数がずれないことを検証する。
describe('OpenTuiPermissionsDialog charged runs', () => {
  it('lays the search box out as the one content row the chrome charge pays for', () => {
    // The budget charges the search box four rows — margin, two borders, one
    // content row. Stacked, its two texts would paint five rows, and the rule
    // list's last windowed row would be one the region never paid for.
    // 日本語
    // 予算計算では検索ボックスを 4 行（余白・上下の枠線・内容 1 行）として扱う。2 つのテキストを縦に積むと
    // 5 行描画されてしまい、ルールリストの最後の行が予算外の行になる。そのため横並び（row）であることを確認する。
    renderDialog();
    const placeholder = screen.getByText('Search…');
    expect(layoutOf(placeholder.parentElement)).toMatchObject({
      flexDirection: 'row',
      borderStyle: 'rounded',
    });
  });

  it('charges the workspace description the rows it wraps into', () => {
    // The workspace tab's description is 87 columns — two rows at 80 — and
    // the flat one-row charge used to hand the directory list a row the
    // region never paid for: the window is one row smaller now.
    // 日本語
    // Workspace タブの説明文は 87 桁あり、幅 80 では 2 行に折り返す。以前は 1 行固定で計上していたため、
    // ディレクトリリストに予算外の 1 行が割り当てられていた。現在はウィンドウが 1 行小さくなる。
    mocks.state.width = 80;
    const dirs = Array.from({ length: 10 }, (_, i) => `/ws/dir-${i}`);
    render(
      <OpenTuiPermissionsDialog
        rules={[]}
        directories={dirs.slice(2)}
        initialDirectories={dirs.slice(0, 2)}
        onAddRule={vi.fn()}
        onDeleteRule={vi.fn()}
        onAddDirectory={vi.fn()}
        onRemoveDirectory={vi.fn()}
        onExit={vi.fn()}
        availableTerminalHeight={15}
      />,
    );
    press(TAB);
    press(TAB);
    press(TAB);

    // 15 - 4 chrome - 2 description rows - 2 initial-directory rows = 7:
    // 'Add directory…' plus six directories paint, the seventh does not.
    // 日本語: 15 − 枠 4 − 説明 2 行 − 初期ディレクトリ 2 行 = 7 行。「Add directory…」と 6 ディレクトリが描画され、7 番目は描画されない。
    expect(screen.getByText('/ws/dir-7')).toBeTruthy();
    expect(screen.queryByText('/ws/dir-8')).toBeNull();
  });

  it('clips a rule row to the width the window charges for it', () => {
    // A rule raw wider than the row wraps into a second physical row the
    // window charged as one; ink truncates the label, and so does the port.
    // 日本語
    // 行幅より長いルール文字列は 2 行目に折り返すが、ウィンドウ計算では 1 行として扱っている。
    // Ink 版はラベルを切り詰めて（truncate）おり、この移植版（port）も同様に切り詰めることを確認する。
    mocks.state.width = 80;
    const longRule = `WebFetch(domain:${'a'.repeat(70)})`;
    render(
      <OpenTuiPermissionsDialog
        rules={[
          {
            raw: longRule,
            toolName: 'WebFetch',
            type: 'allow' as const,
            scope: 'user',
          },
        ]}
        directories={[]}
        initialDirectories={[]}
        onAddRule={vi.fn()}
        onDeleteRule={vi.fn()}
        onAddDirectory={vi.fn()}
        onRemoveDirectory={vi.fn()}
        onExit={vi.fn()}
      />,
    );

    const row = screen.getByText(/^WebFetch\(domain:/);
    // Area width 76, minus the `›` box (2) and the one-digit number box (3).
    // 日本語: 領域幅 76 から、`›` のボックス（2）と 1 桁の番号ボックス（3）を引いた 71 桁以内に収まる。
    expect(getCachedStringWidth(row.textContent ?? '')).toBeLessThanOrEqual(71);
    expect(row.textContent).toMatch(/…$/);
  });
});

// 【補足】1 回の読み取りで文字列と Enter が同時に届いても、入力済みの最新バッファが送信されることを検証する。
describe('OpenTuiPermissionsDialog text-field bursts', () => {
  it('submits the rule a burst typed in, not the empty buffer it started from', () => {
    const { onAddRule } = renderDialog();
    openRuleInput();

    burst([...'WebFetch'.split('').map(text), ENTER]);

    expect(screen.queryByText('Enter permission rule…')).toBeNull();
    expect(screen.getByText('Where should this rule be saved?')).toBeTruthy();
    // The scope step then reports the whole burst as the rule text.
    // 日本語: 続くスコープ選択ステップでは、バースト全体がルール文字列として渡される。
    press(ENTER);
    expect(onAddRule).toHaveBeenCalledWith(
      'WebFetch',
      'allow',
      SettingScope.Workspace,
    );
  });

  it('edits inside a burst: a trailing character and its backspace cancel out', () => {
    const { onAddRule } = renderDialog();
    openRuleInput();

    burst([...'WebFetchx'.split('').map(text), { name: 'backspace' }, ENTER]);

    expect(screen.getByText('Where should this rule be saved?')).toBeTruthy();
    press(ENTER);
    expect(onAddRule).toHaveBeenCalledWith(
      'WebFetch',
      'allow',
      SettingScope.Workspace,
    );
  });

  it('validates the whole pasted path, not the empty buffer', () => {
    const { onAddDirectory } = renderDialog();
    openDirInput();

    burst([text('.'), ENTER]);

    expect(onAddDirectory).toHaveBeenCalledTimes(1);
    expect(onAddDirectory).toHaveBeenCalledWith(
      fs.realpathSync(nodePath.resolve('.')),
    );
    expect(screen.queryByText('Enter directory path…')).toBeNull();
  });
});

// 【補足】キー列を処理した直後、同じ読み取りの中で貼り付けイベントも届く状況を再現するヘルパー。
function readWithTrailingPaste(keys: RawKey[], value: string) {
  act(() => {
    for (const key of keys)
      for (const handler of [...mocks.state.keyboardHandlers]) handler(key);
    for (const handler of [...mocks.state.pasteHandlers]) {
      handler({ bytes: Buffer.from(value), preventDefault: vi.fn() });
    }
  });
}

// 【補足】フォームの「所有権（ownership）」の検証: 送信・キャンセル・Tab 補完などで状態が切り替わった後、
// 同じ読み取りに残っていた後続キーや貼り付けが、切り替わる前のフォームに書き込まれないことを確認する。
describe('Permissions field ownership across reads', () => {
  it('keeps a submitted rule unchanged by trailing keys and paste in the same read', () => {
    const { onAddRule } = renderDialog();
    openRuleInput();
    readWithTrailingPaste(
      [...'WebFetch'.split('').map(text), ENTER, text('X')],
      'PASTE',
    );
    expect(screen.getByText('Where should this rule be saved?')).toBeTruthy();
    expect(onAddRule).not.toHaveBeenCalled();
    press(ENTER);
    expect(onAddRule).toHaveBeenCalledExactlyOnceWith(
      'WebFetch',
      'allow',
      SettingScope.Workspace,
    );
  });

  it('does not reopen or edit a cancelled form from trailing input in one read', () => {
    const { onAddRule } = renderDialog();
    openRuleInput();
    readWithTrailingPaste([{ name: 'escape' }, ENTER, text('X')], 'PASTE');
    expect(screen.queryByText('Where should this rule be saved?')).toBeNull();
    expect(screen.queryByText('Enter permission rule…')).toBeNull();
    expect(onAddRule).not.toHaveBeenCalled();
    press(ENTER);
    expect(screen.getByText('Enter permission rule…')).toBeTruthy();
  });

  it('does not submit the old path when Tab and Enter share a read', () => {
    // 【補足】実ファイルシステムに一時ディレクトリを作り、Tab 補完の候補（alpha/）を出させる。
    // Tab で補完が適用された直後の Enter は古いパスを送信せず、補完後の値で次の Enter を待つべき。
    const parent = fs.mkdtempSync(nodePath.join(tmpdir(), 'permission-tab-'));
    fs.mkdirSync(nodePath.join(parent, 'alpha'));
    try {
      const { onAddDirectory } = renderDialog();
      openDirInput();
      burst((parent + '/').split('').map(text));
      expect(screen.getByText(/^alpha\/\s+directory$/)).toBeTruthy();
      burst([TAB, ENTER]);
      expect(onAddDirectory).not.toHaveBeenCalled();
      expect(screen.getByText('Add directory to workspace')).toBeTruthy();
      press(ENTER);
      expect(onAddDirectory).toHaveBeenCalledExactlyOnceWith(
        fs.realpathSync(nodePath.join(parent, 'alpha')),
      );
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  it('keeps an invalid rule editable so it can be repaired', () => {
    const { onAddRule } = renderDialog();
    openRuleInput();
    readWithTrailingPaste([], 'Bash(');
    // 【補足】括弧の閉じていないルールは検証エラーになるが、入力値は残り、続けて修正できることを確認する。
    press(ENTER);
    expect(
      screen.getByText(/Malformed rule: unbalanced parentheses/),
    ).toBeTruthy();
    expect(onAddRule).not.toHaveBeenCalled();
    burst([...'ls)'.split('').map(text), ENTER]);
    expect(screen.getByText('Bash(ls)')).toBeTruthy();
    press(ENTER);
    expect(onAddRule).toHaveBeenCalledExactlyOnceWith(
      'Bash(ls)',
      'allow',
      SettingScope.Workspace,
    );
  });

  it('completes the prefix a same-read character typed, not the painted list', () => {
    const parent = fs.mkdtempSync(
      nodePath.join(tmpdir(), 'permission-same-read-tab-'),
    );
    fs.mkdirSync(nodePath.join(parent, 'alpha'));
    fs.mkdirSync(nodePath.join(parent, 'beta'));
    try {
      const { onAddDirectory } = renderDialog();
      openDirInput();
      burst((parent + '/').split('').map(text));
      expect(screen.getByText(/^alpha\/\s+directory$/)).toBeTruthy();
      expect(screen.getByText(/^beta\/\s+directory$/)).toBeTruthy();
      // 'b' and Tab share one read, so the handler still sees the render that
      // painted alpha first. Dropping the Tab loses the key; selecting from
      // that painted list applies alpha over the b the user just typed.
      // 日本語
      // 'b' と Tab が同じ読み取りに入っているため、ハンドラーから見える画面はまだ alpha が先頭の候補リストのまま。
      // Tab を捨てるとキーが失われ、描画済みリストから選ぶとユーザーが直前に打った b を無視して alpha が適用されてしまう。
      // 正しくは「同じ読み取りで入力された接頭辞 b」で補完し、beta が選ばれること。
      burst([text('b'), TAB]);
      press(ENTER);
      expect(onAddDirectory).toHaveBeenCalledExactlyOnceWith(
        fs.realpathSync(nodePath.join(parent, 'beta')),
      );
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  it('clears a prior directory error when Tab accepts a real completion', () => {
    const parent = fs.mkdtempSync(
      nodePath.join(tmpdir(), 'permission-error-tab-'),
    );
    fs.mkdirSync(nodePath.join(parent, 'alpha'));
    try {
      const { onAddDirectory } = renderDialog();
      openDirInput();
      // 【補足】存在しないパスで Enter → エラー表示。その後 Tab で実在する補完を受け入れたらエラーが消えることを確認する。
      burst([...(parent + '/alph').split('').map(text), ENTER]);
      expect(screen.getByText('Directory does not exist.')).toBeTruthy();
      expect(screen.getByText(/^alpha\/\s+directory$/)).toBeTruthy();
      burst([TAB, ENTER]);
      expect(screen.queryByText('Directory does not exist.')).toBeNull();
      expect(onAddDirectory).not.toHaveBeenCalled();
      press(ENTER);
      expect(onAddDirectory).toHaveBeenCalledExactlyOnceWith(
        fs.realpathSync(nodePath.join(parent, 'alpha')),
      );
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  it('keeps an invalid directory editable so it can be repaired', () => {
    const parent = fs.mkdtempSync(
      nodePath.join(tmpdir(), 'permission-repair-'),
    );
    try {
      const { onAddDirectory } = renderDialog();
      openDirInput();
      // 【補足】Ctrl+A（行頭へ）と Ctrl+K（行末まで削除）で入力を消して、正しいパスに書き直せることを確認する。
      burst([...(parent + '-missing').split('').map(text), ENTER]);
      expect(onAddDirectory).not.toHaveBeenCalled();
      expect(screen.getByText('Add directory to workspace')).toBeTruthy();
      burst([
        { name: 'a', ctrl: true },
        { name: 'k', ctrl: true },
        ...parent.split('').map(text),
        ENTER,
      ]);
      expect(onAddDirectory).toHaveBeenCalledExactlyOnceWith(
        fs.realpathSync(parent),
      );
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  it('does not Tab-select a candidate hidden by the region height', () => {
    const parent = fs.mkdtempSync(
      nodePath.join(tmpdir(), 'permission-height-'),
    );
    fs.mkdirSync(nodePath.join(parent, 'alpha'));
    try {
      // 【補足】高さ 12 では補完候補が描画されない。描画されていない候補を Tab で選択してはいけない。
      const { onAddDirectory } = renderDialog(12);
      openDirInput();
      burst((parent + '/').split('').map(text));
      expect(screen.queryByText(/^alpha\/\s+directory$/)).toBeNull();
      press({ name: 'down' });
      press(TAB);
      press(ENTER);
      // Explicit Enter still adds the typed parent; it must not select hidden alpha.
      // 日本語: 明示的な Enter は入力済みの親ディレクトリを追加する。隠れている alpha を選んではならない。
      expect(onAddDirectory).toHaveBeenCalledExactlyOnceWith(
        fs.realpathSync(parent),
      );
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });
});

// 【補足】画面幅を極端に狭く（4 桁）して入力欄が隠れている間のキー・貼り付けは無視し、
// 幅を戻したら以前に受け付けた値が復元されることを検証する（見えない入力欄への誤入力を防ぐ）。
describe('Permissions input resize ownership', () => {
  it('ignores hidden directory input and restores its accepted value when widened', () => {
    const parent = fs.mkdtempSync(
      nodePath.join(tmpdir(), 'permission-narrow-'),
    );
    fs.mkdirSync(nodePath.join(parent, 'alpha'));
    try {
      mocks.state.width = 100;
      const onAddDirectory = vi.fn();
      const props = {
        rules: [],
        directories: [],
        initialDirectories: [],
        onAddRule: vi.fn(),
        onDeleteRule: vi.fn(),
        onAddDirectory,
        onRemoveDirectory: vi.fn(),
        onExit: vi.fn(),
      };
      const view = render(<OpenTuiPermissionsDialog {...props} />);
      openDirInput();
      burst((parent + '/').split('').map(text));
      expect(view.container.textContent).toContain(nodePath.basename(parent));
      expect(screen.getByText(/^alpha\/\s+directory$/)).toBeTruthy();
      mocks.state.width = 4;
      view.rerender(<OpenTuiPermissionsDialog {...props} />);
      expect(view.container.textContent).not.toContain(
        nodePath.basename(parent),
      );
      expect(screen.queryByText(/^alpha\/\s+directory$/)).toBeNull();
      readWithTrailingPaste(
        [{ name: 'down' }, TAB, ENTER, ...'TAINT'.split('').map(text)],
        'PASTE_TAINT',
      );
      expect(onAddDirectory).not.toHaveBeenCalled();
      mocks.state.width = 100;
      view.rerender(<OpenTuiPermissionsDialog {...props} />);
      expect(view.container.textContent).toContain(nodePath.basename(parent));
      expect(view.container.textContent).not.toContain('TAINT');
      press(ENTER);
      expect(onAddDirectory).toHaveBeenCalledExactlyOnceWith(
        fs.realpathSync(parent),
      );
    } finally {
      mocks.state.width = 100;
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });
});

// 【補足】保存コールバック（onAddDirectory）が例外を投げても、ダイアログが壊れずに編集を続けたり
// Escape で戻ったりできることを検証する。例外自体は呼び出し元へ伝播する（toThrow）。
it('keeps directory editing and Escape available after its save callback throws', () => {
  const parent = fs.mkdtempSync(
    nodePath.join(tmpdir(), 'permission-save-error-'),
  );
  fs.mkdirSync(nodePath.join(parent, 'alpha'));
  try {
    const { onAddDirectory } = renderDialog();
    const error = new Error('owned directory save failure');
    onAddDirectory.mockImplementation(() => {
      throw error;
    });
    openDirInput();
    burst(parent.split('').map(text));
    expect(() => press(ENTER)).toThrow(error);
    expect(onAddDirectory).toHaveBeenNthCalledWith(1, fs.realpathSync(parent));
    expect(screen.getByText('Enter the path to the directory:')).toBeTruthy();
    burst('/alpha'.split('').map(text));
    expect(() => press(ENTER)).toThrow(error);
    expect(onAddDirectory).toHaveBeenCalledTimes(2);
    expect(onAddDirectory).toHaveBeenNthCalledWith(
      2,
      fs.realpathSync(nodePath.join(parent, 'alpha')),
    );
    press({ name: 'escape', sequence: '\x1b' });
    expect(screen.queryByText('Enter the path to the directory:')).toBeNull();
    expect(screen.getByText('Add directory…')).toBeTruthy();
    expect(onAddDirectory).toHaveBeenCalledTimes(2);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

// 【補足】入力欄での Ctrl+C は「入力のクリア」として働く。同じ読み取り内のクリア後の入力が
// 正しく反映されること、Ctrl+Z で 1 回の編集として取り消せることを検証する。
describe('Permissions TextInput Ctrl+C ownership', () => {
  it('submits only replacement rule text after a same-read clear', () => {
    const { onAddRule } = renderDialog();
    openRuleInput();
    burst([
      ...'WebFetch'.split('').map(text),
      { name: 'c', ctrl: true, sequence: '\x03' },
      ...'Read'.split('').map(text),
      ENTER,
    ]);
    press(ENTER);
    expect(onAddRule).toHaveBeenCalledExactlyOnceWith(
      'Read',
      'allow',
      SettingScope.Workspace,
    );
  });

  it('undoes a clear as one edit before a same-read submit', () => {
    const { onAddRule } = renderDialog();
    openRuleInput();
    burst([
      ...'WebFetch'.split('').map(text),
      { name: 'c', ctrl: true, sequence: '\x03' },
      { name: 'z', ctrl: true, sequence: '\x1a' },
      ENTER,
    ]);
    press(ENTER);
    expect(onAddRule).toHaveBeenCalledExactlyOnceWith(
      'WebFetch',
      'allow',
      SettingScope.Workspace,
    );
  });

  it('validates the replacement directory after a same-read clear', () => {
    const { onAddDirectory } = renderDialog();
    openDirInput();
    burst([
      ...'definitely-missing-directory'.split('').map(text),
      { name: 'c', ctrl: true, sequence: '\x03' },
      text('.'),
      ENTER,
    ]);
    expect(onAddDirectory).toHaveBeenCalledExactlyOnceWith(
      fs.realpathSync(nodePath.resolve('.')),
    );
  });
});

// 【補足】ルール入力欄での貼り付けの消費（preventDefault）を検証する:
// 空の貼り付けは消費しない、受け付けた貼り付けは 1 回だけ消費、送信後（フォーム確定後）の貼り付けは消費しない。
it('witnesses accepted, empty and settled rule paste consumption', () => {
  const { onAddRule } = renderDialog();
  openRuleInput();
  const emit = (value: string) => {
    const event = { bytes: Buffer.from(value), preventDefault: vi.fn() };
    act(() => {
      for (const handler of [...mocks.state.pasteHandlers]) handler(event);
    });
    return event;
  };
  expect(emit('').preventDefault).not.toHaveBeenCalled();
  expect(emit('WebFetch').preventDefault).toHaveBeenCalledTimes(1);
  press(ENTER);
  expect(emit('TAIL').preventDefault).not.toHaveBeenCalled();
  press(ENTER);
  expect(onAddRule).toHaveBeenCalledExactlyOnceWith(
    'WebFetch',
    'allow',
    SettingScope.Workspace,
  );
});
