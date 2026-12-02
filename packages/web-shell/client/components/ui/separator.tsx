// 【補足】このファイルの役割: 区切り線の UI 部品（shadcn/ui ベース、Radix UI の Separator を使用）。
// orientation（既定 'horizontal'）に応じて高さ 1px の横線 / 幅 1px の縦線を描画する。
// decorative=true（既定）だと role="none" となり、支援技術には区切りとして読ませない（純粋な装飾扱い）。
// 意味のある区切りにしたい場合は decorative={false} で role="separator" になる。
// field.tsx の FieldSeparator からも利用される。
import type * as React from 'react';
import { Separator as SeparatorPrimitive } from 'radix-ui';

import { cn } from '@/lib/utils';

function Separator({
  className,
  orientation = 'horizontal',
  decorative = true,
  ...props
}: React.ComponentProps<typeof SeparatorPrimitive.Root>) {
  return (
    <SeparatorPrimitive.Root
      data-slot="separator"
      decorative={decorative}
      orientation={orientation}
      className={cn(
        'shrink-0 bg-border data-horizontal:h-px data-horizontal:w-full data-vertical:w-px data-vertical:self-stretch',
        className,
      )}
      {...props}
    />
  );
}

export { Separator };
