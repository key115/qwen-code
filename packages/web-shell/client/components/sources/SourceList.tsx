import { LinkIcon } from 'lucide-react';
import type { WebShellSource } from '../../customization';
import { useI18n } from '../../i18n';
import { FileTypeIcon } from '../FileTypeIcon';
import { sourceKey, sourceLocation, sourceTitle } from './sourceEntries';
import styles from '../panels/EnvironmentPanel.module.css';

// 【補足】このファイルの役割: 情報源（source: エージェントが record_source ツールで記録した URL・
// ワークスペース内ファイル等）と添付ファイル（attachment）の一覧をボタンのリストとして描画する。
// 主な呼び出し元: sources/TurnSources.tsx（ターンごとの情報源ポップオーバー）、
// panels/SourcesSection.tsx（環境パネルの情報源セクション）。
// onOpen が渡されない場合はボタンを無効化する（クリックしても何も起きない）。
// 【補足】アイコンは、リンク型の情報源ならリンクアイコン、それ以外はファイル名/MIME タイプから
// 決まるファイル種別アイコン（FileTypeIcon）。key には sourceEntries.ts の sourceKey() を使う。
export function SourceList({
  entries,
  onOpen,
}: {
  entries: readonly WebShellSource[];
  onOpen?: (entry: WebShellSource) => void;
}) {
  const { t } = useI18n();
  return (
    <ul className={styles.attachmentFiles}>
      {entries.map((entry) => (
        <li key={sourceKey(entry)}>
          <button
            type="button"
            className={styles.attachmentFile}
            title={sourceLocation(entry)}
            aria-label={
              entry.type === 'source'
                ? `${t('sources.open')} ${sourceTitle(entry)}`
                : undefined
            }
            disabled={!onOpen}
            onClick={() => onOpen?.(entry)}
          >
            {entry.type === 'source' && entry.source.kind === 'link' ? (
              <LinkIcon
                size={16}
                strokeWidth={1.7}
                className={styles.attachmentFileIcon}
              />
            ) : (
              <FileTypeIcon
                name={sourceLocation(entry)}
                mimeType={
                  entry.type === 'attachment'
                    ? entry.attachment.mimeType
                    : undefined
                }
                size={16}
                strokeWidth={1.7}
                className={styles.attachmentFileIcon}
                aria-hidden="true"
              />
            )}
            <span className={styles.attachmentFileName}>
              {sourceTitle(entry)}
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}
