/** @jsxImportSource @opentui/react */
// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * OpenTUI /permissions dialog: the rule rows are config-supplied, so every
 * run a window charges as one physical row is sanitized and clipped to it.
 * The native renderer is faked the same way as dialogs-arena.test.tsx:
 * box/text render as div/span.
 *
 * 日本語
 * OpenTUI 版 /permissions ダイアログのテスト。ルール行の内容は設定ファイル由来（外部入力）なので、
 * ウィンドウ計算で「物理 1 行」として扱う部分はすべて無害化（sanitize）し、その幅に切り詰める必要がある。
 * ネイティブレンダラーは dialogs-arena.test.tsx と同じ方法で偽装する: box/text を div/span として描画する。
 */

// 【補足】このファイルの役割: OpenTuiPermissionsDialog（dialogs-permissions.tsx）を jsdom 上で描画し、
// 1. スクリーンリーダー向け入力欄（data-screen-reader-id 属性）のキャレット位置・プレースホルダー表示
// 2. ルール入力欄でのカーソル編集・貼り付け（末尾改行・複数行・サロゲートペア文字）
// 3. ディレクトリ補完候補の表示と Tab での適用
// 4. 狭い端末幅・低い高さでの行数予算（折り返しで枠がはみ出さないこと）
// 5. 設定ファイル由来の改行を含む文字列が 1 行に平坦化され、偽の行を表示（なりすまし spoofing）できないこと
// を検証する。キー入力単位の挙動を見るテストで、バースト入力は dialogs-permissions.burst.test.tsx が担当する。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { render, screen } from '@testing-library/react';

