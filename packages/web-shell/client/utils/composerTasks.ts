import type {
  DaemonSessionSubSessionTaskStatus,
  DaemonSessionTaskWithWorkflowStatus,
} from '@qwen-code/sdk/daemon';
import { formatRuntime } from './formatRuntime';

// 【補足】このファイルの役割: 入力欄の上に並ぶ「実行中タスクのチップ」（バックグラウンドの
// シェル・モニター・ワークフロー・サブエージェント・他セッションへの送信）の分類と、
// チップの「?」ボタンで LLM に「このタスクは何？」と尋ねる質問文の組み立てを担う。
// 主な呼び出し元: components/ComposerTaskChips.tsx（チップ表示）、components/panels/EnvironmentPanel.tsx、
// components/artifacts/ArtifactPanel.tsx、App.tsx。

/** A task the chip row can show: the child's own, or a send it made. （チップ行に表示できるタスク: セッション自身のタスク、またはそのセッションが行った他セッションへの送信） */
export type ComposerChipTask =
  | DaemonSessionTaskWithWorkflowStatus
  | DaemonSessionSubSessionTaskStatus;

/**
 * Tasks that belong to THIS session's live background state — what the
 * composer chip row draws from and the environment panel lists.
 *
 * Agent tasks have their own surfaces, and retained workflow runs are
 * history: `getWorkflowTasks()` merges the project's saved snapshots into
 * the same list, so without the `isHistorical` exclusion a project with
 * saved runs would list every one of them as this session's work. Consumers that
 * genuinely want the history (the workflow details provider, the tasks
 * dialog) read the unfiltered list instead.
 *
 * 日本語
 * このセッションの「現在進行中のバックグラウンド状態」に属するタスクかを判定する。入力欄のチップ行が
 * 表示し、環境パネルが一覧にするのはこれ。
 *
 * エージェントのタスクには専用の表示場所があり、保持されているワークフロー実行は履歴である。
 * `getWorkflowTasks()` はプロジェクトに保存されたスナップショットを同じ一覧に混ぜるので、
 * `isHistorical` による除外がないと、保存済みの実行を持つプロジェクトでは、それら全部が
 * このセッションの作業として並んでしまう。履歴が本当に必要な利用側（ワークフロー詳細の Provider、
 * タスクダイアログ）は、絞り込み前の一覧を読む。
 * 【補足】戻り値型の `Exclude<..., { kind: 'agent' }>` により、true の分岐では agent 以外の型に絞り込まれる。
 */
export function isComposerTask(
  task: DaemonSessionTaskWithWorkflowStatus,
): task is Exclude<DaemonSessionTaskWithWorkflowStatus, { kind: 'agent' }> {
  if (task.kind === 'agent') return false;
  return !(task.kind === 'workflow' && task.isHistorical === true);
}

/** The kinds the composer chip row groups live tasks under, in display order. （チップ行が実行中タスクをまとめる種類。表示順に並べている） */
export type ComposerTaskChipKind =
  | 'workflow'
  | 'agent'
  | 'session'
  | 'shell'
  | 'monitor';

export interface ComposerTaskChipGroup {
  kind: ComposerTaskChipKind;
  tasks: ComposerChipTask[];
}

const CHIP_KIND_ORDER: readonly ComposerTaskChipKind[] = [
  'workflow',
  'agent',
  'session',
  'shell',
  'monitor',
];

// 【補足】タスクをどのチップ種類に入れるかを決める。チップを出さないなら undefined。
function chipKindFor(
  task: ComposerChipTask,
  includeAgents: boolean,
): ComposerTaskChipKind | undefined {
  // A message sent to another session: shown until its turn there ends.
  // 別のセッションへ送ったメッセージ: 送信先でそのターンが終わるまで表示する。
  if (task.kind === 'session') {
    return task.status === 'running' ? 'session' : undefined;
  }
  if (task.kind === 'agent') {
    // Foreground agents block the turn and live in the transcript; only
    // background ones are "running beside the chat". A paused agent is parked
    // (it is retained for the whole session), so it gets no chip: it would pin
    // a stale count. It stays in the environment panel's subagents section.
    // フォアグラウンドのエージェントはターンをブロックし、会話履歴の中に表示される。「チャットの横で
    // 動いている」のはバックグラウンドのものだけ。一時停止中のエージェントは駐車状態（セッション中ずっと
    // 保持される）なのでチップを出さない。出すと古い件数が表示され続けてしまう。環境パネルの
    // サブエージェント欄には残る。
    return includeAgents &&
      task.isBackgrounded === true &&
      task.status === 'running'
      ? 'agent'
      : undefined;
  }
  if (!isComposerTask(task)) return undefined;
  // Only unfinished work gets a chip: a run that ended drops out, so the row
  // never turns into a pile of "done" leftovers. A paused workflow is still
  // unfinished — it waits for the user to resume it.
  // チップを出すのは未完了の作業だけ。終わった実行は消えるので、チップ行が「完了」の残骸で
  // 埋まることはない。一時停止中のワークフローはまだ未完了で、ユーザーの再開を待っている。
  const live =
    task.status === 'running' ||
    task.status === 'pausing' ||
    (task.kind === 'workflow' && task.status === 'paused');
  return live ? task.kind : undefined;
}

