/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  CheckIcon,
  ClockIcon,
  GitPullRequestDraftIcon,
  GitPullRequestIcon,
  XIcon,
} from 'lucide-react';
import { useWorkspace } from '@qwen-code/web-shell/daemon-react-sdk';
import type {
  DaemonGitHubPullRequest,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import {
  AUTOFIX_PR_WATCH_INTERVALS,
  DEFAULT_AUTOFIX_PR_WATCH_EVERY,
  buildAutofixPrStartCommand,
  findWatchForPr,
  isValidAutofixPrWatchInterval,
  isWatchActivePhase,
  parseAutofixPrInput,
  type AutofixPrStartMode,
  type IndexedAutofixPrWatch,
} from '../../utils/autofixPrWatches';
import {
  disambiguateWorkspaceLabels,
  workspaceLabel,
} from '../../utils/workspace';
import type { AutofixPrStartSessionRequest } from '../autofixPr/AutofixPrContext';
import { DialogShell } from './DialogShell';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import styles from './StartAutofixPrDialog.module.css';

// 【補足】このファイルの役割: GitHub の Pull Request を指定して `/autofix-pr` を開始するダイアログ。
// エージェントが PR のレビューコメントや CI 失敗を自動修正する機能で、「監視（watch: 定期的に確認）」
// と「1 回だけ（once）」の 2 モードがある。呼び出し元は AutofixPrWatchesDialog.tsx（PR 監視一覧の
// 「開始」ボタン）。入力値から utils/autofixPrWatches.ts の buildAutofixPrStartCommand() で
// `/autofix-pr <PR> ...` 形式のスラッシュコマンド文字列（プロンプト）を組み立て、onStart 経由で
// 新しいセッションに送る（AutofixPrContext.tsx の startInNewSession など）。
// 既に監視中の PR を選んだ場合は、重複起動せず既存の監視を開く（onOpenWatch）。

// 【補足】props の意味:
// - workspaces: PR を探す対象として選べるワークスペース一覧（2 件以上ならセレクトボックスを表示）。
// - defaultWorkspaceCwd: 初期選択するワークスペースの作業ディレクトリ。
// - watchIndex: 正規化した PR URL → 既存の監視（watch）の索引。重複判定に使う。
// - onStart: 開始要求（プロンプト・ワークスペース・セッション名）を親に渡す。Promise を返してもよい。

export interface StartAutofixPrDialogProps {
  workspaces: DaemonWorkspaceCapability[];
  defaultWorkspaceCwd?: string;
  watchIndex?: ReadonlyMap<string, IndexedAutofixPrWatch>;
  onStart: (request: AutofixPrStartSessionRequest) => Promise<void> | void;
  /** Open an already-active watch instead of starting a duplicate one. （重複した監視を開始する代わりに、既に稼働中の監視を開く） */
  onOpenWatch?: (entry: IndexedAutofixPrWatch) => Promise<void> | void;
  onClose: () => void;
}

// 【補足】先頭が 0 でない正の整数だけを許す正規表現（監視間隔の分数の入力チェック用）。
const POSITIVE_INT_RE = /^[1-9]\d*$/;

export function StartAutofixPrDialog({
  workspaces,
  defaultWorkspaceCwd,
  watchIndex,
  onStart,
  onOpenWatch,
  onClose,
}: StartAutofixPrDialogProps) {
  const { t } = useI18n();
  const { client } = useWorkspace();
  // 【補足】ワークスペースに表示ラベルを付け、同名のものは区別できるようラベルを補う（disambiguate）。
  const labeledWorkspaces = useMemo(
    () =>
      disambiguateWorkspaceLabels(
        workspaces.map((ws) => ({ ...ws, label: workspaceLabel(ws) })),
      ),
    [workspaces],
  );
  // 【補足】初期選択のワークスペース: 既定値が一覧に含まれる（または一覧が空）ならそれを使い、
  // そうでなければ一覧の先頭。どちらも無ければ既定値（undefined の可能性あり）。
  const initialCwd = useMemo(() => {
    if (
      defaultWorkspaceCwd &&
      (workspaces.length === 0 ||
        workspaces.some((ws) => ws.cwd === defaultWorkspaceCwd))
    ) {
      return defaultWorkspaceCwd;
    }
    return workspaces[0]?.cwd ?? defaultWorkspaceCwd;
  }, [defaultWorkspaceCwd, workspaces]);

  const [workspaceCwd, setWorkspaceCwd] = useState<string | undefined>(
    initialCwd,
  );
  const [prInput, setPrInput] = useState('');
  const [mode, setMode] = useState<AutofixPrStartMode>('watch');
  const [everyInput, setEveryInput] = useState('2');
  const [reply, setReply] = useState(true);
  const [instructions, setInstructions] = useState('');
  const [openPrs, setOpenPrs] = useState<DaemonGitHubPullRequest[] | null>(
    null,
  );
  const [loadingPrs, setLoadingPrs] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  // 【補足】everyInput は監視間隔（分）の入力欄の文字列（既定 '2'）。reply は PR へ返信コメントを書くか。
  // openPrs は選択中ワークスペースのオープンな PR 一覧（null = 未取得）。
  // aliveRef はコンポーネントがまだマウントされているかのフラグ。await の後にアンマウント済みなら
  // setState や onClose を呼ばないようにする（React の「アンマウント後の状態更新」を避ける定石）。
  // useId() は SSR でも衝突しない一意な id を生成し、label と入力欄の関連付け（htmlFor）に使う。
  const aliveRef = useRef(true);
  const workspaceSelectId = useId();
  const prInputId = useId();
  const openPrsLabelId = useId();
  const modeLabelId = useId();
  const everyInputId = useId();
  const everyListId = useId();
  const instructionsInputId = useId();

  // 【補足】入力中の PR が既に稼働中の監視対象かどうかを判定する。
  //   1. 入力を parseAutofixPrInput() で「PR 番号」か「PR URL」に解釈する。
  //   2. 番号ならオープン PR 一覧から URL を引く（一覧に無ければ判定不能として undefined）。
  //   3. URL で watchIndex を引き、フェーズが稼働中（watching / fixing / abandonedFix）なら該当エントリを返す。
  // 結果によって送信ボタンの文言が「監視を開く」に変わり、送信時の処理も分岐する。
  const selectedActiveWatch = useMemo(() => {
    if (!watchIndex) return undefined;
    const parsed = parseAutofixPrInput(prInput);
    if (!parsed) return undefined;
    const url =
      parsed.kind === 'url'
        ? parsed.url
        : openPrs?.find((candidate) => candidate.number === parsed.number)?.url;
    if (!url) return undefined;
    const entry = findWatchForPr(watchIndex, url);
    return entry && isWatchActivePhase(entry.phase) ? entry : undefined;
  }, [openPrs, prInput, watchIndex]);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  // 【補足】選択ワークスペースが変わるたびに、デーモン経由で GitHub のオープン PR 一覧を取得する。
  // cancelled フラグで、ワークスペースが切り替わった後に古い応答が届いても反映しない（クリーンアップ関数で立てる）。
  // GitHub 連携が利用できない（available=false）場合や失敗時は空配列にして、一覧欄を非表示にする。
  useEffect(() => {
    if (!workspaceCwd) {
      setOpenPrs(null);
      setLoadingPrs(false);
      return;
    }
    let cancelled = false;
    setLoadingPrs(true);
    setOpenPrs(null);
    client
      .workspaceByCwd(workspaceCwd)
      .workspaceGitHubPullRequests()
      .then((list) => {
        if (!cancelled) {
          setOpenPrs(list.available ? list.pullRequests : []);
        }
      })
      .catch(() => {
        if (!cancelled) setOpenPrs([]);
      })
      .finally(() => {
        if (!cancelled) setLoadingPrs(false);
      });
    return () => {
      cancelled = true;
    };
  }, [client, workspaceCwd]);

  // 【補足】送信処理。大きく 2 通り:
  //   A. 既に稼働中の監視がある PR: onOpenWatch で既存の監視を開く（無ければエラー表示）。
  //   B. それ以外: 入力を検証し（PR の形式・監視間隔が許可された値か）、`/autofix-pr` コマンドを組み立てて onStart に渡す。
  //      間隔が既定値（2 分）と同じならオプションを省略する。PR 番号が一覧の PR と一致すれば URL に置き換えて渡す。
  // どちらも成功したらダイアログを閉じる。AbortError（利用者の取り消しなど）は失敗扱いせず閉じるだけにする。
  // それ以外の例外はメッセージ（無ければ定型文）を表示する。
  const handleSubmit = async () => {
    if (submitting) return;
    if (selectedActiveWatch) {
      if (!onOpenWatch) {
        setError(t('autofixPr.dialog.alreadyWatched'));
        return;
      }
      setError(null);
      setSubmitting(true);
      try {
        await onOpenWatch(selectedActiveWatch);
        if (aliveRef.current) onClose();
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          if (aliveRef.current) onClose();
          return;
        }
        if (aliveRef.current) {
          setError(
            err instanceof Error && err.message
              ? err.message
              : t('autofixPrWatches.startFailed'),
          );
        }
      } finally {
        if (aliveRef.current) setSubmitting(false);
      }
      return;
    }

    const parsed = parseAutofixPrInput(prInput);
    if (!parsed) {
      setError(t('autofixPr.dialog.prInvalid'));
      return;
    }

    let every: number | undefined;
    if (mode === 'watch') {
      const trimmedEvery = everyInput.trim();
      if (trimmedEvery) {
        if (!POSITIVE_INT_RE.test(trimmedEvery)) {
          setError(t('autofixPr.dialog.everyInvalid'));
          return;
        }
        const value = Number(trimmedEvery);
        if (!isValidAutofixPrWatchInterval(value)) {
          setError(t('autofixPr.dialog.everyInvalid'));
          return;
        }
        if (value !== DEFAULT_AUTOFIX_PR_WATCH_EVERY) every = value;
      }
    }

    const matchedPr =
      parsed.kind === 'number'
        ? openPrs?.find((candidate) => candidate.number === parsed.number)
        : undefined;
    const prTarget =
      parsed.kind === 'url' ? parsed.url : (matchedPr?.url ?? parsed.number);

    const prompt = buildAutofixPrStartCommand({
      pr: prTarget,
      mode,
      every,
      noReply: !reply,
      instructions,
    });

    setError(null);
    setSubmitting(true);
    try {
      await onStart({
        prompt,
        ...(workspaceCwd ? { workspaceCwd } : {}),
        sessionTitle: t('autofixPr.sessionTitle', { number: parsed.number }),
      });
      if (aliveRef.current) onClose();
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        if (aliveRef.current) onClose();
        return;
      }
      if (aliveRef.current) {
        setError(
          err instanceof Error && err.message
            ? err.message
            : t('autofixPrWatches.startFailed'),
        );
      }
    } finally {
      if (aliveRef.current) setSubmitting(false);
    }
  };

  // 【補足】画面構成: ワークスペース選択（2 件以上のとき）→ PR 番号/URL 入力 → オープン PR の候補一覧
  // （クリックで URL を入力欄に入れる。監視中バッジ・CI チェック状態アイコン付き）→ モード選択（watch / once）
  // → 監視間隔（watch のとき。datalist で候補を提示）と返信の有無 → 追加指示 → エラー表示 → ボタン。
  // 送信中（submitting）は DialogShell を閉じられないようにし（dismissible=false）、各入力を無効化する。
  // noValidate でブラウザ標準のフォーム検証を切り、handleSubmit 側で検証・翻訳済みエラーを表示する。
  // PR 入力欄の onKeyDown は IME 変換確定の Enter（isComposing / keyCode 229）で送信されないようにする処理。
  // ワークスペースを切り替えると PR 入力をクリアする（別リポジトリの PR 番号を誤って使わないため）。
  return (
    <DialogShell
      title={t('autofixPr.dialog.title')}
      size="md"
      dismissible={!submitting}
      onClose={onClose}
    >
      <form
        className={styles.form}
        noValidate
        aria-busy={submitting}
        onSubmit={(event) => {
          event.preventDefault();
          void handleSubmit();
        }}
      >
        {workspaces.length > 1 && (
          <div className={styles.field}>
            <label htmlFor={workspaceSelectId} className={styles.label}>
              {t('autofixPr.dialog.workspace')}
            </label>
            <select
              id={workspaceSelectId}
              className={styles.select}
              value={workspaceCwd ?? ''}
              disabled={submitting}
              onChange={(event) => {
                setWorkspaceCwd(event.target.value);
                setPrInput('');
                setError(null);
              }}
            >
              {labeledWorkspaces.map((ws) => (
                <option key={ws.id} value={ws.cwd}>
                  {ws.label}
                </option>
              ))}
            </select>
          </div>
        )}

        <div className={styles.field}>
          <label htmlFor={prInputId} className={styles.label}>
            {t('autofixPr.dialog.prLabel')}
          </label>
          <Input
            id={prInputId}
            autoFocus
            placeholder={t('autofixPr.dialog.prPlaceholder')}
            maxLength={2048}
            value={prInput}
            disabled={submitting}
            onChange={(event) => {
              setPrInput(event.target.value);
              if (error) setError(null);
            }}
            onKeyDown={(event) => {
              if (
                event.key === 'Enter' &&
                (event.nativeEvent.isComposing ||
                  event.nativeEvent.keyCode === 229)
              ) {
                event.preventDefault();
              }
            }}
          />
        </div>

        {workspaceCwd && (loadingPrs || (openPrs && openPrs.length > 0)) && (
          <div className={styles.field}>
            <span id={openPrsLabelId} className={styles.label}>
              {t('autofixPr.dialog.openPrs')}
            </span>
            <div
              className={styles.prPicker}
              role="listbox"
              aria-labelledby={openPrsLabelId}
            >
              {loadingPrs ? (
                <div className={styles.prPickerStatus}>
                  {t('autofixPr.dialog.loadingPrs')}
                </div>
              ) : (
                openPrs?.map((pr) => {
                  const watched = watchIndex
                    ? findWatchForPr(watchIndex, pr.url)
                    : undefined;
                  const active =
                    watched !== undefined && isWatchActivePhase(watched.phase);
                  const selected = prInput.trim() === pr.url;
                  const StateIcon =
                    pr.state === 'draft'
                      ? GitPullRequestDraftIcon
                      : GitPullRequestIcon;
                  return (
                    <button
                      key={pr.number}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      className={`${styles.prOption}${selected ? ` ${styles.prOptionSelected}` : ''}`}
                      disabled={submitting}
                      onClick={() => {
                        setPrInput(pr.url);
                        if (error) setError(null);
                      }}
                    >
                      <StateIcon size={13} aria-hidden="true" />
                      <span className={styles.prOptionNumber}>
                        #{pr.number}
                      </span>
                      <span className={styles.prOptionTitle}>{pr.title}</span>
                      <span className={styles.prOptionMeta}>
                        {active && (
                          <span className={styles.watchedTag}>
                            {t('autofixPr.dialog.watchedBadge')}
                          </span>
                        )}
                        {pr.checks === 'failing' && (
                          <XIcon
                            size={12}
                            className={styles.checksFailing}
                            aria-label={t('githubPrs.checksFailing')}
                          />
                        )}
                        {pr.checks === 'passing' && (
                          <CheckIcon
                            size={12}
                            className={styles.checksPassing}
                            aria-label={t('githubPrs.checksPassing')}
                          />
                        )}
                        {pr.checks === 'pending' && (
                          <ClockIcon
                            size={12}
                            className={styles.checksPending}
                            aria-label={t('githubPrs.checksPending')}
                          />
                        )}
                      </span>
                    </button>
                  );
                })
              )}
            </div>
          </div>
        )}

        <div className={styles.field}>
          <span id={modeLabelId} className={styles.label}>
            {t('autofixPr.dialog.mode')}
          </span>
          <div
            className={styles.modeGroup}
            role="radiogroup"
            aria-labelledby={modeLabelId}
          >
            <button
              type="button"
              role="radio"
              aria-checked={mode === 'watch'}
              disabled={submitting}
              className={`${styles.modeOption}${mode === 'watch' ? ` ${styles.modeOptionActive}` : ''}`}
              onClick={() => setMode('watch')}
            >
              {t('autofixPr.dialog.modeWatch')}
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={mode === 'once'}
              disabled={submitting}
              className={`${styles.modeOption}${mode === 'once' ? ` ${styles.modeOptionActive}` : ''}`}
              onClick={() => setMode('once')}
            >
              {t('autofixPr.dialog.modeOnce')}
            </button>
          </div>
        </div>

        <div className={styles.watchOptions}>
          {mode === 'watch' && (
            <div className={styles.intervalField}>
              <label htmlFor={everyInputId} className={styles.label}>
                {t('autofixPr.dialog.every')}
              </label>
              <Input
                id={everyInputId}
                type="number"
                min={1}
                max={60}
                step={1}
                list={everyListId}
                value={everyInput}
                disabled={submitting}
                onChange={(event) => {
                  setEveryInput(event.target.value);
                  if (error) setError(null);
                }}
              />
              <datalist id={everyListId}>
                {AUTOFIX_PR_WATCH_INTERVALS.map((minutes) => (
                  <option key={minutes} value={minutes} />
                ))}
              </datalist>
            </div>
          )}
          <label className={styles.checkboxLabel}>
            <input
              type="checkbox"
              checked={reply}
              disabled={submitting}
              onChange={(event) => setReply(event.target.checked)}
            />
            <span>{t('autofixPr.dialog.reply')}</span>
          </label>
        </div>

        <div className={styles.field}>
          <label htmlFor={instructionsInputId} className={styles.label}>
            {t('autofixPr.dialog.instructions')}
          </label>
          <Input
            id={instructionsInputId}
            placeholder={t('autofixPr.dialog.instructionsPlaceholder')}
            maxLength={1000}
            value={instructions}
            disabled={submitting}
            onChange={(event) => setInstructions(event.target.value)}
          />
        </div>

        {selectedActiveWatch && !onOpenWatch && !error && (
          <p role="status" className={styles.error}>
            {t('autofixPr.dialog.alreadyWatched')}
          </p>
        )}

        {error && (
          <p role="alert" className={styles.error}>
            {error}
          </p>
        )}

        <div className={styles.footer}>
          <Button
            type="button"
            variant="outline"
            disabled={submitting}
            onClick={onClose}
          >
            {t('autofixPr.dialog.cancel')}
          </Button>
          <Button
            type="submit"
            disabled={
              submitting ||
              !prInput.trim() ||
              (selectedActiveWatch !== undefined && !onOpenWatch)
            }
          >
            {selectedActiveWatch && onOpenWatch
              ? t('autofixPr.dialog.openWatch')
              : t('autofixPr.dialog.submit')}
          </Button>
        </div>
      </form>
    </DialogShell>
  );
}
