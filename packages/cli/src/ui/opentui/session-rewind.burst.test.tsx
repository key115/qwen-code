/** @jsxImportSource @opentui/react */
// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Burst safety of the rewind restore-option cursor. The renderer hands every
 * key of one stdin read to the handler the previous render registered, so an
 * arrow auto-repeat followed by Enter used to restore whatever was highlighted
 * before the burst rather than what the arrows landed on.
 *
 * 日本語
 * 巻き戻しダイアログの復元オプション用カーソルが、キーの連打（バースト）に対して安全かを検証する。
 * レンダラーは標準入力（stdin）から 1 回で読み取ったすべてのキーを、直前のレンダーで登録された
 * ハンドラーに渡す。そのため以前は、矢印キーのオートリピートの直後に Enter が来ると、矢印で
 * 移動した先ではなく「連打の前にハイライトされていた項目」を復元してしまっていた。
 */

// 【補足】このファイルの役割: session-rewind.tsx の OpentuiRewindSelector を jsdom 上で描画し、
// 「1 回の stdin 読み取りに複数キーが入っている」状況を再現して誤操作が起きないことを確かめる。
// 前半（restore-option burst）は連打後の Enter が正しい項目を決定するか、後半（region budget）は
// ダイアログに割り当てられた高さ・幅が狭くて項目が画面に描けていないとき、見えていない項目を
// Enter で決定してしまわないか（＝画面に見えているものだけを確定できるか）を検証する。
// 純粋なロジックのテストは session-rewind.test.ts 側にある。
//
// 【補足】テストの仕組み:
//  - @opentui/react の JSX（<box>, <text>）を、jsdom で描ける <div>/<span> に置き換える
//    自作の jsx-runtime（buildJsxRuntime）を使う。
//  - useKeyboard のモックは、登録されたハンドラーを mocks.state.keyboardHandlers に溜める。
//  - burst() はその溜めたハンドラーへ、間に再レンダーを挟まずにキーを連続投入する。

