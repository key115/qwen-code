// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MessageTimestamp, formatTimestamp } from './MessageTimestamp';
import { I18nProvider } from '../i18n';
import { TranscriptRenderModeProvider } from '../transcriptRenderMode';
import styles from './MessageTimestamp.module.css';

// 【補足】このファイルの役割: MessageTimestamp.tsx のテスト。
// - formatTimestamp(): 同日なら HH:mm:ss、それ以外は yyyy-MM-dd HH:mm:ss に整形する純粋関数。
// - MessageTimestamp コンポーネント: メッセージ本体を包み、時刻ツールチップ、コピーボタン、
//   「More message actions」オーバーフローメニュー（ツール呼び出し一覧 / 編集 / 削除）を出し分ける。
// jsdom 上に実際にマウントし、DOM の aria-label やメニュー項目をクエリして検証している。

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

// 【補足】render() でマウントしたものを記録し、afterEach でまとめてアンマウントする。
const mounted: Array<{ root: Root; container: HTMLElement }> = [];

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
});

// 【補足】I18nProvider（英語）で包んでマウントする。ラベル文字列を英語で比較できるようにするため。
function render(node: ReactNode): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(<I18nProvider language="en">{node}</I18nProvider>));
  mounted.push({ root, container });
  return container;
}

// 【補足】オーバーフローメニューを開く。Radix UI の DropdownMenu は jsdom ではクリックより
// キーボード操作（ArrowDown）のほうが確実に開くため、keydown イベントを発火させている【推測】。
// メニュー本体は portal で document.body 直下に描画されるので、項目は document から探す（menuItem 参照）。
function openMenu(container: HTMLElement) {
  const trigger = container.querySelector<HTMLButtonElement>(
    'button[aria-label="More message actions"]',
  );
  expect(trigger).not.toBeNull();
  act(() => {
    trigger!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
    );
  });
}

function menuItem(label: string): HTMLElement {
  const item = [
    ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ].find((element) => element.textContent === label);
  expect(item).toBeDefined();
  return item!;
}

describe('formatTimestamp', () => {
  // Built from local-time parts so expectations are timezone independent
  // (month is 0-based: 5 = June).
  // ローカル時刻の各部品から組み立てているので、期待値はタイムゾーンに依存しない
  // （月は 0 始まり: 5 = 6 月。Java の旧 java.util.Date と同じ）。
  const now = new Date(2026, 5, 13, 12, 0, 0);

  it('shows only HH:mm:ss for a same-day timestamp', () => {
    const ts = new Date(2026, 5, 13, 9, 8, 7).getTime();
    expect(formatTimestamp(ts, now)).toBe('09:08:07');
  });

  it('shows full yyyy-MM-dd HH:mm:ss for an earlier day in the same year', () => {
    const ts = new Date(2026, 0, 2, 9, 8, 7).getTime();
    expect(formatTimestamp(ts, now)).toBe('2026-01-02 09:08:07');
  });

  it('shows full yyyy-MM-dd HH:mm:ss for a previous year', () => {
    // Same month/day as `now` but last year — must not be read as "today".
    // `now` と同じ月日だが前年。「今日」と誤判定してはならない（年まで比較しているかの確認）。
    const ts = new Date(2025, 5, 13, 9, 8, 7).getTime();
    expect(formatTimestamp(ts, now)).toBe('2025-06-13 09:08:07');
  });
});

