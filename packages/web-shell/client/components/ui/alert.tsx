// 【補足】このファイルの役割: 画面内に埋め込む通知枠（Alert）の UI 部品群（shadcn/ui ベース）。
// エラー・成功・注意などのメッセージを、タイトル（AlertTitle）・本文（AlertDescription）・
// 右上のアクション領域（AlertAction）で構成して表示する。ダイアログと違いモーダルではない。
// role="alert" によりスクリーンリーダーへ即時に読み上げられる。
// 利用例: client/components 配下の各種パネルやダイアログ内のエラー表示（grep "<Alert" で確認できる）。
import type * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';

import { cn } from '@/lib/utils';

// 【補足】cva（class-variance-authority）は「バリアント名 → Tailwind クラス」の対応表から
// クラス文字列を組み立てる関数を生成するライブラリ。第 1 引数は全バリアント共通の基本クラス。
// variant: default（通常）/ destructive（エラー・破壊的操作）/ success（成功、CSS 変数 --success-color 等を使用）。
// has-[>svg]:... は「直下に svg アイコンがあるときだけ 2 列グリッドにしてアイコンを左に置く」指定。
const alertVariants = cva(
  "group/alert relative grid w-full gap-0.5 rounded-lg border px-2.5 py-2 text-left text-sm has-data-[slot=alert-action]:relative has-data-[slot=alert-action]:pr-18 has-[>svg]:grid-cols-[auto_1fr] has-[>svg]:gap-x-2 has-[>svg]:[&>[data-slot=alert-title]]:col-start-2 *:[svg]:row-span-2 *:[svg]:translate-y-0.5 *:[svg]:text-current *:[svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        default: 'bg-card text-card-foreground',
        destructive:
          'bg-card text-destructive *:data-[slot=alert-description]:text-destructive/90 *:[svg]:text-current',
        success:
          'border-[var(--success-color)]/30 bg-[var(--success-bg)] text-[var(--success-color)] *:data-[slot=alert-description]:text-[var(--success-color)]',
      },
    },
    defaultVariants: {
      variant: 'default',
    },
  },
);

// 【補足】`VariantProps<typeof alertVariants>` は cva 定義から { variant?: 'default' | ... } 型を自動導出する。
// cn()（client/lib/utils.ts）は clsx でクラスを連結し、tailwind-merge で競合するクラスを後勝ちに整理する。
// そのため利用側の className で既定スタイルを上書きできる。
function Alert({
  className,
  variant,
  ...props
}: React.ComponentProps<'div'> & VariantProps<typeof alertVariants>) {
  return (
    <div
      data-slot="alert"
      role="alert"
      className={cn(alertVariants({ variant }), className)}
      {...props}
    />
  );
}

function AlertTitle({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="alert-title"
      className={cn(
        'font-medium [&_a]:underline [&_a]:underline-offset-3 [&_a]:hover:text-foreground',
        className,
      )}
      {...props}
    />
  );
}

function AlertDescription({
  className,
  ...props
}: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="alert-description"
      className={cn(
        'text-sm text-balance text-muted-foreground md:text-pretty [&_a]:underline [&_a]:underline-offset-3 [&_a]:hover:text-foreground [&_p:not(:last-child)]:mb-4',
        className,
      )}
      {...props}
    />
  );
}

// 【補足】右上に絶対配置されるアクション（閉じるボタン等）の領域。Alert 側は
// has-data-[slot=alert-action] でこの要素の存在を検知し、右側に余白（pr-18）を確保して本文と重ならないようにする。
function AlertAction({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="alert-action"
      className={cn('absolute top-2 right-2', className)}
      {...props}
    />
  );
}

export { Alert, AlertTitle, AlertDescription, AlertAction };
