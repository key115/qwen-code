// 【補足】このファイルの役割: チェックボックス UI 部品（shadcn/ui ベース）。Radix UI の Checkbox プリミティブを
// Tailwind でスタイル付けしたもの。ネイティブの <input type="checkbox"> ではなく button 要素 + ARIA 属性で実装され、
// checked 状態は Radix が data-checked / aria-checked 属性として出力する。
import * as React from 'react';
import { Checkbox as CheckboxPrimitive } from 'radix-ui';

import { cn } from '@/lib/utils';
import { CheckIcon } from 'lucide-react';

// 【補足】React.forwardRef<参照先の型, props の型> で ref を Radix の Root へ転送する。
// React.ComponentRef<typeof X> は「コンポーネント X の ref が指す要素の型」を取り出す型ユーティリティ。
// クラス中の主な指定:
// - peer: 隣接する <Label> 等が peer-disabled などでチェックボックスの状態を参照できるようにする。
// - after:-inset-x-3 after:-inset-y-2: 見た目より広い透明なクリック領域を疑似要素で確保（タップしやすくする）。
// - group-data-[disabled=true]/field: 親の Field（field.tsx）が無効状態のとき半透明にする。
// - aria-invalid: バリデーションエラー時に赤枠を表示する。
// Indicator はチェック時のみ描画され、CheckIcon（lucide-react のアイコン）を表示する。
const Checkbox = React.forwardRef<
  React.ComponentRef<typeof CheckboxPrimitive.Root>,
  React.ComponentProps<typeof CheckboxPrimitive.Root>
>(function Checkbox({ className, ...props }, ref) {
  return (
    <CheckboxPrimitive.Root
      ref={ref}
      data-slot="checkbox"
      className={cn(
        'peer relative flex size-4 shrink-0 items-center justify-center rounded-[4px] border border-input transition-colors outline-none group-data-[disabled=true]/field:opacity-50 after:absolute after:-inset-x-3 after:-inset-y-2 focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 aria-invalid:aria-checked:border-primary dark:bg-input/30 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40 data-checked:border-primary data-checked:bg-primary data-checked:text-primary-foreground dark:data-checked:bg-primary',
        className,
      )}
      {...props}
    >
      <CheckboxPrimitive.Indicator
        data-slot="checkbox-indicator"
        className="grid place-content-center text-current transition-none [&>svg]:size-3.5"
      >
        <CheckIcon />
      </CheckboxPrimitive.Indicator>
    </CheckboxPrimitive.Root>
  );
});

export { Checkbox };
