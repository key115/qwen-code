// 【補足】このファイルの役割: 読み込み中にコンテンツの形だけを灰色の箱で示すスケルトン表示の UI 部品（shadcn/ui ベース）。
// animate-pulse で明滅させる。大きさや形は利用側が className（例: h-4 w-32）で指定する。
// React を import せずに React.ComponentProps を参照できるのは、@types/react がグローバルにも名前空間を宣言しているため。
import { cn } from '@/lib/utils';

function Skeleton({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="skeleton"
      className={cn('animate-pulse rounded-md bg-muted', className)}
      {...props}
    />
  );
}

export { Skeleton };
