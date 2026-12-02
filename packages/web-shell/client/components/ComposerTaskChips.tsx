// 【補足】このファイルの役割: 入力欄（composer）の真上に、このセッションで動いている未完了の
// バックグラウンド作業（ワークフロー / バックグラウンドエージェント / 他セッションへのメッセージ /
// シェル / モニター）を種類ごとの「チップ」として並べるコンポーネント（例: 「1 workflow」「2 shells」）。
// - タスク 1 件のチップはクリックで詳細パネルを開閉、複数件のチップは上に一覧を開いて選ばせる。
// - 「?」ボタンでモデルにそのタスクを説明させる（サイド質問 / btw）。
// - 左右キーでチップ間移動、下キー/Esc/文字入力で入力欄へフォーカスを戻すキーボード操作に対応。
// グループ化ロジックは utils/composerTasks.ts の getComposerTaskChipGroups()。
// 呼び出し元: packages/web-shell/client/App.tsx（composerTaskChipsRef 経由で focus() を呼ぶ）。
import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import {
  BotIcon,
  CalendarClockIcon,
  CircleAlertIcon,
  CircleHelpIcon,
  CirclePauseIcon,
  LoaderCircleIcon,
  SquareActivityIcon,
  SquareTerminalIcon,
  WorkflowIcon,
} from 'lucide-react';
import type { DaemonSessionTaskWithWorkflowStatus } from '@qwen-code/sdk/daemon';
import { useI18n } from '../i18n';
import { useSharedNow } from '../hooks/useSharedNow';
import { getShadowAwareActiveElement, isFocusUnclaimed } from '../utils/dom';
import {
  explainDisplayLabel,
  getComposerTaskChipGroups,
  type ComposerChipTask,
  type ComposerTaskChipGroup,
  type ComposerTaskChipKind,
} from '../utils/composerTasks';
import { formatRuntime } from '../utils/formatRuntime';
import styles from './ComposerTaskChips.module.css';

// 【補足】ComposerTaskChipsHandle は forwardRef + useImperativeHandle で親に公開する命令的 API の型。
// 親（App.tsx）は ref.current.focus() で、入力欄から上キーなどでチップ行へフォーカスを移せる。
export interface ComposerTaskChipsHandle {
  /** Focus the first chip; false when there is none to focus. （先頭のチップにフォーカスする。フォーカス先が無ければ false を返す。） */
  focus(): boolean;
}

export interface ComposerTaskChipsProps {
  tasks: readonly ComposerChipTask[];
  /** Whether background agents get a chip (hosts without agent surfaces opt out). （バックグラウンドエージェントのチップを出すか。エージェント表示面を持たないホストは無効にする。） */
  includeAgents: boolean;
  /** Select a task; direct single-chip activation also allows collapsing it. （タスクを選択する。単独タスクのチップを直接押した場合は toggle=true で、開いている詳細を閉じることもできる。） */
  onSelectTask: (task: ComposerChipTask, toggle?: boolean) => void;
  /** Whether a single-task chip's target panel or dialog is currently open. （単独タスクのチップが指すパネル/ダイアログが現在開いているか。aria-expanded に使う。） */
  isTaskOpen?: (task: ComposerChipTask) => boolean;
  /** Ask the model to explain the task as a side question, without opening it. （タスクを開かずに、サイド質問としてモデルにそのタスクを説明させる。） */
  onExplainTask?: (task: DaemonSessionTaskWithWorkflowStatus) => void;
  /** Hand focus back to the composer, optionally with a typed character. （入力欄へフォーカスを返す。チップ上で打たれた文字があればそれも渡す。） */
  onReturnToInput?: (text?: string) => void;
  /** Count of active in-memory session-scoped cron jobs and pending wakeups. （メモリ上で有効なセッション単位の cron ジョブと、待機中のウェイクアップの件数。） */
  activeScheduledCount?: number;
  /** Opens the environment panel's scheduled-tasks section. （環境パネルの「スケジュール済みタスク」セクションを開く。） */
  onOpenScheduledTasks?: () => void;
}