import { act, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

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

// 【補足】vi.hoisted() の中身は vi.mock のファクトリーより先に評価されるため、モック間で共有する
// 状態（キーハンドラー一覧・端末幅）とヘルパーをここで用意する（CLI テストの定石）。
// buildJsxRuntime: OpenTUI 固有の 'box' / 'text' 要素を DOM の div / span に変換する偽の JSX 関数を作る。
// これにより screen.getByText などの Testing Library の検索がそのまま使える。
const mocks = vi.hoisted(() => {
  const state = {
    keyboardHandlers: [] as Array<(key: RawKey) => void>,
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

// 【補足】useKeyboard のモック。本物と同様に「コンポーネントごとに 1 度だけ」ハンドラーを登録し、
// 中身は latest ref 経由で常に最新レンダーのハンドラーを呼ぶ。登録した関数は
// mocks.state.keyboardHandlers に積み、burst() から直接呼び出せるようにする。
// useTerminalDimensions は mocks.state.width を返し、テストから端末幅を変えられるようにしている。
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
    useTerminalDimensions: () => ({ width: mocks.state.width, height: 40 }),
  };
});
vi.mock('@opentui/core', () => ({
  SyntaxStyle: { fromStyles: () => ({}) },
  MouseButton: { LEFT: 0 },
}));
vi.mock('@opentui/react/jsx-runtime', () => mocks.buildJsxRuntime());
vi.mock('@opentui/react/jsx-dev-runtime', () => mocks.buildJsxRuntime());
// 【補足】key-map.js は OpenTUI のキーを ink 互換のキー形式に変換するモジュール。
// テストでは必要なフィールドだけを持つ単純な変換に置き換える（option/super も meta 扱い）。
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

import { OpentuiRewindSelector, type RewindTurn } from './session-rewind.js';

/** One stdin read: every key goes to the same handler closure, no render between. （1 回の stdin 読み取りを模擬: 全キーを同じハンドラーに渡し、間に再レンダーを挟まない） */
// 【補足】act() でまとめて包むので、React の状態更新はすべてのキーを処理し終えた後に一度だけ反映される。
// これが「連打中はハンドラーが古い state を見ている」状況の再現になる。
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

// 【補足】setTimeout(0) を 1 回待ち、getDiffStats の Promise 解決や useEffect による状態更新を反映させる。
async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

const TURNS: RewindTurn[] = [
  { id: 't1', text: 'First prompt', sentToModel: true },
  { id: 't2', text: 'Second prompt', sentToModel: true },
];

const DOWN = { name: 'down' } as RawKey;
const ENTER = { name: 'return', sequence: '\r' } as RawKey;

// 【補足】ファイルチェックポイント有効・差分あり（a.ts が変更済み）の状態でダイアログを描画する。
// 差分があるので復元オプションは「両方 / 会話のみ / コードのみ / キャンセル」の 4 つになる。
function renderSelector(onRewind = vi.fn()) {
  const onCancel = vi.fn();
  render(
    <OpentuiRewindSelector
      turns={TURNS}
      fileCheckpointingEnabled={true}
      getDiffStats={vi.fn().mockResolvedValue({
        filesChanged: ['a.ts'],
        insertions: 3,
        deletions: 1,
      })}
      onRewind={onRewind}
      onCancel={onCancel}
    />,
  );
  return { onRewind, onCancel };
}

/** The label on the row carrying ink's `›` cursor. （ink 風の `›` カーソルが付いている行のラベル） */
// 【補足】カーソル行がちょうど 1 行だけであることも同時に確認する。
function highlighted(): string {
  const rows = Array.from(document.querySelectorAll('span'))
    .map((el) => el.textContent ?? '')
    .filter((text) => text.startsWith('›'));
  expect(rows).toHaveLength(1);
  return rows[0]!;
}

// 【補足】テスト間で前のテストのハンドラー・端末幅・DOM が残らないよう毎回リセットする。
beforeEach(() => {
  mocks.state.keyboardHandlers.length = 0;
  mocks.state.width = 100;
  document.body.innerHTML = '';
});

// 【補足】復元オプション画面でのキー連打テスト群。
describe('OpentuiRewindSelector restore-option burst', () => {
  // 【補足】手順: Enter で最新ターン（Second prompt）を選ぶ → 差分読込を待つ →
  // 「↓↓Enter」を 1 回の読み取りで送る。カーソルは both → conversation → code と動くので、
  // 'code' で復元されるべき。修正前は連打前の 'both' が使われていた。
  it('restores the option a burst of arrows landed on', async () => {
    const { onRewind } = renderSelector();
    burst([ENTER]);
    await flush();
    // both / conversation / code / cancel — the diff has a changed file.
    // 両方 / 会話のみ / コードのみ / キャンセル の 4 つが出る（差分に変更ファイルがあるため）。
    expect(screen.getByText('Restore code only')).toBeTruthy();
    expect(highlighted()).toMatch(/^› Restore code and conversation/);

    burst([DOWN, DOWN, ENTER]);
    expect(onRewind).toHaveBeenCalledTimes(1);
    expect(onRewind.mock.calls[0]![1]).toBe('code');
    expect(onRewind.mock.calls[0]![0]).toEqual(TURNS[1]);
  });

  it('re-syncs the cursor after a burst that clamped into "Never mind"', async () => {
    const { onRewind, onCancel } = renderSelector();
    burst([ENTER]);
    await flush();

    // Five downs over four options clamp onto the last one, which cancels.
    // 4 つの選択肢に対して ↓ を 5 回押すと最後の項目（キャンセル = "Never mind"）で止まり、それが選ばれる。
    // 【補足】ここでのキャンセルはダイアログを閉じる（onCancel）のではなく、ターン選択一覧
    // （"(N turns)" の見出し）に戻る動作。
    burst([DOWN, DOWN, DOWN, DOWN, DOWN, ENTER]);
    expect(onRewind).not.toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();
    expect(screen.getByText(/turns\)$/)).toBeTruthy();

    // Back on the pick list the reducer reset the cursor, and the handler's
    // own mirror has to follow it or the next burst starts from index 3.
    // ターン選択一覧に戻った時点で reducer はカーソルをリセットしている。ハンドラー側が持つ
    // 写し（ref）もそれに追従しないと、次の連打がインデックス 3 から始まってしまう。
    burst([ENTER]);
    await flush();
    expect(highlighted()).toMatch(/^› Restore code and conversation/);
    burst([DOWN, ENTER]);
    expect(onRewind).toHaveBeenCalledTimes(1);
    expect(onRewind.mock.calls[0]![1]).toBe('conversation');
  });

  // 【補足】差分統計の取得中（"Computing file changes..." 表示中）は選択肢が確定していないので、
  // キーを無視する。読込完了後の Enter は先頭の 'both' を選ぶ。
  it('ignores keys while the diff is still loading', async () => {
    const { onRewind } = renderSelector();
    burst([ENTER]);
    expect(screen.getByText('Computing file changes...')).toBeTruthy();
    burst([DOWN, ENTER]);
    expect(onRewind).not.toHaveBeenCalled();
    await flush();
    burst([ENTER]);
    expect(onRewind.mock.calls[0]![1]).toBe('both');
  });
});

