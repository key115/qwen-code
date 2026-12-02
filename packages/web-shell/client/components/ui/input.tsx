// 【補足】このファイルの役割: 1 行テキスト入力欄（<input>）の基本部品（shadcn/ui ベース）。
// 標準 input の属性をそのまま受け取り、Tailwind で枠線・フォーカスリング・無効状態・エラー状態（aria-invalid）・
// ファイル選択ボタン（file:）のスタイルを付けるだけの薄いラッパー。
// forwardRef で ref を <input> へ転送するので、利用側はフォーカス制御や値の直接参照ができる。
// text-base（16px）→ md:text-sm としているのは、iOS Safari で 16px 未満の入力欄にフォーカスすると
// 自動ズームされるのを避けるため（shadcn/ui の定番の工夫）。
import * as React from 'react';

import { cn } from '@/lib/utils';

const Input = React.forwardRef<HTMLInputElement, React.ComponentProps<'input'>>(
  function Input({ className, type, ...props }, ref) {
    return (
      <input
        ref={ref}
        type={type}
        data-slot="input"
        className={cn(
          'h-8 w-full min-w-0 rounded-lg border border-input bg-transparent px-2.5 py-1 text-base transition-colors outline-none file:inline-flex file:h-6 file:border-0 file:bg-transparent file:text-sm file:font-medium file:text-foreground placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:cursor-not-allowed disabled:bg-input/50 disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 md:text-sm dark:bg-input/30 dark:disabled:bg-input/80 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40',
          className,
        )}
        {...props}
      />
    );
  },
);

export { Input };
