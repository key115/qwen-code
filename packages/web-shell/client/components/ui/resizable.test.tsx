// @vitest-environment jsdom
import { act, createRef, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { Slot } from 'radix-ui';
import { expect, it, vi } from 'vitest';
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from './resizable';

// 【補足】このファイルの役割: ./resizable.tsx（ペイン幅をドラッグで変えられる分割レイアウト部品）が
// ref を正しく DOM 要素へ転送（forwardRef）するかの回帰テスト。
// AGENTS.md の Web Shell 規約で「ref を受け取るラッパーは React 18 でも動くよう forwardRef で
// DOM まで ref を渡し、回帰テストを置く」と定められており、その要件を担保する。
// Slot.Root（Radix の asChild 用部品）経由で区切り線（separator）に ref を付けるケースも含む。

// 【補足】検証内容:
// 1. StrictMode（開発時に描画を二重実行して副作用の問題を炙り出すモード）で描画しても、
//    グループ・パネル・区切り線の各 ref が実際の DOM 要素（data-group / data-panel /
//    role="separator"）を指すこと。
// 2. アンマウント後は全 ref が null に戻ること（ref の付け外しが正しく行われること）。
it('forwards group, panel and slotted separator refs to DOM elements', async () => {
  // 【補足】IS_REACT_ACT_ENVIRONMENT=true は「act() 内でテストしている」と React に伝え、警告を抑える。
  // jsdom には ResizeObserver が無いため、何もしないダミーで差し替える（パネル部品が内部で使用する）。
  // vi.stubGlobal で置き換えたものは finally の vi.unstubAllGlobals() で元に戻す。
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const groupRef = createRef<HTMLDivElement>();
  const panelRef = createRef<HTMLDivElement>();
  const handleRef = createRef<HTMLDivElement>();
  try {
    await act(async () =>
      root.render(
        <StrictMode>
          <ResizablePanelGroup ref={groupRef}>
            <ResizablePanel ref={panelRef}>Preview</ResizablePanel>
            <Slot.Root ref={handleRef}>
              <ResizableHandle aria-label="Resize panes" />
            </Slot.Root>
            <ResizablePanel>Tree</ResizablePanel>
          </ResizablePanelGroup>
        </StrictMode>,
      ),
    );
    expect(groupRef.current).toBe(container.querySelector('[data-group]'));
    expect(panelRef.current).toBe(container.querySelector('[data-panel]'));
    expect(handleRef.current).toBe(
      container.querySelector('[role="separator"]'),
    );
    expect(handleRef.current).toBeInstanceOf(HTMLDivElement);
    act(() => root.unmount());
    expect(groupRef.current).toBeNull();
    expect(panelRef.current).toBeNull();
    expect(handleRef.current).toBeNull();
  } finally {
    // 【補足】途中の expect が失敗してもアンマウント・DOM 片付け・グローバル復元を必ず行い、
    // 他のテストへ状態が漏れないようにする。
    if (container.hasChildNodes()) act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
