import {
  BotIcon,
  CircleCheckIcon,
  CirclePauseIcon,
  CircleStopIcon,
  CircleXIcon,
  LoaderCircleIcon,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { useI18n } from '../../i18n';
import { formatDuration } from '../messages/StatsMessage';
import type { EnvironmentAgentTask } from '../panels/EnvironmentPanel';
import { Skeleton } from '../ui/skeleton';
import styles from './AgentWorkflow.module.css';

// 【補足】このファイルの役割: セッション内のサブエージェント（子エージェント）タスクを、
// メインエージェントを根とする木構造の「ワークフロー図」として描画するコンポーネント。
// 各タスクはノード（ボタン）として絶対配置され、親子関係は SVG のベジェ曲線で結ばれる。
// 主な呼び出し元: artifacts/ArtifactPanel.tsx（activeTab.kind === 'workflow' かつ sessionId があるタブ）。
// タスクの型 EnvironmentAgentTask は panels/EnvironmentPanel.tsx で定義
// （デーモンの DaemonSessionAgentTaskStatus に color / lineageState を足したもの）。

// 【補足】レイアウト用の定数（単位は px）。ノードの大きさ・ノード間の横/縦の間隔・キャンバスの余白。
// MAIN_ID はメインエージェント用の擬似ノード ID（実タスクの ID と衝突しないよう __ で囲んでいる）。
const NODE_WIDTH = 184;
const NODE_HEIGHT = 68;
const HORIZONTAL_GAP = 32;
const VERTICAL_GAP = 72;
const PADDING = 32;
const MAIN_ID = '__main__';

interface Position {
  x: number;
  y: number;
}

function positionStyle(position: Position | undefined) {
  return position ? { left: position.x, top: position.y } : undefined;
}

// 【補足】タスク一覧から各ノードの座標とキャンバス全体の幅・高さを計算する（簡易な木のレイアウト）。
// 手順:
//   1. parentAgentId で親子関係のマップ children を作る。親が一覧に無いタスクはメイン（MAIN_ID）の子とする。
//   2. measure(): 部分木の幅を再帰的に計算しメモ化する（子の幅の合計 + 間隔。最小でもノード 1 個分）。
//      measuring は再帰中のノードを記録し、親子関係に循環があっても無限再帰しないようにするガード。
//   3. place(): 深さ優先で座標を決める。ノードは自分の部分木の幅の中央に置き、y は深さで決まる。
//      visited により同じノードを二度配置しない（循環対策）。
//   4. メインから辿れなかったタスク（循環の一部など）は、メインの右側に深さ 1 の独立した根として並べる。
//   5. 全ノードの右端・下端に余白を足した値をキャンバスの大きさとする（最小 360×220）。
function layoutTasks(tasks: readonly EnvironmentAgentTask[]) {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const children = new Map<string, EnvironmentAgentTask[]>();
  for (const task of tasks) {
    const parentId =
      task.parentAgentId && byId.has(task.parentAgentId)
        ? task.parentAgentId
        : MAIN_ID;
    const siblings = children.get(parentId) ?? [];
    siblings.push(task);
    children.set(parentId, siblings);
  }

  const widths = new Map<string, number>();
  const measuring = new Set<string>();
  const measure = (id: string): number => {
    const measured = widths.get(id);
    if (measured !== undefined) return measured;
    if (measuring.has(id)) return NODE_WIDTH;
    measuring.add(id);
    const descendants = children.get(id) ?? [];
    const width = Math.max(
      NODE_WIDTH,
      descendants.reduce((sum, child) => sum + measure(child.id), 0) +
        Math.max(0, descendants.length - 1) * HORIZONTAL_GAP,
    );
    measuring.delete(id);
    widths.set(id, width);
    return width;
  };

  const positions = new Map<string, Position>();
  const visited = new Set<string>();
  const place = (id: string, left: number, depth: number) => {
    if (visited.has(id)) return;
    visited.add(id);
    const width = measure(id);
    positions.set(id, {
      x: left + (width - NODE_WIDTH) / 2,
      y: PADDING + depth * (NODE_HEIGHT + VERTICAL_GAP),
    });
    let childLeft = left;
    for (const child of children.get(id) ?? []) {
      place(child.id, childLeft, depth + 1);
      childLeft += measure(child.id) + HORIZONTAL_GAP;
    }
  };

  place(MAIN_ID, PADDING, 0);
  let nextRootLeft = PADDING + measure(MAIN_ID) + HORIZONTAL_GAP;
  for (const task of tasks) {
    if (visited.has(task.id)) continue;
    place(task.id, nextRootLeft, 1);
    nextRootLeft += measure(task.id) + HORIZONTAL_GAP;
  }

  return {
    positions,
    width: Math.max(
      360,
      ...Array.from(positions.values(), ({ x }) => x + NODE_WIDTH + PADDING),
    ),
    height: Math.max(
      220,
      ...Array.from(positions.values(), ({ y }) => y + NODE_HEIGHT + PADDING),
    ),
  };
}

// 【補足】ノードに表示するエージェント名を決める。
// fork 型サブエージェントはラベル先頭の "fork:" を取り除く。名前が空、または汎用的な "agent" の場合は、
// unnamed コールバック（i18n の「名前なしエージェント N」）で 1 始まりの連番名を付ける。
function displayName(
  task: EnvironmentAgentTask,
  index: number,
  unnamed: (index: number) => string,
) {
  const name = (
    task.subagentType?.toLowerCase() === 'fork'
      ? task.label.replace(/^fork:\s*/i, '')
      : task.label
  ).trim();
  return name && name.toLowerCase() !== 'agent' ? name : unnamed(index + 1);
}

// 【補足】ノードに表示する経過時間（ミリ秒）を計算する。
//   - 実行中: 開始時刻が分かれば「現在時刻 - 開始時刻」と runtimeMs の大きい方（表示が逆戻りしないように）。
//   - 終了済み: endTime があれば「終了 - 開始」、その差が 0 なら（|| により）runtimeMs にフォールバックする。
function taskDuration(task: EnvironmentAgentTask, now: number) {
  if (task.status === 'running') {
    return task.startTime > 0
      ? Math.max(task.runtimeMs, now - task.startTime)
      : task.runtimeMs;
  }
  return task.endTime === undefined
    ? task.runtimeMs
    : Math.max(0, task.endTime - task.startTime) || task.runtimeMs;
}

// 【補足】ワークフロー図コンポーネント本体。
// props: tasks（表示するサブエージェントタスク）、loading（読み込み中ならスケルトン表示）、
// error（エラーメッセージ）、onOpenAgent（ノードクリック時に詳細を開くコールバック。無ければノードは無効化）。
export function AgentWorkflow({
  tasks,
  loading = false,
  error,
  onOpenAgent,
}: {
  tasks: readonly EnvironmentAgentTask[];
  loading?: boolean;
  error?: string;
  onOpenAgent?: (task: EnvironmentAgentTask) => void;
}) {
  const { t } = useI18n();
  const layout = useMemo(() => layoutTasks(tasks), [tasks]);
  const hasRunningTask = tasks.some((task) => task.status === 'running');
  // 【補足】useState に関数 Date.now を渡すと「遅延初期化」となり、初回レンダー時だけ呼ばれて現在時刻が初期値になる。
  const [now, setNow] = useState(Date.now);

  // 【補足】実行中タスクがある間だけ 1 秒ごとに now を更新し、経過時間の表示を進める。
  // useEffect の戻り値（クリーンアップ関数）でタイマーを止めるので、実行中タスクが無くなるか
  // アンマウントされると setInterval が解除される。1_000 は数値区切り文字（1000 と同じ）。
  useEffect(() => {
    if (!hasRunningTask) return undefined;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [hasRunningTask]);

  if (loading) {
    return (
      <div
        className={styles.loading}
        role="status"
        aria-label={t('common.loading')}
      >
        <Skeleton className="h-[68px] w-[184px] rounded-xl" />
        <Skeleton className="h-[68px] w-[184px] rounded-xl" />
      </div>
    );
  }
  if (error) {
    return <div className={styles.empty}>{error}</div>;
  }
  if (tasks.length === 0) {
    return <div className={styles.empty}>{t('workflow.empty')}</div>;
  }

  // 【補足】描画構造: キャンバス（絶対配置の基準）上に、
  //   1. 辺を描く SVG（各タスクについて親ノードの下端中央 → 自ノードの上端中央を 3 次ベジェ曲線 "C" で結ぶ。
  //      親が見つからなければメインノードから引く。実行中タスクの辺は styles.edgeRunning で強調）
  //   2. メインエージェントのノード（クリック不可の div）
  //   3. 各タスクのノード（button。状態アイコン・状態ラベル・経過時間を表示）
  // を重ねる。layout.positions.get(...)! の `!` は「undefined ではない」と型チェッカーに伝える非 null 表明。
  return (
    <div className={styles.viewport} data-testid="agent-workflow">
      <div
        className={styles.canvas}
        style={{ width: layout.width, height: layout.height }}
      >
        <svg
          className={styles.edges}
          data-testid="agent-workflow-edges"
          width={layout.width}
          height={layout.height}
          aria-hidden="true"
        >
          {tasks.map((task) => {
            const source =
              layout.positions.get(task.parentAgentId ?? '') ??
              layout.positions.get(MAIN_ID)!;
            const target = layout.positions.get(task.id)!;
            const startX = source.x + NODE_WIDTH / 2;
            const startY = source.y + NODE_HEIGHT;
            const endX = target.x + NODE_WIDTH / 2;
            const endY = target.y;
            const middleY = (startY + endY) / 2;
            return (
              <path
                key={task.id}
                className={task.status === 'running' ? styles.edgeRunning : ''}
                d={`M ${startX} ${startY} C ${startX} ${middleY}, ${endX} ${middleY}, ${endX} ${endY}`}
              />
            );
          })}
        </svg>
        <div
          className={`${styles.node} ${styles.mainNode}`}
          style={positionStyle(layout.positions.get(MAIN_ID))}
        >
          <BotIcon />
          <span>{t('workflow.mainAgent')}</span>
        </div>
        {tasks.map((task, index) => (
          <button
            key={task.id}
            type="button"
            className={styles.node}
            data-status={task.status}
            style={positionStyle(layout.positions.get(task.id))}
            onClick={() => onOpenAgent?.(task)}
            disabled={!onOpenAgent}
            title={task.description || task.label}
          >
            <span className={styles.nodeTitle}>
              <BotIcon />
              <span>
                {displayName(task, index, (agentIndex) =>
                  t('environment.unnamedAgent', { index: agentIndex }),
                )}
              </span>
            </span>
            <span className={styles.nodeMeta}>
              <span className={styles.status} data-status={task.status}>
                {task.status === 'completed' && <CircleCheckIcon />}
                {task.status === 'running' && (
                  <LoaderCircleIcon className={styles.statusRunning} />
                )}
                {task.status === 'paused' && <CirclePauseIcon />}
                {task.status === 'failed' && <CircleXIcon />}
                {task.status === 'cancelled' && <CircleStopIcon />}
                {t(`tasks.${task.status}`)}
              </span>
              <span className={styles.duration}>
                {formatDuration(taskDuration(task, now))}
              </span>
            </span>
          </button>
        ))}
      </div>
    </div>
  );
}
