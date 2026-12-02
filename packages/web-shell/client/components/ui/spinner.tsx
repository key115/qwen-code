// 【補足】このファイルの役割: 読み込み中を示す回転アイコン（スピナー）の UI 部品（shadcn/ui ベース）。
// lucide-react の Loader2Icon（SVG）に animate-spin を付けて回転させる。
// role="status" と aria-label="Loading" でスクリーンリーダーに「読み込み中」を伝える（ラベルは英語固定）。
// 利用例: management-notice.tsx の progress トーン表示。
import { cn } from '@/lib/utils';
import { Loader2Icon } from 'lucide-react';

function Spinner({ className, ...props }: React.ComponentProps<'svg'>) {
  return (
    <Loader2Icon
      data-slot="spinner"
      role="status"
      aria-label="Loading"
      className={cn('size-4 animate-spin', className)}
      {...props}
    />
  );
}

export { Spinner };
