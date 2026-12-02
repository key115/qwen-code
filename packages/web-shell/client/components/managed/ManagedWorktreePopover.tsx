import { useRef } from 'react';
import { CircleDotIcon, GitBranchIcon, GitForkIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover';
import styles from '../GitModePopover.module.css';
import { useManagedWorktreeText } from './managed-worktree-messages';

// 【補足】このファイルの役割: Managed Session 新規作成画面（入力欄の下）に表示される
// 「Git モード」チップとポップオーバー。新しい Session を現在のディレクトリで動かすか、
// 独立した Git worktree（同じリポジトリの別作業ツリー）を作ってそこで動かすかを選ばせる。
// - 呼び出し元: WorkspaceBindingCreator.tsx（作成フォーム）、e2e/touch-composer-fixture.tsx（E2E 用）。
// - 見た目は daemon 側の GitModePopover と共通の CSS（../GitModePopover.module.css）を流用している。
// - Managed 固有の文言は managed-worktree-messages.ts の useManagedWorktreeText() から取得する。

// 【補足】props:
// - worktree: true なら独立 worktree モードが選択されている
// - currentBranch: 現在のディレクトリのブランチ名（不明・非 Git なら null/undefined）
// - open / onOpenChange: ポップオーバーの開閉（親が状態を持つ制御コンポーネント）
// - onWorktreeChange: モード変更通知、onManage: 「Session worktree の管理」画面を開く要求
export function ManagedWorktreePopover({
  worktree,
  currentBranch,
  open,
  onOpenChange,
  disabled,
  onWorktreeChange,
  onManage,
}: {
  worktree: boolean;
  currentBranch?: string | null;
  open: boolean;
  onOpenChange: (value: boolean) => void;
  disabled: boolean;
  onWorktreeChange: (value: boolean) => void;
  onManage: () => void;
}) {
  const { t } = useI18n();
  const text = useManagedWorktreeText();
  const contentRef = useRef<HTMLDivElement>(null);
  // 【補足】チップの表示ラベル: worktree モードなら「worktree」、そうでなければブランチ名、
  // ブランチ不明なら汎用の「Session files」。
  const label = worktree
    ? t('gitMode.worktree')
    : currentBranch || text('mode');

  // 【補足】JSX の要点:
  // - PopoverContent の onInteractOutside は、ポップオーバー内部の要素への操作で閉じないようにするガード。
  // - `([false, true] as const).map(...)` で「現在のディレクトリ」「独立 worktree」の 2 択ラジオを生成する
  //   （as const で配列要素を boolean リテラル型として扱う）。
  // - worktree モード時はチップ横に ✕ ボタンを出し、ワンクリックで現在のディレクトリへ戻せる。
  return (
    <span className={styles.wrap}>
      <Popover open={open} onOpenChange={onOpenChange}>
        <PopoverTrigger asChild>
          <button
            type="button"
            disabled={disabled}
            className={`${styles.chip} ${worktree ? styles.chipWorktree : ''}`}
            aria-label={`${text(!worktree && currentBranch ? 'branch' : 'mode')}: ${label}`}
            data-web-shell-git-branch
            data-testid="managed-worktree-chip"
          >
            <span className={styles.chipIcon}>
              {worktree ? (
                <GitForkIcon size={14} />
              ) : currentBranch ? (
                <GitBranchIcon size={15} />
              ) : (
                <CircleDotIcon size={15} />
              )}
            </span>
            <span className={styles.chipText}>{label}</span>
            <span className={styles.chevron} aria-hidden="true">
              ▾
            </span>
          </button>
        </PopoverTrigger>
        <PopoverContent
          ref={contentRef}
          side="top"
          align="end"
          sideOffset={8}
          className={styles.popover}
          onClick={(event) => event.stopPropagation()}
          onInteractOutside={(event) => {
            if (contentRef.current?.contains(event.target as Node))
              event.preventDefault();
          }}
        >
          <div className={styles.header}>{t('gitMode.title')}</div>
          {([false, true] as const).map((isolated) => (
            <button
              key={String(isolated)}
              type="button"
              role="radio"
              aria-checked={worktree === isolated}
              disabled={disabled}
              className={`${styles.option} ${worktree === isolated ? styles.optionSelected : ''}`}
              onClick={() => {
                onWorktreeChange(isolated);
                onOpenChange(false);
              }}
            >
              <span
                className={`${styles.optionIcon} ${isolated ? styles.iconWorktree : styles.iconCurrent}`}
              >
                {isolated ? (
                  <GitForkIcon size={15} />
                ) : (
                  <CircleDotIcon size={15} />
                )}
              </span>
              <span className={styles.optionText}>
                <span className={styles.optionName}>
                  {isolated
                    ? t('gitMode.worktree')
                    : currentBranch
                      ? t('gitMode.current')
                      : text('current')}
                </span>
                {isolated && (
                  <span className={styles.optionDesc}>
                    {t('gitMode.worktreeDesc')}
                  </span>
                )}
                {!isolated && currentBranch && (
                  <span className={styles.optionDesc}>
                    {t('gitMode.currentDesc', { branch: currentBranch })}
                  </span>
                )}
              </span>
              {worktree === isolated && (
                <span
                  className={
                    isolated ? styles.checkWorktree : styles.checkCurrent
                  }
                  aria-hidden="true"
                >
                  ✓
                </span>
              )}
            </button>
          ))}
          <div className={styles.footer}>
            <button
              type="button"
              disabled={disabled}
              className={styles.option}
              onClick={() => {
                onOpenChange(false);
                onManage();
              }}
            >
              {text('manage')}
            </button>
          </div>
        </PopoverContent>
      </Popover>
      {worktree && (
        <button
          type="button"
          disabled={disabled}
          className={styles.clearBtn}
          onClick={(event) => {
            event.stopPropagation();
            onWorktreeChange(false);
            onOpenChange(false);
          }}
          aria-label={t('gitMode.resetToCurrent')}
          title={t('gitMode.resetToCurrent')}
          data-testid="managed-worktree-clear"
        >
          ✕
        </button>
      )}
    </span>
  );
}
