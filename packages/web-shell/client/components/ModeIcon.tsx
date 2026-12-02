import autoIconUrl from '../assets/icons/auto.svg';
import defaultIconUrl from '../assets/icons/default.svg';
import editIconUrl from '../assets/icons/edit.svg';
import planIconUrl from '../assets/icons/plan.svg';
import yoloIconUrl from '../assets/icons/yolo.svg';
import { cssUrlVar } from '../utils/cssUrlVar';
import styles from './ModeIcon.module.css';

// 【補足】このファイルの役割: 承認モード（approval mode: auto / auto-edit / default / plan / yolo）
// に対応するアイコンを表示する小さなコンポーネント。
// 主な呼び出し元: components/ChatEditor.tsx（入力欄のモード切替）、
// components/dialogs/ApprovalModeDialog.tsx、components/composer/AddMenu.tsx。
// SVG はバンドラ（Vite）の import により URL 文字列として取り込まれる。

// 【補足】モード名 → アイコン URL の対応表。Record<string, string> は Java の Map<String, String> に近い
// オブジェクト型。未知のモード名では undefined が返る。
const modeIconUrls: Record<string, string> = {
  auto: autoIconUrl,
  'auto-edit': editIconUrl,
  default: defaultIconUrl,
  plan: planIconUrl,
  yolo: yoloIconUrl,
};

export function ModeIcon({ mode }: { mode: string }) {
  const iconUrl = modeIconUrls[mode];

  // 【補足】既知のモードは CSS 変数 --mode-icon-url に URL を渡し、ModeIcon.module.css の
  // mask（SVG をマスク画像として使い背景色 currentColor で塗る）で描画する。
  // これにより <img> と違いアイコン色が文字色（テーマ）に追従する。
  // 未知のモードは汎用のインライン SVG アイコンにフォールバックする。
  if (iconUrl) {
    return (
      <span
        className={styles.icon}
        style={cssUrlVar('--mode-icon-url', iconUrl)}
        aria-hidden="true"
      />
    );
  }

  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path
        d="M6 18c.7-2.7 2.2-4 4.5-4H12M7 6h10M7 10h7M17.5 14.5l2 2-2 2"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
