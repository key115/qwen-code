/** @jsxImportSource @opentui/react */
// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Render-side tests for the OpenTUI /mcp dialog (dialogs-mcp.test.ts holds
 * the pure helpers). The native renderer is faked the same way as
 * dialogs-hooks.test.tsx — box/text render as div/span, keyboard handlers are
 * captured and driven directly — with the rows' mouse handlers carried onto
 * the DOM elements so hover and click can be fired.
 *
 * 日本語
 * OpenTUI 版 /mcp ダイアログの描画側テスト（純粋なヘルパーは dialogs-mcp.test.ts にある）。
 * ネイティブレンダラーは dialogs-hooks.test.tsx と同じ方法で偽装する（box/text は div/span として
 * 描画し、キーボードハンドラーは捕捉して直接呼ぶ）。加えて、行のマウスハンドラーを DOM 要素へ
 * 引き継ぐので、ホバーやクリックのイベントも発火できる。
 */

// 【補足】このファイルの役割: ./dialogs-mcp.tsx の OpenTuiMcpDialog を描画し、主に
// 「端末の高さ（availableTerminalHeight）に合わせた一覧の表示範囲（ウィンドウ）」を検証する。
// 画面は サーバー一覧 → サーバー詳細（情報行 + アクション行）→ ツール/リソース一覧 → 個別詳細 と遷移する。
// 繰り返し検証している不変条件は次の 2 つ:
//   1. Enter で確定できるのは「実際に画面に描かれている行」だけ（見えない行を選べてはいけない）
//   2. 各行は行予算で物理 1 行として計上されるので、長い文字列は折り返さず切り詰める
//      （折り返すと枠が領域からはみ出し、表示範囲の計算が狂う）
// ホバーでカーソルが動いても表示範囲がずれない（クリックした行がそのまま開く）ことも確認する。

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';