/**
 * Group this session's unfinished background tasks for the chip row above
 * the composer. Finished tasks are left out on purpose: once a run settles
 * its chip disappears, and the run stays reachable from the transcript, the
 * environment panel and the tasks dialog.
 *
 * 日本語
 * このセッションの未完了のバックグラウンドタスクを、入力欄の上のチップ行用にグループ化する。
 * 完了したタスクは意図的に除外する。実行が落ち着くとチップは消え、その実行は会話履歴・環境パネル・
 * タスクダイアログから引き続き参照できる。
 * 【補足】Map で種類ごとに集めた後、CHIP_KIND_ORDER の順に並べ、空の種類は flatMap で落とす。
 */
export function getComposerTaskChipGroups(
  tasks: readonly ComposerChipTask[],
  options: { includeAgents: boolean },
): ComposerTaskChipGroup[] {
  const byKind = new Map<ComposerTaskChipKind, ComposerChipTask[]>();
  for (const task of tasks) {
    const kind = chipKindFor(task, options.includeAgents);
    if (!kind) continue;
    const group = byKind.get(kind);
    if (group) group.push(task);
    else byKind.set(kind, [task]);
  }
  return CHIP_KIND_ORDER.flatMap((kind) => {
    const group = byKind.get(kind);
    return group ? [{ kind, tasks: group }] : [];
  });
}

// The daemon rejects side questions longer than core's BTW_MAX_INPUT_LENGTH
// (the SDK does not export it); the composed question must fit the same cap.
// デーモンは core の BTW_MAX_INPUT_LENGTH より長いサイド質問を拒否する（SDK はこの定数を export していない）。
// 組み立てた質問も同じ上限に収める必要がある。
// 【補足】以下の各 *_MAX / *_COUNT は、質問文に入れる項目ごとの文字数・件数の上限。
// 1 つの長い項目（巨大なコマンド等）が上限を食いつぶし、他の情報が入らなくなるのを防ぐ。
const EXPLAIN_QUESTION_MAX_LENGTH = 4096;
const EXPLAIN_LABEL_MAX = 400;
const EXPLAIN_DESCRIPTION_MAX = 400;
const EXPLAIN_COMMAND_MAX = 500;
const EXPLAIN_PROMPT_MAX = 1200;
const EXPLAIN_ACTIVITY_COUNT = 5;
const EXPLAIN_ACTIVITY_MAX = 160;
const EXPLAIN_LOG_COUNT = 5;
const EXPLAIN_LOG_MAX = 200;

function explainExcerpt(text: string, max: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= max) return trimmed;
  // A cut through a surrogate pair would strand a lone surrogate in the
  // JSON payload; drop it like the session-title tail does.
  // サロゲートペアの途中で切ると、JSON ペイロードに孤立したサロゲートが残ってしまう。
  // セッションタイトルの末尾処理と同じように、それを取り除く。
  return `${trimmed.slice(0, max).replace(/[\uD800-\uDBFF]$/, '')}…`;
}

// The panel echo and the aria label are UI text: a shell's label is its full
// command, so they must stay short even when the facts carry a multi-KB one.
// パネルへの表示とアクセシビリティ用ラベル（aria-label）は UI テキストである。シェルのラベルは
// コマンド全体なので、事実情報に数 KB のコマンドが含まれていても、こちらは短く保つ必要がある。
const EXPLAIN_DISPLAY_LABEL_MAX = 120;

export function explainDisplayLabel(label: string): string {
  return explainExcerpt(label, EXPLAIN_DISPLAY_LABEL_MAX);
}

