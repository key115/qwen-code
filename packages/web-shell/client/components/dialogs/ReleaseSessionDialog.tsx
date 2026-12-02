import { useCallback, useEffect, useRef, useState } from 'react';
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
import { SESSION_LIST_PAGE_SIZE } from '../../constants/sessions';

// 【補足】このファイルの役割: /release 相当の「セッション解放」ダイアログの中身。
// ワークスペースには同時に動かせるライブセッション数の上限（cap）があり、上限に達したときに
// 稼働中（クライアント接続あり、または実行中のプロンプトあり）の別セッションを 1 つ選んで解放し、
// 枠を空ける。解放 = セッションのランタイムを止めてスロットを返す操作で、履歴の削除ではない【推測】。
// App.tsx で DialogShell の子として描画され、成功時は App.tsx 側の onReleased が sessionLimitReached を
// 解除してステータス行を出し、失敗時は onError がトースト表示する。
// API 呼び出しは hooks/useScopedSessions.ts の releaseSession()（primary.releaseSessionAction を呼ぶ）。
// 【補足】操作は 2 段階: 行をクリック/Enter で「対象として確定」し、フッターの危険ボタンで実際に解放する。

interface ReleaseSessionDialogProps {
  onReleased: (sessionId: string) => void;
  onError: (error: unknown) => void;
  onClose: () => void;
  workspaceCwd?: string;
}

const LIST_ID = 'release-session-list';
const optionId = (index: number) => `${LIST_ID}-opt-${index}`;

// Channel sessions consume the workspace cap but are hidden from the normal
// sidebar query; the release dialog must include them to free a slot. The
// default sidebar filter also admits qwen-live, so preserve that here.
// チャネル（channel）セッションはワークスペースの上限枠を消費するが、通常のサイドバー一覧からは
// 隠されている。枠を空けるためには解放ダイアログに含める必要がある。サイドバーの既定フィルターは
// qwen-live も許可しているので、ここでもそれを維持する。
const RELEASABLE_SOURCE_TYPES = new Set(['default', 'channel', 'qwen-live']);

