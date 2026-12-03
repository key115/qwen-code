// @vitest-environment jsdom
// 【補足】このファイルの役割: ContextUsagePopover.tsx（入力欄のコンテキスト使用量リングに付くポップオーバー。
// 使用率・残りトークン数と「圧縮（Compress context）」「詳細を見る（View details）」ボタンを表示する。
// ChatEditor.tsx から使われる）のテスト。主な検証観点:
// 1. 開閉条件: マウス移動後 300ms で開く、離れて 150ms で閉じる、タッチやドラッグ中は開かない、キーボードフォーカスで開く
// 2. フォーカス管理: ホバーで開いても入力中の下書き（draft）からフォーカスを奪わない、Escape で元の場所に戻す
// 3. キーボード操作: ArrowDown / Tab でカード内のボタンへ入る、Tab がカード内でループする、Shadow DOM 内でも動く
// 4. 圧縮操作の状態（実行中・失敗・中断・完了など）の表示と、その結果メッセージをいつ消すか
// 5. 読み取り専用モードや、使用量がまだ観測されていない（unknown）状態の表示
// 【補足】タイマーはすべて偽タイマー（vi.useFakeTimers）で制御し、ミリ秒単位で開閉の遅延を検証している。
import { act, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import { WebShellPortalRootContext } from '../portalRoot';
import type { ContextCompressionControls } from '../hooks/useContextUsageControls';
import { ContextUsagePopover } from './ContextUsagePopover';
import { Button } from './ui/button';

// 【補足】act() 用のテスト環境フラグを立て、各テスト後にルートのアンマウント・DOM の全削除・本物のタイマーへの復帰を行う。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(async () => {
  await act(async () => roots.splice(0).forEach((root) => root.unmount()));
  document.body.replaceChildren();
  vi.useRealTimers();
});
// 【補足】偽タイマーを ms ミリ秒進め、その間のタイマー処理と React の更新を act 内で完了させるヘルパー。
const advance = (ms: number) =>
  act(async () => vi.advanceTimersByTimeAsync(ms));

