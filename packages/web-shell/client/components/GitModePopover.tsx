/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 新しいセッションを開始するときの Git 作業モードを選ぶポップオーバー。
// 3 つの選択肢がある: (1) current = 現在のブランチのまま作業、(2) branch = 新しいブランチを作って切り替え、
// (3) worktree = git worktree で別ディレクトリを作り隔離して作業。選択結果（SessionGitIntent）は
// App.tsx / ChatEditor.tsx を経由してセッション作成リクエスト（POST /session、
// packages/cli/src/serve/routes/session.ts）に渡され、サーバー側で実際の git 操作が行われる。
import { useCallback, useMemo, useRef, useState } from 'react';
import type { DaemonWorkspaceGitStatus } from '@qwen-code/sdk/daemon';
import { CircleDotIcon, GitBranchIcon, GitForkIcon } from 'lucide-react';
import { useI18n } from '../i18n';
import {
  deriveStatus,
  GitBranchChipContent,
  gitStatusPhrases,
} from './GitBranchIndicator';
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover';
import styles from './GitModePopover.module.css';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from './ui/tooltip';

// 【補足】判別可能なユニオン型（discriminated union）。mode プロパティの値で 3 種類のどれかを判別し、
// mode === 'branch' のときだけ name が必ず存在する、といった型の絞り込みができる（Java の sealed interface に近い）。
export type SessionGitIntent =
  | { mode: 'current' }
  | { mode: 'branch'; name: string }
  | { mode: 'worktree'; slug?: string };

// Byte-length caps mirroring the server predicate in session.ts; keep in sync.
// git creates loose refs as files, so each `/`-separated component is bounded
// by the filesystem's per-component name limit (~255 bytes minus git's `.lock`
// suffix). Count UTF-8 bytes, not code points, since Unicode is allowed.
//
// 日本語
// session.ts のサーバー側判定と同じバイト長上限。両者を同期させること。
// git はルーズ ref をファイルとして作るため、`/` で区切られた各要素はファイルシステムの
// 1 要素あたりの名前長上限（約 255 バイトから git の `.lock` 接尾辞分を引いたもの）に縛られる。
// Unicode を許可しているので、コードポイント数ではなく UTF-8 のバイト数で数える。
const MAX_BRANCH_NAME_BYTES = 1000;
const MAX_BRANCH_COMPONENT_BYTES = 200;

const branchNameEncoder = new TextEncoder();

// UX-only validation; the server re-validates in POST /session (session.ts).
// Keep the two predicates in sync.
// UX 用の検証のみ。サーバーは POST /session（session.ts）で再検証する。2 つの判定を同期させること。
// 【補足】git check-ref-format の規則に概ね沿って、不正な文字（文字・数字・. _ / - 以外）、"..", "//",
// 先頭の "." "-" "/"、末尾の "/" "." ".git"、"@{"、各要素の先頭 "." や末尾 ".lock"、"HEAD"、長さ超過を拒否する。
// `\p{L}` `\p{N}` は Unicode の文字・数字カテゴリ（u フラグが必要）。
export function validateBranchName(name: string): boolean {
  if (!name) return false;
  return !(
    /[^\p{L}\p{N}._/-]/u.test(name) ||
    name.includes('..') ||
    name.includes('//') ||
    name.startsWith('.') ||
    name.startsWith('-') ||
    name.startsWith('/') ||
    name.endsWith('/') ||
    name.endsWith('.') ||
    name.endsWith('.git') ||
    name.includes('@{') ||
    name.split('/').some((c) => c.startsWith('.') || c.endsWith('.lock')) ||
    name.toUpperCase() === 'HEAD' ||
    branchNameEncoder.encode(name).length > MAX_BRANCH_NAME_BYTES ||
    name
      .split('/')
      .some(
        (c) => branchNameEncoder.encode(c).length > MAX_BRANCH_COMPONENT_BYTES,
      )
  );
}