// 【補足】チップ種類ごとの i18n キー（[単数形, 複数形]）。Record<K, V> は K の全メンバーを
// キーとして必須にする型なので、新しい種類を追加するとここで型エラーになり追加漏れを防げる。
const LABEL_KEYS: Record<ComposerTaskChipKind, [string, string]> = {
  workflow: ['tasks.pill.workflow', 'tasks.pill.workflows'],
  agent: ['tasks.pill.agent', 'tasks.pill.agents'],
  session: ['tasks.pill.session', 'tasks.pill.sessions'],
  shell: ['tasks.pill.shell', 'tasks.pill.shells'],
  monitor: ['tasks.pill.monitor', 'tasks.pill.monitors'],
};

// 【補足】種類ごとのアイコン。'session'（他セッションへ送ったメッセージ）はアイコンなし。
// switch がユニオン型の全ケースを網羅しているので、TypeScript は戻り値漏れを指摘しない。
function kindIcon(kind: ComposerTaskChipKind): ReactNode | undefined {
  switch (kind) {
    case 'workflow':
      return <WorkflowIcon aria-hidden="true" />;
    case 'agent':
      return <BotIcon aria-hidden="true" />;
    case 'session':
      return undefined;
    case 'shell':
      return <SquareTerminalIcon aria-hidden="true" />;
    case 'monitor':
      return <SquareActivityIcon aria-hidden="true" />;
  }
}

// 【補足】タスクの表示ラベル。task.kind で分岐すると TypeScript がユニオン型を絞り込む
// （判別可能なユニオン / discriminated union）ので、shell なら command、monitor なら description に
// 型安全にアクセスできる。
function taskLabel(task: ComposerChipTask): string {
  switch (task.kind) {
    case 'shell':
      return task.command;
    case 'monitor':
      return task.description;
    case 'agent':
    case 'session':
    case 'workflow':
      return task.label;
  }
}

/**
 * The session's own background task, which the model can explain; a message
 * sent to another session is not one of them.
 *
 * 日本語
 * このセッション自身のバックグラウンドタスク（モデルが説明できるもの）かを判定する。
 * 他のセッションへ送ったメッセージ（kind === 'session'）は対象外。
 * 【補足】戻り値型 `task is DaemonSessionTaskWithWorkflowStatus` は型ガード。true を返した分岐内では
 * task がその型に絞り込まれる（Java の instanceof 後のキャストを自動でやってくれるイメージ）。
 */
function isChildTask(
  task: ComposerChipTask,
): task is DaemonSessionTaskWithWorkflowStatus {
  return task.kind !== 'session';
}

/** A session the message went to is waiting on a permission or a question. （メッセージの送り先セッションが、権限確認や質問への回答待ちで止まっているか。） */
function isWaiting(task: ComposerChipTask): boolean {
  return task.kind === 'session' && task.waitingForInput === true;
}

// 【補足】実行中（running）または一時停止処理中（pausing）なら「時計が進んでいる」とみなす。
function isMoving(task: ComposerChipTask): boolean {
  return task.status === 'running' || task.status === 'pausing';
}

function TaskElapsed({ task, now }: { task: ComposerChipTask; now: number }) {
  // A paused task's clock stopped; the snapshot's runtime is the honest number.
  // 一時停止したタスクは時計が止まっているので、スナップショットの runtime が正しい値になる。
  // 【補足】動いているタスクは「現在時刻 − 開始時刻」と runtimeMs の大きい方を使い、
  // スナップショット更新を待たずに経過時間を毎秒進める（now は useSharedNow の共有タイマー）。
  const ms = isMoving(task)
    ? Math.max(task.runtimeMs, now - task.startTime)
    : task.runtimeMs;
  return <span className={styles.elapsed}>{formatRuntime(ms)}</span>;
}