// 【補足】テスト用のハーネスを組み立てるヘルパー。オプション:
// - shadowPortal: ポップオーバーの描画先（portal）を Shadow DOM の中に置くか（Web Shell が Shadow DOM に埋め込まれるケースの再現）
// - withDetails: 「詳細を見る」ボタンを出すか / readOnly: 圧縮操作なしの読み取り専用か
// - known: 使用量が観測済みか / tokenCount, contextWindow: 使用トークン数とコンテキストウィンドウの大きさ
// 構成: host（本体の描画先）、portal（ポップオーバーの描画先）、draft（入力中の下書きを模した input。最初にフォーカスしておく）。
// snapshot（リング自体のクリック処理）、details、compress、ancestorClick（祖先要素へのクリック伝播の検出）はすべて vi.fn() のモック。
// key={sessionId} により、switchSession() でセッションが変わるとコンポーネントが作り直される（React の key の仕様）。
// 戻り値の trigger / card は getter（get プロパティ）なので、参照するたびに最新の DOM を検索する。
// update() は圧縮コントロールの状態を一部上書きして再描画する。
async function mount({
  shadowPortal = false,
  withDetails = true,
  readOnly = false,
  known,
  tokenCount = 60_000,
  contextWindow = 100_000,
}: {
  shadowPortal?: boolean;
  withDetails?: boolean;
  readOnly?: boolean;
  known?: boolean;
  tokenCount?: number;
  contextWindow?: number;
} = {}) {
  vi.useFakeTimers();
  const host = document.createElement('div');
  const portal = document.createElement('div');
  const draft = document.createElement('input');
  const portalHost = document.createElement('div');
  const portalRoot = shadowPortal
    ? portalHost.attachShadow({ mode: 'open' })
    : portalHost;
  portalRoot.append(portal);
  document.body.append(host, portalHost, draft);
  draft.value = 'Keep this draft';
  draft.focus();
  const triggerRef = createRef<HTMLButtonElement>();
  const snapshot = vi.fn();
  const details = vi.fn();
  const compress = vi.fn().mockResolvedValue(undefined);
  const ancestorClick = vi.fn();
  let controls: ContextCompressionControls = {
    canCompress: true,
    compressing: false,
    compress,
  };
  let sessionId = 'a';
  const root = createRoot(host);
  roots.push(root);
  const render = () =>
    act(async () =>
      root.render(
        <div onClick={ancestorClick}>
          <I18nProvider language="en">
            <WebShellPortalRootContext.Provider value={portal}>
              <ContextUsagePopover
                key={sessionId}
                tokenCount={tokenCount}
                contextWindow={contextWindow}
                known={known}
                controls={readOnly ? undefined : controls}
                onOpenDetails={withDetails ? details : undefined}
                showSnapshotHint={!readOnly}
              >
                <Button
                  ref={triggerRef}
                  onClick={
                    readOnly ? (event) => event.stopPropagation() : snapshot
                  }
                >
                  Context ring
                </Button>
              </ContextUsagePopover>
            </WebShellPortalRootContext.Provider>
          </I18nProvider>
        </div>,
      ),
    );
  await render();
  return {
    host,
    portal,
    portalRoot,
    draft,
    snapshot,
    details,
    compress,
    ancestorClick,
    triggerRef,
    get trigger() {
      return triggerRef.current!;
    },
    get card() {
      return portal.querySelector<HTMLElement>(
        '[data-web-shell-context-popover]',
      );
    },
    async update(next: Partial<typeof controls>) {
      controls = { ...controls, ...next };
      await render();
    },
    async switchSession() {
      sessionId = 'b';
      await render();
    },
  };
}
// 【補足】ポインターイベントを発火させるヘルパー。jsdom は PointerEvent を十分にサポートしないため MouseEvent で代用し、
// pointerType（mouse / touch）を defineProperty で後付けしている。buttons はボタン押下中かどうか（1 = 左ボタン押下中）。
function pointer(
  node: Element,
  type: string,
  relatedTarget: Element | null = null,
  pointerType = 'mouse',
  buttons = 0,
) {
  const event = new MouseEvent(type, { bubbles: true, relatedTarget, buttons });
  Object.defineProperty(event, 'pointerType', { value: pointerType });
  act(() => node.dispatchEvent(event));
}
// 【補足】keydown イベントを発火させ、イベントオブジェクトを返すヘルパー。戻り値の defaultPrevented で
// コンポーネントが既定のキー動作を止めたかを検証できる。composed: true は Shadow DOM の境界を越えて伝播させるため。
function key(node: Element, value: string, shiftKey = false) {
  const event = new KeyboardEvent('keydown', {
    key: value,
    shiftKey,
    bubbles: true,
    composed: true,
    cancelable: true,
  });
  act(() => node.dispatchEvent(event));
  return event;
}

