// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider, type WebShellLanguage } from '../i18n';
import { buildWaitingActivity } from '../utils/waitingActivity';
import {
  WaitingMinigame,
  WaitingMinigameButton,
  type WaitingMinigameProps,
} from './WaitingMinigame';

// 【補足】このファイルの役割: 応答待ち中に表示するカード WaitingMinigame（アクティビティのヒートマップ、
// トークン使用量タブ、隠しゲーム（テトリス風 / スネーク））と、開閉ボタン WaitingMinigameButton の単体テスト。
// - 偽タイマー（vi.useFakeTimers）で入場遅延・イントロアニメーション・ゲームの落下/移動を時間を進めて再現する。
// - Math.random を固定し、0 ならテトリス、0.9 ならスネークが選ばれるようにしてゲーム選択を決定的にする。
// 本体は client/components/WaitingMinigame.tsx、日別集計は client/utils/waitingActivity.ts の buildWaitingActivity()。

// 【補足】React に act() 環境であることを伝えるフラグ（未設定だと警告が出る）。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

interface Rendered {
  container: HTMLElement;
  rerender: (next: WaitingMinigameProps) => void;
}

// 【補足】テスト中にマウントしたルートの一覧。afterEach でまとめてアンマウントする。
const mounted: Array<{ root: Root; container: HTMLElement }> = [];

// 【補足】基準時刻 NOW（2026-11-04 12:00、月は 0 始まりなので 10 は 11 月）と、3 日前・今日のメッセージから
// 作ったヒートマップ用アクティビティ、およびトークン使用量の固定データ。
const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = new Date(2026, 10, 4, 12, 0, 0).getTime();
const activity = buildWaitingActivity(
  [
    { id: 'user-old', role: 'user', timestamp: NOW - 3 * DAY_MS },
    {
      id: 'assistant-old',
      role: 'assistant',
      timestamp: NOW - 3 * DAY_MS + 60_000,
    },
    { id: 'user-today', role: 'user', timestamp: NOW - 1_000 },
    { id: 'assistant-today', role: 'assistant', timestamp: NOW - 500 },
  ],
  { now: NOW },
);
const tokens = {
  input: 5_000,
  output: 3_000,
  cached: 1_000,
  context: 900,
  contextLimit: 1_000,
};

// 【補足】各テスト前: 偽タイマー化、乱数を 0 に固定（＝テトリス）、ベストスコア等が入る localStorage を消去、
// タブ可視状態を visible に戻す（visibilityState は読み取り専用なので defineProperty で上書きする）。
beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(Math, 'random').mockReturnValue(0);
  window.localStorage.clear();
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    value: 'visible',
  });
});

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// 【補足】WaitingMinigame を I18nProvider 付きで描画する。省略された props は既定値（開いた状態、
// 固定アクティビティ/トークン、ゲーム有効、入場遅延 0ms）で補う。rerender で props を変えて再描画できる。
// Partial<T> は T の全プロパティを省略可能にする TypeScript の組み込み型。
function render(
  props: Partial<WaitingMinigameProps> = {},
  language: WebShellLanguage = 'en',
): Rendered {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const rerender = (next: Partial<WaitingMinigameProps>) => {
    act(() => {
      root.render(
        <I18nProvider language={language}>
          <WaitingMinigame
            open={next.open ?? true}
            onClose={next.onClose ?? vi.fn()}
            activity={next.activity ?? activity}
            tokenUsage={next.tokenUsage ?? tokens}
            onSelectActivity={next.onSelectActivity}
            gamesEnabled={next.gamesEnabled ?? true}
            entryDelayMs={next.entryDelayMs ?? 0}
          />
        </I18nProvider>,
      );
    });
  };
  rerender(props);
  mounted.push({ root, container });
  return { container, rerender };
}

