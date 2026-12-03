// @vitest-environment jsdom
import * as React from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';

import { AlertDialogContent, AlertDialogOverlay } from './alert-dialog';
import { Button } from './button';
import { Checkbox } from './checkbox';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from './collapsible';
import { DialogContent, DialogOverlay } from './dialog';
import { DrawerContent, DrawerOverlay } from './drawer';
import { DropdownMenuSubTrigger, DropdownMenuTrigger } from './dropdown-menu';
import { Input } from './input';
import {
  Popover,
  PopoverAnchor,
  PopoverContent,
  PopoverTrigger,
} from './popover';
import { SelectTrigger } from './select';
import {
  ResizablePanelGroup,
  ResizablePanel,
  ResizableHandle,
} from './resizable';
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableFooter,
  TableHead,
  TableHeader,
  TableRow,
} from './table';
import { TabsList } from './tabs';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from './tooltip';

// 【補足】このファイルの役割: Web Shell の共通 UI 部品（components/ui/*、shadcn 由来）が
// React 18 でも ref を正しく受け取れるかを一括で検証する互換性テスト。
// 背景: React 19 では関数コンポーネントが ref を通常の props として受け取れるが、React 18 では
// React.forwardRef で包まないと ref が捨てられる。Web Shell は React 18/19 の両方をサポートするため
// （AGENTS.md の Web Shell 規約）、ref を受ける部品は forwardRef 必須で、その回帰テストがここにある。
// 1. it.each: 各部品が forwardRef で作られていることを、React 内部の型マーカー（$$typeof）で確認する。
// 2. 個別の it: 実際に描画し、ref が期待する DOM 要素（button/div/table）を指すことを確認する。

// 【補足】forwardRef で作られたコンポーネントオブジェクトが持つ $$typeof の値。
// Symbol.for はグローバルなシンボル登録簿から同名シンボルを取り出すので、React 内部と同一値になる。
const FORWARD_REF_TYPE = Symbol.for('react.forward_ref');

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

