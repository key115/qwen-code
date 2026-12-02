// 【補足】このファイルの役割: チャットの各ターン（AI の応答）の末尾に表示する「成果（Turn Outputs）」カード群。
// 1. そのターンで編集・作成したファイルの一覧（差分レビューを開くボタン付き）
// 2. そのターンで登録された成果物（artifact）のカード（プレビュー／開く／ダウンロード）
// 3. そのターンで作成されたスケジュールタスク（cron）のカード
// components/MessageList.tsx から <TurnOutputs ... /> として描画される。カードを押したときの
// 「右パネルで開く」要求は TurnOutputOpenRequest 型で表し、App.tsx の handleTurnOutputOpen が処理する。
// ほかに、成果物のプレビュー可否・外部 URL 判定などのヘルパー関数も export しており、他のパネルから再利用される。

import { useWebShellCustomization } from '../../customization';
import type {
  DaemonBackgroundTurn,
  DaemonSessionArtifact,
} from '@qwen-code/sdk/daemon';
import type { ACPToolCall } from '../../adapters/types';
import { DownloadIcon, EyeIcon, SquareArrowOutUpRightIcon } from 'lucide-react';
import { memo, useEffect, useRef, useState } from 'react';
import { useExternalLinkOpener } from '../../hooks/useExternalLinkOpener';
import { useI18n } from '../../i18n';
import { extractErrorDetail } from '../../utils/errorDetail';
import { isExternalOpenUrl } from '../../utils/externalOpen';
import { describeCron } from '../dialogs/scheduledTasksSchedule';
import {
  artifactDisplayName,
  formatArtifactSize,
  downloadWorkspaceFile,
  getArtifactImageMimeType,
  getArtifactTypeLabel,
  getImageMimeTypeFromPath,
  isSamePath,
  normalizeArtifactMimeType,
  stripWorkspacePath,
} from './artifactUtils';
import { LineStats, sumLineStats } from './LineStats';
import { ArtifactIcon } from './ArtifactIcon';
import { useOptionalWorkspaceRuntime } from '../../utils/workspace-context.js';
import { useArtifactWorkspaceTargetFromRuntime } from './artifact-workspace-target.js';
import styles from './TurnOutputs.module.css';

// 【補足】ターン内のファイル変更 1 件。status は新規作成か変更か、isArtifact は成果物として
// 登録されたファイルか、additions/deletions は追加・削除行数、diffs はツール呼び出しごとの差分の列。
export interface TurnOutputFileChange {
  path: string;
  status: 'created' | 'modified';
  toolCallId: string;
  isArtifact: boolean;
  additions?: number;
  deletions?: number;
  diffs: TurnOutputFileDiff[];
}

// 【補足】差分 1 件。fullContent が true の場合、newText は（部分ではなく）ファイル全体の内容であり、
// getFileChangePreviewContent() でプレビュー表示にそのまま使える。
export interface TurnOutputFileDiff {
  oldText: string;
  newText: string;
  fileDiff?: string;
  fullContent?: boolean;
}

export interface TurnOutputScheduledTask {
  id: string;
  toolCallId: string;
  title: string;
  cron: string;
  prompt: string;
  recurring: boolean;
  durable: boolean;
  // 【補足】recurring は繰り返し実行か一度きりか、durable は再起動後も残る永続タスクか。
  /**
   * True when created via `cron_create(durable: true)` with default unbound
   * `sessionMode` (not `'current'`). `qwen serve`'s keepalive adopts such
   * tasks into their own dedicated `scheduled_task` session shortly after
   * creation, so their runtime `sessionId` differs from the creating chat's
   * `sourceSessionId`.
   *
   * 日本語
   * `cron_create(durable: true)` で、`sessionMode` を既定の未バインド（`'current'` ではない）のまま
   * 作成された場合に true。`qwen serve` のキープアライブ処理は、そうしたタスクを作成直後に
   * 専用の `scheduled_task` セッションへ引き取る（adopt）。そのため実行時の `sessionId` は、
   * 作成元チャットの `sourceSessionId` と異なる。
   *
   * 【補足】ArtifactPanel.tsx のスケジュールタスク照合で、セッション id が一致しなくても
   * 同一タスクとみなすための判定に使われる。
   */
  unboundCreation?: boolean;
  workspaceId?: string;
  display?: string;
  liveStatus?: 'active' | 'paused';
}

