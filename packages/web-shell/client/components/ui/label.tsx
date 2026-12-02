// 【補足】このファイルの役割: フォームのラベル部品（shadcn/ui ベース、Radix UI の Label を使用）。
// Radix の Label は <label> を描画し、ダブルクリック時の不要なテキスト選択を抑止するなどの調整を行う。
// スタイル上の連携:
// - group-data-[disabled=true]: 親（Field など group クラスを持つ要素）が無効なら薄く表示しクリック不可にする。
// - peer-disabled: 直前の兄弟要素（peer クラスを持つ checkbox 等）が disabled なら薄く表示する。
// field.tsx の FieldLabel からも利用される。
import type * as React from 'react';
import { Label as LabelPrimitive } from 'radix-ui';

import { cn } from '@/lib/utils';

function Label({
  className,
  ...props
}: React.ComponentProps<typeof LabelPrimitive.Root>) {
  return (
    <LabelPrimitive.Root
      data-slot="label"
      className={cn(
        'flex items-center gap-2 text-sm leading-none font-medium select-none group-data-[disabled=true]:pointer-events-none group-data-[disabled=true]:opacity-50 peer-disabled:cursor-not-allowed peer-disabled:opacity-50',
        className,
      )}
      {...props}
    />
  );
}

export { Label };
