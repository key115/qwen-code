/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「PR ウォッチ」一覧ページ。`/autofix-pr` スキルが監視している GitHub PR
// （CI 失敗やレビューコメントを自動修正するための定期監視）をワークスペースごとに列挙し、
// 停止・再開・再起動・後片付け・セッションを開く、といった操作を提供する。App.tsx から描画される。
// データの流れ:
//   1. ウォッチ一覧: 共有コンテキスト（autofixPr/AutofixPrContext.tsx）があればそれを使い、
//      無ければ hooks/useAutofixPrWatches.ts で自前に読み込む
//   2. 各ワークスペースのスケジュールタスク一覧（actions.listScheduledTasks）を取得し、
//      ウォッチのプロンプトとセッション ID を照合して「どのセッションがそのウォッチを持っているか（owner）」を決める
//   3. 行（Row）ごとに状態（watchPhase）から実行できる操作を決め、AutofixPrWatchSummary に渡す
// 操作は「`/autofix-pr stop <n>` などのスラッシュコマンドをセッションで実行する」形で実現される
// （owner があればそのセッション、無ければ onStartWatch で新規セッション）。

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { PlusIcon } from 'lucide-react';
import {
  useWorkspaceActions,
  type DaemonAutofixPrWatch,
  type DaemonScheduledTask,
} from '@qwen-code/web-shell/daemon-react-sdk';
import type { DaemonWorkspaceCapability } from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import {
  autofixPrWatchesKey,
  useAutofixPrWatches,
} from '../../hooks/useAutofixPrWatches';
import {
  buildAutofixPrRestartCommand,
  indexAutofixPrWatches,
  resumeCommand,
  stopCommand,
  watchOfTask,
  watchPhase,
  watchPrUrlKey,
} from '../../utils/autofixPrWatches';
import { workspaceLabelForCwd } from '../../utils/workspace';
import {
  useAutofixPrOptional,
  type AutofixPrStartSessionRequest,
} from '../autofixPr/AutofixPrContext';
import { AutofixPrWatchSummary } from '../autofixPr/AutofixPrWatchSummary';
import { Button } from '../ui/button';
import { StartAutofixPrDialog } from './StartAutofixPrDialog';
import styles from './AutofixPrWatchesDialog.module.css';

interface AutofixPrWatchesDialogProps {
  /** Run a prompt in a session of this Web Shell, as the scheduled-tasks
   * page runs a task: `/autofix-pr stop <n>` in the watch's own session.
   * （訳）スケジュールタスクのページがタスクを実行するのと同じように、この Web Shell のセッションで
   * プロンプトを実行する。例: ウォッチ自身のセッションで `/autofix-pr stop <n>`。 */
  onRunPrompt: (
    prompt: string,
    sessionId: string,
    workspaceCwd?: string,
  ) => void | Promise<void>;
  /** `workspaceCwd`: the workspace of the session's task, where its
   * session is restored (absent on a single-workspace page).
   * （訳）`workspaceCwd` はセッションのタスクが属するワークスペースで、そこにセッションが復元される
   * （単一ワークスペースのページでは省略される）。 */
  onOpenSession: (sessionId: string, workspaceCwd?: string) => void;
  /** Start `/autofix-pr` (or resume/clean up an unowned watch) in a dedicated
   * session of the target workspace.
   * （訳）対象ワークスペースの専用セッションで `/autofix-pr` を開始する
   * （または、所有セッションの無いウォッチを再開/後片付けする）。 */
  onStartWatch?: (
    request: AutofixPrStartSessionRequest,
  ) => void | Promise<void>;
  /** Default workspace selected in the "Watch a PR" dialog. （「PR を監視」ダイアログで既定で選ばれるワークスペース） */
  defaultWorkspaceCwd?: string;
  /** Registered workspaces (multi-workspace daemons): every operable one's
   * watches are listed, each under its workspace.
   * （訳）登録済みワークスペース（複数ワークスペース対応デーモンの場合）。操作可能なものすべての
   * ウォッチを、それぞれのワークスペースの下に一覧表示する。 */
  workspaces?: DaemonWorkspaceCapability[];
  /** Reads only this workspace's, by its own route. （このワークスペースのものだけを、その専用ルートで読む） */
  lockedWorkspace?: DaemonWorkspaceCapability;
  onError: (error: unknown, fallback: string) => void;
}

