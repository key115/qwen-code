import { useEffect, useState } from 'react';
import { PlusIcon } from 'lucide-react';
import type {
  DaemonSessionAttachmentReference,
  SessionSource,
  SessionSourceInput,
} from '@qwen-code/sdk/daemon';
import type { useSessionSources } from '../../hooks/useSessionSources';
import { useI18n } from '../../i18n';
import { DialogShell } from '../dialogs/DialogShell';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import type { WebShellSource } from '../../customization';
import { SourceList } from '../sources/SourceList';
import {
  getSourceEntries,
  sourceLocation as entryLocation,
} from '../sources/sourceEntries';
import { Skeleton } from '../ui/skeleton';
import type { AttachmentPreviewRequest } from '../../adapters/messageTypes';
import type { ImageTabSource } from '../artifacts/ArtifactPanel';
import styles from './EnvironmentPanel.module.css';

// 【補足】このファイルの役割: 環境パネル（./EnvironmentPanel.tsx）内の「ソース」セクション。
// セッションに登録された参照ソース（ワークスペース内ファイルや URL）と、メッセージの添付ファイルを
// 1 つの一覧にまとめて表示する（最初は 3 件まで、「すべて表示」で全件）。
// - 呼び出し元: panels/EnvironmentPanel.tsx。openSourceEntry() は App.tsx からも使われる。
// - ソースの状態は hooks/useSessionSources.ts の useSessionSources() が管理し、state として受け取る。
//   daemon がソース機能（session_sources）に対応していない場合 state.supported は false。
// - ソースの追加ダイアログ（AddSourceDialog）は既定で隠されている（下の isAddSourceEnabled 参照）。

// 【補足】ReturnType<typeof f> は「関数 f の戻り値の型」を取り出すユーティリティ型。
// useSessionSources は型としてのみ import している（import type）ので実行時の依存は無い。
export type SourcesState = ReturnType<typeof useSessionSources>;

// Escape hatch: the add-source affordance is hidden by default; append
// ?addSource=1 to the URL to bring it back.
// 抜け道（エスケープハッチ）: ソース追加の操作 UI は既定で非表示。URL に ?addSource=1 を付けると再表示される。
function isAddSourceEnabled(): boolean {
  if (typeof window === 'undefined') return false;
  return new URLSearchParams(window.location.search).get('addSource') === '1';
}

interface SourcesSectionProps {
  hidden?: boolean;
  state?: SourcesState;
  attachments?: readonly DaemonSessionAttachmentReference[];
  attachmentsLoading?: boolean;
  attachmentsError?: string;
  onRetryAttachments?: () => void;
  onOpen?: (source: SessionSource) => void;
  retryRegistration?: () => Promise<void>;
  onDialogOpenChange?: (open: boolean) => void;
  onReadImage?: (attachmentId: string) => Promise<string>;
  onImagePreview?: (src: string, alt?: string, source?: ImageTabSource) => void;
  onAttachmentPreview?: (file: AttachmentPreviewRequest) => void;
  onAttachmentPreviewError?: (error: unknown) => void;
}

