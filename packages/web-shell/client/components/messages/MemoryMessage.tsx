// 【補足】このファイルの役割: 「メモリ（QWEN.md）」ダイアログの中身。プロジェクト用（ワークスペースの
// QWEN.md）とグローバル用（~/.qwen/QWEN.md）の 2 つのメモリファイルをタブで切り替え、閲覧・再読み込み・
// 編集・保存（全文置換）を行う。メモリファイルはエージェントのシステムプロンプトに取り込まれる指示文書。
// - 呼び出し元: client/App.tsx（`/memory` スラッシュコマンドでダイアログを開く。`/memory add [user|global]` なら
//   addSignal をインクリメントして編集モードで開かせる）。
// - デーモンとの通信は daemon-react-sdk の useMemory() フック（一覧取得・ファイル読込・書込）。
// - 非同期読み込みの競合対策として loadSeqRef / refreshSeqRef の連番で「古い応答を捨てる」設計になっている。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  useMemory,
  type DaemonContextFileScope,
  type DaemonWorkspaceMemoryFile,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import styles from './MemoryMessage.module.css';

// 【補足】文字列リテラルのユニオン型。Java の enum に近いが、実体はただの文字列。
type MemoryMode = 'view' | 'edit';
type MemoryScope = 'global' | 'workspace';

// 【補足】addSignal: 値が増えるたびに「追加（編集）モードで開け」という合図になるカウンター。
// addScope: その際に開くスコープ。onMessage: 状態/エラー通知を親（App のトースト等）へ伝えるコールバック。
interface MemoryMessageProps {
  workspaceCwd?: string;
  addSignal?: number;
  addScope?: DaemonContextFileScope;
  onMessage?: (message: string, type?: 'status' | 'error') => void;
}

// 【補足】タブ 1 件分の表示情報。file が undefined ならファイル未作成（fallbackPath を表示）。
interface MemoryEntry {
  scope: MemoryScope;
  title: string;
  description: string;
  fallbackPath: string;
  file?: DaemonWorkspaceMemoryFile;
}

function fileForScope(
  files: readonly DaemonWorkspaceMemoryFile[],
  scope: MemoryScope,
): DaemonWorkspaceMemoryFile | undefined {
  return files.find((file) => file.scope === scope);
}

function scopeLabel(
  scope: MemoryScope,
  t: ReturnType<typeof useI18n>['t'],
): string {
  return scope === 'global' ? t('memory.global') : t('memory.project');
}