// 【補足】キー入力のヘルパー。keyOn は任意の要素へ、key は window へ keydown を送る（ゲームは window で受ける）。
function keyOn(target: EventTarget, keyName: string): void {
  act(() => {
    target.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: keyName,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
}

function key(keyName: string): void {
  keyOn(window, keyName);
}

function clickButton(container: HTMLElement, label: string): void {
  const button = Array.from(container.querySelectorAll('button')).find(
    (candidate) => candidate.textContent?.includes(label),
  );
  act(() => button?.click());
}

// 【補足】ヒートマップ上のゲーム開始セル（Qwen エントリー）をクリックし、finishIntro で
// イントロアニメーション分（1.8 秒）時間を進める。startRandomGame はその両方をまとめたもの。
function clickQwenStart(container: HTMLElement): void {
  act(() =>
    container
      .querySelector<HTMLButtonElement>(
        '[data-component="waiting-minigame-start"]',
      )
      ?.click(),
  );
}

function finishIntro(): void {
  act(() => {
    vi.advanceTimersByTime(1_800);
  });
}

function startRandomGame(container: HTMLElement): void {
  clickQwenStart(container);
  finishIntro();
}

// 【補足】盤面セルのうち data-state="2"（現在動いているピース/スネークの頭など）のインデックス一覧を返す。
// 時間経過やキー入力で位置が変わったかを確認するのに使う。
function activeCellIndexes(container: HTMLElement): number[] {
  return Array.from(container.querySelectorAll('[data-state]')).flatMap(
    (element, index) =>
      element.getAttribute('data-state') === '2' ? [index] : [],
  );
}

describe('WaitingMinigame', () => {
  // 【補足】open=false の間は、時間が経っても何も描画しないこと。
  it('renders nothing while closed', () => {
    const { container } = render({ open: false });
    act(() => {
      vi.advanceTimersByTime(2_000);
    });
    expect(
      container.querySelector('[data-component="waiting-minigame"]'),
    ).toBeNull();
  });

  // 【補足】開くと最初はアクティビティのヒートマップ（44 週 × 7 日 = 308 セル）と各タブ、
  // ゲーム開始ボタンが表示され、ゲームのスコア表示はまだ無いこと。
  it('opens on the activity heatmap with the Qwen entry', () => {
    const { container } = render();
    expect(
      container.querySelector('[data-component="waiting-minigame"]'),
    ).not.toBeNull();
    expect(container.textContent).toContain('Q&A activity');
    expect(container.textContent).toContain('Activity');
    expect(container.textContent).toContain('Usage');
    expect(container.querySelectorAll('[data-level]')).toHaveLength(44 * 7);
    expect(
      container.querySelector('[aria-label="Start a random game"]'),
    ).not.toBeNull();
    expect(container.textContent).not.toContain('Score 0');
  });

  // 【補足】繁体字中国語ロケールでは見出しと月名（11月）がローカライズされ、英語の月名が出ないこと。
  it('formats the heatmap calendar in Traditional Chinese for zh-TW', () => {
    const { container } = render({}, 'zh-TW');
    expect(container.textContent).toContain('問答熱度');
    expect(container.textContent).toContain('11月');
    expect(container.textContent).not.toContain('Nov');
  });

  // 【補足】gamesEnabled=false では、時間が経ってもゲーム開始ボタンを出さず、
  // アクティビティ/使用量タブは通常どおり使えること。
  it('keeps the game entry hidden when games are disabled', () => {
    const { container } = render({ gamesEnabled: false });
    expect(container.textContent).toContain('Q&A activity');
    expect(container.textContent).toContain('Activity');
    expect(container.textContent).toContain('Usage');
    expect(
      container.querySelector('[data-component="waiting-minigame-start"]'),
    ).toBeNull();
    act(() => {
      vi.advanceTimersByTime(6_000);
    });
    expect(
      container.querySelector('[data-component="waiting-minigame-start"]'),
    ).toBeNull();
    clickButton(container, 'Usage');
    expect(container.textContent).toContain('Total tokens');
  });

  // 【補足】entryDelayMs（5 秒）の境界を検証: 4999ms では未表示、ちょうど 5000ms で表示されること。
  it('reveals the Qwen entry after the five second delay', () => {
    const { container } = render({ entryDelayMs: 5_000 });
    expect(
      container.querySelector('[data-component="waiting-minigame-start"]'),
    ).toBeNull();
    act(() => {
      vi.advanceTimersByTime(4_999);
    });
    expect(
      container.querySelector('[data-component="waiting-minigame-start"]'),
    ).toBeNull();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(
      container.querySelector('[data-component="waiting-minigame-start"]'),
    ).not.toBeNull();
  });

  // 【補足】アクティビティが更新されて空きセルの位置が変わっても、開始セルの位置（グリッドの 1 列 1 行）が
  // 動かないこと。クリックしようとした瞬間にボタンが移動すると押せないため。
  it('keeps the Qwen entry cell stable while activity updates', () => {
    const { container, rerender } = render();
    const position = () => {
      const start = container.querySelector<HTMLElement>(
        '[data-component="waiting-minigame-start"]',
      );
      return `${start?.style.gridColumn}:${start?.style.gridRow}`;
    };
    expect(position()).toBe('1:1');
    rerender({
      activity: activity.map((day, index) => ({
        ...day,
        count: day.future || index === 100 ? 0 : 1,
      })),
    });
    expect(position()).toBe('1:1');
  });

  // 【補足】テトリス開始時のイントロアニメーションの段階遷移を時間で検証:
  // 750ms で着地準備（data-settling）、さらに 520ms で着地（data-landed、ブロック 12 個）、
  // さらに 500ms でイントロが消えてスコア/ベスト表示のゲーム画面になる。
  it('flies the Qwen Code blocks into the Tetris start cluster', () => {
    const { container } = render();
    clickQwenStart(container);
    const intro = container.querySelector('[data-intro="true"]');
    expect(intro).not.toBeNull();
    act(() => {
      vi.advanceTimersByTime(750);
    });
    expect(intro?.getAttribute('data-settling')).toBe('true');
    act(() => {
      vi.advanceTimersByTime(520);
    });
    expect(intro?.getAttribute('data-landed')).toBe('true');
    expect(intro?.querySelectorAll('[data-state="1"]')).toHaveLength(12);
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(container.querySelector('[data-intro="true"]')).toBeNull();
    expect(container.textContent).toContain('Score 0');
    expect(container.textContent).toContain('Best 0');
  });

  // 【補足】乱数 0.9 でスネークが選ばれた場合は、テトリス用の着地アニメーションを行わず
  // （data-settling が付かない）、そのままスネークの操作説明が出る画面へ移ること。
  it('keeps the Qwen Code blocks still before a Snake game', () => {
    vi.mocked(Math.random).mockReturnValue(0.9);
    const { container } = render();
    clickQwenStart(container);
    const intro = container.querySelector('[data-intro="true"]');
    expect(intro).not.toBeNull();
    act(() => {
      vi.advanceTimersByTime(750);
    });
    expect(intro?.getAttribute('data-settling')).toBeNull();
    act(() => {
      vi.advanceTimersByTime(600);
    });
    expect(container.querySelector('[data-intro="true"]')).toBeNull();
    expect(container.textContent).toContain('Arrows / WASD turn');
  });

  // 【補足】ヒートマップのセルにホバーするとその日の Q&A 件数と「クリックで移動」の案内が出て、
  // クリックで onSelectActivity にその日のユーザーメッセージ ID（'user-hover'）が渡ること。空の日のセルは何もしないこと。
  it('shows day details on hover and locates the clicked day', () => {
    const onSelectActivity = vi.fn();
    const days = buildWaitingActivity(
      [
        {
          id: 'assistant-hover',
          role: 'assistant',
          timestamp: NOW - 1_000,
        },
        { id: 'user-hover', role: 'user', timestamp: NOW - 500 },
      ],
      { now: NOW },
    );
    const { container } = render({
      activity: days,
      onSelectActivity,
    });
    const active = container.querySelector<HTMLElement>(
      '[data-level]:not([data-empty="true"])',
    )!;
    act(() => {
      active.dispatchEvent(
        new MouseEvent('mouseover', { bubbles: true, relatedTarget: null }),
      );
    });
    expect(container.textContent).toContain('2 Q&A');
    expect(container.textContent).toContain('Click to locate');
    act(() => active.click());
    expect(onSelectActivity).toHaveBeenCalledWith('user-hover');

    const empty = container.querySelector<HTMLElement>(
      'button[data-level][data-empty="true"]',
    )!;
    act(() => empty.click());
    expect(onSelectActivity).toHaveBeenCalledTimes(1);
  });

  // 【補足】使用量タブで合計（入力 5k + 出力 3k = 8.0k）、入力、出力、キャッシュ、
  // コンテキスト使用量（900 / 1.0k）が k 単位で整形表示されること。
  it('shows token totals, input, output and context in the usage tab', () => {
    const { container } = render();
    clickButton(container, 'Usage');
    expect(container.textContent).toContain('Total tokens');
    expect(container.textContent).toContain('8.0k');
    expect(container.textContent).toContain('5.0k');
    expect(container.textContent).toContain('3.0k');
    expect(container.textContent).toContain('1.0k');
    expect(container.textContent).toContain('900 / 1.0k');
    expect(container.textContent).not.toContain('No token data yet');
  });

  // 【補足】トークン数がすべて 0 のときは「データ無し」の空状態を表示すること。
  it('shows an empty token state when usage is unavailable', () => {
    const { container } = render({
      tokenUsage: { input: 0, output: 0, cached: 0 },
    });
    clickButton(container, 'Usage');
    expect(container.textContent).toContain('No token data yet');
  });

  // 【補足】テトリスの基本操作: 盤面はヒートマップと同じ 308 セル、スペースで一時停止/再開、
  // Escape でカードを閉じる（onClose が 1 回呼ばれる）こと。
  it('starts Tetris, pauses, resumes and closes with Escape', () => {
    const onClose = vi.fn();
    const { container } = render({ onClose });
    startRandomGame(container);
    expect(container.querySelectorAll('[data-state]')).toHaveLength(44 * 7);
    expect(container.textContent).toContain('Score 0');
    expect(container.textContent).toContain('Best 0');
    expect(container.textContent).toContain('clear a column +50');

    key(' ');
    expect(container.textContent).toContain('Paused');
    key(' ');
    expect(container.textContent).not.toContain('Paused');
    key('Escape');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  // 【補足】スネークの基本操作: 操作説明とリンゴが表示され、スペースで一時停止/再開でき、
  // 矢印キーで向きを変えて 1 ティック（240ms）進めると動いているセルの位置が変わること。
  it('starts Snake randomly and supports pause, resume and turning', () => {
    vi.mocked(Math.random).mockReturnValue(0.9);
    const { container } = render();
    startRandomGame(container);
    expect(container.querySelectorAll('[data-state]')).toHaveLength(44 * 7);
    expect(container.textContent).toContain('Arrows / WASD turn');
    expect(container.textContent).toContain('🍎');
    key(' ');
    expect(container.textContent).toContain('Paused');
    key(' ');
    expect(container.textContent).not.toContain('Paused');
    const headBefore = activeCellIndexes(container);
    key('ArrowUp');
    act(() => {
      vi.advanceTimersByTime(240);
    });
    expect(activeCellIndexes(container)).not.toEqual(headBefore);
  });

  // 【補足】ゲーム中に閉じて再び開くと、ゲームではなく初期のアクティビティ表示に戻ること。
  it('returns to the activity view on reopen', () => {
    const { container, rerender } = render();
    startRandomGame(container);
    expect(container.textContent).toContain('Score 0');
    rerender({ open: false });
    rerender({ open: true });
    expect(container.textContent).toContain('Q&A activity');
    expect(container.textContent).not.toContain('Score 0');
  });

  // 【補足】ブラウザのタブが非表示（visibilitychange で hidden）になると自動で一時停止し、
  // 表示に戻っても自動再開はせず、スペースを押して初めてピースの落下（1 行下へ移動）が再開すること。
  // 見ていない間にゲームが進んで負けるのを防ぐため。
  it('pauses gravity when the tab is hidden and resumes after Space', () => {
    const { container } = render();
    startRandomGame(container);
    expect(activeCellIndexes(container)).toEqual([0, 1, 2, 3]);

    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'hidden',
    });
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(container.textContent).toContain('Paused');

    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'visible',
    });
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    key(' ');
    act(() => {
      vi.advanceTimersByTime(140);
    });
    expect(container.textContent).not.toContain('Paused');
    expect(activeCellIndexes(container)).toEqual([1, 2, 3, 4]);
  });

  // 【補足】ゲームのキー操作がほかの UI を妨げないことを検証: ボタン（ミュート）にフォーカスがある時の
  // スペースはボタン操作に任せて一時停止しない。開いているダイアログ内の Escape はダイアログに任せ、カードを閉じない。
  it('leaves Space and Escape to focused controls and open dialogs', () => {
    const onClose = vi.fn();
    const { container } = render({ onClose });
    startRandomGame(container);
    const mute = container.querySelector<HTMLButtonElement>('[aria-pressed]');
    expect(mute).not.toBeNull();
    act(() => mute?.focus());
    keyOn(mute!, ' ');
    expect(container.textContent).not.toContain('Paused');

    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    const dialogButton = document.createElement('button');
    dialog.appendChild(dialogButton);
    container.appendChild(dialog);
    keyOn(dialogButton, 'Escape');
    expect(onClose).not.toHaveBeenCalled();
  });

  // 【補足】アクセシビリティ: 盤面（装飾として aria-hidden）の中に操作ボタンを置かないこと。
  // aria-hidden 内のボタンはスクリーンリーダーから見えず操作できなくなるため。
  it('keeps game controls out of the aria-hidden board', () => {
    const { container } = render();
    startRandomGame(container);
    expect(container.querySelector('[aria-hidden="true"] button')).toBeNull();
    expect(
      container.querySelectorAll('[aria-hidden="true"] [data-state]'),
    ).toHaveLength(44 * 7);
  });
});