// 【補足】タスクの事実情報を "Key: value" の行として列挙する（LLM への入力）。
// 共通項目（種類・ラベル・状態・経過時間・説明）の後に、種類別の項目（シェルのコマンドと作業ディレクトリ、
// モニターのイベント数、エージェントのプロンプトと最近の活動、ワークフローのフェーズと進捗・ログ）を追加する。
function taskExplainFacts(task: DaemonSessionTaskWithWorkflowStatus): string {
  const lines = [`Kind: ${task.kind}`];
  // The daemon sets a shell's label to its command; the Command line below
  // already carries that text, so an oversized label must not eat the budget
  // twice nor crowd out the kind-specific facts.
  // デーモンはシェルのラベルにそのコマンドを設定する。下の Command 行がすでにその文字列を含むので、
  // 巨大なラベルが上限を二重に消費したり、種類別の情報を押し出したりしてはならない。
  if (!(task.kind === 'shell' && task.label === task.command)) {
    lines.push(`Label: ${explainExcerpt(task.label, EXPLAIN_LABEL_MAX)}`);
  }
  lines.push(
    `Status: ${task.status}`,
    `Elapsed: ${formatRuntime(task.runtimeMs)}`,
  );
  // Shells synthesize the description from the command and monitors from
  // their display label; emit it only when it adds a distinct fact.
  // シェルは説明をコマンドから、モニターは表示ラベルから自動生成する。説明は別の情報を
  // 追加する場合にだけ出力する。
  const displayLabel =
    task.kind === 'shell'
      ? task.command
      : task.kind === 'monitor'
        ? task.description
        : task.label;
  if (task.description && task.description !== displayLabel) {
    lines.push(
      `Description: ${explainExcerpt(task.description, EXPLAIN_DESCRIPTION_MAX)}`,
    );
  }
  switch (task.kind) {
    case 'shell':
      lines.push(
        `Command: ${explainExcerpt(task.command, EXPLAIN_COMMAND_MAX)}`,
      );
      lines.push(`Working directory: ${task.cwd}`);
      break;
    case 'monitor':
      lines.push(
        `Command: ${explainExcerpt(task.command, EXPLAIN_COMMAND_MAX)}`,
      );
      lines.push(`Events observed: ${task.eventCount}`);
      break;
    case 'agent':
      if (task.subagentType) lines.push(`Agent type: ${task.subagentType}`);
      if (task.prompt) {
        lines.push(
          `Task prompt: ${explainExcerpt(task.prompt, EXPLAIN_PROMPT_MAX)}`,
        );
      }
      for (const activity of (task.recentActivities ?? []).slice(
        -EXPLAIN_ACTIVITY_COUNT,
      )) {
        lines.push(
          `Recent activity: ${explainExcerpt(
            `${activity.name}: ${activity.description}`,
            EXPLAIN_ACTIVITY_MAX,
          )}`,
        );
      }
      break;
    case 'workflow':
      if (task.currentPhase) lines.push(`Current phase: ${task.currentPhase}`);
      lines.push(
        `Agents completed: ${task.agentsCompleted}/${task.agentsDispatched}`,
      );
      if (task.pendingApprovalCount > 0) {
        lines.push(`Pending approvals: ${task.pendingApprovalCount}`);
      }
      for (const log of task.recentLogs.slice(-EXPLAIN_LOG_COUNT)) {
        lines.push(`Recent log: ${explainExcerpt(log, EXPLAIN_LOG_MAX)}`);
      }
      break;
  }
  return lines.join('\n');
}

/**
 * Compose the side question the composer's "?" affordance asks about a
 * background task. The facts come from the client's task snapshot; the
 * forked side-question agent adds the conversation context the snapshot
 * cannot carry (why the task was started). Fact labels stay English — they
 * are model input, not UI text — while the instruction follows the UI
 * language so the answer does too.
 *
 * 日本語
 * 入力欄の「?」ボタンがバックグラウンドタスクについて尋ねるサイド質問を組み立てる。事実情報は
 * クライアントのタスクスナップショットから取り、分岐（fork）したサイド質問用エージェントが、
 * スナップショットには載らない会話の文脈（なぜそのタスクを始めたか）を補う。事実のラベルは英語のまま
 * にする（UI テキストではなくモデルへの入力だから）。一方、指示文は UI の言語に従うので、回答もその言語になる。
 * 【補足】手順: 1) 事実情報を作る、2) 翻訳済み指示文テンプレート（tasks.explain.question）の長さを
 * 差し引いた残り予算を計算、3) 事実情報が予算を超えたら切り詰めて … を付ける、4) テンプレートに埋め込む。
 */
export function buildTaskExplainQuestion(
  task: DaemonSessionTaskWithWorkflowStatus,
  t: (key: string, vars?: Record<string, string | number>) => string,
): string {
  let facts = taskExplainFacts(task);
  const overhead = t('tasks.explain.question', { facts: '' }).length;
  const budget = EXPLAIN_QUESTION_MAX_LENGTH - overhead;
  if (facts.length > budget) {
    facts = `${facts
      .slice(0, Math.max(budget - 1, 0))
      .replace(/[\uD800-\uDBFF]$/, '')}…`;
  }
  return t('tasks.explain.question', { facts });
}
