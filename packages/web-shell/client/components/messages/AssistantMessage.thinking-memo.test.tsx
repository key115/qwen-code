// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: AssistantMessage.tsx の ThinkingMessage（モデルの思考 thinking の折りたたみ表示）が、
// ストリーミング中に思考テキストがチャンクごとに伸びても、memo 化された子コンポーネント
// ThinkingSummaryHeader（折りたたみ行のヘッダー）を再描画しないこと（memo 境界）を検証する。
// 長い思考がストリーミングされるとチャンク数が数百〜数千になるため、ヘッダーまで毎回描き直すと
// 描画コストが無駄に増える。この性能上の約束がリファクタリングで壊れないよう回帰テストで固定している。
// 【補足】jsdom 環境で react-dom/client の createRoot を直接使ってマウントする（Testing Library は使わない）。
// IS_REACT_ACT_ENVIRONMENT=true は「act() の中で更新する」ことを React に伝え、act 外更新の警告を有効にする設定。

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】WebShellContexts を最小限のスタブに差し替える。ThinkingMessage が参照するのは
// CompactModeContext だけなので、それ以外の Context やプロバイダー（重い依存）を読み込まずに済む。
vi.mock('../../WebShellContexts', async () => {
  const { createContext } = await import('react');
  return {
    CompactModeContext: createContext(false),
  };
});

// The summary header's only per-render side effects are its `useI18n` calls:
// the expand/collapse title. Counting those calls distinguishes "the header
// re-rendered" from "the parent re-rendered" (the parent re-evaluates the
// running label via `t` on every chunk, the header must not).
//
// 日本語
// サマリーヘッダー（ThinkingSummaryHeader）が描画のたびに起こす副作用は `useI18n` の `t` 呼び出しだけで、
// それは展開/折りたたみボタンの title（'thinking.expand' / 'thinking.collapse'）の取得である。
// この呼び出し回数を数えれば「ヘッダーが再描画された」のか「親だけが再描画された」のかを区別できる
// （親は実行中ラベルをチャンクごとに `t` で評価し直すが、ヘッダーはそうしてはならない）。
// 【補足】vi.hoisted() は vi.mock() のファクトリより前に評価されるよう巻き上げる仕組み。
// vi.mock はファイル先頭へ巻き上げられるため、通常の const だとファクトリ内から参照できない。
// モック t は duration 変数があれば "key:duration" を、無ければキーそのものを返す（翻訳辞書を使わない）。
const t = vi.hoisted(() =>
  vi.fn((key: string, vars?: Record<string, string | number>) =>
    vars && vars.duration !== undefined
      ? `${key}:${String(vars.duration)}`
      : key,
  ),
);

vi.mock('../../i18n', () => ({
  I18nProvider: ({ children }: { children: ReactNode }) => children,
  useI18n: () => ({ language: 'en' as const, t }),
}));

// 【補足】モック登録後に動的 import する（トップレベル await。ESM ならではの書き方）。
const { ThinkingMessage } = await import('./AssistantMessage');

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

// 【補足】ヘッダーの title 取得（＝ヘッダーの描画回数の代理指標）として t が呼ばれた回数を数える。
// t.mock.calls は各呼び出しの引数配列の配列。分割代入 ([key]) で第 1 引数だけを取り出している。
function headerTitleCallCount(): number {
  return t.mock.calls.filter(
    ([key]) => key === 'thinking.expand' || key === 'thinking.collapse',
  ).length;
}

// 【補足】各テスト後にマウントしたルートを unmount して DOM から外し、偽タイマーとモックの呼び出し履歴を戻す。
// mounted.splice(0) は配列を空にしつつ中身を返すイディオム。
afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  vi.useRealTimers();
  vi.restoreAllMocks();
  t.mockClear();
});

describe('ThinkingMessage streaming memo boundary', () => {
  // 【補足】折りたたみ状態でチャンク 'a'→'ab'→'abc'→'abcd' と content を伸ばしても、
  // ヘッダーの t 呼び出し回数がマウント直後から増えないこと（＝ヘッダーが再描画されないこと）を確認する。
  // 偽タイマーと setSystemTime(0) で経過時間表示を固定し、1 秒ごとの interval による再描画を排除している。
  it('skips the collapsed summary header on streamed thought chunks', () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const tree = (content: string) => (
      <ThinkingMessage content={content} isStreaming timestamp={0} />
    );
    act(() => root.render(tree('a')));
    const headerCallsAfterMount = headerTitleCallCount();
    expect(headerCallsAfterMount).toBeGreaterThan(0);

    act(() => root.render(tree('ab')));
    act(() => root.render(tree('abc')));
    act(() => root.render(tree('abcd')));

    // The header did not re-render: its title key was evaluated once at mount.
    // ヘッダーは再描画されていない: title のキーはマウント時に 1 回評価されただけ。
    expect(headerTitleCallCount()).toBe(headerCallsAfterMount);
    // The parent still re-evaluates the running label on every chunk, so the
    // test would catch a header that rendered along with the parent.
    // 親は実行中ラベルをチャンクごとに評価し直している。したがって、もしヘッダーが親と一緒に
    // 再描画されていればこのテストで検出できる（テストが空振りしていないことの確認）。
    expect(
      t.mock.calls.filter(([key]) => key === 'thinking.running').length,
    ).toBeGreaterThan(headerCallsAfterMount);
    // The shine animation class stays applied while streaming.
    // ストリーミング中は光る演出（shine）のクラスが付いたままであること。
    // 【補足】CSS Modules はクラス名にハッシュが付くため、[class*="..."] の部分一致で探している。
    expect(
      container.querySelector('[class*="thinkingSummaryTextActive"]'),
    ).not.toBeNull();
    // Collapsed: the growing thought body stays hidden.
    // 折りたたみ中: 伸び続ける思考本文は表示されない。
    expect(container.textContent).not.toContain('abc');
  });

  // 【補足】展開状態では、本文は新しいチャンクに追従して更新される一方、ヘッダーは memo のまま
  // 再描画されないことを確認する（memo 化で本文の更新まで止めてしまっていないかの検証）。
  // 展開は title="thinking.expand" のボタンの親要素（ヘッダーの div。onClick がここにある）をクリックして行う。
  it('still streams the expanded body while the summary header stays memoized', () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const tree = (content: string) => (
      <ThinkingMessage content={content} isStreaming timestamp={0} />
    );
    act(() => root.render(tree('a')));
    const toggle = container.querySelector<HTMLButtonElement>(
      'button[title="thinking.expand"]',
    );
    act(() => toggle?.parentElement?.click());
    const headerCallsAfterExpand = headerTitleCallCount();

    act(() => root.render(tree('ab')));
    act(() => root.render(tree('abc')));
    // Markdown throttles streamed content by 80ms; flush the pending update.
    // Markdown 描画はストリーミング内容を 80ms 間隔に間引く（throttle）ので、保留中の更新を偽タイマーで進めて反映させる。
    act(() => vi.advanceTimersByTime(80));

    expect(container.textContent).toContain('abc');
    expect(headerTitleCallCount()).toBe(headerCallsAfterExpand);
  });
});
