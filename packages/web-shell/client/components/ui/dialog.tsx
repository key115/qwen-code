'use client';

// 【補足】このファイルの役割: 汎用モーダルダイアログの UI 部品群（shadcn/ui ベース、Radix UI の Dialog を使用）。
// Web Shell の設定画面・各種管理ダイアログ（client/components/managed/*、skills/SkillInstallDialog.tsx など）が利用する。
// Web Shell 向けの主な改変点:
// - ポータルを useWebShellPortalRoot()（client/portalRoot.ts）の要素に描画し、スコープ付き CSS とテーマを適用する。
// - オーバーレイの backdrop-blur を外し、長いトランスクリプト背後でのフリーズを回避する。
// - モバイルのソフトウェアキーボード表示中も見える領域の中央に配置する（CSS 変数 --web-shell-visual-viewport-inset-bottom）。
// - z-index を CSS 変数 --web-shell-dialog-backdrop-z-index で外部から調整可能にする。
// 'use client' は React Server Components 向けディレクティブ（shadcn 生成コードの名残【推測】）。
import * as React from 'react';
import { Dialog as DialogPrimitive } from 'radix-ui';

import { cn } from '@/lib/utils';
import { Button } from './button';
import { XIcon } from 'lucide-react';
import { useWebShellPortalRoot } from '../../portalRoot';