// 【補足】モックファクトリー（vi.mock）から参照する共有状態と JSX ランタイムの代用品。
// vi.mock は import より先に実行されるため、vi.hoisted() で先に作っておく必要がある。
// box/text の id 属性は data-screen-reader-id として DOM に残し、スクリーンリーダー用の構造をテストで調べられるようにする。
const mocks = vi.hoisted(() => {
  const state = {
    keyboardHandlers: [] as Array<(key: unknown) => void>,
    pasteHandlers: [] as Array<(event: unknown) => void>,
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
        const id = (config as { id?: string } | null)?.id;
        return React.createElement(
          type === 'box' ? 'div' : 'span',
          {
            ...(key === undefined ? null : { key }),
            ...(id ? { 'data-screen-reader-id': id } : null),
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
  decodePasteBytes: (bytes: Uint8Array) => Buffer.from(bytes).toString('utf8'),
}));

// 【補足】@opentui/react のフックのモック。useKeyboard / usePaste はマウント時にハンドラーを共有配列へ登録し、
// アンマウント時に外す。ref に最新のハンドラーを入れるので、再レンダー後も最新の状態で処理される。
vi.mock('@opentui/react', async () => {
  const React = await import('react');
  return {
    useAppContext: (
      await import('../../test-utils/opentui-catalog.js')
    ).catalogAppContext(mocks.state.keyboardHandlers),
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
    usePaste: (handler: (event: unknown) => void) => {
      const ref = React.useRef(handler);
      ref.current = handler;
      React.useEffect(() => {
        const fn = (event: unknown) => ref.current(event);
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

vi.mock('@opentui/react/jsx-runtime', () => mocks.buildJsxRuntime());
vi.mock('@opentui/react/jsx-dev-runtime', () => mocks.buildJsxRuntime());

import { act } from 'react';
import { OpenTuiPermissionsDialog } from './dialogs-permissions.js';
import type { PermissionRuleEntry } from './dialogs-permissions.js';
import { getCachedStringWidth } from '../utils/textUtils.js';

// 【補足】1 キーを act() で包んで送るヘルパー。act() により React の状態更新が反映されてから次の検証に進む。
function press(name: string) {
  act(() => {
    for (const handler of [...mocks.state.keyboardHandlers]) {
      handler({ name, sequence: name });
    }
  });
}

function renderPermissions(
  rules: PermissionRuleEntry[],
  availableTerminalHeight?: number,
) {
  return render(
    <OpenTuiPermissionsDialog
      rules={rules}
      directories={[]}
      initialDirectories={[]}
      onAddRule={vi.fn()}
      onDeleteRule={vi.fn()}
      onAddDirectory={vi.fn()}
      onRemoveDirectory={vi.fn()}
      onExit={vi.fn()}
      availableTerminalHeight={availableTerminalHeight}
    />,
  );
}

const temporaryDirectories: string[] = [];

// 【補足】貼り付けイベントを送るヘルパー。preventDefault が呼ばれたか（＝ダイアログが貼り付けを消費したか）を検証できるよう event を返す。
function paste(text: string) {
  const event = { bytes: Buffer.from(text), preventDefault: vi.fn() };
  act(() => {
    for (const handler of [...mocks.state.pasteHandlers]) {
      handler(event);
    }
  });
  return event;
}

describe('OpenTuiPermissionsDialog rule rows', () => {
  beforeEach(() => {
    mocks.state.keyboardHandlers.length = 0;
    mocks.state.pasteHandlers.length = 0;
    mocks.state.width = 100;
  });

  afterEach(() => {
    for (const directory of temporaryDirectories.splice(0)) {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  // 【補足】検索ボックスがスクリーンリーダー用の入力レーン（screen-reader-input-line）として描画され、
  // 文字入力に合わせてキャレット位置（caret-active-N）が進むことを確認する。
  it('routes the rule-list search box through the screen-reader input lane', () => {
    const { container } = renderPermissions([]);
    const field = () =>
      container.querySelector(
        '[data-screen-reader-id^="screen-reader-input-line"]',
      );
    expect(
      field()?.querySelector(
        '[data-screen-reader-id="screen-reader-caret-active-0"]',
      ),
    ).toBeTruthy();
    press('r');
    press('e');
    expect(
      field()?.querySelector(
        '[data-screen-reader-id="screen-reader-caret-active-2"]',
      ),
    ).toBeTruthy();
    expect(field()?.textContent).toContain('re');
  });

  // 【補足】空の検索ボックスは「プレースホルダー表示中」として印が付くが、キャレットは残すこと。1 文字入力で印が外れる。
  it('marks the empty search box as a placeholder while keeping its caret', () => {
    const { container } = renderPermissions([]);
    const field = () =>
      container.querySelector(
        '[data-screen-reader-id^="screen-reader-input-line"]',
      );
    expect(field()?.getAttribute('data-screen-reader-id')).toBe(
      'screen-reader-input-line-placeholder',
    );
    expect(
      field()?.querySelector(
        '[data-screen-reader-id="screen-reader-caret-active-0"]',
      ),
    ).toBeTruthy();
    press('r');
    expect(field()?.getAttribute('data-screen-reader-id')).toBe(
      'screen-reader-input-line',
    );
  });

  // 【補足】入力欄内でカーソルを左に動かしてバックスペース → 文字挿入、というキャレット位置での編集を確認する。
  it('edits a permission rule at its caret before submitting it', () => {
    renderPermissions([]);
    press('return');
    for (const character of 'Bash(lx)') press(character);
    press('left');
    press('backspace');
    press('s');
    press('return');
    expect(screen.getByText('Bash(ls)')).toBeTruthy();
    expect(screen.getByText('Where should this rule be saved?')).toBeTruthy();
  });

  // 【補足】絵文字（😀）は UTF-16 では 2 コード単位（サロゲートペア）。バックスペースで 1 文字（コードポイント）として丸ごと消えることを確認する。
  it('pastes a rule and removes a supplementary code point at its caret', () => {
    renderPermissions([]);
    press('return');
    paste('Bash(😀x)');
    press('left');
    press('left');
    press('backspace');
    press('return');
    expect(screen.getByText('Bash(x)')).toBeTruthy();
    expect(screen.getByText('Where should this rule be saved?')).toBeTruthy();
  });

  it('paints a pasted rule whose clipboard trailing newline would hide it', () => {
    // A single-line field paints only the caret's line, so a kept LF leaves
    // the caret on an empty second line: the row reads blank while Enter
    // still submits the trimmed buffer the user never saw.
    // 日本語
    // 1 行入力欄はキャレットのある行だけを描画する。そのため改行（LF）を残すとキャレットが空の 2 行目に乗り、
    // 行は空に見えるのに、Enter ではユーザーが見ていない（末尾をトリムした）バッファが送信されてしまう。
    const { container } = renderPermissions([]);
    press('return');
    const event = paste('Bash(ls)\n');
    expect(container.textContent).toContain('Bash(ls)');
    expect(event.preventDefault).toHaveBeenCalledTimes(1);
    press('return');
    expect(screen.getByText('Where should this rule be saved?')).toBeTruthy();
  });

  // 【補足】2 行の貼り付けは改行を空白に置き換えて 1 行として表示し、その内容がそのまま送信対象になる。
  it('paints both lines of a two-line rule paste as the one row it submits', () => {
    const { container } = renderPermissions([]);
    press('return');
    paste('Bash(rm)\nBash(curl)');
    expect(container.textContent).toContain('Bash(rm) Bash(curl)');
  });

  // 【補足】ディレクトリ入力欄でも末尾改行付きの貼り付けで内容が隠れないことを確認する。
  it('paints a pasted directory path whose trailing newline would hide it', () => {
    const { container } = renderPermissions([]);
    press('tab');
    press('tab');
    press('tab');
    press('return');
    expect(screen.getByText('Enter directory path…')).toBeTruthy();
    paste('/tmp/pasted-directory\n');
    expect(container.textContent).toContain('/tmp/pasted-directory');
  });

  // 【補足】入力パスの配下にあるディレクトリが補完候補として出る（隠しディレクトリ・通常ファイルは出ない）。
  // ↓で 2 番目の候補を選び Tab で適用、Enter で実パス（realpath）が追加されることを確認する。
  it('lists directory candidates and applies the selected one with Tab', () => {
    const directory = mkdtempSync(join(tmpdir(), 'qwen-permissions-complete-'));
    temporaryDirectories.push(directory);
    mkdirSync(join(directory, 'alpha'));
    mkdirSync(join(directory, 'beta'));
    mkdirSync(join(directory, '.hidden'));
    writeFileSync(join(directory, 'ordinary.txt'), 'fixture');
    const onAddDirectory = vi.fn();
    render(
      <OpenTuiPermissionsDialog
        rules={[]}
        directories={[]}
        initialDirectories={[]}
        onAddRule={vi.fn()}
        onDeleteRule={vi.fn()}
        onAddDirectory={onAddDirectory}
        onRemoveDirectory={vi.fn()}
        onExit={vi.fn()}
      />,
    );
    press('tab');
    press('tab');
    press('tab');
    press('return');
    paste(directory + '/');
    expect(screen.getByText(/^alpha\/\s+directory$/)).toBeTruthy();
    expect(screen.getByText(/^beta\/\s+directory$/)).toBeTruthy();
    expect(screen.queryByText(/^\.hidden\/\s+directory$/)).toBeNull();
    expect(screen.queryByText(/^ordinary\.txt\/\s+directory$/)).toBeNull();
    const candidates = screen.getAllByText(/^(alpha|beta)\/\s+directory$/);
    const selectedName = candidates[1].textContent!.split('/')[0];
    press('down');
    press('tab');
    press('return');
    expect(onAddDirectory).toHaveBeenCalledExactlyOnceWith(
      realpathSync(join(directory, selectedName)),
    );
  });

  it('clips the add-rule scope row to the framed width, so it cannot wrap', () => {
    // The scope step paints inside the DialogFrame — border and padding take
    // four columns of the area width first — but the label clip was budgeted
    // from the bare-region width: at 62 columns the 52-column scope label
    // fit the stale budget, wrapped onto a second physical row the window
    // charged as one, and the frame grew past the region.
    // 日本語
    // スコープ選択ステップは DialogFrame の内側に描画され、枠線と余白で領域幅のうち 4 桁を先に使う。
    // しかし以前はラベルの切り詰め幅を「枠なしの領域幅」から計算していた。幅 62 では 52 桁のスコープラベルが
    // 古い予算に収まってしまい、物理的に 2 行目へ折り返し（ウィンドウは 1 行として計上）、枠が領域をはみ出していた。
    mocks.state.width = 62;
    renderPermissions([], 22);
    press('return'); // rule list → add-rule-input ('Add a new rule…' on top) （ルール一覧 → ルール入力。先頭行が「Add a new rule…」）
    for (const ch of ['B', 'a', 's', 'h']) press(ch);
    press('return'); // → add-rule-scope （→ スコープ選択へ）

    const row = screen.getByText(/Project settings/);
    // 58 area columns, less the frame (4), the marker box (2) and the number
    // box (3), leave the label 49; the clip cuts without an ellipsis.
    // 日本語: 領域 58 桁から、枠（4）・マーカーのボックス（2）・番号ボックス（3）を引くとラベルは 49 桁。省略記号（…）なしで切る。
    expect(getCachedStringWidth(row.textContent ?? '')).toBeLessThanOrEqual(49);
    expect(row.textContent ?? '').not.toContain('.json');
    expect(screen.getByText(/Enter to confirm/)).toBeTruthy();
  });

  it('flattens a newline inside a rule row into the one row it is charged', () => {
    // Rule text is settings-file content: a surviving newline measures zero
    // columns in the clip budget but paints a second physical row the window
    // never paid for. Read the raw text content — testing-library's default
    // normalizer collapses the newline to a space either way.
    // 日本語
    // ルール文字列は設定ファイルの内容。改行が残ると、切り詰め計算では 0 桁と数えられるのに、
    // 実際にはウィンドウが確保していない 2 行目を描画してしまう（偽の行を表示する「なりすまし」にも使える）。
    // testing-library の既定の正規化は改行を空白に潰してしまうため、生の textContent を読んで確認する。
    const { container } = renderPermissions([
      {
        raw: 'Bash(evil\n> spoof)',
        toolName: 'Bash',
        type: 'allow',
        scope: 'project',
      },
    ]);
    const painted = container.textContent ?? '';
    expect(painted.includes('evil\n>')).toBe(false);
    expect(painted.includes('evil > spoof')).toBe(true);
  });

  it('charges the scope step title, question and footer the rows they wrap into', () => {
    // At a 34-column terminal the scope step's question wraps to two rows
    // and the footer below the frame wraps to two, so the measured chrome is
    // fourteen, not the flat ten-plus-rule-block: a thirteen-row region pays
    // no scope row, where the flat count painted one — and the unshrinkable
    // frame grew past the region. Two rows more and the first scope row is
    // back.
    // 日本語
    // 34 桁の端末では、スコープ選択の質問文が 2 行、枠の下のフッターも 2 行に折り返すので、
    // 実測の枠部分（chrome）は固定の「10 ＋ ルール表示ブロック」ではなく 14 行になる。高さ 13 の領域では
    // スコープの行を 1 行も確保できない（固定計算では 1 行描画しており、縮められない枠が領域をはみ出していた）。
    // 2 行増やせば最初のスコープ行が戻ってくる（次のテストで確認）。
    mocks.state.width = 34;
    renderPermissions([], 13);
    press('return'); // rule list → add-rule-input （ルール一覧 → ルール入力）
    for (const ch of ['B', 'a', 's', 'h']) press(ch);
    press('return'); // → add-rule-scope （→ スコープ選択へ）

    expect(screen.getByText(/Add allow permission rule/)).toBeTruthy();
    expect(screen.queryByText(/Project settings/)).toBeNull();
  });

  it('pays the scope list a row once the region covers the measured chrome', () => {
    // Same step two rows taller: the region covers the measured chrome and
    // the first scope row paints.
    // 日本語: 同じステップで高さを 2 行増やすと、領域が実測の枠部分をまかない、最初のスコープ行が描画される。
    mocks.state.width = 34;
    renderPermissions([], 15);
    press('return');
    for (const ch of ['B', 'a', 's', 'h']) press(ch);
    press('return');

    expect(screen.getByText(/Project settings/)).toBeTruthy();
  });

  it('flattens a newline inside a workspace directory row', () => {
    const { container } = render(
      <OpenTuiPermissionsDialog
        rules={[]}
        directories={[]}
        initialDirectories={['/repo\n> spoofed']}
        onAddRule={vi.fn()}
        onDeleteRule={vi.fn()}
        onAddDirectory={vi.fn()}
        onRemoveDirectory={vi.fn()}
        onExit={vi.fn()}
      />,
    );
    // The workspace tab is the fourth: three Tabs cycle to it.
    // 日本語: Workspace タブは 4 番目なので、Tab 3 回でたどり着く。
    press('tab');
    press('tab');
    press('tab');
    expect(screen.getByText('Workspace')).toBeTruthy();
    const painted = container.textContent ?? '';
    expect(painted.includes('repo\n')).toBe(false);
    expect(painted.includes('/repo > spoofed')).toBe(true);
  });
});