// 【補足】一覧の 1 行分の表示モデル。ウォッチ本体に「誰が持っているか（owner）」と
// 「どのワークスペースで操作するか」を付け足したもの。
interface Row {
  key: string;
  /** Displayed workspace label in multi-workspace views. （複数ワークスペース表示で見出しに使うワークスペース） */
  workspaceCwd?: string;
  /** Target workspace cwd for starting/resuming this watch in a new session. （新しいセッションでこのウォッチを開始/再開するときの対象ワークスペースの cwd） */
  listedWorkspaceCwd?: string;
  watch: DaemonAutofixPrWatch;
  /** The session of this Web Shell that owns the watch: the one its
   * scheduled task is bound to.
   * （訳）このウォッチを所有する Web Shell のセッション。つまりウォッチのスケジュールタスクが紐付いているセッション。 */
  owner: string | null;
  /** The workspace of that task, which may not be the one the watch is
   * listed under.
   * （訳）そのタスクのワークスペース。ウォッチが一覧表示されているワークスペースとは異なる場合がある。 */
  ownerCwd?: string;
}

/**
 * The PR watches page: every `/autofix-pr` watch of the workspaces' clones,
 * as `qwen autofix-pr status` lists them, with the session that runs each
 * one. Stopping one runs the skill in that session.
 *
 * 日本語
 * PR ウォッチのページ。ワークスペースのクローンにある `/autofix-pr` ウォッチを
 * `qwen autofix-pr status` と同じ形で一覧表示し、それぞれを実行しているセッションも示す。
 * 停止操作は、そのセッションでスキルを実行することで行う。
 */