// 【補足】成果の種別を表す文字列リテラルのユニオン型（Java の enum に近いが、実体はただの文字列）。
export type TurnOutputKind = 'file' | 'artifact' | 'scheduled_task';

export const TURN_OUTPUT_KINDS: readonly TurnOutputKind[] = [
  'file',
  'artifact',
  'scheduled_task',
];

// 【補足】折りたたみ時に表示する件数。超えた分は「さらに表示」ボタンで展開する。
export const TURN_OUTPUT_VISIBLE_LIMIT = 3;

// 【補足】展開中なら全件、そうでなければ先頭 TURN_OUTPUT_VISIBLE_LIMIT 件を返す。
// <T> はジェネリクス（Java の <T> と同様）で、ファイル変更にも成果物にも使える。
export function visibleTurnOutputs<T>(
  items: readonly T[],
  expanded: boolean,
): readonly T[] {
  return expanded ? items : items.slice(0, TURN_OUTPUT_VISIBLE_LIMIT);
}

// 【補足】右パネルで何かを開く要求。kind を判別子とする「判別可能ユニオン（discriminated union）」で、
// `switch (request.kind)` で分岐すると TS が各ケースのフィールドを型として絞り込む。
// 全ケース共通のフィールド（sourceSessionId）は `& { ... }`（交差型）で後から付け足している。
// 種類: バックグラウンドタスク / 差分レビュー / 画像 / 添付ファイル / 成果物 / スケジュールタスク / サブエージェント。
// App.tsx の handleTurnOutputOpen が受け取り、右パネルのタブとして開く。
export type TurnOutputOpenRequest = (
  | {
      id: string;
      kind: 'background_task';
      title: string;
      turnId: string;
      backgroundTurn: DaemonBackgroundTurn;
      workspaceCwd?: string;
    }
  | {
      id: 'review';
      kind: 'review';
      title: string;
      turnId: string;
      changes: readonly TurnOutputFileChange[];
      unfilteredChanges?: readonly TurnOutputFileChange[];
      selectedPath?: string;
      workspaceCwd?: string;
      workspaceId?: string;
    }
  | {
      id: 'image';
      kind: 'image';
      title: string;
      turnId: string;
      src: string;
      alt?: string;
      attachmentId?: string;
    }
  | {
      id: string;
      kind: 'attachment';
      silentUnavailable?: boolean;
      title: string;
      turnId: string;
      mimeType?: string;
      data?: Blob;
      text?: string;
      attachmentId?: string;
      workspacePath?: string;
      workspaceCwd?: string;
    }
  | {
      id: string;
      kind: 'artifact';
      title: string;
      turnId: string;
      artifactId: string;
      managedId?: string;
      artifact: DaemonSessionArtifact;
      workspaceCwd?: string;
      workspaceId?: string;
      previewContent?: string;
    }
  | {
      id: string;
      kind: 'scheduled_task';
      title: string;
      turnId: string;
      task: TurnOutputScheduledTask;
      workspaceCwd?: string;
      workspaceId?: string;
    }
  | {
      id: string;
      kind: 'subagent';
      title: string;
      turnId: string;
      tool: ACPToolCall;
      sessionId: string;
      workspaceCwd?: string;
    }
) & {
  /** Session whose transcript produced this output. （この成果を生成したトランスクリプトを持つセッション） */
  sourceSessionId?: string;
};

// 【補足】成果物を表示するか判定する関数の型。埋め込み先（ホストアプリ）がカスタマイズ設定
// （useWebShellCustomization の filterArtifact）として渡し、表示対象を絞り込める。
export type ArtifactFilter = (
  artifact: DaemonSessionArtifact,
  context: { turnId: string; sourceSessionId?: string },
) => boolean;

