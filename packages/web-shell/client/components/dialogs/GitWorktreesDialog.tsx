/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  GitBranchIcon,
  Loader2Icon,
  PlusIcon,
  SearchIcon,
  Trash2Icon,
} from 'lucide-react';
import { useWorkspace } from '@qwen-code/web-shell/daemon-react-sdk';
import type {
  DaemonGitWorktree,
  DaemonGitWorktreeStatus,
  DaemonGitWorktreesResult,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import styles from './GitWorktreesDialog.module.css';

// 【補足】このファイルの役割: Git ダイアログ（GitDialog.tsx）の「ワークツリー」タブの中身
// （GitWorktreesContent）。デーモン経由で `git worktree list` 相当の一覧を取得し、各ワークツリーの
// 作業ツリー状態（変更数）、そのワークツリーで動いているセッション、ロック/prunable 等のバッジを表示し、
// ワークツリーの削除（`git worktree remove` 相当）を行う。
// 主な API（SDK の workspace クライアント）: workspaceGitWorktrees()（一覧）、listWorkspaceSessions()
// （セッション一覧）、workspaceGitWorktreeStatus(path)（1 件ずつの状態）、
// workspaceGitRemoveWorktree(path, { force })（削除）。
// 【補足】削除の流れ（2 クリック方式）:
// 1. ゴミ箱ボタン → 確認パネルを開く（まだリクエストしない）
// 2. 「削除」→ force=false で削除リクエスト。デーモンが危険（未コミット変更・使用中セッション・ロック等）を
//    検出すると BLOCKING_CODES のエラーコードで拒否し、その理由をパネルに表示する
// 3. 拒否後の「それでも削除」→ force=true で再リクエストし、拒否理由をすべて上書きして削除する
// 応答が返るまでの間にユーザーが別の行に移ったり、ワークスペースが切り替わったりする競合を、
// confirmPathRef / latestRequest / shownWorkspaceRef で慎重に扱っているのがこのファイルの要点。

// 【補足】STATUS_CONCURRENCY: ワークツリー状態の取得を同時に何件まで走らせるか（1 件 = git プロセス 1 つ）。
const STATUS_CONCURRENCY = 3;
/** One identity for "no sessions", so a row's props stay equal. （「セッションなし」を常に同一の配列インスタンスで表し、行の props が等しいまま保たれるようにする。） */
// 【補足】毎回 [] を新しく作ると参照が変わり、memo 化した WorktreeRow が不要に再描画されるため。
const NO_SESSIONS: DaemonSessionSummary[] = [];
const SESSION_PAGE_SIZE = 100;
// Refusals a second, explicit click can override. `worktree_remove_refused`
// is git's own refusal of a removal that changed nothing, which is forceable
// far more often than not — see the route.
// 2 回目の明示的なクリックで上書き（force）できる拒否の一覧。`worktree_remove_refused` は、何も変更せずに
// 終わった削除を git 自身が拒否したもので、ほとんどの場合 force で強行できる — ルート側の実装を参照。
const BLOCKING_CODES = new Set([
  'worktree_dirty',
  'worktree_in_use',
  'worktree_locked',
  'worktree_nested_repository',
  'worktree_operation_in_progress',
  'worktree_remove_refused',
  'worktree_unmerged_commits',
  'worktree_status_unknown',
]);

// 【補足】削除操作 1 件分の UI 状態。path = 対象ワークツリー、blocked = デーモンが force なしでは拒否した
// 内容（あれば「それでも削除」ボタンを出す）、error = 拒否ではない失敗（再試行ボタンは出さない）、
// busy = リクエスト送信中か。blocked も error も無ければ「初回の確認」状態。
interface RemoveState {
  path: string;
  /**
   * Daemon refused without `force`: the code, its own count, git's words,
   * and the uncommitted change count when the same click would discard that
   * too without the refusal above mentioning it.
   *
   * 日本語
   * デーモンが `force` なしでは拒否した内容: エラーコード、そのコード固有の件数、git が出した文言、
   * そして上記の拒否理由では触れられていないが同じクリックで一緒に破棄されてしまう未コミット変更の件数。
   */
  blocked?: {
    code: string;
    count: number;
    detail?: string;
    /** Running sessions whose worktree could not be read, which may be here. （ワークツリーを読み取れなかった実行中セッションの数。ここで動いている可能性がある。） */
    sessionsUnknown?: number;
    /** Uncommitted work the same click would discard, whatever it refused on. （拒否理由が何であれ、同じクリックで破棄される未コミット変更の数。） */
    changes?: number;
    /** That work could not be counted, which is its own warning. （その変更数を数えられなかった。それ自体が警告に値する。） */
    statusUnknown?: boolean;
    /** A halted rebase, merge, cherry-pick, revert or bisect. （途中で止まっている rebase / merge / cherry-pick / revert / bisect。） */
    operation?: string;
    /** HEAD of a detached worktree that no ref contains. （どの ref からも辿れない、detached 状態のワークツリーの HEAD。） */
    unmergedHead?: string;
    /** The checkout holds an initialised submodule with its own repository. （チェックアウト内に独自リポジトリを持つ初期化済みサブモジュールがある。） */
    submodules?: boolean;
    /** Whether it does could not be checked, which is its own warning. （サブモジュールの有無を確認できなかった。それ自体が警告に値する。） */
    submodulesUnknown?: boolean;
  };
  error?: string;
  busy: boolean;
}

// 【補足】SDK が投げる HTTP エラーオブジェクトから、デーモンの応答ボディ（JSON）を取り出す。
// error は unknown 型なので、typeof チェックと型アサーションで安全に `body` を読む（無ければ null）。
function errorBody(error: unknown): Record<string, unknown> | null {
  const body =
    error && typeof error === 'object'
      ? (error as { body?: unknown }).body
      : undefined;
  return body && typeof body === 'object'
    ? (body as Record<string, unknown>)
    : null;
}

// 【補足】パスの末尾要素（ディレクトリ名）を返す。`/` と `\`（Windows）の両方で分割する。
function baseName(target: string): string {
  return target.split(/[/\\]/).filter(Boolean).at(-1) ?? target;
}

// 【補足】作業ツリーの変更数 = ステージ済み + 未ステージ + 未追跡 + コンフリクトの合計。
function changeCount(status: DaemonGitWorktreeStatus): number {
  return (
    (status.staged ?? 0) +
    (status.unstaged ?? 0) +
    (status.untracked ?? 0) +
    (status.conflicted ?? 0)
  );
}

/**
 * How a refusal or a failure explains itself, or `null` when the removal is
 * neither and the wording depends on the row instead.
 *
 * Lifted out of the row because the same answer has to be said in two places:
 * in the row's panel, and — when that row is not on screen to carry it — in
 * the notice above the list. A refusal reported without its reason is the
 * one thing a refusal exists to avoid.
 *
 * 日本語
 * 拒否または失敗がどう説明されるかを返す。削除がそのどちらでもなく、文言が行の状態次第で決まる場合は `null`。
 *
 * 行コンポーネントの外に切り出しているのは、同じ答えを 2 か所で言う必要があるため: 行のパネル内と、
 * その行が画面上になく説明を載せられないときの一覧上部の通知。理由を伴わない拒否の報告こそ、
 * 拒否という仕組みが避けるべき唯一のものだからだ。
 */
function refusalSentence(
  t: (key: string, vars?: Record<string, string | number>) => string,
  removal: RemoveState,
): string | null {
  // Tested for presence, like the panel's shape is: an error is never empty
  // (the handler fills one in), but reading one field two ways in one render
  // is how the panel came to show the first-click wording under a failure.
  // パネルの形と同じく「存在するか」で判定する: error が空文字になることはない（ハンドラが必ず何か入れる）が、
  // 1 回の描画の中で 1 つのフィールドを 2 通りに読むと、失敗の下に初回クリック用の文言が出てしまう
  // 不具合の原因になった。
  if (removal.error !== undefined) {
    return removal.error || t('gitWorktrees.removeFailed');
  }
  const blocked = removal.blocked;
  if (!blocked) return null;
  if (blocked.code === 'worktree_dirty') {
    return t('gitWorktrees.blockedDirty', { count: blocked.count });
  }
  if (blocked.code === 'worktree_in_use') {
    // Held only by sessions whose worktree could not be read: claiming they
    // are running here would be a number the daemon never found.
    // ワークツリーを読み取れなかったセッションだけが原因で使用中扱いになっている場合: それらがここで
    // 動いていると言うと、デーモンが実際には見つけていない数を示すことになる。
    if (blocked.count === 0 && blocked.sessionsUnknown) {
      return t('gitWorktrees.blockedInUseUnknown', {
        count: blocked.sessionsUnknown,
      });
    }
    return t('gitWorktrees.blockedInUse', { count: blocked.count });
  }
  if (blocked.code === 'worktree_locked') {
    return t('gitWorktrees.blockedLocked', { reason: blocked.detail ?? '' });
  }
  if (blocked.code === 'worktree_nested_repository') {
    return t(
      blocked.submodulesUnknown
        ? 'gitWorktrees.blockedSubmodulesUnknown'
        : 'gitWorktrees.blockedSubmodules',
    );
  }
  if (blocked.code === 'worktree_unmerged_commits') {
    return t('gitWorktrees.blockedUnmerged', {
      head: blocked.unmergedHead ?? '',
    });
  }
  if (blocked.code === 'worktree_operation_in_progress') {
    return t('gitWorktrees.blockedOperation', {
      operation: blocked.operation ?? '',
    });
  }
  if (blocked.code === 'worktree_remove_refused') {
    // git's own sentence says more than any wording here could, and it
    // names the override. Fall back only when the daemon sent none.
    // git 自身の文言はここで用意できるどんな文言よりも多くを語り、上書き方法（force）にも触れている。
    // デーモンが文言を送ってこなかったときだけ既定文言にフォールバックする。
    return blocked.detail || t('gitWorktrees.blockedRefused');
  }
  return t('gitWorktrees.blockedUnknown');
}

// 【補足】ワークツリー 1 行分のコンポーネント。memo() で包んでいるので props が変わらない限り再描画されない
// （状態が 1 件届くたびに全行が再描画されるのを防ぐ）。表示内容: 名前・バッジ（メイン/現在/ロック/prunable）・
// ブランチ・HEAD の短縮ハッシュ・作業ツリー状態・ゴミ箱ボタン・パス・そこで動くセッションのチップ・確認パネル。
const WorktreeRow = memo(function WorktreeRow({
  worktree,
  status,
  sessions,
  removal,
  busy,
  onOpenSession,
  onRemove,
  onCancelRemove,
}: {
  worktree: DaemonGitWorktree;
  status: DaemonGitWorktreeStatus | null | undefined;
  sessions: DaemonSessionSummary[];
  removal: RemoveState | null;
  /** A removal of THIS worktree is in flight, whichever row is confirming. （どの行が確認中であれ、このワークツリーの削除リクエストが進行中。） */
  busy: boolean;
  onOpenSession?: (sessionId: string) => void;
  onRemove: (path: string, force: boolean) => void;
  onCancelRemove: () => void;
}) {
  const { t } = useI18n();
  const confirmRef = useRef<HTMLDivElement | null>(null);
  const rowRef = useRef<HTMLDivElement | null>(null);
  // Not just open or shut: the panel swaps its own buttons as a confirmation
  // becomes a refusal and a refusal becomes an error, and the keyboard falls
  // out of it each time one it was on is unmounted.
  // 開/閉の 2 値ではない: 確認が拒否に、拒否がエラーに変わるたびにパネルは自分のボタンを差し替え、
  // キーボードフォーカスが乗っていたボタンがアンマウントされるたびにフォーカスが外れてしまう。
  // 【補足】そのため「パネルの形」（null / エラー文 / 拒否コード / 'confirm'）を 1 つの値にまとめ、
  // それが変わったときに下の useEffect でフォーカスを救出する。
  const confirmShape =
    removal === null
      ? null
      : (removal.error ?? removal.blocked?.code ?? 'confirm');
  // A rescue, not a summons: this moves the keyboard only when it has
  // nowhere to be — the button it was on was just unmounted, which leaves it
  // on the page body or on the dialog around this row. Anywhere else, the
  // user put it there: typing in the filter box while this row comes back
  // into view with its panel open, or while a refusal lands in it, is not a
  // reason to take it away.
  // 救出であって呼び出しではない: キーボードフォーカスを動かすのは、行き場がないとき — 乗っていたボタンが
  // ちょうどアンマウントされ、フォーカスがページの body かこの行を囲むダイアログに残っているとき — だけ。
  // それ以外の場所にあるなら、ユーザーが自分で置いたものだ: パネルを開いたままの行が再び表示されたり、
  // 拒否が届いたりしている間に検索欄で入力していても、それはフォーカスを奪う理由にはならない。
  useEffect(() => {
    if (confirmShape === null) return;
    const active = document.activeElement;
    const row = rowRef.current;
    const lost =
      !active ||
      active === document.body ||
      (row !== null && (row.contains(active) || active.contains(row)));
    if (lost) confirmRef.current?.querySelector('button')?.focus();
  }, [confirmShape]);
  // 【補足】削除可能なのは、メインのワークツリーでも bare でも現在のワークスペース自身でもないものだけ。
  // prunable（git がすでに実体を見失ったエントリ）や bare は状態取得の対象外。
  const removable = !worktree.isMain && !worktree.bare && !worktree.isWorkspace;
  const skipStatus = worktree.prunable !== undefined || worktree.bare;

  // 【補足】状態表示: undefined = 取得待ち（スピナー）、null または available=false = 取得失敗、
  // それ以外は変更数（0 なら「クリーン」）。
  let statusNode: ReactNode = null;
  if (!skipStatus) {
    if (status === undefined) {
      statusNode = (
        <span className={styles.status} data-testid="worktree-status">
          <Loader2Icon size={11} className={styles.spin} />
        </span>
      );
    } else if (status === null || !status.available) {
      statusNode = (
        <span className={styles.status} data-testid="worktree-status">
          {t('gitWorktrees.statusError')}
        </span>
      );
    } else {
      const changes = changeCount(status);
      statusNode = (
        <span
          className={`${styles.status}${changes > 0 ? ` ${styles.statusDirty}` : ''}`}
          data-testid="worktree-status"
        >
          {changes > 0
            ? t('gitWorktrees.dirty', { count: changes })
            : t('gitWorktrees.clean')}
        </span>
      );
    }
  }

  // 【補足】確認パネルの本文: 拒否/失敗の文があればそれを、なければ行の状態に応じた確認文
  // （prunable 用、detached 用、通常）を使う。
  let confirmNode: ReactNode = null;
  if (removal) {
    const refusal = refusalSentence(t, removal);
    let text: string;
    if (refusal !== null) {
      text = refusal;
    } else if (worktree.prunable !== undefined) {
      // Git has already lost this worktree, so clearing the entry is
      // bookkeeping: promising to delete a directory would be wrong either
      // way — it is usually gone already, and where it survives its files are
      // left alone. What does go is the bookkeeping git kept for it, which is
      // what the wording says.
      // git はこのワークツリーをすでに見失っているので、エントリの削除は管理情報の後始末にすぎない:
      // ディレクトリを削除すると約束するのはどちらにしても誤り — たいていすでに無く、残っていても
      // そのファイルには手を付けない。消えるのは git がそのために保持していた管理情報で、文言はそれを伝える。
      text = t('gitWorktrees.confirmStale');
    } else if (worktree.branch === null && worktree.detached) {
      // No branch to keep, so the ordinary wording would promise one. What
      // this removal really takes is every commit nothing else points at.
      // 残すべきブランチが無いので、通常の文言だとブランチが残ると約束してしまう。この削除が実際に
      // 失わせるのは、他の何からも参照されていないすべてのコミットだ。
      text = t('gitWorktrees.confirmDetached');
    } else {
      text = t('gitWorktrees.confirm');
    }
    // Whatever the daemon refused on, the second click overrides all of it at
    // once, so everything else it would take is named here too. Each stays its
    // own sentence: a lock reason is free-form text that need not end in
    // punctuation.
    // デーモンが何を理由に拒否したにせよ、2 回目のクリックはそれらをすべて一度に上書きするので、
    // 失われる他のものもすべてここで挙げる。各項目は独立した文にする: ロック理由は自由記述で、
    // 句読点で終わっているとは限らないため。
    // 【補足】主たる拒否コードと重複する項目は also に入れない（同じ警告を 2 回出さない）。
    const blocked = removal.blocked;
    const also: string[] = [];
    if (blocked) {
      if (blocked.sessionsUnknown && blocked.count > 0) {
        also.push(
          t('gitWorktrees.blockedInUseUnknown', {
            count: blocked.sessionsUnknown,
          }),
        );
      }
      if (blocked.changes !== undefined && blocked.code !== 'worktree_dirty') {
        also.push(t('gitWorktrees.blockedDirty', { count: blocked.changes }));
      }
      if (blocked.statusUnknown && blocked.code !== 'worktree_status_unknown') {
        also.push(t('gitWorktrees.blockedUnknown'));
      }
      if (
        blocked.unmergedHead &&
        blocked.code !== 'worktree_unmerged_commits'
      ) {
        also.push(
          t('gitWorktrees.blockedUnmerged', { head: blocked.unmergedHead }),
        );
      }
      if (blocked.code !== 'worktree_nested_repository') {
        if (blocked.submodules) {
          also.push(t('gitWorktrees.blockedSubmodules'));
        } else if (blocked.submodulesUnknown) {
          also.push(t('gitWorktrees.blockedSubmodulesUnknown'));
        }
      }
      if (
        blocked.operation &&
        blocked.code !== 'worktree_operation_in_progress'
      ) {
        also.push(
          t('gitWorktrees.blockedOperation', { operation: blocked.operation }),
        );
      }
    }
    confirmNode = (
      <div className={styles.confirm} role="alert" ref={confirmRef}>
        <span
          className={`${styles.confirmText}${removal.error !== undefined ? ` ${styles.error}` : ''}`}
        >
          <span className={styles.sentence}>{text}</span>
          {also.map((sentence) => (
            <span key={sentence} className={styles.sentence}>
              {sentence}
            </span>
          ))}
        </span>
        <div className={styles.confirmActions}>
          <button
            type="button"
            className={styles.btn}
            disabled={removal.busy || busy}
            onClick={onCancelRemove}
          >
            {t('gitWorktrees.cancel')}
          </button>
          {removal.error === undefined && (
            <button
              type="button"
              className={`${styles.btn} ${styles.btnDanger}`}
              disabled={removal.busy || busy}
              onClick={() =>
                onRemove(worktree.path, removal.blocked !== undefined)
              }
            >
              {(removal.busy || busy) && (
                <Loader2Icon size={12} className={styles.spin} />
              )}
              {removal.busy || busy
                ? t('gitWorktrees.removing')
                : removal.blocked
                  ? t('gitWorktrees.removeAnyway')
                  : t('gitWorktrees.remove')}
            </button>
          )}
        </div>
      </div>
    );
  }

  // 【補足】下の JSX 内にある既存コメント（ブランチ名の箇所）の訳: 行内で他に切り詰め表示されるテキストには
  // title（ツールチップ）が付いている。ブランチ名も同じくらい切り詰められやすいので、こちらにも title を付ける。
  // 【補足】セッションチップは、接続クライアントがあるか実行中プロンプトがあるセッションを「ライブ」として
  // 強調表示し、クリックでそのセッションを開く（onOpenSession が無ければ無効）。
  return (
    <div className={styles.row} data-testid="git-worktree-row" ref={rowRef}>
      <div className={styles.rowMain}>
        <span className={styles.name} title={worktree.path}>
          {worktree.slug ?? baseName(worktree.path)}
        </span>
        {worktree.isMain && (
          <span className={`${styles.badge} ${styles.badgeMain}`}>
            {t('gitWorktrees.main')}
          </span>
        )}
        {worktree.isWorkspace && (
          <span className={`${styles.badge} ${styles.badgeMain}`}>
            {t('gitWorktrees.current')}
          </span>
        )}
        {worktree.locked !== undefined && (
          <span
            className={`${styles.badge} ${styles.badgeWarn}`}
            title={worktree.locked || undefined}
          >
            {t('gitWorktrees.locked')}
          </span>
        )}
        {worktree.prunable !== undefined && (
          <span
            className={`${styles.badge} ${styles.badgeWarn}`}
            title={worktree.prunable || undefined}
          >
            {t('gitWorktrees.prunable')}
          </span>
        )}
        <span className={styles.branch}>
          <GitBranchIcon size={11} />
          {/* The only other truncated text in the row carries a title; a
              branch name is just as likely to be the part that is cut. */}
          <span
            className={styles.branchName}
            title={worktree.branch ?? undefined}
          >
            {worktree.branch ??
              (worktree.detached
                ? t('gitWorktrees.detached')
                : t('gitWorktrees.bare'))}
          </span>
        </span>
        {worktree.head && (
          <span className={styles.meta} title={worktree.head}>
            {worktree.head.slice(0, 7)}
          </span>
        )}
        {statusNode}
        <span className={styles.spacer} />
        {removable && !removal && !busy && (
          <button
            type="button"
            className={styles.removeBtn}
            onClick={() => onRemove(worktree.path, false)}
            aria-label={t('gitWorktrees.removeLabel', {
              name: worktree.slug ?? baseName(worktree.path),
            })}
          >
            <Trash2Icon size={13} />
          </button>
        )}
      </div>
      <div className={styles.path}>{worktree.path}</div>
      {sessions.length > 0 && (
        <div className={styles.sessions}>
          {sessions.map((session) => {
            const live =
              (session.clientCount ?? 0) > 0 ||
              session.hasActivePrompt === true;
            const label = session.displayName || session.sessionId.slice(0, 8);
            return (
              <button
                key={session.sessionId}
                type="button"
                className={`${styles.sessionChip}${live ? ` ${styles.sessionLive}` : ''}`}
                title={label}
                disabled={!onOpenSession}
                onClick={() => onOpenSession?.(session.sessionId)}
              >
                {label}
              </button>
            );
          })}
        </div>
      )}
      {confirmNode}
    </div>
  );
});

// 【補足】ワークツリータブ本体。GitDialog.tsx から描画される。onSubtitleChange でダイアログの副題
// （ワークツリー数）を親へ伝え、onNewWorktreeSession があれば「新しいワークツリーでセッション開始」ボタンを出す。
export function GitWorktreesContent({
  workspaceCwd,
  onOpenSession,
  onNewWorktreeSession,
  onSubtitleChange,
}: {
  workspaceCwd: string;
  onOpenSession?: (sessionId: string) => void;
  onNewWorktreeSession?: () => void;
  onSubtitleChange?: (subtitle: string | undefined) => void;
}) {
  const { client } = useWorkspace();
  const { t } = useI18n();
  // Kept through a failed refresh only while a removal's *explanation* is on
  // screen, which is what the placeholder would otherwise replace. An
  // unanswered confirmation is not one: it would hold a list that may already
  // be missing the row a successful removal took, with its button still
  // armed. With no
  // explanation to protect, a stale list is worse than saying nothing: the
  // rows would still show a worktree the removal just took away.
  // 一覧の更新が失敗しても前の一覧を残すのは、削除の「説明」（拒否/失敗の理由）が画面に出ている間だけ。
  // そうでなければプレースホルダーがそれを置き換えてしまうため。未回答の確認はこれに当たらない: それを
  // 理由に残すと、削除が成功して消えたはずの行がまだ残り、ボタンも押せる状態の一覧を保持してしまう
  // かもしれない。守るべき説明がないなら、古い一覧は何も表示しないより悪い: 削除で消えたばかりの
  // ワークツリーが行として表示され続けるからだ。
  const [list, setList] = useState<DaemonGitWorktreesResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [sessions, setSessions] = useState<DaemonSessionSummary[]>([]);
  const [statuses, setStatuses] = useState<
    Record<string, DaemonGitWorktreeStatus | null>
  >({});
  const [filter, setFilter] = useState('');
  const [removal, setRemoval] = useState<RemoveState | null>(null);
  // Outlives the row it is about: the removal succeeded, so the refresh that
  // follows drops that row, and a message rendered inside it would go with it.
  // 対象の行より長生きする通知: 削除は成功したので、続く再取得でその行は消え、行の中に描画した
  // メッセージも一緒に消えてしまう。だから行の外に置く。
  const [notice, setNotice] = useState<string | null>(null);
  // Removals in flight, by path. A confirmation can only be open on one row,
  // so without this a row whose request is outstanding re-arms its trash
  // button the moment the user opens a confirmation somewhere else.
  // 進行中の削除をパスごとに保持する。確認パネルは 1 行にしか開けないので、これが無いと、リクエスト
  // 応答待ちの行は、ユーザーが別の行で確認を開いた瞬間にゴミ箱ボタンが再び押せる状態に戻ってしまう。
  const [removing, setRemoving] = useState<readonly string[]>([]);
  // Which row is confirming, read synchronously: a request settles long after
  // the render that issued it, and the answer has to reach the row it is
  // about or, failing that, somewhere the user will see it.
  // どの行が確認中かを同期的に読むための ref: リクエストの完了は発行した描画よりずっと後になるので、
  // その応答は対象の行へ、それが無理ならユーザーが目にする別の場所へ届けなければならない。
  // 【補足】state はクロージャに古い値が閉じ込められるが、ref.current は常に最新値を読める。
  const confirmPathRef = useRef<string | null>(null);
  // Which request each path's answer is for. An answer is only ever applied
  // by the request that is still the latest for its path in the repository
  // on screen: switching away and back leaves the workspace the same, and
  // an older request's answer landing in a newer one's panel re-arms a
  // destructive button over a request that has not been answered yet.
  // 各パスの応答がどのリクエストに対するものかを識別する連番。応答を反映できるのは、画面上のリポジトリで
  // そのパスに対する最新のリクエストだけ: 別のワークスペースに切り替えて戻ってもワークスペースは同じになり、
  // 古いリクエストの応答が新しいリクエストのパネルに反映されると、まだ応答が無いリクエストの上に
  // 破壊的なボタンが再び押せる状態で出てしまう。
  const requestSeq = useRef(0);
  // Paths git has let go of since the list on screen was read. Filtered out
  // of view rather than out of the list itself: a new list object would
  // send every remaining row back to git for its state, one process each.
  // 画面上の一覧を読んだ後に git が手放したパスの集合。一覧そのものからではなく表示からだけ除外する:
  // 新しい一覧オブジェクトを作ると、残りのすべての行の状態を git に再問い合わせする（1 行 1 プロセス）
  // ことになるため（状態取得の useEffect が list の変化をトリガーにしているから）。
  const [gone, setGone] = useState<ReadonlySet<string>>(() => new Set());
  const latestRequest = useRef(new Map<string, number>());
  // Which repository the rows belong to. A request that is no longer the
  // latest for its path may not touch the panel or the in-flight mark — a
  // newer one owns those — but a success it reports is still a fact about
  // this repository: the registration is gone, and the directory may not be.
  // 行がどのリポジトリのものか。そのパスの最新ではなくなったリクエストは、パネルや進行中マークに触れては
  // ならない（新しいリクエストがそれらを持っている）が、それが報告する成功は依然としてこのリポジトリに
  // 関する事実だ: 登録は消えており、ディレクトリは残っているかもしれない。
  // 【補足】generation は一覧の再取得トリガー（値を +1 すると下の取得用 useEffect が再実行される）。
  const shownWorkspaceRef = useRef(workspaceCwd);
  const [generation, setGeneration] = useState(0);

  useEffect(() => {
    // Another workspace is another repository: its worktrees and their state
    // have nothing to do with what is on screen, so drop both rather than
    // render the previous repository's rows until the new list lands.
    // 別のワークスペースは別のリポジトリ: そのワークツリーと状態は画面上のものと無関係なので、
    // 新しい一覧が届くまで前のリポジトリの行を描画せず、両方とも破棄する。
    setList(null);
    setStatuses({});
    setNotice(null);
    setRemoving([]);
    confirmPathRef.current = null;
    latestRequest.current = new Map();
    shownWorkspaceRef.current = workspaceCwd;
    setGone(new Set());
    // A confirmation is about a row of the previous repository, and it is
    // matched to rows by path — which another repository can spell the same.
    // 確認パネルは前のリポジトリの行についてのもので、行とはパスで対応付けている — 別のリポジトリでも
    // 同じ綴りのパスがありうるので、ここで閉じておく。
    setRemoval(null);
  }, [client, workspaceCwd]);

  // 【補足】一覧とセッションを並行取得する（Promise.all）。セッション取得の失敗は空配列で握りつぶし、
  // 一覧表示自体は続ける。cancelled フラグで、依存値が変わった後に古い応答が state を上書きしないようにする。
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(false);
    const ws = client.workspaceByCwd(workspaceCwd);
    void Promise.all([
      ws.workspaceGitWorktrees(),
      ws
        .listWorkspaceSessions({ pageSize: SESSION_PAGE_SIZE })
        .catch(() => [] as DaemonSessionSummary[]),
    ])
      .then(([result, sessionList]) => {
        if (cancelled) return;
        setList(result);
        // Read after every removal that has succeeded — each one restarts
        // this read — so it already leaves out what they took.
        // この読み取りは成功した削除のたびに再実行される（各削除がこれを再開させる）ので、削除された
        // ものはすでに含まれていない。だから gone をリセットしてよい。
        setGone(new Set());
        setSessions(sessionList);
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
  }, [client, workspaceCwd, generation]);

  // Working-tree state is one git process per worktree; fetch it after the
  // list renders, a few at a time, so a repository with hundreds of
  // worktrees still lists instantly.
  //
  // Every list this effect sees is read again rather than reused: another
  // session can dirty a worktree while this tab sits open, and a badge that
  // says "clean" because it was cached is worse than one that takes a moment
  // to arrive. Values already on screen stay until their replacement lands,
  // so no row flashes empty during a refresh.
  //
  // 日本語
  // 作業ツリーの状態はワークツリーごとに git プロセス 1 つ。一覧の描画後に数件ずつ取得するので、
  // ワークツリーが数百あるリポジトリでも一覧は即座に表示される。
  //
  // この effect が受け取る一覧は毎回読み直し、キャッシュを再利用しない: このタブを開いている間に別の
  // セッションがワークツリーを変更しうるし、キャッシュのせいで「クリーン」と表示されるバッジは、
  // 届くのに少し時間がかかるバッジより悪い。画面上の既存値は置き換えが届くまで残すので、
  // 再取得中に行が空表示でちらつくことはない。
  // 【補足】並行数制限の仕組み: 共有キュー（queue）から STATUS_CONCURRENCY 個の worker が順に
  // パスを取り出して処理する（ワーカープール方式）。shift() は配列の先頭を取り出す（Java の Queue#poll に相当）。
  useEffect(() => {
    if (!list?.available) return;
    let cancelled = false;
    const ws = client.workspaceByCwd(workspaceCwd);
    const queue = list.worktrees
      .filter((w) => w.prunable === undefined && !w.bare)
      .map((w) => w.path);
    const worker = async () => {
      while (!cancelled) {
        const next = queue.shift();
        if (next === undefined) return;
        let status: DaemonGitWorktreeStatus | null;
        try {
          status = await ws.workspaceGitWorktreeStatus(next);
        } catch {
          status = null;
        }
        if (cancelled) return;
        setStatuses((prev) => ({ ...prev, [next]: status }));
      }
    };
    void Promise.all(
      Array.from({ length: STATUS_CONCURRENCY }, () => worker()),
    );
    return () => {
      cancelled = true;
    };
  }, [client, workspaceCwd, list]);

  // 【補足】副題（「N 個のワークツリー」）を計算し、変わるたびに親（GitDialog）へ通知する。
  const subtitle = list?.available
    ? t('gitWorktrees.subtitle', {
        count: list.worktrees.filter((w) => !gone.has(w.path)).length,
      })
    : undefined;
  useEffect(() => {
    onSubtitleChange?.(subtitle);
  }, [onSubtitleChange, subtitle]);

  // 【補足】ゴミ箱/削除/それでも削除ボタンから呼ばれる削除処理。手順:
  // 1. 別の行（または未確認）なら確認パネルを開くだけで return（1 クリック目）
  // 2. 同じ行の 2 回目以降なら busy にし、既に同じパスの削除が進行中なら何もしない
  // 3. requestSeq で ID を採番し latestRequest に記録（このリクエストが最新かを後で判定するため）
  // 4. workspaceGitRemoveWorktree(path, { force }) を呼び、成功/失敗を settle() で反映する
  const remove = useCallback(
    (path: string, force: boolean) => {
      const opening = !removal || removal.path !== path;
      confirmPathRef.current = path;
      setRemoval(opening ? { path, busy: false } : { ...removal, busy: true });
      if (opening) return;
      if (removing.includes(path)) return;
      setNotice(null);
      setRemoving((prev) => [...prev, path]);
      const id = (requestSeq.current += 1);
      latestRequest.current.set(path, id);
      const isCurrent = () => latestRequest.current.get(path) === id;
      // Every write below is scoped to the path it is about: by the time a
      // request settles the user may be confirming a different row, and this
      // state is what puts a "Remove anyway" button under their cursor.
      // 以下の書き込みはすべて対象パスに限定する: リクエストが完了する頃にはユーザーは別の行を確認中かも
      // しれず、この state こそがユーザーのカーソルの下に「それでも削除」ボタンを出すものだからだ。
      const settle = (next: RemoveState | null) => {
        if (confirmPathRef.current === path) {
          confirmPathRef.current = next?.path ?? null;
          setRemoval(next);
          return;
        }
        // The user moved to another row, so this answer has no panel to land
        // in. A refusal dropped here would be a destructive action declined
        // with nothing said about it.
        // ユーザーは別の行に移ったので、この応答を表示するパネルがない。ここで拒否を捨てると、
        // 破壊的操作が断られたのに何も知らされないことになる。だから上部の通知に出す。
        if (next?.blocked || next?.error !== undefined) {
          setNotice(
            t('gitWorktrees.refusedElsewhere', {
              name: baseName(path),
              reason: refusalSentence(t, next) ?? '',
            }),
          );
        }
      };
      const finish = () =>
        setRemoving((prev) => prev.filter((inFlight) => inFlight !== path));
      // The registration is gone, whatever the refresh that follows says or
      // however long it takes: a row left on screen until then carries a
      // live trash button for a worktree git no longer has.
      // 続く再取得が何と言おうと、どれだけ時間がかかろうと、登録はもう消えている: それまで行を画面に
      // 残すと、git がもう持っていないワークツリーに対して押せるゴミ箱ボタンが出たままになる。
      const dropRow = () => setGone((prev) => new Set(prev).add(path));
      client
        .workspaceByCwd(workspaceCwd)
        .workspaceGitRemoveWorktree(path, { force })
        .then((result) => {
          if (shownWorkspaceRef.current !== workspaceCwd) return;
          if (isCurrent()) {
            finish();
            settle(null);
          } else if (confirmPathRef.current === path) {
            // A newer request for this path owns the in-flight mark, but
            // whatever its panel says — a refusal it got while this one was
            // still deleting, or a confirmation never sent — is about a
            // worktree that is now gone.
            // このパスに対する新しいリクエストが進行中マークを持っているが、そのパネルが何を表示していても
            // — この削除がまだ実行中に受けた拒否であれ、送られなかった確認であれ — 対象のワークツリーは
            // もう消えている。だからパネルを閉じる。
            confirmPathRef.current = null;
            setRemoval(null);
          }
          dropRow();
          // The row is about to disappear, which on its own reads as "the
          // directory is gone" — the very thing the confirmation promised and
          // the daemon is reporting it could not do.
          // 行はまもなく消え、それだけだと「ディレクトリも消えた」と読める — それはまさに確認文が約束し、
          // デーモンが「できなかった」と報告していることだ。だからディレクトリが残った旨を通知する。
          if (result?.directoryRemains) {
            setNotice(
              t('gitWorktrees.keptDirectory', { name: baseName(path) }),
            );
          }
          setGeneration((g) => g + 1);
        })
        .catch((err: unknown) => {
          if (!isCurrent()) return;
          finish();
          // Even a refusal can leave the repository changed — the daemon's
          // last resort for a stale entry takes and releases git's own locks
          // across the repository, and can prune an entry and then report the
          // refusal it found afterwards — so re-read the list rather than
          // leaving rows on screen that git no longer has.
          // 拒否であってもリポジトリが変化していることがある — 古いエントリに対するデーモンの最終手段は
          // リポジトリ全体で git 自身のロックを取得・解放し、エントリを prune した後で見つけた拒否を
          // 報告することがある — ので、git がもう持っていない行を残さないよう一覧を読み直す。
          setGeneration((g) => g + 1);
          const body = errorBody(err);
          const code = typeof body?.['code'] === 'string' ? body['code'] : '';
          // Not listed any more is what the user asked for: something else —
          // another tab, the session's own cleanup, a prune — got there
          // first. Calling that a refusal would report a success as failure.
          // 一覧に無いことはユーザーが求めた結果そのもの: 別のタブ、セッション自身の後始末、prune など
          // 何か別のものが先に削除しただけだ。それを拒否と呼ぶと、成功を失敗として報告することになる。
          if (code === 'worktree_not_found') {
            settle(null);
            dropRow();
            return;
          }
          if (BLOCKING_CODES.has(code)) {
            // Chosen by code, not by which field happens to be present:
            // an in-use refusal carries both, and reading `changes` there
            // would report uncommitted work as a number of sessions.
            // どのフィールドがたまたま存在するかではなく、コードで選ぶ: 使用中（in-use）の拒否は両方の
            // フィールドを持つので、そこで `changes` を読むと未コミット変更の件数をセッション数として報告してしまう。
            // 【補足】以下、応答ボディの各フィールドを typeof で検証しながら取り出し、存在するものだけを
            // 条件付きスプレッド（`...(cond ? { x } : {})`）で blocked に詰める。
            const field = code === 'worktree_in_use' ? 'sessions' : 'changes';
            const count = typeof body?.[field] === 'number' ? body[field] : 0;
            const detail =
              typeof body?.['detail'] === 'string'
                ? body['detail']
                : typeof body?.['reason'] === 'string'
                  ? body['reason']
                  : undefined;
            const changes =
              typeof body?.['changes'] === 'number'
                ? body['changes']
                : undefined;
            const statusUnknown = body?.['statusUnknown'] === true;
            const sessionsUnknown =
              code === 'worktree_in_use' &&
              typeof body?.['sessionsUnknown'] === 'number'
                ? body['sessionsUnknown']
                : 0;
            const operation =
              typeof body?.['operation'] === 'string'
                ? body['operation']
                : undefined;
            const unmergedHead =
              typeof body?.['unmergedHead'] === 'string'
                ? body['unmergedHead']
                : undefined;
            const submodules = body?.['submodules'] === true;
            const submodulesUnknown = body?.['submodulesUnknown'] === true;
            settle({
              path,
              blocked: {
                code,
                count,
                ...(detail ? { detail } : {}),
                ...(sessionsUnknown > 0 ? { sessionsUnknown } : {}),
                ...(changes !== undefined ? { changes } : {}),
                ...(statusUnknown ? { statusUnknown: true } : {}),
                ...(operation ? { operation } : {}),
                ...(unmergedHead ? { unmergedHead } : {}),
                ...(submodules ? { submodules: true } : {}),
                ...(submodulesUnknown ? { submodulesUnknown: true } : {}),
              },
              busy: false,
            });
            return;
          }
          // The daemon names which workspace blocks the removal, because the
          // one that does may be rooted below the worktree — and then the
          // sentence alone leaves the user with nothing to go and remove.
          // デーモンは削除を妨げているワークスペースの名前を返す。妨げているワークスペースはこのワークツリーの
          // 配下に根を持つ場合があり、そのとき文言だけでは、ユーザーは何を先に削除すればよいか分からないからだ。
          if (code === 'worktree_is_workspace') {
            const root = body?.['workspaceCwd'];
            settle({
              path,
              error: t('gitWorktrees.blockedWorkspaceHere', {
                name: typeof root === 'string' ? baseName(root) : '',
              }),
              busy: false,
            });
            return;
          }
          // A classified git failure carries the machine token in `error` and
          // git's own sentence in `message`; every other shape puts the
          // sentence in `error` and has no `message`. Prefer the sentence.
          // An empty string is no sentence: git can die with nothing on
          // either stream, and passing that on renders an error as nothing.
          // 分類済みの git 失敗は機械向けトークンを `error` に、git 自身の文を `message` に入れる。それ以外の
          // 形は文を `error` に入れ、`message` を持たない。文のほうを優先する。空文字は文ではない:
          // git は stdout/stderr のどちらにも何も出さずに終了することがあり、それをそのまま渡すと
          // エラーが空表示になってしまう。
          const said = (key: string) => {
            const value = body?.[key];
            return typeof value === 'string' && value.trim() !== ''
              ? value
              : undefined;
          };
          const message =
            said('message') ?? said('error') ?? t('gitWorktrees.removeFailed');
          settle({ path, error: message, busy: false });
        });
    },
    [client, workspaceCwd, removal, removing, t],
  );

  // 【補足】表示対象: 削除済み（gone）を除き、検索語がパス・ブランチ名・slug のいずれかに部分一致するもの。
  const q = filter.trim().toLowerCase();
  const visible = useMemo(
    () =>
      list?.worktrees.filter(
        (w) =>
          !gone.has(w.path) &&
          (!q ||
            w.path.toLowerCase().includes(q) ||
            (w.branch ?? '').toLowerCase().includes(q) ||
            (w.slug ?? '').toLowerCase().includes(q)),
      ) ?? [],
    [list, q, gone],
  );
  // Joined once per session list rather than re-scanned inside every row on
  // every one of the N status arrivals.
  // セッション一覧ごとに 1 回だけパス別に結合する。N 件の状態が届くたびに各行の中で再走査しないため。
  const sessionsByPath = useMemo(() => {
    const byPath = new Map<string, DaemonSessionSummary[]>();
    for (const session of sessions) {
      const key = session.worktree?.path;
      if (key === undefined) continue;
      const bucket = byPath.get(key);
      if (bucket) bucket.push(session);
      else byPath.set(key, [session]);
    }
    return byPath;
  }, [sessions]);
  // 【補足】確認パネルの「キャンセル」。進行中のリクエスト自体は取り消さない（パネルを閉じるだけ）。
  const cancelRemove = useCallback(() => {
    confirmPathRef.current = null;
    setRemoval(null);
  }, []);

  // A refusal belongs to a row; if that row is not on screen — filtered out,
  // or dropped by a refresh that arrived while the request was in flight —
  // the panel it would have opened in is not there and the answer would be
  // lost. Not being on screen is the whole condition: the sentence says the
  // removal was refused while the user was looking elsewhere, which is true
  // either way, and a refusal with nowhere to land is the one case that must
  // not go unsaid.
  // 拒否は行に属する。その行が画面上にない — 絞り込みで隠れた、あるいはリクエスト中に届いた再取得で
  // 消えた — 場合、開くはずだったパネルが存在せず、応答が失われてしまう。条件は「画面上にないこと」だけ:
  // 文言は「ユーザーが別の場所を見ている間に削除が拒否された」と述べ、それはどちらの場合でも正しい。
  // 行き場のない拒否こそ、黙って捨ててはならない唯一のケースだ。
  const strandedRemoval =
    removal &&
    (removal.blocked || removal.error !== undefined) &&
    !visible.some((w) => w.path === removal.path)
      ? removal
      : null;

  // A refusal or failure being shown keeps the list on screen for it to be
  // read in, even when the refresh behind it failed.
  // 拒否や失敗を表示している間は、背後の再取得が失敗しても、それを読めるよう一覧を画面に残す。
  // 【補足】body の分岐: 初回読み込み中 → エラー（説明表示中でなければ）→ 利用不可（Git リポジトリでない等）
  // → 該当なし/空 → 一覧、の優先順。
  const answerOnScreen = Boolean(
    removal && (removal.blocked || removal.error !== undefined),
  );
  const listIsStale = error && Boolean(list) && answerOnScreen;
  let body: ReactNode;
  if (loading && !list) {
    body = (
      <div className={styles.placeholder}>{t('gitWorktrees.loading')}</div>
    );
  } else if (error && (!list || !answerOnScreen)) {
    body = <div className={styles.placeholder}>{t('gitWorktrees.error')}</div>;
  } else if (!list || !list.available) {
    body = (
      <div className={styles.placeholder}>{t('gitWorktrees.unavailable')}</div>
    );
  } else if (visible.length === 0) {
    body = (
      <div className={styles.placeholder}>
        {t(q ? 'gitWorktrees.noMatches' : 'gitWorktrees.empty')}
      </div>
    );
  } else {
    body = (
      <div className={styles.list}>
        {visible.map((worktree) => (
          <WorktreeRow
            key={worktree.path}
            worktree={worktree}
            status={statuses[worktree.path]}
            sessions={sessionsByPath.get(worktree.path) ?? NO_SESSIONS}
            removal={removal?.path === worktree.path ? removal : null}
            busy={removing.includes(worktree.path)}
            onOpenSession={onOpenSession}
            onRemove={remove}
            onCancelRemove={cancelRemove}
          />
        ))}
      </div>
    );
  }

  return (
    <div className={styles.content}>
      <div className={styles.toolbar}>
        <label className={styles.filter}>
          <SearchIcon size={13} />
          <input
            className={styles.filterInput}
            type="search"
            placeholder={t('gitWorktrees.filter')}
            aria-label={t('gitWorktrees.filter')}
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
        </label>
        {onNewWorktreeSession && list?.available && (
          <button
            type="button"
            className={styles.newButton}
            onClick={onNewWorktreeSession}
          >
            <PlusIcon size={13} />
            {t('gitWorktrees.newSession')}
          </button>
        )}
      </div>
      {strandedRemoval !== null && (
        <div className={styles.notice} role="status">
          {t('gitWorktrees.refusedElsewhere', {
            name: baseName(strandedRemoval.path),
            reason: refusalSentence(t, strandedRemoval) ?? '',
          })}
        </div>
      )}
      {listIsStale && (
        // The rows around the refusal are from before a refresh that failed,
        // whether any of them match the filter or not; rows that look current
        // and are not are what misleads.
        // 拒否の周りの行は、失敗した再取得より前のもの（絞り込みに一致するかどうかに関係なく）。
        // 最新に見えて実はそうでない行こそが誤解を招くので、その旨を通知する。
        <div className={styles.notice} role="status">
          {t('gitWorktrees.refreshFailed')}
        </div>
      )}
      {notice && (
        <div
          className={styles.notice}
          role="status"
          data-testid="worktree-notice"
        >
          {notice}
        </div>
      )}
      {body}
    </div>
  );
}