export function MemoryMessage({
  workspaceCwd,
  addSignal = 0,
  addScope = 'workspace',
  onMessage,
}: MemoryMessageProps) {
  const { t } = useI18n();
  const {
    files,
    status,
    loading,
    error,
    readMemoryFile,
    reload,
    reloadWithOutcome,
    writeMemory,
  } = useMemory({
    autoLoad: true,
    workspaceCwd,
  });
  const editorRef = useRef<HTMLTextAreaElement>(null);
  // 【補足】loadSeqRef: loadContent() を呼ぶたびに増やす連番。非同期読込の完了時に最新の呼び出しか確認する。
  // refreshSeqRef: 「再読み込み」ボタンや保存のたびに増やす連番。どの操作が完了メッセージを出す権利を
  // 持つかの判定に使う。どちらも再描画を起こさない useRef（ミュータブルな箱）で持つ。
  const loadSeqRef = useRef(0);
  const refreshSeqRef = useRef(0);
  const [selectedScope, setSelectedScope] = useState<MemoryScope>('workspace');
  const [mode, setMode] = useState<MemoryMode>('view');
  const [content, setContent] = useState('');
  const [draft, setDraft] = useState('');
  const [contentLoading, setContentLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  // False when an existing file's full text is not in hand (read failed
  // or truncated): saving uses mode=replace, which would overwrite
  // whatever the panel could not show.
  // 既存ファイルの全文が手元に無いとき（読み込み失敗、または切り詰め）は false。保存は mode=replace を
  // 使うため、パネルが表示できなかった部分まで上書きしてしまうからである。
  const [editable, setEditable] = useState(true);
  const [message, setMessage] = useState<string | null>(null);
  const handledAddSignalRef = useRef(0);
  // 【補足】再読み込みでファイルのパスが変わった場合、選択中エントリの変化を待ってから useEffect 側で
  // 読み込むために、refreshSeq を一時的に預けておく場所。
  const pendingRefreshRef = useRef<
    (MemoryEntry & { refreshSeq: number }) | undefined
  >(undefined);

  const entries = useMemo<MemoryEntry[]>(() => {
    const globalFile = fileForScope(files, 'global');
    const workspaceFile = fileForScope(files, 'workspace');
    return [
      {
        scope: 'workspace',
        title: t('memory.project'),
        description: t('memory.project.desc'),
        fallbackPath: 'QWEN.md',
        file: workspaceFile,
      },
      {
        scope: 'global',
        title: t('memory.global'),
        description: t('memory.global.desc'),
        fallbackPath: '~/.qwen/QWEN.md',
        file: globalFile,
      },
    ];
  }, [files, t]);

  const selectedEntry =
    entries.find((entry) => entry.scope === selectedScope) ?? entries[0];

  // Replace needs both the file's full text and the list that says whether
  // the file exists. While the status load is outstanding (`status` is
  // undefined on first paint, in flight, and after a failure) `files` is
  // empty, so the create path below would offer replace over a file that is
  // really on disk. Keying on the load having succeeded — never on `files`
  // being empty — keeps the legitimate first-memory-file create path working.
  // 全文置換（replace）には、ファイルの全文と「ファイルが存在するか」を示す一覧の両方が必要。ステータスの
  // 読み込みが終わっていない間（初回描画時・通信中・失敗後は `status` が undefined）は `files` が空なので、
  // 下の新規作成の経路が、実際にはディスク上にあるファイルに対して置換を提示してしまう。`files` が空か
  // どうかではなく「読み込みが成功したか」を条件にすることで、最初のメモリファイルを作る正当な経路は
  // 引き続き使える。
  const canReplace = editable && status !== undefined;

  // 【補足】エントリの内容を読み込んで表示状態をリセットする中心関数。
  // - entry.file が無い（未作成）なら空の状態にし、edit 指定ならエディタにフォーカスする。
  // - あれば readMemoryFile() で読み込み、切り詰め（truncated）なら編集不可の閲覧モードにする。
  // - refreshSeq が渡され、それが最新の再読み込みと一致する場合だけ「再読み込みしました」等を表示する。
  // requestAnimationFrame はブラウザの次の描画フレームで実行する API（DOM 反映後にフォーカスするため）。
  const loadContent = useCallback(
    (
      entry: MemoryEntry | undefined,
      nextMode?: MemoryMode,
      refreshSeq?: number,
    ) => {
      const loadSeq = ++loadSeqRef.current;
      if (nextMode !== undefined) setMode(nextMode);
      setMessage(null);
      setContent('');
      setDraft('');
      setEditable(true);
      if (!entry?.file) {
        setContentLoading(false);
        if (refreshSeq === refreshSeqRef.current) {
          setMessage(t('memory.refreshed'));
        }
        if (nextMode === 'edit') {
          requestAnimationFrame(() => editorRef.current?.focus());
        }
        return;
      }
      setContentLoading(true);
      readMemoryFile(entry.file.path)
        .then((result) => {
          if (loadSeq !== loadSeqRef.current) return;
          setContent(result.content);
          if (result.truncated) {
            setEditable(false);
            setMode('view');
            if (
              refreshSeq === undefined ||
              refreshSeq === refreshSeqRef.current
            ) {
              setMessage(t('memory.fileTruncated'));
            }
            return;
          }
          setDraft(result.content);
          if (refreshSeq === refreshSeqRef.current) {
            setMessage(t('memory.refreshed'));
          }
          requestAnimationFrame(() => editorRef.current?.focus());
        })
        .catch((readError: unknown) => {
          if (loadSeq !== loadSeqRef.current) return;
          setEditable(false);
          setMode('view');
          if (refreshSeq !== undefined && refreshSeq !== refreshSeqRef.current)
            return;
          // 【補足】グローバルメモリの読み込み失敗は「この接続ではグローバルの読み込み非対応」として扱う【推測】。
          if (entry.scope === 'global') {
            setMessage(t('memory.globalReadUnsupported'));
            return;
          }
          const text =
            readError instanceof Error ? readError.message : String(readError);
          setMessage(text);
          onMessage?.(text, 'error');
        })
        .finally(() => {
          if (loadSeq === loadSeqRef.current) setContentLoading(false);
        });
    },
    [onMessage, readMemoryFile, t],
  );

  useEffect(() => {
    if (!selectedEntry) return;
    const refreshed = pendingRefreshRef.current;
    pendingRefreshRef.current = undefined;
    loadContent(
      selectedEntry,
      mode,
      refreshed?.scope === selectedEntry.scope &&
        refreshed.file?.path === selectedEntry.file?.path
        ? refreshed.refreshSeq
        : undefined,
    );
    // Only reload when the selected file changes. Mode changes are explicit
    // button actions that call loadContent directly.
    // 選択中のファイルが変わったときだけ再読み込みする。モード変更はボタン操作で明示的に
    // loadContent を直接呼ぶため。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedEntry?.file?.path, selectedEntry?.scope]);

  useEffect(() => {
    if (error) setMessage(error.message);
  }, [error]);

  // 【補足】「再読み込み」ボタン。ファイル一覧を再取得（reloadWithOutcome）し、選択中スコープのファイルを
  // 読み直す。途中で別の再読み込み・読み込みが始まっていたら結果を捨てる。superseded は、この再取得が
  // より新しい再取得に追い越されたことを示す。
  const handleRefresh = useCallback(() => {
    if (!selectedEntry) return;
    const refreshSeq = ++refreshSeqRef.current;
    const loadSeq = loadSeqRef.current;
    void reloadWithOutcome().then(
      ({ data: nextStatus, superseded, error: refreshError }) => {
        if (
          refreshSeq !== refreshSeqRef.current ||
          loadSeq !== loadSeqRef.current
        ) {
          return;
        }
        if (superseded) {
          const text = t('memory.refreshSuperseded');
          setMessage(text);
          onMessage?.(text, 'status');
          return;
        }
        if (!nextStatus) {
          const text = refreshError?.message ?? t('memory.refreshFailed');
          setMessage(text);
          onMessage?.(text, 'error');
          return;
        }
        const nextEntry = {
          ...selectedEntry,
          file: fileForScope(nextStatus.files, selectedEntry.scope),
        };
        if (nextEntry.file?.path === selectedEntry.file?.path) {
          loadContent(nextEntry, undefined, refreshSeq);
        } else {
          pendingRefreshRef.current = { ...nextEntry, refreshSeq };
        }
      },
    );
  }, [loadContent, onMessage, reloadWithOutcome, selectedEntry, t]);

  // 【補足】親から addSignal が増やされたら（`/memory add`）、指定スコープを選んで編集モードで開く。
  // 同じ値を二重に処理しないよう handledAddSignalRef で処理済みの値を覚える。
  useEffect(() => {
    if (addSignal <= 0) return;
    if (handledAddSignalRef.current === addSignal) return;
    handledAddSignalRef.current = addSignal;
    const nextScope = addScope === 'global' ? 'global' : 'workspace';
    setSelectedScope(nextScope);
    const entry = entries.find((item) => item.scope === nextScope);
    loadContent(entry, 'edit');
  }, [addScope, addSignal, entries, loadContent]);

  const handleSelect = (entry: MemoryEntry) => {
    setSelectedScope(entry.scope);
    loadContent(entry, 'view');
  };

  const handleEdit = () => {
    if (!selectedEntry) return;
    loadContent(selectedEntry, 'edit');
  };

  const handleSave = () => {
    if (!selectedEntry || !canReplace) return;
    // A newer save owns the feedback, even if an older refresh finishes later.
    // 古い再読み込みが後から終わっても、より新しい保存がフィードバック表示の権利を持つ。
    refreshSeqRef.current++;
    if (!draft.trim()) {
      setMessage(t('memory.contentEmpty'));
      return;
    }
    setSaving(true);
    setMessage(null);
    // The <textarea> value API normalizes CRLF to LF, so a one-line edit
    // would otherwise rewrite every line ending in the file. Restore the
    // loaded file's own endings — only when they are uniformly CRLF, so a
    // mixed-ending file is never double-CR'd, and idempotently (`\r?`), so a
    // draft that was never typed into still holds the file's own CRLF.
    // <textarea> の value API は CRLF を LF に正規化するので、そのままだと 1 行の編集でもファイル中の
    // すべての改行コードが書き換わってしまう。読み込んだファイル自身の改行コードを復元する — ただし
    // 一様に CRLF の場合に限る（混在ファイルで CR が二重にならないように）。また冪等に（`\r?`）行うので、
    // 一度も入力していない下書きでもファイル本来の CRLF が保たれる。
    const restoreCrlf =
      content.includes('\r\n') && !content.replace(/\r\n/g, '').includes('\n');
    const payload = restoreCrlf ? draft.replace(/\r?\n/g, '\r\n') : draft;
    // 【補足】保存は常に全文置換（mode: 'replace'）。成功したら表示内容を更新して閲覧モードに戻し、
    // 一覧も再取得する（失敗しても無視）。
    writeMemory({
      scope: selectedEntry.scope,
      mode: 'replace',
      content: payload,
    })
      .then((result) => {
        const savedMessage = t('memory.saved', {
          scope: scopeLabel(selectedEntry.scope, t),
          bytes: result.bytesWritten,
          path: result.filePath,
        });
        setContent(payload);
        setMode('view');
        setMessage(savedMessage);
        onMessage?.(savedMessage, 'status');
        reload().catch(() => undefined);
      })
      .catch((saveError: unknown) => {
        const text =
          saveError instanceof Error ? saveError.message : String(saveError);
        setMessage(text);
        onMessage?.(text, 'error');
      })
      .finally(() => setSaving(false));
  };

  const path = selectedEntry?.file?.path ?? selectedEntry?.fallbackPath ?? '';
  const statusText = message ?? (loading ? t('memory.loading') : null);

  return (
    <div className={styles.page}>
      <nav className={styles.tabs} aria-label={t('memory.menu')}>
        {entries.map((entry) => {
          const active = entry.scope === selectedScope;
          return (
            <button
              key={entry.scope}
              type="button"
              className={`${styles.memoryCard} ${
                active ? styles.memoryCardActive : ''
              }`}
              onClick={() => handleSelect(entry)}
            >
              <span className={styles.memoryTitle}>{entry.title}</span>
            </button>
          );
        })}
      </nav>

      <section className={styles.detail}>
        <header className={styles.detailHeader}>
          <div className={styles.detailTitleWrap}>
            <div className={styles.detailPath}>{path}</div>
          </div>
          <div className={styles.actions}>
            <button
              type="button"
              className={styles.actionButton}
              disabled={saving || loading}
              onClick={handleRefresh}
            >
              {t('memory.refresh')}
            </button>
            <button
              type="button"
              className={styles.actionButton}
              disabled={!canReplace}
              onClick={handleEdit}
            >
              {t('settings.action.edit')}
            </button>
          </div>
        </header>

        {statusText && <div className={styles.status}>{statusText}</div>}

        {mode === 'edit' ? (
          <>
            <textarea
              ref={editorRef}
              className={styles.editor}
              value={draft}
              disabled={saving || contentLoading}
              onChange={(event) => setDraft(event.target.value)}
              placeholder={t('memory.placeholder', {
                scope: selectedEntry ? scopeLabel(selectedEntry.scope, t) : '',
              })}
            />
            <div className={styles.editorFooter}>
              <button
                type="button"
                className={styles.secondaryButton}
                disabled={saving}
                onClick={() => {
                  setDraft(content);
                  setMode('view');
                }}
              >
                {t('common.cancel')}
              </button>
              <button
                type="button"
                className={styles.primaryButton}
                disabled={saving || contentLoading || !canReplace}
                onClick={handleSave}
              >
                {saving ? t('memory.saving') : t('memory.save')}
              </button>
            </div>
          </>
        ) : (
          <pre className={styles.content}>
            {contentLoading
              ? t('memory.loadingFile')
              : content ||
                (editable && !selectedEntry?.file ? t('memory.noFiles') : '')}
          </pre>
        )}
      </section>
    </div>
  );
}
