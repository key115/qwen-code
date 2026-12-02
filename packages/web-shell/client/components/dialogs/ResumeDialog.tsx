import { useState, useEffect, useRef } from 'react';
import { dp } from './dialogStyles';
import { useConnection } from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import { useListboxKeyboard } from '../../hooks/useListboxKeyboard';
import { useFilterInput } from '../../hooks/useFilterInput';
import { SessionRow } from './SessionRow';
import { sessionMatchesGitQuery } from '../sidebar/sessionSearch';
import { useScopedSessions } from '../../hooks/useScopedSessions';

// 【補足】このファイルの役割: セッション再開ダイアログ（/resume 相当）の中身。
// デーモン（daemon）からワークスペース内のセッション一覧を取得し、検索で絞り込み、選んだセッションを
// 再開（onSelect）する。App.tsx で DialogShell の子として描画され、onSelect には App.tsx の
// loadSidebarSession() が渡される（選択したセッションをチャット画面に読み込む）。
// 一覧取得は hooks/useScopedSessions.ts、キーボード操作（↑↓/Enter）は hooks/useListboxKeyboard.ts、
// IME 対応の検索入力は hooks/useFilterInput.ts、1 行の描画は SessionRow.tsx が担当する。
// 【補足】アクセシビリティ: 検索欄は role="combobox"、一覧は role="listbox" で、
// aria-activedescendant によりフォーカスを検索欄に置いたままハイライト行を支援技術へ伝える。

interface ResumeDialogProps {
  onSelect: (sessionId: string) => void;
  onClose: () => void;
  workspaceCwd?: string;
}

// 【補足】listbox 要素の DOM id と、各行（option）の id を作る関数。aria-controls /
// aria-activedescendant で検索欄と一覧・ハイライト行を結び付けるために使う。
const LIST_ID = 'resume-session-list';
const optionId = (index: number) => `${LIST_ID}-opt-${index}`;

export function ResumeDialog({
  onSelect,
  onClose,
  workspaceCwd,
}: ResumeDialogProps) {
  const { t } = useI18n();
  const connection = useConnection();
  // 【補足】autoLoad で自動取得し、maxAgeMs: 1_000 によりキャッシュが 1 秒より古ければ再取得する
  // （`1_000` は数値区切り文字で 1000 と同じ。Java の 1_000 と同様）。
  const { sessions, loading, error } = useScopedSessions(workspaceCwd, {
    autoLoad: true,
    maxAgeMs: 1_000,
  });
  const currentSessionId = connection.sessionId;
  // -1 = no highlight. The dialog opens with nothing highlighted and resets to
  // none on filter edits, so Enter in the search box cannot confirm a row the
  // user didn't pick — the highlight only appears once they press ↓/↑ or hover.
  // -1 = ハイライトなし。ダイアログは何もハイライトしない状態で開き、絞り込み語の編集でも「なし」に戻す。
  // これにより、ユーザーが選んでいない行を検索欄での Enter で確定してしまうことがない。
  // ハイライトは ↓/↑ を押すかホバーしたときに初めて現れる。
  const [selectedIdx, setSelectedIdx] = useState(-1);
  const { filterValue: filterQuery, inputProps } = useFilterInput(() =>
    setSelectedIdx(-1),
  );
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  // 【補足】検索語があれば、表示名・セッション ID・Git 情報（ブランチ名など、sessionMatchesGitQuery）の
  // いずれかに大文字小文字を無視して部分一致するセッションだけを残す。
  const filtered = filterQuery
    ? sessions.filter((s) => {
        const q = filterQuery.toLowerCase();
        return (
          (s.displayName || '').toLowerCase().includes(q) ||
          s.sessionId.toLowerCase().includes(q) ||
          sessionMatchesGitQuery(s, q)
        );
      })
    : sessions;

  // Keep selection in bounds
  // 選択位置を範囲内に保つ（絞り込みで一覧が縮んだら末尾へ寄せる）
  useEffect(() => {
    if (selectedIdx >= filtered.length && filtered.length > 0) {
      setSelectedIdx(filtered.length - 1);
    }
  }, [filtered.length, selectedIdx]);

  // Scroll selected item into view
  // 選択中の項目が見えるようにスクロールする
  // 【補足】`as HTMLElement | undefined` は型アサーション（Java のキャストに近いが実行時チェックはない）。
  useEffect(() => {
    const el = listRef.current?.children[selectedIdx] as
      | HTMLElement
      | undefined;
    el?.scrollIntoView({ block: 'nearest' });
  }, [selectedIdx]);

  // 【補足】行の確定: 該当セッションの ID を onSelect に渡し、ダイアログを閉じる。
  const confirm = (index: number) => {
    const session = filtered[index];
    if (!session) return;
    onSelect(session.sessionId);
    onClose();
  };

  // 【補足】↑↓ でハイライト移動、Enter で confirm を呼ぶキーボード処理を登録する。keyboardMode が true の間は
  // CSS の :hover ハイライトを抑止し、マウス位置とキーボード選択が競合しないようにする。
  const { keyboardMode } = useListboxKeyboard({
    itemCount: filtered.length,
    activeIndex: selectedIdx,
    onActiveIndexChange: setSelectedIdx,
    onConfirm: confirm,
  });

  // 【補足】依存配列が空（[]）なので初回マウント時に 1 回だけ実行し、検索欄にフォーカスする。
  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  // 【補足】描画内容: 上部に検索欄、区切り線、その下に一覧。一覧は「読み込み中」「エラー」「該当なし」
  // 「セッション行の列」のいずれかを表示する。現在接続中のセッションには current ラベルが付く。

  return (
    <div
      className={dp('picker', 'picker-in-shell')}
      data-web-shell-resume-dialog
    >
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
        {!loading && error && (
          <div className={dp('picker-empty')}>
            {error.message || t('resume.failedToLoad')}
          </div>
        )}
        {!loading && !error && filtered.length === 0 && (
          <div className={dp('picker-empty')}>
            {filterQuery
              ? t('resume.noMatch', { query: filterQuery })
              : t('resume.none')}
          </div>
        )}
        {!loading &&
          filtered.map((s, index) => (
            <SessionRow
              key={s.sessionId}
              session={s}
              optionId={optionId(index)}
              active={index === selectedIdx}
              current={s.sessionId === currentSessionId}
              currentLabel={t('resume.current')}
              resumeSelector
              onClick={() => confirm(index)}
              onActivate={() => setSelectedIdx(index)}
            />
          ))}
      </div>
    </div>
  );
}