interface TurnOutputsProps {
  sourceSessionId?: string;
  turnId: string;
  changes: readonly TurnOutputFileChange[];
  artifacts: readonly DaemonSessionArtifact[];
  scheduledTasks: readonly TurnOutputScheduledTask[];
  workspaceCwd?: string;
  onOpenRequest?: (request: TurnOutputOpenRequest) => void;
  onReviewChanges: (
    changes: readonly TurnOutputFileChange[],
    selectedPath?: string,
  ) => void;
  onOpenArtifact: (artifactId: string, previewContent?: string) => void;
  onOpenScheduledTask: (task: TurnOutputScheduledTask) => void;
  onError?: (error: unknown, fallback: string) => void;
}

// 【補足】onOpenRequest が渡されていれば右パネルで開く要求を出し、無ければ従来の個別コールバック
// （onReviewChanges / onOpenArtifact / onOpenScheduledTask）にフォールバックする。
function TurnOutputsComponent({
  turnId,
  changes,
  artifacts: allArtifacts,
  sourceSessionId,
  scheduledTasks,
  workspaceCwd,
  onOpenRequest,
  onReviewChanges,
  onOpenArtifact,
  onOpenScheduledTask,
  onError,
}: TurnOutputsProps) {
  const { t } = useI18n();
  const { filterArtifact } = useWebShellCustomization();
  const artifacts = filterArtifact
    ? allArtifacts.filter((artifact) =>
        filterArtifact(artifact, { turnId, sourceSessionId }),
      )
    : allArtifacts;
  // 【補足】ワークスペース（cwd）に対応する操作群（ファイル読み出し等）と workspaceId を解決する。
  // ダウンロードや、開く要求に workspaceId を添えるために使う（artifact-workspace-target.ts 参照）。
  const workspace = useOptionalWorkspaceRuntime();
  const workspaceTarget = useArtifactWorkspaceTargetFromRuntime(
    workspace,
    workspace?.actions,
    workspaceCwd,
  );
  const workspaceActions = workspaceTarget?.actions;
  const [showAllChanges, setShowAllChanges] = useState(false);
  const [showAllArtifacts, setShowAllArtifacts] = useState(false);
  if (
    changes.length === 0 &&
    artifacts.length === 0 &&
    scheduledTasks.length === 0
  ) {
    return null;
  }
  // 【補足】フックはすべて上で呼び終えてから早期 return している（React のフックは条件付きで
  // 呼べないルールのため）。表示件数・残り件数・合計行数を計算する。
  const visibleChanges = visibleTurnOutputs(changes, showAllChanges);
  const remainingChanges = changes.length - TURN_OUTPUT_VISIBLE_LIMIT;
  const visibleArtifacts = visibleTurnOutputs(artifacts, showAllArtifacts);
  const remainingArtifacts = artifacts.length - TURN_OUTPUT_VISIBLE_LIMIT;
  const totals = sumLineStats(changes);
  // 【補足】以下 3 つは各カードの「開く」処理。`...(cond ? { key } : {})` は条件付きでプロパティを
  // 追加するイディオムで、値が無いときはキー自体を含めない（undefined を入れない）ためのもの。
  const openReview = (selectedPath?: string) => {
    if (onOpenRequest) {
      onOpenRequest({
        id: 'review',
        kind: 'review',
        title: t('turnOutputs.review'),
        turnId,
        changes,
        ...(workspaceCwd ? { workspaceCwd } : {}),
        ...(workspaceTarget?.workspaceId
          ? { workspaceId: workspaceTarget.workspaceId }
          : {}),
        ...(selectedPath ? { selectedPath } : {}),
      });
      return;
    }
    onReviewChanges(changes, selectedPath);
  };
  const openArtifact = (artifact: DaemonSessionArtifact) => {
    const previewContent = getArtifactPreviewContent(
      artifact,
      changes,
      workspaceCwd,
    );
    if (onOpenRequest) {
      onOpenRequest({
        id: `artifact:${artifact.id}`,
        kind: 'artifact',
        title: artifactDisplayName(artifact),
        turnId,
        artifactId: artifact.id,
        ...(artifact.managedId ? { managedId: artifact.managedId } : {}),
        artifact,
        ...(workspaceCwd ? { workspaceCwd } : {}),
        ...(workspaceTarget?.workspaceId
          ? { workspaceId: workspaceTarget.workspaceId }
          : {}),
        ...(previewContent !== undefined ? { previewContent } : {}),
      });
      return;
    }
    onOpenArtifact(artifact.id, previewContent);
  };
  const openScheduledTask = (task: TurnOutputScheduledTask) => {
    if (onOpenRequest) {
      onOpenRequest({
        id: `scheduled-task:${task.toolCallId}`,
        kind: 'scheduled_task',
        title: t('scheduledTasks.title'),
        turnId,
        task: workspaceTarget?.workspaceId
          ? { ...task, workspaceId: workspaceTarget.workspaceId }
          : task,
        ...(workspaceCwd ? { workspaceCwd } : {}),
        ...(workspaceTarget?.workspaceId
          ? { workspaceId: workspaceTarget.workspaceId }
          : {}),
      });
      return;
    }
    onOpenScheduledTask(task);
  };

  // 【補足】描画: ファイル変更カード（合計行数・レビューボタン・ファイル行）、成果物カード、
  // スケジュールタスクカードの順。成果物は外部 URL なら新規ページで開き、ワークスペース上の
  // ファイルが利用不可なら開くボタンを無効化し、ダウンロード可能ならダウンロードボタンを付ける。
  return (
    <div className={styles.root}>
      {changes.length > 0 && (
        <div className={styles.card}>
          <div className={styles.summary}>
            <span className={styles.icon} aria-hidden="true">
              <svg
                viewBox="0 0 24 24"
                fill="none"
                focusable="false"
                className={styles.iconSvg}
              >
                <rect
                  x="3"
                  y="3"
                  width="18"
                  height="18"
                  rx="2"
                  stroke="currentColor"
                  strokeWidth="1.6"
                />
                <path
                  d="M9 9.5h6M12 6.5v6"
                  stroke="currentColor"
                  strokeWidth="1.4"
                  strokeLinecap="round"
                />
                <path
                  d="M9 16h6"
                  stroke="currentColor"
                  strokeWidth="1.4"
                  strokeLinecap="round"
                />
              </svg>
            </span>
            <div
              className={[
                styles.reviewSummary,
                totals ? styles.reviewSummaryWithStats : '',
              ]
                .filter(Boolean)
                .join(' ')}
            >
              <div className={styles.title}>
                {t('turnOutputs.filesEdited', { count: changes.length })}
              </div>
              <div className={styles.reviewMeta}>
                <LineStats
                  additions={totals?.additions}
                  deletions={totals?.deletions}
                  className={styles.lineStats}
                  additionsClassName={styles.additions}
                  deletionsClassName={styles.deletions}
                />
                <button
                  type="button"
                  className={styles.linkButton}
                  onClick={() => openReview()}
                >
                  {t('turnOutputs.viewChanges')} ↗
                </button>
              </div>
            </div>
            <div className={styles.actions}>
              <button
                type="button"
                className={styles.reviewButton}
                onClick={() => openReview()}
              >
                {t('turnOutputs.review')}
              </button>
            </div>
          </div>

          <div className={styles.list}>
            {visibleChanges.map((change) => (
              <button
                type="button"
                key={`${change.toolCallId}:${change.path}`}
                className={styles.fileRow}
                onClick={() => openReview(change.path)}
                title={change.path}
              >
                <span className={styles.path}>
                  {displayPath(change.path, workspaceCwd)}
                </span>
                <LineStats
                  additions={change.additions}
                  deletions={change.deletions}
                  className={styles.lineStats}
                  additionsClassName={styles.additions}
                  deletionsClassName={styles.deletions}
                />
              </button>
            ))}
            {remainingChanges > 0 && (
              <button
                type="button"
                className={styles.showMoreButton}
                onClick={() => setShowAllChanges((value) => !value)}
              >
                <span>
                  {showAllChanges
                    ? t('turnOutputs.collapseFiles')
                    : t('turnOutputs.showMoreFiles', {
                        count: remainingChanges,
                      })}
                </span>
                <ChevronIcon open={showAllChanges} />
              </button>
            )}
          </div>
        </div>
      )}

      {visibleArtifacts.map((artifact) => {
        const externalUrl = getArtifactExternalUrl(artifact);
        return (
          <ArtifactCard
            key={artifact.id}
            artifact={artifact}
            externalUrl={externalUrl}
            onOpen={
              externalUrl || !canOpenWorkspaceArtifact(artifact)
                ? undefined
                : () => openArtifact(artifact)
            }
            onError={onError}
            onDownload={
              canDownloadArtifact(artifact) && workspaceActions
                ? (isCancelled) =>
                    downloadWorkspaceFile(
                      workspaceActions,
                      artifact.workspacePath,
                      artifact.mimeType,
                      isCancelled,
                    )
                : undefined
            }
          />
        );
      })}
      {remainingArtifacts > 0 && (
        <button
          type="button"
          className={styles.showMoreButton}
          onClick={() => setShowAllArtifacts((value) => !value)}
        >
          <span>
            {showAllArtifacts
              ? t('turnOutputs.collapseArtifacts')
              : t('turnOutputs.showMoreArtifacts', {
                  count: remainingArtifacts,
                })}
          </span>
          <ChevronIcon open={showAllArtifacts} />
        </button>
      )}

      {scheduledTasks.map((task) => (
        <ScheduledTaskCard
          key={task.toolCallId}
          task={task}
          scheduleLabel={describeCron(task.cron, t)}
          onOpen={() => openScheduledTask(task)}
        />
      ))}
    </div>
  );
}

