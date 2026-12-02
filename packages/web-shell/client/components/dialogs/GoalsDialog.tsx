/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { buildGoalControlRequest } from '../../utils/goalControlRequest';
import { canResumeGoal } from '../../utils/goalGate';
import {
  useWorkspaceActions,
  type DaemonGoal,
} from '@qwen-code/web-shell/daemon-react-sdk';
import type { DaemonWorkspaceCapability } from '@qwen-code/sdk/daemon';
import {
  ArrowUpRight,
  MessageSquareText,
  Pause,
  Pencil,
  Play,
  Trash2,
} from 'lucide-react';
import { useI18n } from '../../i18n';
import { formatContextTokens } from '../../utils/formatTokenCount';
import {
  disambiguateWorkspaceLabels,
  workspaceLabel,
} from '../../utils/workspace';
import { DialogShell } from './DialogShell';
import {
  getGoalActiveTimeLabel,
  getGoalActiveTimeMs,
  getGoalTokenLabel,
  goalStatusTone,
} from '../GoalStatusStrip';
import { WorkspacePill } from '../WorkspacePill';
import styles from './GoalsDialog.module.css';

// 【補足】このファイルの役割: 「Goals（ゴール）」ページ本体。Goal とは、セッションに設定する
// 「この条件を満たすまで自律的にターンを続ける」という目標で、デーモンが各セッションの進捗
// （ターン数・トークン数・稼働時間とその予算、最終判定理由など）を管理している。
// このページは全 Goal をカード一覧で表示し、新規作成・目的文の編集・一時停止/再開・クリア、
// および Goal を実行しているセッションを開く操作を提供する。
// App.tsx のフルページ表示（goals.title）内で描画される。新規作成は props の onCreateGoal
// （App.tsx 側で新しいセッションを作って Goal を設定し、そこへ切り替える）に委ね、編集・制御は
// useWorkspaceActions().controlGoal() に utils/goalControlRequest.ts の buildGoalControlRequest() で
// 組み立てたリクエストを渡す。一覧は actions.listGoals() を約 10 秒間隔でポーリングして取得する。
// マルチワークスペースのデーモンでは、操作可能な全ワークスペースの Goal を集約して表示する。

/**
 * Gap between the end of one refetch and the start of the next. Unlike
 * scheduled tasks there is no `nextRunAt` to schedule against: a goal advances
 * whenever its session finishes a turn, which the page can't predict, so it
 * polls on a slow lane.
 *
 * 日本語
 * 1 回の再取得の終了から次の再取得の開始までの間隔。スケジュールタスクと違って、予定を立てる基準となる
 * `nextRunAt` が無い: Goal はそのセッションがターンを終えるたびに進むが、ページからはそれを予測できない
 * ので、ゆっくりした間隔でポーリングする。
 */
const RELOAD_INTERVAL_MS = 10_000;
/** The elapsed-time column ticks independently of the refetch. （経過時間の列は再取得とは独立に 1 秒ごとに更新する。） */
const TICK_INTERVAL_MS = 1000;

// 【補足】カード内に表示する予算（budget）プログレスバー 1 本分のデータ。key はターン/トークン/時間のどれか。
interface GoalBudgetBar {
  key: 'turns' | 'tokens' | 'time';
  label: string;
  valueText: string;
  /** Raw used/budget; the rendered bar clamps to [0, 1] so a spent budget
   * reads as full, not overflow.
   * （使用量/予算の生の比率。描画するバーは [0, 1] に丸めるので、使い切った予算は溢れずに満タン表示になる。） */
  ratio: number;
}

interface GoalsDialogProps {
  /** Create a canonical Goal in a brand-new session and switch to it.
   * `workspaceCwd` targets that workspace when the multi-workspace picker
   * chose one; absent keeps the App's default target. Return `false` when
   * session setup failed and the error was already shown; throw to render the
   * control failure inline.
   * 日本語: 新しいセッションに正規の Goal を作成してそこへ切り替える。マルチワークスペース用の
   * ピッカーでワークスペースが選ばれた場合は `workspaceCwd` がその対象を示し、省略時は App の既定の
   * 対象を使う。セッションの準備に失敗しエラー表示済みなら `false` を返す。制御の失敗をフォーム内に
   * 表示させたい場合は例外を投げる。 */
  onCreateGoal: (
    condition: string,
    workspaceCwd?: string,
  ) => boolean | void | Promise<boolean | void>;
  /** Open the session driving a goal — its transcript IS the goal's history.
   * `workspaceCwd` is the goal's own workspace when the aggregated view
   * tagged it, so the App loads the session in that workspace's context.
   * 日本語: Goal を動かしているセッションを開く — そのトランスクリプトこそが Goal の履歴である。
   * 集約表示で Goal にワークスペースが付与されていれば `workspaceCwd` はそのワークスペースで、
   * App はそのワークスペースのコンテキストでセッションを読み込む。 */
  onOpenSession: (sessionId: string, workspaceCwd?: string) => void;
  /** Registered workspaces on a multi-workspace daemon (from capabilities).
   * When more than one is present the page aggregates every operable
   * workspace's goals (each card tagged with its workspace) and the New form
   * offers a workspace picker. Absent or a single entry → the plain
   * primary-only view.
   * 日本語: マルチワークスペースのデーモンに登録されたワークスペース（capabilities から取得）。
   * 2 つ以上あれば、ページは操作可能な全ワークスペースの Goal を集約し（各カードにワークスペースを表示）、
   * 新規作成フォームはワークスペースのピッカーを出す。無い、または 1 件なら素のプライマリのみの表示。 */
  workspaces?: DaemonWorkspaceCapability[];
  /** Forces all goal listing through this workspace's route. （Goal の一覧取得をすべてこのワークスペースのルート経由に固定する。） */
  lockedWorkspace?: DaemonWorkspaceCapability;
  /** The workspace the create form defaults to (the App's currently selected
   * workspace). Falls back to a creatable primary, else the first creatable
   * entry, when absent or not creatable.
   * 日本語: 作成フォームの既定ワークスペース（App で現在選択中のワークスペース）。無いか作成不可の場合は、
   * 作成可能なプライマリ、それも無ければ作成可能な最初のエントリにフォールバックする。 */
  defaultWorkspaceCwd?: string;
  onError: (error: unknown, fallback: string) => void;
}

