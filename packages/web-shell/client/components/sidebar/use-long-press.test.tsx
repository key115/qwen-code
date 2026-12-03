// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LONG_PRESS_DELAY_MS,
  LONG_PRESS_MOVE_THRESHOLD_PX,
  useLongPress,
} from './use-long-press';

// 【補足】このファイルの役割: use-long-press.ts（タッチ端末でサイドバーの行を長押ししたときに
// アクションシートを開くためのフック）のテスト。主な観点:
// - 450ms（LONG_PRESS_DELAY_MS）押し続けたら onLongPress が 1 回だけ呼ばれる
// - 指が 10px（LONG_PRESS_MOVE_THRESHOLD_PX）を超えて動いた（スクロール等）、指を離した、ウィンドウが
//   フォーカスを失った、祖先がスクロールした、などの場合は取り消す
// - 長押し成立後に指を離した際に発生する「後続のクリック」を握りつぶし、行を開く処理や
//   直後に表示されたシートのボタンが誤って実行されないようにする
// vi.useFakeTimers() で setTimeout を偽の時計に置き換え、advanceTimersByTime で時間を進めて検証する。
let container: HTMLDivElement;
let root: Root;

// 【補足】jsdom には PointerEvent コンストラクタが無い（または不完全な）ため、MouseEvent を作ってから
// pointerType / pointerId / isPrimary を Object.defineProperty で後付けし、ポインターイベント風にする。
// 既定はタッチ（'touch'）・ID 1・主ポインター・座標 (20, 20)。
function createPointerEvent(
  type: string,
  init: {
    pointerType?: string;
    pointerId?: number;
    isPrimary?: boolean;
    clientX?: number;
    clientY?: number;
  } = {},
): Event {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX: init.clientX ?? 20,
    clientY: init.clientY ?? 20,
  });
  Object.defineProperty(event, 'pointerType', {
    value: init.pointerType ?? 'touch',
  });
  Object.defineProperty(event, 'pointerId', { value: init.pointerId ?? 1 });
  Object.defineProperty(event, 'isPrimary', { value: init.isPrimary ?? true });
  return event;
}

// 【補足】実際のサイドバー行に似た検査用コンポーネント。フックの handlers を行の div に展開し、
// 押下中は data-pressing="true" を付ける。中のボタンは「操作可能な子要素の上では長押しを始めない」ことの確認用。
function Harness({
  enabled = true,
  onLongPress,
  onRowClick,
}: {
  enabled?: boolean;
  onLongPress: () => void;
  onRowClick: () => void;
}) {
  const { pressing, handlers } = useLongPress({ enabled, onLongPress });
  return (
    <div
      data-testid="row"
      data-pressing={pressing ? 'true' : undefined}
      onClick={onRowClick}
      {...handlers}
    >
      <span data-testid="title">Session Title</span>
      <button type="button" data-testid="nested-btn">
        More
      </button>
    </div>
  );
}

// 【補足】偽タイマーを有効化し、描画先の container と React ルートを作る。
beforeEach(() => {
  vi.useFakeTimers();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

// 【補足】アンマウント・DOM 片付けの後、本物のタイマーに戻す（他のテストファイルに影響させない）。
afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
  vi.useRealTimers();
});

