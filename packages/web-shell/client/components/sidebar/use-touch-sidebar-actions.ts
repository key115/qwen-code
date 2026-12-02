// 【補足】このファイルの役割: タッチ操作主体の端末（スマホ・タブレット）かどうかを CSS メディアクエリで判定し、
// サイドバーの行アクションをホバーメニューではなくアクションシート（下からせり上がるメニュー）で出すかを決めるフック。
// WebShellSidebar.tsx から呼ばれる。
import { useEffect, useState } from 'react';
import { TOUCH_COMPOSER_QUERY } from '../../hooks/useIsTouchComposer';

// Match coarse primary pointers (phones, tablets, and Apple Pencil hover iPads)
// without tripping on headless Linux desktop Chromium which reports
// `hover: none` alongside `pointer: fine`.
// 主ポインターが粗い（coarse）端末（スマホ、タブレット、Apple Pencil でホバーできる iPad）に一致させる。
// `hover: none` と `pointer: fine` を同時に報告するヘッドレスな Linux デスクトップ版 Chromium には反応しないようにしている。
export const TOUCH_SIDEBAR_MEDIA_QUERY = '(pointer: coarse)';

export interface TouchSidebarActionsState {
  isTouchActions: boolean;
  useActionSheet: boolean;
}

// 【補足】現時点でのメディアクエリ一致状態。新しいクエリと、従来の TOUCH_COMPOSER_QUERY
// （'(hover: none) and (pointer: coarse)'）のどちらかに一致すればタッチ端末とみなす。
// SSR やテスト環境など matchMedia が無い場合は false。
function matchesTouchSidebarMedia(): boolean {
  if (
    typeof window === 'undefined' ||
    typeof window.matchMedia !== 'function'
  ) {
    return false;
  }
  return (
    window.matchMedia(TOUCH_SIDEBAR_MEDIA_QUERY).matches ||
    window.matchMedia(TOUCH_COMPOSER_QUERY).matches
  );
}

// 【補足】mobileOpen: モバイル用にサイドバーがドロワー表示されている場合は、メディアクエリに関係なくタッチ扱いにする。
export function useTouchSidebarActions(
  mobileOpen = false,
): TouchSidebarActionsState {
  const [matchesTouchMedia, setMatchesTouchMedia] = useState(
    matchesTouchSidebarMedia,
  );

  // 【補足】メディアクエリの変化（画面回転、外部マウス接続など）を購読し、状態を追従させる。
  // useEffect の戻り値（クリーンアップ関数）でアンマウント時にリスナーを解除する。
  useEffect(() => {
    if (
      typeof window === 'undefined' ||
      typeof window.matchMedia !== 'function'
    ) {
      return;
    }
    const broadMedia = window.matchMedia(TOUCH_SIDEBAR_MEDIA_QUERY);
    const legacyMedia = window.matchMedia(TOUCH_COMPOSER_QUERY);
    let broadMatches = broadMedia.matches;
    let legacyMatches = legacyMedia.matches;
    const sync = () => setMatchesTouchMedia(broadMatches || legacyMatches);
    sync();
    const onBroadChange = (event: MediaQueryListEvent) => {
      broadMatches = event.matches;
      sync();
    };
    const onLegacyChange = (event: MediaQueryListEvent) => {
      legacyMatches = event.matches;
      sync();
    };
    // 【補足】古い Safari などは addEventListener('change') を持たないので、非推奨の addListener にフォールバックする。
    const subscribe = (
      mql: MediaQueryList,
      listener: (event: MediaQueryListEvent) => void,
    ) => {
      if (typeof mql.addEventListener === 'function') {
        mql.addEventListener('change', listener);
        return () => mql.removeEventListener('change', listener);
      }
      mql.addListener?.(listener);
      return () => mql.removeListener?.(listener);
    };
    const unsubscribeBroad = subscribe(broadMedia, onBroadChange);
    const unsubscribeLegacy = subscribe(legacyMedia, onLegacyChange);
    return () => {
      unsubscribeBroad();
      unsubscribeLegacy();
    };
  }, []);

  const isTouchActions = mobileOpen || matchesTouchMedia;
  return {
    isTouchActions,
    useActionSheet: isTouchActions,
  };
}