// 【補足】vi.mock のファクトリから共有する状態と JSX ランタイムの代替を巻き上げ定義する。
// box/text は div/span に変換し、onMouseOver / onMouseUp だけは DOM 要素へ渡して
// fireEvent でホバー/クリックを再現できるようにしている（他の props は捨てる）。
const mocks = vi.hoisted(() => {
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
        const { onMouseOver, onMouseUp } = (config ?? {}) as Record<
          string,
          unknown
        >;
        return React.createElement(
          type === 'box' ? 'div' : 'span',
          {
            ...(key === undefined ? null : { key }),
            ...(onMouseOver ? { onMouseOver } : null),
            ...(onMouseUp ? { onMouseUp } : null),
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

vi.mock('@opentui/core', () => ({
  SyntaxStyle: { fromStyles: () => ({}) },
  MouseButton: { LEFT: 0 },
}));

// 【補足】useKeyboard の代替: マウント時にハンドラーを登録しアンマウント時に外す。
// ref 経由で常に最新のハンドラーを呼ぶ。
vi.mock('@opentui/react', async () => {
  const React = await import('react');
  return {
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

vi.mock('@opentui/react/jsx-runtime', () => mocks.buildJsxRuntime());
vi.mock('@opentui/react/jsx-dev-runtime', () => mocks.buildJsxRuntime());
// 【補足】色定義 C は、どのキーを読んでも '#ffffff' を返す Proxy に置き換える。
vi.mock('./theme.js', () => ({
  C: new Proxy({}, { get: () => '#ffffff' }),
}));

import { MCPServerStatus } from '@qwen-code/qwen-code-core/tools/mcp-status.js';
import {
  OpenTuiMcpDialog,
  resolveFollowScrollOffset,
  type McpResourceInfo,
  type McpServerInfo,
  type McpToolInfo,
} from './dialogs-mcp.js';
import { wrappedRows } from './dialogs-core.js';

// 【補足】OpenTUI の KeyEvent に似せたキーイベントを作る（修飾キーはすべて false）。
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

// 【補足】登録済みの全キーハンドラーへキーを送り、async act() で再レンダー完了まで待つ。
async function press(name: string): Promise<void> {
  await act(async () => {
    for (const handler of [...mocks.state.keyboardHandlers]) {
      handler(baseKeyEvent({ name, sequence: name }));
    }
  });
}

// 【補足】テスト用の McpServerInfo を作る。既定は接続済み・認証不要・有効な user 由来サーバー。
function serverWith(overrides: Partial<McpServerInfo>): McpServerInfo {
  return {
    name: 'srv',
    status: MCPServerStatus.CONNECTED,
    source: 'user',
    toolCount: 0,
    invalidToolCount: 0,
    promptCount: 0,
    resourceCount: 0,
    isDisabled: false,
    hasOAuthTokens: false,
    requiresAuth: false,
    ...overrides,
  };
}

// 【補足】表示範囲（最大 10 行）を超えるよう、ツール・リソース・サーバーを 12 個ずつ用意する。
// Array.from({ length: n }, fn) は 0..n-1 の各添字で fn を呼んだ配列を作る定番イディオム。
const twelveTools: McpToolInfo[] = Array.from({ length: 12 }, (_, i) => ({
  name: `tool_${i}`,
  isValid: true,
}));

const twelveResources: McpResourceInfo[] = Array.from(
  { length: 12 },
  (_, i) => ({ uri: `res://resource_${i}` }),
);

const twelveServers: McpServerInfo[] = Array.from({ length: 12 }, (_, i) =>
  serverWith({ name: `srv_${i}` }),
);

describe('OpenTuiMcpDialog list windows', () => {
  beforeEach(() => {
    mocks.state.keyboardHandlers.length = 0;
    mocks.state.width = 100;
  });

  it('keeps the tool window put on hover, so a click opens the row under the pointer', async () => {
    // A twelve-tool server in a three-row window (region 12 minus the frame,
    // header, margin and footer). Hovering a painted row sets the cursor to
    // it; a window re-derived from the cursor on every render would pin the
    // cursor to the window's bottom edge and slide the window under the
    // pointer, so the row a click opens stops being the row it landed on.
    //
    // 日本語
    // ツール 12 個のサーバーを、3 行の表示範囲（領域 12 行から枠・ヘッダー・余白・フッターを引いた残り）で表示する。
    // 描かれた行にホバーするとカーソルがその行へ移る。もし表示範囲を毎レンダーでカーソルから計算し直すと、
    // カーソルが範囲の下端に固定されて範囲がポインターの下でずれ、クリックで開く行がポインターの乗った行と
    // 食い違ってしまう。
    render(
      <OpenTuiMcpDialog
        servers={[serverWith({ toolCount: 12 })]}
        getServerTools={() => twelveTools}
        availableTerminalHeight={12}
        onClose={() => {}}
      />,
    );

    await press('return'); // server list → server detail （サーバー一覧 → サーバー詳細）
    await press('return'); // detail → View tools → tool list （詳細 → View tools → ツール一覧）

    // Walk the cursor to tool_5: the window follows to paint tool_3..tool_5.
    // カーソルを tool_5 まで進める: 表示範囲が追従し tool_3〜tool_5 が描かれる。
    for (let i = 0; i < 5; i++) await press('down');
    expect(screen.queryByText('tool_2')).toBeNull();
    expect(screen.getByText('tool_5')).toBeTruthy();

    // Hovering the window's first painted row must not move the window.
    // 範囲内の先頭に描かれた行へホバーしても、表示範囲は動いてはならない。
    await act(async () => {
      fireEvent.mouseOver(screen.getByText('tool_3'));
    });
    expect(screen.queryByText('tool_2')).toBeNull();
    expect(screen.getByText('tool_4')).toBeTruthy();
    expect(screen.getByText('tool_5')).toBeTruthy();

    // And the click opens the row the pointer is on.
    // そしてクリックはポインターが乗っている行を開く（'(no description)' はツール詳細画面の本文）。
    await act(async () => {
      fireEvent.mouseUp(screen.getByText('tool_3'), { button: 0 });
    });
    expect(screen.getByText('(no description)')).toBeTruthy();
    expect(screen.getByText('tool_3')).toBeTruthy();
  });

  it('keeps the resource window put on hover', async () => {
    render(
      <OpenTuiMcpDialog
        servers={[serverWith({ resourceCount: 12 })]}
        getServerResources={() => twelveResources}
        availableTerminalHeight={12}
        onClose={() => {}}
      />,
    );

    await press('return'); // server list → server detail （サーバー一覧 → サーバー詳細）
    await press('return'); // detail → View resources → resource list （詳細 → View resources → リソース一覧）

    for (let i = 0; i < 5; i++) await press('down');
    expect(screen.queryByText('res://resource_2')).toBeNull();
    expect(screen.getByText('res://resource_5')).toBeTruthy();

    await act(async () => {
      fireEvent.mouseOver(screen.getByText('res://resource_3'));
    });
    expect(screen.queryByText('res://resource_2')).toBeNull();
    expect(screen.getByText('res://resource_4')).toBeTruthy();
    expect(screen.getByText('res://resource_5')).toBeTruthy();

    await act(async () => {
      fireEvent.mouseUp(screen.getByText('res://resource_3'), { button: 0 });
    });
    // The resource detail body repeats the URI as its own row.
    // リソース詳細の本文は URI を独立した行として再表示する。
    expect(
      screen.getAllByText('res://resource_3').length,
    ).toBeGreaterThanOrEqual(1);
  });

  it('windows the server list, so Enter only opens a painted server', async () => {
    // Twelve servers in one group paint thirteen rows (the group header plus
    // one per server); the region-12 window pays three of them, and the
    // window follows the cursor.
    //
    // 日本語
    // 1 グループに 12 サーバーあると 13 行（グループ見出し + サーバーごとに 1 行）になる。
    // 領域 12 行の表示範囲が払えるのはそのうち 3 行で、範囲はカーソルに追従する。
    render(
      <OpenTuiMcpDialog
        servers={twelveServers}
        availableTerminalHeight={12}
        onClose={() => {}}
      />,
    );

    expect(screen.queryByText('srv_11')).toBeNull();
    for (let i = 0; i < 10; i++) await press('down');
    // The cursor's row is painted; the rows scrolled past are not.
    // カーソルのある行は描かれ、スクロールで通り過ぎた行は描かれない。
    expect(screen.getByText('srv_10')).toBeTruthy();
    expect(screen.queryByText('srv_0')).toBeNull();

    await press('return');
    // Enter opened the painted row's server: the detail header carries its
    // name.
    // Enter で描かれていた行のサーバーが開いた: 詳細ヘッダーにその名前が出る。
    expect(screen.getByText('srv_10')).toBeTruthy();
  });

  it('refuses the arrows and Enter on a zero-row server window', async () => {
    // Region 8 leaves the window max(0, min(10, 8 - 9)) = 0 rows.
    // 領域 8 行では表示範囲は max(0, min(10, 8 - 9)) = 0 行になる。
    // 【補足】何も描かれていないのに矢印キーや Enter が効くと、見えない行を開いてしまうので拒否する。
    render(
      <OpenTuiMcpDialog
        servers={twelveServers}
        availableTerminalHeight={8}
        onClose={() => {}}
      />,
    );

    await press('down');
    await press('return');
    // The detail step never opens: the footer still belongs to the server
    // list, and the detail step's own footer never appears. (A 'Status:'
    // tell would be blind here — the detail step's window is zero rows at
    // this region too.)
    //
    // 日本語
    // 詳細画面は開かない: フッターはサーバー一覧のままで、詳細画面のフッターは現れない。
    // （'Status:' の有無で判定するのは無意味: この領域では詳細画面の表示範囲も 0 行だから。）
    expect(screen.getByText(/Esc to close/)).toBeTruthy();
    expect(screen.queryByText(/Esc to back/)).toBeNull();
  });

  it('settles instead of ping-ponging when the tool window has zero rows', async () => {
    // Region 12 mounts the tool list with a three-row window; shrinking to
    // region 9 leaves zero rows, and the follow-scroll effect must hold the
    // offset rather than alternate between the cursor and the list end
    // forever.
    //
    // 日本語
    // 領域 12 行でツール一覧を 3 行の表示範囲でマウントし、領域を 9 行へ縮めると 0 行になる。
    // このとき追従スクロールの effect はオフセットを保持しなければならず、カーソル位置と一覧末尾の間を
    // 永遠に行き来（ping-pong）してはならない。
    // 【補足】行き来すると setState → 再レンダー → setState の無限ループになり、React が
    // "Maximum update depth exceeded" で落ちる。
    const { rerender } = render(
      <OpenTuiMcpDialog
        servers={[serverWith({ toolCount: 12 })]}
        getServerTools={() => twelveTools}
        availableTerminalHeight={12}
        onClose={() => {}}
      />,
    );
    await press('return'); // server list → server detail （サーバー一覧 → サーバー詳細）
    await press('return'); // detail → View tools → tool list （詳細 → View tools → ツール一覧）
    expect(screen.getByText('tool_0')).toBeTruthy();

    rerender(
      <OpenTuiMcpDialog
        servers={[serverWith({ toolCount: 12 })]}
        getServerTools={() => twelveTools}
        availableTerminalHeight={9}
        onClose={() => {}}
      />,
    );
    // The render settles with nothing painted and no update-depth blowup.
    // 何も描かれない状態で描画が落ち着き、更新深度の超過エラーも起きない。
    expect(screen.queryByText('tool_0')).toBeNull();
  });

  it('clips the tool row’s trailing invalid-reason run to the columns the name leaves', async () => {
    // The row is charged one physical row: the name column owns 42 columns
    // (40 + the marker's 2), so the server-supplied reason clips at the
    // remaining 50 instead of wrapping onto a row nobody paid for.
    //
    // 日本語
    // 行は物理 1 行として計上される: 名前カラムが 42 桁（40 + 記号の 2）を使うので、サーバーから来た
    // 無効理由の文字列は残り 50 桁で切り詰め、誰も行予算を払っていない 2 行目へ折り返さない。
    // 【補足】'invalid: ' の 9 桁を除き、理由本体は 41 桁で切れる。
    render(
      <OpenTuiMcpDialog
        servers={[serverWith({ toolCount: 1 })]}
        getServerTools={() => [
          { name: 'tool_0', isValid: false, invalidReason: 'x'.repeat(200) },
        ]}
        availableTerminalHeight={20}
        onClose={() => {}}
      />,
    );
    await press('return'); // server list → detail （サーバー一覧 → 詳細）
    await press('return'); // detail → View tools → tool list （詳細 → View tools → ツール一覧）
    expect(screen.getByText(`invalid: ${'x'.repeat(41)}`)).toBeTruthy();
    // The painted span reads 'invalid: ' + the reason, so a bare
    // queryByText('x'.repeat(42)) can never match anything; read the raw
    // text content for the absence side.
    // 描かれる span は 'invalid: ' + 理由 なので、単純な queryByText('x'.repeat(42)) は何にも一致しない
    // （常に通ってしまう）。「無いこと」の確認には生のテキスト内容を読む。
    expect((document.body.textContent ?? '').includes('x'.repeat(42))).toBe(
      false,
    );
  });

  it('clips both runs of a resource row to the one row it is charged', async () => {
    // The friendly run was painted raw while the URI's budget subtracted its
    // UTF-16 length. A double-width title makes the two disagree: fifty 界
    // are 51 units but 101 columns, so a .length budget leaves the URI 39
    // columns the row does not have; the column measurement leaves it the
    // thirty-column floor instead — the URI is the row's identity.
    //
    // 日本語
    // 以前は表示名（friendly run）をそのまま描き、URI の予算からはその UTF-16 長を引いていた。
    // 全角のタイトルだと両者が食い違う: '界' 50 個は 51 単位だが表示幅は 101 桁なので、.length で数えると
    // URI に実際には無い 39 桁を残すことになる。表示幅で測れば URI には下限の 30 桁が残る
    // （URI はその行を識別する本体なので必ず確保する）。
    render(
      <OpenTuiMcpDialog
        servers={[serverWith({ resourceCount: 1 })]}
        getServerResources={() => [
          {
            uri: 'res://' + 'u'.repeat(60),
            title: '界'.repeat(50),
          },
        ]}
        availableTerminalHeight={20}
        onClose={() => {}}
      />,
    );
    await press('return'); // server list → detail （サーバー一覧 → 詳細）
    await press('return'); // detail → View resources → resource list （詳細 → View resources → リソース一覧）
    const text = document.body.textContent ?? '';
    // The URI keeps its floor: thirty columns is 'res://' plus twenty-three
    // u's plus the truncation ellipsis, and the rest clips.
    // URI は下限を保つ: 30 桁 = 'res://' + u 23 個 + 省略記号 …、残りは切り詰められる。
    expect(text.includes('res://' + 'u'.repeat(23) + '…')).toBe(true);
    expect(text.includes('u'.repeat(24))).toBe(false);
    // The title gets what the URI leaves: 92 - 2 - 30 = 60 columns, which
    // is the leading space plus twenty-nine double-width glyphs.
    // タイトルは URI の残り 92 - 2 - 30 = 60 桁を使う: 先頭の空白 1 桁 + 全角 29 文字（58 桁）。
    expect(text.includes(' ' + '界'.repeat(29))).toBe(true);
    expect(text.includes('界'.repeat(30))).toBe(false);
  });

  it('clips the server row’s status run to the one row it is charged', () => {
    // The server row is charged one physical row, but the status run painted
    // raw: a rejected server's text runs past what the marker, the name
    // column and the separator leave, and at width 60 the wrap painted a
    // second row the window never paid for. The run clips at the seventeen
    // columns the row leaves it (52 - 2 - 30 - 3).
    //
    // 日本語
    // サーバー行は物理 1 行として計上されるのに、状態表示の文字列はそのまま描かれていた。却下された
    // サーバーの文言は、記号・名前カラム・区切りの残り幅を超え、幅 60 では範囲が払っていない 2 行目に
    // 折り返していた。この文字列は行が残す 17 桁（52 - 2 - 30 - 3）で切り詰める。
    mocks.state.width = 60;
    render(
      <OpenTuiMcpDialog
        servers={[serverWith({ approvalState: 'rejected' })]}
        onClose={() => {}}
      />,
    );
    const text = document.body.textContent ?? '';
    expect(text.includes('rejected — ed')).toBe(true);
    expect(text.includes('re-approve')).toBe(false);
  });

  it('caps an info value taller than the window, so the error and its actions paint together', async () => {
    // A bad handshake can fill the Error row with a parse dump taller than
    // the whole window; the whole-entry paint predicate is then
    // unsatisfiable and the error never paints, though Enter still commits
    // the action rows below it. The entry charges the window minus the rows
    // the entries below it pay, and the paint clips to the same rows.
    //
    // 日本語
    // ハンドシェイク失敗時、Error 行に表示範囲全体より高いパース結果のダンプが入ることがある。
    // 「項目全体が入るときだけ描く」という条件は満たせず、エラーは描かれないのに、その下の
    // アクション行は Enter で確定できてしまう。そこでこの項目は「範囲 − 下の項目が使う行数」だけを
    // 計上し、描画も同じ行数で切り詰める。
    const error = `Failed to parse: ${'e'.repeat(560)}`;
    render(
      <OpenTuiMcpDialog
        servers={[serverWith({ error })]}
        availableTerminalHeight={15}
        onClose={() => {}}
      />,
    );
    await press('return'); // server list → server detail （サーバー一覧 → サーバー詳細）

    // The error's leading rows paint, clipped to the four rows it is
    // charged (the seven-row window — the detail header's single measured
    // row is charged one, not the flat two — less the spacer and the two
    // action rows).
    //
    // 日本語
    // エラーの先頭部分は、計上された 4 行に切り詰めて描かれる（表示範囲 7 行 ― 詳細ヘッダーは測定上
    // 1 行なので固定の 2 行ではなく 1 行で計上 ― から、空行 1 行とアクション 2 行を引いた残り）。
    expect(screen.getByText(/Failed to parse:/)).toBeTruthy();
    const text = document.body.textContent ?? '';
    expect(text.includes('e'.repeat(500))).toBe(false);
    // The action row below the error still paints.
    // エラーの下のアクション行も描かれる。
    expect(screen.getByText('Disable')).toBeTruthy();
    // The clip pays rows, not columns: a bare column clip lets greedy word
    // wrap leave the row the long token starts partly empty, so the painted
    // value wraps into one more row than the four it is charged.
    //
    // 日本語
    // 切り詰めは桁数ではなく行数で行う: 単純な桁数での切り詰めだと、貪欲な単語折り返し（greedy word wrap）で
    // 長い単語が始まる行が途中で空いてしまい、描かれる値が計上した 4 行より 1 行多く折り返す。
    // 【補足】wrappedRows（dialogs-core.ts）で、値欄の幅 72 桁での実際の折り返し行数を測って確認する。
    const painted = screen.getByText(/Failed to parse:/).textContent ?? '';
    expect(wrappedRows(painted, 72)).toBeLessThanOrEqual(4);
  });

  it('refuses the resource list keys at a zero-row window', async () => {
    const { rerender } = render(
      <OpenTuiMcpDialog
        servers={[serverWith({ resourceCount: 12 })]}
        getServerResources={() => twelveResources}
        availableTerminalHeight={12}
        onClose={() => {}}
      />,
    );
    await press('return'); // server list → server detail （サーバー一覧 → サーバー詳細）
    await press('return'); // detail → View resources → resource list （詳細 → View resources → リソース一覧）

    rerender(
      <OpenTuiMcpDialog
        servers={[serverWith({ resourceCount: 12 })]}
        getServerResources={() => twelveResources}
        availableTerminalHeight={9}
        onClose={() => {}}
      />,
    );
    await press('down');
    await press('return');
    // No resource detail opens: had the keys moved and committed, the cursor
    // would carry resource_1, whose URI the detail paints in both the header
    // and the body. (Asserting resource_0's absence would be vacuous — that
    // row cannot paint in either world at a zero-row window.)
    //
    // 日本語
    // リソース詳細は開かない: もしキーが効いてカーソル移動と確定が起きていれば、カーソルは resource_1 にあり、
    // 詳細画面はその URI をヘッダーと本文の両方に描くはず。（resource_0 が無いことを確かめても無意味:
    // 0 行の表示範囲では、キーが効いても効かなくてもその行は描かれないから。）
    expect(screen.queryAllByText('res://resource_1')).toHaveLength(0);
  });

  it('refuses the tool list keys at a zero-row window', async () => {
    const { rerender } = render(
      <OpenTuiMcpDialog
        servers={[serverWith({ toolCount: 12 })]}
        getServerTools={() => twelveTools}
        availableTerminalHeight={12}
        onClose={() => {}}
      />,
    );
    await press('return'); // server list → server detail （サーバー一覧 → サーバー詳細）
    await press('return'); // detail → tool list （詳細 → ツール一覧）

    rerender(
      <OpenTuiMcpDialog
        servers={[serverWith({ toolCount: 12 })]}
        getServerTools={() => twelveTools}
        availableTerminalHeight={9}
        onClose={() => {}}
      />,
    );
    await press('down');
    await press('return');
    // No tool detail opens: the tool body ('(no description)') never mounts.
    // ツール詳細は開かない: ツール本文（'(no description)'）は一度もマウントされない。
    expect(screen.queryByText('(no description)')).toBeNull();
    expect(screen.queryByText('tool_0')).toBeNull();
  });

  it('re-anchors the window to the cursor in the committed frame when the list changes identity', () => {
    // The state offset holds the previous list's window for a render after
    // the cursor resets (another server's tools, a re-entered step): the
    // committed frame must re-derive the window around the cursor, or Enter
    // would commit a row nothing painted.
    //
    // 日本語
    // カーソルがリセットされた後（別サーバーのツール一覧、画面への再入など）も、state のオフセットは
    // 1 レンダーの間だけ前の一覧の表示範囲を保持している。確定されるフレームでは表示範囲をカーソル周りに
    // 計算し直さなければならない。そうしないと、Enter が何も描かれていない行を確定してしまう。
    // 【補足】resolveFollowScrollOffset(現在のオフセット, カーソル, 項目数, 表示行数) の戻り値を直接検証する。
    expect(resolveFollowScrollOffset(3, 0, 12, 3)).toBe(0);
    // A cursor inside the window leaves the offset alone (the hover rule).
    // カーソルが範囲内ならオフセットはそのまま（ホバー時のルール）。
    expect(resolveFollowScrollOffset(3, 5, 12, 3)).toBe(3);
    // A cursor past the window's bottom edge scrolls the window to it.
    // カーソルが範囲の下端を越えたら、範囲をそこまでスクロールする。
    expect(resolveFollowScrollOffset(3, 6, 12, 3)).toBe(4);
    // A zero-row window has no anchor; the offset only clamps into range.
    // 0 行の範囲には基準点が無いので、オフセットは有効範囲内に収めるだけ。
    expect(resolveFollowScrollOffset(5, 0, 3, 0)).toBe(3);
  });

  it('paints every server the region can pay for, beyond the ten-row list cap', () => {
    // ink caps the tool and resource lists at ten rows but leaves the server
    // list unwindowed; the region budget — not the cap — bounds it. Region
    // 35 leaves the window 26 rows, and thirteen server rows paint.
    //
    // 日本語
    // ink はツール/リソース一覧を 10 行に制限するが、サーバー一覧には表示範囲の制限を設けていない。
    // サーバー一覧を制限するのは上限値ではなく領域の行予算。領域 35 行では範囲は 26 行あり、
    // サーバーの 13 行（見出し + 12 サーバー）がすべて描かれる。
    render(
      <OpenTuiMcpDialog
        servers={twelveServers}
        availableTerminalHeight={35}
        onClose={() => {}}
      />,
    );
    expect(screen.getByText('srv_0')).toBeTruthy();
    expect(screen.getByText('srv_11')).toBeTruthy();
  });

  it('paints the server error in full, charged the rows it wraps into', async () => {
    // A 201-column error wraps to four rows at the value's 72-column width.
    // The region-15 window pays six rows and follows the action cursor, so
    // the whole error paints with the cursor's action while the info rows
    // above the window stay off — including Prompts:, which would paint if
    // the wrap's rows were not charged into the window's row count.
    //
    // 日本語
    // 201 桁のエラーは、値欄の幅 72 桁では 4 行に折り返す。領域 15 行の表示範囲は 6 行を払い、
    // アクションのカーソルに追従するので、エラー全体がカーソルのアクションと一緒に描かれ、範囲より上の
    // 情報行は表示されない。折り返しの行数を範囲の行数に計上していなければ Prompts: 行が描かれてしまうはず。
    const error = `Failed to connect: ${'x'.repeat(140)} retry with --debug for the transport log`;
    render(
      <OpenTuiMcpDialog
        servers={[serverWith({ error })]}
        availableTerminalHeight={15}
        onClose={() => {}}
      />,
    );
    await press('return'); // server list → server detail （サーバー一覧 → サーバー詳細）
    expect(screen.getByText(/transport log$/)).toBeTruthy();
    expect(screen.queryByText('Status:')).toBeNull();
    expect(screen.queryByText('Prompts:')).toBeNull();
    expect(screen.getByText('Disable')).toBeTruthy();
  });

  it('windows the server detail column, so Enter only commits a painted action', async () => {
    // Seven info rows (the command wraps to two), the spacer and three
    // actions make twelve rows; the region-12 window pays three, and it
    // follows the action cursor in physical rows.
    //
    // 日本語
    // 情報行 7 行（コマンドが 2 行に折り返す）、空行、アクション 3 つで計 12 行。領域 12 行の表示範囲は
    // 3 行を払い、アクションのカーソルに物理行単位で追従する。
    // 【補足】↓ 2 回で Authenticate に移り、Enter で onServerAction(server, 'authenticate') が呼ばれる。
    const onServerAction = vi.fn();
    render(
      <OpenTuiMcpDialog
        servers={[
          serverWith({ toolCount: 12, command: 'x'.repeat(80), error: 'boom' }),
        ]}
        availableTerminalHeight={12}
        onClose={() => {}}
        onServerAction={onServerAction}
      />,
    );
    await press('return'); // server list → server detail （サーバー一覧 → サーバー詳細）
    expect(screen.getByText('View tools')).toBeTruthy();
    expect(screen.queryByText('Status:')).toBeNull();

    await press('down');
    await press('down');
    expect(screen.getByText('Authenticate')).toBeTruthy();
    await press('return');
    expect(onServerAction).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'srv' }),
      'authenticate',
    );
  });

  it('pins the --debug hint below the windowed server list when a server is disconnected', async () => {
    // Twelve servers, one disconnected: the hint rows used to ride the
    // scroll window at the list's tail, where a cursor that can only sit on
    // a server row never scrolls them into view — the one diagnostic the
    // long-list case exists for never painted. The hint is pinned below the
    // window now, paid two rows out of the region budget, so it survives the
    // overflow.
    //
    // 日本語
    // 12 サーバーのうち 1 つが切断中。以前はヒント行がスクロール範囲の一覧末尾に乗っていたが、カーソルは
    // サーバー行にしか止まれないので、そこまでスクロールされることがなかった。長い一覧のときにこそ必要な
    // 唯一の診断情報が、一度も描かれなかったのである。現在はヒントを範囲の下に固定し、領域の行予算から
    // 2 行を払うので、一覧があふれても残る。
    const servers = [
      serverWith({ name: 'srv_0', status: MCPServerStatus.DISCONNECTED }),
      ...Array.from({ length: 11 }, (_, i) =>
        serverWith({ name: `srv_${i + 1}` }),
      ),
    ];
    render(
      <OpenTuiMcpDialog
        servers={servers}
        availableTerminalHeight={12}
        onClose={() => {}}
      />,
    );

    expect(screen.getByText(/Run qwen --debug to see error logs/)).toBeTruthy();
    for (let i = 0; i < 11; i++) await press('down');
    // The window followed the cursor to the last server; the hint stayed.
    // 表示範囲はカーソルを追って最後のサーバーまで移動し、ヒントは残ったまま。
    expect(screen.getByText('srv_11')).toBeTruthy();
    expect(screen.getByText(/Run qwen --debug to see error logs/)).toBeTruthy();
  });

  it('charges the step footer the rows it wraps into at a narrow width', () => {
    // At a forty-column terminal the 46-column server-list footer wraps to
    // two rows, so the measured step chrome is ten, not the flat nine:
    // region twelve leaves the server list two rows — the group header and
    // srv_0 — and the --debug hint (gated on three) stays off. The flat
    // count left three rows, paid the hint two of them, and grew the frame
    // a row past the region; the one-row window then followed the cursor
    // onto srv_0, scrolling the group header off.
    //
    // 日本語
    // 40 桁の端末では 46 桁のサーバー一覧フッターが 2 行に折り返すので、測定上の画面周りの行数は固定の 9 ではなく 10。
    // 領域 12 行ではサーバー一覧に 2 行（グループ見出しと srv_0）が残り、--debug ヒント（3 行以上が条件）は出ない。
    // 固定値で数えていた頃は 3 行残してヒントに 2 行を払い、枠が領域から 1 行はみ出していた。さらに 1 行の
    // 範囲がカーソルを追って srv_0 へ移り、グループ見出しが画面外へスクロールしていた。
    mocks.state.width = 40;
    const servers = [
      serverWith({ name: 'srv_0', status: MCPServerStatus.DISCONNECTED }),
      ...Array.from({ length: 11 }, (_, i) =>
        serverWith({ name: `srv_${i + 1}` }),
      ),
    ];
    render(
      <OpenTuiMcpDialog
        servers={servers}
        availableTerminalHeight={12}
        onClose={() => {}}
      />,
    );

    expect(screen.getByText(/User MCPs/)).toBeTruthy();
    expect(screen.getByText('srv_0')).toBeTruthy();
    expect(screen.queryByText(/Run qwen --debug/)).toBeNull();
  });

  it('lets the --debug hint yield when the region leaves the list two rows', async () => {
    // Region 11 (a 16-row terminal, a short window or a tmux split) leaves
    // bodyWindowRows = 2. The hint used to take both at >= 2, so the list
    // painted zero of twelve servers while the step header still counted
    // them, and the zero-row refusal killed the arrows and Enter with it —
    // one row *less* of region painted a server. The hint only spends rows
    // the list can spare.
    //
    // 日本語
    // 領域 11 行（16 行の端末、低いウィンドウ、tmux の分割など）では bodyWindowRows = 2 になる。以前は
    // 2 以上でヒントが 2 行とも使ってしまい、画面ヘッダーは 12 サーバーと数えているのに一覧には 0 個しか
    // 描かれず、0 行時の拒否で矢印キーと Enter も効かなくなった ― 領域が 1 行「少ない」方がサーバーが
    // 描かれるという逆転が起きていた。ヒントは一覧に余裕がある行だけを使う。
    const servers = [
      serverWith({ name: 'srv_0', status: MCPServerStatus.DISCONNECTED }),
      ...Array.from({ length: 11 }, (_, i) =>
        serverWith({ name: `srv_${i + 1}` }),
      ),
    ];
    render(
      <OpenTuiMcpDialog
        servers={servers}
        availableTerminalHeight={11}
        onClose={() => {}}
      />,
    );

    expect(screen.getByText('srv_0')).toBeTruthy();
    expect(screen.queryByText(/Run qwen --debug to see error logs/)).toBeNull();

    await press('return');
    expect(screen.getByText(/Esc to back/)).toBeTruthy();
  });
});