// 【補足】ポップオーバー内で編集中（未確定）の選択状態。親が保持すると、ポップオーバーを閉じても
// 入力途中のブランチ名などを保持できる（App.tsx が使う【推測】）。
export interface GitModePopoverDraft {
  selectedMode: SessionGitIntent['mode'];
  branchName: string;
}

interface GitModePopoverProps {
  branch: string;
  status?: DaemonWorkspaceGitStatus;
  compact?: boolean;
  showDetails?: boolean;
  intent: SessionGitIntent;
  onIntentChange: (intent: SessionGitIntent) => void;
  /** Effective repository-relative worktree root directory (default `.qwen/worktrees`). （実際に使われる、リポジトリ相対の worktree ルートディレクトリ。既定は `.qwen/worktrees`） */
  worktreeRoot?: string;
  // 【補足】open/onOpenChange、draft/onDraftChange は「制御/非制御」両対応のための props。
  // 親が値を渡せばそれを使い（制御）、渡さなければ内部 state を使う（非制御）。
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  draft?: GitModePopoverDraft;
  onDraftChange?: (
    update: (current: GitModePopoverDraft) => GitModePopoverDraft,
  ) => void;
}

/**
 * Formats `<worktreeRoot>/<slug>` for the copyable command preview. Ordinary
 * shell-safe relative paths (such as `.qwen/worktrees` or `.worktrees`) render
 * unquoted; any root containing whitespace or shell metacharacters is
 * single-quoted with embedded quotes escaped so copying the line cannot inject
 * extra commands.
 *
 * 日本語
 * コピー可能なコマンドプレビュー用に `<worktreeRoot>/<slug>` を整形する。通常のシェル安全な
 * 相対パス（`.qwen/worktrees` や `.worktrees` など）はクォートなしで表示する。空白やシェルの
 * メタ文字を含むルートはシングルクォートで囲み、中のクォートをエスケープして、
 * 行をコピーして実行しても余計なコマンドが注入されないようにする。
 * 【補足】`'` を `'\''`（クォートを閉じ → エスケープした ' → 再び開く）に置換するのは POSIX シェルの定石。
 */
