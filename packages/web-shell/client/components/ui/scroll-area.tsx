'use client';

// 【補足】このファイルの役割: OS 標準のスクロールバーの代わりに、テーマに合わせた細いカスタムスクロールバーを
// 表示するスクロール領域（shadcn/ui ベース、Radix UI の ScrollArea を使用）。
// 構造: Root（外枠）> Viewport（実際にスクロールする領域、children を入れる）+ ScrollBar（縦）+ Corner（縦横の交点）。
// 横スクロールが必要な場合は、利用側で <ScrollBar orientation="horizontal" /> を children に追加する想定。
// 'use client' は React Server Components 向けディレクティブ（shadcn 生成コードの名残【推測】）。

import type * as React from 'react';
import { ScrollArea as ScrollAreaPrimitive } from 'radix-ui';

import { cn } from '@/lib/utils';

function ScrollArea({
  className,
  children,
  ...props
}: React.ComponentProps<typeof ScrollAreaPrimitive.Root>) {
  return (
    <ScrollAreaPrimitive.Root
      data-slot="scroll-area"
      className={cn('relative', className)}
      {...props}
    >
      <ScrollAreaPrimitive.Viewport
        data-slot="scroll-area-viewport"
        className="size-full rounded-[inherit] transition-[color,box-shadow] outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-1"
      >
        {children}
      </ScrollAreaPrimitive.Viewport>
      <ScrollBar />
      <ScrollAreaPrimitive.Corner />
    </ScrollAreaPrimitive.Root>
  );
}

// 【補足】スクロールバー本体。orientation に応じて縦（幅 2.5 = 10px）/ 横（高さ 10px）のレイアウトを切り替える。
// Thumb（つまみ）は丸い border 色のバー。touch-none でタッチ操作時のブラウザ既定スクロールと競合しないようにする。
function ScrollBar({
  className,
  orientation = 'vertical',
  ...props
}: React.ComponentProps<typeof ScrollAreaPrimitive.ScrollAreaScrollbar>) {
  return (
    <ScrollAreaPrimitive.ScrollAreaScrollbar
      data-slot="scroll-area-scrollbar"
      data-orientation={orientation}
      orientation={orientation}
      className={cn(
        'flex touch-none p-px transition-colors select-none data-horizontal:h-2.5 data-horizontal:flex-col data-horizontal:border-t data-horizontal:border-t-transparent data-vertical:h-full data-vertical:w-2.5 data-vertical:border-l data-vertical:border-l-transparent',
        className,
      )}
      {...props}
    >
      <ScrollAreaPrimitive.ScrollAreaThumb
        data-slot="scroll-area-thumb"
        className="relative flex-1 rounded-full bg-border"
      />
    </ScrollAreaPrimitive.ScrollAreaScrollbar>
  );
}

export { ScrollArea, ScrollBar };