export function SourcesSection({
  hidden = false,
  state,
  attachments = [],
  attachmentsLoading = false,
  attachmentsError,
  onRetryAttachments,
  onOpen,
  retryRegistration,
  onDialogOpenChange,
  onReadImage,
  onImagePreview,
  onAttachmentPreview,
  onAttachmentPreviewError,
}: SourcesSectionProps) {
  const { t } = useI18n();
  // 【補足】expanded: 全件表示中か、adding: 追加ダイアログを開いているか。
  const [expanded, setExpanded] = useState(false);
  const [adding, setAdding] = useState(false);
  // 【補足】パネルが隠れたらダイアログを閉じる。
  useEffect(() => {
    if (hidden) setAdding(false);
  }, [hidden]);
  // 【補足】セッション（owner）が切り替わったり対応状況が変わったら、ダイアログと全件表示をリセットする。
  useEffect(() => {
    setAdding(false);
    setExpanded(false);
  }, [state?.owner, state?.supported]);
  // 【補足】ダイアログの開閉を親（EnvironmentPanel）へ通知する。親はダイアログ表示中、
  // フローティングパネルの「外側クリックで閉じる」処理を止める。アンマウント時は閉じたと通知する。
  useEffect(() => {
    onDialogOpenChange?.(adding && state?.supported === true);
    return () => onDialogOpenChange?.(false);
  }, [adding, onDialogOpenChange, state?.supported]);
  const sources = state?.supported ? state.sources : [];
  // 【補足】ソースと添付ファイルを共通形式（WebShellSource）の一覧に統合する（sources/sourceEntries.ts）。
  const entries = getSourceEntries(sources, attachments);
  // 【補足】ソース機能が非対応で、表示する項目も読み込み中・エラーも無ければセクション自体を出さない。
  if (
    !state?.supported &&
    !entries.length &&
    !attachmentsLoading &&
    !attachmentsError
  )
    return null;
  const loading = attachmentsLoading || (state?.supported && state.loading);
  // 【補足】表示構成: 見出し（件数付き）と追加ボタン → 登録失敗の再試行 → ソース取得エラー →
  // 添付取得エラー → 一覧（未展開なら先頭 3 件）→ 読み込み中スケルトン → 空表示（初回取得済みのときだけ）
  // → 「すべて表示 / 折りたたむ」ボタン（4 件以上のとき）→ 追加ダイアログ。
  // retryRegistration が渡されているのは、ソースの登録に失敗している場合（EnvironmentPanel 経由で App.tsx から渡される）。
  return (
    <section
      className={styles.section}
      aria-label={t('sources.title')}
      data-testid="sources-section"
    >
      <div className={styles.sectionHeaderRow}>
        <h3 className={`${styles.sectionHeader} ${styles.sourceTitle}`}>
          {t('sources.title')}{' '}
          <span className="text-muted-foreground">{entries.length}</span>
        </h3>
        {state?.supported && isAddSourceEnabled() && (
          <button
            type="button"
            className={styles.sectionAction}
            aria-label={t('sources.add')}
            onClick={() => setAdding(true)}
          >
            <PlusIcon />
          </button>
        )}
      </div>
      {retryRegistration && (
        <div className={styles.emptyDescription} role="alert">
          {t('sources.registrationFailed')}{' '}
          <Button
            size="sm"
            variant="link"
            onClick={() => void retryRegistration()}
          >
            {t('common.retry')}
          </Button>
        </div>
      )}
      {state?.supported && state.error && (
        <div className="mt-2 text-xs text-destructive" role="alert">
          {state.error}{' '}
          <Button size="sm" variant="link" onClick={() => void state.refresh()}>
            {t('common.retry')}
          </Button>
        </div>
      )}
      {attachmentsError && (
        <div className="mt-2 text-xs text-destructive" role="alert">
          {t('sources.attachmentsLoadFailed', { error: attachmentsError })}{' '}
          <Button size="sm" variant="link" onClick={onRetryAttachments}>
            {t('common.retry')}
          </Button>
        </div>
      )}
      <SourceList
        entries={expanded ? entries : entries.slice(0, 3)}
        onOpen={(entry) =>
          openSourceEntry(entry, {
            onOpen,
            onReadImage,
            onImagePreview,
            onAttachmentPreview,
            onAttachmentPreviewError,
          })
        }
      />
      {loading && !entries.length && (
        <ul
          className={styles.attachmentFiles}
          data-testid="environment-file-list-skeleton"
          role="status"
          aria-label={t('common.loading')}
        >
          {[72, 88, 64].map((width) => (
            <li key={width} className={styles.attachmentFile}>
              <Skeleton className="size-4 shrink-0 rounded-sm" />
              <Skeleton className="h-4" style={{ width: `${width}%` }} />
            </li>
          ))}
        </ul>
      )}
      {!loading &&
        !entries.length &&
        state?.hydrated &&
        !state.error &&
        !attachmentsError && (
          <p className={styles.emptyDescription}>{t('sources.empty')}</p>
        )}
      {entries.length > 3 && (
        <button
          type="button"
          className={styles.attachmentFile}
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
        >
          {t(expanded ? 'common.collapse' : 'sources.viewAll')}
        </button>
      )}
      {adding && state?.supported && (
        <AddSourceDialog state={state} onClose={() => setAdding(false)} />
      )}
    </section>
  );
}

// 【補足】ソース 1 件の場所（パスや URL）の表示文字列。sources/sourceEntries.ts の sourceLocation を
// SessionSource 用に包んだもの（import 時に entryLocation という別名を付けている）。
export function sourceLocation(source: SessionSource): string {
  return entryLocation({ type: 'source', source });
}

