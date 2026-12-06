// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { BtwMessage } from './BtwMessage';

// 【補足】このファイルの役割: /btw（by the way: メインの作業を止めずに横から質問する機能）の
// 質問と回答を表示する BtwMessage コンポーネントのテスト。
// BtwMessage は components/MessageItem.tsx（チャット本体）と artifacts/ArtifactPanel.tsx（詳細パネル）から使われる。
// 検証内容: 回答待ち中のヒント表示、/btw 接頭辞とキー操作ヒントの表示切替、ストリーミング中の自動スクロール追従。

// 【補足】i18n は翻訳キーをそのまま返すモックにし、表示テキストを翻訳キーで検証できるようにする。
// Markdown は描画内容に関係ないので、content をそのまま出す単純な span に差し替える。
vi.mock('../../i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('./Markdown', () => ({
  Markdown: ({ content }: { content: string }) => <span>{content}</span>,
}));

// 【補足】回答待ち（isPending）中は、操作ヒント（btw.shortcuts.pending）を表示する。
// 回答がまだ空なら「回答中（btw.answering）」表示、途中まで届いていればその部分回答を表示する。
// %j は値を JSON 形式でテスト名に埋め込む vitest の書式指定子。
it.each(['', 'Partial answer'])(
  'shows pending hints with answer snapshot %j',
  (answer) => {
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
      act(() =>
        root.render(
          <BtwMessage question="Question" answer={answer} isPending />,
        ),
      );
      if (answer) expect(container.textContent).toContain(answer);
      expect(container.textContent).toContain('btw.shortcuts.pending');
      expect(container.textContent?.includes('btw.answering')).toBe(!answer);
    } finally {
      act(() => root.unmount());
    }
  },
);

// 【補足】既定では質問の前に「/btw」接頭辞を付け、待機中/完了で異なる操作ヒントを表示する。
it.each([false, true])(
  'renders the /btw prefix and key hints by default (pending: %s)',
  (isPending) => {
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
      act(() =>
        root.render(
          <BtwMessage
            question="Question"
            answer="Answer"
            isPending={isPending}
          />,
        ),
      );
      expect(container.textContent).toContain('/btw Question');
      expect(container.textContent).toContain(
        isPending ? 'btw.shortcuts.pending' : 'btw.shortcuts.done',
      );
    } finally {
      act(() => root.unmount());
    }
  },
);

// 【補足】詳細パネル（ArtifactPanel）に同じ内容を写して表示する場合は、hidePrefix / hideShortcuts で
// 接頭辞と操作ヒントを出さない（パネル内ではキー操作が効かないため）。
it.each([false, true])(
  'suppresses the prefix and key hints for the detail-panel mirror (pending: %s)',
  (isPending) => {
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
      act(() =>
        root.render(
          <BtwMessage
            question="Question"
            answer="Answer"
            isPending={isPending}
            hidePrefix
            hideShortcuts
          />,
        ),
      );
      expect(container.textContent).toContain('Question');
      expect(container.textContent).not.toContain('/btw');
      expect(container.textContent).not.toContain('btw.shortcuts');
    } finally {
      act(() => root.unmount());
    }
  },
);

// 【補足】ストリーミングで回答が伸びるときの自動スクロール（末尾追従）を検証する。
// jsdom にはレイアウト計算が無いため、clientHeight=80 固定、scrollHeight=height 変数、
// scrollTop は 0〜(height-80) に丸めるセッターを Object.defineProperties で差し込んで再現する。
// ResizeObserver もモックし、resize() を呼ぶと「内容のサイズが変わった」通知を発火できるようにしている。
// 手順:
//   1. 初回描画で末尾（200-80=120）まで追従する
//   2. ユーザーが上へスクロール（40）すると追従を止め、内容が増えても位置を保つ
//   3. 末尾（220）まで戻すと追従を再開し、描画・リサイズのたびに末尾へ移動する
//   4. 末尾から 3px 離れる（367 / 最大 370）と停止、2px 以内（418 / 最大 420）なら追従扱い
//      （BtwMessage.tsx の onScroll で「残り 2px 以下なら末尾」と判定しているため）
// 最後にアンマウント時 ResizeObserver.disconnect() が 1 回呼ばれる（監視の後始末）ことも確認する。
it('follows answer growth, pauses when scrolled up, and resumes at the bottom', () => {
  let resize = () => {};
  const disconnect = vi.fn();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: () => void) {
        resize = callback;
      }
      observe() {}
      disconnect = disconnect;
    },
  );
  const container = document.createElement('div');
  const root = createRoot(container);
  const render = (answer: string) =>
    act(() =>
      root.render(<BtwMessage question="Question" answer={answer} isPending />),
    );
  try {
    render('');
    const viewport = container.querySelector<HTMLElement>(
      '[data-web-shell-btw-content]',
    )!;
    let height = 200;
    let top = 0;
    Object.defineProperties(viewport, {
      clientHeight: { get: () => 80 },
      scrollHeight: { get: () => height },
      scrollTop: {
        get: () => top,
        set: (value: number) => {
          top = Math.min(Math.max(0, value), height - 80);
        },
      },
    });
    render('First chunk');
    expect(top).toBe(120);
    act(() => {
      viewport.scrollTop = 40;
      viewport.dispatchEvent(new Event('scroll'));
    });
    height = 300;
    render('First chunk, more content');
    expect(top).toBe(40);
    act(() => resize());
    expect(top).toBe(40);
    act(() => {
      viewport.scrollTop = 220;
      viewport.dispatchEvent(new Event('scroll'));
    });
    height = 400;
    render('First chunk, more content, newest content');
    expect(top).toBe(320);
    height = 450;
    act(() => resize());
    expect(top).toBe(370);
    act(() => {
      viewport.scrollTop = 367;
      viewport.dispatchEvent(new Event('scroll'));
    });
    height = 500;
    act(() => resize());
    expect(top).toBe(367);
    act(() => {
      viewport.scrollTop = 418;
      viewport.dispatchEvent(new Event('scroll'));
    });
    height = 550;
    act(() => resize());
    expect(top).toBe(470);
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
  expect(disconnect).toHaveBeenCalledOnce();
});
