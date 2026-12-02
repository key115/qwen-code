/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Managed モード（managed-agent-server 経由でエージェントを動かすモード）用の
// 「ローカルファイル接続」ボタンとポップオーバー。ブラウザの File System Access API で選んだ手元の
// ディレクトリを、エージェントがツールで読み書きできるように橋渡し（bridge）する。
// 接続処理そのものは local-files/useManagedLocalFilesBridge.ts（HTTP 登録 + SSE 下り + POST 応答）が担い、
// 表示パネルはデーモンモード用 LocalFilesControl.tsx と共通の LocalFilesPanel.tsx を使う。
// managed/ManagedSessionsPage.tsx から呼ばれる。
import { useId, useState } from 'react';
import { FolderOpenIcon } from 'lucide-react';
import { useI18n } from '../i18n';
import { useManagedLocalFilesBridge } from '../local-files/useManagedLocalFilesBridge';
import type { ManagedFetch } from '../local-files/managed-client-files-bridge';
import type { ManagedAgentProvider } from './managed/managed-agent-provider';
import {
  LocalFilesPanel,
  getLocalFilesDotClass,
  getLocalFilesTooltip,
} from './LocalFilesPanel';
import { requestToast } from './ToastHost';
import { useWebShellPortalRoot } from '../portalRoot';
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover';
import { cn } from '@/lib/utils';

export interface ManagedLocalFilesControlProps {
  provider: ManagedAgentProvider;
  sessionId: string | undefined;
  triggerClassName: string;
  /** Bound session title, shown while connected when known. （接続先セッションのタイトル。分かっていれば接続中に表示する） */
  sessionName?: string;
}

/**
 * The Managed-mode local files entry. Unlike the daemon control it has no
 * workspace route or ACP re-warm: the provider supplies an authenticated
 * HTTP/SSE transport, and the entry is withheld entirely when the deployment
 * does not expose client files.
 *
 * 日本語
 * Managed モードのローカルファイル入口。デーモン版のコントロールと違い、ワークスペースのルートや
 * ACP の再ウォームアップ（re-warm）は無い: 認証済みの HTTP/SSE トランスポートはプロバイダーが提供し、
 * デプロイがクライアントファイル機能を公開していない場合は入口自体を出さない。
 */
export function ManagedLocalFilesControl({
  provider,
  sessionId,
  triggerClassName,
  sessionName,
}: ManagedLocalFilesControlProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const stateDescriptionId = useId();
  // Own the toast dispatch scope so the notice lands in this shell even when
  // focus sits elsewhere (or nowhere) in the host document.
  // トースト通知の送り先スコープを自分で持ち、ホスト文書内のフォーカスが別の場所にある
  // （あるいはどこにも無い）場合でも、通知がこのシェル内に表示されるようにする。
  const toastScope = useWebShellPortalRoot();

  // 【補足】プロバイダーがクライアントファイル用トランスポートを持たない場合でも、React フックは
  // 条件分岐の前に毎回同じ順序で呼ぶ必要がある（Rules of Hooks）。そのため常に 503 を返すダミー fetch で
  // フックを呼んでおき、その後 transport が無ければ何も描画しない（return null）。
  // `as unknown as ManagedFetch` は型を強制変換する二段キャスト（Java のキャストより緩く、実行時チェックは無い）。
  const transport = provider.clientFiles?.transport();
  const unavailableFetch = (async () =>
    new Response(null, { status: 503 })) as unknown as ManagedFetch;
  const { status, connect, disconnect } = useManagedLocalFilesBridge({
    sessionId,
    baseUrl: transport?.baseUrl ?? '',
    fetch: transport?.fetch ?? unavailableFetch,
  });

  if (!transport) return null;

  // 【補足】トリガーボタン右下の状態ドット（色は接続状態で変わる）と、スクリーンリーダー向けの状態説明。
  const dotClass = getLocalFilesDotClass(status);
  const stateDescription = getLocalFilesTooltip(status, t);

  const control = (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={cn('relative', triggerClassName)}
          aria-label={t('localFiles.trigger')}
          aria-describedby={stateDescriptionId}
          title={stateDescription}
        >
          <FolderOpenIcon size={16} strokeWidth={1.2} aria-hidden="true" />
          <span id={stateDescriptionId} className="sr-only">
            {stateDescription}
          </span>
          {dotClass ? (
            <span
              aria-hidden="true"
              className={cn(
                'absolute right-1 bottom-1 h-1.5 w-1.5 rounded-full',
                dotClass,
              )}
            />
          ) : null}
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        className="w-80"
        data-web-shell-local-files-panel
      >
        <LocalFilesPanel
          status={status}
          onConnect={() => void connect()}
          onDisconnect={disconnect}
          onOpenInNewTab={() => {
            window.open(window.location.href, '_blank', 'noopener');
          }}
          onChangeDirectory={() => {
            void connect({ forcePicker: true }).then((result) => {
              // A failed re-pick keeps the running bridge connected, but the
              // click must not be silent (R1-5).
              // ディレクトリの選び直しに失敗しても動作中のブリッジは接続されたままだが、
              // クリックに対して何の反応もないのはいけない（R1-5）。
              // 【補足】R1-5 はレビュー指摘の番号と思われる【推測】。
              if (result?.kind === 'repick-failed') {
                requestToast(
                  'error',
                  t('localFiles.changeDirectoryFailed'),
                  toastScope,
                );
              }
            });
          }}
          sessionName={sessionName}
        />
      </PopoverContent>
    </Popover>
  );

  return control;
}
