// 【補足】このファイルの役割: ワークスペースが利用できない（見つからない・未信頼・接続失敗など）ときに
// 表示する空状態（empty state）画面。タイトル・説明・任意のアクションボタン（再試行など）を表示する。
// 呼び出し元: client/components/WorkspaceSessionProvider.tsx（ワークスペース解決に失敗したとき）。
// 単独で描画されることがあるため、自身に data-web-shell-root / data-web-shell-shadcn を付けて
// Web Shell のスコープ付き CSS が効くようにしている。
import { FolderXIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import { Button } from './ui/button';
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from './ui/empty';

interface WorkspaceUnavailableStateProps {
  title: string;
  description: string;
  actionLabel?: string;
  onAction?: () => void;
  theme?: 'dark' | 'light';
  icon?: ReactNode;
}

// 【補足】actionLabel と onAction の両方が渡されたときだけボタンを表示する。icon 省略時は FolderXIcon。
export function WorkspaceUnavailableState({
  title,
  description,
  actionLabel,
  onAction,
  theme,
  icon,
}: WorkspaceUnavailableStateProps) {
  return (
    <div
      data-web-shell-root
      data-web-shell-shadcn
      className={`flex min-h-48 w-full items-center justify-center p-4 ${theme === 'dark' ? 'dark' : ''}`}
    >
      <Empty className="border">
        <EmptyHeader>
          <EmptyMedia variant="icon">{icon ?? <FolderXIcon />}</EmptyMedia>
          <EmptyTitle>{title}</EmptyTitle>
          <EmptyDescription>{description}</EmptyDescription>
        </EmptyHeader>
        {actionLabel && onAction ? (
          <EmptyContent>
            <Button onClick={onAction}>{actionLabel}</Button>
          </EmptyContent>
        ) : null}
      </Empty>
    </div>
  );
}
