// 【補足】このファイルの役割: 確認ダイアログ（「削除しますか？」等、ユーザーに明示的な応答を求める
// モーダル）の UI 部品群。shadcn/ui の生成コードをベースに、Radix UI の AlertDialog プリミティブを
// Tailwind CSS でスタイル付けして Web Shell 用に調整したもの。
// AGENTS.md の Web Shell 規約どおり、ポータルは useWebShellPortalRoot()（client/portalRoot.ts）の要素に描画し、
// React 18/19 両対応のため ref を受け取る部品は React.forwardRef で実装している。
// 各部品は data-slot 属性を付け、CSS セレクタ（has-data-[slot=...] 等）やテストから識別できるようにしている。
// 利用例: client/components 配下の各種確認ダイアログ（grep "AlertDialogContent" で確認できる）。
import * as React from 'react';
import { AlertDialog as AlertDialogPrimitive } from 'radix-ui';

import { cn } from '@/lib/utils';
import { Button } from './button';
import { useWebShellPortalRoot } from '../../portalRoot';

// 【補足】ルート要素。開閉状態（open/onOpenChange）を管理する Radix の Root をそのまま包む。
// `React.ComponentProps<typeof X>` は「コンポーネント X が受け取る props 型」を取り出す型ユーティリティ。
function AlertDialog({
  ...props
}: React.ComponentProps<typeof AlertDialogPrimitive.Root>) {
  return <AlertDialogPrimitive.Root data-slot="alert-dialog" {...props} />;
}

function AlertDialogTrigger({
  ...props
}: React.ComponentProps<typeof AlertDialogPrimitive.Trigger>) {
  return (
    <AlertDialogPrimitive.Trigger data-slot="alert-dialog-trigger" {...props} />
  );
}

// 【補足】ダイアログを document.body ではなく Web Shell のポータルルートへ描画する。
// これによりテーマ・スコープ付き CSS・z-index 変数がポータル内にも適用される（ホストページの CSS から隔離）。
// 優先順位: 呼び出し側が明示した container → コンテキストのポータルルート → undefined（Radix 既定の body）。
// `??` は null/undefined のときだけ右辺を使う Null 合体演算子（nullish coalescing）。
function AlertDialogPortal({
  container,
  ...props
}: React.ComponentProps<typeof AlertDialogPrimitive.Portal>) {
  const portalRoot = useWebShellPortalRoot();
  return (
    <AlertDialogPrimitive.Portal
      data-slot="alert-dialog-portal"
      container={container ?? portalRoot ?? undefined}
      {...props}
    />
  );
}

// 【補足】背景の半透明オーバーレイ。React.forwardRef で親から渡された ref を Radix の DOM 要素へ転送する
// （React 18 では関数コンポーネントは ref を props として受け取れないため forwardRef が必要）。
// data-open/data-closed は Radix が付ける状態属性で、それに応じてフェードイン/アウトのアニメーションを切り替える。
const AlertDialogOverlay = React.forwardRef<
  React.ComponentRef<typeof AlertDialogPrimitive.Overlay>,
  React.ComponentProps<typeof AlertDialogPrimitive.Overlay>
>(function AlertDialogOverlay({ className, ...props }, ref) {
  return (
    <AlertDialogPrimitive.Overlay
      ref={ref}
      data-slot="alert-dialog-overlay"
      className={cn(
        // No backdrop-blur: see DialogOverlay — blurring the whole backdrop on
        // open freezes the page when a long transcript sits behind it.
        // backdrop-blur は使わない（DialogOverlay 参照）。開いたときに背景全体をぼかすと、
        // 背後に長いトランスクリプト（会話履歴）があるとページがフリーズするため。
        'fixed inset-0 z-50 bg-black/10 duration-100 data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0',
        className,
      )}
      {...props}
    />
  );
});

// 【補足】Radix の Content の props に独自の size（幅のバリエーション）を加えた型。
// `&` は交差型（intersection type）で、両方のプロパティを併せ持つ型を作る（Java の継承に近い用途）。
// `'default' | 'sm' | 'middle'` は文字列リテラルのユニオン型で、Java の enum に相当する役割を果たす。
type AlertDialogContentProps = React.ComponentProps<
  typeof AlertDialogPrimitive.Content
> & {
  size?: 'default' | 'sm' | 'middle';
};

// 【補足】ダイアログ本体。Portal と Overlay を内包するので、利用側は AlertDialogContent を置くだけでよい。
// data-size 属性に size を出し、Tailwind の data-[size=...] バリアントで最大幅を切り替える。
// group/alert-dialog-content は子孫（Header/Footer 等）が親の size に応じてスタイルを変えるための名前付きグループ。
const AlertDialogContent = React.forwardRef<
  React.ComponentRef<typeof AlertDialogPrimitive.Content>,
  AlertDialogContentProps