export function AutofixPrWatchesDialog({
  onRunPrompt,
  onOpenSession,
  onStartWatch,
  defaultWorkspaceCwd,
  workspaces,
  lockedWorkspace,
  onError,
}: AutofixPrWatchesDialogProps) {
  const { t } = useI18n();
  const actions = useWorkspaceActions();
  const sharedWatches = useAutofixPrOptional();
  const workspaceList = useMemo(() => workspaces ?? [], [workspaces]);
  // 【補足】sharedWatches は AutofixPrContext の値（Provider 外なら null）。共有データがあればそれを優先する。
  const isMultiWorkspace = !lockedWorkspace && workspaceList.length > 1;
  // As the scheduled-tasks page reads them: the primary by its unqualified
  // route, the trusted others by theirs, a locked one by its own. The one
  // workspace of a single-project daemon is named too: a session opened from
  // a standalone or Live conversation is restored there, not in that context.
  //
  // 日本語
  // スケジュールタスクのページと同じ読み方をする: プライマリは修飾なしのルートで、信頼済みの他のワークスペースは
  // それぞれのルートで、固定（locked）されたものはそのルートで読む。単一プロジェクトのデーモンの唯一の
  // ワークスペースも明示的に名指しする。スタンドアロンや Live の会話から開いたセッションは、その文脈ではなく
  // このワークスペースに復元されるため。
  // 【補足】workspaceIds はプライマリを undefined（修飾なしルート）、それ以外をワークスペース ID で表す配列で、
  // operable と同じ並び順・同じ長さ。以降の処理はこの 2 つをインデックスで対応付けている。
  const operable = useMemo(
    () =>
      lockedWorkspace
        ? [lockedWorkspace]
        : isMultiWorkspace
          ? workspaceList.filter((ws) => ws.primary || ws.trusted)
          : workspaceList.filter((ws) => ws.primary),
    [isMultiWorkspace, lockedWorkspace, workspaceList],
  );
  const workspaceIds = useMemo(
    () =>
      operable.length > 0
        ? operable.map((ws) => (ws.primary ? undefined : ws.id))
        : [undefined],
    [operable],
  );
  // 【補足】共有コンテキストが無いときだけ自前で読み込む（第 1 引数が enabled フラグ）。
  // 共有コンテキストがあれば、ページを開いたタイミングで reload して最新化する。
  const localWatches = useAutofixPrWatches(
    sharedWatches === null,
    workspaceIds,
  );
  const sharedReload = sharedWatches?.reload;
  useEffect(() => {
    if (sharedReload) {
      void sharedReload();
    }
  }, [sharedReload]);
  const { lists, error, loaded } = sharedWatches ?? localWatches;
  // 【補足】PR URL キー → ウォッチ（とワークスペース cwd）の索引。「PR を監視」ダイアログで
  // 既に監視中の PR を判定するために StartAutofixPrDialog へ渡す。
  const watchIndex = useMemo(() => {
    if (sharedWatches) return sharedWatches.watchIndex;
    const cwdByKey = new Map<string, string>();
    workspaceIds.forEach((id, index) => {
      const cwd = operable[index]?.cwd;
      if (cwd) cwdByKey.set(autofixPrWatchesKey(id), cwd);
    });
    return indexAutofixPrWatches(lists, cwdByKey);
  }, [lists, operable, sharedWatches, workspaceIds]);

  // The scheduled tasks of the same workspaces: a watch's task names the
  // session of this Web Shell that runs it.
  // （訳）同じワークスペース群のスケジュールタスク。ウォッチのタスクには、それを実行する Web Shell の
  // セッションが記録されている。
  // 【補足】tasksSeqRef は連番による「古い応答の破棄」。依存値が変わって再取得が走ったとき、
  // 先に投げた古いリクエストの結果が後から届いても上書きしないようにする（競合状態の防止）。
  // 個々のワークスペースの取得失敗は空配列として扱い、他のワークスペースの結果は生かす。
  const [tasks, setTasks] = useState<
    ReadonlyMap<string, DaemonScheduledTask[]>
  >(() => new Map());
  const tasksSeqRef = useRef(0);
  useEffect(() => {
    const seq = ++tasksSeqRef.current;
    void Promise.all(
      workspaceIds.map(async (id) => {
        try {
          return [
            autofixPrWatchesKey(id),
            await actions.listScheduledTasks(id),
          ] as const;
        } catch {
          return [
            autofixPrWatchesKey(id),
            [] as DaemonScheduledTask[],
          ] as const;
        }
      }),
    ).then((entries) => {
      if (seq === tasksSeqRef.current) setTasks(new Map(entries));
    });
    // Again with every reload of the watches.
    // （訳）ウォッチが再読み込みされるたびに、タスクも取り直す（依存配列に lists を含める理由）。
  }, [actions, lists, workspaceIds]);

  const rows = useMemo<Row[]>(() => {
    // A watch's task may be in any workspace of its clone: two checkouts of
    // one clone can both be registered. The session it is bound to tells,
    // and the task's workspace is where that session is restored.
    //
    // 日本語
    // ウォッチのタスクは、そのクローンのどのワークスペースにあってもよい（1 つのクローンの 2 つのチェックアウトが
    // 両方登録されていることがある）。どれかは紐付いたセッションで判別でき、タスクのワークスペースが
    // そのセッションの復元先になる。
    // 【補足】owner の判定条件: タスクのプロンプトがこのウォッチを指し（watchOfTask）、古くなっておらず（!stale）、
    // タスクのセッション ID がウォッチに記録されたセッションと一致すること。
    const allTasks = workspaceIds.flatMap((id, index) =>
      (tasks.get(autofixPrWatchesKey(id)) ?? []).map((task) => ({
        task,
        cwd: operable[index]?.cwd,
      })),
    );
    const seen = new Set<string>();
    const out: Row[] = [];
    workspaceIds.forEach((id, index) => {
      const key = autofixPrWatchesKey(id);
      const list = lists.get(key);
      if (!list) return;
      for (const watch of list.watches) {
        // Listed once per clone.
        // （訳）同じクローンのウォッチは 1 回だけ表示する（clone root + repo#pr で重複排除）。
        const identity = `${list.root ?? key}\n${watch.repo}#${watch.pr}`;
        if (seen.has(identity)) continue;
        seen.add(identity);
        const owning = allTasks.find(({ task }) => {
          const match = watchOfTask(task.prompt, [watch]);
          return (
            match !== null && !match.stale && task.sessionId === watch.session
          );
        });
        const listedWorkspaceCwd = operable[index]?.cwd ?? defaultWorkspaceCwd;
        out.push({
          key: `${key}:${watch.repo}#${watch.pr}`,
          ...(isMultiWorkspace ? { workspaceCwd: operable[index]?.cwd } : {}),
          ...(listedWorkspaceCwd ? { listedWorkspaceCwd } : {}),
          watch,
          owner: owning?.task.sessionId ?? null,
          ...(owning?.cwd ? { ownerCwd: owning.cwd } : {}),
        });
      }
    });
    return out;
  }, [
    defaultWorkspaceCwd,
    isMultiWorkspace,
    lists,
    operable,
    tasks,
    workspaceIds,
  ]);

  const unreadable = useMemo(
    () =>
      workspaceIds.flatMap(
        (id) => lists.get(autofixPrWatchesKey(id))?.unreadable ?? [],
      ),
    [lists, workspaceIds],
  );

  // 【補足】busyRow: 操作中の行と操作種別。1 度に 1 行だけ操作でき、その間は全行のボタンを無効化する。
  // mountedRef はアンマウント後に state を更新しないためのフラグ。
  const [busyRow, setBusyRow] = useState<{
    key: string;
    kind: 'stop' | 'primary';
  } | null>(null);
  const [showStartDialog, setShowStartDialog] = useState(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // 【補足】行操作の共通ラッパー。busy 状態を立てて work() を await し、失敗時は onError で通知する。
  // AbortError（ユーザーによる中断）はエラー扱いしない。
  const runRowAction = useCallback(
    async (
      key: string,
      kind: 'stop' | 'primary',
      fallbackError: string,
      work: () => void | Promise<void>,
    ) => {
      if (busyRow !== null) return;
      setBusyRow({ key, kind });
      try {
        await work();
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        onError(err, fallbackError);
      } finally {
        if (mountedRef.current) setBusyRow(null);
      }
    },
    [busyRow, onError],
  );

  // 【補足】停止（または後片付け）。owner セッションがあればそこで `/autofix-pr stop <n>` を実行し、
  // 無ければ onStartWatch で新しいセッションを作ってそこで実行する。
  // `...(cond ? [x] : [])` は「条件付きで引数を追加する」スプレッド構文のイディオム。
  const stop = useCallback(
    (row: Row) => {
      if (row.owner) {
        void runRowAction(
          row.key,
          'stop',
          t('autofixPrWatches.stopFailed'),
          () =>
            onRunPrompt(
              stopCommand(row.watch),
              row.owner!,
              ...(row.ownerCwd !== undefined ? [row.ownerCwd] : []),
            ),
        );
      } else if (onStartWatch) {
        void runRowAction(
          row.key,
          'stop',
          t('autofixPrWatches.stopFailed'),
          () =>
            onStartWatch({
              prompt: stopCommand(row.watch),
              ...(row.listedWorkspaceCwd
                ? { workspaceCwd: row.listedWorkspaceCwd }
                : {}),
              sessionTitle: t('autofixPr.sessionTitle', {
                number: row.watch.pr,
              }),
            }),
        );
      }
    },
    [onRunPrompt, onStartWatch, runRowAction, t],
  );

  // 【補足】再開（resume: 既存ウォッチをそのまま続ける）か再起動（restart: 元の設定で新規にウォッチを開始し直す）。
  // 実行先の選び方は stop と同じ。
  const resumeOrRestart = useCallback(
    (row: Row, kind: 'resume' | 'restart') => {
      const prompt =
        kind === 'resume'
          ? resumeCommand(row.watch)
          : buildAutofixPrRestartCommand(row.watch);
      const fallbackError =
        kind === 'resume'
          ? t('autofixPrWatches.resumeFailed')
          : t('autofixPrWatches.startFailed');
      if (row.owner) {
        void runRowAction(row.key, 'primary', fallbackError, () =>
          onRunPrompt(
            prompt,
            row.owner!,
            ...(row.ownerCwd !== undefined ? [row.ownerCwd] : []),
          ),
        );
      } else if (onStartWatch) {
        void runRowAction(row.key, 'primary', fallbackError, () =>
          onStartWatch({
            prompt,
            ...(row.listedWorkspaceCwd
              ? { workspaceCwd: row.listedWorkspaceCwd }
              : {}),
            sessionTitle: t('autofixPr.sessionTitle', { number: row.watch.pr }),
          }),
        );
      }
    },
    [onRunPrompt, onStartWatch, runRowAction, t],
  );

  // 【補足】新規ウォッチを開始できるのは信頼済み（trusted !== false）のワークスペースだけ。
  // 未信頼ワークスペースでエージェントを動かさないためのセキュリティ上の制約。
  const startableWorkspaces = useMemo(
    () => operable.filter((ws) => ws.trusted !== false),
    [operable],
  );
  const canStartForRow = useCallback(
    (row: Row) => {
      if (!onStartWatch) return false;
      if (sharedWatches) {
        return sharedWatches.canStartInWorkspace(row.listedWorkspaceCwd);
      }
      if (operable.length === 0) return true;
      const ws = operable.find((entry) => entry.cwd === row.listedWorkspaceCwd);
      return ws ? ws.trusted !== false : false;
    },
    [onStartWatch, operable, sharedWatches],
  );

  // 【補足】「PR を監視」ダイアログで既に監視中の PR を選んだときに呼ばれる。
  // その PR を持つ行の owner セッションを開き、見つからなければ共有コンテキストの openWatch に任せる。
  const openWatchFromDialog = useCallback(
    async (entry: { watch: DaemonAutofixPrWatch }) => {
      const targetKey = watchPrUrlKey(entry.watch);
      const matchingRow = targetKey
        ? rows.find(
            (candidate) =>
              watchPrUrlKey(candidate.watch) === targetKey &&
              candidate.owner !== null,
          )
        : undefined;
      if (matchingRow?.owner) {
        onOpenSession(
          matchingRow.owner,
          ...(matchingRow.ownerCwd !== undefined ? [matchingRow.ownerCwd] : []),
        );
        return;
      }
      if (sharedWatches && targetKey) {
        const indexed = sharedWatches.watchIndex.get(targetKey);
        if (indexed) {
          await sharedWatches.openWatch(indexed);
        }
      }
    },
    [onOpenSession, rows, sharedWatches],
  );

  const isEmpty = loaded && rows.length === 0 && unreadable.length === 0;

  return (
    <div className={styles.page}>
      <div className={styles.headerRow}>
        <div className={styles.description}>
          {t('autofixPrWatches.description')}
        </div>
        {onStartWatch && !isEmpty && (
          <Button
            type="button"
            size="sm"
            onClick={() => setShowStartDialog(true)}
            data-testid="autofix-pr-add-watch"
          >
            <PlusIcon className="size-3.5" aria-hidden="true" />
            {t('autofixPrWatches.addWatch')}
          </Button>
        )}
      </div>
      {error && (
        <div className={styles.loadError}>
          {t('autofixPrWatches.loadFailed')}: {error}
        </div>
      )}
      {isEmpty && (
        <div className={styles.empty}>
          <span>{t('autofixPrWatches.empty')}</span>
          {onStartWatch && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => setShowStartDialog(true)}
              data-testid="autofix-pr-add-watch"
            >
              <PlusIcon className="size-3.5" aria-hidden="true" />
              {t('autofixPrWatches.addWatch')}
            </Button>
          )}
        </div>
      )}
      <div className={styles.list}>
        {rows.map((row) => {
          const phase = watchPhase(row.watch);
          // A live watch checked recently (or actively fixing) runs in an
          // external session; merged/closed/ended/unscheduled watches are no
          // longer running and can be cleaned up or restarted here.
          //
          // 日本語
          // 最近チェックされた（または修正中の）生きているウォッチは外部のセッションで動いている。
          // merged/closed/ended/unscheduled のウォッチはもう動いていないので、ここで後片付けや再起動ができる。
          // 【補足】elsewhere = 「この Web Shell の外（CLI など）で動いている」。owner が無く elsewhere なら
          // 二重起動を避けるため操作させない（canAct = false）。
          const elsewhere =
            phase === 'fixing' ||
            (phase !== 'ended' &&
              phase !== 'unscheduled' &&
              phase !== 'merged' &&
              phase !== 'closed' &&
              row.watch.checkedRecently);
          const isStopping =
            busyRow?.key === row.key && busyRow.kind === 'stop';
          const isPrimaryBusy =
            busyRow?.key === row.key && busyRow.kind === 'primary';
          const rowCanStart = canStartForRow(row);
          const canAct = row.owner !== null || (!elsewhere && rowCanStart);
          const isOwned = row.owner !== null;

          // 【補足】主操作は状態で決まる: idle/abandonedFix → 再開、ended/unscheduled → 再起動、それ以外は無し。
          // 停止ボタンは merged/closed/ended/unscheduled では「後片付け」というラベルになる。
          const primaryAction = !canAct
            ? undefined
            : phase === 'idle' || phase === 'abandonedFix'
              ? {
                  label: t('autofixPrWatches.resume'),
                  hint: t('autofixPrWatches.resumeHint', { pr: row.watch.pr }),
                  busy: isPrimaryBusy,
                  onClick: () => resumeOrRestart(row, 'resume'),
                }
              : phase === 'ended' || phase === 'unscheduled'
                ? {
                    label: t('autofixPrWatches.restart'),
                    hint: t('autofixPrWatches.restartHint', {
                      pr: row.watch.pr,
                    }),
                    busy: isPrimaryBusy,
                    onClick: () => resumeOrRestart(row, 'restart'),
                  }
                : undefined;

          const isCleanUpPhase =
            phase === 'merged' ||
            phase === 'closed' ||
            phase === 'ended' ||
            phase === 'unscheduled';
          const stopActionProps = !canAct
            ? {}
            : isCleanUpPhase
              ? {
                  onStop: () => stop(row),
                  stopLabel: t('autofixPrWatches.cleanUp'),
                  stopHint: isOwned
                    ? t('autofixPrWatches.cleanUpHint', { pr: row.watch.pr })
                    : t('autofixPrWatches.cleanUpNewSessionHint', {
                        pr: row.watch.pr,
                      }),
                }
              : {
                  onStop: () => stop(row),
                  ...(!isOwned
                    ? {
                        stopHint: t('autofixPrWatches.stopNewSessionHint', {
                          pr: row.watch.pr,
                        }),
                      }
                    : {}),
                };

          const summaryActionProps = {
            ...(row.owner
              ? {
                  onOpenSession: () =>
                    onOpenSession(
                      row.owner!,
                      ...(row.ownerCwd !== undefined ? [row.ownerCwd] : []),
                    ),
                }
              : {}),
            ...(primaryAction ? { primaryAction } : {}),
            ...stopActionProps,
          };

          return (
            <div key={row.key} className={styles.card}>
              {row.workspaceCwd && (
                <div className={styles.workspace} title={row.workspaceCwd}>
                  {workspaceLabelForCwd(row.workspaceCwd, workspaceList)}
                </div>
              )}
              <AutofixPrWatchSummary
                watch={row.watch}
                showPr
                stopping={isStopping}
                actionsDisabled={busyRow !== null}
                outsideDaemon={!row.owner && elsewhere}
                {...summaryActionProps}
              />
              {!row.owner && !elsewhere && !rowCanStart && (
                <div className={styles.hint}>
                  {t('autofixPrWatches.noOwner', { pr: row.watch.pr })}
                </div>
              )}
            </div>
          );
        })}
        {unreadable.map((entry) => (
          <div key={`unreadable:${entry.pr}`} className={styles.loadError}>
            {t('autofixPrWatches.unreadable', {
              pr: entry.pr,
              error: entry.error,
            })}
          </div>
        ))}
      </div>
      {showStartDialog && onStartWatch && (
        <StartAutofixPrDialog
          workspaces={startableWorkspaces}
          defaultWorkspaceCwd={
            defaultWorkspaceCwd ?? startableWorkspaces[0]?.cwd
          }
          watchIndex={watchIndex}
          onStart={onStartWatch}
          onOpenWatch={openWatchFromDialog}
          onClose={() => setShowStartDialog(false)}
        />
      )}
    </div>
  );
}
