// 【補足】このファイルの役割: ホバー/フォーカス時に表示される補足説明（ツールチップ）の UI 部品群
// （shadcn/ui ベース、Radix UI の Tooltip を使用）。
// 構成: TooltipProvider（配下のツールチップに表示遅延などの共通設定を与える。例: GlobalTurnNavigation.tsx）/ Tooltip（ルート）/
// TooltipTrigger（ホバー対象）/ TooltipContent（表示内容、ポータル描画）。
// Web Shell 向けの改変点: useWebShellPortalRoot() のポータルに描画すること、variant='black'（黒背景）の追加、
// 内部の <kbd>（data-slot=kbd、キーボードショートカット表示）向けの調整。
// 利用例: data-table.tsx のセルのツールチップ、UnavailableModelTooltip.tsx など。
import * as React from 'react';
import { Tooltip as TooltipPrimitive } from 'radix-ui';

import { cn } from '@/lib/utils';
import { useWebShellPortalRoot } from '../../portalRoot';

// 【補足】delayDuration の既定を 0 にして、ホバーした瞬間に表示する（Radix 既定は 700ms）。
function TooltipProvider({
  delayDuration = 0,
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Provider>) {
  return (
    <TooltipPrimitive.Provider
      data-slot="tooltip-provider"
      delayDuration={delayDuration}
      {...props}
    />
  );
}

function Tooltip({
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Root>) {
  return <TooltipPrimitive.Root data-slot="tooltip" {...props} />;
}

// 【補足】ホバー対象。asChild で既存のボタン等を包むことが多く、Radix が位置計算とイベント登録のために ref を使うので forwardRef にしている。
const TooltipTrigger = React.forwardRef<
  React.ComponentRef<typeof TooltipPrimitive.Trigger>,
  React.ComponentProps<typeof TooltipPrimitive.Trigger>
>(function TooltipTrigger(props, ref) {
  return (
    <TooltipPrimitive.Trigger
      ref={ref}
      data-slot="tooltip-trigger"
      {...props}
    />
  );
});

// 【補足】ツールチップ本体。trigger との距離は既定 0（矢印が間を埋める）。
// variant='black' は CSS 変数 --popover / --popover-foreground / --border をこの要素内だけ上書きして黒背景・白文字にする
// （テーマ変数を局所的に差し替えることで、矢印の色も自動的に追従する）。
// data-[state=delayed-open] / instant-open は Radix が付ける表示状態で、どちらでもフェード+ズームで出現する。
// 矢印 SVG は popover.tsx と同じく塗りの三角形と枠線の V 字の 2 本の path で、本体の枠線と連続して見えるようにしている。
const TooltipContent = React.forwardRef<
  React.ComponentRef<typeof TooltipPrimitive.Content>,
  React.ComponentProps<typeof TooltipPrimitive.Content> & {
    variant?: 'default' | 'black';
  }
>(function TooltipContent(
  { className, sideOffset = 0, variant = 'default', children, ...props },
  ref,
) {
  const portalRoot = useWebShellPortalRoot();
  return (
    <TooltipPrimitive.Portal container={portalRoot ?? undefined}>
      <TooltipPrimitive.Content
        ref={ref}
        data-slot="tooltip-content"
        sideOffset={sideOffset}
        className={cn(
          'relative z-50 inline-flex w-fit max-w-xs origin-(--radix-tooltip-content-transform-origin) items-center gap-1.5 rounded-md bg-popover px-3 py-1.5 text-xs text-popover-foreground shadow-md ring-1 ring-foreground/10 [--floating-arrow-offset:-1px] data-[side=top]:[--floating-arrow-offset:0px] has-data-[slot=kbd]:pr-1.5 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 **:data-[slot=kbd]:relative **:data-[slot=kbd]:isolate **:data-[slot=kbd]:z-50 **:data-[slot=kbd]:rounded-sm data-[state=delayed-open]:animate-in data-[state=delayed-open]:fade-in-0 data-[state=delayed-open]:zoom-in-95 data-[state=instant-open]:animate-in data-[state=instant-open]:fade-in-0 data-[state=instant-open]:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95',
          variant === 'black' &&
            'ring-border [--popover:#000] [--popover-foreground:#fff] [--border:#404040] [--floating-arrow-offset:0px]',
          className,
        )}
        {...props}
      >
        {children}
        <TooltipPrimitive.Arrow
          data-slot="tooltip-arrow"
          asChild
          width={12}
          height={6}
        >
          <svg
            viewBox="0 0 30 10"
            style={{ transform: 'translateY(var(--floating-arrow-offset))' }}
            aria-hidden="true"
          >
            <path className="fill-popover" d="M0 0h30L15 10Z" />
            <path
              className="fill-none stroke-border"
              d="M.5 0 15 9.5 29.5 0"
              strokeWidth={1}
              strokeLinejoin="round"
              vectorEffect="non-scaling-stroke"
            />
          </svg>
        </TooltipPrimitive.Arrow>
      </TooltipPrimitive.Content>
    </TooltipPrimitive.Portal>
  );
});

export { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger };
