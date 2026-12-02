import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { dp } from './dialogStyles';
import { sessionMatchesGitQuery } from '../sidebar/sessionSearch';
import {
  useConnection,
  type DaemonSessionSummary,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import { useListboxKeyboard } from '../../hooks/useListboxKeyboard';
import { useFilterInput } from '../../hooks/useFilterInput';
import { SessionRow } from './SessionRow';
import { useScopedSessions } from '../../hooks/useScopedSessions';
import { sessionBlocksDelete } from '../../session-catalog/session-live-work';
import { useDaemonAvailability } from '../../daemon/availability-context.js';
import { isDaemonUnavailableError } from '../../daemon/availability.js';

// 【補足】このファイルの役割: セッション削除ダイアログ（/delete 相当）の中身。
// デーモン（daemon）から取得したセッション一覧を検索・複数選択し、選択したものを削除する。
// App.tsx から DialogShell の子として描画される。一覧取得と削除 API は hooks/useScopedSessions.ts、
// 「削除してよいか」の判定は session-catalog/session-live-work.ts の sessionBlocksDelete() に委ねる。
// 【補足】実行中の作業があるセッションは削除不可（チェックできない）とし、その理由をヒント欄に表示する。

interface DeleteSessionDialogProps {
  /**
   * `attachedSessionId` is the session this client was attached to when the
   * delete was confirmed. The daemon publishes the terminal `session_closed`
   * frame before it answers the delete request, so by the time this fires the
   * caller can no longer read the attachment off the connection (#12619).
   *
   * 日本語
   * `attachedSessionId` は削除を確定した時点でこのクライアントがアタッチしていたセッション。
   * デーモンは削除リクエストへ応答する前に終端の `session_closed` フレームを送出するため、
   * このコールバックが呼ばれる頃には呼び出し側はもう接続からアタッチ先を読み取れない（#12619）。
   */
  onDeleted: (
    sessionIds: string[],
    meta?: { attachedSessionId?: string },
  ) => void;
  onError: (error: unknown) => void;
  onClose: () => void;
  workspaceCwd?: string;
}

const LIST_ID = 'delete-session-list';
const optionId = (index: number) => `${LIST_ID}-opt-${index}`;

export function DeleteSessionDialog({
  onDeleted,
  onError,
  onClose,
  workspaceCwd,
}: DeleteSessionDialogProps) {
  const { t } = useI18n();
  const availability = useDaemonAvailability();
  const connection = useConnection();
  const {
    sessions,
    loading,
    error: sessionsError,
    deleteSession,
    deleteSessions,
  } = useScopedSessions(workspaceCwd, {
    autoLoad: true,
    maxAgeMs: 1_000,
  });
  const currentSessionId = connection.sessionId;
  const outageMessage =
    availability !== 'available'
      ? t(
          availability === 'auth-required'
            ? 'daemon.connection.authRequired'
            : 'daemon.connection.unavailable',
        )
      : undefined;
  const sessionErrorMessage = outageMessage ?? sessionsError?.message;
  const [deleting, setDeleting] = useState(false);
  // `selectedIdx` is the keyboard/hover cursor (roving highlight, -1 = none —
  // see ResumeDialog for the rationale); `selectedIds` is the multi-select set
  // marked for deletion (shown by the [x] checkbox).
  // `selectedIdx` はキーボード/ホバーのカーソル（ローヴィングハイライト、-1 = なし。理由は ResumeDialog を参照）。
  // `selectedIds` は削除対象としてマークされた複数選択の集合（[x] チェックボックスで表示）。
  const [selectedIdx, setSelectedIdx] = useState(-1);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const { filterValue: filterQuery, inputProps } = useFilterInput(() => {
    setSelectedIdx(-1);
    setSelectedIds(new Set());
  });
  // One owner per slot: `message` mirrors the load error, `outcome` holds what
  // a delete reported. Sharing them let error recovery wipe a delete failure.
  // 1 つの状態には持ち主を 1 つだけ: `message` は読み込みエラーを反映し、`outcome` は削除が報告した結果を持つ。
  // 共有していた頃は、エラー回復時に削除失敗のメッセージまで消えてしまっていた。
  const [message, setMessage] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<string | null>(null);
  // An id, not rendered text and not a remembered reason: the refusal is about
  // a row's live state, so it has to expire with that state, and the reason has
  // to be re-read from the row instead of frozen at click time.
  // 描画済みテキストでも記憶した理由でもなく ID を持つ: 拒否は行のライブ状態に関するものなので、
  // その状態とともに失効すべきで、理由もクリック時点で固定せず行から毎回読み直す必要がある。
  const [refusalId, setRefusalId] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  // Mirror the load error rather than latch it: the list refetches every
  // second, so one failed poll must not mute the hint for the dialog's life.
  // 読み込みエラーはラッチせず反映する: 一覧は毎秒再取得されるので、1 回のポーリング失敗で
  // ダイアログが開いている間ずっとヒントが固まってはいけない。
  useEffect(() => {
    setMessage(sessionsError ? sessionsError.message : null);
  }, [sessionsError]);

  // 【補足】検索語で絞り込んだ一覧。'qwen-live' ソースのセッションは削除対象外なので常に除外する。
  // 表示名・セッション ID・Git 情報（ブランチ等、sessionMatchesGitQuery）のいずれかに部分一致すれば残す。
  const filtered = useMemo(
    () =>
      sessions.filter((session) => {
        if (session.sourceType === 'qwen-live') return false;
        const q = filterQuery.toLowerCase();
        return (
          !q ||
          (session.displayName || '').toLowerCase().includes(q) ||
          session.sessionId.toLowerCase().includes(q) ||
          sessionMatchesGitQuery(session, q)
        );
      }),
    [sessions, filterQuery],
  );

  // The current session is deletable (issue #12619), but deleting the session
  // the client is attached to tears its runtime down, so it is only offered
  // once nothing is running. Background work blocks any row, attached or not:
  // the delete route has no idle guard, so confirming would kill work the
  // sidebar row advertises and already refuses to delete.
  // 現在のセッションも削除可能（issue #12619）だが、クライアントがアタッチ中のセッションを削除すると
  // そのランタイムが破棄されるため、何も実行中でないときにだけ候補にする。バックグラウンド作業は
  // アタッチ有無にかかわらずどの行もブロックする: 削除ルートにはアイドル確認がないため、確定すると
  // サイドバーの行が表示していて（サイドバー側では削除を拒否している）作業を止めてしまうからだ。
  const blocksDelete = useCallback(
    (session: DaemonSessionSummary) =>
      sessionBlocksDelete(session, session.sessionId === currentSessionId),
    [currentSessionId],
  );

  const toggleSelection = useCallback(
    (session: DaemonSessionSummary) => {
      if (blocksDelete(session)) {
        // The danger button is disabled in this state, so this click is the
        // only place the user can be told why the row will not tick. Arming is
        // skipped while a delete runs or a load error holds the hint, so the
        // refusal cannot resurface once they clear; a delete outcome outranks
        // it in the hint and is only cleared by the next confirm, which drops
        // the refusal too.
        // この状態では削除ボタンが無効なので、行にチェックが付かない理由を伝えられるのはこのクリックだけ。
        // 削除実行中や読み込みエラーがヒントを占めている間は拒否表示をセットしない（それらが消えたあとに
        // 拒否が再浮上しないように）。削除結果はヒント上で拒否より優先され、次の確定でのみ消え、
        // そのとき拒否も一緒に消える。
        if (!deleting && !message) setRefusalId(session.sessionId);
        return;
      }
      // A refusal is not an error: clearing it leaves any load or delete error
      // sharing the hint untouched.
      // 拒否はエラーではない: これを消しても、ヒントを共有する読み込み/削除エラーには触れない。
      setRefusalId(null);
      const sessionId = session.sessionId;
      setSelectedIds((prev) => {
        const next = new Set(prev);
        if (next.has(sessionId)) {
          next.delete(sessionId);
        } else {
          next.add(sessionId);
        }
        return next;
      });
    },
    [blocksDelete, deleting, message],
  );

  useEffect(() => {
    if (selectedIds.size === 0) return;
    // Drop rows that filtered out AND rows that turned busy since they were
    // ticked. A blocked row cannot be unchecked by hand, so leaving it in the
    // set would show a checked, counted row that the request silently omits.
    // 絞り込みで外れた行と、チェック後にビジーになった行を選択から外す。ブロック中の行は手動で
    // チェックを外せないため、集合に残すと「チェック済みで件数にも数えられるのに、リクエストからは
    // 黙って除外される」行が表示されてしまう。
    const keep = new Set(
      filtered.filter((s) => !blocksDelete(s)).map((s) => s.sessionId),
    );
    setSelectedIds((prev) => {
      const pruned = new Set([...prev].filter((id) => keep.has(id)));
      return pruned.size === prev.size ? prev : pruned;
    });
  }, [blocksDelete, filtered, selectedIds.size]);

  // Expire the refusal with the condition that produced it: once the row
  // leaves the list or stops being blocked, the hint must stop asserting it
  // and let the selection count through again.
  // 拒否はそれを生んだ条件とともに失効させる: 行が一覧から消えるかブロックされなくなったら、
  // ヒントはその主張をやめ、再び選択件数を表示させる。
  useEffect(() => {
    if (!refusalId) return;
    const row = filtered.find((s) => s.sessionId === refusalId);
    if (!row || !blocksDelete(row)) setRefusalId(null);
  }, [blocksDelete, filtered, refusalId]);

  // 【補足】一覧が縮んだときにカーソルを範囲内へ戻し、カーソル行が見えるようスクロールし、
  // 初回マウント時は検索欄にフォーカスする。
  useEffect(() => {
    if (selectedIdx >= filtered.length && filtered.length > 0) {
      setSelectedIdx(filtered.length - 1);
    }
  }, [filtered.length, selectedIdx]);

  useEffect(() => {
    const el = listRef.current?.children[selectedIdx] as
      | HTMLElement
      | undefined;
    el?.scrollIntoView({ block: 'nearest' });
  }, [selectedIdx]);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  // Enter toggles the cursor row's checkbox; the actual (destructive) delete
  // still requires pressing the danger button — mirroring the click behaviour.
  // Enter はカーソル行のチェックボックスを切り替えるだけ。実際の（破壊的な）削除には
  // 危険（danger）ボタンを押す必要がある — クリック時の挙動と同じにしている。
  const { keyboardMode } = useListboxKeyboard({
    itemCount: filtered.length,
    activeIndex: selectedIdx,
    onActiveIndexChange: setSelectedIdx,
    onConfirm: (index) => {
      const session = filtered[index];
      if (session) toggleSelection(session);
    },
  });

  // Re-evaluated at confirm time, not only on click: a row ticked while idle
  // can start background work afterwards, and `toggleSelection` refuses to
  // uncheck a blocked row, so the checked set alone cannot be trusted.
  // クリック時だけでなく確定時にも再評価する: アイドル中にチェックした行が後からバックグラウンド作業を
  // 始めることがあり、`toggleSelection` はブロック中の行のチェック解除を拒むので、チェック集合だけでは信用できない。
  const deletableSelectedIds = useMemo(
    () =>
      filtered
        .filter((s) => selectedIds.has(s.sessionId) && !blocksDelete(s))
        .map((s) => s.sessionId),
    [blocksDelete, filtered, selectedIds],
  );

  // 【補足】削除ボタン押下時の処理。複数選択があれば deleteSessions() で一括削除し、
  // 結果を「一部失敗」「全件失敗」「削除 0 件」「成功」に分けて扱う（一部失敗は onError に渡して閉じる）。
  // 選択がなければカーソル行 1 件を deleteSession() で削除する。どちらも Promise の then/catch で
  // 非同期に結果を処理し、デーモン接続不可エラーは利用者向けメッセージに置き換える。
  const handleDelete = useCallback(() => {
    if (deleting) return;
    // Confirming supersedes both: the hint now belongs to this delete's
    // progress and outcome, not an older row's rule or an earlier result.
    // 確定は両方を上書きする: ヒントは以後この削除の進捗と結果のためのもので、
    // 以前の行の制約や前回の結果のためのものではない。
    setRefusalId(null);
    setOutcome(null);
    // Captured before the request: the daemon's terminal `session_closed`
    // frame clears `connection.sessionId` before the delete resolves, so this
    // is the last point where the attachment is still readable (#12619).
    // リクエスト前に取得しておく: デーモンの終端 `session_closed` フレームは削除の完了前に
    // `connection.sessionId` をクリアするため、ここがアタッチ先を読める最後の時点（#12619）。
    const attachedSessionId = currentSessionId;

    if (selectedIds.size > 0) {
      const idsToDelete = deletableSelectedIds;
      if (idsToDelete.length === 0) return;
      setDeleting(true);
      deleteSessions(idsToDelete)
        .then((res) => {
          // 【補足】既に存在しなかった（notFound）ものも「消えた」とみなして成功件数に含める。
          const succeeded = res.removed.length + res.notFound.length;
          const failed = res.errors.length;

          if (failed > 0 && succeeded > 0) {
            onError(
              new Error(
                t('delete.partialFail', {
                  removed: succeeded,
                  failed,
                  detail: res.errors[0].error,
                }),
              ),
            );
            onClose();
            return;
          }

          if (failed > 0) {
            setOutcome(
              t('delete.allFailed', {
                count: failed,
                reason: res.errors[0].error,
              }),
            );
            setDeleting(false);
            setSelectedIds(new Set());
            return;
          }

          if (succeeded === 0) {
            setOutcome(t('delete.nonRemoved'));
            setDeleting(false);
            setSelectedIds(new Set());
            return;
          }

          onDeleted([...res.removed, ...res.notFound], { attachedSessionId });
          onClose();
        })
        .catch((error: unknown) => {
          onError(
            isDaemonUnavailableError(error)
              ? new Error(outageMessage ?? t('daemon.connection.unavailable'))
              : error,
          );
          setDeleting(false);
        });
      return;
    }

    const session = filtered[selectedIdx];
    if (!session) return;
    // Unreachable from the button, which is disabled with an empty selection;
    // kept as a guard. The reason is reported by toggleSelection instead.
    // 選択が空ならボタンは無効なのでここには到達しないが、ガードとして残す。理由の表示は toggleSelection が担う。
    if (blocksDelete(session)) return;
    setDeleting(true);
    deleteSession(session.sessionId)
      .then((removed) => {
        if (!removed) {
          setOutcome(t('delete.notFound'));
          setDeleting(false);
          return;
        }
        onDeleted([session.sessionId], { attachedSessionId });
        onClose();
      })
      .catch((error: unknown) => {
        onError(
          isDaemonUnavailableError(error)
            ? new Error(outageMessage ?? t('daemon.connection.unavailable'))
            : error,
        );
        setDeleting(false);
      });
  }, [
    blocksDelete,
    currentSessionId,
    deletableSelectedIds,
    deleteSession,
    deleteSessions,
    deleting,
    filtered,
    onClose,
    onDeleted,
    onError,
    outageMessage,
    selectedIdx,
    selectedIds,
    t,
  ]);

  const refusedRow = refusalId
    ? filtered.find((s) => s.sessionId === refusalId)
    : undefined;
  // Re-checked here as well as in the expiry effect: that effect runs after
  // paint, so without this the hint could assert a rule the row no longer meets.
  // 失効用の effect に加えてここでも再確認する: effect は描画後に走るため、これがないと
  // 行がもう満たしていない制約をヒントが表示してしまう可能性がある。
  const refusalText =
    refusedRow && blocksDelete(refusedRow)
      ? refusedRow.sessionId === currentSessionId
        ? t('delete.cannotCurrent')
        : t('sidebar.deleteRunningDisabled')
      : null;
  // 【補足】以下の JSX では、検索欄のヒントに「接続障害 > 削除結果 > 読み込みエラー > 拒否理由 >
  // 進捗/件数」の優先順で 1 つだけ表示する（|| の連鎖で最初の真値が選ばれる）。
  const hasSelection = selectedIds.size > 0;
  const canDelete = !deleting && !loading && deletableSelectedIds.length > 0;

  return (
    <div className={dp('picker', 'picker-in-shell')}>
      <div className={dp('picker-search')}>
        <span className={dp('picker-search-label')}>
          {t('resume.search')}:{' '}
        </span>
        <input
          ref={inputRef}
          className={dp('picker-search-input')}
          aria-label={t('resume.search')}
          role="combobox"
          aria-autocomplete="list"
          aria-expanded="true"
          aria-controls={LIST_ID}
          aria-activedescendant={
            selectedIdx >= 0 && selectedIdx < filtered.length
              ? optionId(selectedIdx)
              : undefined
          }
          {...inputProps}
          placeholder=""
        />
        <span className={dp('picker-search-hint')}>
          {outageMessage ||
            outcome ||
            message ||
            refusalText ||
            (deleting
              ? t('delete.deleting')
              : loading
                ? t('common.loading')
                : hasSelection
                  ? t('delete.selected', { count: selectedIds.size })
                  : filterQuery
                    ? t('delete.matches', { count: filtered.length })
                    : '')}
        </span>
      </div>

      <div className={dp('picker-sep')} />

      <div
        id={LIST_ID}
        role="listbox"
        aria-multiselectable="true"
        className={dp(
          'picker-list',
          keyboardMode ? 'picker-keyboard-only' : undefined,
        )}
        ref={listRef}
      >
        {loading && !outageMessage && (
          <div className={dp('picker-empty')}>{t('common.loading')}</div>
        )}
        {(outageMessage || (!loading && sessionErrorMessage)) && (
          <div className={dp('picker-empty')}>{sessionErrorMessage}</div>
        )}
        {!loading && !sessionErrorMessage && filtered.length === 0 && (
          <div className={dp('picker-empty')}>
            {filterQuery
              ? t('delete.noMatch', { query: filterQuery })
              : t('delete.none')}
          </div>
        )}
        {!loading &&
          filtered.map((s, i) => {
            const isCurrent = s.sessionId === currentSessionId;
            const isChecked = selectedIds.has(s.sessionId);
            const deleteBlocked = blocksDelete(s);
            return (
              <SessionRow
                key={s.sessionId}
                session={s}
                optionId={optionId(i)}
                active={i === selectedIdx}
                ariaSelected={isChecked}
                current={false}
                disabled={deleteBlocked}
                leading={
                  <span
                    className={dp(
                      'picker-item-checkbox',
                      isChecked ? 'picker-item-checkbox-checked' : undefined,
                    )}
                  >
                    {isChecked ? '[x] ' : '[ ] '}
                  </span>
                }
                trailing={
                  isCurrent ? (
                    <span className={dp('picker-item-badge')}>
                      {t('resume.current')}
                    </span>
                  ) : undefined
                }
                onClick={() => {
                  setSelectedIdx(i);
                  toggleSelection(s);
                }}
                onActivate={() => setSelectedIdx(i)}
              />
            );
          })}
      </div>

      <div className={dp('picker-sep')} />
      <div className={dp('dialog-footer-actions')}>
        <button
          type="button"
          className={dp('dialog-inline-button')}
          onClick={onClose}
          disabled={deleting}
        >
          {t('common.cancel')}
        </button>
        <button
          type="button"
          className={dp('dialog-danger-button')}
          onClick={handleDelete}
          disabled={!canDelete}
        >
          {deleting ? t('delete.deleting') : t('delete.action')}
        </button>
      </div>
    </div>
  );
}
