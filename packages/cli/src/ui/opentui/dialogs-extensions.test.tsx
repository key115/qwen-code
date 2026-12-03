/** @jsxImportSource @opentui/react */
// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Component wiring tests for the OpenTUI /extensions dialog management keys
 * (audit 01 G-4 / 05 G-12). The native renderer (Bun/FFI) is exercised by
 * the PTY gate; here the OpenTUI hooks/jsx runtime are faked (same harness
 * family as dialogs-auth.test.tsx — with a mount-stable useKeyboard so the
 * dialog's several parallel keyboard consumers can be driven at once) and
 * the tests verify the footer-promised keys end-to-end through the dialog
 * state machine:
 *
 *  - Installed list: ↑↓ navigate, Space toggle, f favorite, Enter details;
 *  - detail view: action list, scope select, y/n uninstall confirm,
 *    mark-update surfacing "Update Now";
 *  - Esc walks back one level (detail → list → close);
 *  - Discover/Sources degrade honestly (no fake keys, no fake loading).
 *
 * 日本語
 * OpenTUI 版 /extensions ダイアログの管理キー操作に関するコンポーネント配線テスト
 * （監査項目 01 G-4 / 05 G-12）。ネイティブレンダラー（Bun/FFI）は PTY ゲート（実端末を使う E2E）で
 * 検証するので、ここでは OpenTUI のフック群と JSX ランタイムを偽物に差し替える
 * （dialogs-auth.test.tsx と同系統のテストハーネスだが、ダイアログ内で複数の
 * キーボード受信者が並行して動くため、マウント中は登録が安定する useKeyboard を使う）。
 * そのうえで、フッターに表示しているキーが本当に機能するかを、ダイアログの状態機械を通して端から端まで確認する:
 *
 *  - インストール済み一覧: ↑↓ で移動、Space で有効/無効切替、f でお気に入り、Enter で詳細表示
 *  - 詳細ビュー: アクション一覧、スコープ選択、y/n によるアンインストール確認、
 *    更新チェック（mark-update）で「Update Now」が現れること
 *  - Esc で 1 段階ずつ戻る（詳細 → 一覧 → 閉じる）
 *  - Discover/Sources タブは正直に機能縮退する（実装していないキーを案内しない、偽のローディングも出さない）
 */

// 【補足】このファイルの役割: dialogs-extensions.tsx の OpenTuiExtensionsDialog（拡張機能の管理画面）と、
// タブ定義・フッター文言などの補助関数をテストする。OpenTUI 本体はネイティブ実装（Bun/FFI）で
// Node 上の vitest では動かないため、<box>/<text> を <div>/<span> に置き換える偽の JSX ランタイムと、
// キーイベントを手動で配信できる偽 useKeyboard を用意し、@testing-library/react で DOM として検証する。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { render, screen } from '@testing-library/react';

// 【補足】vi.hoisted() は vi.mock() より先に評価される（vi.mock はファイル先頭へ巻き上げられる）ため、
// モック工場関数から参照する共有状態はここで作る必要がある。
// state.keyboardHandlers: 現在マウントされている全キーボード受信者。broadcast() がここへキーを配る。
// state.width: useTerminalDimensions が返す端末幅（折り返し計算のテストで狭くする）。
const mocks = vi.hoisted(() => {
  const state = {
    keyboardHandlers: [] as Array<(key: unknown) => void>,
    width: 100,
  };
  // Shared fake jsx runtime (box→div, text→span); built inside hoisted so
  // neither mock factory needs an internal-module import.
  // 日本語
  // 共有の偽 JSX ランタイム（box→div、text→span）。hoisted の内側で作るので、
  // どちらのモック工場も内部モジュールを import する必要がない。
  // 【補足】box/text は props（OpenTUI 固有のスタイル属性）を捨てて子要素だけ残す。
  // それ以外（関数コンポーネント等）は通常の React.createElement に渡す。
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
        return React.createElement(
          type === 'box' ? 'div' : 'span',
          key === undefined ? null : { key },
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

// 【補足】@opentui/core はネイティブ依存なので、ダイアログが参照する最小限の値だけを差し替える。
vi.mock('@opentui/core', () => ({
  SyntaxStyle: { fromStyles: () => ({}) },
  MouseButton: { LEFT: 0 },
}));

// 【補足】@opentui/react のフックを偽物にする。useAppContext は共通テストユーティリティ
// （test-utils/opentui-catalog.ts）のものを使い、同じ keyboardHandlers に接続する。
vi.mock('@opentui/react', async () => {
  const React = await import('react');
  return {
    useAppContext: (
      await import('../../test-utils/opentui-catalog.js')
    ).catalogAppContext(mocks.state.keyboardHandlers),
    // Mount-stable registration: the wrapper is registered once per consumer
    // and always invokes the latest handler closure — the real renderer's
    // semantics — so a key event can be broadcast to every mounted consumer.
    // 日本語
    // マウント中は登録が変わらない方式: 受信者ごとにラッパーを 1 回だけ登録し、
    // 常に最新のハンドラ（クロージャ）を呼ぶ。これは実レンダラーと同じ意味論で、
    // 1 つのキーイベントをマウント中の全受信者へ一斉配信できるようにするため。
    // 【補足】useEffect の依存配列が [] なので登録はマウント時の 1 回だけ、アンマウント時に解除される。
    useKeyboard: (handler: (key: unknown) => void) => {
      const ref = React.useRef(handler);
      ref.current = handler;
      React.useEffect(() => {
        const fn = (key: unknown) => ref.current(key);
        mocks.state.keyboardHandlers.push(fn);
        return () => {
          const index = mocks.state.keyboardHandlers.indexOf(fn);
          if (index >= 0) mocks.state.keyboardHandlers.splice(index, 1);
        };
      }, []);
    },
    useRenderer: () => ({
      addInputHandler: () => {},
      removeInputHandler: () => {},
    }),
    useTerminalDimensions: () => ({ width: mocks.state.width, height: 40 }),
  };
});

// 【補足】JSX ランタイム（.tsx をコンパイルした結果が呼ぶ jsx() 関数）を偽物に差し替える。
// 1 行目の @jsxImportSource @opentui/react により、このファイルの JSX はここを経由する。
vi.mock('@opentui/react/jsx-runtime', () => mocks.buildJsxRuntime());

vi.mock('@opentui/react/jsx-dev-runtime', () => mocks.buildJsxRuntime());

// 【補足】テーマ色 C は Proxy で「どの色名でも #ffffff を返す」オブジェクトにする（色の値自体は検証対象外）。
vi.mock('./theme.js', () => ({
  C: new Proxy({}, { get: () => '#ffffff' }),
}));

import {
  EXTENSIONS_TAB_ORDER,
  EXTENSIONS_TABS,
  extensionsFooterHint,
  extensionsStatusColor,
  extensionsTabLabel,
  OpenTuiExtensionsDialog,
  type ExtensionRow,
} from './dialogs-extensions.js';
import { C } from './theme.js';

// 【補足】タブの id・順序・ラベル・フッター文言・ステータス色が、元のシェル（ink 版）と一致するかを確認する。
describe('extensions tabs (shell parity)', () => {
  it('keeps the original tab ids and order', () => {
    expect(EXTENSIONS_TABS).toEqual({
      INSTALLED: 'installed',
      DISCOVER: 'discover',
      SOURCES: 'sources',
    });
    expect([...EXTENSIONS_TAB_ORDER]).toEqual([
      'installed',
      'discover',
      'sources',
    ]);
  });

  it('labels tabs like the original TabBar', () => {
    expect(extensionsTabLabel('installed')).toBe('Installed');
    expect(extensionsTabLabel('discover')).toBe('Discover');
    expect(extensionsTabLabel('sources')).toBe('Sources');
  });

  it('keeps the original Installed hint; Discover/Sources get an honest one', () => {
    expect(extensionsFooterHint('installed')).toBe(
      '↑↓ navigate · Space enable/disable · f favorite · Enter details · Esc close',
    );
    // The ink hints promise keys this renderer does not implement; repeating
    // them would be a lie, so the degraded tabs say what they actually do.
    // 日本語
    // ink 版のヒントは、このレンダラーが実装していないキーを案内している。それをそのまま
    // 表示するのは嘘になるので、機能縮退したタブでは実際にできる操作だけを表示する。
    expect(extensionsFooterHint('discover')).toBe(
      'Tab / ←→ to switch · Esc to close',
    );
    expect(extensionsFooterHint('sources')).toBe(
      'Tab / ←→ to switch · Esc to close',
    );
  });

  it('maps status types onto the shared palette', () => {
    expect(extensionsStatusColor({ type: 'error', text: '' })).toBe(C.red);
    expect(extensionsStatusColor({ type: 'warning', text: '' })).toBe(C.yellow);
    expect(extensionsStatusColor({ type: 'success', text: '' })).toBe(C.green);
    expect(extensionsStatusColor({ type: 'info', text: '' })).toBe(C.dim);
  });
});

// 【補足】OpenTUI の KeyEvent に似た形のオブジェクトを作るヘルパー。overrides で name/sequence 等を上書きする。
function baseKeyEvent(overrides: Record<string, unknown> = {}) {
  return {
    name: 'a',
    sequence: 'a',
    ctrl: false,
    meta: false,
    shift: false,
    option: false,
    super: false,
    hyper: false,
    eventType: 'press',
    preventDefault: () => {},
    stopPropagation: () => {},
    ...overrides,
  };
}

// The real renderer dispatches one key event synchronously to every
// consumer: each handler sees the state as of the event, not the state the
// previous handler just produced. A single act keeps that semantics —
// flushing between handlers would let a later consumer react to a view
// transition the same event already caused.
// 日本語
// 実レンダラーは 1 つのキーイベントを全受信者へ同期的に配信する。各ハンドラが見るのは
// 「イベント発生時点の状態」であり、直前のハンドラが作った状態ではない。1 回の act にまとめることで
// その意味論を保つ。ハンドラ間で状態を反映（flush）してしまうと、同じイベントがすでに起こした
// 画面遷移に、後の受信者が反応できてしまう（例: Enter で詳細を開いた直後に、詳細側の Enter も発火する）。
// 【補足】act() は React の状態更新を確定させてから戻る仕組み。配列をコピー（[...]）しているのは、
// 配信中にアンマウントでハンドラ配列が変わっても反復が壊れないようにするため。
async function broadcast(key: Record<string, unknown>): Promise<void> {
  await act(async () => {
    for (const handler of [...mocks.state.keyboardHandlers]) {
      handler(baseKeyEvent(key));
    }
  });
}

// 【補足】キー名だけ指定して押す簡易版。sequence 省略時は name と同じ文字列を使う。
async function press(name: string, sequence?: string): Promise<void> {
  await broadcast({ name, sequence: sequence ?? name });
}

// 【補足】テスト用の拡張機能 2 件。ext-a は有効・お気に入り・バージョン等の詳細あり、ext-b は無効でプロジェクトスコープ。
const ROWS: ExtensionRow[] = [
  {
    key: 'ext-a',
    label: 'ext-a',
    meta: '/x/a',
    enabled: true,
    favorite: true,
    scope: 'user',
    version: '1.0.0',
    components: '2 MCP',
  },
  {
    key: 'ext-b',
    label: 'ext-b',
    meta: '/x/b',
    enabled: false,
    scope: 'project',
  },
];

// 【補足】ダイアログを描画し、呼び出し検証用のモック関数（vi.fn()）を返すヘルパー。
// onRowAction は一覧画面での操作（toggle/favorite）、onDetailAction は詳細画面での操作を受け取るコールバック。
function renderDialog(overrides?: {
  rows?: ExtensionRow[];
  busy?: boolean;
  onDetailAction?: ReturnType<typeof vi.fn>;
  status?: { type: 'error' | 'warning' | 'success' | 'info'; text: string };
  availableTerminalHeight?: number;
}) {
  const onClose = vi.fn();
  const onRowAction = vi.fn();
  const onDetailAction = overrides?.onDetailAction ?? vi.fn();
  render(
    <OpenTuiExtensionsDialog
      onClose={onClose}
      rowsByTab={{ [EXTENSIONS_TABS.INSTALLED]: overrides?.rows ?? ROWS }}
      onRowAction={onRowAction}
      onDetailAction={onDetailAction}
      busy={overrides?.busy}
      status={overrides?.status}
      availableTerminalHeight={overrides?.availableTerminalHeight}
    />,
  );
  return { onClose, onRowAction, onDetailAction };
}

// 【補足】6 件の行。表示領域を狭めたときに何件目まで表示されるかを確認するために使う。
const SIX_ROWS: ExtensionRow[] = [
  'ext-a',
  'ext-b',
  'ext-c',
  'ext-d',
  'ext-e',
  'ext-f',
].map((key) => ({ key, label: key, enabled: true, scope: 'user' }));

// 【補足】領域（region）の高さ予算テスト。availableTerminalHeight で高さを制限したとき、
// 折り返すフッターやステータス行の分まで正しく差し引き、ダイアログ枠が領域からはみ出さないことを確認する。
describe('OpenTuiExtensionsDialog region budget', () => {
  beforeEach(() => {
    mocks.state.keyboardHandlers.length = 0;
    mocks.state.width = 100;
  });

  it('charges the footer hint the rows it wraps into at a narrow width', () => {
    // At a forty-column terminal the 75-column installed footer hint wraps
    // to three rows, so the measured chrome is eight, not the flat six: a
    // twelve-row region pays the scroll arrows and two rows, where the flat
    // count paid four — and the unshrinkable frame grew two rows past the
    // region.
    // 日本語
    // 40 桁の端末では、インストール済みタブの 75 桁のフッターヒントが 3 行に折り返すので、
    // 測定した chrome（枠部分）は固定の 6 ではなく 8 になる。12 行の領域ではスクロール矢印と 2 行を払う。
    // 固定値で数えていた頃は 4 行分を払ってしまい、縮められない枠が領域より 2 行はみ出していた。
    mocks.state.width = 40;
    renderDialog({ rows: SIX_ROWS, availableTerminalHeight: 12 });
    expect(screen.getByText('ext-b')).toBeTruthy();
    expect(screen.queryByText('ext-c')).toBeNull();
  });

  it('charges the status line the rows it wraps into at a narrow width', () => {
    // The status run paints unclipped below the list; at a forty-column
    // terminal this one wraps to two rows, so the measured chrome pays it
    // and the list loses the row, where the flat status ? 8 : 6 charge let
    // the frame grow one row past the region.
    // 日本語
    // ステータス表示は一覧の下に切り詰めずに描画される。40 桁の端末ではこの文言が 2 行に折り返すので、
    // 測定した chrome にその分を含め、一覧が 1 行減る。以前の「status があれば 8、なければ 6」という
    // 固定の数え方では、枠が領域より 1 行はみ出していた。
    mocks.state.width = 40;
    renderDialog({
      rows: SIX_ROWS,
      availableTerminalHeight: 12,
      status: {
        type: 'success',
        text: 'Extension ext-a updated successfully, reload to apply',
      },
    });
    // chrome: 5 fixed + 1 status margin + 2 status rows + 3 hint rows = 11,
    // leaving the list one row.
    // chrome: 固定 5 + ステータス前の余白 1 + ステータス 2 行 + ヒント 3 行 = 11 で、一覧には 1 行だけ残る。
    expect(screen.getByText('ext-a')).toBeTruthy();
    expect(screen.queryByText('ext-b')).toBeNull();
  });

  it('clips an installed row label to the columns its one-row charge owns', () => {
    // The row is charged one physical row, but the label painted whole
    // beside the trailing status run. At a forty-column terminal the frame's
    // content is 32 columns, the row owns 30 of them past DialogSelect's
    // indicator box, and ` (active)` takes 9 — so a 28-column npm-style name
    // wrapped the row into two, the unshrinkable frame grew past the region,
    // and the region's tail clip ate the footer and the highlighted row.
    // 日本語
    // 行の高さは物理 1 行として数えているのに、ラベルは末尾のステータス表示の横に省略なしで描画されていた。
    // 40 桁の端末では枠の内側は 32 桁、DialogSelect の選択インジケータ分を除くと行が使えるのは 30 桁で、
    // ` (active)` が 9 桁を使う。そのため 28 桁の npm 風の名前で行が 2 行に折り返し、縮められない枠が
    // 領域からはみ出して、領域の末尾切り詰めでフッターとハイライト行が消えていた。
    // 今は割り当て幅でラベルを切り詰め、末尾に「…」を付けることを確認する。
    mocks.state.width = 40;
    renderDialog({
      rows: [
        {
          key: 'long',
          label: 'qwen-code-context-mcp-server',
          enabled: true,
          scope: 'user',
        },
        { key: 'ext-b', label: 'ext-b', enabled: true, scope: 'user' },
      ],
      availableTerminalHeight: 24,
    });
    expect(screen.getByText('qwen-code-context-mc…')).toBeTruthy();
    expect(screen.getByText('ext-b')).toBeTruthy();
  });
});

// 【補足】管理キー操作のテスト（#44 は対応 Issue/タスク番号）。各テスト前にキーボード受信者を空にし、
// 前のテストのハンドラが残って誤配信されないようにする。
describe('OpenTuiExtensionsDialog management keys (#44)', () => {
  beforeEach(() => {
    mocks.state.keyboardHandlers.length = 0;
    mocks.state.width = 100;
  });

  it('renders the installed rows with their status', () => {
    renderDialog();
    expect(screen.getByText('ext-a')).toBeTruthy();
    expect(screen.getByText('ext-b')).toBeTruthy();
    expect(screen.getByText(/active/)).toBeTruthy();
    expect(screen.getByText(/disabled/)).toBeTruthy();
  });

  // 【補足】Space は toggle、f は favorite として onRowAction がハイライト行（先頭 = ROWS[0]）付きで呼ばれる。
  it('Space toggles the highlighted row and f favorites it', async () => {
    const { onRowAction } = renderDialog();
    await press('space', ' ');
    expect(onRowAction).toHaveBeenCalledWith(ROWS[0], 'toggle');
    await press('f', 'f');
    expect(onRowAction).toHaveBeenCalledWith(ROWS[0], 'favorite');
  });

  // 【補足】busy（拡張の有効化・無効化などの変更処理が実行中）の間はキー操作を無視し、二重実行を防ぐ。
  it('ignores Space/f while a mutation is in flight', async () => {
    const { onRowAction } = renderDialog({ busy: true });
    await press('space', ' ');
    await press('f', 'f');
    expect(onRowAction).not.toHaveBeenCalled();
  });

  it('↑↓ moves the highlight and Space acts on the new row', async () => {
    const { onRowAction } = renderDialog();
    await press('down');
    await press('space', ' ');
    expect(onRowAction).toHaveBeenCalledWith(ROWS[1], 'toggle');
    await press('up');
    await press('space', ' ');
    expect(onRowAction).toHaveBeenLastCalledWith(ROWS[0], 'toggle');
  });

  it('Enter opens the detail view with the info panel and actions', async () => {
    renderDialog();
    await press('return');
    expect(screen.getByText('ext-a')).toBeTruthy();
    expect(screen.getByText('1.0.0')).toBeTruthy();
    expect(screen.getByText('Disable')).toBeTruthy();
    // ext-a is a favorite already, so the action reads "Remove".
    // ext-a はすでにお気に入りなので、アクション名は「Remove」になる。
    expect(screen.getByText('Remove from Favorites')).toBeTruthy();
    expect(screen.getByText('Change scope')).toBeTruthy();
    expect(screen.getByText('Mark for Update')).toBeTruthy();
    expect(screen.getByText('Uninstall')).toBeTruthy();
  });

  // 【補足】詳細画面のアクション一覧は Disable → Favorite → Change scope → Mark for Update → Uninstall の順。
  it('detail Enter runs the highlighted action; Esc walks back to list then closes', async () => {
    const { onDetailAction, onClose } = renderDialog();
    await press('return'); // list → detail （一覧から詳細へ）
    await press('return'); // detail: Disable (highlighted) （詳細: Disable（ハイライト中）を実行）
    expect(onDetailAction).toHaveBeenCalledWith(ROWS[0], 'toggle');
    await press('escape'); // detail → list （詳細から一覧へ）
    await press('escape'); // list → close （一覧から閉じる）
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('scope select runs change-scope with the chosen scope', async () => {
    const { onDetailAction } = renderDialog();
    await press('return'); // → detail （詳細へ）
    await press('down'); // favorite （お気に入り）
    await press('down'); // change-scope （スコープ変更）
    await press('return'); // → scope-select （スコープ選択へ）
    expect(screen.getByText('Global (User Scope)')).toBeTruthy();
    expect(screen.getByText('Project (Workspace)')).toBeTruthy();
    await press('return'); // select user (highlighted) （ユーザースコープ（ハイライト中）を選択）
    expect(onDetailAction).toHaveBeenCalledWith(
      ROWS[0],
      'change-scope',
      'user',
    );
  });

  it('uninstall confirm: y executes, n backs out to the detail', async () => {
    const { onDetailAction } = renderDialog();
    await press('return'); // → detail （詳細へ）
    await press('down'); // favorite （お気に入り）
    await press('down'); // change-scope （スコープ変更）
    await press('down'); // mark-update （更新チェック）
    await press('down'); // uninstall （アンインストール）
    await press('return'); // → uninstall-confirm （アンインストール確認へ）
    expect(screen.getByText(/Are you sure you want to uninstall/)).toBeTruthy();
    await press('n', 'n'); // back to detail (cursor re-syncs to 0 via resyncKey) （詳細へ戻る（resyncKey によりカーソルは 0 に再同期））
    // Backing out must not uninstall.
    // 確認画面から戻ったときにアンインストールしてはいけない。
    expect(onDetailAction).not.toHaveBeenCalledWith(ROWS[0], 'uninstall');
    // Re-navigate to uninstall (cursor reset by resyncKey on view change).
    // アンインストールまで再度移動する（ビュー切替時に resyncKey でカーソルが戻っているため）。
    await press('down'); // favorite （お気に入り）
    await press('down'); // change-scope （スコープ変更）
    await press('down'); // mark-update （更新チェック）
    await press('down'); // uninstall （アンインストール）
    await press('return'); // re-enter confirm （確認画面に再び入る）
    await press('y', 'y'); // confirm （確定する）
    expect(onDetailAction).toHaveBeenCalledWith(ROWS[0], 'uninstall');
  });

  // 【補足】onDetailAction が 'update-available' を返す Promise を解決すると、詳細画面に「Update Now」が現れる。
  it('mark-update surfaces Update Now when an update is available', async () => {
    const onDetailAction = vi.fn().mockResolvedValue('update-available');
    renderDialog({ onDetailAction });
    await press('return'); // → detail （詳細へ）
    await press('down'); // favorite （お気に入り）
    await press('down'); // change-scope （スコープ変更）
    await press('down'); // mark-update （更新チェック）
    await press('return'); // run check （チェック実行）
    expect(onDetailAction).toHaveBeenCalledWith(ROWS[0], 'mark-update');
    // The async state lands after the promise resolves; flush it.
    // 非同期の状態更新は Promise の解決後に反映されるので、ここで流し込む（flush）。
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByText('Update Now')).toBeTruthy();
  });

  // 【補足】it.each: 同じテストを引数違いで繰り返す（JUnit の @ParameterizedTest に相当）。
  // 1 回目のチェックで update-available → 「Update Now」を実行し、その結果（'up-to-date' か undefined）で
  // 表示が変わるかを確認する。up-to-date なら「Update Now」が消え、undefined（結果不明）なら残る。
  it.each(['up-to-date', undefined] as const)(
    'adopts a settled update state: %s',
    async (state) => {
      const onDetailAction = vi
        .fn()
        .mockResolvedValueOnce('update-available')
        .mockResolvedValueOnce(state);
      renderDialog({ onDetailAction });
      await press('return');
      await press('down');
      await press('down');
      await press('down');
      await press('return');
      expect(screen.getByText('Update Now')).toBeTruthy();
      await press('down');
      await press('return');
      expect(onDetailAction).toHaveBeenLastCalledWith(ROWS[0], 'update');
      expect(screen.queryByText('Update Now') !== null).toBe(
        state === undefined,
      );
    },
  );

  // 【補足】詳細表示中の拡張がリロードで消えた場合（例: 別経路でアンインストール）、
  // 存在しない行の詳細を出し続けず一覧へ戻ることを確認する。rerender で props を差し替えて再現する。
  it('falls back to the list when the open row disappears after a reload', async () => {
    const { rerender } = render(<div />);
    const onClose = vi.fn();
    const onRowAction = vi.fn();
    rerender(
      <OpenTuiExtensionsDialog
        onClose={onClose}
        rowsByTab={{ [EXTENSIONS_TABS.INSTALLED]: ROWS }}
        onRowAction={onRowAction}
      />,
    );
    await press('return'); // → detail on ext-a （ext-a の詳細へ）
    // Reload removes every row (e.g. uninstall): the view falls back.
    // リロードで全行が消える（例: アンインストール）: ビューは一覧に戻る。
    rerender(
      <OpenTuiExtensionsDialog
        onClose={onClose}
        rowsByTab={{ [EXTENSIONS_TABS.INSTALLED]: [] }}
        onRowAction={onRowAction}
      />,
    );
    expect(screen.getByText('No extensions installed.')).toBeTruthy();
  });

  // 【補足】Discover / Sources タブは OpenTUI 版では未実装なので、未実装である旨と、実際に使えるキーだけを表示する。
  it('Discover/Sources degrade honestly (no fake footer hints)', async () => {
    renderDialog();
    await press('tab');
    expect(
      screen.getByText(
        'Discover is not yet available in the OpenTUI renderer.',
      ),
    ).toBeTruthy();
    expect(screen.getByText(/Tab \/ ←→ to switch · Esc to close/)).toBeTruthy();
    await press('tab');
    expect(
      screen.getByText(
        'Marketplace sources are not yet available in the OpenTUI renderer.',
      ),
    ).toBeTruthy();
  });
});
