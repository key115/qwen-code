'use client';

// 【補足】このファイルの役割: 開閉可能な領域（折りたたみ。クリックで詳細を表示/非表示）の UI 部品群。
// Radix UI の Collapsible プリミティブを、data-slot 属性を付けて forwardRef で包んだだけの薄いラッパー（スタイルは無し）。
// 'use client' は React Server Components 環境向けに「クライアント側で動くコンポーネント」を示すディレクティブ
// （shadcn/ui 生成コードの名残【推測】。Web Shell は Vite 等の SPA 構成のため実質的な効果は無い）。
// Collapsible（ルート、open 状態を管理）/ CollapsibleTrigger（開閉ボタン）/ CollapsibleContent（開閉される中身）。
// ComponentPropsWithoutRef は ref を除いた props 型で、forwardRef 側で ref を別途型付けするために使う。

import { forwardRef } from 'react';
import type { ComponentPropsWithoutRef } from 'react';
import { Collapsible as CollapsiblePrimitive } from 'radix-ui';

const Collapsible = forwardRef<
  HTMLDivElement,
  ComponentPropsWithoutRef<typeof CollapsiblePrimitive.Root>
>(function Collapsible(props, ref) {
  return (
    <CollapsiblePrimitive.Root ref={ref} data-slot="collapsible" {...props} />
  );
});

const CollapsibleTrigger = forwardRef<
  HTMLButtonElement,
  ComponentPropsWithoutRef<typeof CollapsiblePrimitive.Trigger>
>(function CollapsibleTrigger(props, ref) {
  return (
    <CollapsiblePrimitive.Trigger
      ref={ref}
      data-slot="collapsible-trigger"
      {...props}
    />
  );
});

const CollapsibleContent = forwardRef<
  HTMLDivElement,
  ComponentPropsWithoutRef<typeof CollapsiblePrimitive.Content>
>(function CollapsibleContent(props, ref) {
  return (
    <CollapsiblePrimitive.Content
      ref={ref}
      data-slot="collapsible-content"
      {...props}
    />
  );
});

export { Collapsible, CollapsibleTrigger, CollapsibleContent };