export function ReleaseSessionDialog({
  onReleased,
  onError,
  onClose,
  workspaceCwd,
}: ReleaseSessionDialogProps) {
  const { t } = useI18n();
  const connection = useConnection();
  const {
    sessions,
    loading,
    error: sessionsError,
    releaseSession,
  } = useScopedSessions(workspaceCwd, {
    autoLoad: true,
    maxAgeMs: 1_000,
    // The daemon caps the live page at 100 rows. Request the shared max so a
    // full workspace usually fits; above 100 live rows this dialog does not
    // follow nextCursor.
    // デーモンはライブ一覧の 1 ページを 100 行に制限する。共有の最大値を要求して、ワークスペース全体が
    // たいてい 1 ページに収まるようにする。ライブ行が 100 を超える場合、このダイアログは
    // nextCursor（次ページのカーソル）を辿らない。
    // 【補足】sourceType: null で種類を絞らずに取得し（後で RELEASABLE_SOURCE_TYPES で絞る）、
    // liveOnly: true で稼働中のセッションだけを取得する。
    pageSize: SESSION_LIST_PAGE_SIZE,
    sourceType: null,
    liveOnly: true,
  });
  const currentSessionId = connection.sessionId;
  const [deleting, setDeleting] = useState(false);
  // -1 = no highlight; see ResumeDialog for the rationale.
  // -1 = ハイライトなし。理由は ResumeDialog を参照。
  // 【補足】cursorIdx はキーボード/ホバーで動くカーソル、selectedSessionId は解放対象として確定した行。
  // 検索語が変わったら両方リセットする（useFilterInput のコールバック）。
  const [cursorIdx, setCursorIdx] = useState(-1);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(
    null,
  );
  const { filterValue: filterQuery, inputProps } = useFilterInput(() => {
    setCursorIdx(-1);
    setSelectedSessionId(null);
  });
  const [message, setMessage] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  // 【補足】一覧取得エラーをヒント欄のメッセージに出す。
  useEffect(() => {
    if (sessionsError) setMessage(sessionsError.message);
  }, [sessionsError]);

  // 【補足】解放候補: sourceType が未設定（古いデーモン等【推測】）か、許可リストに含まれるもの。
  // その後、検索語で表示名・ID・Git 情報に部分一致するものへ絞り込む。

  const releaseCandidates = sessions.filter(
    (s) =>
      s.sourceType === undefined || RELEASABLE_SOURCE_TYPES.has(s.sourceType),
  );
  const filtered = filterQuery
    ? releaseCandidates.filter((s) => {
        const q = filterQuery.toLowerCase();
        return (
          (s.displayName || '').toLowerCase().includes(q) ||
          s.sessionId.toLowerCase().includes(q) ||
          sessionMatchesGitQuery(s, q)
        );
      })
    : releaseCandidates;

  // 【補足】行の確定（クリック/Enter）。現在のセッションや非稼働のセッション（接続クライアント 0 かつ
  // 実行中プロンプトなし）は解放できないので無視する。ここでは対象を選ぶだけで、解放はしない。
  const confirmRow = (index: number) => {
    const session = filtered[index];
    if (!session) return;

    const isCurrent = session.sessionId === currentSessionId;
    const isReleasable =
      (session.clientCount ?? 0) > 0 || session.hasActivePrompt === true;
    if (isCurrent || !isReleasable) return;

    setCursorIdx(index);
    setSelectedSessionId(session.sessionId);
  };

  // 【補足】一覧が縮んだらカーソルを範囲内へ戻す／カーソル行へスクロール／初回マウントで検索欄にフォーカス。
  useEffect(() => {
    if (cursorIdx >= filtered.length && filtered.length > 0) {
      setCursorIdx(filtered.length - 1);
    }
  }, [filtered.length, cursorIdx]);

  useEffect(() => {
    const el = listRef.current?.children[cursorIdx] as HTMLElement | undefined;
    el?.scrollIntoView({ block: 'nearest' });
  }, [cursorIdx]);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  // Arrows move only the roving cursor. Enter/click confirms the target row,
  // but the destructive release still stays behind the danger button.
  // 矢印キーはローヴィングカーソルだけを動かす。Enter/クリックは対象行を確定するが、破壊的な解放操作
  // そのものは引き続き危険ボタンの後ろに置く（誤操作で即解放されないようにするため）。
  const { keyboardMode } = useListboxKeyboard({
    itemCount: filtered.length,
    activeIndex: cursorIdx,
    onActiveIndexChange: setCursorIdx,
    onConfirm: confirmRow,
  });

  // 【補足】解放ボタンの処理。手順:
  // 1. 対象セッションを決める（引数 → 確定済みの selectedSessionId の順）。実行中なら何もしない
  // 2. 稼働していない／現在のセッションなら理由をメッセージ表示して中断（UI でも防いでいるが二重チェック）
  // 3. releaseSession が無い（デーモンが解放 API を提供しない）なら何もしない
  // 4. releaseSession(id) は Promise を返す。成功で onReleased → onClose、失敗で onError に渡して
  //    deleting を戻し、再試行できるようにする
  // useCallback は依存配列の値が変わらない限り同じ関数インスタンスを再利用するためのフック。
  const handleRelease = useCallback(
    (targetSession?: DaemonSessionSummary) => {
      const session =
        targetSession ??
        filtered.find((s) => s.sessionId === selectedSessionId) ??
        undefined;
      if (!session || deleting) return;
      const releasable =
        (session.clientCount ?? 0) > 0 || session.hasActivePrompt === true;
      if (!releasable) {
        setMessage(t('release.inactive'));
        return;
      }
      if (session.sessionId === currentSessionId) {
        setMessage(t('release.cannotCurrent'));
        return;
      }
      if (!releaseSession) return;
      setDeleting(true);
      releaseSession(session.sessionId)
        .then(() => {
          onReleased(session.sessionId);
          onClose();
        })
        .catch((error: unknown) => {
          onError(error);
          setDeleting(false);
        });
    },
    [
      currentSessionId,
      deleting,
      filtered,
      onClose,
      onError,
      onReleased,
      releaseSession,
      selectedSessionId,
      t,
    ],
  );

  // 【補足】解放ボタンを押せる条件: 実行中でも読み込み中でもなく、確定済みの行があり、それが現在の
  // セッションではなく、かつ稼働中であること。`!!x` は値を boolean に変換する慣用句。
  const selectedSession =
    filtered.find((s) => s.sessionId === selectedSessionId) ?? undefined;
  const selectedReleasable =
    selectedSession &&
    ((selectedSession.clientCount ?? 0) > 0 ||
      selectedSession.hasActivePrompt === true);
  const canRelease =
    !deleting &&
    !loading &&
    !!selectedSession &&
    selectedSession.sessionId !== currentSessionId &&
    !!selectedReleasable;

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
            cursorIdx >= 0 && cursorIdx < filtered.length
              ? optionId(cursorIdx)
              : undefined
          }
          {...inputProps}
          placeholder=""
        />
        <span className={dp('picker-search-hint')}>
          {message ||
            (deleting
              ? t('release.releasing')
              : loading
                ? t('common.loading')
                : filterQuery
                  ? t('release.matches', { count: filtered.length })
                  : '')}
        </span>
      </div>

      <div className={dp('picker-sep')} />

      <div
        id={LIST_ID}
        role="listbox"
        className={dp(
          'picker-list',
          keyboardMode ? 'picker-keyboard-only' : undefined,
        )}
        ref={listRef}
      >
        {loading && (
          <div className={dp('picker-empty')}>{t('common.loading')}</div>
        )}
        {!loading && filtered.length === 0 && (
          <div className={dp('picker-empty')}>
            {filterQuery
              ? t('release.noMatch', { query: filterQuery })
              : t('release.none')}
          </div>
        )}
        {!loading &&
          filtered.map((s, i) => {
            const isCurrent = s.sessionId === currentSessionId;
            const isReleasable =
              (s.clientCount ?? 0) > 0 || s.hasActivePrompt === true;
            // 【補足】無効行には右端にバッジ（「現在」または「非稼働」）を表示して理由を示す。
            const isDisabled = isCurrent || !isReleasable;
            return (
              <SessionRow
                key={s.sessionId}
                session={s}
                optionId={optionId(i)}
                active={i === cursorIdx}
                confirmed={s.sessionId === selectedSessionId}
                ariaSelected={s.sessionId === selectedSessionId}
                // In release/delete dialogs, "current session" is just a
                // disabled reason, not the confirmed target. Keep the stronger
                // accent bar + ✓ for the actual confirmed release target only.
                // 解放/削除ダイアログでは「現在のセッション」は単に無効化の理由であり、確定した対象ではない。
                // 強いアクセントバーと ✓ は、実際に解放対象として確定した行にだけ付ける。
                current={false}
                disabled={isDisabled}
                trailing={
                  isCurrent ? (
                    <span className={dp('picker-item-badge')}>
                      {t('resume.current')}
                    </span>
                  ) : !isReleasable ? (
                    <span className={dp('picker-item-badge')}>
                      {t('release.inactiveBadge')}
                    </span>
                  ) : undefined
                }
                onClick={() => confirmRow(i)}
                onActivate={() => setCursorIdx(i)}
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
          onClick={() => handleRelease()}
          disabled={!canRelease}
        >
          {deleting ? t('release.releasing') : t('release.action')}
        </button>
      </div>
    </div>
  );
}
