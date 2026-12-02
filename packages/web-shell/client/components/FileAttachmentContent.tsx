// 【補足】このファイルの役割: 添付ファイル 1 件分の表示内容（種類アイコン + ファイル名 + 種類ラベル）を描画する。
// 外側のボタンやチップ枠は呼び出し側が持ち、ここは中身だけを返す（React Fragment `<>...</>` を返すのはそのため）。
// 主な呼び出し元: ChatEditor.tsx（送信前の添付チップ）、messages/UserMessage.tsx（送信済みメッセージの添付表示）。
import { FileTypeIcon } from './FileTypeIcon';
import styles from './FileAttachmentContent.module.css';

export function FileAttachmentContent({
  name,
  mimeType,
}: {
  name: string;
  mimeType?: string;
}) {
  // 【補足】ファイル名末尾の拡張子（最後の "." 以降で、"." や "/" "\" を含まない部分）を取り出す。
  // `?.[1]` はオプショナルチェーンで、マッチしなければ undefined になる（Java の null チェック不要の短縮形）。
  // 種類ラベルは「拡張子の大文字 → MIME タイプ → 'FILE'」の順でフォールバックする。
  const extension = /\.([^.\\/]+)$/.exec(name)?.[1];
  const type = extension?.toUpperCase() || mimeType || 'FILE';
  return (
    <>
      <span className={styles.icon}>
        <FileTypeIcon
          name={name}
          mimeType={mimeType}
          size={24}
          aria-hidden="true"
        />
      </span>
      <span className={styles.details}>
        <span className={styles.name} title={name}>
          {name}
        </span>
        <span className={styles.type} title={type}>
          {type}
        </span>
      </span>
    </>
  );
}