describe('MessageTimestamp', () => {
  // 【補足】document モード（エクスポート等の静的表示）では操作 UI を一切出さないこと。
  it('omits the action row and menu in document mode', () => {
    const container = render(
      <TranscriptRenderModeProvider value="document">
        <MessageTimestamp
          timestamp={1}
          chatMode
          copyText="hello"
          onEdit={vi.fn()}
          onDelete={vi.fn()}
        >
          <div>body</div>
        </MessageTimestamp>
      </TranscriptRenderModeProvider>,
    );
    expect(container.textContent).toBe('body');
    expect(container.querySelector('button')).toBeNull();
  });

  it('reveals the wall-clock time as a hover tooltip when a timestamp is set', () => {
    const ts = new Date(2026, 5, 13, 9, 8, 7).getTime();
    const container = render(
      <MessageTimestamp timestamp={ts}>
        <div>body</div>
      </MessageTimestamp>,
    );

    const tip = container.querySelector('span[aria-hidden="true"]');
    expect(tip).not.toBeNull();
    // Every variant ends in HH:mm:ss; the leading parts depend on the real
    // "now", so assert the shape rather than an exact string here.
    // どの形式でも末尾は HH:mm:ss になる。先頭部分は実際の「現在時刻」に依存するため、
    // ここでは厳密な文字列ではなく形だけを検証する。
    expect(tip?.textContent).toMatch(/\d{2}:\d{2}:\d{2}$/);
    expect(container.textContent).toContain('body');
  });

  // 【補足】timestamp が無く操作用 props も無ければ、ラッパー要素を挟まず子要素をそのまま描画すること。
  it('renders no wrapper when timestamp is undefined', () => {
    const container = render(
      <MessageTimestamp>
        <div data-testid="child">body</div>
      </MessageTimestamp>,
    );

    expect(container.querySelector('span[aria-hidden="true"]')).toBeNull();
    const child = container.querySelector('[data-testid="child"]');
    expect(child).not.toBeNull();
    expect(child?.parentElement).toBe(container);
  });

  it('uses larger spacing only when requested for a tool group', () => {
    const defaultRow = render(
      <MessageTimestamp>
        <div>default</div>
      </MessageTimestamp>,
    );
    const toolRow = render(
      <MessageTimestamp toolGroupSpacing>
        <div>tool</div>
      </MessageTimestamp>,
    );

    expect(defaultRow.firstElementChild?.classList).not.toContain(
      styles.toolGroupSpacing,
    );
    expect(toolRow.firstElementChild?.classList).toContain(
      styles.toolGroupSpacing,
    );
  });

  // 【補足】行内に直接出るボタンはコピーと「…」の 2 つだけで、編集はメニュー経由で呼ばれること。
  it('keeps only copy and overflow in the row and edits through the menu', () => {
    const onEdit = vi.fn();
    const ts = new Date(2026, 5, 13, 9, 8, 7).getTime();
    const container = render(
      <MessageTimestamp
        timestamp={ts}
        chatMode
        copyText="hello"
        copyTitle="Copy"
        onEdit={onEdit}
        editTitle="Edit message"
      >
        <div>body</div>
      </MessageTimestamp>,
    );

    const actions = container.querySelectorAll(`.${styles.chatActions} button`);
    expect(
      [...actions].map((button) => button.getAttribute('aria-label')),
    ).toEqual(['Copy', 'More message actions']);
    openMenu(container);
    act(() => menuItem('Edit message').click());
    expect(onEdit).toHaveBeenCalledTimes(1);
  });

  it('moves tool calls and edit into the overflow menu', () => {
    const onOpenTurnCalls = vi.fn();
    const container = render(
      <MessageTimestamp
        timestamp={1}
        chatMode
        copyText="hello"
        copyTitle="Copy"
        onOpenTurnCalls={onOpenTurnCalls}
        onEdit={vi.fn()}
        editTitle="Edit message"
      >
        <div>body</div>
      </MessageTimestamp>,
    );
    expect(
      [...container.querySelectorAll(`.${styles.chatActions} button`)].map(
        (button) => button.getAttribute('aria-label'),
      ),
    ).toEqual(['Copy', 'More message actions']);
    openMenu(container);
    const toolCalls = menuItem('View tool calls');
    expect(toolCalls.querySelector('.lucide-wrench')).not.toBeNull();
    act(() => toolCalls.click());
    expect(onOpenTurnCalls).toHaveBeenCalledTimes(1);
  });

  // 【補足】timestamp の有無・hideTimestamp・chatMode のどの組み合わせでも削除メニューが機能し、
  // メニューが aria-labelledby でトリガーボタンに紐付き（アクセシビリティ）、選択後は閉じること。
  it.each([
    { timestamp: undefined },
    { timestamp: 1, hideTimestamp: true },
    { timestamp: 1, chatMode: true },
    { timestamp: 1 },
  ])('deletes through the menu with timestamp options %j', (options) => {
    const onDelete = vi.fn();
    const container = render(
      <MessageTimestamp {...options} onDelete={onDelete}>
        <div>body</div>
      </MessageTimestamp>,
    );
    expect(container.querySelector('[role="menuitem"]')).toBeNull();
    openMenu(container);
    const trigger = container.querySelector('[aria-haspopup="menu"]')!;
    expect(
      document.querySelector('[role="menu"]')?.getAttribute('aria-labelledby'),
    ).toBe(trigger.id);
    act(() => menuItem('Delete messages').click());
    expect(onDelete).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[role="menu"]')).toBeNull();
  });

  // 【補足】deleteDisabled のときは項目を隠さず無効表示（aria-disabled）にし、クリックしても onDelete を呼ばないこと。
  it('keeps a disabled deletion entry visible without dispatching it', () => {
    const onDelete = vi.fn();
    const container = render(
      <MessageTimestamp onDelete={onDelete} deleteDisabled>
        <div>body</div>
      </MessageTimestamp>,
    );
    openMenu(container);
    const item = menuItem('Delete messages');
    expect(item.getAttribute('aria-disabled')).toBe('true');
    act(() => item.click());
    expect(onDelete).not.toHaveBeenCalled();
  });

  // 【補足】メニューに入れる操作が 1 つも無ければ「…」ボタン自体を出さないこと。
  it('omits the edit action when no handler is given', () => {
    const ts = new Date(2026, 5, 13, 9, 8, 7).getTime();
    const container = render(
      <MessageTimestamp timestamp={ts} chatMode copyText="hello">
        <div>body</div>
      </MessageTimestamp>,
    );

    expect(
      container.querySelector('button[aria-label="More message actions"]'),
    ).toBeNull();
  });
});
