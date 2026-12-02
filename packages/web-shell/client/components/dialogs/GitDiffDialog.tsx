/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useWorkspace } from '@qwen-code/web-shell/daemon-react-sdk';
import type {
  DaemonDiffHunk,
  DaemonWorkspaceGitDiff,
  DaemonWorkspaceGitDiffFile,
} from '@qwen-code/sdk/daemon';
import type { BundledLanguage, ThemedToken } from 'shiki';
import { useI18n } from '../../i18n';
import { useTheme, WebShellThemeId } from '../../themeContext';
import {
  getCodeHighlighter,
  isTooLargeToHighlight,
} from '../messages/codeHighlighter';
import { resolveFenceLanguage } from '../messages/Markdown';
import { languageForPath } from '../messages/ToolGroup';
import { sanitizeControlChars } from '../messages/toolFormatting';
import { DialogShell } from './DialogShell';
import styles from './GitDiffDialog.module.css';

// 【補足】このファイルの役割: 作業ツリーの変更差分（git diff）の表示。GitDiffContent は GitDialog.tsx の
// 「差分」タブから使われ、GitDiffDialog は単独ダイアログ版のラッパー。
// 流れ: (1) デーモンの workspaceGitDiff() で変更ファイル一覧と行数統計を取得 →
// (2) ファイル行をクリックすると workspaceGitDiffFile() でそのファイルの hunk（差分の塊）を遅延取得 →
// (3) buildRows() で unified diff の行に変換し、Shiki（構文ハイライトライブラリ）でトークン化して色付け表示する。
// ハイライターは messages/codeHighlighter.ts、拡張子→言語の判定は messages/ToolGroup.tsx の languageForPath() を流用。

// 【補足】差分の行種別: 追加 / 削除 / 前後の文脈行 / メタ行（"\ No newline at end of file" など）。
type RowType = 'add' | 'del' | 'context' | 'meta';

// 【補足】描画用の 1 行。oldNo/newNo は旧/新ファイル側の行番号（存在しない側は null）、
// tokens は Shiki のハイライト結果（ハイライトしない/できない場合は null で、text をそのまま表示）。
interface DiffRow {
  type: RowType;
  oldNo: number | null;
  newNo: number | null;
  text: string;
  tokens: ThemedToken[] | null;
}

const ROW_CLASS: Record<RowType, string> = {
  add: styles.diffLineAdd,
  del: styles.diffLineDel,
  context: styles.diffLineContext,
  meta: styles.diffLineMeta,
};

function shikiThemeFor(theme: ReturnType<typeof useTheme>): string {
  return theme === WebShellThemeId.Light
    ? 'github-light-default'
    : 'github-dark-default';
}

