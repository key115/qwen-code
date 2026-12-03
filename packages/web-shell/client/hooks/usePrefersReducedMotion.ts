// 【補足】このファイルの役割: OS/ブラウザの「視差効果を減らす」設定
// （CSS メディアクエリ prefers-reduced-motion）を React の状態として返すフック。
// 主な利用側: client/App.tsx（アニメーションの有無の切り替え）。
// 設定が変わると change イベントで追従する。
import { useEffect, useState } from 'react';

const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';

function getPreference() {
  return (
    typeof window !== 'undefined' &&
    window.matchMedia(REDUCED_MOTION_QUERY).matches
  );
}

export function usePrefersReducedMotion() {
  const [reducedMotion, setReducedMotion] = useState(getPreference);

  useEffect(() => {
    const media = window.matchMedia(REDUCED_MOTION_QUERY);
    const update = () => setReducedMotion(media.matches);
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);

  return reducedMotion;
}