export function GoalsDialog({
  onCreateGoal,
  onOpenSession,
  workspaces,
  lockedWorkspace,
  defaultWorkspaceCwd,
  onError,
}: GoalsDialogProps) {
  const { t } = useI18n();
  const actions = useWorkspaceActions();

  // Multi-workspace aggregation, mirroring ScheduledTasksDialog. Memoized so
  // the derived arrays are stable identities — `reload` depends on them, and a
  // fresh array each render would re-fire its mount effect in a loop.
  // マルチワークスペースの集約（ScheduledTasksDialog と同じ方式）。導出した配列の参照を安定させるため
  // useMemo でメモ化する — `reload` がそれらに依存しており、描画ごとに新しい配列を作ると、マウント時の
  // effect がループで再実行されてしまう。
  const workspaceList = useMemo(() => workspaces ?? [], [workspaces]);
  const isMultiWorkspace = !lockedWorkspace && workspaceList.length > 1;
  // The workspaces the page can actually read: every trusted local one, PLUS
  // the primary even when untrusted — both primary read surfaces are trust-gated,
  // so an untrusted primary surfaces as a partial-load error rather than
  // silently disappearing. SSH workspaces are excluded: the SSH boundary
  // rejects the qualified goals route with 501, so their listing can never
  // load; they fall into skippedWorkspaces so the notice accounts for them.
  // ページが実際に読み取れるワークスペース: 信頼済みのローカルワークスペースすべてに加え、未信頼でも
  // プライマリは含める — プライマリの読み取り経路はどちらも信頼チェック付きなので、未信頼のプライマリは
  // 黙って消えるのではなく部分的な読み込みエラーとして表に出る。SSH ワークスペースは除外する: SSH 境界は
  // 修飾付き goals ルートを 501 で拒否するので一覧が読み込めることはない。それらは skippedWorkspaces に
  // 入れ、通知で数に含める。
  const operableWorkspaces = useMemo(
    () => workspaceList.filter((ws) => ws.primary || (ws.trusted && !ws.ssh)),
    [workspaceList],
  );
  const skippedWorkspaces = useMemo(
    () => workspaceList.filter((ws) => !ws.primary && (!ws.trusted || ws.ssh)),
    [workspaceList],
  );
  // The set the create path actually accepts: the App re-validates the
  // picker's cwd against trusted workspaces, so an untrusted primary — kept
  // in operableWorkspaces to make its listing failure loud — must not be a
  // picker target, or the form opens on a dead default every retry refuses.
  // 作成処理が実際に受け付ける集合: App はピッカーの cwd を信頼済みワークスペースに対して再検証するので、
  // 未信頼のプライマリ — 一覧取得の失敗を目立たせるために operableWorkspaces には残している — を
  // ピッカーの選択肢にしてはならない。さもないとフォームが、毎回の再試行で拒否される無効な既定値で開いてしまう。
  const creatableWorkspaces = useMemo(
    () => operableWorkspaces.filter((ws) => ws.trusted !== false),
    [operableWorkspaces],
  );
  // The notice only renders in the aggregated view; the empty-state
  // suppression must use the same predicate so a locked view never hides its
  // empty state without showing the notice.
  // 通知は集約表示でしか描画されない。空状態の抑止も同じ条件を使い、固定（locked）表示で通知を出さずに
  // 空状態だけを隠すことがないようにする。
  const showSkippedNotice = isMultiWorkspace && skippedWorkspaces.length > 0;
  // Two checkouts can share a basename; a native <select> cannot carry a
  // tooltip, so the picker (and the badges) disambiguate like the composer's
  // workspace menu does.
  // 2 つのチェックアウトが同じ basename を持つことがある。ネイティブの <select> はツールチップを持てないので、
  // ピッカー（とバッジ）はコンポーザーのワークスペースメニューと同じ方法でラベルを区別できるようにする。
  const labeledWorkspaces = useMemo(
    () =>
      disambiguateWorkspaceLabels(
        operableWorkspaces.map((ws) => ({ ...ws, label: workspaceLabel(ws) })),
      ),
    [operableWorkspaces],
  );
  const workspaceDisplayLabel = useCallback(
    (cwd: string) =>
      labeledWorkspaces.find((ws) => ws.cwd === cwd)?.label ??
      workspaceLabel({ cwd }),
    [labeledWorkspaces],
  );
  // The workspace id to pass to listGoals: primary uses its unqualified route
  // (undefined), secondaries their qualified one.
  // listGoals に渡すワークスペース ID: プライマリは修飾なしのルート（undefined）、セカンダリは修飾付きの
  // ルート（ID 指定）を使う。
  const workspaceActionId = useCallback(
    (ws: DaemonWorkspaceCapability): string | undefined =>
      ws.primary ? undefined : ws.id,
    [],
  );
  const lockedWorkspaceId = lockedWorkspace
    ? workspaceActionId(lockedWorkspace)
    : undefined;

  const [goals, setGoals] = useState<DaemonGoal[] | null>(null);
  /** Sessions the daemon could not probe; their goals are missing from `goals`. （デーモンが問い合わせられなかったセッションの数。その Goal は `goals` に含まれない。） */
  const [droppedCount, setDroppedCount] = useState(0);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busySessionIds, setBusySessionIds] = useState<Set<string>>(
    () => new Set(),
  );
  // 【補足】制御リクエスト中のセッション ID 集合。state（描画用）と ref（非同期処理から最新値を同期的に
  // 読むため）の両方で持ち、二重操作を防ぐ。
  const busySessionIdsRef = useRef<Set<string>>(new Set());

  const [showForm, setShowForm] = useState(false);
  const [editingGoal, setEditingGoal] = useState<DaemonGoal | null>(null);
  const [condition, setCondition] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  // The workspace the create form targets. Only meaningful in the
  // multi-workspace view; the edit form has no picker (a goal's session
  // already owns its workspace).
  // 作成フォームの対象ワークスペース。意味を持つのはマルチワークスペース表示のときだけ。編集フォームには
  // ピッカーが無い（Goal のセッションがすでにワークスペースを持っているため）。
  const [formWorkspaceCwd, setFormWorkspaceCwd] = useState<string | undefined>(
    undefined,
  );
  const defaultCreateWorkspaceCwd = useMemo(() => {
    if (
      defaultWorkspaceCwd &&
      creatableWorkspaces.some((ws) => ws.cwd === defaultWorkspaceCwd)
    ) {
      return defaultWorkspaceCwd;
    }
    return (
      creatableWorkspaces.find((ws) => ws.primary)?.cwd ??
      creatableWorkspaces[0]?.cwd
    );
  }, [defaultWorkspaceCwd, creatableWorkspaces]);
  // A capabilities refresh can drop the selected workspace (removal or trust
  // revocation) while the form stays open. Reconcile the selection with the
  // creatable set for BOTH the control and the submit: otherwise the control
  // falls back to its first option while the submit still sends the vanished
  // cwd.
  // フォームを開いている間に capabilities の更新で選択中のワークスペースが消えることがある（削除や信頼の
  // 取り消し）。選択値と作成可能な集合の整合を、表示用コントロールと送信処理の「両方」に対して取る:
  // そうしないと、コントロールは最初の選択肢にフォールバックして見えるのに、送信は消えた cwd を送ってしまう。
  const effectiveFormWorkspaceCwd = creatableWorkspaces.some(
    (ws) => ws.cwd === formWorkspaceCwd,
  )
    ? formWorkspaceCwd
    : defaultCreateWorkspaceCwd;

  // Retire the no-creatable refusal once a creatable target reappears (a
  // capabilities refresh grants trust or registers a workspace); unrelated
  // form errors are left alone.
  // 作成可能な対象が再び現れたら（capabilities の更新で信頼が付与される、ワークスペースが登録される）、
  // 「作成可能なワークスペースがない」という拒否表示を取り下げる。無関係なフォームエラーはそのまま残す。
  const workspaceUnavailableMessage = t('goals.error.workspaceUnavailable');
  useEffect(() => {
    if (effectiveFormWorkspaceCwd) {
      setFormError((prev) =>
        prev === workspaceUnavailableMessage ? null : prev,
      );
    }
  }, [effectiveFormWorkspaceCwd, workspaceUnavailableMessage]);

  const [now, setNow] = useState(() => Date.now());

  const mountedRef = useRef(true);
  // Monotonic reload id: a slow poll that resolves after a clear's reload must
  // not resurrect the cleared goal. Only the latest reload may apply.
  // 単調増加する再読み込み ID: クリア後の再読み込みより後に解決した遅いポーリングが、クリアした Goal を
  // 復活させてはならない。結果を反映できるのは最新の再読み込みだけ。
  // 【補足】mountedRef はアンマウント後に state を更新しないためのフラグ。
  const reloadSeqRef = useRef(0);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // 【補足】Goal 一覧の再取得。表示モードで 3 通りに分かれる:
  // 1. lockedWorkspace あり: そのワークスペースだけを取得し、各 Goal に workspaceCwd を付与
  // 2. マルチワークスペース: 全操作可能ワークスペースに並行（Promise.all）で問い合わせ、失敗は個別に記録
  // 3. 単一: 修飾なしルートで取得（ワークスペースが 1 件ならその cwd を付与）
  // 最後に setAt（設定時刻）の降順に並べ、最新の reload でなければ結果を捨てる（seq 比較）。
  const reload = useCallback(async () => {
    const seq = ++reloadSeqRef.current;
    try {
      let list: DaemonGoal[];
      let dropped = 0;
      const failures: string[] = [];
      if (lockedWorkspace) {
        const result = await actions.listGoals(lockedWorkspaceId);
        // Tag even without a badge so opening a goal's session restores it
        // in the locked workspace's context, as the scheduled-tasks page does.
        // バッジを出さない場合でもワークスペースを付与し、Goal のセッションを開いたときに固定された
        // ワークスペースのコンテキストで復元されるようにする（スケジュールタスクのページと同様）。
        list = result.goals.map((goal) => ({
          ...goal,
          workspaceCwd: lockedWorkspace.cwd,
        }));
        dropped = result.droppedCount;
      } else if (isMultiWorkspace) {
        // Fan out over every operable workspace and tag each goal with its
        // workspace so cards can badge it. One workspace failing must not
        // blank the whole list — keep the others and name every failing
        // workspace so no project drops out silently.
        // 操作可能なすべてのワークスペースに並行で問い合わせ、カードにバッジを付けられるよう各 Goal に
        // ワークスペースを付与する。1 つのワークスペースの失敗で一覧全体を空にしてはならない — 他は残し、
        // 失敗したワークスペースをすべて名指しして、どのプロジェクトも黙って消えないようにする。
        const results = await Promise.all(
          operableWorkspaces.map(async (ws) => {
            const actionId = workspaceActionId(ws);
            try {
              const result = await actions.listGoals(actionId);
              return {
                goals: result.goals.map((goal) => ({
                  ...goal,
                  workspaceCwd: ws.cwd,
                })),
                droppedCount: result.droppedCount,
              };
            } catch (err) {
              const message = err instanceof Error ? err.message : String(err);
              failures.push(`${workspaceDisplayLabel(ws.cwd)}: ${message}`);
              return { goals: [] as DaemonGoal[], droppedCount: 0 };
            }
          }),
        );
        if (failures.length === operableWorkspaces.length) {
          // A total outage (daemon restart, wedged bridges) must not erase the
          // page for multi-workspace users only — keep the previous list, the
          // same retention the single/locked views get from the outer catch.
          // 全面的な障害（デーモンの再起動、ブリッジの停止）でマルチワークスペース利用者のページだけが消えては
          // ならない — 前の一覧を保持する。単一/固定表示が外側の catch で得ているのと同じ保持の仕方。
          if (!mountedRef.current || seq !== reloadSeqRef.current) return;
          setLoadError(failures.join('; '));
          setGoals((prev) => prev ?? []);
          setDroppedCount(0);
          return;
        }
        list = results.flatMap((result) => result.goals);
        dropped = results.reduce((sum, result) => sum + result.droppedCount, 0);
      } else {
        // The one workspace of a single-project daemon: its goals' sessions
        // are restored there, not in a standalone or Live context. Daemons
        // that advertise no workspace list keep the untagged legacy shape.
        // 単一プロジェクトのデーモンの唯一のワークスペース: その Goal のセッションはスタンドアロンや Live の
        // コンテキストではなくそこで復元される。ワークスペース一覧を公開しないデーモンでは、ワークスペースを
        // 付与しない従来の形のままにする。
        const sole = workspaceList.find((ws) => ws.primary);
        const result = await actions.listGoals();
        list =
          sole && workspaceList.length === 1
            ? result.goals.map((goal) => ({ ...goal, workspaceCwd: sole.cwd }))
            : result.goals;
        dropped = result.droppedCount;
      }
      if (!mountedRef.current || seq !== reloadSeqRef.current) return;
      // Each workspace's listing is newest-first; the merged list re-sorts so
      // the aggregate keeps that order across workspaces.
      // 各ワークスペースの一覧は新しい順。結合した一覧も並べ直し、ワークスペースをまたいでその順序を保つ。
      list.sort((a, b) => b.setAt - a.setAt);
      setGoals(list);
      setDroppedCount(dropped);
      setLoadError(failures.length > 0 ? failures.join('; ') : null);
    } catch (err) {
      if (!mountedRef.current || seq !== reloadSeqRef.current) return;
      setLoadError(err instanceof Error ? err.message : String(err));
      setGoals((prev) => prev ?? []);
      // The count described the previous, partially-probed list. This load
      // reached nothing at all, so keeping it would pin a degraded banner
      // reporting a partial probe that no longer happened.
      // この件数は前回の（一部しか問い合わせられなかった）一覧についてのもの。今回の読み込みは何にも
      // 到達できなかったので、残すと、もはや起きていない部分的な問い合わせを報告する劣化バナーが固定されてしまう。
      setDroppedCount(0);
    }
  }, [
    actions,
    isMultiWorkspace,
    lockedWorkspace,
    lockedWorkspaceId,
    operableWorkspaces,
    workspaceActionId,
    workspaceDisplayLabel,
    workspaceList,
  ]);

  // One self-chaining loop owns both the initial load and the polling: each
  // fetch is scheduled only once the previous one has settled. `GET /goals`
  // probes every live session, and a wedged child holds it for the bridge's
  // ext-method timeout — the same order as this interval — so a fixed
  // setInterval would stack overlapping fan-outs. `withActionTimeout` rejects
  // the wait but does not abort the request, so those would keep running.
  // 初回読み込みとポーリングの両方を 1 つの自己連鎖ループが受け持つ: 各取得は前の取得が完了してから
  // 初めて予約される。`GET /goals` はライブの全セッションに問い合わせ、応答しない子プロセスがあると
  // ブリッジの ext-method タイムアウト（この間隔と同程度）の間それを保持する — そのため固定間隔の
  // setInterval だと、重なり合うファンアウトが積み上がってしまう。`withActionTimeout` は待機を reject するが
  // リクエストを中断（abort）しないので、それらは動き続けてしまう。
  // 【補足】setTimeout の再帰呼び出しで「前回完了 → 待機 → 次回」を実現している。クリーンアップで
  // cancelled を立ててタイマーを解除する。
  useEffect(() => {
    let cancelled = false;
    let timer = 0;
    const run = async () => {
      await reload();
      if (cancelled) return;
      timer = window.setTimeout(() => void run(), RELOAD_INTERVAL_MS);
    };
    void run();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [reload]);

  // Only tick the elapsed column while something is actually elapsing.
  // 実際に時間が経過している（active な Goal がある）間だけ経過時間列を更新する。
  const hasGoals = goals?.some(
    ({ snapshot }) => snapshot.goal?.status === 'active',
  );
  useEffect(() => {
    if (!hasGoals) return;
    const id = window.setInterval(() => setNow(Date.now()), TICK_INTERVAL_MS);
    return () => window.clearInterval(id);
  }, [hasGoals]);

  const resetForm = useCallback(() => {
    setCondition('');
    setEditingGoal(null);
    setFormError(null);
    setShowForm(false);
  }, []);

  // 【補足】セッションの busy 状態を更新する。Set は新しいインスタンスを作って差し替える
  // （React は参照が変わらないと再描画しないため、イミュータブルに更新する）。
  const setSessionBusy = useCallback((sessionId: string, busy: boolean) => {
    const next = new Set(busySessionIdsRef.current);
    if (busy) next.add(sessionId);
    else next.delete(sessionId);
    busySessionIdsRef.current = next;
    if (mountedRef.current) setBusySessionIds(next);
  }, []);

  const openEdit = useCallback((goal: DaemonGoal) => {
    setCondition(goal.snapshot.goal?.objective ?? '');
    setEditingGoal(goal);
    setFormError(null);
    setShowForm(true);
  }, []);

  // 【補足】フォーム送信（作成/編集）。手順:
  // 1. 空文字ならエラー表示。編集対象のセッションが制御中なら何もしない
  // 2. 編集: 最新の一覧から同じセッション・同じ goalId の Goal を探し、無ければ「利用不可」エラー。
  //    あれば buildGoalControlRequest('edit', ...) で controlGoal を呼ぶ
  // 3. 作成: 作成可能なワークスペースが無ければ拒否表示。あれば onCreateGoal を呼ぶ（false なら中断）
  // 4. 成功したら一覧を再取得してフォームを閉じる。失敗したらフォーム内にエラー表示
  //    （ページが閉じていればトーストで通知）
  const handleSubmit = useCallback(async () => {
    const trimmed = condition.trim();
    if (trimmed.length === 0) {
      setFormError(t('goals.error.emptyCondition'));
      return;
    }
    const editingSessionId = editingGoal?.sessionId;
    if (editingSessionId && busySessionIdsRef.current.has(editingSessionId)) {
      return;
    }
    if (editingSessionId) setSessionBusy(editingSessionId, true);
    setSubmitting(true);
    setFormError(null);
    try {
      if (editingGoal) {
        // No fallback to the stale snapshot: a session that has dropped out of
        // the list entirely is exactly the "no longer available" case this
        // branch reports, and resurrecting it would compare the stale goal
        // against itself and send a stale expectedRevision the daemon rejects
        // with a raw conflict error.
        // 古いスナップショットにはフォールバックしない: 一覧から完全に消えたセッションこそ、この分岐が
        // 「もう利用できない」と報告すべきケースだ。それを復活させると、古い Goal を自分自身と比較し、
        // デーモンが生の競合エラーで拒否する古い expectedRevision（楽観的ロック用のリビジョン）を送ってしまう。
        const currentEditingGoal = goals?.find(
          (item) => item.sessionId === editingGoal.sessionId,
        );
        const goal = currentEditingGoal?.snapshot.goal;
        if (
          !currentEditingGoal ||
          !goal ||
          goal.goalId !== editingGoal.snapshot.goal?.goalId
        ) {
          throw new Error(t('goals.error.goalUnavailable'));
        }
        await actions.controlGoal(
          currentEditingGoal.sessionId,
          buildGoalControlRequest('edit', goal, trimmed, {
            emptyObjective: t('goals.error.emptyCondition'),
            goalUnavailable: t('goals.error.goalUnavailable'),
          }),
        );
      } else {
        // No workspace the create path would accept — every registered one
        // is untrusted or remote, including the single-workspace deployment
        // whose trust was revoked. Surface the refusal instead of submitting
        // undefined into a silent no-op. A daemon that advertises NO
        // workspace list keeps the legacy shape: submit undefined and create
        // in the primary.
        // 作成処理が受け付けるワークスペースが無い — 登録済みのものがすべて未信頼またはリモートで、信頼を
        // 取り消された単一ワークスペース構成も含む。undefined を送って黙って何も起きないのではなく、拒否を
        // 表示する。ワークスペース一覧を公開しないデーモンは従来の形のまま: undefined を送り、プライマリに作成する。
        if (workspaceList.length > 0 && !effectiveFormWorkspaceCwd) {
          setFormError(t('goals.error.workspaceUnavailable'));
          return;
        }
        const created = await onCreateGoal(
          trimmed,
          isMultiWorkspace ? effectiveFormWorkspaceCwd : undefined,
        );
        if (!mountedRef.current) return;
        if (created === false) return;
      }
      await reload();
      resetForm();
    } catch (err) {
      if (!mountedRef.current) {
        // The page closed while the prompt was in flight, so the inline form
        // error has nowhere to render. Toast rather than swallow it.
        // プロンプトの送信中にページが閉じられたので、フォーム内のエラーを描画する場所がない。
        // 握りつぶさずトーストで通知する。
        onError(err, t('goals.error.saveFailed'));
        return;
      }
      if (editingGoal) await reload();
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      if (editingSessionId) setSessionBusy(editingSessionId, false);
      if (mountedRef.current) setSubmitting(false);
    }
  }, [
    actions,
    condition,
    editingGoal,
    effectiveFormWorkspaceCwd,
    goals,
    isMultiWorkspace,
    onCreateGoal,
    onError,
    reload,
    resetForm,
    setSessionBusy,
    t,
    workspaceList,
  ]);

  // 【補足】カードの一時停止/再開/クリアボタン。busy 中は二重送信しない。成否にかかわらず一覧を再取得し、
  // 失敗時は onError（トースト）に `goals.error.pauseFailed` などのキーで通知する。
  const control = useCallback(
    async (item: DaemonGoal, action: 'pause' | 'resume' | 'clear') => {
      const goal = item.snapshot.goal;
      if (!goal || busySessionIdsRef.current.has(item.sessionId)) return;
      setSessionBusy(item.sessionId, true);
      try {
        await actions.controlGoal(
          item.sessionId,
          buildGoalControlRequest(action, goal, undefined, {
            emptyObjective: t('goals.error.emptyCondition'),
            goalUnavailable: t('goals.error.goalUnavailable'),
          }),
        );
        await reload();
      } catch (err) {
        await reload();
        onError(err, t(`goals.error.${action}Failed`));
      } finally {
        setSessionBusy(item.sessionId, false);
      }
    },
    [actions, onError, reload, setSessionBusy, t],
  );

  // 【補足】以下の JSX 内にある既存コメント（{/* */} 形式）の訳:
  // - フォームエラー: `role="alert"` にして、拒否が表示された時点で読み上げられるようにする — 目の見える
  //   ユーザーは送信した欄の下に表示されるのが分かるが、これが無いとスクリーンリーダーの利用者には何の合図も
  //   なく、Goal が作成されたと思い込んだままになってしまう。
  // - 読み込みエラー: 同様に、これはページがすでに表示された後に失敗したポーリングで現れるので、画面上の
  //   他の何も変わらず、一覧が古くなったことを示すものが他にない。
  // - 一覧: 明示的なリストのセマンティクス（role="list"）: これらは div であり、本物の <ul> でさえ Safari では
  //   `display: flex` の下で暗黙のロールを失う。これが無いとスクリーンリーダーは「リスト、N 項目」と
  //   読み上げられず、Goal ごとに移動することもできない。
  // 【補足】JSX 属性内の既存コメント（dismissible の箇所）の訳は、そのコメントの直下に記載している。
  return (
    <div className={styles.root}>
      <div className={styles.intro}>{t('goals.subtitle')}</div>

      <div className={styles.toolbar}>
        <div className={styles.count}>
          {goals === null
            ? t('goals.loading')
            : t('goals.count', { count: goals.length })}
        </div>
        <div className={styles.toolbarActions}>
          <button
            type="button"
            className={styles.secondaryButton}
            onClick={() => void reload()}
          >
            {t('goals.refresh')}
          </button>
          <button
            type="button"
            className={styles.primaryButton}
            onClick={() => {
              setCondition('');
              setEditingGoal(null);
              setFormError(null);
              setFormWorkspaceCwd(defaultCreateWorkspaceCwd);
              setShowForm(true);
            }}
          >
            {t('goals.new')}
          </button>
        </div>
      </div>

      {showForm && (
        <DialogShell
          title={t(editingGoal ? 'goals.edit' : 'goals.new')}
          size="md"
          // A submit that outlives its form applies `resetForm()`/`setFormError`
          // to whatever form is open when it settles, so closing mid-flight
          // would dismiss (or misattribute an error to) the next goal's form.
          // フォームより長生きした送信は、完了した時点で開いているフォームに `resetForm()`/`setFormError` を
          // 適用してしまう。そのため送信中に閉じられると、次の Goal のフォームを閉じてしまう（あるいはエラーを
          // 誤って帰属させる）。だから送信中は閉じられないようにする。
          dismissible={!submitting}
          onClose={resetForm}
        >
          <div className={styles.formFields}>
            {isMultiWorkspace && !editingGoal && (
              <label className={styles.field}>
                <span className={styles.fieldLabel}>
                  {t('goals.workspace')}
                </span>
                <select
                  className={styles.select}
                  value={effectiveFormWorkspaceCwd ?? ''}
                  disabled={submitting || creatableWorkspaces.length <= 1}
                  onChange={(e) =>
                    setFormWorkspaceCwd(e.target.value || undefined)
                  }
                >
                  {labeledWorkspaces
                    .filter((ws) =>
                      creatableWorkspaces.some((c) => c.id === ws.id),
                    )
                    .map((ws) => (
                      <option key={ws.id} value={ws.cwd}>
                        {ws.label}
                      </option>
                    ))}
                </select>
                {creatableWorkspaces.length === 0 && (
                  <span
                    className={styles.formError}
                    data-testid="goals-no-creatable"
                  >
                    {workspaceUnavailableMessage}
                  </span>
                )}
              </label>
            )}
            <label className={styles.field}>
              <span className={styles.fieldLabel}>
                {t('goals.objective')}
                <span className={styles.required}>*</span>
              </span>
              <textarea
                className={styles.textarea}
                value={condition}
                rows={4}
                placeholder={t('goals.conditionPlaceholder')}
                onChange={(e) => setCondition(e.target.value)}
              />
            </label>
            <div className={styles.formHint}>{t('goals.newHint')}</div>

            {/* `role="alert"` so the rejection is announced when it appears —
                a sighted user sees it land under the field they just submitted,
                but without this a screen-reader user gets no signal at all and
                is left believing the goal was created. */}
            {formError && (
              <div className={styles.formError} role="alert">
                {formError}
              </div>
            )}

            <div className={styles.formActions}>
              <button
                type="button"
                className={styles.secondaryButton}
                onClick={resetForm}
                disabled={submitting}
              >
                {t('goals.cancel')}
              </button>
              <button
                type="button"
                className={styles.primaryButton}
                onClick={() => void handleSubmit()}
                disabled={submitting}
              >
                {submitting
                  ? t('goals.saving')
                  : t(editingGoal ? 'goals.save' : 'goals.create')}
              </button>
            </div>
          </div>
        </DialogShell>
      )}

      {/* Likewise: this appears on a poll that failed after the page was already
          up, so nothing else on screen changes to hint that the list went
          stale. */}
      {loadError && (
        <div className={styles.loadError} role="alert">
          {loadError}
        </div>
      )}

      {droppedCount > 0 && (
        <div className={styles.degraded} data-testid="goals-dropped">
          {t('goals.dropped', { count: droppedCount })}
        </div>
      )}

      {showSkippedNotice && (
        <div className={styles.degraded} data-testid="goals-skipped">
          {t('goals.workspacesSkipped', { count: skippedWorkspaces.length })}
        </div>
      )}

      {goals !== null &&
        goals.length === 0 &&
        !loadError &&
        !showSkippedNotice && (
          <div className={styles.empty}>{t('goals.empty')}</div>
        )}

      {/* Explicit list semantics: these are divs, and even a real <ul> loses its
          implicit role under `display: flex` in Safari. Without them a screen
          reader cannot announce "list, N items" or navigate goal by goal. */}
      <div className={styles.list} role="list">
        {(goals ?? []).map((item) => {
          const goal = item.snapshot.goal;
          if (!goal) return null;
          const busy = busySessionIds.has(item.sessionId);
          // The reducer rejects `edit` on a completed Goal, and completion does
          // not bump the revision, so the version check passes and the edit
          // dead-ends in an error toast. Gate the affordance the way
          // pause/resume are gated.
          // リデューサーは完了済み Goal への `edit` を拒否するが、完了してもリビジョンは上がらないので、
          // バージョンチェックは通ってしまい、編集はエラートーストで行き止まりになる。一時停止/再開と同じように、
          // 操作ボタン自体を条件付きで出す。
          const canEdit = goal.status !== 'complete';
          const canPause = goal.status === 'active';
          // Shared with `GoalStatusStrip` so the two gates cannot drift apart.
          // `GoalStatusStrip` と共有しているので、2 つの判定条件がずれることはない。
          const canResume = canResumeGoal(goal);
          const tokenLabel = getGoalTokenLabel(goal, t);
          const activeTimeMs = getGoalActiveTimeMs(item.snapshot, now);
          const tone = goalStatusTone(goal.status);
          // Only armed budgets get a bar: an unbounded goal has no ceiling to
          // show progress against. A token budget without a usage figure
          // (older daemon) is skipped too — a bar with no fill would claim
          // zero spend the snapshot cannot actually attest. The row is the
          // single home for an armed budget's figures: the matching footer
          // cell is suppressed below, and the text reuses the same localised
          // templates the footer used so a catalogue change moves both.
          // 設定された（armed）予算だけにバーを出す: 上限の無い Goal には進捗を示す天井がない。使用量の数値が
          // 無いトークン予算（古いデーモン）もスキップする — 塗りの無いバーは、スナップショットが実際には
          // 保証できない「消費ゼロ」を主張してしまう。設定された予算の数値を表示するのはこの行だけ: 対応する
          // フッターのセルは下で抑止し、テキストもフッターが使っていたのと同じローカライズ済みテンプレートを
          // 再利用するので、翻訳カタログの変更は両方に反映される。
          // 【補足】予算が 0 の場合は比率を 1（使い切り）として扱い、0 除算を避ける。
          const budgets: GoalBudgetBar[] = [];
          if (goal.turnBudget !== undefined) {
            budgets.push({
              key: 'turns',
              label: t('goals.budget.turns'),
              valueText: t('goal.turnsOfBudget', {
                count: goal.turnCount,
                budget: goal.turnBudget,
              }),
              ratio: goal.turnBudget > 0 ? goal.turnCount / goal.turnBudget : 1,
            });
          }
          if (goal.tokenBudget !== undefined && goal.tokensUsed !== undefined) {
            budgets.push({
              key: 'tokens',
              label: t('goals.budget.tokens'),
              valueText: t('goal.tokensOfBudget', {
                used: formatContextTokens(goal.tokensUsed),
                budget: formatContextTokens(goal.tokenBudget),
              }),
              ratio:
                goal.tokenBudget > 0 ? goal.tokensUsed / goal.tokenBudget : 1,
            });
          }
          if (goal.activeTimeBudgetMs !== undefined) {
            budgets.push({
              key: 'time',
              label: t('goals.budget.time'),
              // Same helper the strip and the unbudgeted footer cell use, so
              // a change to the active-time wording moves every surface.
              // ストリップや予算なしのフッターセルと同じヘルパーを使うので、稼働時間の文言を変えると
              // すべての表示箇所に反映される。
              valueText: getGoalActiveTimeLabel(goal, activeTimeMs, t),
              ratio:
                goal.activeTimeBudgetMs > 0
                  ? activeTimeMs / goal.activeTimeBudgetMs
                  : 1,
            });
          }
          const hasBudgetBar = (key: GoalBudgetBar['key']) =>
            budgets.some((budget) => budget.key === key);
          // 【補足】以下の JSX 内にある既存コメント（{/* */} 形式）の訳:
          // - ヘッダーのセッションを開くボタン: トランスクリプトこそが Goal の履歴なので、セッションを開くことが
          //   Goal を調べる主要な手段だ — フッターのリンクだけでなく、ヘッダーにも常設の操作を用意する。
          //   これはナビゲーションであって制御ではないので、`busy` で無効化することはない。
          // - フッターの予算セル: 設定された予算の数値は上の進捗行に表示されている。ここで繰り返すと同じ事実を
          //   2 回述べることになる。
          // 【補足】カード構成: ヘッダー（実行中ドット・目的文・操作ボタン）→ 最終判定理由 → 予算バー →
          // フッター（ワークスペース・状態・アクティビティ・ターン/トークン/経過時間・セッションリンク）。
          return (
            <div key={item.sessionId} className={styles.card} role="listitem">
              <div className={styles.cardHeader}>
                <span
                  className={`${styles.statusDot} ${item.snapshot.activity !== 'idle' ? styles.statusDotRunning : ''}`}
                  aria-hidden="true"
                />
                <div className={styles.cardTitle} title={goal.objective}>
                  {goal.objective}
                </div>
                <div className={styles.cardMenu}>
                  {/* The transcript IS the goal's history, so opening the
                      session is the primary way to inspect a goal — give it
                      a constant header affordance, not only the footer link.
                      Navigation, not a control: never gated on `busy`. */}
                  <button
                    type="button"
                    className={`${styles.iconAction} ${styles.sessionAction}`}
                    onClick={() =>
                      onOpenSession(item.sessionId, item.workspaceCwd)
                    }
                    title={t('goals.openSessionHint')}
                    aria-label={`${t('goals.openSessionHint')}: ${item.displayName || item.sessionId}`}
                    data-testid="goal-open-session"
                  >
                    <MessageSquareText size={15} aria-hidden="true" />
                  </button>
                  {canEdit && (
                    <button
                      type="button"
                      className={styles.iconAction}
                      onClick={() => openEdit(item)}
                      disabled={busy}
                      title={t('goal.edit')}
                      aria-label={t('goal.edit')}
                    >
                      <Pencil size={15} aria-hidden="true" />
                    </button>
                  )}
                  {canPause && (
                    <button
                      type="button"
                      className={styles.iconAction}
                      onClick={() => void control(item, 'pause')}
                      disabled={busy}
                      title={t('goal.pause')}
                      aria-label={t('goal.pause')}
                    >
                      <Pause size={15} aria-hidden="true" />
                    </button>
                  )}
                  {canResume && (
                    <button
                      type="button"
                      className={styles.iconAction}
                      onClick={() => void control(item, 'resume')}
                      disabled={busy}
                      title={t('goal.resume')}
                      aria-label={t('goal.resume')}
                    >
                      <Play size={15} aria-hidden="true" />
                    </button>
                  )}
                  <button
                    type="button"
                    className={styles.iconAction}
                    onClick={() => void control(item, 'clear')}
                    disabled={busy}
                    title={t('goals.clear')}
                    aria-label={t('goals.clear')}
                  >
                    <Trash2 size={15} aria-hidden="true" />
                  </button>
                </div>
              </div>

              {goal.lastReason && (
                <div className={styles.cardReason}>
                  <span className={styles.reasonLabel}>
                    {t('goal.lastCheck')}:
                  </span>{' '}
                  {goal.lastReason}
                </div>
              )}

              {budgets.length > 0 && (
                <div className={styles.budgets}>
                  {budgets.map((budget) => {
                    const percent = Math.round(
                      Math.min(1, Math.max(0, budget.ratio)) * 100,
                    );
                    // The progressbar's name is the visible label + figure
                    // themselves (aria-labelledby), not a second copy of them
                    // in aria-label. Ids are per-session so cards never collide.
                    // プログレスバーのアクセシブル名は、表示されているラベルと数値そのもの（aria-labelledby）で、
                    // aria-label にそれらの複製を持たせない。ID はセッションごとなのでカード間で衝突しない。
                    const labelId = `${item.sessionId}-budget-${budget.key}-label`;
                    const valueId = `${item.sessionId}-budget-${budget.key}-value`;
                    return (
                      <div key={budget.key} className={styles.budgetRow}>
                        <span className={styles.budgetLabel} id={labelId}>
                          {budget.label}
                        </span>
                        <div
                          className={styles.budgetTrack}
                          role="progressbar"
                          aria-valuemin={0}
                          aria-valuemax={100}
                          aria-valuenow={percent}
                          aria-labelledby={`${labelId} ${valueId}`}
                          data-testid={`goal-budget-${budget.key}`}
                        >
                          <div
                            className={styles.budgetFill}
                            data-status={tone}
                            style={{ width: `${percent}%` }}
                          />
                        </div>
                        <span className={styles.budgetValue} id={valueId}>
                          {budget.valueText}
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}

              <div className={styles.cardFooter}>
                {isMultiWorkspace && item.workspaceCwd && (
                  <span data-testid="goal-workspace">
                    <WorkspacePill
                      cwd={item.workspaceCwd}
                      label={workspaceDisplayLabel(item.workspaceCwd)}
                    />
                  </span>
                )}
                <span
                  className={styles.statusPill}
                  data-status={tone}
                  data-testid="goal-status"
                >
                  {t(`goal.status.${goal.status}`)}
                </span>
                <span className={styles.meta} data-testid="goal-activity">
                  {t(`goal.activity.${item.snapshot.activity}`)}
                </span>
                {/* An armed budget's figures live in its progress row above;
                    repeating them here would state the same fact twice. */}
                {!hasBudgetBar('turns') && (
                  <span className={styles.meta} data-testid="goal-turns">
                    {goal.turnCount > 0
                      ? t(goal.turnCount === 1 ? 'goal.turn' : 'goal.turns', {
                          count: goal.turnCount,
                        })
                      : t('goals.notYetEvaluated')}
                  </span>
                )}
                {tokenLabel && !hasBudgetBar('tokens') ? (
                  <span className={styles.meta} data-testid="goal-tokens">
                    {tokenLabel}
                  </span>
                ) : null}
                {activeTimeMs > 0 && !hasBudgetBar('time') && (
                  <span className={styles.meta} data-testid="goal-elapsed">
                    {getGoalActiveTimeLabel(goal, activeTimeMs, t)}
                  </span>
                )}
                <button
                  type="button"
                  className={styles.sessionLink}
                  onClick={() =>
                    onOpenSession(item.sessionId, item.workspaceCwd)
                  }
                  title={t('goals.openSessionHint')}
                  // The visible text is just the session's name, which says
                  // nothing about what activating it does. Name the action AND
                  // the target — the target stays in the accessible name so it
                  // still contains the visible label (WCAG 2.5.3).
                  // 表示テキストはセッション名だけで、押すと何が起きるかを何も伝えない。操作と対象の両方を
                  // 名前にする — 対象をアクセシブル名に残すので、名前は表示ラベルを含み続ける（WCAG 2.5.3）。
                  aria-label={`${t('goals.openSessionHint')}: ${item.displayName || item.sessionId}`}
                  data-testid="goal-session-link"
                >
                  <MessageSquareText size={13} aria-hidden="true" />
                  <span className={styles.sessionLinkText}>
                    {item.displayName || item.sessionId}
                  </span>
                  <ArrowUpRight size={12} aria-hidden="true" />
                </button>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