// Build the unified-diff rows for a file's hunks, highlighting each side
// (context+added / context+removed) as its own code block so multi-line tokens
// (a comment or string crossing an add/delete boundary) still tokenize
// correctly. Each rendered line then pulls its tokens from the matching side:
// `+` from the new side, `-` from the old side, context from either (identical).
//
// 日本語
// ファイルの hunk 群から unified diff の行を組み立てる。両側（文脈+追加行 / 文脈+削除行）をそれぞれ
// 独立したコードブロックとしてハイライトすることで、複数行にまたがるトークン（追加/削除の境界をまたぐ
// コメントや文字列）も正しくトークン化される。描画する各行は対応する側からトークンを取る:
// `+` は新側、`-` は旧側、文脈行はどちらからでもよい（同一内容）。
// 【補足】async 関数なので Promise<DiffRow[]> を返す。ハイライターの読み込みや言語判定に失敗しても
// 例外にせず、tokens=null（プレーンテキスト表示）に縮退する。
async function buildRows(
  hunks: DaemonDiffHunk[],
  path: string,
  theme: string,
): Promise<DiffRow[]> {
  const { resolvedLang } = resolveFenceLanguage(languageForPath(path));
  let highlighter: Awaited<ReturnType<typeof getCodeHighlighter>> | null = null;
  if (resolvedLang !== 'text') {
    try {
      highlighter = await getCodeHighlighter(resolvedLang);
    } catch {
      highlighter = null;
    }
  }

  const rows: DiffRow[] = [];
  for (const hunk of hunks) {
    const newSide: string[] = [];
    const oldSide: string[] = [];
    for (const line of hunk.lines) {
      const prefix = line[0];
      const body = line.slice(1);
      if (prefix === '+') newSide.push(body);
      else if (prefix === '-') oldSide.push(body);
      else if (prefix === ' ') {
        newSide.push(body);
        oldSide.push(body);
      }
    }
    const newCode = newSide.join('\n');
    const oldCode = oldSide.join('\n');
    let newTokens: ThemedToken[][] | null = null;
    let oldTokens: ThemedToken[][] | null = null;
    if (highlighter) {
      // resolvedLang is a real Shiki language id here ('text' was filtered out
      // before the highlighter was loaded).
      // ここでの resolvedLang は実在する Shiki の言語 ID（'text' はハイライター読み込み前に除外済み）。
      // 【補足】`as BundledLanguage` は型アサーション（Java のキャストに近いが実行時チェックはない）。
      const lang = resolvedLang as BundledLanguage;
      // Highlight each side independently so a small side keeps its tokens even
      // when the other side exceeds the size cap.
      // 両側を独立にハイライトし、片側がサイズ上限を超えても小さい側のトークンは保てるようにする。
      if (!isTooLargeToHighlight(newCode)) {
        try {
          newTokens = highlighter.codeToTokens(newCode, { lang, theme }).tokens;
        } catch {
          newTokens = null;
        }
      }
      if (!isTooLargeToHighlight(oldCode)) {
        try {
          oldTokens = highlighter.codeToTokens(oldCode, { lang, theme }).tokens;
        } catch {
          oldTokens = null;
        }
      }
    }

    // 【補足】2 周目: hunk の行を順に走査し、新側インデックス ni / 旧側インデックス oi と
    // 行番号 newNo / oldNo を進めながら、各行に対応するトークン配列を割り当てる。
    let ni = 0;
    let oi = 0;
    let oldNo = hunk.oldStart;
    let newNo = hunk.newStart;
    for (const line of hunk.lines) {
      const prefix = line[0];
      const body = line.slice(1);
      if (prefix === '+') {
        rows.push({
          type: 'add',
          oldNo: null,
          newNo,
          text: body,
          tokens: newTokens?.[ni] ?? null,
        });
        ni++;
        newNo++;
      } else if (prefix === '-') {
        rows.push({
          type: 'del',
          oldNo,
          newNo: null,
          text: body,
          tokens: oldTokens?.[oi] ?? null,
        });
        oi++;
        oldNo++;
      } else if (prefix === ' ') {
        rows.push({
          type: 'context',
          oldNo,
          newNo,
          text: body,
          tokens: newTokens?.[ni] ?? null,
        });
        ni++;
        oi++;
        oldNo++;
        newNo++;
      } else {
        // e.g. "\ No newline at end of file" — a neutral marker, no line number.
        // 例: "\ No newline at end of file"（ファイル末尾に改行なし）— 中立のマーカーで行番号は持たない。
        rows.push({
          type: 'meta',
          oldNo: null,
          newNo: null,
          text: line,
          tokens: null,
        });
      }
    }
  }
  return rows;
}

// 【補足】トークンがあれば色付きの span 列、なければ素のテキストを返す。
function renderContent(row: DiffRow): ReactNode {
  if (!row.tokens || row.tokens.length === 0) return row.text;
  return row.tokens.map((token, index) => (
    <span key={index} style={token.color ? { color: token.color } : undefined}>
      {token.content}
    </span>
  ));
}

// 【補足】1 ファイル分の差分行を表示する。テーマ（ライト/ダーク）が変わると Shiki のテーマも変わるため、
// useEffect の依存に shikiTheme を含めて再トークン化する。
function DiffHunks({ hunks, path }: { hunks: DaemonDiffHunk[]; path: string }) {
  const { t } = useI18n();
  const theme = useTheme();
  const shikiTheme = shikiThemeFor(theme);
  const [rows, setRows] = useState<DiffRow[] | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setRows(null);
    setFailed(false);
    buildRows(hunks, path, shikiTheme)
      .then((built) => {
        if (!cancelled) setRows(built);
      })
      // Highlighter failures degrade to plain text inside buildRows; this
      // catches the unexpected (e.g. malformed hunk lines), which would
      // otherwise be an unhandled rejection leaving `rows` stuck at null with
      // no feedback.
      // ハイライターの失敗は buildRows 内でプレーンテキストに縮退する。ここで捕捉するのは想定外のもの
      // （例: 不正な形式の hunk 行）で、捕捉しないと未処理の Promise 拒否（unhandled rejection）となり、
      // `rows` が null のまま何の表示もなく止まってしまう。
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [hunks, path, shikiTheme]);

  if (failed) {
    return (
      <div className={styles.filePlaceholder}>{t('gitDiff.fileError')}</div>
    );
  }

  // null while the rows are first built and again while re-tokenizing after a
  // theme switch; show a placeholder instead of an empty, jumpily-resized box.
  // 行の初回構築中と、テーマ切替後の再トークン化中は null。空のまま大きさが跳ねる箱ではなく
  // プレースホルダーを表示する。
  if (rows === null) {
    return <div className={styles.filePlaceholder}>{t('gitDiff.loading')}</div>;
  }

  return (
    <div className={styles.diffLines}>
      {(rows ?? []).map((row, index) => (
        <div
          key={index}
          className={`${styles.diffLine} ${ROW_CLASS[row.type]}`}
        >
          <span className={styles.diffOldNo}>{row.oldNo ?? ''}</span>
          <span className={styles.diffNewNo}>{row.newNo ?? ''}</span>
          <span className={styles.diffMarker}>
            {row.type === 'add'
              ? '+'
              : row.type === 'del'
                ? '-'
                : row.type === 'meta'
                  ? ''
                  : ' '}
          </span>
          <code className={styles.diffContent}>{renderContent(row)}</code>
        </div>
      ))}
    </div>
  );
}

