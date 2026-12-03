/** @jsxImportSource @opentui/react */
// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Session picker parity (ink `SessionPicker`, shared by /resume and /delete):
 * the two-line row, the checkbox column and its commit set, the disabled live
 * session, the implicit-search entry, and the visible-item window. The port
 * used to render one hand-rolled line per session with no checkboxes at all,
 * so /delete could only ever remove the row under the cursor.
 *
 * 日本語
 * セッション選択ダイアログのパリティテスト（ink の `SessionPicker` と同等か。/resume と /delete で共用）。
 * 対象: 2 行構成の行表示、チェックボックス列とその確定セット、選択不可の現在（ライブ）セッション、
 * 文字入力による暗黙の検索開始、そして表示項目の窓（スクロール）。以前の移植版は 1 セッションにつき
 * 手作りの 1 行を描くだけでチェックボックスが全く無かったため、/delete はカーソル下の行しか削除できなかった。
 */

// 【補足】このファイルの役割: session-picker.tsx の OpenTuiSessionPicker（保存済みセッションの一覧から
// 再開・削除の対象を選ぶダイアログ）を jsdom 上で描画し、キー操作と表示を検証する。
// 主な検証範囲:
//  - 基本表示（2 行の行・メタ情報・ヘッダー/検索行の幅切り詰め）、複数選択（Space でチェック、Enter で確定）
//  - 検索（文字入力で検索モード、Esc で解除）、ブランチ絞り込み（Ctrl+B）、ページ読み込み
//  - Space-to-preview: Space で選択中セッションの会話内容をプレビュー表示する機能
//  - 連打（burst）や狭い画面で「見えていない行」を確定してしまわないための安全策
// テストの仕組みは session-rewind.burst.test.tsx と同じ: OpenTUI の <box>/<text> を DOM の
// <div>/<span> に変換する偽の jsx-runtime と、ハンドラーを記録する useKeyboard のモックを使う。

import { act, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionListItem } from '@qwen-code/qwen-code-core/services/sessionService.js';

// 【補足】OpenTUI のキーイベントの最小形。option/super は macOS の修飾キー。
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