describe('ContextUsagePopover', () => {
  // 【補足】読み取り専用モード: タッチでのタップでポップオーバーを開閉でき、使用率 0.0% とトークン数は表示するが
  // 操作ボタンは無いこと、詳細・圧縮・リングのクリック処理・祖先のクリックがどれも呼ばれないことを確認する。
  it('opens and closes an explicitly observed read-only popup on touch inside the portal', async () => {
    const h = await mount({
      readOnly: true,
      withDetails: false,
      known: true,
      tokenCount: 0,
      contextWindow: 1000,
      shadowPortal: true,
    });
    pointer(h.trigger, 'pointerdown', null, 'touch');
    await act(async () => h.trigger.click());
    expect(h.card).not.toBeNull();
    expect(h.portal.contains(h.card)).toBe(true);
    expect(h.card!.textContent).toContain('0.0%');
    expect(h.card!.querySelector('dl')?.textContent).toContain('1,000 tokens');
    expect(h.card!.querySelectorAll('button')).toHaveLength(0);
    await act(async () => h.trigger.click());
    expect(h.card).toBeNull();
    expect(h.details).not.toHaveBeenCalled();
    expect(h.compress).not.toHaveBeenCalled();
    expect(h.snapshot).not.toHaveBeenCalled();
    expect(h.ancestorClick).not.toHaveBeenCalled();
  });

  // 【補足】使用量が未観測なら推測値を出さず「まだ観測されていない」と正直に表示し、数値の表（dl）は出さないこと、
  // Escape で閉じること、ホバー待ちの途中でセッションが変わったら開かないことを確認する。
  it('shows honest unknown state with keyboard focus and drops it on Session change', async () => {
    const h = await mount({
      readOnly: true,
      withDetails: false,
      known: false,
      tokenCount: 0,
      contextWindow: 0,
    });
    await act(async () => h.trigger.focus());
    expect(h.card?.textContent).toContain('has not been observed');
    expect(h.card!.querySelector('dl')).toBeNull();
    key(h.card!, 'Escape');
    expect(h.card).toBeNull();
    pointer(h.trigger, 'pointermove');
    await h.switchSession();
    await advance(350);
    expect(h.card).toBeNull();
  });

  // 【補足】ホバーで開く場合の基本動作を確認する:
  // 1. マウス移動から 299ms では開かず、300ms で dialog として開く（残り 40,000 トークンを表示）
  // 2. 開いてもフォーカスは下書き入力欄のまま（入力中の作業を邪魔しない）
  // 3. リングからカードへポインターを移す間（150ms 未満）は閉じない
  // 4. 開いただけでは何の操作も実行されず、圧縮ボタンを押したときだけ compress が呼ばれ、クリックは祖先へ伝播しない
  it('keeps an interactive hover open across the gap without stealing draft focus or issuing actions', async () => {
    const h = await mount();
    expect(h.triggerRef.current).toBe(h.host.querySelector('button'));
    pointer(h.trigger, 'pointermove');
    await advance(299);
    expect(h.card).toBeNull();
    await advance(1);
    expect(h.card?.getAttribute('role')).toBe('dialog');
    expect(h.card?.textContent).toContain('Remaining40,000 tokens');
    expect(h.card?.querySelector('[role="status"], [role="alert"]')).toBeNull();
    expect(document.activeElement).toBe(h.draft);
    pointer(h.trigger, 'pointerout', document.body);
    await advance(100);
    pointer(h.card!, 'pointerover', document.body);
    await advance(200);
    expect(h.card).not.toBeNull();
    expect(h.snapshot).not.toHaveBeenCalled();
    expect(h.details).not.toHaveBeenCalled();
    expect(h.compress).not.toHaveBeenCalled();
    const button = Array.from(h.card!.querySelectorAll('button')).find(
      (b) => b.textContent === 'Compress context',
    )!;
    await act(async () => button.click());
    expect(h.compress).toHaveBeenCalledOnce();
    expect(h.ancestorClick).not.toHaveBeenCalled();
    expect(h.snapshot).not.toHaveBeenCalled();
    expect(h.draft.value).toBe('Keep this draft');
    expect(document.activeElement).toBe(h.draft);
  });

  // 【補足】pointerover だけ（要素がポインターの下に来ただけ）やタッチの移動では開かず、マウスの移動でのみ開くこと、
  // ポインターが離れたら 150ms 後に閉じることを確認する。
  it('opens only after a mouse movement and dismisses when the pointer leaves', async () => {
    const h = await mount();
    pointer(h.trigger, 'pointerover');
    await advance(350);
    expect(h.card).toBeNull();
    pointer(h.trigger, 'pointermove', null, 'touch');
    await advance(350);
    expect(h.card).toBeNull();
    pointer(h.trigger, 'pointermove');
    await advance(300);
    expect(h.card).not.toBeNull();
    pointer(h.trigger, 'pointerout', document.body);
    await advance(151);
    expect(h.card).toBeNull();
    expect(document.activeElement).toBe(h.draft);
  });

  // 【補足】ポインターのクリックでリングにフォーカスが当たったときはカードを一瞬表示しない（ちらつき防止）こと、
  // その後キーボード等でフォーカスし直した場合は開くことを確認する。
  it('does not flash the card when a pointer click focuses the ring', async () => {
    const h = await mount();
    pointer(h.trigger, 'pointerdown');
    await act(async () => h.trigger.focus());
    expect(h.card).toBeNull();
    await act(async () => h.trigger.click());
    expect(h.snapshot).toHaveBeenCalledOnce();
    expect(h.card).toBeNull();
    await act(async () => h.draft.focus());
    await act(async () => h.trigger.focus());
    expect(h.card).not.toBeNull();
  });

  // 【補足】移動を続けても開くまでの期限は最初の移動から 300ms のまま（移動のたびに延長しない）こと、
  // 閉じる待ちの間にリングへ戻れば閉じるのをキャンセルすることを確認する。
  it('keeps the original hover deadline through movement and cancels closing on returning to the ring', async () => {
    const h = await mount();
    pointer(h.trigger, 'pointermove');
    await advance(200);
    pointer(h.trigger, 'pointermove');
    await advance(100);
    expect(h.card).not.toBeNull();
    pointer(h.trigger, 'pointerout', document.body);
    await advance(100);
    pointer(h.trigger, 'pointermove');
    await advance(100);
    expect(h.card).not.toBeNull();
    expect(document.activeElement).toBe(h.draft);
  });

  // 【補足】何度か移動した後にリングから離れたら、保留中の「開く」予約がすべて取り消されることを確認する。
  it('cancels every pending hover after repeated movement leaves the ring', async () => {
    const h = await mount();
    pointer(h.trigger, 'pointermove');
    await advance(100);
    pointer(h.trigger, 'pointermove');
    pointer(h.trigger, 'pointerout', document.body);
    await advance(350);
    expect(h.card).toBeNull();
  });

  // 【補足】リング → カード → 会話本文へとポインターを動かすと閉じ、フォーカスは下書きのままであることを確認する。
  it('closes after moving from ring to card to transcript with focus still in the draft', async () => {
    const h = await mount();
    pointer(h.trigger, 'pointermove');
    await advance(300);
    pointer(h.trigger, 'pointerout', document.body);
    pointer(h.card!, 'pointerover', document.body);
    await advance(200);
    expect(h.card).not.toBeNull();
    pointer(h.card!, 'pointerout', document.body);
    await advance(151);
    expect(h.card).toBeNull();
    expect(document.activeElement).toBe(h.draft);
  });

  // 【補足】ホバー待ちの途中でボタンを押したら、開く予約を取り消すことを確認する。
  it('cancels a pending hover on press before focus or click', async () => {
    const h = await mount();
    pointer(h.trigger, 'pointermove');
    await advance(100);
    pointer(h.trigger, 'pointerdown');
    await advance(250);
    expect(h.card).toBeNull();
    expect(h.snapshot).not.toHaveBeenCalled();
  });

  // 【補足】ボタンを押したままの移動（ドラッグ。リング上またはリング外で押し始め）では開かず、
  // 押下が終わった後の通常の移動では開くことを確認する。
  it.each(['ring', 'outside'])(
    'does not open during a moving press started on the %s',
    async (origin) => {
      const h = await mount();
      if (origin === 'ring') pointer(h.trigger, 'pointerdown');
      pointer(h.trigger, 'pointermove', null, 'mouse', 1);
      await advance(350);
      expect(h.card).toBeNull();
      if (origin === 'ring') pointer(h.trigger, 'pointercancel');
      pointer(h.trigger, 'pointermove');
      await advance(300);
      expect(h.card).not.toBeNull();
    },
  );

  // 【補足】ポインター操作がキャンセルまたはクリックで終わった後なら、フォーカスでの開きが再び有効になることを確認する。
  it.each(['cancel', 'click'])(
    'allows focus opening after a pointer gesture ends by %s without focus',
    async (ending) => {
      const h = await mount();
      pointer(h.trigger, 'pointerdown');
      if (ending === 'cancel') pointer(h.trigger, 'pointercancel');
      else await act(async () => h.trigger.click());
      await act(async () => h.trigger.focus());
      expect(h.card).not.toBeNull();
    },
  );

  // 【補足】押下でフォーカスした後、クリックせずにフォーカスが外れた場合も、次のキーボードフォーカスで開くことを確認する。
  it('allows keyboard focus opening after a press loses focus without clicking', async () => {
    const h = await mount();
    pointer(h.trigger, 'pointerdown');
    await act(async () => h.trigger.focus());
    await act(async () => h.draft.focus());
    await act(async () => h.trigger.focus());
    expect(h.card).not.toBeNull();
    expect(h.snapshot).not.toHaveBeenCalled();
  });

  // 【補足】リング上での Shift+Tab はブラウザ既定のフォーカス移動に任せ、コンポーネントが横取りしないことを確認する。
  it('retains native reverse Tab from the ring', async () => {
    const h = await mount();
    await act(async () => h.trigger.focus());
    expect(key(h.trigger, 'Tab', true).defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(h.trigger);
  });

  // 【補足】圧縮が使えない（canCompress: false）ときは、キーボードで入るとその無効ボタンを飛ばして「詳細を見る」に移ることを確認する。
  it.each(['ArrowDown', 'Tab'])(
    'skips unavailable compression and enters details with %s',
    async (entry) => {
      const h = await mount();
      await h.update({ canCompress: false });
      await act(async () => h.trigger.focus());
      expect(key(h.trigger, entry).defaultPrevented).toBe(true);
      expect(document.activeElement?.textContent).toBe('View details');
    },
  );

  // 【補足】圧縮を開始して圧縮ボタンが無効になった後も、カード内の Tab / Shift+Tab がカード外へ抜けず、
  // 唯一有効な「詳細を見る」にフォーカスが移ることを、通常 DOM と Shadow DOM の両方で確認する。
  // Shadow DOM 内のフォーカス要素は document.activeElement ではなく shadowRoot.activeElement で取得する必要がある。
  it.each([false, true])(
    'keeps both Tab directions in the card after starting compression (shadow: %s)',
    async (shadowPortal) => {
      const h = await mount({ shadowPortal });
      await act(async () => h.trigger.focus());
      key(h.trigger, 'ArrowDown');
      await act(async () => h.card!.querySelector('button')!.click());
      await h.update({ canCompress: false, compressing: true });
      for (const shift of [true, false]) {
        await act(async () => h.card!.focus());
        expect(key(h.card!, 'Tab', shift).defaultPrevented).toBe(true);
        const active = shadowPortal
          ? (h.portalRoot as ShadowRoot).activeElement
          : document.activeElement;
        expect(active?.textContent).toBe('View details');
      }
    },
  );

  // 【補足】Escape で閉じた後でも ArrowDown でカードを開いて中のボタンに入れること、
  // その後の通常のホバーではフォーカスを下書きから奪わないことを確認する。
  it('enters actions from a closed card once, then preserves draft focus on later hover', async () => {
    const h = await mount();
    await act(async () => h.trigger.focus());
    key(h.trigger, 'Escape');
    await advance(200);
    expect(h.card).toBeNull();
    key(h.trigger, 'ArrowDown');
    await advance(1);
    expect(document.activeElement?.textContent).toBe('Compress context');
    key(document.activeElement!, 'Escape');
    await advance(200);
    expect(h.card).toBeNull();
    await act(async () => h.draft.focus());
    pointer(h.trigger, 'pointermove');
    await advance(300);
    expect(h.card).not.toBeNull();
    expect(document.activeElement).toBe(h.draft);
  });

  // 【補足】ユーザーがまだ見ていない圧縮失敗の結果は、リングを素通りする操作やリングのクリックで消さず、
  // 次に開いたときに表示する（失敗を見逃させない）ことを確認する。
  it.each(['pass-by', 'snapshot click'])(
    'preserves an unseen compression failure after a closed-ring %s',
    async (gesture) => {
      const h = await mount();
      await h.update({ result: { kind: 'failed' } });
      if (gesture === 'pass-by') {
        pointer(h.trigger, 'pointermove');
        await advance(100);
        pointer(h.trigger, 'pointerout', document.body);
        await advance(151);
      } else {
        await act(async () => h.trigger.click());
      }
      expect(h.card).toBeNull();
      await act(async () => h.trigger.focus());
      expect(h.card!.querySelector('[role="alert"]')?.textContent).toBe(
        'Compression failed. You can try again.',
      );
    },
  );

  // 【補足】セッションが変わってコンポーネントが作り直されたとき、前のセッションの結果メッセージを再表示しないこと、
  // 新しく届いた結果は表示することを確認する。
  it('does not replay settled feedback when its owner remounts', async () => {
    const h = await mount();
    await h.update({ result: { kind: 'failed' } });
    await h.switchSession();
    await act(async () => h.trigger.focus());
    expect(h.card!.querySelector('[role="alert"]')).toBeNull();
    await h.update({ result: { kind: 'failed' } });
    expect(h.card!.querySelector('[role="alert"]')?.textContent).toBe(
      'Compression failed. You can try again.',
    );
  });

  // 【補足】ホバーだけで開いたカードを Escape で閉じても、フォーカスは入力欄に残る（リングへ移さない）ことを確認する。
  it('preserves editor focus when Escape dismisses a pointer-only hover', async () => {
    const h = await mount();
    pointer(h.trigger, 'pointermove');
    await advance(300);
    expect(h.card).not.toBeNull();
    key(h.draft, 'Escape');
    await advance(1);
    expect(h.card).toBeNull();
    expect(document.activeElement).toBe(h.draft);
  });

  // 【補足】ホバーで開いた後にリングへフォーカスが移っても閉じず、ArrowDown でボタンに入れることを確認する。
  it('keeps the hover open when focus moves to its ring, then enters actions', async () => {
    const h = await mount();
    pointer(h.trigger, 'pointermove');
    await advance(300);
    await act(async () => h.trigger.focus());
    expect(h.card).not.toBeNull();
    key(h.trigger, 'ArrowDown');
    expect(document.activeElement?.textContent).toBe('Compress context');
  });

  // 【補足】カード内の Shift+Tab がホスト側（window）のキーボードショートカット（モード切替など）に届かないことを確認する。
  it('keeps Shift+Tab inside the card from reaching host mode shortcuts', async () => {
    const h = await mount();
    await act(async () => h.trigger.focus());
    const details = h.card!.querySelectorAll('button')[1];
    await act(async () => details.focus());
    const hostShortcut = vi.fn();
    window.addEventListener('keydown', hostShortcut);
    try {
      act(() =>
        details.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Tab',
            shiftKey: true,
            bubbles: true,
            cancelable: true,
          }),
        ),
      );
      expect(hostShortcut).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('keydown', hostShortcut);
    }
  });

  // 【補足】有効なボタンが 1 つも無いカードでは ArrowDown / Tab を消費せず（既定動作のまま）、フォーカスもリングに留まることを確認する。
  it.each(['ArrowDown', 'Tab'])(
    'does not consume %s when the card has no enabled action',
    async (entry) => {
      const h = await mount({ withDetails: false });
      await h.update({ canCompress: false });
      await act(async () => h.trigger.focus());
      expect(key(h.trigger, entry).defaultPrevented).toBe(false);
      expect(document.activeElement).toBe(h.trigger);
    },
  );

  // 【補足】カード内のボタンでの Enter / スペース / 矢印キーはホスト側のショートカットに渡さない一方、
  // preventDefault もしないので、ボタン本来の動作（Enter / スペースでのクリック）は保たれることを確認する。
  it.each(['Enter', ' ', 'ArrowUp', 'ArrowDown'])(
    'owns %s inside the card without cancelling native button behavior',
    async (entry) => {
      const h = await mount();
      await act(async () => h.trigger.focus());
      key(h.trigger, 'ArrowDown');
      const hostShortcut = vi.fn((event: Event) => event.preventDefault());
      window.addEventListener('keydown', hostShortcut);
      try {
        expect(key(document.activeElement!, entry).defaultPrevented).toBe(
          false,
        );
        expect(hostShortcut).not.toHaveBeenCalled();
      } finally {
        window.removeEventListener('keydown', hostShortcut);
      }
    },
  );

  // 【補足】ARIA 属性（aria-haspopup / aria-expanded / aria-controls）が開閉に応じて正しく変わること、
  // キーで入った後はポインターが離れても閉じないこと、Escape で閉じてリングにフォーカスを戻し、勝手に再オープンしないことを確認する。
  it.each(['ArrowDown', 'Tab'])(
    'enters actions with %s and restores focus on Escape without reopening',
    async (entry) => {
      const h = await mount();
      expect(h.trigger.getAttribute('aria-haspopup')).toBe('dialog');
      expect(h.trigger.getAttribute('aria-expanded')).toBe('false');
      await act(async () => h.trigger.focus());
      expect(h.trigger.getAttribute('aria-expanded')).toBe('true');
      expect(h.card).not.toBeNull();
      expect(h.trigger.getAttribute('aria-controls')).toBe(h.card!.id);
      expect(document.activeElement).toBe(h.trigger);
      key(h.trigger, entry);
      expect(document.activeElement?.textContent).toBe('Compress context');
      pointer(h.card!, 'pointerout', document.body);
      await advance(200);
      expect(h.card).not.toBeNull();
      key(document.activeElement!, 'Escape');
      await advance(1);
      expect(h.card).toBeNull();
      expect(h.trigger.getAttribute('aria-expanded')).toBe('false');
      expect(document.activeElement).toBe(h.trigger);
      await advance(350);
      expect(h.card).toBeNull();
    },
  );

  // 【補足】Escape 後のフォーカス復元処理が走る前にユーザーが入力欄へ移動していたら、そのフォーカスを奪い返さないことを確認する。
  it('preserves focus moved to the editor before Escape restoration runs', async () => {
    const h = await mount();
    await act(async () => h.trigger.focus());
    key(h.trigger, 'ArrowDown');
    key(document.activeElement!, 'Escape');
    act(() => h.draft.focus());
    await advance(1);
    expect(h.card).toBeNull();
    expect(document.activeElement).toBe(h.draft);
  });

  // 【補足】Shadow DOM 内のカードでキーボード操作中、Escape ならリングへ戻り、ポインターが離れただけなら
  // 閉じずにフォーカスを保つことを確認する。
  it.each(['Escape', 'pointer leave'])(
    'preserves keyboard focus with a shadow portal on %s',
    async (event) => {
      const h = await mount({ shadowPortal: true });
      await act(async () => h.trigger.focus());
      key(h.trigger, 'ArrowDown');
      const firstAction = h.card!.querySelector('button')!;
      expect((h.portalRoot as ShadowRoot).activeElement).toBe(firstAction);
      if (event === 'Escape') key(firstAction, 'Escape');
      else pointer(h.card!, 'pointerout', document.body);
      await advance(200);
      if (event === 'Escape') {
        expect(h.card).toBeNull();
        expect(document.activeElement).toBe(h.trigger);
      } else {
        expect(h.card).not.toBeNull();
        expect((h.portalRoot as ShadowRoot).activeElement).toBe(firstAction);
      }
    },
  );

  // 【補足】Shadow DOM 内でも、最後のボタンで Tab → 最初へ、最初のボタンで Shift+Tab → 最後へとループすることを確認する（フォーカストラップ）。
  it('loops both Tab boundaries inside a shadow portal', async () => {
    const h = await mount({ shadowPortal: true });
    await act(async () => h.trigger.focus());
    key(h.trigger, 'ArrowDown');
    const [first, last] = h.card!.querySelectorAll('button');
    await act(async () => last.focus());
    expect(key(last, 'Tab').defaultPrevented).toBe(true);
    expect((h.portalRoot as ShadowRoot).activeElement).toBe(first);
    act(() =>
      first.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Tab',
          shiftKey: true,
          bubbles: true,
          composed: true,
          cancelable: true,
        }),
      ),
    );
    expect((h.portalRoot as ShadowRoot).activeElement).toBe(last);
  });

  // 【補足】唯一の有効ボタン（圧縮）を押して無効になり、カード自体にフォーカスがある状態で Tab を押すと、
  // 行き場が無いのでカードを閉じてリングへフォーカスを戻すことを確認する。
  it('dismisses with Tab when a focused card loses its only enabled action', async () => {
    const h = await mount({ withDetails: false });
    await act(async () => h.trigger.focus());
    key(h.trigger, 'ArrowDown');
    await act(async () => h.card!.querySelector('button')!.click());
    expect(document.activeElement).toBe(h.card);
    await h.update({ canCompress: false, compressing: true });
    key(h.card!, 'Tab');
    await advance(350);
    expect(h.card).toBeNull();
    expect(document.activeElement).toBe(h.trigger);
  });

  // 【補足】「詳細を見る」は onOpenDetails だけを呼んでカードを閉じ、リングのクリック処理（snapshot）は呼ばないこと、
  // リング自体のクリックは snapshot だけを呼ぶこと（2 つの操作が混ざらないこと）を確認する。
  it('opens details independently of the ring snapshot action', async () => {
    const h = await mount();
    await act(async () => h.trigger.focus());
    const button = Array.from(h.card!.querySelectorAll('button')).find(
      (b) => b.textContent === 'View details',
    )!;
    key(h.trigger, 'ArrowDown');
    await act(async () => button.focus());
    await act(async () => button.click());
    await advance(350);
    expect(h.details).toHaveBeenCalledOnce();
    expect(h.snapshot).not.toHaveBeenCalled();
    expect(h.card).toBeNull();
    expect(document.activeElement).toBe(h.trigger);
    expect(h.ancestorClick).not.toHaveBeenCalled();
    key(h.trigger, 'ArrowDown');
    expect(h.card).not.toBeNull();
    await act(async () => h.trigger.click());
    expect(h.card).toBeNull();
    expect(h.snapshot).toHaveBeenCalledOnce();
    expect(h.details).toHaveBeenCalledOnce();
  });

  // 【補足】「詳細を見る」で閉じた後のフォーカス復元中に新しいホバーが始まっても、その 300ms の開く遅延が保たれることを確認する。
  it('preserves a new hover delay while details restores focus from the previous card', async () => {
    const h = await mount();
    await act(async () => h.trigger.focus());
    const details = h.card!.querySelectorAll('button')[1];
    await act(async () => details.focus());
    await act(async () => details.click());
    pointer(h.trigger, 'pointermove');
    await advance(1);
    expect(document.activeElement).toBe(h.trigger);
    await advance(299);
    expect(h.card).not.toBeNull();
  });

  // 【補足】圧縮状態は親（useContextUsageControls フック）から渡された値をそのまま表示に使うことを確認する:
  // 1. 実行中: ボタン無効、「Compressing…」を role="status" で表示、クリックしても compress は呼ばれない
  // 2. 中断（interrupted）+ 圧縮不可: 無効理由をツールチップ（title）で示し、再読み込みを促す
  // 3. 失敗（failed）+ 圧縮可: ボタン有効、エラーを role="alert" で表示
  it('uses the supplied pending and eligibility state, then shows the shared result', async () => {
    const h = await mount();
    await act(async () => h.trigger.focus());
    await h.update({ canCompress: false, compressing: true });
    const compress = h.card!.querySelector<HTMLButtonElement>('button')!;
    expect(compress.disabled).toBe(true);
    expect(compress.parentElement?.title).toBe('');
    expect(h.card!.querySelector('[role="status"]')?.textContent).toBe(
      'Compressing…',
    );
    await act(async () => compress.click());
    expect(h.compress).not.toHaveBeenCalled();
    await h.update({ compressing: false, result: { kind: 'interrupted' } });
    expect(compress.disabled).toBe(true);
    expect(compress.parentElement?.title).toBe(
      'Requires an idle, connected session with permission to compress context.',
    );
    expect(h.card!.querySelector('[role="status"]')?.textContent).toBe(
      'Connection changed during compression. Refresh to check current usage.',
    );
    await h.update({ canCompress: true, result: { kind: 'failed' } });
    expect(compress.disabled).toBe(false);
    expect(h.card!.querySelector('[role="alert"]')?.textContent).toBe(
      'Compression failed. You can try again.',
    );
  });

  // 【補足】使用量が分からない環境（Managed モードなど、デーモンの読み取り値が無い）で、圧縮完了と「不要（noop）」の
  // メッセージが適切に表示されることを確認する。
  it('reports Managed completion with unknown usage and a noop without daemon readings', async () => {
    const h = await mount({ known: false, withDetails: false });
    await act(async () => h.trigger.focus());
    await h.update({ result: { kind: 'compressed' } });
    expect(h.card!.querySelector('[role="status"]')?.textContent).toBe(
      'Compression completed. Context usage will be observed on the next turn.',
    );
    expect(h.card!.textContent).toContain(
      'Context usage has not been observed',
    );
    await h.update({ result: { kind: 'noop' } });
    expect(h.card!.querySelector('[role="status"]')?.textContent).toBe(
      'No compression needed.',
    );
  });

  // 【補足】確定した結果メッセージはカードを閉じたら消えるが、その後に始まって後から終わった操作（cancelled）の結果は
  // 閉じている間に届いても失われず、次に開いたときに表示されることを確認する。
  it('dismisses a settled result on close without losing an operation that finishes later', async () => {
    const h = await mount();
    await act(async () => h.trigger.focus());
    await h.update({ result: { kind: 'failed' } });
    expect(h.card!.querySelector('[role="alert"]')).not.toBeNull();
    key(h.trigger, 'Escape');
    await advance(1);
    key(h.trigger, 'ArrowDown');
    expect(h.card!.querySelector('[role="alert"]')).toBeNull();
    await h.update({
      canCompress: false,
      compressing: true,
      result: undefined,
    });
    key(document.activeElement!, 'Escape');
    await advance(1);
    await h.update({
      canCompress: true,
      compressing: false,
      result: { kind: 'cancelled' },
    });
    key(h.trigger, 'ArrowDown');
    expect(h.card!.querySelector('[role="status"]')?.textContent).toBe(
      'Cancellation requested. Refresh to check current usage.',
    );
  });

  // 【補足】フォーカスがカード外（下書き）へ移ると 150ms 後に閉じること、ホバー待ちの途中でセッションが変わったら開かないことを確認する。
  it('dismisses on focus leaving and discards a delayed hover when the session changes', async () => {
    const h = await mount();
    await act(async () => h.trigger.focus());
    await act(async () => h.draft.focus());
    await advance(151);
    expect(h.card).toBeNull();
    pointer(h.trigger, 'pointermove');
    await h.switchSession();
    await advance(350);
    expect(h.card).toBeNull();
  });
});