>(function AlertDialogContent({ className, size = 'default', ...props }, ref) {
  return (
    <AlertDialogPortal>
      <AlertDialogOverlay />
      <AlertDialogPrimitive.Content
        ref={ref}
        data-slot="alert-dialog-content"
        data-size={size}
        className={cn(
          // Same keyboard-aware centering as ui/dialog: the inset is 0
          // unless the software keyboard occludes the layout viewport.
          // ui/dialog と同じ、ソフトウェアキーボードを考慮した中央配置。キーボードがレイアウトビューポートを
          // 覆っていない限り、インセット（--web-shell-visual-viewport-inset-bottom）は 0 になる。
          'group/alert-dialog-content fixed top-[calc(50%_-_var(--web-shell-visual-viewport-inset-bottom,0px)/2)] left-1/2 z-50 grid max-h-[calc(100vh_-_2rem_-_var(--web-shell-visual-viewport-inset-bottom,0px))] w-full -translate-x-1/2 -translate-y-1/2 gap-4 overflow-y-auto rounded-xl bg-popover p-4 text-popover-foreground ring-1 ring-foreground/10 duration-100 outline-none focus-visible:ring-3 focus-visible:ring-ring/50 data-[size=default]:max-w-xs data-[size=sm]:max-w-xs data-[size=middle]:max-w-[calc(100%-2rem)] data-[size=default]:sm:max-w-sm data-[size=middle]:sm:max-w-xl data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95',
          className,
        )}
        {...props}
      />
    </AlertDialogPortal>
  );
});

function AlertDialogHeader({
  className,
  ...props
}: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="alert-dialog-header"
      className={cn(
        'grid grid-rows-[auto_1fr] place-items-center gap-1.5 text-center has-data-[slot=alert-dialog-media]:grid-rows-[auto_auto_1fr] has-data-[slot=alert-dialog-media]:gap-x-4 sm:group-data-[size=default]/alert-dialog-content:place-items-start sm:group-data-[size=default]/alert-dialog-content:text-left sm:group-data-[size=default]/alert-dialog-content:has-data-[slot=alert-dialog-media]:grid-rows-[auto_1fr] sm:group-data-[size=default]/alert-dialog-content:has-data-[slot=alert-dialog-media]:[&>[data-slot=alert-dialog-title]]:col-start-2',
        className,
      )}
      {...props}
    />
  );
}

function AlertDialogFooter({
  className,
  ...props
}: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="alert-dialog-footer"
      className={cn(
        '-mx-4 -mb-4 flex flex-col-reverse gap-2 rounded-b-xl border-t bg-muted/50 p-4 group-data-[size=sm]/alert-dialog-content:grid group-data-[size=sm]/alert-dialog-content:grid-cols-2 sm:flex-row sm:justify-end',
        className,
      )}
      {...props}
    />
  );
}

// 【補足】タイトル横に置くアイコン等の領域。Header はこの要素の有無（has-data-[slot=alert-dialog-media]）で
// グリッドの行構成を切り替える。
function AlertDialogMedia({
  className,
  ...props
}: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="alert-dialog-media"
      className={cn(
        "mb-2 inline-flex size-10 items-center justify-center rounded-md bg-muted sm:group-data-[size=default]/alert-dialog-content:row-span-2 *:[svg:not([class*='size-'])]:size-6",
        className,
      )}
      {...props}
    />
  );
}

function AlertDialogTitle({
  className,
  ...props
}: React.ComponentProps<typeof AlertDialogPrimitive.Title>) {
  return (
    <AlertDialogPrimitive.Title
      data-slot="alert-dialog-title"
      className={cn('text-base font-medium', className)}
      {...props}
    />
  );
}

function AlertDialogDescription({
  className,
  ...props
}: React.ComponentProps<typeof AlertDialogPrimitive.Description>) {
  return (
    <AlertDialogPrimitive.Description
      data-slot="alert-dialog-description"
      className={cn(
        'text-sm text-balance text-muted-foreground md:text-pretty *:[a]:underline *:[a]:underline-offset-3 *:[a]:hover:text-foreground',
        className,
      )}
      {...props}
    />
  );
}

// 【補足】確定ボタン。Button の asChild により、Button のスタイルを Radix の Action 要素へ合成する
// （Radix Slot が子要素に props をマージし、余分な DOM ラッパーを作らない）。Action をクリックするとダイアログが閉じる。
// `Pick<T, 'a' | 'b'>` は型 T から指定プロパティだけを取り出す型ユーティリティ。
function AlertDialogAction({
  className,
  variant = 'default',
  size = 'default',
  ...props
}: React.ComponentProps<typeof AlertDialogPrimitive.Action> &
  Pick<React.ComponentProps<typeof Button>, 'variant' | 'size'>) {
  return (
    <Button variant={variant} size={size} asChild>
      <AlertDialogPrimitive.Action
        data-slot="alert-dialog-action"
        className={cn(className)}
        {...props}
      />
    </Button>
  );
}

// 【補足】キャンセルボタン。既定は outline 表示。Esc キー等と同様にダイアログを閉じる。
function AlertDialogCancel({
  className,
  variant = 'outline',
  size = 'default',
  ...props
}: React.ComponentProps<typeof AlertDialogPrimitive.Cancel> &
  Pick<React.ComponentProps<typeof Button>, 'variant' | 'size'>) {
  return (
    <Button variant={variant} size={size} asChild>
      <AlertDialogPrimitive.Cancel
        data-slot="alert-dialog-cancel"
        className={cn(className)}
        {...props}
      />
    </Button>
  );
}

export {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogMedia,
  AlertDialogOverlay,
  AlertDialogPortal,
  AlertDialogTitle,
  AlertDialogTrigger,
};