// 【補足】変更ファイル 1 件の行。ヘッダー（+/- 行数、パス、未追跡/削除タグ）をクリックで展開し、
// 初回展開時にだけ差分本体を取得する。バイナリファイルは取得せず「バイナリ」と表示する。
function DiffFileRow({
  workspaceCwd,
  gitCwd,
  gitSessionId,
  file,
}: {
  workspaceCwd: string;
  gitCwd?: string;
  gitSessionId?: string;
  file: DaemonWorkspaceGitDiffFile;
}) {
  const { t } = useI18n();
  const { client } = useWorkspace();
  const [open, setOpen] = useState(false);
  const [hunks, setHunks] = useState<DaemonDiffHunk[] | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  // Guard the in-flight fetch so closing the dialog before it resolves doesn't
  // settle state on an unmounted row (matching DiffHunks / GitDiffDialog).
  // 実行中の取得をガードし、解決前にダイアログを閉じてもアンマウント済みの行の state を
  // 更新しないようにする（DiffHunks / GitDiffDialog と同じ方針）。
  const cancelledRef = useRef(false);
  useEffect(() => {
    // Reset on mount: StrictMode replays mount→unmount→mount and the ref
    // persists across the replay, so without this reset the flag would stick at
    // true and suppress every post-fetch state update (row stuck on "Loading").
    // マウント時にリセットする: StrictMode（開発時の厳格モード）はマウント→アンマウント→マウントを
    // 再実行し、ref はその間も保持されるため、リセットしないとフラグが true のまま残り、取得後の
    // state 更新がすべて抑止されてしまう（行が「読み込み中」のまま止まる）。
    cancelledRef.current = false;
    return () => {
      cancelledRef.current = true;
    };
  }, []);

  const toggle = () => {
    const next = !open;
    setOpen(next);
    if (next && hunks === null && !loading && !file.isBinary) {
      setLoading(true);
      setError(false);
      client
        .workspaceByCwd(workspaceCwd)
        // Pass the pre-rename path so a renamed file diffs old→new (rename
        // detection) instead of showing the new path as fully added.
        // リネーム前のパスも渡し、リネームされたファイルを旧→新で比較させる（リネーム検出）。
        // そうしないと新しいパスが全行追加として表示されてしまう。
        .workspaceGitDiffFile(file.path, file.oldPath, gitCwd, gitSessionId)
        .then((result) => {
          if (cancelledRef.current) return;
          setHunks(result.hunks);
          setTruncated(result.truncated === true);
        })
        .catch(() => {
          if (!cancelledRef.current) setError(true);
        })
        .finally(() => {
          if (!cancelledRef.current) setLoading(false);
        });
    }
  };

  // 【補足】ファイル名に含まれる制御文字（ANSI エスケープ等）を無害化して表示する（表示崩れ・偽装対策）。
  const displayName = sanitizeControlChars(file.path);

  return (
    <div className={styles.file}>
      <button
        type="button"
        className={styles.fileHeader}
        onClick={toggle}
        aria-expanded={open}
        aria-label={t(open ? 'gitDiff.collapse' : 'gitDiff.expand', {
          path: file.oldPath
            ? `${sanitizeControlChars(file.oldPath)} → ${displayName}`
            : displayName,
        })}
      >
        <span className={styles.fileStats}>
          {file.isBinary ? (
            <span className={styles.fileBinary}>{t('gitDiff.binary')}</span>
          ) : (
            <>
              <span className={styles.statAdd}>+{file.added ?? 0}</span>
              <span className={styles.statDel}>-{file.removed ?? 0}</span>
            </>
          )}
        </span>
        <span className={styles.filePath} title={displayName}>
          {file.oldPath ? (
            <>
              <span className={styles.fileOldPath}>
                {sanitizeControlChars(file.oldPath)}
              </span>
              {' → '}
            </>
          ) : null}
          {displayName}
        </span>
        {file.isUntracked && (
          <span className={styles.fileTag}>{t('gitDiff.untracked')}</span>
        )}
        {file.isDeleted && (
          <span className={styles.fileTag}>{t('gitDiff.deleted')}</span>
        )}
      </button>
      {open && (
        <div className={styles.fileBody}>
          {file.isBinary ? (
            <div className={styles.filePlaceholder}>{t('gitDiff.binary')}</div>
          ) : loading ? (
            <div className={styles.filePlaceholder}>{t('gitDiff.loading')}</div>
          ) : error ? (
            <div className={styles.filePlaceholder}>
              {t('gitDiff.fileError')}
            </div>
          ) : hunks && hunks.length > 0 ? (
            <>
              <DiffHunks hunks={hunks} path={file.path} />
              {truncated && (
                <div className={styles.filePlaceholder} role="note">
                  {t('gitDiff.truncated')}
                </div>
              )}
            </>
          ) : (
            <div className={styles.filePlaceholder}>{t('gitDiff.noDiff')}</div>
          )}
        </div>
      )}
    </div>
  );
}