// 【補足】vi.hoisted の中身は vi.mock のファクトリーより先に評価されるので、モック間で共有する状態
// （記録したキーハンドラー・端末の幅と高さ）と偽の jsx-runtime 生成関数をここで用意する。
const mocks = vi.hoisted(() => {
  const state = {
    keyboardHandlers: [] as Array<(key: RawKey) => void>,
    width: 100,
    height: 40,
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
        // Layout props are what the structural test reads, and the DOM nodes
        // this mock maps to would drop them: keep the primitives as an
        // attribute.
        // 構造を確認するテストはレイアウト用の props を読むが、このモックが変換する DOM ノードでは
        // それが失われてしまう。そこでプリミティブ値（文字列・数値・真偽値）の props を属性として残しておく。
        // 【補足】data-p 属性に JSON 文字列として保存し、テスト側で JSON.parse して参照する。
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

// 【補足】useKeyboard のモック: コンポーネントごとに 1 度だけハンドラーを登録し、中身は latest ref 経由で
// 常に最新レンダーのハンドラーを呼ぶ（本物と同じ挙動）。登録された関数は press()/burst() から直接呼ぶ。
// useTerminalDimensions はテストから変更できる幅・高さを返し、useRenderer は使わないので null。
vi.mock('@opentui/react', async () => {
  const React = await import('react');
  return {
    useKeyboard: (handler: (key: RawKey) => void) => {
      const latest = React.useRef(handler);
      latest.current = handler;
      const stable = React.useRef<((key: RawKey) => void) | undefined>(
        undefined,
      );
      if (!stable.current) {
        stable.current = (key: RawKey) => latest.current(key);
        mocks.state.keyboardHandlers.push(stable.current);
      }
    },
    useTerminalDimensions: () => ({
      width: mocks.state.width,
      height: mocks.state.height,
    }),
    useRenderer: () => null,
  };
});
vi.mock('@opentui/core', () => ({
  SyntaxStyle: { fromStyles: () => ({}) },
  MouseButton: { LEFT: 0 },
}));
vi.mock('@opentui/react/jsx-runtime', () => mocks.buildJsxRuntime());
vi.mock('@opentui/react/jsx-dev-runtime', () => mocks.buildJsxRuntime());
// 【補足】OpenTUI のキーを ink 互換の形に変換する key-map.js を、必要最小限の単純な変換に置き換える。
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

import { OpenTuiSessionPicker } from './session-picker.js';
import { dialogAreaWidth } from './dialogs-shared.js';
import { getCachedStringWidth } from '../utils/textUtils.js';

// 【補足】キーを 1 つ押す。act() で包むので、押した後に再レンダーが反映される（通常の 1 打鍵）。
function press(key: RawKey) {
  if (mocks.state.keyboardHandlers.length === 0) {
    throw new Error('no keyboard handler registered');
  }
  act(() => {
    for (const handler of [...mocks.state.keyboardHandlers]) {
      handler({ ...key });
    }
  });
}

function typeChar(char: string) {
  press({ name: char, sequence: char });
}

/**
 * Every key of one stdin read, against the handler one render registered: no
 * re-render lands between them, which is what a held arrow or a paste produces.
 *
 * 日本語
 * 1 回の stdin 読み取りに含まれる全キーを、1 回のレンダーで登録されたハンドラーに対して送る。
 * キーの間に再レンダーは挟まらない。矢印キーの押しっぱなしや貼り付け（paste）で実際に起きる状況。
 */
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

const NOW = Date.now();

// 【補足】テスト用のセッション一覧項目を作る。ID は id-01 形式、更新時刻は 30 秒前（"just now" と表示される）、
// メッセージ 3 件・ブランチ main・タイトル "Session 01" 形式。必要な項目だけ上書きする。
function session(index: number, overrides: Partial<SessionListItem> = {}) {
  return {
    sessionId: `id-${String(index).padStart(2, '0')}`,
    mtime: NOW - 30_000,
    messageCount: 3,
    gitBranch: 'main',
    prompt: `Session ${String(index).padStart(2, '0')}`,
    ...overrides,
  } as SessionListItem;
}

// 【補足】ダイアログを描画し、コールバックのモックと再レンダー関数を返すヘルパー。
// onSelect: 1 件を選んで確定（/resume 等）、onCancel: 閉じる、onConfirmMulti: 複数選択の確定（/delete）。
// initialSessions を渡すので、通常は sessionService.listSessions を呼ばずに一覧が出る。
function renderPicker(
  sessions: SessionListItem[],
  props: Partial<Parameters<typeof OpenTuiSessionPicker>[0]> = {},
) {
  const onSelect = vi.fn();
  const onCancel = vi.fn();
  const onConfirmMulti = vi.fn();
  // Built fresh on every call so a rerender is a real re-render, not the same
  // element object handed back.
  // 呼ぶたびに新しく要素を組み立てるので、rerender は同じ要素オブジェクトを渡し直すのではなく本当の再レンダーになる。
  const build = () => (
    <OpenTuiSessionPicker
      // A null service renders ink's loading notice, so the list needs one.
      // サービスが null だと ink の「読み込み中」表示になるので、一覧を出すにはサービスが必要。
      sessionService={{ listSessions: vi.fn() } as never}
      initialSessions={sessions}
      onSelect={onSelect}
      onCancel={onCancel}
      onConfirmMulti={onConfirmMulti}
      {...props}
    />
  );
  const view = render(build());
  return {
    onSelect,
    onCancel,
    onConfirmMulti,
    container: view.container,
    rerender: () => view.rerender(build()),
  };
}

/** The marker/checkbox line and the dim metadata line of one session row. （1 セッション行の「マーカー/チェックボックス＋タイトル」行と、薄い色のメタ情報行） */
// 【補足】タイトルの span から DOM を 2 段上がると 1 行目、その親（列）の 2 番目の子がメタ情報行。
function lines(prompt: string): { row: string; meta: string } {
  const titleSpan = screen.getByText(prompt);
  const rowLine = titleSpan.parentElement?.parentElement as HTMLElement;
  const column = rowLine.parentElement as HTMLElement;
  return {
    row: rowLine.textContent ?? '',
    meta: (column.children[1] as HTMLElement).textContent ?? '',
  };
}

const ROW_TITLE = /^(Session \d\d|Unrelated work)$/;

/** The titles of the rendered rows, in order — i.e. what survived the filter. （描画された行のタイトルを順に返す。つまり絞り込みで残ったもの） */
function titles(): string[] {
  return screen.getAllByText(ROW_TITLE).map((el) => el.textContent ?? '');
}

/** A loaded session, shaped the way `sessionService.loadSession` resolves. （`sessionService.loadSession` が返すのと同じ形の読み込み済みセッション） */
// 【補足】プレビュー機能のテスト用。user/assistant のメッセージ配列を、保存形式（role は user / model）に変換する。
function loadedSession(
  messages: Array<{ type: 'user' | 'assistant'; uuid: string; text: string }>,
) {
  return {
    conversation: {
      messages: messages.map(({ type, uuid, text }) => ({
        uuid,
        type,
        message: {
          role: type === 'user' ? 'user' : 'model',
          parts: [{ text }],
        },
      })),
    },
  } as never;
}

function serviceWith(loadSession: unknown) {
  return { listSessions: vi.fn(), loadSession } as never;
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

const ROW_META = 'just now · 3 messages · main';

// 【補足】前のテストで登録されたキーハンドラーと端末サイズの変更が残らないよう毎回リセットする。
beforeEach(() => {
  mocks.state.keyboardHandlers.length = 0;
  mocks.state.width = 100;
  mocks.state.height = 40;
});

// 【補足】基本表示・選択・検索・ページング・幅の切り詰めのテスト群。
describe('OpenTuiSessionPicker', () => {
  // 【補足】1 行目は「› ＋ タイトル」（カーソル行のみ ›、他は空白 2 つ）、2 行目は「更新時刻 · 件数 · ブランチ」。
  it('draws ink’s two-line row: marker plus title, then the metadata line', () => {
    renderPicker([session(1, { prompt: 'Fix the flaky test' }), session(2)]);
    expect(lines('Fix the flaky test').row).toBe('› Fix the flaky test');
    expect(lines('Fix the flaky test').meta).toBe(ROW_META);
    expect(lines('Session 02').row).toBe('  Session 02');
  });

  it('omits the message segment when the count is unknown', () => {
    renderPicker([
      session(1, { messageCount: undefined, gitBranch: undefined }),
    ]);
    expect(lines('Session 01').meta).toBe('just now');
  });

  // 【補足】複数選択モード（/delete 用）: 各行に [ ] が付き、Space でチェックの切り替え、↓ でカーソル移動。
  // Enter で確定されるのは「カーソル行」ではなく「チェックした全行」であることを確認する。
  it('adds a checkbox column and commits the checked set, not the cursor row', () => {
    const { onSelect, onConfirmMulti } = renderPicker(
      [session(1), session(2), session(3)],
      { enableMultiSelect: true },
    );
    expect(lines('Session 01').row).toBe('› [ ] Session 01');
    expect(screen.getByText(/^Space to select multiple/)).toBeTruthy();

    press({ name: 'space', sequence: ' ' });
    press({ name: 'down' });
    press({ name: 'space', sequence: ' ' });
    // Space toggles in place; only ↓ moves the cursor.
    // Space はその場でチェックを切り替えるだけ。カーソルを動かすのは ↓ だけ。
    expect(lines('Session 01').row).toBe('  [x] Session 01');
    expect(lines('Session 02').row).toBe('› [x] Session 02');
    expect(screen.getByText(/^Space to toggle · 2 selected/)).toBeTruthy();

    press({ name: 'return' });
    expect(onConfirmMulti).toHaveBeenCalledWith(['id-01', 'id-02']);
    expect(onSelect).not.toHaveBeenCalled();
  });

  // 【補足】今使っている（ライブの）セッションは削除できないので disabledIds に指定される。
  // その行には「current — cannot delete」と表示され、チェックも確定もできないことを確認する。
  it('keeps the disabled live session uncheckable and uncommittable', () => {
    const { onSelect, onConfirmMulti } = renderPicker(
      [session(1), session(2)],
      { enableMultiSelect: true, disabledIds: ['id-01'] },
    );
    expect(lines('Session 01').meta).toBe(
      'just now · 3 messages · main · current — cannot delete',
    );

    press({ name: 'space', sequence: ' ' });
    expect(lines('Session 01').row).toBe('› [ ] Session 01');
    press({ name: 'return' });
    expect(onSelect).not.toHaveBeenCalled();
    expect(onConfirmMulti).not.toHaveBeenCalled();
  });

  // 【補足】チェックした後に検索で絞り込み、チェック済みの行が見えなくなっても、確定するのはチェックした行。
  it('commits checks that the current filter hides', () => {
    const { onConfirmMulti } = renderPicker(
      [session(1), session(2, { prompt: 'Unrelated work' })],
      { enableMultiSelect: true },
    );
    press({ name: 'space', sequence: ' ' });
    typeChar('U');
    expect(titles()).toEqual(['Unrelated work']);
    // The first Enter commits the query and returns to the list; only the
    // second one acts on the checked set.
    // 1 回目の Enter は検索語を確定して一覧に戻るだけ。チェック済みのセットに対して動くのは 2 回目の Enter。
    press({ name: 'return' });
    expect(onConfirmMulti).not.toHaveBeenCalled();
    press({ name: 'return' });
    // Search is a navigation aid: the commit set stays what was checked.
    // 検索は移動の補助にすぎない。確定対象はあくまでチェックしたもののまま。
    expect(onConfirmMulti).toHaveBeenCalledWith(['id-01']);
  });

  // 【補足】/ を押さなくても、文字を打てばそのまま検索モードに入る（暗黙の検索開始）。
  // 検索行は "Search: U▌"（▌はカーソル）、件数表示が出て一覧が絞られる。Esc で検索語を捨てて元に戻る。
  it('enters search on a typed letter and drops the query on Esc', () => {
    renderPicker([session(1), session(2, { prompt: 'Unrelated work' })]);
    expect(screen.getByText('Press / to search')).toBeTruthy();

    typeChar('U');
    expect(
      (screen.getByText('Search:').parentElement as HTMLElement).textContent,
    ).toBe('Search: U▌');
    expect(screen.getByText('(1 matches)')).toBeTruthy();
    expect(titles()).toEqual(['Unrelated work']);
    // ink suppresses the cursor highlight while the query is being edited.
    // ink は検索語の編集中、カーソル行のハイライト（›）を出さない。
    expect(lines('Unrelated work').row).toBe('  Unrelated work');

    press({ name: 'escape' });
    expect(screen.getByText('Press / to search')).toBeTruthy();
    expect(titles()).toEqual(['Session 01', 'Unrelated work']);
  });

  it('swallows a space in list mode instead of seeding a whitespace query', () => {
    renderPicker([session(1), session(2, { prompt: 'Unrelated work' })]);

    // A space can reach the handler with no `name` at all, so the space branch
    // has to match on the sequence too: it is the only thing standing between a
    // stray space and a leading-whitespace query. ink drops it the same way.
    // スペースは `name` 無しでハンドラーに届くことがあるので、スペースの分岐は sequence でも一致判定する必要がある。
    // これが、迷い込んだスペースが「先頭が空白の検索語」になるのを防ぐ唯一の砦。ink も同じように捨てている。
    press({ sequence: ' ' });
    expect(screen.getByText('Press / to search')).toBeTruthy();
    expect(screen.queryByText('Search:')).toBeNull();
    expect(titles()).toEqual(['Session 01', 'Unrelated work']);
  });

  // 【補足】一覧モードでの Esc はダイアログを閉じる（onCancel）。
  // 【注意: 実装との差異】テスト名は「検索モードでは検索語を消すだけ」も含むが、このテスト本体は
  // 一覧モードの Esc しか検証していない（検索モード側は上の 'enters search ...' テストで確認されている）。
  it('cancels from list mode but only clears the query from search mode', () => {
    const { onCancel } = renderPicker([session(1)]);
    press({ name: 'escape' });
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('windows the list and marks the scroll direction on the edge rows', () => {
    // 40 rows -> floor((40 - 7) / 3) = 11 visible items.
    // 端末 40 行 → floor((40 - 7) / 3) = 11 件を表示（7 は枠・ヘッダー等の予約行、1 件は 3 行分として計算）。
    // 【補足】窓の端の行にはスクロール方向の矢印（ここでは下端に ↓）がカーソル記号の位置に出る。
    const sessions = Array.from({ length: 14 }, (_, i) => session(i + 1));
    renderPicker(sessions);
    const visible = screen.getAllByText(/^Session \d\d$/);
    expect(visible).toHaveLength(11);
    expect(lines('Session 01').row).toBe('› Session 01');
    expect(lines('Session 11').row).toBe('↓ Session 11');
  });

  // 【補足】initialSessions が無いときは sessionService.listSessions でページ単位（20 件ずつ）に読み込む。
  // 一覧の末尾（番兵 = sentinel）が表示されたら、nextCursor を付けて次のページを取りに行く。
  // サブエージェント由来のセッション（'agent-host', 'agent'）は除外して問い合わせることも確認する。
  it('loads the first page and pulls the next one when the sentinel shows', async () => {
    const listSessions = vi
      .fn()
      .mockResolvedValueOnce({
        items: [session(1), session(2), session(3)],
        hasMore: true,
        nextCursor: 3,
      })
      .mockResolvedValueOnce({
        items: [session(4), session(5)],
        hasMore: false,
        nextCursor: undefined,
      });
    renderPicker([], {
      initialSessions: undefined,
      sessionService: { listSessions } as never,
    });
    expect(screen.getByText('Loading sessions...')).toBeTruthy();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(listSessions).toHaveBeenNthCalledWith(1, {
      size: 20,
      excludeSourceTypes: ['agent-host', 'agent'],
    });
    expect(listSessions).toHaveBeenNthCalledWith(2, {
      size: 20,
      cursor: 3,
      excludeSourceTypes: ['agent-host', 'agent'],
    });
    expect(titles()).toHaveLength(5);
  });

  it('selects the highlighted row on Enter when nothing is checked', () => {
    const { onSelect } = renderPicker([session(1), session(2)]);
    press({ name: 'down' });
    expect(lines('Session 02').row).toBe('› Session 02');
    press({ name: 'return' });
    expect(onSelect).toHaveBeenCalledWith('id-02');
  });

  // 【補足】Ctrl+B で「現在の Git ブランチで作られたセッション」だけに絞り込み、ヘッダーにその旨を表示する。
  it('filters by branch on Ctrl+B and says so in the header', () => {
    renderPicker([session(1), session(2, { gitBranch: 'feature' })], {
      currentBranch: 'feature',
    });
    press({ name: 'b', sequence: 'b', ctrl: true });
    expect(screen.getByText('(branch: feature)')).toBeTruthy();
    expect(titles()).toEqual(['Session 02']);
  });

  it('clips the header title to the one physical row the budget charges', () => {
    // RESERVED_LINES pays the header one row; an unclipped title wraps onto a
    // second row the list's window thinks it owns. The box is 96 columns wide
    // at this mocked width, and its border and the row's padding take two
    // columns each side.
    // 行数の予算（RESERVED_LINES）はヘッダーに 1 行分しか割り当てていない。切り詰めないタイトルは
    // 2 行目に折り返し、その行は一覧の表示窓が「自分のもの」と思っている行を奪ってしまう。
    // このモックの幅ではダイアログの箱は 96 桁で、枠線と行の余白（padding）が左右それぞれ 2 桁ずつ使う。
    // 【補足】したがって 96 - 4 = 92 桁に収めるため、'T' 91 文字 ＋ '…' になる。
    renderPicker([session(1)], { title: 'T'.repeat(120) });
    expect(screen.queryByText('T'.repeat(120))).toBeNull();
    expect(screen.getByText(`${'T'.repeat(91)}…`)).toBeTruthy();
  });

  it('clips the header suffix in display columns, off the padded row', () => {
    // The header row paints inside the border (2) and its own padding (2),
    // and the suffix budget subtracts the clipped title's display width: a
    // double-width title measures ten UTF-16 units where it paints twenty
    // columns, so a .length budget grants the suffix ten columns the row no
    // longer has, and the wrap grows the frame past the region.
    //
    // 日本語
    // ヘッダー行は枠線（2）と自身の余白（2）の内側に描かれ、接尾辞（suffix）の予算は切り詰め後のタイトルの
    // 「表示幅」を差し引いて求める。全角（double-width）文字のタイトルは UTF-16 では 10 単位でも
    // 画面上は 20 桁を使う。そのため .length で予算を計算すると、行にもう残っていない 10 桁を接尾辞に
    // 与えてしまい、折り返しで枠が領域からはみ出す。
    // 【補足】getCachedStringWidth は全角を 2 桁として数える表示幅の計算関数。
    mocks.state.width = 100; // boxWidth 96 （箱の幅は 96）
    const branch = 'b'.repeat(70);
    renderPicker([session(1, { gitBranch: branch })], {
      title: '界'.repeat(10),
      currentBranch: branch,
    });
    press({ name: 'b', sequence: 'b', ctrl: true });
    const suffix = screen.getByText(/branch: /);
    // 96 - 4 - 20 (the title's columns) - 1 (the gap) = 71 for the suffix;
    // the 80-column branch suffix clips. A UTF-16 budget grants 81.
    // 96 - 4 - 20（タイトルの桁数）- 1（間の空白）= 71 桁が接尾辞の上限。80 桁のブランチ接尾辞は
    // 切り詰められる。UTF-16 単位で予算を計算すると 81 桁を与えてしまう。
    expect(getCachedStringWidth(suffix.textContent ?? '')).toBeLessThanOrEqual(
      71,
    );
    expect(suffix.textContent).toMatch(/…$/);
  });

  it('clips the search query at the narrower width the same way', () => {
    mocks.state.width = 40; // boxWidth 36 （箱の幅は 36）
    renderPicker([session(1)]);
    for (let i = 0; i < 85; i++) typeChar('q');
    // 36 - 4 - 8 ('Search: ') - 1 (the cursor block) = 23 columns.
    // 36 - 4 - 8（'Search: '）- 1（カーソルの ▌）= 23 桁。'q' 22 文字 ＋ '…' に切り詰められる。
    expect(screen.queryByText('q'.repeat(85))).toBeNull();
    expect(screen.getByText(`${'q'.repeat(22)}…`)).toBeTruthy();
  });

  it('clips the search row to its one charged row', () => {
    // The query is user-typed and unbounded; the row is charged one physical
    // row, so it clips at 96 - 4 (border + the row's padding) - 8 ('Search: ')
    // - 1 (the cursor block) = 83 columns.
    // 検索語は利用者が入力するもので長さに上限が無い。一方で検索行には物理的に 1 行分しか割り当てて
    // いないので、96 - 4（枠線＋行の余白）- 8（'Search: '）- 1（カーソル）= 83 桁で切り詰める。
    renderPicker([session(1)]);
    for (let i = 0; i < 200; i++) typeChar('q');
    expect(screen.queryByText('q'.repeat(200))).toBeNull();
    expect(screen.getByText(`${'q'.repeat(82)}…`)).toBeTruthy();
  });
});

// 【補足】Space-to-preview（enablePreview=true のとき、Space でカーソル行のセッションの会話内容を
// 読み込んで一覧の代わりに表示する機能）のテスト群。プレビュー中は Enter で再開、Esc で一覧に戻る。
describe('OpenTuiSessionPicker Space-to-preview', () => {
  // 【補足】流れ: ↓ で 2 件目へ → Space で「読み込み中」表示 → loadSession('id-02') 完了で
  // タイトル・メタ情報・会話内容を表示（一覧の行は消える）→ Enter で id-02 を再開。
  it('swaps the list for the loaded transcript and resumes it on Enter', async () => {
    const loadSession = vi.fn().mockResolvedValue(
      loadedSession([
        { type: 'user', uuid: 'u1', text: 'Previewed prompt' },
        { type: 'assistant', uuid: 'a1', text: 'Previewed answer' },
      ]),
    );
    const { onSelect, onCancel } = renderPicker([session(1), session(2)], {
      enablePreview: true,
      sessionService: serviceWith(loadSession),
    });
    expect(screen.getByText(/^Space to preview/)).toBeTruthy();

    press({ name: 'down' });
    press({ name: 'space', sequence: ' ' });
    expect(screen.getByText('Loading session preview...')).toBeTruthy();
    expect(screen.getByText('Enter to resume · Esc to back')).toBeTruthy();

    await flush();
    expect(loadSession).toHaveBeenCalledWith('id-02');
    // ink's preview is its own tree: the title comes off the session entry, the
    // meta line counts messages first (unlike the row, which leads with time),
    // and the list rows are gone.
    // ink のプレビューは独立したツリー: タイトルはセッション項目から取り、メタ情報行は
    // （時刻が先頭の一覧行と違って）メッセージ件数が先頭になる。そして一覧の行は消える。
    expect(screen.getByText('Session 02')).toBeTruthy();
    expect(screen.getByText('3 messages · just now · main')).toBeTruthy();
    expect(screen.queryAllByText(ROW_META)).toHaveLength(0);
    expect(screen.getByText('Previewed prompt')).toBeTruthy();

    press({ name: 'return' });
    expect(onSelect).toHaveBeenCalledWith('id-02');
    expect(onCancel).not.toHaveBeenCalled();
  });

  // 【補足】スクリーンリーダー（音声読み上げ）対応。プレビュー部分に id='screen-reader-live-preview' を
  // 付けておくと、読み上げ側はこの部分を「追記」ではなく「置き換え」として扱える。
  // 偽 jsx-runtime が data-p 属性に残した props を JSON.parse して id を探している。
  it('tags the preview subtree so speech replaces it instead of appending it', async () => {
    const { container } = renderPicker([session(1)], {
      enablePreview: true,
      sessionService: serviceWith(
        vi
          .fn()
          .mockResolvedValue(
            loadedSession([
              { type: 'user', uuid: 'u1', text: 'Previewed prompt' },
            ]),
          ),
      ),
    });
    press({ name: 'space', sequence: ' ' });
    await flush();
    const tagged = [...container.querySelectorAll('[data-p]')].filter(
      (element) =>
        JSON.parse(element.getAttribute('data-p') ?? '{}')['id'] ===
        'screen-reader-live-preview',
    );
    expect(tagged).toHaveLength(1);
    expect(tagged[0].textContent).toContain('Previewed prompt');
  });

  // 【補足】検索語 'a' で絞り込み（Enter で確定すると表示が "Filter: a" になる）→ ↓ で Beta へ →
  // プレビュー → Esc。ダイアログは閉じず（onCancel なし）、検索語もカーソル位置もそのまま戻ること。
  it('comes back to the list on Esc with the cursor and the query untouched', async () => {
    const { onCancel } = renderPicker(
      [
        session(1, { prompt: 'Alpha work' }),
        session(2, { prompt: 'Beta work' }),
        session(3, { prompt: 'Gamma work' }),
      ],
      {
        enablePreview: true,
        sessionService: serviceWith(
          vi.fn().mockResolvedValue(loadedSession([])),
        ),
      },
    );
    typeChar('a');
    press({ name: 'return' });
    press({ name: 'down' });
    expect(lines('Beta work').row).toBe('› Beta work');

    press({ name: 'space', sequence: ' ' });
    await flush();
    press({ name: 'escape' });

    expect(onCancel).not.toHaveBeenCalled();
    expect(
      (screen.getByText('Filter:').parentElement as HTMLElement).textContent,
    ).toBe('Filter: a');
    expect(lines('Beta work').row).toBe('› Beta work');
    expect(screen.getByText(/^Space to preview/)).toBeTruthy();
  });

  // 【補足】プレビュー表示中はキー入力をすべてプレビューが受け取り、背後の一覧（カーソル移動・検索）には
  // 届かない。Ctrl+C はダイアログ全体を閉じるのではなく、一覧に戻るだけ。
  it('gives the preview the whole keyboard, and ctrl+c backs out instead of cancelling', async () => {
    const { onCancel } = renderPicker([session(1), session(2)], {
      enablePreview: true,
      sessionService: serviceWith(vi.fn().mockResolvedValue(loadedSession([]))),
    });
    press({ name: 'space', sequence: ' ' });
    await flush();

    press({ name: 'down' });
    press({ name: 'j' });
    typeChar('z');
    expect(screen.getByText('Enter to resume · Esc to back')).toBeTruthy();

    press({ name: 'c', sequence: 'c', ctrl: true });
    expect(onCancel).not.toHaveBeenCalled();
    // Neither the cursor nor the query moved while the preview was up.
    // プレビュー表示中、カーソルも検索語も変化していない。
    expect(lines('Session 01').row).toBe('› Session 01');
    expect(screen.getByText('Press / to search')).toBeTruthy();
  });

  // 【補足】loadSession が undefined（セッションが見つからない）なら、空白ではなく ink と同じ文言を表示。
  it('renders ink’s not-found wording instead of a blank body', async () => {
    renderPicker([session(1)], {
      enablePreview: true,
      sessionService: serviceWith(vi.fn().mockResolvedValue(undefined)),
    });
    press({ name: 'space', sequence: ' ' });
    await flush();
    expect(screen.getByText('Session not found')).toBeTruthy();
    expect(screen.getByText('Enter to resume · Esc to back')).toBeTruthy();
  });

  // 【補足】読み込みが例外（例: セッションファイル JSONL の破損）なら、そのエラーメッセージを表示する。
  it('renders a thrown load failure', async () => {
    renderPicker([session(1)], {
      enablePreview: true,
      sessionService: serviceWith(
        vi.fn().mockRejectedValue(new Error('JSONL is corrupt')),
      ),
    });
    press({ name: 'space', sequence: ' ' });
    await flush();
    expect(screen.getByText('JSONL is corrupt')).toBeTruthy();
  });

  // 【補足】一覧の項目にメッセージ件数が無いときは、読み込んだ会話から数える。同じ uuid の重複
  // （ここでは u1 が 2 回）は 1 件と数えるので、4 件中ユニークな 3 件 → "3 messages"。
  it('counts unique user/assistant uuids when the list entry has no count', async () => {
    renderPicker([session(1, { messageCount: undefined })], {
      enablePreview: true,
      sessionService: serviceWith(
        vi.fn().mockResolvedValue(
          loadedSession([
            { type: 'user', uuid: 'u1', text: 'First' },
            { type: 'assistant', uuid: 'a1', text: 'Answer' },
            { type: 'user', uuid: 'u1', text: 'First' },
            { type: 'assistant', uuid: 'a2', text: 'Second answer' },
          ]),
        ),
      ),
    });
    press({ name: 'space', sequence: ' ' });
    await flush();
    expect(screen.getByText('3 messages · just now · main')).toBeTruthy();
  });

  it('anchors the preview at the head of the session', async () => {
    // The preview has no scroll host and no way to scroll, so a window anchored
    // at the tail would show a long session's last turns and leave its first
    // ones out of reach for good.
    // プレビューにはスクロールを担う親も、スクロールする手段も無い。そのため表示窓を末尾に合わせると、
    // 長いセッションでは最後の数ターンだけが表示され、最初のほうのターンは永遠に見られなくなる。
    // 【補足】40 件中、先頭 REC_00 は見え、末尾 REC_39 は見えないことで「先頭合わせ」を確認する。
    const loadSession = vi.fn().mockResolvedValue(
      loadedSession(
        Array.from({ length: 40 }, (_, index) => ({
          type: 'user' as const,
          uuid: `u${index}`,
          text: `REC_${String(index).padStart(2, '0')}`,
        })),
      ),
    );
    renderPicker([session(1)], {
      enablePreview: true,
      sessionService: serviceWith(loadSession),
    });

    press({ name: 'space', sequence: ' ' });
    await flush();

    expect(screen.queryAllByText(/REC_00/).length).toBeGreaterThan(0);
    expect(screen.queryAllByText(/REC_39/)).toHaveLength(0);
  });

  // 【補足】複数選択モードでは Space はチェックボックス用なので、プレビュー機能を有効にしていても
  // プレビューのヒントは出さず、Space はチェックの切り替えに使われる。
  it('leaves Space to the checkboxes and the hint off in multi-select', () => {
    renderPicker([session(1), session(2)], {
      enableMultiSelect: true,
      enablePreview: true,
    });
    expect(screen.queryByText(/Space to preview/)).toBeNull();

    press({ name: 'space', sequence: ' ' });
    expect(lines('Session 01').row).toBe('› [x] Session 01');
    expect(screen.queryByText('Enter to resume · Esc to back')).toBeNull();
  });

  // 【補足】enablePreview を指定しない呼び出し元では、プレビューのヒントも
  // 動作も一切出ない（Space を押しても一覧のまま）。
  it('advertises nothing to a flow that did not opt in', () => {
    renderPicker([session(1)]);
    expect(screen.queryByText(/Space to preview/)).toBeNull();

    press({ name: 'space', sequence: ' ' });
    expect(screen.queryByText('Loading session preview...')).toBeNull();
    expect(screen.queryByText('Enter to resume · Esc to back')).toBeNull();
    expect(screen.queryAllByText(ROW_META)).toHaveLength(1);
  });

  // 【補足】非同期処理の競合（レースコンディション）対策の確認。
  //  1. Alpha をプレビュー開始（読み込み A は保留）→ すぐ Esc → Beta をプレビュー開始（読み込み B）
  //  2. B が先に完了 → Beta の内容が表示される
  //  3. 遅れて A が完了しても、古い結果として無視され、Beta の表示が上書きされない
  // resolvers 配列に各 loadSession の resolve 関数を溜め、完了の順番をテストから制御している。
  it('ignores a preview load that resolves after the user moved on', async () => {
    const resolvers: Array<(value: unknown) => void> = [];
    const loadSession = vi.fn().mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvers.push(resolve);
        }),
    );
    renderPicker(
      [
        session(1, { prompt: 'Alpha work' }),
        session(2, { prompt: 'Beta work' }),
      ],
      { enablePreview: true, sessionService: serviceWith(loadSession) },
    );

    press({ name: 'space', sequence: ' ' });
    // Leave before it resolves, then preview the other session.
    // 読み込みが終わる前に離れ、別のセッションをプレビューする。
    press({ name: 'escape' });
    press({ name: 'down' });
    press({ name: 'space', sequence: ' ' });
    await act(async () => {
      resolvers[1](
        loadedSession([{ type: 'user', uuid: 'b1', text: 'Beta transcript' }]),
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(screen.getByText('Beta transcript')).toBeTruthy();

    await act(async () => {
      resolvers[0](
        loadedSession([{ type: 'user', uuid: 'a1', text: 'Alpha transcript' }]),
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(screen.queryByText('Alpha transcript')).toBeNull();
    expect(screen.getByText('Beta transcript')).toBeTruthy();
  });
});

// 【補足】1 回の stdin 読み取りに複数キーが入る（連打・押しっぱなし・貼り付け）場合のテスト群。
// burst() は再レンダーを挟まずに全キーを同じハンドラーへ送る。ハンドラーが「登録時のレンダーの state」を
// 読んでいると、先行するキーの効果を無視して誤った行を確定してしまう。それが起きないことを確認する。
// 各キーは端末が実際に送るエスケープシーケンス（↓ = ESC [ B など）も持たせている。
describe('OpenTuiSessionPicker under one stdin read', () => {
  const DOWN = { name: 'down', sequence: '\x1b[B' };
  const UP = { name: 'up', sequence: '\x1b[A' };
  const SPACE = { name: 'space', sequence: ' ' };
  const RETURN = { name: 'return', sequence: '\r' };

  it('resumes the row the arrows of the same read reached', () => {
    const { onSelect } = renderPicker([session(1), session(2), session(3)]);

    // Read from the render that armed the handler, Enter would resume the row
    // that was highlighted before the arrows moved.
    // ハンドラーを登録したレンダーの state を読むと、Enter は矢印で動く前にハイライトされていた行を再開してしまう。
    burst([DOWN, DOWN, RETURN]);

    expect(onSelect).toHaveBeenCalledWith('id-03');
  });

  it('commits the checks the same read made', () => {
    const { onSelect, onConfirmMulti } = renderPicker(
      [session(1), session(2), session(3)],
      { enableMultiSelect: true },
    );

    // Read from the render that armed the handler, the checked set is still
    // empty at Enter, so the burst would fall through to the single-row path.
    // 登録時のレンダーの state を読むと、Enter の時点でチェック済みセットはまだ空なので、
    // 連打は「1 行だけ選ぶ」経路（onSelect）に落ちてしまう。
    burst([SPACE, DOWN, SPACE, RETURN]);

    expect(onConfirmMulti).toHaveBeenCalledWith(['id-01', 'id-02']);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('keeps editing the query an arrow of the same read focused', () => {
    const { onSelect } = renderPicker([session(1), session(2)]);

    // ↑ off the first row focuses the query. Read from the render that armed
    // the handler, Enter still sees the list and resumes a row instead.
    // 先頭行で ↑ を押すと検索欄にフォーカスが移る。登録時のレンダーの state を読むと、Enter はまだ
    // 一覧が対象だと思い込み、代わりに行を再開してしまう。
    burst([UP, RETURN]);

    expect(onSelect).not.toHaveBeenCalled();
    // Enter handed the keyboard back to the list, which is where the burst
    // ends either way — the row it did not resume is the point.
    // Enter で（検索欄から）キーボードの主導権が一覧に戻る。どちらにしても連打の最後は一覧に戻るので、
    // 重要なのは「行を再開しなかった」こと。
    expect(screen.getByText('Press / to search')).toBeTruthy();
  });

  it('gives the preview a key of the same read opened', () => {
    const { onSelect } = renderPicker([session(1), session(2)], {
      enablePreview: true,
      sessionService: serviceWith(vi.fn().mockResolvedValue(loadedSession([]))),
    });

    // Space puts the preview up and the preview owns the keyboard, so the ↓ is
    // dropped. Read from the render that armed the handler, the preview is not
    // up yet, the ↓ moves the cursor and Enter resumes the other session.
    // Space でプレビューが開き、プレビューがキーボードを持つので ↓ は捨てられる（Enter は
    // プレビュー中のセッション id-01 を再開する）。登録時のレンダーの state を読むとプレビューはまだ
    // 開いていないことになり、↓ でカーソルが動いて Enter が別のセッションを再開してしまう。
    burst([SPACE, DOWN, RETURN]);

    expect(onSelect).toHaveBeenCalledWith('id-01');
  });
});

// 【補足】ポップアップ領域（画面下部のダイアログ表示エリア）の中でのレイアウトのテスト群。
// ダイアログの箱の幅・高さ・flexShrink・overflow が領域に合っているか、端末サイズ変更時に
// 箱が作り直されるか、領域が狭すぎるときに見えない行を確定しないか、を確認する。
// 【補足】flexShrink は Flexbox（CSS と同じレイアウト方式）で「親が狭いとき縮んでよいか」を表す。
describe('OpenTuiSessionPicker inside the popup region', () => {
  // 【補足】偽 jsx-runtime が data-p 属性に保存したレイアウト用 props を取り出す。
  const layoutOf = (node: Element | null): Record<string, unknown> =>
    JSON.parse(node?.getAttribute('data-p') ?? '{}') as Record<string, unknown>;

  it('caps the box at the region width on wide terminals', () => {
    // The popup region is dialogAreaWidth wide and clips what overruns it.
    // Sizing the box from the raw terminal width instead (width - 4) asks for
    // 116 columns on a 120-column terminal, and the region's clip cuts the
    // right border and the tail of every row — invisible to the parity matrix,
    // whose widest arm is the 100 columns both formulas agree on.
    //
    // 日本語
    // ポップアップ領域の幅は dialogAreaWidth で、はみ出した部分は切り取られる。箱の幅を生の端末幅から
    // （width - 4 で）決めると、120 桁の端末では 116 桁を要求してしまい、領域の切り取りで右枠と各行の
    // 末尾が欠ける。パリティ検証の表は最大でも 100 桁（両方の式が一致する幅）までしか試さないので、
    // そこでは見つからない不具合。
    mocks.state.width = 120;
    const { container } = renderPicker([session(1), session(2)]);
    expect(layoutOf(container.firstElementChild)).toMatchObject({
      width: dialogAreaWidth(120),
      height: 39,
      flexShrink: 1,
      overflow: 'hidden',
    });
  });

  it('windows the list from the region budget, not the raw terminal height', () => {
    // The region is five rows shorter than the raw terminal: at a 40-row
    // terminal the region is 35 and the window is floor((35 - 7) / 3) = 9
    // rows, not the 11 the raw height would offer. The two extra rows were
    // the clip's — the last one took the down-scroll marker with it, so the
    // list looked complete while Enter could still commit the clipped row.
    //
    // 日本語
    // 領域は生の端末より 5 行短い。40 行の端末なら領域は 35 行で、表示窓は floor((35 - 7) / 3) = 9 行
    // （生の高さから計算した 11 ではない）。余分な 2 行は切り取られる分で、最後の 1 行と一緒に下スクロールの
    // 印（↓）も消えていた。そのため一覧は全部見えているように見えるのに、Enter で切り取られた行を
    // 確定できてしまっていた。
    const sessions = Array.from({ length: 14 }, (_, i) => session(i + 1));
    const { onSelect } = renderPicker(sessions, {
      availableTerminalHeight: 35,
    });
    expect(screen.getAllByText(/^Session \d\d$/)).toHaveLength(9);
    expect(lines('Session 01').row).toBe('› Session 01');
    expect(lines('Session 09').row).toBe('↓ Session 09');

    // The window follows the cursor, so the row Enter commits is always one
    // the region painted.
    // 表示窓はカーソルに追従するので、Enter で確定する行は常に領域内に描かれた行になる。
    for (let i = 0; i < 9; i++) press({ name: 'down' });
    expect(lines('Session 10').row).toBe('› Session 10');
    press({ name: 'return' });
    expect(onSelect).toHaveBeenCalledWith('id-10');
  });

  it('lets the region press the box down instead of pushing the composer out', () => {
    // ink asks for `height - 1` too and lets its fixed-height popup wrapper
    // compress the box, because ink's Box defaults to flexShrink 1. @opentui
    // resolves flexShrink to 0 whenever a size is set explicitly, so the shrink
    // has to be asked for: without it a 40-row terminal drew the 39-row box
    // from above the region and squeezed the transcript into one garbled row.
    //
    // 日本語
    // ink も `height - 1` を要求し、高さ固定のポップアップ枠に箱を圧縮させている。ink の Box は
    // 既定で flexShrink 1 だからだ。一方 @opentui は、サイズを明示すると flexShrink を 0 にしてしまうので、
    // 縮小は明示的に指定する必要がある。指定が無いと、40 行の端末で 39 行の箱が領域の上から描かれ、
    // トランスクリプトが崩れた 1 行に押しつぶされていた。
    const { container } = renderPicker([session(1), session(2)]);
    expect(layoutOf(container.firstElementChild)).toMatchObject({
      height: 39,
      flexShrink: 1,
      overflow: 'hidden',
    });
    // ink's picker has no top margin; one row of it would be absorbed out of
    // the border box, rendering the list one row lower than ink's.
    // ink のピッカーには上マージンが無い。1 行のマージンがあると枠の箱から 1 行分が吸収され、
    // 一覧が ink より 1 行下に描かれてしまう。
    expect(layoutOf(container.firstElementChild)['marginTop']).toBeUndefined();
  });

  it('holds the preview to the region too, with no top margin', async () => {
    // Same root cause as the list: an explicit size makes @opentui resolve
    // flexShrink to 0. ink's `SessionPreview` has no margin and no size of its
    // own, so its title starts on the region's first row.
    // 一覧と同じ根本原因: サイズを明示すると @opentui は flexShrink を 0 にする。ink の `SessionPreview` は
    // マージンも独自のサイズも持たないので、タイトルは領域の 1 行目から始まる。
    const { container } = renderPicker([session(1), session(2)], {
      enablePreview: true,
      sessionService: serviceWith(vi.fn().mockResolvedValue(loadedSession([]))),
    });
    press({ name: 'space', sequence: ' ' });
    await flush();

    expect(layoutOf(container.firstElementChild)).toMatchObject({
      height: 39,
      flexShrink: 1,
      overflow: 'hidden',
    });
    expect(layoutOf(container.firstElementChild)['marginTop']).toBeUndefined();
  });

  it('rebuilds the box on a terminal resize so the shrink survives it', () => {
    // The renderer's width/height setters clear an explicit flexShrink back to
    // 0 and its reconciler only re-applies props whose value changed, so after
    // a resize the shrink is lost unless the host node is rebuilt — which is
    // what folding the size into the branch key forces. A reused node here
    // means the picker goes back to holding its full height inside a shorter
    // region, squeezing the transcript beside it into one garbled row, until
    // it is reopened.
    //
    // 日本語
    // レンダラーの width/height のセッターは、明示した flexShrink を 0 に戻してしまう。しかもリコンサイラー
    // （React の差分適用の仕組み）は値が変わった props しか再適用しない。そのため端末サイズ変更後は、
    // ホストのノードを作り直さない限り縮小設定が失われる。サイズを分岐のキー（React の key）に織り込むことで
    // 作り直しを強制している。ノードが使い回されると、ピッカーは短くなった領域の中で元の高さを保ち続け、
    // 隣のトランスクリプトを崩れた 1 行に押しつぶす。開き直すまで直らない。
    // 【補足】React では key が変わると別要素として作り直される（DOM ノードが別物になる）ことを、
    // not.toBe(beforeResize) で確認している。
    const { container, rerender } = renderPicker([session(1), session(2)]);
    const beforeResize = container.firstElementChild;

    mocks.state.height = 37;
    rerender();

    const afterResize = container.firstElementChild;
    expect(afterResize).not.toBe(beforeResize);
    expect(layoutOf(afterResize)).toMatchObject({
      height: 36,
      flexShrink: 1,
      overflow: 'hidden',
    });
  });

  it('rebuilds the box on a width-only resize, so the shrink survives it too', () => {
    // The renderer's width setter clears an explicit flexShrink exactly the
    // way its height setter does, so a width-only resize needs the remount
    // just as much — and the folded key only turns over through boxWidth
    // there. A reused node would keep its old width and its cleared shrink
    // inside the region until the picker is reopened.
    // レンダラーの width セッターも height セッターとまったく同じように明示した flexShrink を消すので、
    // 幅だけの変更でも作り直しが同様に必要。この場合キーが変わるのは boxWidth を通じてだけ。
    // ノードが使い回されると、ピッカーを開き直すまで古い幅と消えた縮小設定のまま領域内に残る。
    const { container, rerender } = renderPicker([session(1), session(2)]);
    const beforeResize = container.firstElementChild;

    mocks.state.width = 120;
    rerender();

    const afterResize = container.firstElementChild;
    expect(afterResize).not.toBe(beforeResize);
    expect(layoutOf(afterResize)).toMatchObject({
      width: dialogAreaWidth(120),
      height: 39,
      flexShrink: 1,
      overflow: 'hidden',
    });
  });

  it('commits nothing when the region leaves the window no rows', () => {
    // A three-row region does not cover the seven reserved chrome rows, so
    // the window floors at zero. The one-row floor it used to carry kept the
    // cursor row Enter-committable and Space-checkable over a frame that
    // paints not one session row — a /delete Enter there removed a session
    // nobody saw.
    // 3 行の領域では予約された 7 行分の飾り（枠・ヘッダー等）すら賄えないので、表示窓は 0 行になる。
    // 以前は最低 1 行を保証していたため、セッション行が 1 つも描かれていない画面でもカーソル行を
    // Enter で確定したり Space でチェックしたりできた。/delete でそこで Enter すると、誰も見ていない
    // セッションが削除されていた。
    const sessions = Array.from({ length: 14 }, (_, i) => session(i + 1));
    const { onSelect, onConfirmMulti } = renderPicker(sessions, {
      availableTerminalHeight: 3,
      enableMultiSelect: true,
    });
    expect(screen.queryAllByText(/^Session \d\d$/)).toHaveLength(0);

    press({ name: 'space', sequence: ' ' });
    press({ name: 'return' });

    expect(onSelect).not.toHaveBeenCalled();
    expect(onConfirmMulti).not.toHaveBeenCalled();
  });

  // 【補足】単一選択（/resume）でも同様に、0 行の表示窓では Enter を受け付けない。
  it('refuses Enter on a zero-row window in single-select mode too', () => {
    const sessions = Array.from({ length: 14 }, (_, i) => session(i + 1));
    const { onSelect } = renderPicker(sessions, { availableTerminalHeight: 3 });

    press({ name: 'return' });

    expect(onSelect).not.toHaveBeenCalled();
  });

  it('clips the metadata line and the footer hint to the width their row charge pays', () => {
    // The budget counts three rows per session (title, meta, gap) and one for
    // the footer; an unclipped run wraps its row and the frame's last painted
    // row becomes one the budget never paid for. An 80-column branch name
    // puts the meta past maxPromptWidth (boxWidth - 6) at full width.
    // 行数の予算は 1 セッションにつき 3 行（タイトル・メタ情報・空き行）、フッターに 1 行と数えている。
    // 切り詰めない文字列は行を折り返し、枠の最後に描かれる行が予算に含まれていない行になってしまう。
    // 80 桁のブランチ名は、そのまま出すとメタ情報行を maxPromptWidth（boxWidth - 6）より長くする。
    const wideBranch = `feature/${'very-long-branch-name-'.repeat(4)}`;
    mocks.state.width = 100;
    const wide = renderPicker([session(1, { gitBranch: wideBranch })], {
      currentBranch: 'main',
    });
    const meta = within(wide.container).getByText(/just now · 3 messages ·/);
    const metaBudget = dialogAreaWidth(100) - 6;
    expect(getCachedStringWidth(meta.textContent ?? '')).toBeLessThanOrEqual(
      metaBudget,
    );
    expect(meta.textContent).toMatch(/…$/);

    // The footer: the Ctrl+B run's five columns come off the row first.
    // フッター: まず "Ctrl+B" 部分の 5 桁を行幅から差し引く。
    mocks.state.width = 40;
    const narrow = renderPicker([session(1)], { currentBranch: 'main' });
    const footer = within(narrow.container).getByText(/to toggle branch/);
    // boxWidth 36, minus border 2 and the row's padding 2.
    // 箱の幅 36 から枠線 2 と行の余白 2 を引いた 32 桁以内。
    expect(getCachedStringWidth(footer.textContent ?? '')).toBeLessThanOrEqual(
      32,
    );
    expect(footer.textContent).toMatch(/…$/);
  });

  it('rebuilds the preview box on a width-only resize too', async () => {
    // The preview branch folds the same two values into its own key for the
    // same reason; a width-only resize has to rebuild it as well.
    // プレビュー側も同じ理由で同じ 2 つの値（幅と高さ）を自分のキーに織り込んでいる。幅だけの変更でも作り直す必要がある。
    const { container, rerender } = renderPicker([session(1), session(2)], {
      enablePreview: true,
      sessionService: serviceWith(vi.fn().mockResolvedValue(loadedSession([]))),
    });
    press({ name: 'space', sequence: ' ' });
    await flush();
    const beforeResize = container.firstElementChild;

    mocks.state.width = 120;
    rerender();

    const afterResize = container.firstElementChild;
    expect(afterResize).not.toBe(beforeResize);
    expect(layoutOf(afterResize)).toMatchObject({
      width: dialogAreaWidth(120),
      flexShrink: 1,
    });
  });
});
