import { memo } from 'react';
import { parseUnifiedDiff } from '../../../utils/unifiedDiff';
import styles from './DiffView.module.css';

// 【補足】このファイルの役割: unified diff 形式の文字列（ファイル編集ツールの差分）を
// 行番号・+/- マーカー付きで表示する React コンポーネント。
// - 呼び出し元: messages/ToolGroup.tsx（編集系ツールの結果表示）、messages/ToolApproval.tsx
//   （編集の承認カードでの差分プレビュー）など。
// - diff 文字列の解析は utils/unifiedDiff.ts の parseUnifiedDiff() に委譲している。

interface DiffViewProps {
  // 【補足】表示する unified diff 文字列。空文字なら何も描画しない。
  diff: string;
  /**
   * The surrounding region scrolls instead of the line list (floating
   * approval card): the list fills that region with its full height instead
   * of capping itself at 400px with a nested scrollbar.
   *
   * 日本語
   * 行リスト自体ではなく周囲の領域がスクロールする場合（フローティングの承認カード）に指定する。
   * true のとき、行リストは高さ 400px で打ち切ってネストしたスクロールバーを出す代わりに、
   * その領域いっぱいに全高で広がる。
   */
  fillScrollRegion?: boolean;
}

// 【補足】memo() で包むと props が変わらない限り再描画をスキップする（React の最適化）。
// 長い差分の再解析・再描画を、親の再レンダーのたびに行わないため。
export const DiffView = memo(function DiffView({
  diff,
  fillScrollRegion = false,
}: DiffViewProps) {
  if (!diff) return null;

  // 【補足】lines: 表示用の行配列（type は add/del/header/context 等、旧/新行番号付き）、
  // additions/deletions: 追加・削除行数（ヘッダーの +N / -N 表示用）。
  const { lines, additions, deletions } = parseUnifiedDiff(diff);

  // 【補足】各行の CSS クラスは type 名の先頭を大文字にして `line` に連結して決める
  // （例: 'add' → styles.lineAdd、'del' → styles.lineDel）。行番号は旧ファイル側を優先し、
  // 無ければ新ファイル側（追加行）を表示する。header 行には番号もマーカーも出さない。
  return (
    <div className={styles.view}>
      <div className={styles.stats}>
        {additions > 0 && <span className={styles.statAdd}>+{additions}</span>}
        {deletions > 0 && <span className={styles.statDel}>-{deletions}</span>}
      </div>
      <div
        className={
          fillScrollRegion
            ? `${styles.lines} ${styles.linesFill}`
            : styles.lines
        }
        tabIndex={0}
        aria-label="File diff"
      >
        {lines.map((line, i) => (
          <div
            key={i}
            className={`${styles.line} ${styles[`line${line.type[0].toUpperCase()}${line.type.slice(1)}`]}`}
          >
            <span className={styles.lineNo}>
              {line.type === 'header' ? '' : (line.oldLine ?? line.newLine)}
            </span>
            <span className={styles.marker}>
              {line.type === 'add'
                ? '+'
                : line.type === 'del'
                  ? '-'
                  : line.type === 'header'
                    ? ''
                    : ' '}
            </span>
            <span className={styles.content}>{line.content}</span>
          </div>
        ))}
      </div>
    </div>
  );
});
