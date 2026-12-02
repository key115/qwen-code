import { useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { RefreshCwIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import { useExternalLinkOpener } from '../../hooks/useExternalLinkOpener';
import { sanitizeControlChars } from '../messages/toolFormatting';
import { LineStats } from './LineStats';
import { useChangeOverview } from './useChangeOverview';
import type { ChangeOverviewUnit } from './change-overview';
import styles from './ChangeOverviewPanel.module.css';

// 【補足】このファイルの役割: 右パネルの「変更概要（change overview）」タブを描画する。
// ワークスペースの git 変更を「未コミット」「セッションに紐づく PR」「コミット」という単位（unit）ごとの
// タブ（チップ）として並べ、選択中の単位について変更ファイル一覧と追加/削除行数を表示する。
// データ取得は ./useChangeOverview.ts の useChangeOverview() フック（git / gh 経由、読み取り専用）が担う。
// 主な呼び出し元: ./ArtifactPanel.tsx（activeTab.kind === 'change_overview'）。
// タブを開く処理は packages/web-shell/client/App.tsx の openChangeOverviewPanel()。

// 【補足】単位の種類ごとのタブ表示名。ChangeOverviewUnit は kind で判別する判別共用体
// （discriminated union）。switch で全ケースを網羅しているので、末尾に return が無くても型エラーにならない。

function unitLabel(unit: ChangeOverviewUnit, uncommittedLabel: string): string {
  switch (unit.kind) {
    case 'uncommitted':
      return uncommittedLabel;
    case 'pr':
      return unit.title;
    case 'commit':
      return unit.shortSha;
  }
}

// 【補足】PR の変更ファイル一覧を取得できなかった場合のメッセージキーを、失敗原因
// （'cli' = gh CLI が使えない、'route' = デーモン側のルート未対応、など）から選ぶ。
// `Extract<Union, { kind: 'pr' }>` はユニオン型から kind が 'pr' の型だけを取り出すユーティリティ型。
function unavailableMessageKey(
  unit: Extract<ChangeOverviewUnit, { kind: 'pr' }>,
): string {
  switch (unit.unavailableCause) {
    case 'cli':
      return 'changeOverview.prUnavailableCli';
    case 'route':
      return 'changeOverview.prUnavailableRoute';
    default:
      return 'changeOverview.prUnavailable';
  }
}

// 【補足】workspaceCwd: 対象ワークスペースのディレクトリ。sessionId: PR 紐づけの判定に使うセッション ID（任意）。
export function ChangeOverviewPanel({
  workspaceCwd,
  sessionId,
}: {
  workspaceCwd: string;
  sessionId?: string;
}) {
  const { t } = useI18n();
  const openExternalLink = useExternalLinkOpener();
  const {
    gitAvailable,
    loadFailed,
    loading,
    units,
    commitsTruncated,
    refresh,
  } = useChangeOverview(workspaceCwd, sessionId);
  // 【補足】選択中の単位 ID。初期値は未コミット変更。見つからなければ先頭の単位にフォールバックする。
  const [selectedId, setSelectedId] = useState<string>('uncommitted');

  const selected = useMemo(
    () => units.find((unit) => unit.id === selectedId) ?? units[0],
    [units, selectedId],
  );

  const selectedUnavailable =
    selected?.kind === 'pr' && selected.state === 'unavailable';

  // The tablist only renders with units; the body must not advertise an orphan
  // tabpanel in the loading/error/empty/non-git states (no tab to label it).
  // 日本語
  // タブ一覧（tablist）は単位があるときだけ描画される。読み込み中・エラー・空・git 管理外の状態では、
  // 本体が孤立した tabpanel を名乗ってはならない（ラベル付けするタブが存在しないため）。
  const hasTabs = gitAvailable && units.length > 0;

  // Roving tabindex: only the selected tab is in the tab order; Arrow/Home/End
  // move focus and selection together (automatic activation), wrapping at the
  // ends, so the scope selector is a keyboard-operable tab widget (D4-1).
  // 日本語
  // ローヴィング tabindex（roving tabindex）: 選択中のタブだけが Tab キーの移動順に入る。
  // 矢印キー / Home / End でフォーカスと選択を同時に移動し（自動アクティベーション）、端では折り返す。
  // これにより範囲選択がキーボード操作可能なタブウィジェットになる（D4-1）。
  // 【補足】tabRefs は単位 ID → ボタン要素の Map。useRef に入れることで再描画をまたいで保持し、
  // キー操作時に対象ボタンへ focus() するために使う。
  const tabRefs = useRef(new Map<string, HTMLButtonElement>());
  const handleTabKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) => {
    // Leave modified keys to the browser: Alt+Left/Right is Back/Forward and
    // Ctrl+Home/End scrolls the document; swallowing them here would turn
    // navigation into a scope change.
    // 日本語
    // 修飾キー付きの操作はブラウザに任せる。Alt+←/→ は戻る/進む、Ctrl+Home/End は文書のスクロールであり、
    // ここで横取りするとページ移動が範囲切り替えになってしまう。
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    let next: number;
    switch (event.key) {
      case 'ArrowRight':
        next = (index + 1) % units.length;
        break;
      case 'ArrowLeft':
        next = (index - 1 + units.length) % units.length;
        break;
      case 'Home':
        next = 0;
        break;
      case 'End':
        next = units.length - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    const unit = units[next];
    setSelectedId(unit.id);
    const tab = tabRefs.current.get(unit.id);
    tab?.focus({ preventScroll: true });
    // The chip row scrolls horizontally; bring the newly selected chip into
    // view so keyboard navigation past the visible strip is not clipped.
    // 日本語
    // チップの行は横スクロールする。新たに選択したチップを表示範囲に入れ、
    // 見えている範囲を超えてキーボード移動しても隠れないようにする。
    tab?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  };

  // The toolbar (with Refresh) stays mounted in every state so a transient or
  // non-git verdict is always recoverable without closing the tab.
  // 日本語
  // ツールバー（更新ボタンを含む）はどの状態でもマウントしたままにし、一時的なエラーや
  // 「git 管理外」の判定からもタブを閉じずに回復できるようにする。
  //
  // （下の JSX コメントの訳）選択中の単位ごとに key を付けているので、範囲を切り替えると
  // スクロール領域が再マウントされ、前の単位のスクロール位置を引き継がずにリセットされる。
  // 【補足】本体の表示は次の優先順で分岐する: git 管理外 → 読み込み失敗 → 初回読み込み中 →
  // 単位なし（空）→ 選択単位の詳細（PR 取得不可メッセージ / 空 / ファイル一覧）。
  // ファイルパスやコミット件名は sanitizeControlChars で制御文字を除去してから表示する
  // （端末エスケープ等の混入対策）。
  return (
    <div className={styles.root} aria-busy={loading}>
      <div className={styles.toolbar}>
        <span className={styles.toolbarTitle}>{t('changeOverview.title')}</span>
        <button
          type="button"
          className={styles.refreshButton}
          onClick={refresh}
          disabled={loading}
          aria-label={t('changeOverview.refresh')}
          title={t('changeOverview.refresh')}
        >
          <RefreshCwIcon size={14} />
        </button>
      </div>

      {hasTabs && (
        <div
          className={styles.scopeRow}
          role="tablist"
          aria-label={t('changeOverview.title')}
        >
          {units.map((unit, index) => {
            const badgeHidden =
              unit.kind === 'commit' ||
              (unit.kind === 'pr' && unit.state === 'unavailable');
            const isSelected = selected?.id === unit.id;
            return (
              <button
                key={unit.id}
                ref={(el) => {
                  if (el) tabRefs.current.set(unit.id, el);
                  else tabRefs.current.delete(unit.id);
                }}
                type="button"
                role="tab"
                id={`change-overview-tab-${unit.id}`}
                aria-selected={isSelected}
                aria-controls="change-overview-tabpanel"
                tabIndex={isSelected ? 0 : -1}
                className={`${styles.scopeChip} ${
                  isSelected ? styles.scopeChipActive : ''
                }`}
                onClick={() => setSelectedId(unit.id)}
                onKeyDown={(event) => handleTabKeyDown(event, index)}
                title={
                  unit.kind === 'commit'
                    ? sanitizeControlChars(unit.subject)
                    : undefined
                }
              >
                <span className={styles.scopeChipLabel}>
                  {unitLabel(unit, t('changeOverview.uncommitted'))}
                </span>
                {!badgeHidden && (
                  <span className={styles.scopeBadge}>{unit.filesCount}</span>
                )}
              </button>
            );
          })}
        </div>
      )}

      {gitAvailable && commitsTruncated && (
        <div className={styles.commitsNote}>
          {t('changeOverview.hiddenCommits')}
        </div>
      )}

      {/* Keyed per selected unit so switching scope remounts the scroll region
          and resets its offset instead of inheriting the previous scroll. */}
      <div
        className={styles.body}
        key={selected?.id ?? 'none'}
        role={hasTabs ? 'tabpanel' : undefined}
        id={hasTabs ? 'change-overview-tabpanel' : undefined}
        aria-labelledby={
          hasTabs && selected ? `change-overview-tab-${selected.id}` : undefined
        }
        tabIndex={hasTabs ? 0 : undefined}
      >
        {!gitAvailable ? (
          <div className={styles.message}>{t('changeOverview.notGit')}</div>
        ) : loadFailed ? (
          <div className={styles.message}>{t('changeOverview.loadFailed')}</div>
        ) : loading && units.length === 0 ? (
          <div className={styles.message}>{t('changeOverview.loading')}</div>
        ) : !selected ? (
          <div className={styles.message}>{t('changeOverview.empty')}</div>
        ) : (
          <>
            <div className={styles.scaleHeader}>
              <span className={styles.scaleTitle}>
                {selected.kind === 'commit'
                  ? sanitizeControlChars(selected.subject)
                  : unitLabel(selected, t('changeOverview.uncommitted'))}
              </span>
              {!selectedUnavailable && (
                <>
                  <span>
                    {t('changeOverview.files', { count: selected.filesCount })}
                  </span>
                  <LineStats
                    additions={selected.additions}
                    deletions={selected.deletions}
                    className={styles.lineStats}
                    additionsClassName={styles.additions}
                    deletionsClassName={styles.deletions}
                  />
                </>
              )}
              {selected.kind === 'pr' && selected.url && (
                <a
                  href={selected.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={styles.prLink}
                  onClick={(event) => openExternalLink(event, selected.url)}
                >
                  {t('changeOverview.openPr')}
                </a>
              )}
            </div>

            {selectedUnavailable ? (
              <div className={styles.message}>
                {t(
                  unavailableMessageKey(
                    selected as Extract<ChangeOverviewUnit, { kind: 'pr' }>,
                  ),
                )}
              </div>
            ) : selected.files.length === 0 && selected.hiddenCount === 0 ? (
              <div className={styles.message}>{t('changeOverview.empty')}</div>
            ) : selected.files.length > 0 ? (
              <div className={styles.fileList}>
                {selected.files.map((file) => (
                  <div key={file.path} className={styles.fileRow}>
                    <span
                      className={styles.filePath}
                      title={sanitizeControlChars(file.path)}
                    >
                      {sanitizeControlChars(file.path)}
                    </span>
                    {file.isBinary ? (
                      <span className={styles.fileBinary}>~</span>
                    ) : (
                      <LineStats
                        additions={file.additions}
                        deletions={file.deletions}
                        className={`${styles.lineStats} ${styles.fileStats}`}
                        additionsClassName={styles.additions}
                        deletionsClassName={styles.deletions}
                      />
                    )}
                  </div>
                ))}
              </div>
            ) : null}

            {selected.hiddenCount > 0 && (
              <div className={styles.hiddenNote}>
                {t('changeOverview.hiddenFiles', {
                  count: selected.hiddenCount,
                })}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
