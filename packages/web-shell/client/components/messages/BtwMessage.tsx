// 【補足】このファイルの役割: `/btw`（by the way）コマンドの「脇道の質問」とその回答を表示するコンポーネント。
// /btw はメインの会話を止めずに短い質問を投げる機能で、回答はストリーミングで少しずつ伸びる。
// 主な呼び出し元:
// - ../MessageItem.tsx（メッセージ種別 'btw' のとき、会話ログ内に表示）
// - ../artifacts/ArtifactPanel.tsx（タスク説明「?」ボタンの回答表示。hidePrefix / hideShortcuts を指定）
// 回答部分は ./Markdown.tsx で描画し、末尾への自動スクロール（追従）を自前で実装している。
import { memo, useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { useI18n } from '../../i18n';
import { Markdown } from './Markdown';
import styles from './BtwMessage.module.css';

interface BtwMessageProps {
  question: string;
  answer: string;
  isPending: boolean;
  // 【補足】question=質問文、answer=現時点までの回答（ストリーミング中は途中まで）、
  // isPending=回答生成中なら true。
  /** Task explanations are button-triggered, not a typed /btw command. （タスク説明はボタン操作で起動されるもので、入力された /btw コマンドではない。そのため「/btw 」接頭辞を隠せるようにする） */
  hidePrefix?: boolean;
  // （下の JSDoc の訳）詳細パネル側の複製表示には自分自身のフォーカス可能な領域がない。そのため
  // 入力欄パネル用のキー操作ヒントを出すと、実際にはその時点でフォーカスを持つ別のコントロールに
  // 作用するキーを案内してしまう（例: ヘッダーの「?」上で Enter を押すと質問がやり直される）。
  // だから ArtifactPanel 側ではヒントを隠せるようにしている。
  /** The detail-panel mirror has no focusable surface of its own, so the
   * composer panel's key hints would advertise keys that act on whatever
   * control holds focus (Enter on the header "?" re-asks). */
  hideShortcuts?: boolean;
}

// 【補足】memo() は props が浅い比較で変わらない限り再レンダーを省く React の最適化。
// ストリーミング中は親が頻繁に再レンダーされるため、無関係な更新でのコストを抑える意図【推測】。
export const BtwMessage = memo(function BtwMessage({
  question,
  answer,
  isPending,
  hidePrefix = false,
  hideShortcuts = false,
}: BtwMessageProps) {
  const { t } = useI18n();
  const contentRef = useRef<HTMLDivElement>(null);
  const answerRef = useRef<HTMLDivElement>(null);
  // 【補足】following: ユーザーが末尾付近を見ている間だけ自動スクロール（追従）する、というフラグ。
  // state ではなく useRef にしているのは、値の変化で再レンダーを起こす必要がないため。
  const following = useRef(true);
  const followAnswer = useCallback(() => {
    const content = contentRef.current;
    if (content && following.current) content.scrollTop = content.scrollHeight;
  }, []);

  // 【補足】useLayoutEffect は DOM 更新直後・画面描画前に同期実行されるので、回答が伸びたフレームで
  // ちらつかずに末尾へスクロールできる。さらに ResizeObserver で、Markdown の遅延描画（コードハイライト等）
  // による高さ変化にも追従する。ResizeObserver が無い環境（テストの jsdom など）では何もしない。
  // クリーンアップ関数で disconnect し、アンマウント後の監視リークを防ぐ。
  useLayoutEffect(followAnswer, [answer, isPending, followAnswer]);
  useEffect(() => {
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(followAnswer);
    if (contentRef.current) observer.observe(contentRef.current);
    if (answerRef.current) observer.observe(answerRef.current);
    return () => observer.disconnect();
  }, [followAnswer]);

  // 【補足】onScroll: 末尾から 2px 以内にいれば「追従中」とみなす。ユーザーが上へスクロールして
  // 過去部分を読んでいる間は自動スクロールを止め、読書を邪魔しない。
  // 回答が空でまだ生成中なら「回答中…」表示、それ以外は Markdown で回答を描画する。
  // 下部のショートカット表示は生成中（キャンセル方法）と完了後（閉じ方）で文言を切り替える。
  return (
    <div className={styles.message}>
      <div
        ref={contentRef}
        className={styles.content}
        data-web-shell-btw-content
        onScroll={(event) => {
          const content = event.currentTarget;
          following.current =
            content.scrollHeight - content.clientHeight - content.scrollTop <=
            2;
        }}
      >
        <div className={styles.question}>
          {!hidePrefix && <span className={styles.prefix}>/btw </span>}
          <span>{question}</span>
        </div>
        <div ref={answerRef} className={styles.answer}>
          {isPending && !answer ? (
            <span className={styles.pending}>{t('btw.answering')}</span>
          ) : (
            <Markdown content={answer} />
          )}
        </div>
      </div>
      {!hideShortcuts && (
        <div className={styles.shortcuts}>
          {isPending ? t('btw.shortcuts.pending') : t('btw.shortcuts.done')}
        </div>
      )}
    </div>
  );
});