export function GitDiffContent({
  workspaceCwd,
  gitCwd,
  gitSessionId,
  onSubtitleChange,
}: {
  workspaceCwd: string;
  gitCwd?: string;
  gitSessionId?: string;
  onSubtitleChange?: (subtitle: string | undefined) => void;
}) {
  const { t } = useI18n();
  const { client } = useWorkspace();
  const [diff, setDiff] = useState<DaemonWorkspaceGitDiff | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);

  // 【補足】変更ファイル一覧の取得。gitCwd / gitSessionId は、セッション固有の作業ディレクトリ
  // （例: worktree）を対象にするための任意指定で、未指定ならワークスペースのルートが対象。
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(false);
    client
      .workspaceByCwd(workspaceCwd)
      .workspaceGitDiff(gitCwd, gitSessionId)
      .then((result) => {
        if (!cancelled) setDiff(result);
      })
      .catch(() => {
        if (!cancelled) setError(true);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [client, workspaceCwd, gitCwd, gitSessionId]);

  const subtitle =
    diff && diff.available
      ? t('gitDiff.summary', {
          count: diff.filesCount,
          added: diff.linesAdded,
          removed: diff.linesRemoved,
        })
      : undefined;

  useEffect(() => {
    onSubtitleChange?.(subtitle);
  }, [onSubtitleChange, subtitle]);

  let body: ReactNode;
  if (loading) {
    body = <div className={styles.placeholder}>{t('gitDiff.loading')}</div>;
  } else if (error) {
    body = <div className={styles.placeholder}>{t('gitDiff.error')}</div>;
  } else if (!diff || !diff.available) {
    body = <div className={styles.placeholder}>{t('gitDiff.unavailable')}</div>;
  } else if (diff.files.length === 0) {
    body = <div className={styles.placeholder}>{t('gitDiff.empty')}</div>;
  } else {
    body = (
      <div className={styles.fileList}>
        {diff.files.map((file) => (
          <DiffFileRow
            // Key by workspace + path so switching workspace remounts the row
            // instead of reusing another workspace's hunks/open state for a
            // path both workspaces share.
            // キーをワークスペース + パスにすることで、ワークスペース切替時に行を再マウントさせ、
            // 両ワークスペースに共通するパスで別ワークスペースの hunk や展開状態を再利用しないようにする。
            key={`${workspaceCwd}:${gitCwd ?? ''}:${file.path}`}
            workspaceCwd={workspaceCwd}
            gitCwd={gitCwd}
            gitSessionId={gitSessionId}
            file={file}
          />
        ))}
        {diff.hiddenCount > 0 && (
          <div className={styles.hiddenNote}>
            {t('gitDiff.hidden', { count: diff.hiddenCount })}
          </div>
        )}
      </div>
    );
  }

  return <div className={styles.content}>{body}</div>;
}

export function GitDiffDialog({
  workspaceCwd,
  onClose,
}: {
  workspaceCwd: string;
  onClose: () => void;
}) {
  const { t } = useI18n();
  return (
    <DialogShell
      title={t('gitDiff.title')}
      size="xl"
      allowFullscreen
      onClose={onClose}
    >
      <GitDiffContent workspaceCwd={workspaceCwd} />
    </DialogShell>
  );
}
