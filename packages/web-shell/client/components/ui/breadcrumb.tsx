// 【補足】このファイルの役割: パンくずリスト（breadcrumb。「ホーム > フォルダ > ファイル」のような階層ナビゲーション）の
// UI 部品群（shadcn/ui ベース）。nav > ol > li のセマンティックな構造と ARIA 属性でアクセシビリティを確保する。
// 構成: Breadcrumb（nav）/ BreadcrumbList（ol）/ BreadcrumbItem（li）/ BreadcrumbLink（a）/
// BreadcrumbPage（現在ページ）/ BreadcrumbSeparator（区切り記号）/ BreadcrumbEllipsis（省略記号）。
import type * as React from 'react';
import { Slot } from 'radix-ui';

import { cn } from '@/lib/utils';
import { ChevronRightIcon, MoreHorizontalIcon } from 'lucide-react';

function Breadcrumb({ className, ...props }: React.ComponentProps<'nav'>) {
  return (
    <nav
      aria-label="breadcrumb"
      data-slot="breadcrumb"
      className={cn(className)}
      {...props}
    />
  );
}

function BreadcrumbList({ className, ...props }: React.ComponentProps<'ol'>) {
  return (
    <ol
      data-slot="breadcrumb-list"
      className={cn(
        'flex flex-wrap items-center gap-1.5 text-sm wrap-break-word text-muted-foreground',
        className,
      )}
      {...props}
    />
  );
}

function BreadcrumbItem({ className, ...props }: React.ComponentProps<'li'>) {
  return (
    <li
      data-slot="breadcrumb-item"
      className={cn('inline-flex items-center gap-1', className)}
      {...props}
    />
  );
}

// 【補足】asChild を指定すると <a> の代わりに子要素（例: ルーター用の Link コンポーネント）へ props をマージする。
function BreadcrumbLink({
  asChild,
  className,
  ...props
}: React.ComponentProps<'a'> & {
  asChild?: boolean;
}) {
  const Comp = asChild ? Slot.Root : 'a';

  return (
    <Comp
      data-slot="breadcrumb-link"
      className={cn('transition-colors hover:text-foreground', className)}
      {...props}
    />
  );
}

// 【補足】現在ページを表す要素。リンクではないが aria-current="page" と aria-disabled で
// 「現在地であり押せない」ことを支援技術に伝える。
function BreadcrumbPage({ className, ...props }: React.ComponentProps<'span'>) {
  return (
    <span
      data-slot="breadcrumb-page"
      role="link"
      aria-disabled="true"
      aria-current="page"
      className={cn('font-normal text-foreground', className)}
      {...props}
    />
  );
}

// 【補足】区切り記号。children 未指定なら既定の「>」アイコン（ChevronRightIcon）を表示する。
// role="presentation" と aria-hidden で装飾扱いにし、スクリーンリーダーに読ませない。
function BreadcrumbSeparator({
  children,
  className,
  ...props
}: React.ComponentProps<'li'>) {
  return (
    <li
      data-slot="breadcrumb-separator"
      role="presentation"
      aria-hidden="true"
      className={cn('[&>svg]:size-3.5', className)}
      {...props}
    >
      {children ?? <ChevronRightIcon />}
    </li>
  );
}

// 【補足】階層が長いときに中間を省略する「…」表示。視覚的には隠し、sr-only の "More" テキストのみ支援技術向けに残す。
function BreadcrumbEllipsis({
  className,
  ...props
}: React.ComponentProps<'span'>) {
  return (
    <span
      data-slot="breadcrumb-ellipsis"
      role="presentation"
      aria-hidden="true"
      className={cn(
        'flex size-5 items-center justify-center [&>svg]:size-4',
        className,
      )}
      {...props}
    >
      <MoreHorizontalIcon />
      <span className="sr-only">More</span>
    </span>
  );
}

export {
  Breadcrumb,
  BreadcrumbList,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbPage,
  BreadcrumbSeparator,
  BreadcrumbEllipsis,
};
