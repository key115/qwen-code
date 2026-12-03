// 【補足】このファイルの役割: 外部 URL へのリンククリックを、デスクトップシェル
// （パッケージ化されたアプリの webview）では明示的な「外部で開く」処理に差し替える
// onClick ハンドラーを返すフック。
// 主な利用側: client/components/SessionPrBadge.tsx、client/components/ToastHost.tsx、
// client/components/channels/ChannelEventsPage.tsx など。
// 実際に開く処理は client/utils/externalOpen の openExternalUrl()。
import { useCallback } from 'react';
import type { MouseEvent } from 'react';
import { useI18n } from '../i18n';
import { requestToast } from '../components/ToastHost';
import { useWebShellPortalRoot } from '../portalRoot';
import { extractErrorDetail } from '../utils/errorDetail';
import {
  isDesktopShell,
  isExternalOpenUrl,
  openExternalUrl,
} from '../utils/externalOpen';

/**
 * Opens external link clicks through the shell's explicit desktop opener.
 *
 * The desktop webview's implicit `target="_blank"` handling can silently
 * drop new-window requests, so anchored external URLs should be routed
 * through this handler in the packaged shell; failures surface as error
 * toasts. Plain browsers keep native anchor behavior (the handler is a
 * no-op there).
 *
 * 日本語
 * 外部リンクのクリックを、シェルの明示的なデスクトップ用オープナー経由で開く。
 *
 * デスクトップ webview の暗黙的な `target="_blank"` 処理は新規ウィンドウ要求を
 * 黙って捨てることがあるため、パッケージ版シェルではアンカー付きの外部 URL を
 * このハンドラー経由にすべきである。失敗はエラートーストとして表示する。
 * 通常のブラウザではアンカー本来の挙動を維持する（そこではハンドラーは何もしない）。
 * 【補足】条件を満たす場合のみ `event.preventDefault()` でブラウザ既定の遷移を止める。
 * openExternalUrl() は Promise を返し、失敗時は catch でトーストを出す（await しない）。
 */
export function useExternalLinkOpener() {
  const { t } = useI18n();
  // Scope the failure toast to this shell: an unscoped dispatch is dropped
  // when a host page mounts several shells and nothing holds focus.
  // 失敗トーストの表示先をこのシェルに限定する。スコープ指定なしの通知は、
  // ホストページが複数のシェルをマウントしていて、どこにもフォーカスがないときに破棄される。
  const toastScope = useWebShellPortalRoot();
  return useCallback(
    (event: MouseEvent<HTMLAnchorElement>, url: string | undefined) => {
      if (!url || !isExternalOpenUrl(url) || !isDesktopShell()) return;
      event.preventDefault();
      openExternalUrl(url).catch((error: unknown) => {
        requestToast(
          'error',
          t('common.openFailed', { message: extractErrorDetail(error) }),
          toastScope,
        );
      });
    },
    [t, toastScope],
  );
}
