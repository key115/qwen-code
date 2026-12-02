// 【補足】このファイルの役割: Insight（インサイトレポート生成）処理の進捗をテキスト風プログレスバーで表示する。
// MessageItem.tsx が insight 進捗メッセージを描画するときに使う。完了時の表示は InsightReady.tsx と同じ CSS を共有する。
import { useState, useEffect } from 'react';
import styles from './InsightProgress.module.css';

// 【補足】進捗データ。progress は 0〜100 のパーセント、stage は現在の段階名、detail は補足情報。
// isComplete / error のどちらかが立つとスピナーを止めて完了・失敗表示に切り替える。
export interface InsightProgressData {
  stage: string;
  progress: number;
  detail?: string;
  isComplete?: boolean;
  error?: string;
}

interface InsightProgressProps {
  progress: InsightProgressData;
}

// 【補足】点字文字を使ったスピナーのアニメーションフレーム（CLI の TUI 表示に合わせた見た目）。
const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧'];

export function InsightProgress({ progress }: InsightProgressProps) {
  const { stage, progress: percent, detail, isComplete, error } = progress;
  const [frame, setFrame] = useState(0);
  // 【補足】バーの全幅は 30 文字。完了分を '█'、残りを '░' で描く。Math.max(0, ...) は
  // percent が範囲外の値でも repeat() に負数を渡して例外にならないようにするため。
  const width = 30;
  const completedWidth = Math.round((percent / 100) * width);
  const remainingWidth = width - completedWidth;
  const bar =
    '█'.repeat(Math.max(0, completedWidth)) +
    '░'.repeat(Math.max(0, remainingWidth));

  // 【補足】進行中のみ 120ms ごとにスピナーのフレームを進める。完了・エラーになったら
  // 依存配列の変化で effect が再実行され、クリーンアップ関数（clearInterval）でタイマーが止まる。
  useEffect(() => {
    if (isComplete || error) return;
    const id = setInterval(() => {
      setFrame((f) => (f + 1) % SPINNER_FRAMES.length);
    }, 120);
    return () => clearInterval(id);
  }, [isComplete, error]);

  if (error) {
    return (
      <div className={`${styles.progress} ${styles.error}`}>
        <span className={styles.icon}>✕</span>
        <span className={styles.stage}>{stage}</span>
        <div className={styles.detail}>{error}</div>
      </div>
    );
  }

  if (isComplete) {
    return (
      <div className={`${styles.progress} ${styles.done}`}>
        <span className={styles.icon}>✓</span>
        <span className={styles.stage}>{stage}</span>
      </div>
    );
  }

  return (
    <div className={styles.progress}>
      <span className={styles.spinner}>{SPINNER_FRAMES[frame]}</span>
      <span className={styles.bar}>{bar}</span>
      <span className={styles.stage}>
        {stage}
        {detail ? ` (${detail})` : ''}
      </span>
    </div>
  );
}
