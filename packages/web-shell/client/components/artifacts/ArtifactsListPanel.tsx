import type { DaemonSessionArtifact } from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { FileTypeIcon } from '../FileTypeIcon';
import { Skeleton } from '../ui/skeleton';
import { artifactDisplayName } from './artifactUtils';
import styles from './ArtifactsListPanel.module.css';

// 【補足】このファイルの役割: Web Shell 右パネルの「成果物（artifacts）」タブの中身を描画する。
// セッション中にエージェントが生成・変更したファイル等（DaemonSessionArtifact）を一覧表示し、
// クリックで個別の成果物タブを開く。
// 主な呼び出し元: packages/web-shell/client/components/artifacts/ArtifactPanel.tsx
// （activeTab.kind === 'artifacts' のとき <ArtifactsListPanel> を描画）。
// 一覧を開く処理は packages/web-shell/client/App.tsx の openArtifactsListPanel()。

// 【補足】props の型。`readonly X[]` は配列を変更不可として受け取る TypeScript の指定
// （Java の Collections.unmodifiableList に近いが、コンパイル時のみの制約）。
// `loading?:` の `?` は省略可能プロパティ。
interface ArtifactsListPanelProps {
  artifacts: readonly DaemonSessionArtifact[];
  loading?: boolean;
  onOpenArtifact?: (artifactId: string) => void;
}

/**
 * Session artifact list shown as a right-panel tab. The list reads the live
 * `artifacts` prop rather than a tab payload, so the tab stays serializable and
 * never shows a stale snapshot.
 *
 * 日本語
 * セッションの成果物一覧を右パネルのタブとして表示する。一覧はタブのペイロード（payload）ではなく
 * 生きている `artifacts` プロパティを読むため、タブ情報はシリアライズ可能なまま保たれ、
 * 古いスナップショットが表示されることもない。
 *
 * 【補足】描画は 3 通り: (1) loading 中はスケルトン（読み込み中の仮表示）、
 * (2) 0 件なら空メッセージ、(3) それ以外は成果物ごとのボタン一覧。
 */
export function ArtifactsListPanel({
  artifacts,
  loading = false,
  onOpenArtifact,
}: ArtifactsListPanelProps) {
  // 【補足】t は i18n（多言語化）の翻訳関数。キー文字列から表示文言を引く。
  const { t } = useI18n();

  if (loading) {
    return (
      <ul
        className={styles.files}
        data-testid="artifacts-list-skeleton"
        role="status"
        aria-label={t('common.loading')}
      >
        {[72, 88, 64].map((width) => (
          <li key={width} className={styles.file}>
            <Skeleton className="size-4 shrink-0 rounded-sm" />
            <Skeleton className="h-4" style={{ width: `${width}%` }} />
          </li>
        ))}
      </ul>
    );
  }

  if (artifacts.length === 0) {
    return (
      <p className={styles.emptyDescription} data-testid="artifacts-list-empty">
        {t('environment.artifactsEmpty')}
      </p>
    );
  }

  return (
    <ul className={styles.files} data-testid="artifacts-list">
      {artifacts.map((artifact) => {
        // 【補足】表示名はワークスペース上のファイル名 → タイトル → 'Artifact' の順で決まる
        // （artifactUtils.ts の artifactDisplayName）。onOpenArtifact?.() はオプショナルチェーン呼び出しで、
        // コールバック未指定なら何もしない。
        const displayName = artifactDisplayName(artifact);
        return (
          <li key={artifact.id}>
            <button
              type="button"
              className={styles.file}
              title={displayName}
              onClick={() => onOpenArtifact?.(artifact.id)}
            >
              <FileTypeIcon
                name={artifact.workspacePath ?? artifact.title}
                mimeType={artifact.mimeType}
                size={16}
                strokeWidth={1.7}
                className={styles.fileIcon}
                aria-hidden
              />
              <span className={styles.artifactFileName}>{displayName}</span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}
