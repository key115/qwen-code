import { useMemo } from 'react';
import { useI18n } from '../i18n';
import styles from './Tips.module.css';

// 【補足】このファイルの役割: 「Tip: …」のような使い方のヒントを 1 件ランダムに表示する小さな
// コンポーネント。ヒント文は i18n の 'tips.items' キー（i18n-zh-cn.ts など各言語ファイル）に
// '|' 区切りの 1 文字列として格納されており、ここで配列に分割する。
// 【推測】基準コミット時点では client 内に import している箇所が見つからず、
// 埋め込みホスト向けの公開部品か過去の名残と思われる。

// 【補足】配列から 1 件を一様ランダムに選ぶ。空配列だと tips[0] が undefined になるため
// `??`（null 合体演算子: 左辺が null/undefined のときだけ右辺を使う）で空文字に落とす。
function pickTip(tips: string[]): string {
  return tips[Math.floor(Math.random() * tips.length)] ?? '';
}

export function Tips() {
  const { t } = useI18n();
  // 【補足】useMemo で、言語（t 関数）が変わらない限り再レンダー時もヒントを引き直さない。
  // これが無いと再描画のたびに表示中のヒントが別のものに入れ替わってしまう。
  const tips = useMemo(() => t('tips.items').split('|'), [t]);
  const tip = useMemo(() => pickTip(tips), [tips]);

  return (
    <div className={styles.line}>
      <span className={styles.label}>{t('welcome.tipLabel')}</span>
      <span className={styles.text}>{tip}</span>
    </div>
  );
}
