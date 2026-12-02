// 【補足】このファイルの役割: 複数行テキスト入力欄（<textarea>）の基本部品（shadcn/ui ベース）。
// field-sizing-content（CSS の field-sizing: content）で内容量に応じて高さが自動的に伸びる（最小 min-h-16）。
// スタイル方針は input.tsx と同じ（iOS の自動ズームを避ける text-base → md:text-sm、aria-invalid でエラー表示）。
// input.tsx と違い forwardRef を使っていない点に注意（React 19 では ref が通常の props として渡るが、React 18 では渡らない）。
import type * as React from 'react';

import { cn } from '@/lib/utils';

function Textarea({ className, ...props }: React.ComponentProps<'textarea'>) {
  return (
    <textarea
      data-slot="textarea"
      className={cn(
        'flex field-sizing-content min-h-16 w-full rounded-lg border border-input bg-transparent px-2.5 py-2 text-base transition-colors outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:bg-input/50 disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 md:text-sm dark:bg-input/30 dark:disabled:bg-input/80 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40',
        className,
      )}
      {...props}
    />
  );
}

export { Textarea };