describe('useLongPress', () => {
  // 【補足】基本動作: 押した直後は押下中表示、遅延 1ms 手前では未発火、ちょうど遅延で 1 回発火し押下中表示が消える。
  // その後の指を離したときのクリックは preventDefault され行のクリック処理が動かないが、次の普通のタップは通る。
  it('fires onLongPress after delay and suppresses the trailing click', () => {
    const onLongPress = vi.fn();
    const onRowClick = vi.fn();

    act(() => {
      root.render(
        <Harness onLongPress={onLongPress} onRowClick={onRowClick} />,
      );
    });

    const row = container.querySelector('[data-testid="row"]') as HTMLElement;
    const title = container.querySelector(
      '[data-testid="title"]',
    ) as HTMLElement;

    act(() => {
      title.dispatchEvent(createPointerEvent('pointerdown'));
    });
    expect(row.dataset.pressing).toBe('true');

    act(() => {
      vi.advanceTimersByTime(LONG_PRESS_DELAY_MS - 1);
    });
    expect(onLongPress).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(onLongPress).toHaveBeenCalledTimes(1);
    expect(row.dataset.pressing).toBeUndefined();

    // Trailing click from finger release must be swallowed so openRow does not fire.
    // 指を離したときに発生する後続のクリックは握りつぶす必要がある。そうしないと openRow（行を開く処理）が動いてしまう。
    const clickEvent = new MouseEvent('click', {
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      title.dispatchEvent(clickEvent);
    });
    expect(clickEvent.defaultPrevented).toBe(true);
    expect(onRowClick).not.toHaveBeenCalled();

    // A later ordinary tap works normally.
    // その後の普通のタップは通常どおり動作する。
    act(() => {
      title.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true }),
      );
    });
    expect(onRowClick).toHaveBeenCalledTimes(1);
  });

  // 【補足】縦に 12px 動く（しきい値 10px 超え = スクロール操作とみなす）と押下中表示が消え、時間が経っても発火しない。
  it('cancels when pointer moves beyond threshold (vertical scroll)', () => {
    const onLongPress = vi.fn();
    const onRowClick = vi.fn();

    act(() => {
      root.render(
        <Harness onLongPress={onLongPress} onRowClick={onRowClick} />,
      );
    });

    const row = container.querySelector('[data-testid="row"]') as HTMLElement;
    act(() => {
      row.dispatchEvent(
        createPointerEvent('pointerdown', { clientX: 50, clientY: 100 }),
      );
    });
    expect(row.dataset.pressing).toBe('true');

    act(() => {
      row.dispatchEvent(
        createPointerEvent('pointermove', { clientX: 50, clientY: 112 }),
      );
    });
    expect(row.dataset.pressing).toBeUndefined();

    act(() => {
      vi.advanceTimersByTime(LONG_PRESS_DELAY_MS + 50);
    });
    expect(onLongPress).not.toHaveBeenCalled();
  });

  // 【補足】しきい値以内の指の小さなブレ（jitter）では取り消さず、発火は 1 回だけ（タイマーが再設定されない）。
  it('survives jitter within the move threshold and fires exactly once', () => {
    const onLongPress = vi.fn();
    const onRowClick = vi.fn();

    act(() => {
      root.render(
        <Harness onLongPress={onLongPress} onRowClick={onRowClick} />,
      );
    });

    const row = container.querySelector('[data-testid="row"]') as HTMLElement;
    act(() => {
      row.dispatchEvent(
        createPointerEvent('pointerdown', { clientX: 200, clientY: 100 }),
      );
    });
    expect(row.dataset.pressing).toBe('true');

    // Finger jitter inside the threshold must not abort the press.
    // しきい値以内の指のブレで長押しを中断してはいけない。
    act(() => {
      row.dispatchEvent(
        createPointerEvent('pointermove', {
          clientX: 200 + LONG_PRESS_MOVE_THRESHOLD_PX - 4,
          clientY: 98,
        }),
      );
    });
    expect(row.dataset.pressing).toBe('true');
    expect(onLongPress).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(LONG_PRESS_DELAY_MS);
    });
    expect(onLongPress).toHaveBeenCalledTimes(1);
    expect(row.dataset.pressing).toBeUndefined();

    // No second press after release: the timer must not re-arm.
    // 指を離した後に 2 回目の長押しは起きない: タイマーが再設定されてはいけない。
    act(() => {
      vi.advanceTimersByTime(LONG_PRESS_DELAY_MS * 2);
    });
    expect(onLongPress).toHaveBeenCalledTimes(1);
  });

  // 【補足】境界値テスト: ちょうどしきい値（10px）の移動は許容して発火し、しきい値 + 1px で初めて取り消す。
  it('cancels exactly past the move threshold, not at it', () => {
    const onLongPress = vi.fn();

    act(() => {
      root.render(<Harness onLongPress={onLongPress} onRowClick={vi.fn()} />);
    });

    const row = container.querySelector('[data-testid="row"]') as HTMLElement;
    act(() => {
      row.dispatchEvent(
        createPointerEvent('pointerdown', { clientX: 10, clientY: 10 }),
      );
      row.dispatchEvent(
        createPointerEvent('pointermove', {
          clientX: 10 + LONG_PRESS_MOVE_THRESHOLD_PX,
          clientY: 10,
        }),
      );
      vi.advanceTimersByTime(LONG_PRESS_DELAY_MS);
    });
    expect(onLongPress).toHaveBeenCalledTimes(1);

    act(() => {
      row.dispatchEvent(
        createPointerEvent('pointerdown', { clientX: 10, clientY: 10 }),
      );
      row.dispatchEvent(
        createPointerEvent('pointermove', {
          clientX: 10 + LONG_PRESS_MOVE_THRESHOLD_PX + 1,
          clientY: 10,
        }),
      );
      vi.advanceTimersByTime(LONG_PRESS_DELAY_MS);
    });
    expect(onLongPress).toHaveBeenCalledTimes(1);
  });

  // 【補足】遅延前に指を離した（pointerup）場合や、ブラウザが操作を中断した（pointercancel）場合は発火しない。
  it('cancels on pointerup and pointercancel before the delay', () => {
    const onLongPress = vi.fn();
    const onRowClick = vi.fn();

    act(() => {
      root.render(
        <Harness onLongPress={onLongPress} onRowClick={onRowClick} />,
      );
    });

    const row = container.querySelector('[data-testid="row"]') as HTMLElement;
    act(() => {
      row.dispatchEvent(createPointerEvent('pointerdown'));
      vi.advanceTimersByTime(200);
      row.dispatchEvent(createPointerEvent('pointerup'));
      vi.advanceTimersByTime(LONG_PRESS_DELAY_MS);
    });
    expect(onLongPress).not.toHaveBeenCalled();

    act(() => {
      row.dispatchEvent(createPointerEvent('pointerdown'));
      vi.advanceTimersByTime(200);
      row.dispatchEvent(createPointerEvent('pointercancel'));
      vi.advanceTimersByTime(LONG_PRESS_DELAY_MS);
    });
    expect(onLongPress).not.toHaveBeenCalled();
  });

  // 【補足】マウス操作は対象外（デスクトップではホバーメニューを使うため）。行の中のボタン上で押し始めた場合も
  // そのボタン本来の操作を優先して長押しを開始しない。
  it('ignores mouse pointers and nested interactive buttons', () => {
    const onLongPress = vi.fn();
    const onRowClick = vi.fn();

    act(() => {
      root.render(
        <Harness onLongPress={onLongPress} onRowClick={onRowClick} />,
      );
    });

    const row = container.querySelector('[data-testid="row"]') as HTMLElement;
    const btn = container.querySelector(
      '[data-testid="nested-btn"]',
    ) as HTMLElement;

    act(() => {
      row.dispatchEvent(
        createPointerEvent('pointerdown', { pointerType: 'mouse' }),
      );
      vi.advanceTimersByTime(LONG_PRESS_DELAY_MS + 50);
    });
    expect(onLongPress).not.toHaveBeenCalled();

    act(() => {
      btn.dispatchEvent(
        createPointerEvent('pointerdown', { pointerType: 'touch' }),
      );
      vi.advanceTimersByTime(LONG_PRESS_DELAY_MS + 50);
    });
    expect(onLongPress).not.toHaveBeenCalled();
  });

  // 【補足】長押し中はブラウザ標準のコンテキストメニュー（モバイルのテキスト選択メニュー等）を抑止する。
  it('suppresses contextmenu during active or completed long press', () => {
    const onLongPress = vi.fn();
    act(() => {
      root.render(<Harness onLongPress={onLongPress} onRowClick={vi.fn()} />);
    });

    const row = container.querySelector('[data-testid="row"]') as HTMLElement;
    act(() => {
      row.dispatchEvent(createPointerEvent('pointerdown'));
    });
    const ctxEvent = new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      row.dispatchEvent(ctxEvent);
    });
    expect(ctxEvent.defaultPrevented).toBe(true);
  });

  // 【補足】定数経由ではなく実数値で既定の遅延を固定する: 350ms では未発火、500ms では発火。
  // 定数が誤って大きく変更されたときに気付けるようにするための回帰テスト。
  it('pins the default long-press delay against literal wall-clock bounds', () => {
    const onLongPress = vi.fn();
    act(() => {
      root.render(<Harness onLongPress={onLongPress} onRowClick={vi.fn()} />);
    });

    const row = container.querySelector('[data-testid="row"]') as HTMLElement;
    act(() => {
      row.dispatchEvent(createPointerEvent('pointerdown'));
      vi.advanceTimersByTime(350);
    });
    expect(onLongPress).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(onLongPress).toHaveBeenCalledTimes(1);
  });

  // 【補足】押下中にウィンドウがフォーカスを失った（blur）場合や、行の祖先要素がスクロールした場合は取り消す。
  it('cancels an active long press on window blur or ancestor scroll', () => {
    const onLongPress = vi.fn();
    act(() => {
      root.render(<Harness onLongPress={onLongPress} onRowClick={vi.fn()} />);
    });

    const row = container.querySelector('[data-testid="row"]') as HTMLElement;
    act(() => {
      row.dispatchEvent(createPointerEvent('pointerdown'));
      vi.advanceTimersByTime(200);
      window.dispatchEvent(new Event('blur'));
      vi.advanceTimersByTime(500);
    });
    expect(onLongPress).not.toHaveBeenCalled();

    act(() => {
      row.dispatchEvent(createPointerEvent('pointerdown'));
      vi.advanceTimersByTime(200);
      container.dispatchEvent(new Event('scroll'));
      vi.advanceTimersByTime(500);
    });
    expect(onLongPress).not.toHaveBeenCalled();
  });

  // 【補足】行と無関係な兄弟要素のスクロール（例: ストリーミング中の会話ログが自動スクロールする）では取り消さない。
  // これを取り消し条件にすると、応答受信中は長押しが一切成立しなくなってしまう。
  it('ignores sibling container scroll (e.g. streaming transcript) while still firing long press', () => {
    const onLongPress = vi.fn();
    const siblingScroller = document.createElement('div');
    document.body.appendChild(siblingScroller);

    try {
      act(() => {
        root.render(<Harness onLongPress={onLongPress} onRowClick={vi.fn()} />);
      });

      const row = container.querySelector('[data-testid="row"]') as HTMLElement;
      act(() => {
        row.dispatchEvent(createPointerEvent('pointerdown'));
        vi.advanceTimersByTime(150);
        siblingScroller.dispatchEvent(new Event('scroll'));
        vi.advanceTimersByTime(150);
        siblingScroller.dispatchEvent(new Event('scroll'));
        vi.advanceTimersByTime(200);
      });
      expect(onLongPress).toHaveBeenCalledTimes(1);
    } finally {
      siblingScroller.remove();
    }
  });

  // 【補足】長押しで開いたアクションシートは portal（document.body 直下などへの描画）で表示されるため、
  // 指を離した位置にシートのボタン（ここでは「Delete」）が現れ、そのクリックを誤って受けてしまう危険がある。
  // 1. 長押し成立後さらに 1.5 秒押し続けてから離しても、そのクリックは握りつぶされる（固定タイムアウト頼みではない）
  // 2. 新しい pointerdown から始まる次の意図的なタップは通常どおり実行される
  // 3. 長押し後のキーボード操作（Enter）でもガードが解除され、続くクリックが実行される
  it('swallows the release click on a portaled sheet button even after a long hold, then allows the next intentional tap', () => {
    const onLongPress = vi.fn();
    const onSheetAction = vi.fn();
    const portaledButton = document.createElement('button');
    portaledButton.type = 'button';
    portaledButton.textContent = 'Delete';
    portaledButton.addEventListener('click', onSheetAction);
    document.body.appendChild(portaledButton);

    try {
      act(() => {
        root.render(<Harness onLongPress={onLongPress} onRowClick={vi.fn()} />);
      });

      const row = container.querySelector('[data-testid="row"]') as HTMLElement;
      act(() => {
        row.dispatchEvent(createPointerEvent('pointerdown', { pointerId: 7 }));
        vi.advanceTimersByTime(500);
      });
      expect(onLongPress).toHaveBeenCalledTimes(1);

      // Hold the finger down for 1.5s past the long-press trigger (longer than
      // any fixed timeout), then release onto a newly mounted sheet button.
      // 長押し成立後さらに 1.5 秒（どんな固定タイムアウトよりも長く）指を押し続け、
      // 新たに表示されたシートのボタンの上で指を離す。
      act(() => {
        vi.advanceTimersByTime(1500);
        window.dispatchEvent(createPointerEvent('pointerup', { pointerId: 7 }));
        portaledButton.dispatchEvent(
          new MouseEvent('click', { bubbles: true, cancelable: true }),
        );
      });
      expect(onSheetAction).not.toHaveBeenCalled();

      // The user's next intentional tap starts with a fresh pointerdown and runs.
      // ユーザーの次の意図的なタップは新しい pointerdown から始まり、通常どおり実行される。
      act(() => {
        portaledButton.dispatchEvent(
          createPointerEvent('pointerdown', { pointerId: 8 }),
        );
        portaledButton.dispatchEvent(
          new MouseEvent('click', { bubbles: true, cancelable: true }),
        );
      });
      expect(onSheetAction).toHaveBeenCalledTimes(1);

      // Keyboard activation after a long press also disarms the release guard.
      // 長押し後のキーボード操作でもリリースガード（後続クリックの抑止）は解除される。
      act(() => {
        row.dispatchEvent(createPointerEvent('pointerdown', { pointerId: 9 }));
        vi.advanceTimersByTime(500);
        window.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
        );
        portaledButton.dispatchEvent(
          new MouseEvent('click', { bubbles: true, cancelable: true }),
        );
      });
      expect(onSheetAction).toHaveBeenCalledTimes(2);
    } finally {
      portaledButton.remove();
    }
  });
});