// 【補足】成果物 1 件のカード。種類・サイズ・変更有無のメタ情報と、ダウンロード／開く（プレビュー）
// ボタンを表示する。
function ArtifactCard({
  artifact,
  externalUrl,
  onOpen,
  onDownload,
  onError,
}: {
  artifact: DaemonSessionArtifact;
  externalUrl?: string;
  onOpen?: () => void;
  onDownload?: (isCancelled: () => boolean) => Promise<void>;
  onError?: (error: unknown, fallback: string) => void;
}) {
  const { t } = useI18n();
  const { hostOwnsArtifactPreview = false } = useWebShellCustomization();
  const openExternalLink = useExternalLinkOpener();
  const [downloading, setDownloading] = useState(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    // StrictMode replays setup -> cleanup -> setup without re-running useRef's
    // initializer, so restore the flag or every download looks cancelled.
    // 日本語
    // StrictMode（開発時の React の検査モード）はセットアップ → クリーンアップ → セットアップを再実行するが、
    // useRef の初期化子は再実行しない。そのためここでフラグを戻さないと、すべてのダウンロードが
    // キャンセル済みに見えてしまう。
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const size = formatArtifactSize(artifact.sizeBytes);
  const blockedReason = getWorkspaceArtifactOpenBlockReason(artifact, t);
  const displayName = artifactDisplayName(artifact);
  // 【補足】ダウンロード処理。isCancelled コールバック（アンマウント済みなら true）を渡し、
  // 画面を離れた後の保存ダイアログやエラー表示を抑止する。失敗時は onError（無ければ console.error）。
  const handleDownload = async () => {
    if (!onDownload || downloading) return;
    setDownloading(true);
    try {
      await onDownload(() => !mountedRef.current);
    } catch (error) {
      if (!mountedRef.current) return;
      const message = t('common.downloadFailed', {
        message: extractErrorDetail(error),
      });
      if (onError) onError(new Error(message, { cause: error }), message);
      else console.error(message, error);
    } finally {
      setDownloading(false);
    }
  };
  const openIcon = (
    <SquareArrowOutUpRightIcon size={16} strokeWidth={1.8} aria-hidden="true" />
  );
  // Rendered artifacts (HTML, Markdown, images) open straight into a rendered
  // preview tab, so label the action Preview rather than the generic Open.
  // External-URL artifacts only show metadata and an Open link in the panel,
  // so they keep Open even when their kind would otherwise render. Managed
  // artifacts have no content in the default panel (metadata only), so they
  // keep Open too unless an embedding host claims the preview. A published
  // artifact only promises Preview when it is a saved web-preview snapshot;
  // a live web-preview tab additionally needs the webPreview panel and a URL
  // parseWebPreviewUrl accepts, which the card cannot verify, so every other
  // publication keeps Open rather than risk promising a metadata-only view.
  // 日本語
  // 描画される成果物（HTML・Markdown・画像）はレンダリング済みプレビュータブで直接開くため、
  // ボタン名を汎用の「開く」ではなく「プレビュー」にする。
  // 外部 URL の成果物はパネル内でメタ情報と「開く」リンクしか表示しないので、種類上は描画対象でも「開く」のまま。
  // 管理（managed）成果物は既定のパネルでは中身を持たない（メタ情報のみ）ため、埋め込み先ホストが
  // プレビューを引き受ける場合を除き、これも「開く」のまま。
  // 公開（published）成果物が「プレビュー」を約束できるのは、保存済みの web プレビューのスナップショットの場合だけ。
  // ライブの web プレビュータブにはさらに webPreview パネルと parseWebPreviewUrl が受け付ける URL が必要だが、
  // カードからはそれを確認できない。そのため、それ以外の公開物はメタ情報だけの表示を約束してしまう
  // リスクを避け、「開く」のままにする。
  const rendered =
    isRenderedArtifact(artifact) &&
    artifact.storage !== 'external_url' &&
    (artifact.storage !== 'managed' || hostOwnsArtifactPreview) &&
    (artifact.storage !== 'published' ||
      artifact.metadata?.['artifactType'] === 'web_preview_snapshot');
  return (
    <div className={styles.card}>
      <div className={`${styles.summary} ${styles.artifactSummary}`}>
        <span className={styles.icon} aria-hidden="true">
          <ArtifactIcon artifact={artifact} className={styles.iconSvg} />
        </span>
        <div className={styles.artifactInfo}>
          <div className={`${styles.title} ${styles.artifactTitle}`}>
            {displayName}
          </div>
          <div className={styles.artifactMeta}>
            {[
              artifact.metadata?.['artifactType'] === 'web_preview_snapshot'
                ? t('webPreview.saved')
                : getArtifactTypeLabel(artifact),
              size,
              artifact.status === 'changed' && t('turnOutputs.artifactChanged'),
            ]
              .filter(Boolean)
              .join(' · ')}
          </div>
        </div>
        <div className={styles.actions}>
          {onDownload && (
            <button
              type="button"
              className={styles.reviewButton}
              onClick={() => void handleDownload()}
              title={`${t('common.download')} ${displayName}`}
              disabled={downloading}
            >
              <DownloadIcon size={16} strokeWidth={1.8} aria-hidden="true" />
              {t(downloading ? 'common.downloading' : 'common.download')}
            </button>
          )}
          <span
            className={styles.openButtonWrapper}
            title={blockedReason ?? displayName}
          >
            {externalUrl ? (
              <a
                className={styles.reviewButton}
                href={externalUrl}
                target="_blank"
                rel="noopener noreferrer"
                onClick={(event) => openExternalLink(event, externalUrl)}
              >
                {openIcon}
                {t('common.open')}
              </a>
            ) : (
              <button
                type="button"
                className={styles.reviewButton}
                onClick={onOpen}
                disabled={!onOpen}
              >
                {rendered ? (
                  <EyeIcon size={16} strokeWidth={1.8} aria-hidden="true" />
                ) : (
                  openIcon
                )}
                {t(rendered ? 'turnOutputs.preview' : 'common.open')}
              </button>
            )}
          </span>
        </div>
      </div>
    </div>
  );
}

// 【補足】スケジュールタスク 1 件のカード。cron 式を人間が読める文言にしたもの（describeCron）、
// 繰り返し／一度きり、稼働中／一時停止の状態を表示する。
function ScheduledTaskCard({
  task,
  scheduleLabel,
  onOpen,
}: {
  task: TurnOutputScheduledTask;
  scheduleLabel: string;
  onOpen: () => void;
}) {
  const { t } = useI18n();
  const statusLabel =
    task.liveStatus === 'active'
      ? t('environment.scheduledTasks.statusActive')
      : task.liveStatus === 'paused'
        ? t('environment.scheduledTasks.statusPaused')
        : null;
  return (
    <div className={styles.card} data-scheduled-task-status={task.liveStatus}>
      <div className={styles.summary}>
        <span className={styles.icon} aria-hidden="true">
          <ClockIcon />
        </span>
        <div className={styles.artifactInfo}>
          <div className={styles.title}>{task.title}</div>
          <div className={styles.artifactMeta}>
            {[
              scheduleLabel,
              task.recurring
                ? t('scheduledTasks.repeats')
                : t('scheduledTasks.runsOnce'),
              statusLabel,
            ]
              .filter(Boolean)
              .join(' · ')}
          </div>
        </div>
        <div className={styles.actions}>
          <button
            type="button"
            className={styles.reviewButton}
            onClick={onOpen}
            title={task.title}
          >
            {t('common.open')}
          </button>
        </div>
      </div>
    </div>
  );
}

function ClockIcon() {
  return (
    <svg
      className={styles.iconSvg}
      viewBox="0 0 24 24"
      fill="none"
      focusable="false"
      aria-hidden="true"
    >
      <rect
        x="4"
        y="4"
        width="16"
        height="16"
        rx="3"
        stroke="currentColor"
        strokeWidth="1.8"
      />
      <path
        d="M12 8v4l3 2"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function ChevronIcon({ open }: { open: boolean }) {
  return (
    <svg
      className={[styles.chevronIcon, open ? styles.chevronIconOpen : '']
        .filter(Boolean)
        .join(' ')}
      viewBox="0 0 16 16"
      fill="none"
      focusable="false"
      aria-hidden="true"
    >
      <path
        d="m4 6 4 4 4-4"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

// 【補足】memo で包み、props が変わらない限り再描画しない（長い会話で全ターン分が並ぶため）。
export const TurnOutputs = memo(TurnOutputsComponent);

// 【補足】成果物が描画対象（HTML/Markdown/画像）で、同じターンでそのファイルの全内容を書いた差分があれば、
// その内容をプレビュー用に返す。ディスクから読み直す前に即座にプレビューを表示するため【推測】。

export function getArtifactPreviewContent(
  artifact: DaemonSessionArtifact,
  changes: readonly TurnOutputFileChange[],
  workspaceCwd?: string,
) {
  if (!isRenderedArtifact(artifact) || !artifact.workspacePath) {
    return undefined;
  }
  const change = changes.find((item) =>
    isSamePath(item.path, artifact.workspacePath, workspaceCwd),
  );
  if (!change) return undefined;
  return getFileChangePreviewContent(change);
}

// 【補足】最も新しい（末尾の）全内容の差分を後ろから探して返す。部分編集しか無ければ undefined。
export function getFileChangePreviewContent(change: TurnOutputFileChange) {
  for (let index = change.diffs.length - 1; index >= 0; index--) {
    const diff = change.diffs[index];
    if (diff?.fullContent) return diff.newText;
  }
  return undefined;
}

function isRenderedArtifact(artifact: DaemonSessionArtifact) {
  const path = artifact.workspacePath?.toLowerCase() ?? '';
  // Match the panel's predicates for the relabelled kinds (HTML, Markdown,
  // images): normalise mime parameters (text/html; charset=utf-8) and honour
  // image/* mime even when the path has no extension. PDF/DOCX/XLSX are
  // rendered by the panel through their own viewers but keep "Open" here.
  // 日本語
  // 「プレビュー」と表示する種類（HTML・Markdown・画像）について、パネル側の判定と揃える。
  // MIME のパラメータ（text/html; charset=utf-8）を正規化し、パスに拡張子が無くても image/* の MIME なら画像とみなす。
  // PDF/DOCX/XLSX はパネル側で専用ビューアにより描画されるが、ここでは「開く」のままにする。
  const mimeType = normalizeArtifactMimeType(artifact.mimeType);
  return (
    artifact.kind === 'html' ||
    isRenderedFilePath(path) ||
    mimeType === 'text/html' ||
    mimeType === 'text/markdown' ||
    Boolean(getArtifactImageMimeType(artifact))
  );
}

// 【補足】拡張子だけで描画対象ファイル（HTML/Markdown/画像）かを判定する。
export function isRenderedFilePath(value: string) {
  const path = value.toLowerCase();
  return (
    path.endsWith('.html') ||
    path.endsWith('.htm') ||
    path.endsWith('.md') ||
    path.endsWith('.markdown') ||
    getImageMimeTypeFromPath(path) !== undefined
  );
}

// 【補足】差分レビュー画面でダウンロードボタンを出せるファイル（HTML/Markdown）か。
export function isDownloadableReviewFilePath(value: string) {
  return /\.(?:html?|md|markdown)$/i.test(value);
}

// 【補足】ワークスペース上に実在する成果物だけダウンロード可能。戻り値の型 `artifact is ...` は
// 型ガード（type guard）で、true を返したとき呼び出し側で workspacePath が string と確定する。
function canDownloadArtifact(
  artifact: DaemonSessionArtifact,
): artifact is DaemonSessionArtifact & { workspacePath: string } {
  return (
    artifact.storage === 'workspace' &&
    (artifact.status === 'available' || artifact.status === 'changed') &&
    Boolean(artifact.workspacePath)
  );
}

// 【補足】ワークスペース保存の成果物は、ファイルが存在する（available / changed）ときだけ開ける。
// それ以外の保存形態（managed・published・external_url 等）は常に開ける扱い。
export function canOpenWorkspaceArtifact(
  artifact: DaemonSessionArtifact,
): boolean {
  if (artifact.storage !== 'workspace') {
    return true;
  }
  return artifact.status === 'available' || artifact.status === 'changed';
}

/**
 * Link artifacts are entries to a resource, so their card opens the address in
 * a new page instead of the side panel. Only a URL the shell may hand to the
 * external opener qualifies, and published deliveries stay with the panel's
 * live preview (`handleTurnOutputOpen`).
 *
 * 日本語
 * リンク成果物はリソースへの入り口なので、そのカードはサイドパネルではなく新しいページでアドレスを開く。
 * 対象になるのは、シェルが外部オープナーに渡してよい URL だけである。また、公開（published）された配信物は
 * パネルのライブプレビュー（App.tsx の `handleTurnOutputOpen`）で扱う。
 */
export function getArtifactExternalUrl(
  artifact: DaemonSessionArtifact,
): string | undefined {
  if (artifact.kind !== 'link' || artifact.storage === 'published') {
    return undefined;
  }
  const url = artifact.url?.trim();
  return isExternalOpenUrl(url) ? url : undefined;
}

// 【補足】成果物を開けない理由（ツールチップ用の文言）を返す。開けるなら undefined。
export function getWorkspaceArtifactOpenBlockReason(
  artifact: DaemonSessionArtifact,
  t: (key: string, vars?: Record<string, string | number>) => string,
): string | undefined {
  if (canOpenWorkspaceArtifact(artifact)) {
    return undefined;
  }
  return artifact.workspacePath
    ? t('turnOutputs.artifactUnavailable', { path: artifact.workspacePath })
    : t('turnOutputs.artifactMissing');
}

// 【補足】表示用にワークスペースの cwd 部分を取り除いた相対パスにする。
export function displayPath(path: string, workspaceCwd?: string) {
  return stripWorkspacePath(path, workspaceCwd);
}