// 【補足】カードの開閉ボタン WaitingMinigameButton のテスト。aria-expanded で開閉状態を支援技術へ伝えること、
// クリックで onToggle が呼ばれることを検証する。
describe('WaitingMinigameButton', () => {
  function renderButton(open: boolean): {
    container: HTMLElement;
    onToggle: ReturnType<typeof vi.fn>;
  } {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const onToggle = vi.fn();
    act(() => {
      root.render(
        <I18nProvider language="en">
          <WaitingMinigameButton open={open} onToggle={onToggle} />
        </I18nProvider>,
      );
    });
    mounted.push({ root, container });
    return { container, onToggle };
  }

  it('renders an expanded state and toggles the card on click', () => {
    const { container, onToggle } = renderButton(false);
    const button = container.querySelector<HTMLButtonElement>(
      '[data-component="waiting-minigame-trigger"]',
    );
    expect(button?.getAttribute('aria-expanded')).toBe('false');
    expect(button?.getAttribute('aria-label')).toBe('Open task activity');
    act(() => button?.click());
    expect(onToggle).toHaveBeenCalledTimes(1);
  });

  it('reports the open state on the trigger', () => {
    const { container } = renderButton(true);
    expect(
      container
        .querySelector('[data-component="waiting-minigame-trigger"]')
        ?.getAttribute('aria-expanded'),
    ).toBe('true');
  });
});