describe('React 18 ref compatibility', () => {
  it.each([
    ['AlertDialogContent', AlertDialogContent],
    ['AlertDialogOverlay', AlertDialogOverlay],
    ['Button', Button],
    ['Checkbox', Checkbox],
    ['Collapsible', Collapsible],
    ['CollapsibleContent', CollapsibleContent],
    ['CollapsibleTrigger', CollapsibleTrigger],
    ['DialogContent', DialogContent],
    ['DialogOverlay', DialogOverlay],
    ['DrawerContent', DrawerContent],
    ['DrawerOverlay', DrawerOverlay],
    ['Input', Input],
    ['PopoverAnchor', PopoverAnchor],
    ['PopoverContent', PopoverContent],
    ['PopoverTrigger', PopoverTrigger],
    ['DropdownMenuTrigger', DropdownMenuTrigger],
    ['DropdownMenuSubTrigger', DropdownMenuSubTrigger],
    ['SelectTrigger', SelectTrigger],
    ['ResizablePanelGroup', ResizablePanelGroup],
    ['ResizablePanel', ResizablePanel],
    ['ResizableHandle', ResizableHandle],
    ['Table', Table],
    ['TableHeader', TableHeader],
    ['TableBody', TableBody],
    ['TableFooter', TableFooter],
    ['TableRow', TableRow],
    ['TableHead', TableHead],
    ['TableCell', TableCell],
    ['TableCaption', TableCaption],
    ['TabsList', TabsList],
    ['TooltipTrigger', TooltipTrigger],
    ['TooltipContent', TooltipContent],
  ])('%s forwards refs', (_name, Component) => {
    expect(Component).toHaveProperty('$$typeof', FORWARD_REF_TYPE);
  });

  // 【補足】以降は実描画テスト。描画用 div を作り、act() 内で render → ref 検証 → unmount → 片付け。
  it('forwards a Button ref to its DOM element', () => {
    const ref = React.createRef<HTMLButtonElement>();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => root.render(<Button ref={ref}>Button</Button>));
    expect(ref.current).toBeInstanceOf(HTMLButtonElement);

    act(() => root.unmount());
    container.remove();
  });

  it('forwards a Checkbox ref to its DOM element', () => {
    const ref = React.createRef<HTMLButtonElement>();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => root.render(<Checkbox ref={ref} />));
    expect(ref.current).toBeInstanceOf(HTMLButtonElement);

    act(() => root.unmount());
    container.remove();
  });

  it('forwards Collapsible, trigger, and content refs to their DOM elements', () => {
    const rootRef = React.createRef<HTMLDivElement>();
    const triggerRef = React.createRef<HTMLButtonElement>();
    const contentRef = React.createRef<HTMLDivElement>();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    // Content only mounts while open, so pin the open state explicitly.
    // 中身（Content）は開いている間しかマウントされないため、open で開いた状態に固定する。
    act(() =>
      root.render(
        <Collapsible ref={rootRef} open>
          <CollapsibleTrigger ref={triggerRef}>Toggle</CollapsibleTrigger>
          <CollapsibleContent ref={contentRef}>Content</CollapsibleContent>
        </Collapsible>,
      ),
    );
    expect(rootRef.current).toBeInstanceOf(HTMLDivElement);
    expect(triggerRef.current).toBeInstanceOf(HTMLButtonElement);
    expect(contentRef.current).toBeInstanceOf(HTMLDivElement);
    expect(contentRef.current?.textContent).toBe('Content');

    act(() => root.unmount());
    container.remove();
  });

  it('forwards a Table ref to its DOM element', () => {
    const ref = React.createRef<HTMLTableElement>();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => root.render(<Table ref={ref} />));
    expect(ref.current).toBeInstanceOf(HTMLTableElement);

    act(() => root.unmount());
    container.remove();
  });

  // 【補足】asChild は「自分の要素を描画せず、子要素（ここでは <button>）に props と ref を合成する」
  // Radix の仕組み。その経路でも ref が子の button に届くことを確認する。
  it('forwards an asChild TooltipTrigger ref to its DOM element', () => {
    const ref = React.createRef<HTMLButtonElement>();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() =>
      root.render(
        <TooltipProvider>
          <Tooltip>
            <TooltipTrigger ref={ref} asChild>
              <button type="button">Trigger</button>
            </TooltipTrigger>
          </Tooltip>
        </TooltipProvider>,
      ),
    );
    expect(ref.current).toBeInstanceOf(HTMLButtonElement);

    act(() => root.unmount());
    container.remove();
  });

  // 【補足】TooltipContent の variant（未指定 / 'black'）ごとの検証:
  // - ref が div に届く
  // - variant が DOM 属性として漏れていない（独自 props を DOM に渡すと React 警告になる）
  // - 'black' のときだけ黒背景用クラスが付く
  // - 吹き出しの矢印（tooltip-arrow）が 2 本の path で描かれる（【推測】塗りと枠線）
  it.each([undefined, 'black'] as const)(
    'forwards a TooltipContent ref with variant=%s',
    (variant) => {
      const ref = React.createRef<HTMLDivElement>();
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);

      act(() =>
        root.render(
          <TooltipProvider>
            <Tooltip open>
              <TooltipTrigger>Trigger</TooltipTrigger>
              <TooltipContent ref={ref} variant={variant}>
                Content
              </TooltipContent>
            </Tooltip>
          </TooltipProvider>,
        ),
      );
      expect(ref.current).toBeInstanceOf(HTMLDivElement);
      expect(ref.current?.hasAttribute('variant')).toBe(false);
      expect(ref.current?.classList.contains('[--popover:#000]')).toBe(
        variant === 'black',
      );
      expect(ref.current?.classList.contains('ring-border')).toBe(
        variant === 'black',
      );
      expect(
        ref.current?.querySelectorAll('[data-slot="tooltip-arrow"] path'),
      ).toHaveLength(2);

      act(() => root.unmount());
      container.remove();
    },
  );

  // 【補足】PopoverAnchor（asChild で Button に合成）と、ポータル（portal: 親 DOM の外、body 直下などへ
  // 描画する仕組み）経由で描画される PopoverContent の両方に ref が届くことを確認する。
  // あわせて showArrow 指定時の矢印 SVG（path 2 本・CSS 変数によるオフセット）の描画も検証している。
  // React.ComponentRef<typeof X> は「コンポーネント X が ref で公開する要素の型」を取り出す型ユーティリティ。
  it('forwards slotted PopoverAnchor and portaled content refs to their DOM elements', () => {
    const anchorRef =
      React.createRef<React.ComponentRef<typeof PopoverAnchor>>();
    const contentRef = React.createRef<HTMLDivElement>();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    act(() =>
      root.render(
        <Popover open>
          <PopoverAnchor asChild ref={anchorRef}>
            <Button>Context ring</Button>
          </PopoverAnchor>
          <PopoverContent ref={contentRef} showArrow>
            Content
          </PopoverContent>
        </Popover>,
      ),
    );
    expect(anchorRef.current).toBe(container.querySelector('button'));
    expect(contentRef.current).toBe(
      document.body.querySelector('[data-slot="popover-content"]'),
    );
    expect(contentRef.current).toBeInstanceOf(HTMLDivElement);
    const arrow = contentRef.current!.querySelector('svg')!;
    expect(arrow.querySelectorAll('path')).toHaveLength(2);
    expect(arrow.style.transform).toBe(
      'translateY(var(--floating-arrow-offset))',
    );
    expect(contentRef.current!.className).toContain(
      '[--floating-arrow-offset:-1px]',
    );
    act(() => root.unmount());
    container.remove();
  });
});