// 【補足】表示領域（region budget）テスト群。availableTerminalHeight（ダイアログに使える行数）や
// 端末幅が小さいとき、選択項目や決定対象が画面に描けていなければ Enter/y を受け付けないこと、
// そして領域が戻れば同じ選択のまま操作を続けられることを検証する。
// 利用者に見えていないものを確定させないための安全策。
describe('OpentuiRewindSelector region budget', () => {
  // 【補足】12 ターンで高さ 30 → 最大 7 件表示、高さ 7 → 5 件（最新の #12 がカーソル付きで見える）。
  // 高さ 3 で ↑Enter を連打すると、↑ で移った #11 はその時点ではまだ描画されていないため Enter は
  // 無視され、カーソル移動だけ反映される。#11 が描かれた後の Enter で確認画面へ、
  // さらに Enter で 11 番目のターンを「会話のみ」で巻き戻す。
  it('keeps the selected turn visible through a short region and resize before restoring it', () => {
    const turns = Array.from({ length: 12 }, (_, index) => ({
      id: `turn-${index + 1}`,
      text: `Prompt ${index + 1}`,
      sentToModel: true,
    }));
    const onRewind = vi.fn();
    const props = {
      turns,
      fileCheckpointingEnabled: false,
      onRewind,
      onCancel: vi.fn(),
    };
    const view = render(
      <OpentuiRewindSelector {...props} availableTerminalHeight={30} />,
    );
    expect(screen.getAllByText(/^Prompt \d+$/)).toHaveLength(7);
    view.rerender(
      <OpentuiRewindSelector {...props} availableTerminalHeight={7} />,
    );
    expect(screen.getAllByText(/^Prompt \d+$/)).toHaveLength(5);
    expect(screen.queryByText('Prompt 1')).toBeNull();
    expect(screen.getByText('Prompt 12').parentElement?.textContent).toContain(
      '› #12 ',
    );
    view.rerender(
      <OpentuiRewindSelector {...props} availableTerminalHeight={3} />,
    );
    burst([{ name: 'up' }, ENTER]);
    expect(onRewind).not.toHaveBeenCalled();
    expect(screen.queryByText('Rewind Conversation:')).toBeNull();
    expect(screen.getByText('Prompt 11').parentElement?.textContent).toContain(
      '› #11 ',
    );
    burst([ENTER]);
    expect(screen.getByText('Rewind Conversation:')).toBeTruthy();
    expect(screen.getByText('Prompt 11')).toBeTruthy();
    burst([ENTER]);
    expect(onRewind).toHaveBeenCalledExactlyOnceWith(turns[10], 'conversation');
  });

  // 【補足】高さ 3 では復元オプションが 1 行分しか描けない。↓Enter の連打で、まだ描画されていない
  // 「会話のみ」を確定してはならない。カーソル移動だけ反映し、描画後の次の Enter で確定する。
  it('does not commit a restore option that a key burst moves outside the painted window', async () => {
    const onRewind = vi.fn();
    render(
      <OpentuiRewindSelector
        turns={TURNS}
        fileCheckpointingEnabled
        onRewind={onRewind}
        onCancel={vi.fn()}
        availableTerminalHeight={3}
        getDiffStats={vi.fn().mockResolvedValue({
          filesChanged: ['a.ts'],
          insertions: 3,
          deletions: 1,
        })}
      />,
    );
    burst([ENTER]);
    await flush();
    expect(highlighted()).toMatch(/^› Restore code and conversation/);
    expect(screen.queryByText('Restore conversation only')).toBeNull();
    burst([DOWN, ENTER]);
    expect(onRewind).not.toHaveBeenCalled();
    expect(highlighted()).toBe('› Restore conversation only');
    burst([ENTER]);
    expect(onRewind).toHaveBeenCalledExactlyOnceWith(TURNS[1], 'conversation');
  });

  // 【補足】高さ 0（何も描けない）ではターン選択も確認も受け付けない。高さを 3 に戻すと進める。
  // 確認画面で再び高さ 0 になったら確定せず、戻ってから Enter で初めて onRewind が呼ばれる。
  it('blocks invisible pick and confirm actions until the region can paint their target', () => {
    const onRewind = vi.fn();
    const props = {
      turns: TURNS,
      fileCheckpointingEnabled: false,
      onRewind,
      onCancel: vi.fn(),
    };
    const view = render(
      <OpentuiRewindSelector {...props} availableTerminalHeight={0} />,
    );
    burst([ENTER]);
    expect(screen.queryByText('Rewind Conversation:')).toBeNull();
    expect(onRewind).not.toHaveBeenCalled();
    view.rerender(
      <OpentuiRewindSelector {...props} availableTerminalHeight={3} />,
    );
    burst([ENTER]);
    expect(screen.getByText('Rewind Conversation:')).toBeTruthy();
    expect(screen.getByText('Second prompt')).toBeTruthy();
    view.rerender(
      <OpentuiRewindSelector {...props} availableTerminalHeight={0} />,
    );
    burst([ENTER]);
    expect(onRewind).not.toHaveBeenCalled();
    view.rerender(
      <OpentuiRewindSelector {...props} availableTerminalHeight={3} />,
    );
    burst([ENTER]);
    expect(onRewind).toHaveBeenCalledExactlyOnceWith(TURNS[1], 'conversation');
  });

  // 【補足】復元処理（onRewind が返す Promise）が終わるまでの間に、領域が縮んでも "Restoring..." を
  // 表示し続け、追加のキー（↓・Enter・Esc）で二重実行やキャンセルが起きないことを確認する。
  // finish() を呼ぶまで解決しない Promise で「復元中」を人工的に引き延ばしている。
  it('keeps a pending restore bounded through resize without admitting another action', async () => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const onRewind = vi.fn(() => pending);
    const onCancel = vi.fn();
    const getDiffStats = vi.fn().mockResolvedValue({
      filesChanged: ['a.ts'],
      insertions: 3,
      deletions: 1,
    });
    const props = {
      turns: TURNS,
      fileCheckpointingEnabled: true,
      onRewind,
      onCancel,
      getDiffStats,
    };
    const view = render(
      <OpentuiRewindSelector {...props} availableTerminalHeight={3} />,
    );
    burst([ENTER]);
    await flush();
    burst([ENTER]);
    expect(screen.getByText('Restoring...')).toBeTruthy();
    view.rerender(
      <OpentuiRewindSelector {...props} availableTerminalHeight={1} />,
    );
    expect(screen.getByText('Restoring...')).toBeTruthy();
    burst([DOWN, ENTER, { name: 'escape' }]);
    expect(onRewind).toHaveBeenCalledExactlyOnceWith(TURNS[1], 'both');
    expect(onCancel).not.toHaveBeenCalled();
    await act(async () => {
      finish();
      await pending;
    });
  });

  // 【補足】ターン決定後にファイルチェックポイント設定が切り替わっても、すでに入った段階
  // （restore-options か confirm）の表示とキー操作が維持されることを確認する。
  //  - enabled=true で開始: 復元オプション画面のまま。'y'（確認画面用のキー）は無視され、Enter で確定。
  //  - enabled=false で開始: 確認画面のまま。'y' で確定。
  // どちらも「会話のみ」で巻き戻される。
  it.each([false, true])(
    'keeps phase-owned paint and keys when checkpointing changes from %s',
    async (enabled) => {
      const onRewind = vi.fn();
      const props = {
        turns: TURNS,
        onRewind,
        onCancel: vi.fn(),
        availableTerminalHeight: 3,
      };
      const view = render(
        <OpentuiRewindSelector {...props} fileCheckpointingEnabled={enabled} />,
      );
      burst([ENTER]);
      await flush();
      view.rerender(
        <OpentuiRewindSelector
          {...props}
          fileCheckpointingEnabled={!enabled}
        />,
      );
      if (enabled) {
        expect(highlighted()).toBe('› Restore conversation only');
        burst([{ sequence: 'y' }]);
        expect(onRewind).not.toHaveBeenCalled();
        burst([ENTER]);
      } else {
        expect(screen.getByText('Rewind Conversation:')).toBeTruthy();
        expect(screen.getByText('Second prompt')).toBeTruthy();
        burst([{ sequence: 'y' }]);
      }
      expect(onRewind).toHaveBeenCalledExactlyOnceWith(
        TURNS[1],
        'conversation',
      );
    },
  );

  // 【補足】端末幅が 12 桁まで狭まり、確認行に対象のプロンプト文が表示できなくなったら、
  // Enter や y を押しても巻き戻しを確定しない（何を巻き戻すか見えない状態での確定を防ぐ）。
  it('does not confirm when a narrow compact row cannot show the action and target', () => {
    mocks.state.width = 80;
    const onRewind = vi.fn();
    const props = {
      turns: TURNS,
      fileCheckpointingEnabled: false,
      availableTerminalHeight: 3,
      onRewind,
      onCancel: vi.fn(),
    };
    const view = render(<OpentuiRewindSelector {...props} />);
    burst([ENTER]);
    expect(screen.getByText('Rewind Conversation:')).toBeTruthy();
    expect(screen.getByText('Second prompt')).toBeTruthy();
    mocks.state.width = 12;
    view.rerender(<OpentuiRewindSelector {...props} />);
    expect(screen.queryByText('Second prompt')).toBeNull();
    burst([ENTER, { sequence: 'y' }]);
    expect(onRewind).not.toHaveBeenCalled();
  });

  // 【補足】幅 10〜11 ではラベルが「…」程度にしか描けない。その間の Enter では
  // ターン選択（getDiffStats も呼ばれない）も復元オプションも確定しない。幅 80 に戻ると
  // 同じ選択位置のまま表示が復活し、そこで Enter して初めて確定する。
  // getDiffStats が undefined を返す＝変更なしなので、選択肢は「会話のみ / キャンセル」。
  it('keeps the same pick and restore option uncommitted while resize removes their labels', async () => {
    mocks.state.width = 80;
    const onRewind = vi.fn();
    const getDiffStats = vi.fn().mockResolvedValue(undefined);
    const props = {
      turns: TURNS,
      fileCheckpointingEnabled: true,
      onRewind,
      getDiffStats,
      onCancel: vi.fn(),
      availableTerminalHeight: 3,
    };
    const view = render(<OpentuiRewindSelector {...props} />);
    expect(screen.getByText('Second prompt')).toBeTruthy();
    mocks.state.width = 10;
    view.rerender(<OpentuiRewindSelector {...props} />);
    burst([ENTER]);
    expect(getDiffStats).not.toHaveBeenCalled();
    expect(onRewind).not.toHaveBeenCalled();
    mocks.state.width = 80;
    view.rerender(<OpentuiRewindSelector {...props} />);
    expect(screen.getByText('Second prompt')).toBeTruthy();
    burst([ENTER]);
    await flush();
    expect(highlighted()).toBe('› Restore conversation only');
    for (const width of [10, 11]) {
      mocks.state.width = width;
      view.rerender(<OpentuiRewindSelector {...props} />);
      burst([ENTER]);
      expect(onRewind).not.toHaveBeenCalled();
    }
    mocks.state.width = 80;
    view.rerender(<OpentuiRewindSelector {...props} />);
    expect(highlighted()).toBe('› Restore conversation only');
    burst([ENTER]);
    expect(onRewind).toHaveBeenCalledExactlyOnceWith(TURNS[1], 'conversation');
  });

  // 【補足】上の安全策は「ラベルが … だけなら描けていない」と判定するが、利用者が本当に
  // "..." や "…" と入力したプロンプトまで誤ってブロックしないことを確認する回帰テスト。
  it.each(['...', '…'])(
    'allows a real %s prompt through pick and confirmation at normal width',
    (text) => {
      mocks.state.width = 80;
      const turn = { id: 'literal-ellipsis', text, sentToModel: true };
      const onRewind = vi.fn();
      render(
        <OpentuiRewindSelector
          turns={[turn]}
          fileCheckpointingEnabled={false}
          availableTerminalHeight={30}
          onRewind={onRewind}
          onCancel={vi.fn()}
        />,
      );
      expect(screen.getByText(text)).toBeTruthy();
      burst([ENTER]);
      expect(screen.getByText('Rewind to:')).toBeTruthy();
      expect(screen.getByText(text)).toBeTruthy();
      burst([ENTER]);
      expect(onRewind).toHaveBeenCalledExactlyOnceWith(turn, 'conversation');
    },
  );
});