function formatWorktreePreviewTarget(worktreeRoot: string): string {
  if (/^[A-Za-z0-9._/@+-]+$/.test(worktreeRoot)) {
    return `${worktreeRoot}/<slug>`;
  }
  const escaped = worktreeRoot.replace(/'/g, `'\\''`);
  return `'${escaped}/<slug>'`;
}

export function GitModePopover({
  branch,
  status,
  compact = false,
  showDetails = true,
  intent,
  onIntentChange,
  worktreeRoot = '.qwen/worktrees',
  open: openProp,
  onOpenChange,
  draft,
  onDraftChange,
}: GitModePopoverProps) {
  const { t } = useI18n();
  // 【補足】開閉状態: 親から open が渡されていればそれを優先し、無ければ内部 state を使う。
  // setOpen は内部 state を更新しつつ、親にも onOpenChange で通知する（`?.()` は関数が未定義なら呼ばない）。
  const [internalOpen, setInternalOpen] = useState(false);
  const open = openProp ?? internalOpen;
  const setOpen = useCallback(
    (value: boolean) => {
      setInternalOpen(value);
      onOpenChange?.(value);
    },
    [onOpenChange],
  );
  const [tooltipOpen, setTooltipOpen] = useState(false);
  const [internalSelectedMode, setInternalSelectedMode] = useState<
    'current' | 'branch' | 'worktree'
  >(intent.mode);
  const [internalBranchName, setInternalBranchName] = useState(
    intent.mode === 'branch' ? intent.name : '',
  );
  // 【補足】編集中の選択モードとブランチ名も、draft（親管理）を優先し、無ければ内部 state を使う。
  const selectedMode = draft?.selectedMode ?? internalSelectedMode;
  const branchName = draft?.branchName ?? internalBranchName;
  const setSelectedMode = useCallback(
    (value: SessionGitIntent['mode']) => {
      setInternalSelectedMode(value);
      onDraftChange?.((current) => ({ ...current, selectedMode: value }));
    },
    [onDraftChange],
  );
  const setBranchName = useCallback(
    (value: string) => {
      setInternalBranchName(value);
      onDraftChange?.((current) => ({ ...current, branchName: value }));
    },
    [onDraftChange],
  );

  const contentRef = useRef<HTMLDivElement>(null);

  const branchValid = useMemo(
    () => validateBranchName(branchName),
    [branchName],
  );

  // 【補足】ポップオーバーを開くたびに、編集中の状態を現在確定している intent にリセットする
  // （前回キャンセルした入力が残らないようにするため）。ツールチップは開閉時に閉じる。
  const handleOpenChange = useCallback(
    (v: boolean) => {
      setOpen(v);
      setTooltipOpen(false);
      if (v) {
        setSelectedMode(intent.mode);
        setBranchName(intent.mode === 'branch' ? intent.name : '');
      }
    },
    [intent, setOpen, setSelectedMode, setBranchName],
  );

  const handleSelectCurrent = useCallback(() => {
    onIntentChange({ mode: 'current' });
    setOpen(false);
  }, [onIntentChange, setOpen]);

  // 【補足】ブランチモードはブランチ名入力 → 確定ボタン（または Enter）で初めて intent に反映する。
  // current / worktree はクリックだけで即確定してポップオーバーを閉じる。
  const handleConfirmBranch = useCallback(() => {
    if (!branchName || !branchValid) return;
    onIntentChange({ mode: 'branch', name: branchName });
    setOpen(false);
  }, [branchName, branchValid, onIntentChange, setOpen]);

  const handleSelectWorktree = useCallback(() => {
    onIntentChange({ mode: 'worktree' });
    setOpen(false);
  }, [onIntentChange, setOpen]);

  // 【補足】チップ横の ✕ ボタン: 現在ブランチモードに戻す。stopPropagation で親（入力欄）のクリック処理に
  // 伝播させない。
  const handleClear = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation();
      onIntentChange({ mode: 'current' });
      setOpen(false);
    },
    [onIntentChange, setOpen],
  );

  // 【補足】チップに表示するラベル: branch モードなら "→ 新ブランチ名"、worktree なら "Worktree"、
  // それ以外は現在のブランチ名。
  const isBranch = intent.mode === 'branch';
  const isWorktree = intent.mode === 'worktree';
  const chipLabel = isBranch
    ? `→ ${intent.name}`
    : isWorktree
      ? t('gitMode.worktree')
      : branch;
  const derivedStatus = deriveStatus(status);
  const statusPhrases = status ? gitStatusPhrases(derivedStatus, t) : [];

  // 【補足】描画構造: チップボタン（Popover のトリガー兼 Tooltip のトリガー）→ ポップオーバー本体
  // （3 つのラジオ風ボタン + ブランチ名入力欄 + 実行される git コマンドのプレビュー）→ リセット用 ✕ ボタン。
  // ポップオーバーが開いている間はツールチップを出さない（open={!open && tooltipOpen}）。
  // フッターのコマンド表示はあくまでプレビューで、実際の git 操作はサーバー側が行う。
  return (
    <span className={styles.wrap}>
      <Popover open={open} onOpenChange={handleOpenChange}>
        <TooltipProvider delayDuration={300}>
          <Tooltip open={!open && tooltipOpen} onOpenChange={setTooltipOpen}>
            <TooltipTrigger asChild>
              <PopoverTrigger asChild>
                <button
                  type="button"
                  className={`${styles.chip} ${isBranch ? styles.chipBranch : ''} ${isWorktree ? styles.chipWorktree : ''} ${compact ? styles.chipCompact : ''}`}
                  data-web-shell-git-branch
                  data-compact={compact ? 'true' : undefined}
                  data-git-mode={intent.mode}
                  data-detached={
                    derivedStatus.detached && !isBranch && !isWorktree
                      ? 'true'
                      : undefined
                  }
                  data-testid="git-mode-chip"
                  aria-label={`${t('gitMode.title')}: ${chipLabel}${
                    statusPhrases.length > 0
                      ? ` — ${statusPhrases.join(', ')}`
                      : ''
                  }`}
                >
                  <GitBranchChipContent
                    branch={chipLabel}
                    status={status}
                    compact={compact}
                    showDetails={showDetails}
                    worktree={isWorktree}
                  />
                  <svg
                    className={`${styles.chevron} ${open ? styles.chevronOpen : ''}`}
                    viewBox="0 1 16 16"
                    fill="currentColor"
                    width={9}
                    height={9}
                    aria-hidden="true"
                  >
                    <path d="M4.427 7.427l3.396 3.396a.25.25 0 0 0 .354 0l3.396-3.396A.25.25 0 0 0 11.396 7H4.604a.25.25 0 0 0-.177.427Z" />
                  </svg>
                </button>
              </PopoverTrigger>
            </TooltipTrigger>
            <TooltipContent
              side="top"
              className="pointer-events-none [overflow-wrap:anywhere]"
            >
              {isBranch ? intent.name : branch}
            </TooltipContent>
          </Tooltip>
        </TooltipProvider>
        <PopoverContent
          ref={contentRef}
          side="top"
          align="end"
          sideOffset={8}
          className={styles.popover}
          // The content is portaled out of the composer, but React synthetic
          // clicks still bubble through the React tree to the composer
          // surface's onClick, which calls core.focus() and steals focus out of
          // the popover — Radix then dismisses it via focus-outside. Stop the
          // bubble so option clicks keep focus inside (mirrors the composer
          // ToolbarPopover pattern in ChatEditor).
          // 日本語: コンテンツはポータルで入力欄の外に描画されるが、React の合成クリックイベントは
          // React ツリーをたどって入力欄の onClick まで伝播する。そこで core.focus() が呼ばれると
          // ポップオーバーからフォーカスが奪われ、Radix が「外側へのフォーカス移動」として閉じてしまう。
          // 伝播を止めて選択肢クリック時もフォーカスを内側に保つ（ChatEditor の ToolbarPopover と同じ手法）。
          onClick={(e) => e.stopPropagation()}
          onOpenAutoFocus={(e) => e.preventDefault()}
          onInteractOutside={(e) => {
            // The portal container fools Radix's dismissable-layer into
            // thinking clicks inside the popover are "outside". Only
            // prevent dismissal when the target is genuinely inside.
            // 日本語: ポータルのコンテナのせいで、Radix の dismissable-layer がポップオーバー内の
            // クリックを「外側」と誤認する。対象が本当に内側にある場合だけ閉じるのを防ぐ。
            if (contentRef.current?.contains(e.target as Node)) {
              e.preventDefault();
            }
          }}
        >
          <div className={styles.header}>{t('gitMode.title')}</div>

          <button
            type="button"
            role="radio"
            aria-checked={selectedMode === 'current'}
            className={`${styles.option} ${selectedMode === 'current' ? styles.optionSelected : ''}`}
            onClick={handleSelectCurrent}
          >
            <span className={`${styles.optionIcon} ${styles.iconCurrent}`}>
              <CircleDotIcon size={15} strokeWidth={1.5} />
            </span>
            <span className={styles.optionText}>
              <span className={styles.optionName}>{t('gitMode.current')}</span>
              <span className={styles.optionDesc}>
                {t('gitMode.currentDesc', { branch })}
              </span>
            </span>
            {selectedMode === 'current' && (
              <span className={styles.checkCurrent} aria-hidden="true">
                ✓
              </span>
            )}
          </button>

          <button
            type="button"
            role="radio"
            aria-checked={selectedMode === 'branch'}
            className={`${styles.option} ${selectedMode === 'branch' ? styles.optionSelected : ''}`}
            onClick={() => setSelectedMode('branch')}
          >
            <span className={`${styles.optionIcon} ${styles.iconBranch}`}>
              <GitBranchIcon size={15} strokeWidth={1.5} />
            </span>
            <span className={styles.optionText}>
              <span className={styles.optionName}>{t('gitMode.branch')}</span>
              <span className={styles.optionDesc}>
                {t('gitMode.branchDesc', { branch })}
              </span>
            </span>
            {selectedMode === 'branch' && (
              <span className={styles.checkBranch} aria-hidden="true">
                ✓
              </span>
            )}
          </button>

          {selectedMode === 'branch' && (
            <div className={styles.branchBox}>
              <div className={styles.branchRow}>
                <label
                  className={styles.branchLabel}
                  htmlFor="git-mode-branch-input"
                >
                  {t('gitMode.branchLabel')}
                </label>
                <span className={styles.branchInputWrap}>
                  <input
                    className={`${styles.branchInput} ${branchName && !branchValid ? styles.branchInputInvalid : ''} ${branchName && branchValid ? styles.branchInputValid : ''}`}
                    value={branchName}
                    onChange={(e) => setBranchName(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && branchName && branchValid)
                        handleConfirmBranch();
                    }}
                    placeholder={t('gitMode.branchPlaceholder')}
                    autoFocus
                    spellCheck={false}
                    autoComplete="off"
                    id="git-mode-branch-input"
                    data-testid="git-mode-branch-input"
                  />
                  {branchName && (
                    <span
                      className={styles.branchStatus}
                      aria-hidden="true"
                      style={{
                        color: branchValid
                          ? 'var(--git-mode-valid)'
                          : 'var(--git-mode-invalid)',
                      }}
                    >
                      {branchValid ? '✓' : '✗'}
                    </span>
                  )}
                </span>
              </div>
              <div
                className={`${styles.branchHint} ${branchName && !branchValid ? styles.branchHintError : ''}`}
              >
                {branchName && !branchValid
                  ? t('gitMode.branchInvalidName')
                  : t('gitMode.branchHint')}
              </div>
              {branchName && branchValid && (
                <div className={styles.branchHint}>
                  {t('gitMode.branchConflictWarning')}
                </div>
              )}
            </div>
          )}

          <button
            type="button"
            role="radio"
            aria-checked={selectedMode === 'worktree'}
            className={`${styles.option} ${selectedMode === 'worktree' ? styles.optionSelected : ''}`}
            onClick={handleSelectWorktree}
          >
            <span className={`${styles.optionIcon} ${styles.iconWorktree}`}>
              <GitForkIcon size={15} strokeWidth={1.5} />
            </span>
            <span className={styles.optionText}>
              <span className={styles.optionName}>{t('gitMode.worktree')}</span>
              <span className={styles.optionDesc}>
                {t('gitMode.worktreeDesc')}
              </span>
            </span>
            {selectedMode === 'worktree' && (
              <span className={styles.checkWorktree} aria-hidden="true">
                ✓
              </span>
            )}
          </button>

          <div className={styles.footer}>
            <span className={styles.cmd}>
              {selectedMode === 'branch'
                ? `$ git checkout -b ${branchName || '…'} ← ${branch}`
                : selectedMode === 'worktree'
                  ? `$ git worktree add --detach ${formatWorktreePreviewTarget(worktreeRoot)}`
                  : `$ git checkout ${branch}`}
            </span>
            {selectedMode === 'branch' && (
              <button
                type="button"
                className={styles.confirmBranch}
                disabled={!branchName || !branchValid}
                onClick={handleConfirmBranch}
                data-testid="git-mode-confirm-branch"
              >
                {t('gitMode.confirmBranch')}
              </button>
            )}
          </div>
        </PopoverContent>
      </Popover>
      {(isBranch || isWorktree) && (
        <button
          type="button"
          className={styles.clearBtn}
          onClick={handleClear}
          aria-label={t('gitMode.resetToCurrent')}
          title={t('gitMode.resetToCurrent')}
          data-testid="git-mode-clear"
        >
          ✕
        </button>
      )}
    </span>
  );
}
