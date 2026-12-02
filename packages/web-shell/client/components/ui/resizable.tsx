// 【補足】このファイルの役割: ドラッグで大きさを変えられる分割パネル（スプリッター）の UI 部品群。
// react-resizable-panels ライブラリの Group / Panel / Separator を Web Shell 用に包んだもの。
// 主な呼び出し元: client/components/artifacts/TrajectoryPanel.tsx、artifacts/WorkspaceFileBrowser.tsx。
// このライブラリは ref ではなく elementRef という独自 props で DOM 要素を受け取るため、forwardRef で受けた ref を
// elementRef に渡し替えている（props 型から 'elementRef' を Omit して利用側に直接指定させない）。
// 他の ui 部品と違い '@/lib/utils' ではなく相対パスで cn を import しているが、指す先は同じ client/lib/utils.ts。
import { forwardRef } from 'react';
import * as ResizablePrimitive from 'react-resizable-panels';
import { cn } from '../../lib/utils';

const ResizablePanelGroup = forwardRef<
  HTMLDivElement,
  Omit<ResizablePrimitive.GroupProps, 'elementRef'>
>(({ className, ...props }, ref) => (
  <ResizablePrimitive.Group
    data-slot="resizable-panel-group"
    className={cn('flex h-full w-full', className)}
    {...props}
    elementRef={ref}
  />
));
// 【補足】アロー関数を forwardRef に渡すとコンポーネント名が推論されないため、React DevTools 等で
// 識別できるよう displayName を明示している（以下の 2 つも同様）。
ResizablePanelGroup.displayName = 'ResizablePanelGroup';

const ResizablePanel = forwardRef<
  HTMLDivElement,
  Omit<ResizablePrimitive.PanelProps, 'elementRef'>
>((props, ref) => (
  <ResizablePrimitive.Panel
    data-slot="resizable-panel"
    {...props}
    elementRef={ref}
  />
));
ResizablePanel.displayName = 'ResizablePanel';

// 【補足】パネル間のドラッグハンドル（区切り線）。縦分割では幅 1px の縦線、
// aria-orientation=horizontal（上下分割）のときは高さ 1px の横線になる。キーボードフォーカス時はリングを表示する。
const ResizableHandle = forwardRef<
  HTMLDivElement,
  Omit<ResizablePrimitive.SeparatorProps, 'elementRef'>
>(({ className, ...props }, ref) => (
  <ResizablePrimitive.Separator
    data-slot="resizable-handle"
    className={cn(
      'relative w-px shrink-0 bg-border focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring aria-[orientation=horizontal]:h-px aria-[orientation=horizontal]:w-full',
      className,
    )}
    {...props}
    elementRef={ref}
  />
));
ResizableHandle.displayName = 'ResizableHandle';

export { ResizableHandle, ResizablePanel, ResizablePanelGroup };
