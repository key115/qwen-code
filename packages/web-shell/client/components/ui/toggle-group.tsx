'use client';

// 【補足】このファイルの役割: 押し込み式ボタン（Toggle）をグループ化した UI 部品（shadcn/ui ベース、Radix UI の
// ToggleGroup を使用）。type="single"（1 つだけ選択、ラジオ的）/ type="multiple"（複数選択可）で使う。
// 見た目は toggle.tsx の toggleVariants を共有し、グループ全体の variant / size / spacing / orientation を
// React コンテキストで子の ToggleGroupItem に伝える。
// spacing=0 のときはボタン同士を隙間なく連結し、両端だけ角丸にする（セグメントコントロール風）。
// 'use client' は React Server Components 向けディレクティブ（shadcn 生成コードの名残【推測】）。

import * as React from 'react';
import { type VariantProps } from 'class-variance-authority';
import { ToggleGroup as ToggleGroupPrimitive } from 'radix-ui';

import { cn } from '@/lib/utils';
import { toggleVariants } from './toggle';

// 【補足】グループ設定を子へ渡すコンテキスト。React のコンテキストは、props を介さずにコンポーネントツリーの
// 下位へ値を渡す仕組み（Java の ThreadLocal や DI コンテナでの共有値に近い用途）。引数は Provider が無い場合の既定値。
const ToggleGroupContext = React.createContext<
  VariantProps<typeof toggleVariants> & {
    spacing?: number;
    orientation?: 'horizontal' | 'vertical';
  }
>({
  size: 'default',
  variant: 'default',
  spacing: 2,
  orientation: 'horizontal',
});

// 【補足】グループのルート。spacing は CSS 変数 --gap に入れ、Tailwind の gap-[--spacing(var(--gap))] で
// テーマの spacing 単位（spacing=2 なら 0.5rem 相当）に換算して隙間にする。
// `as React.CSSProperties` は、CSS カスタムプロパティ（'--gap'）が CSSProperties 型に含まれないための型アサーション。
function ToggleGroup({
  className,
  variant,
  size,
  spacing = 2,
  orientation = 'horizontal',
  children,
  ...props
}: React.ComponentProps<typeof ToggleGroupPrimitive.Root> &
  VariantProps<typeof toggleVariants> & {
    spacing?: number;
    orientation?: 'horizontal' | 'vertical';
  }) {
  return (
    <ToggleGroupPrimitive.Root
      orientation={orientation}
      data-slot="toggle-group"
      data-variant={variant}
      data-size={size}
      data-spacing={spacing}
      data-orientation={orientation}
      style={{ '--gap': spacing } as React.CSSProperties}
      className={cn(
        'group/toggle-group flex w-fit flex-row items-center gap-[--spacing(var(--gap))] rounded-lg data-[size=sm]:rounded-[min(var(--radius-md),10px)] data-vertical:flex-col data-vertical:items-stretch',
        className,
      )}
      {...props}
    >
      <ToggleGroupContext.Provider
        value={{ variant, size, spacing, orientation }}
      >
        {children}
      </ToggleGroupContext.Provider>
    </ToggleGroupPrimitive.Root>
  );
}

// 【補足】グループ内の各ボタン。コンテキストの variant / size があればそれを優先し、無ければ自身の props を使う
// （`||` は左辺が falsy なら右辺を返す）。spacing=0 の連結表示では、先頭/末尾だけ角丸にし、
// outline の枠線が二重にならないよう隣接側の border を消す。focus 時は z-10 で枠線を前面に出す。
function ToggleGroupItem({
  className,
  children,
  variant = 'default',
  size = 'default',
  ...props
}: React.ComponentProps<typeof ToggleGroupPrimitive.Item> &
  VariantProps<typeof toggleVariants>) {
  const context = React.useContext(ToggleGroupContext);

  return (
    <ToggleGroupPrimitive.Item
      data-slot="toggle-group-item"
      data-variant={context.variant || variant}
      data-size={context.size || size}
      data-spacing={context.spacing}
      className={cn(
        'shrink-0 group-data-[spacing=0]/toggle-group:rounded-none group-data-[spacing=0]/toggle-group:px-2 focus:z-10 focus-visible:z-10 group-data-[spacing=0]/toggle-group:has-data-[icon=inline-end]:pr-1.5 group-data-[spacing=0]/toggle-group:has-data-[icon=inline-start]:pl-1.5 group-data-horizontal/toggle-group:data-[spacing=0]:first:rounded-l-lg group-data-vertical/toggle-group:data-[spacing=0]:first:rounded-t-lg group-data-horizontal/toggle-group:data-[spacing=0]:last:rounded-r-lg group-data-vertical/toggle-group:data-[spacing=0]:last:rounded-b-lg group-data-horizontal/toggle-group:data-[spacing=0]:data-[variant=outline]:border-l-0 group-data-vertical/toggle-group:data-[spacing=0]:data-[variant=outline]:border-t-0 group-data-horizontal/toggle-group:data-[spacing=0]:data-[variant=outline]:first:border-l group-data-vertical/toggle-group:data-[spacing=0]:data-[variant=outline]:first:border-t',
        toggleVariants({
          variant: context.variant || variant,
          size: context.size || size,
        }),
        className,
      )}
      {...props}
    >
      {children}
    </ToggleGroupPrimitive.Item>
  );
}

export { ToggleGroup, ToggleGroupItem };