// 【補足】ソースを手動で追加するダイアログ。種類（ワークスペース内ファイル / URL）・場所・名前・説明を入力する。
// 送信処理:
// 1. 名前が空なら、URL はホスト名、ファイルはパスの最後の要素を既定名にする（200 文字まで）
// 2. state.upsert() で daemon に登録（新規作成または更新）
// 3. await の間にセッションが切り替わっていたら（owner.isCurrent() が false）、もう別セッションの
//    画面なので state 更新やダイアログの閉じ処理を行わない
// `new URL(locator)` は不正な URL で例外を投げ、それが catch されてエラー表示になる。
function AddSourceDialog({
  state,
  onClose,
}: {
  state: SourcesState;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const [type, setType] = useState<'workspace_file' | 'url'>('workspace_file');
  const [locator, setLocator] = useState('');
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setBusy(true);
    setError(undefined);
    try {
      const resolved =
        type === 'url'
          ? new URL(locator).hostname
          : locator.split(/[\\/]/).at(-1) || locator;
      const sourceLocator: SessionSourceInput['locator'] =
        type === 'workspace_file'
          ? { type, workspacePath: locator }
          : { type, url: locator };
      await state.upsert({
        title: title.trim() || resolved.trim().slice(0, 200),
        locator: sourceLocator,
        ...(description ? { description } : {}),
      });
      if (state.owner.isCurrent()) onClose();
    } catch (err) {
      if (state.owner.isCurrent())
        setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (state.owner.isCurrent()) setBusy(false);
    }
  };
  return (
    <DialogShell
      title={t('sources.add')}
      subtitle={t('sources.explanation')}
      onClose={onClose}
      size="sm"
    >
      <form
        className="flex flex-col gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <label className="flex flex-col gap-1 text-sm">
          {t('sources.type')}
          <select
            className="h-8 rounded-lg border border-input bg-background px-2"
            value={type}
            onChange={(event) => {
              setType(event.target.value as typeof type);
              setLocator('');
              setError(undefined);
            }}
          >
            <option value="workspace_file">{t('sources.workspaceFile')}</option>
            <option value="url">{t('sources.link')}</option>
          </select>
        </label>
        <label className="flex flex-col gap-1 text-sm">
          {t('sources.location')}
          <Input
            value={locator}
            onChange={(event) => setLocator(event.target.value)}
            required
            maxLength={type === 'url' ? 2048 : 500}
            placeholder={
              type === 'url' ? 'https://example.com' : 'docs/requirements.md'
            }
          />
        </label>
        <label className="flex flex-col gap-1 text-sm">
          {t('sources.name')}
          <Input
            value={title}
            maxLength={200}
            onChange={(event) => setTitle(event.target.value)}
          />
        </label>
        <label className="flex flex-col gap-1 text-sm">
          {t('sources.description')}
          <Input
            value={description}
            maxLength={1000}
            onChange={(event) => setDescription(event.target.value)}
          />
        </label>
        {error && (
          <div role="alert" className="text-xs text-destructive">
            {error}
          </div>
        )}
        <Button type="submit" disabled={busy || !locator}>
          {t('sources.add')}
        </Button>
      </form>
    </DialogShell>
  );
}

// 【補足】一覧の項目をクリックしたときの処理（App.tsx からも呼ばれる）。
// - 登録ソース → onOpen（ファイルや URL を開く処理は呼び出し側）
// - 画像の添付 → onReadImage で data: URL を取得してから画像プレビューを開く（失敗時はエラー通知）
// - その他の添付 → 添付プレビューを開く
// actions は SourcesSectionProps から必要なコールバックだけを Pick で取り出した型。
export function openSourceEntry(
  entry: WebShellSource,
  actions: Pick<
    SourcesSectionProps,
    | 'onOpen'
    | 'onReadImage'
    | 'onImagePreview'
    | 'onAttachmentPreview'
    | 'onAttachmentPreviewError'
  >,
) {
  if (entry.type === 'source') {
    actions.onOpen?.(entry.source);
    return;
  }
  const attachment = entry.attachment;
  if (attachment.type === 'image') {
    void actions
      .onReadImage?.(attachment.attachmentId)
      .then((dataUrl) =>
        actions.onImagePreview?.(dataUrl, attachment.attachmentId, {
          kind: 'attachment',
          attachmentId: attachment.attachmentId,
        }),
      )
      .catch((error: unknown) => actions.onAttachmentPreviewError?.(error));
    return;
  }
  actions.onAttachmentPreview?.({
    name: attachment.attachmentId,
    mimeType: attachment.mimeType,
    attachmentId: attachment.attachmentId,
  });
}