/**
 * Chips above the composer for this session's unfinished background work —
 * one per kind ("1 workflow", "2 shells"). A chip that stands for a single
 * task toggles its detail; one that stands for several opens a list above the
 * row to pick from and collapses that list on repeat activation. Finished
 * tasks have no chip, so the row clears itself.
 *
 * 日本語
 * このセッションの未完了バックグラウンド作業を表すチップを、入力欄の上に種類ごと 1 つずつ並べる
 * （「1 workflow」「2 shells」など）。タスク 1 件を表すチップは詳細の表示を切り替え、複数件を表す
 * チップは行の上に選択用の一覧を開き、もう一度押すとその一覧を閉じる。完了したタスクはチップを
 * 持たないので、すべて終わると行は自然に消える。
 * 【補足】forwardRef<Handle, Props> は、関数コンポーネントで親からの ref を受け取るための React API。
 * React 18 互換のため（AGENTS.md の Web Shell 方針）、ref を props ではなく第 2 引数で受け取る。
 */
export const ComposerTaskChips = forwardRef<
  ComposerTaskChipsHandle,
  ComposerTaskChipsProps
>(function ComposerTaskChips(
  {
    tasks,
    includeAgents,
    onSelectTask,
    isTaskOpen,
    onExplainTask,
    onReturnToInput,
    activeScheduledCount = 0,
    onOpenScheduledTasks,
  },
  ref,
) {
  const { t } = useI18n();
  // 【補足】タスク配列を種類ごとのグループに変換する。useMemo で tasks / includeAgents が変わった時だけ再計算。
  const groups = useMemo(
    () => getComposerTaskChipGroups(tasks, { includeAgents }),
    [includeAgents, tasks],
  );
  // 【補足】openKind: 一覧（ポップアップ）を開いている種類。null なら閉じている。
  // openGroup: 実際に一覧を出すグループ。タスクが 2 件以上ある場合だけ一覧になる。
  const [openKind, setOpenKind] = useState<ComposerTaskChipKind | null>(null);
  const openGroup: ComposerTaskChipGroup | undefined = groups.find(
    (group) => group.kind === openKind && group.tasks.length > 1,
  );
  const showScheduledChip =
    activeScheduledCount > 0 && Boolean(onOpenScheduledTasks);
  // 【補足】各種 ref の役割:
  // - chipRefs: 種類（または 'scheduled'）→ チップの <button> 要素。フォーカス移動に使う。
  // - focusedElementRef: 行内で最後にフォーカスされた要素とそのルート（document / shadow root）。
  //   その要素がアンマウントされた時にフォーカスを取り戻すために覚えておく。
  // - pointerDownInsideRef: 行の内側で押下が始まったか（blur で一覧を閉じるかの判定に使う）。
  const rootRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const chipRefs = useRef(new Map<string, HTMLButtonElement>());
  const focusedElementRef = useRef<{ element: HTMLElement; root: Node } | null>(
    null,
  );
  const pointerDownInsideRef = useRef(false);
  // 【補足】一覧が開いている間だけ、1 秒ごとに更新される共有の現在時刻を購読する（経過時間表示用）。
  const now = useSharedNow(Boolean(openGroup));

  // 【補足】親から呼べる focus() を公開する。先頭グループのチップ、無ければスケジュールチップへ。
  useImperativeHandle(
    ref,
    () => ({
      focus() {
        const kind =
          groups[0]?.kind ?? (showScheduledChip ? 'scheduled' : undefined);
        const chip = kind ? chipRefs.current.get(kind) : undefined;
        if (!chip) return false;
        chip.focus({ preventScroll: true });
        return true;
      },
    }),
    [groups, showScheduledChip],
  );

  // A list whose group shrank to one task (or vanished) closes for good,
  // rather than popping back open if the group grows again.
  // グループが 1 件に減った（または消えた）一覧は完全に閉じる。後でグループが再び増えても
  // 勝手に開き直らないようにする。
  useEffect(() => {
    if (openKind && !openGroup) setOpenKind(null);
  }, [openGroup, openKind]);

  // 【補足】一覧を開いたら、その先頭ボタンへフォーカスを移す（キーボード操作のため）。
  useEffect(() => {
    if (openKind) {
      listRef.current?.querySelector('button')?.focus({ preventScroll: true });
    }
  }, [openKind]);

  // 【補足】フォーカスしていた要素が DOM から外れた（isConnected=false）場合のフォーカス回復処理。
  // useLayoutEffect は描画前に同期実行されるので、フォーカスが body に落ちた状態が画面に出ない。
  // 他の要素がすでにフォーカスを取っている場合（isFocusUnclaimed が false）は何もしない。
  useLayoutEffect(() => {
    const focused = focusedElementRef.current;
    if (!focused || focused.element.isConnected) return;
    focusedElementRef.current = null;
    if (!isFocusUnclaimed(focused.root)) return;
    // A chip "?" unmounts when its group grows; reclaim focus to the owning
    // group's chip, not to whichever group happens to sort first — and not
    // to a different group whose list happens to be open. Row "?" buttons
    // carry no kind attribute, so openKind stays as their fallback.
    // チップの「?」はグループが増えるとアンマウントされる。その場合は、たまたま先頭に並ぶグループや、
    // たまたま一覧が開いている別グループではなく、その「?」を所有していたグループのチップへ
    // フォーカスを戻す。一覧の行にある「?」ボタンは kind 属性を持たないので、openKind がその代替になる。
    // 【補足】候補の優先順: 所有グループのチップ → 開いている一覧のチップ → 先頭グループ →
    // スケジュールチップ。どれも無ければ入力欄へ戻す。
    const focusedKind =
      focused.element.getAttribute('data-explain-kind') ??
      focused.element.getAttribute('data-kind');
    const chip =
      (focusedKind &&
        chipRefs.current.get(focusedKind as ComposerTaskChipKind)) ||
      (openKind && chipRefs.current.get(openKind)) ||
      chipRefs.current.get(groups[0]?.kind) ||
      (showScheduledChip ? chipRefs.current.get('scheduled') : undefined);
    if (chip) chip.focus({ preventScroll: true });
    else onReturnToInput?.();
  }, [groups, openKind, onReturnToInput, showScheduledChip]);

  const listOpen = Boolean(openGroup);

  // The list closes on a click anywhere outside the chip row.
  // チップ行の外側をクリックしたら一覧を閉じる。
  // 【補足】一覧が開いている間だけ document / window にリスナーを登録し、クリーンアップ関数で外す。
  // - composedPath() を使うのは Shadow DOM（ポータルモード）内のクリックも正しく判定するため。
  // - pointerup/pointercancel はキャプチャフェーズ（第 3 引数 true）で拾い、行内で押したのに
  //   フォーカスが行外へ移った場合も閉じる。
  // - ウィンドウ自体がフォーカスを失った（blur）時も閉じる。
  useEffect(() => {
    if (!listOpen) return;
    const closeOnOutsidePointerDown = (event: PointerEvent) => {
      if (rootRef.current && event.composedPath().includes(rootRef.current)) {
        return;
      }
      pointerDownInsideRef.current = false;
      focusedElementRef.current = null;
      setOpenKind(null);
    };
    const clearInsidePointerDown = () => {
      if (!pointerDownInsideRef.current) return;
      pointerDownInsideRef.current = false;
      const activeElement =
        getShadowAwareActiveElement(rootRef.current) ?? document.activeElement;
      if (rootRef.current?.contains(activeElement)) return;
      focusedElementRef.current = null;
      setOpenKind(null);
    };
    const closeOnWindowBlur = () => {
      pointerDownInsideRef.current = false;
      focusedElementRef.current = null;
      setOpenKind(null);
    };
    document.addEventListener('pointerdown', closeOnOutsidePointerDown);
    document.addEventListener('pointerup', clearInsidePointerDown, true);
    document.addEventListener('pointercancel', clearInsidePointerDown, true);
    window.addEventListener('blur', closeOnWindowBlur);
    return () => {
      pointerDownInsideRef.current = false;
      document.removeEventListener('pointerdown', closeOnOutsidePointerDown);
      document.removeEventListener('pointerup', clearInsidePointerDown, true);
      document.removeEventListener(
        'pointercancel',
        clearInsidePointerDown,
        true,
      );
      window.removeEventListener('blur', closeOnWindowBlur);
    };
  }, [listOpen]);

  // 【補足】表示するチップが 1 つも無ければ行ごと描画しない（フックはすべてこれより上で呼ぶ必要がある）。
  if (groups.length === 0 && !showScheduledChip) return null;

  // 【補足】タスク選択: 先にチップへフォーカスを戻して一覧を閉じ、親の onSelectTask へ委譲する。
  const selectTask = (task: ComposerChipTask, toggle = false) => {
    chipRefs.current.get(task.kind)?.focus({ preventScroll: true });
    setOpenKind(null);
    if (toggle) {
      onSelectTask(task, true);
    } else {
      onSelectTask(task);
    }
  };

  // 【補足】一覧内のボタンで Esc → 一覧を閉じて所有チップへフォーカスを戻す。
  // stopPropagation は、上位（ダイアログや入力欄）の Esc ハンドラが二重に反応しないようにするため。
  const handleListKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    setOpenKind(null);
    if (openGroup) {
      chipRefs.current.get(openGroup.kind)?.focus({ preventScroll: true });
    }
  };

  // 【補足】「?」（説明して）ボタンを生成するヘルパー。チップ横と一覧の各行の両方で使う。
  // explainKind はチップ横の場合だけ渡され、data-explain-kind 属性としてフォーカス回復に使われる。
  const explainButton = (
    task: DaemonSessionTaskWithWorkflowStatus,
    className: string,
    onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void,
    explainKind?: ComposerTaskChipKind,
  ) => (
    <button
      type="button"
      className={className}
      aria-label={t('tasks.explain.aria', {
        label: explainDisplayLabel(taskLabel(task)),
      })}
      title={t('tasks.explain.tooltip')}
      data-testid="composer-task-explain"
      data-explain-kind={explainKind}
      onClick={() => onExplainTask?.(task)}
      onKeyDown={onKeyDown}
    >
      <CircleHelpIcon aria-hidden="true" />
    </button>
  );

  // 【補足】チップ押下時の動作: 1 件なら直接選択（トグル）、同じ種類の一覧が開いていれば閉じる、
  // それ以外はその種類の一覧を開く。
  const activateChip = (group: ComposerTaskChipGroup) => {
    if (group.tasks.length === 1) {
      selectTask(group.tasks[0], true);
      return;
    }
    if (openKind === group.kind) {
      setOpenKind(null);
      chipRefs.current.get(group.kind)?.focus({ preventScroll: true });
      return;
    }
    setOpenKind(group.kind);
  };

  // 【補足】index 番目のチップへフォーカス。(index + length) % length で両端を循環させる
  // （左端で左キー → 右端へ）。スケジュールチップは末尾に並ぶ。
  const focusChipAt = (index: number) => {
    const kinds: (ComposerTaskChipKind | 'scheduled')[] = groups.map(
      (group) => group.kind,
    );
    if (showScheduledChip) kinds.push('scheduled');
    if (kinds.length === 0) return;
    const kind = kinds[(index + kinds.length) % kinds.length];
    chipRefs.current.get(kind)?.focus({ preventScroll: true });
  };

  // 【補足】チップ上のキー操作:
  // 1. 左右キー → 隣のチップへ移動
  // 2. 一覧が開いていて Esc → 一覧だけ閉じる
  // 3. 下キー / Esc → 入力欄へ戻る
  // 4. 修飾キーなしの印字可能文字（スペース以外）→ 入力欄へ戻り、その文字を入力として渡す
  const handleChipKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) => {
    if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
      event.preventDefault();
      focusChipAt(index + (event.key === 'ArrowRight' ? 1 : -1));
      return;
    }
    if (event.key === 'Escape' && openGroup) {
      event.preventDefault();
      event.stopPropagation();
      setOpenKind(null);
      return;
    }
    // The chips sit right above the composer: Down (or Esc) drops back into it.
    // チップは入力欄のすぐ上にあるので、下キー（または Esc）で入力欄に戻る。
    if (event.key === 'ArrowDown' || event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      setOpenKind(null);
      onReturnToInput?.();
      return;
    }
    if (
      event.key.length === 1 &&
      event.key !== ' ' &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey
    ) {
      event.preventDefault();
      event.stopPropagation();
      setOpenKind(null);
      onReturnToInput?.(event.key);
    }
  };

  // The chip "?" sits after its chip, so the chip's index arithmetic would
  // step ArrowLeft past the owning chip; left goes back to that chip instead.
  // チップの「?」は所有チップの後ろにあるため、チップの index 計算をそのまま使うと左キーで
  // 所有チップを飛び越してしまう。そこで左キーは所有チップへ戻すようにする。
  const handleChipExplainKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    kind: ComposerTaskChipKind,
    index: number,
  ) => {
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      chipRefs.current.get(kind)?.focus({ preventScroll: true });
      return;
    }
    handleChipKeyDown(event, index);
  };

  // 【補足】グループのラベル。入力待ちのセッションがあれば「N 件が入力待ち」を優先表示し、
  // そうでなければ単数/複数形を件数で切り替える。
  const groupLabel = (group: ComposerTaskChipGroup) => {
    const waiting = group.tasks.filter(isWaiting).length;
    if (waiting > 0) return t('tasks.pill.sessionWaiting', { count: waiting });
    const [singular, plural] = LABEL_KEYS[group.kind];
    return t(group.tasks.length === 1 ? singular : plural, {
      count: group.tasks.length,
    });
  };

  // 【補足】ルート要素のイベント処理:
  // - onPointerDown: 一覧が開いている時に「行の内側で押下が始まった」ことを記録する。
  // - onMouseDown の preventDefault: 一覧表示中にチップ等をクリックしてもフォーカス移動
  //   （= blur による一覧クローズ）を起こさないようにする。
  // - onFocus: 最後にフォーカスされた要素とルートノードを記録（フォーカス回復用）。
  // - onBlur: フォーカスが行の外へ出たら一覧を閉じる。ただし行内での押下中（relatedTarget なし）や
  //   行内の別要素への移動では閉じない。
  // 描画内容: 一覧が開いていれば上に一覧（role="group"）、その下にチップ行（role="toolbar"）。
  // 各チップの状態アイコンは 入力待ち → 警告、動作中 → 回転スピナー、それ以外 → 一時停止。
  // 複数件チップは aria-expanded / aria-haspopup で一覧の開閉状態を支援技術へ伝える。
  return (
    <div
      ref={rootRef}
      className={styles.root}
      data-web-shell-composer-task-chips=""
      data-testid="composer-task-chips"
      onPointerDown={() => {
        if (openGroup) pointerDownInsideRef.current = true;
      }}
      onMouseDown={(event) => {
        if (openGroup) event.preventDefault();
      }}
      onFocus={(event) => {
        focusedElementRef.current = {
          element: event.target,
          root: event.target.getRootNode(),
        };
      }}
      onBlur={(event) => {
        if (
          (pointerDownInsideRef.current &&
            !(event.relatedTarget instanceof Node)) ||
          (event.relatedTarget instanceof Node &&
            event.currentTarget.contains(event.relatedTarget))
        ) {
          return;
        }
        focusedElementRef.current = null;
        setOpenKind(null);
      }}
    >
      {openGroup && (
        <div
          ref={listRef}
          className={styles.list}
          role="group"
          aria-label={groupLabel(openGroup)}
          data-testid="composer-task-list"
        >
          <div className={styles.listTitle}>{groupLabel(openGroup)}</div>
          {openGroup.tasks.map((task) => (
            <div
              key={task.id}
              className={styles.listRow}
              data-testid="composer-task-row"
            >
              <button
                type="button"
                className={styles.listRowMain}
                data-testid="composer-task-open"
                onClick={() => selectTask(task)}
                onKeyDown={handleListKeyDown}
              >
                {kindIcon(openGroup.kind) && (
                  <span className={styles.rowIcon}>
                    {kindIcon(openGroup.kind)}
                  </span>
                )}
                <span className={styles.rowLabel} title={taskLabel(task)}>
                  {taskLabel(task)}
                </span>
                {isWaiting(task) ? (
                  <span className={styles.waitingTag}>
                    {t('tasks.waitingForInput')}
                  </span>
                ) : (
                  <TaskElapsed task={task} now={now} />
                )}
              </button>
              {onExplainTask &&
                isChildTask(task) &&
                explainButton(
                  task,
                  `${styles.explainButton} ${styles.rowExplain}`,
                  handleListKeyDown,
                )}
            </div>
          ))}
        </div>
      )}
      <div
        className={styles.chips}
        role="toolbar"
        aria-label={t('tasks.title')}
      >
        {groups.map((group, index) => {
          const moving = group.tasks.some(isMoving);
          const waiting = group.tasks.some(isWaiting);
          const multiple = group.tasks.length > 1;
          const chip = (
            <button
              ref={(node) => {
                if (node) chipRefs.current.set(group.kind, node);
                else chipRefs.current.delete(group.kind);
              }}
              type="button"
              className={styles.chip}
              data-kind={group.kind}
              data-waiting={waiting ? '' : undefined}
              aria-expanded={
                multiple
                  ? openGroup === group
                  : isTaskOpen
                    ? isTaskOpen(group.tasks[0])
                    : undefined
              }
              aria-haspopup={multiple ? 'true' : undefined}
              title={
                multiple ? undefined : taskLabel(group.tasks[0]) || undefined
              }
              onMouseDown={(event) => {
                if (openGroup) event.preventDefault();
              }}
              onClick={() => activateChip(group)}
              onKeyDown={(event) => handleChipKeyDown(event, index)}
            >
              <span className={styles.state} aria-hidden="true">
                {waiting ? (
                  <CircleAlertIcon />
                ) : moving ? (
                  <LoaderCircleIcon className={styles.spinning} />
                ) : (
                  <CirclePauseIcon />
                )}
              </span>
              <span className={styles.chipLabel}>{groupLabel(group)}</span>
            </button>
          );
          // The wrapper is unconditional so the chip node keeps its identity
          // when a group crosses the 1↔2 task boundary; remounting it would
          // drop keyboard focus onto another chip.
          // ラッパー要素は常に描画する。これにより、グループのタスク数が 1↔2 をまたいでも
          // チップの DOM ノードが同一性を保つ。作り直す（再マウントする）と、キーボードフォーカスが
          // 別のチップに落ちてしまう。
          return (
            <span key={group.kind} className={styles.chipWrap}>
              {chip}
              {!multiple &&
                onExplainTask &&
                isChildTask(group.tasks[0]) &&
                explainButton(
                  group.tasks[0],
                  `${styles.explainButton} ${styles.chipExplain}`,
                  (event) => handleChipExplainKeyDown(event, group.kind, index),
                  group.kind,
                )}
            </span>
          );
        })}
        {showScheduledChip && (
          <span className={styles.chipWrap}>
            <button
              ref={(node) => {
                if (node) chipRefs.current.set('scheduled', node);
                else chipRefs.current.delete('scheduled');
              }}
              type="button"
              className={styles.chip}
              data-kind="scheduled"
              data-testid="composer-scheduled-chip"
              onKeyDown={(event) => handleChipKeyDown(event, groups.length)}
              onClick={onOpenScheduledTasks}
              disabled={!onOpenScheduledTasks}
            >
              <span className={styles.state} aria-hidden="true">
                <CalendarClockIcon />
              </span>
              <span className={styles.chipLabel}>
                {t('tasks.pill.scheduled', { count: activeScheduledCount })}
              </span>
            </button>
          </span>
        )}
      </div>
    </div>
  );
});