// 【補足】ルート。open / onOpenChange（制御モード）または defaultOpen（非制御モード）で開閉状態を管理する。
function Dialog({
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Root>) {
  return <DialogPrimitive.Root data-slot="dialog" {...props} />;
}

function DialogTrigger({
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Trigger>) {
  return <DialogPrimitive.Trigger data-slot="dialog-trigger" {...props} />;
}

// 【補足】ダイアログを Web Shell のポータルルートに描画する。優先順位は
// 明示指定の container → コンテキストのポータルルート → undefined（Radix 既定の document.body）。
function DialogPortal({
  container,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Portal>) {
  const portalRoot = useWebShellPortalRoot();
  return (
    <DialogPrimitive.Portal
      data-slot="dialog-portal"
      container={container ?? portalRoot ?? undefined}
      {...props}
    />
  );
}

function DialogClose({
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Close>) {
  return <DialogPrimitive.Close data-slot="dialog-close" {...props} />;
}

const DialogOverlay = React.forwardRef<
  React.ComponentRef<typeof DialogPrimitive.Overlay>,
  React.ComponentProps<typeof DialogPrimitive.Overlay>
>(function DialogOverlay({ className, ...props }, ref) {
  return (
    <DialogPrimitive.Overlay
      ref={ref}
      data-slot="dialog-overlay"
      className={cn(
        // No backdrop-blur: it forces the browser to rasterize and blur the
        // entire content behind the overlay on open, which freezes the page
        // when a long transcript sits behind it. The bg-black/10 scrim keeps
        // the visual separation without that cost.
        //
        // 日本語
        // backdrop-blur は使わない。開いた瞬間にオーバーレイ背後の内容全体をブラウザがラスタライズしてぼかす必要があり、
        // 背後に長いトランスクリプトがあるとページがフリーズするため。bg-black/10 の薄い幕（scrim）で、
        // そのコストをかけずに前面と背景の視覚的な区別を保つ。
        'fixed inset-0 isolate z-[var(--web-shell-dialog-backdrop-z-index,50)] bg-black/10 duration-100 data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0',
        className,
      )}
      {...props}
    />
  );
});

// 【補足】Radix Content の props に Web Shell 独自のオプションを加えた型。
// - showCloseButton: 右上の × ボタンを表示するか（既定 true）。
// - closeLabel: × ボタンのスクリーンリーダー向けラベル（i18n 用、既定 'Close'）。
// - overlayProps: 内部の DialogOverlay に渡す props（クラスや z-index の調整用）。
type DialogContentProps = React.ComponentProps<
  typeof DialogPrimitive.Content
> & {
  showCloseButton?: boolean;
  closeLabel?: string;
  overlayProps?: React.ComponentProps<typeof DialogPrimitive.Overlay>;
};

// 【補足】ダイアログ本体。Portal と Overlay を内包し、children の後に任意で × ボタン（DialogPrimitive.Close を
// Button で asChild 表示）を置く。Radix がフォーカストラップ・Esc で閉じる・外側クリックで閉じる・
// aria-modal などのアクセシビリティ処理を担う。
const DialogContent = React.forwardRef<
  React.ComponentRef<typeof DialogPrimitive.Content>,
  DialogContentProps
>(function DialogContent(
  {
    className,
    children,
    showCloseButton = true,
    closeLabel = 'Close',
    overlayProps,
    ...props
  },
  ref,
) {
  return (
    <DialogPortal>
      <DialogOverlay {...overlayProps} />
      <DialogPrimitive.Content
        ref={ref}
        data-slot="dialog-content"
        className={cn(
          // Center within the visible region above the software keyboard:
          // iOS overlays the keyboard without resizing the layout viewport,
          // and the app root syncs the visual-viewport inset to this portal.
          // With a 0 inset the expression degenerates to top-1/2. The max-h
          // keeps every dialog inside that band — without it, a dialog taller
          // than the band would center its header above the top of the screen.
          // Consumers override max-h via className (twMerge); those caps must
          // subtract the inset too (pinned in dialog-keyboard-centering.test).
          //
          // 日本語
          // ソフトウェアキーボードより上の「見えている領域」の中央に配置する。iOS はレイアウトビューポートを
          // リサイズせずにキーボードを重ねて表示するため、アプリのルートがビジュアルビューポートのインセットを
          // このポータルへ同期している。インセットが 0 ならこの式は単なる top-1/2 になる。max-h により
          // どのダイアログもその帯の中に収まる。これが無いと、帯より背の高いダイアログはヘッダーが画面上端より
          // 上にはみ出して中央揃えされてしまう。利用側は className で max-h を上書きできる（twMerge により後勝ち）が、
          // その上限値でもインセットを差し引く必要がある（dialog-keyboard-centering.test で固定されている）。
          'fixed top-[calc(50%_-_var(--web-shell-visual-viewport-inset-bottom,0px)/2)] left-1/2 z-[var(--web-shell-dialog-backdrop-z-index,50)] grid max-h-[calc(100dvh_-_var(--web-shell-visual-viewport-inset-bottom,0px)_-_16px)] w-full max-w-[calc(100%-2rem)] -translate-x-1/2 -translate-y-1/2 gap-4 overflow-y-auto rounded-xl bg-popover p-4 text-sm text-popover-foreground ring-1 ring-foreground/10 duration-100 outline-none sm:max-w-sm data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95',
          className,
        )}
        {...props}
      >
        {children}
        {showCloseButton && (
          <DialogPrimitive.Close data-slot="dialog-close" asChild>
            <Button
              variant="ghost"
              className="absolute top-2 right-2"
              size="icon-sm"
            >
              <XIcon />
              <span className="sr-only">{closeLabel}</span>
            </Button>
          </DialogPrimitive.Close>
        )}
      </DialogPrimitive.Content>
    </DialogPortal>
  );
});

function DialogHeader({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="dialog-header"
      className={cn('flex flex-col gap-2', className)}
      {...props}
    />
  );
}

// 【補足】下部のボタン領域。モバイルでは縦並び（flex-col-reverse で主ボタンが上）、sm 以上で右寄せの横並び。
// showCloseButton=true なら閉じるボタンを末尾に追加する（文言 'Close' は固定で i18n されない点に注意）。
function DialogFooter({
  className,
  showCloseButton = false,
  children,
  ...props
}: React.ComponentProps<'div'> & {
  showCloseButton?: boolean;
}) {
  return (
    <div
      data-slot="dialog-footer"
      className={cn(
        '-mx-4 -mb-4 flex flex-col-reverse gap-2 rounded-b-xl border-t bg-muted/50 p-4 sm:flex-row sm:justify-end',
        className,
      )}
      {...props}
    >
      {children}
      {showCloseButton && (
        <DialogPrimitive.Close asChild>
          <Button variant="outline">Close</Button>
        </DialogPrimitive.Close>
      )}
    </div>
  );
}

function DialogTitle({
  className,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Title>) {
  return (
    <DialogPrimitive.Title
      data-slot="dialog-title"
      className={cn('text-base leading-none font-medium', className)}
      {...props}
    />
  );
}

function DialogDescription({
  className,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Description>) {
  return (
    <DialogPrimitive.Description
      data-slot="dialog-description"
      className={cn(
        'text-sm text-muted-foreground *:[a]:underline *:[a]:underline-offset-3 *:[a]:hover:text-foreground',
        className,
      )}
      {...props}
    />
  );
}

export {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogOverlay,
  DialogPortal,
  DialogTitle,
  DialogTrigger,
};
