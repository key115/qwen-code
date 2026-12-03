import type {
  ACPToolCall,
  Message,
  PermissionRequest,
  TodoItem,
} from '../adapters/types.js';
import { isSubAgentToolCall } from '../adapters/toolClassification.js';

// 【補足】このファイルの役割: エージェントが作る TODO リスト（todo_write ツールや ACP の plan メッセージ）を
// チャット履歴（transcript）から抽出・解析するユーティリティ群。主な機能:
//   - ツール呼び出しの引数/結果から TODO 項目を取り出す（extractTodosFromToolCall 等）
//   - 入力欄の上に浮かぶ最新 TODO パネル用の状態を求める（getFloatingTodos。App.tsx から呼ばれる）
//   - 各 TODO の「開始/完了」イベント列を求める（computeTodoTimeline）
//   - 各 TODO の所要時間・トークン使用量・ツール時間を求める（computeTodoDetails）
// 呼び出し元: App.tsx、components/ChatPane.tsx、components/messages/TodoView.tsx、
// components/WebShellTranscript.tsx、components/managed/ManagedSessionsPage.tsx。
// 注意: ツールの rawOutput / args は外部（エージェント）由来の unknown なデータなので、ファイル末尾の
// getRecord / getString などの小さな検査関数で 1 つずつ型を確かめながら読む。

/**
 * The todo tool is registered as `todo_write` on the wire, but older paths and
 * the ACP plan bridge use `todowrite`. Match both so detection never hinges on
 * the (unrelated) tool `kind`, which is `think` for this tool.
 *
 * 日本語
 * TODO ツールは通信上 `todo_write` として登録されているが、古い経路や ACP の plan ブリッジでは
 * `todowrite` が使われる。両方に一致させることで、判定が（無関係な）ツールの `kind`
 * （このツールでは `think`）に依存しないようにする。
 */
export function isTodoWriteToolName(name: string): boolean {
  const normalized = name.toLowerCase();
  return normalized === 'todo_write' || normalized === 'todowrite';
}

/**
 * The full exit-plan approval rule: the switch_mode frame kind plus the
 * exit_plan_mode wire name. Shared by App, ChatPane, and ToolApproval so the
 * surfaces that gate the revision-bound approval UI never drift.
 *
 * 日本語
 * 「Plan モード終了」の承認要求かどうかの完全な判定規則: フレームの種類が switch_mode で、かつ
 * 通信上の名前が exit_plan_mode であること。App・ChatPane・ToolApproval で共有し、計画の版に
 * 紐付いた承認 UI を出すかどうかの判定が画面ごとに食い違わないようにする。
 */
export function isExitPlanApprovalRequest(
  request: Pick<PermissionRequest, 'toolKind' | 'toolName'> | null | undefined,
): boolean {
  return (
    request?.toolKind === 'switch_mode' &&
    request?.toolName?.toLowerCase() === 'exit_plan_mode'
  );
}

// 【補足】未検証の配列（エージェントからの JSON）を TodoItem[] に変換する。
//   - content が無い項目は捨てる（flatMap で [] を返すと結果から消える）
//   - id は `_meta.qwenTodo.id` → 項目の id → 位置ベースの `plan-<index>` の順に採用
//   - status / priority は既知の値以外を既定値（pending / なし）に正規化
//   - blockedBy（依存する他の TODO の ID 一覧）はあれば付ける
export function parseTodoItemsFromEntries(
  entries: readonly unknown[],
): TodoItem[] {
  const todos = entries.flatMap((entry, index): TodoItem[] => {
    const item = getRecord(entry);
    const content = getString(item, 'content');
    if (!content) return [];
    const meta = getRecord(item?.['_meta']);
    const qwenTodo = getRecord(meta?.['qwenTodo']);
    const blockedBy =
      getStringArray(qwenTodo, 'blockedBy') ??
      getStringArray(item, 'blockedBy');
    return [
      {
        id:
          getString(qwenTodo, 'id') ?? getString(item, 'id') ?? `plan-${index}`,
        content,
        status: getTodoStatus(getString(item, 'status')),
        priority: getTodoPriority(getString(item, 'priority')),
        ...(blockedBy ? { blockedBy } : {}),
      },
    ];
  });
  return todos;
}

// 【補足】1 つのツール呼び出しから TODO リストを取り出す。TODO と無関係なら undefined。
// 探す場所の優先順位: args.todos → args.entries → rawOutput.todos → rawOutput.entries。
// todo_write ツールなら空配列も「リストを空にした」という有効なスナップショットとして返す。
// kind が 'other' のツール（ACP 経由の plan 等）は、項目があるか plan メタデータがある場合だけ TODO とみなす。
export function extractTodosFromToolCall(
  tool: ACPToolCall,
): TodoItem[] | undefined {
  const isTodoTool = isTodoWriteToolName(tool.toolName);
  if (!isTodoTool && tool.kind !== 'other') {
    return undefined;
  }

  const rawOutput = getRecord(tool.rawOutput);
  const hasPlanMetadata =
    getString(getRecord(rawOutput?.['plan']), 'id') !== undefined;
  const argsTodos = getTodoArray(tool.args);
  if (argsTodos) {
    const todos = parseTodoItemsFromEntries(argsTodos);
    return todos.length > 0 || isTodoTool ? todos : undefined;
  }

  const args = getRecord(tool.args);
  const argsEntries = Array.isArray(args?.['entries'])
    ? args['entries']
    : undefined;
  if (argsEntries) {
    const todos = parseTodoItemsFromEntries(argsEntries);
    return todos.length > 0 || isTodoTool ? todos : undefined;
  }

  const outputTodos = getTodoArray(rawOutput);
  if (outputTodos) {
    const todos = parseTodoItemsFromEntries(outputTodos);
    return todos.length > 0 || isTodoTool || hasPlanMetadata
      ? todos
      : undefined;
  }

  const entries = Array.isArray(rawOutput?.['entries'])
    ? rawOutput['entries']
    : undefined;
  if (!entries) return undefined;
  const todos = parseTodoItemsFromEntries(entries);
  return todos.length > 0 || isTodoTool || hasPlanMetadata ? todos : undefined;
}

// 【補足】未着手（pending）または進行中（in_progress）の項目が 1 つでもあるか。
export function hasActiveTodos(todos: readonly TodoItem[]): boolean {
  return todos.some(
    (todo) => todo.status === 'pending' || todo.status === 'in_progress',
  );
}

// 【補足】状態を表すアイコン文字。switch がユニオン型の全ケースを網羅しているので、
// TypeScript は default が無くても戻り値の欠落をエラーにしない（網羅性チェック）。
export function getTodoStatusIcon(status: TodoItem['status']): string {
  switch (status) {
    case 'completed':
      return '●';
    case 'in_progress':
      return '◐';
    case 'pending':
      return '○';
  }
}

// 【補足】入力欄付近に浮かぶ TODO パネルの表示状態。planId は計画（plan）に紐付く場合の ID。
export interface FloatingTodosState {
  todos: TodoItem[];
  planId: string | null;
  /** Every item is completed — the panel shows a transient "all done" state. （全項目が完了 — パネルは一時的に「すべて完了」状態を表示する） */
  allCompleted: boolean;
  /** Transcript message the latest todo update came from. （最新の TODO 更新が含まれていた transcript 上のメッセージ） */
  sourceMessageId: string | null;
}

const EMPTY_FLOATING_TODOS: FloatingTodosState = {
  todos: [],
  planId: null,
  allCompleted: false,
  sourceMessageId: null,
};

// 【補足】transcript を先頭から走査し、最後の TODO スナップショットを求める。
// 最後の TODO 更新の後にユーザーの発言（user / user_shell）があれば、その TODO リストは
// 過去の話題とみなしてパネルを出さない（空状態を返す）。
function getLatestTodos(messages: readonly Message[]): FloatingTodosState {
  let todos: TodoItem[] = [];
  let planId: string | null = null;
  let sourceMessageId: string | null = null;
  let userMessageAfter = false;

  for (const message of messages) {
    if (message.role === 'user' || message.role === 'user_shell') {
      userMessageAfter = true;
      continue;
    }
    if (message.role === 'plan') {
      todos = message.todos;
      planId = null;
      sourceMessageId = message.id;
      userMessageAfter = false;
      continue;
    }
    if (message.role !== 'tool_group') continue;

    for (const tool of message.tools) {
      const nextTodos = extractTodosFromToolCall(tool);
      if (nextTodos) {
        todos = nextTodos;
        planId = getTodoPlanId(tool);
        sourceMessageId = message.id;
        userMessageAfter = false;
      }
    }
  }

  if (todos.length === 0) return EMPTY_FLOATING_TODOS;
  const allCompleted = !hasActiveTodos(todos);
  if (userMessageAfter) return EMPTY_FLOATING_TODOS;
  return { todos, planId, allCompleted, sourceMessageId };
}

export function getFloatingTodos(
  messages: readonly Message[],
): FloatingTodosState {
  return getLatestTodos(messages);
}

/**
 * The durable Managed session view only shows a Todo snapshot after its tool
 * call has completed successfully. A pending or failed call can still carry
 * the model's full input, but it must not replace the last committed list.
 * Keep the empty array as a real snapshot so a successful clear can remove
 * the panel while an absent snapshot remains distinguishable during loading.
 *
 * 日本語
 * 永続化された Managed セッションのビューでは、ツール呼び出しが正常に完了した後にだけ TODO の
 * スナップショットを表示する。保留中や失敗した呼び出しにもモデルの完全な入力が含まれ得るが、
 * それで最後に確定したリストを置き換えてはならない。空配列も実際のスナップショットとして扱うことで、
 * 正常なクリアでパネルを消せる一方、読み込み中の「スナップショットが無い」（undefined）状態とは区別できる。
 */
export function getLatestSuccessfulTodos(
  messages: readonly Message[],
): TodoItem[] | undefined {
  let latest: TodoItem[] | undefined;
  for (const message of messages) {
    if (message.role !== 'tool_group') continue;
    for (const tool of message.tools) {
      if (
        !isTodoWriteToolName(tool.toolName) ||
        tool.status !== 'completed' ||
        tool.wasCancelled === true
      )
        continue;
      const outputTodos = getTodoArray(getRecord(tool.rawOutput));
      const todos = outputTodos
        ? parseTodoItemsFromEntries(outputTodos)
        : undefined;
      if (todos !== undefined) latest = todos;
    }
  }
  return latest;
}

// 【補足】rawOutput.sessionWorkflow === true のツール呼び出し（セッションワークフロー由来の TODO）だけを対象に、
// 最新の TODO 状態を求める。App.tsx でワークフロー用の TODO パネルに使う。
export function getSessionWorkflowTodos(
  messages: readonly Message[],
): FloatingTodosState {
  let state = EMPTY_FLOATING_TODOS;
  for (const message of messages) {
    if (message.role !== 'tool_group') continue;
    for (const tool of message.tools) {
      const rawOutput = getRecord(tool.rawOutput);
      if (rawOutput?.['sessionWorkflow'] !== true) continue;
      const todos = extractTodosFromToolCall(tool);
      if (!todos) continue;
      state = {
        todos,
        planId: getTodoPlanId(tool),
        allCompleted: !hasActiveTodos(todos),
        sourceMessageId: message.id,
      };
    }
  }
  return state;
}

// 【補足】指定された計画の版（planId と、その TODO を出したツール呼び出し ID）に一致するツール呼び出しを
// 探し、その TODO リストを返す。Plan 承認 UI で「この計画の TODO」を表示するのに使う。
export function getActiveTodosForPlanRevision(
  messages: readonly Message[],
  revision: { planId: string; sourceCallId: string } | null | undefined,
): TodoItem[] {
  if (!revision) return [];
  for (const message of messages) {
    if (message.role !== 'tool_group') continue;
    for (const tool of message.tools) {
      if (
        tool.callId !== revision.sourceCallId ||
        getTodoPlanId(tool) !== revision.planId
      ) {
        continue;
      }
      const todos = extractTodosFromToolCall(tool) ?? [];
      return todos;
    }
  }
  return [];
}

// 【補足】ある計画（TODO リスト）の実行中に起動されたサブエージェントのツール呼び出しを集める。
// 手順:
//   1. 計画の起点メッセージ（planId 一致のツール呼び出し、planId が無ければ sourceMessageId）を探す
//   2. そこから順に走査し、トップレベル（親を持たない）のサブエージェント呼び出しを集める
//   3. 次のいずれかで打ち切る: 別の計画の TODO 更新が来た / 新しい plan メッセージが来た /
//      計画が全完了した後にユーザー発言やサブエージェント呼び出しが来た
// App.tsx で TODO パネルにエージェントの進捗を並べて表示するために使う。
export function getAgentToolsForPlan(
  messages: readonly Message[],
  plan: Pick<FloatingTodosState, 'planId' | 'sourceMessageId'>,
): ACPToolCall[] {
  if (plan.sourceMessageId === null) return [];

  const tools: ACPToolCall[] = [];
  const startIndex = messages.findIndex((message) => {
    if (plan.planId === null) return message.id === plan.sourceMessageId;
    if (message.role !== 'tool_group') return false;
    return message.tools.some(
      (tool) =>
        extractTodosFromToolCall(tool) !== undefined &&
        getTodoPlanId(tool) === plan.planId,
    );
  });
  if (startIndex < 0) return [];

  let planCompleted = false;
  for (let index = startIndex; index < messages.length; index++) {
    const message = messages[index];
    if (
      index > startIndex &&
      planCompleted &&
      (message.role === 'user' || message.role === 'user_shell')
    ) {
      return tools;
    }
    if (message.role === 'plan') {
      if (index > startIndex) break;
      planCompleted = !hasActiveTodos(message.todos);
      continue;
    }
    if (message.role !== 'tool_group') continue;
    for (const tool of message.tools) {
      const snapshot = extractTodosFromToolCall(tool);
      if (snapshot !== undefined) {
        if (
          index > startIndex &&
          (plan.planId === null || getTodoPlanId(tool) !== plan.planId)
        ) {
          return tools;
        }
        planCompleted = !hasActiveTodos(snapshot);
        continue;
      }
      if (!tool.parentToolCallId && isSubAgentToolCall(tool)) {
        if (planCompleted) return tools;
        tools.push(tool);
      }
    }
  }
  return tools;
}

/** A status transition surfaced for a single todo snapshot. （1 つの TODO スナップショットで表に出す状態遷移） */
export interface TodoEvent {
  kind: 'started' | 'completed';
  id: string;
  content: string;
}

/** What changed in one todo snapshot relative to the conversation so far. （それまでの会話と比べて、1 つの TODO スナップショットで何が変わったか） */
export interface TodoSnapshotDiff {
  events: TodoEvent[];
}

// 【補足】1 回分の TODO リストの状態（スナップショット）。todo_write の 1 回の呼び出し、または plan メッセージ 1 件に対応。
interface TodoSnapshot {
  /** Key the diff is stored under: tool callId, or plan message id. （差分を格納するキー: ツールの callId か plan メッセージの id） */
  key: string;
  todos: TodoItem[];
  /** Cumulative-usage baseline the agent stamped on this snapshot, if any. （エージェントがこのスナップショットに刻んだ累積使用量の基準値。あれば） */
  stats?: TodoStatsSnapshot;
  /** Per-tool boundary time; one merged group may contain several snapshots. （ツールごとの境界時刻。まとめられた 1 グループに複数のスナップショットが含まれ得る） */
  timestamp?: number;
}

/**
 * Identity used to track an item across snapshots. Folds content into the key
 * because todo ids are NOT globally unique. Modern Qwen plan metadata preserves
 * the core id, but legacy ACP records fall back to positional ids (`plan-0`,
 * `plan-1`, …), and models commonly restart numbering at `1, 2, 3` for a new
 * `todo_write` plan. Keying on id alone would diff a new plan's items against a
 * previous plan's stale terminal status; id+content keeps distinct tasks
 * separate and, unlike a user-turn reset, still tracks a list correctly when it
 * spans turns (a "continue" turn that completes an item carried over from
 * before).
 *
 * Two rare cases this trades for, affecting the collapsed diff and the per-task
 * detail ({@link computeTodoDetails}) but not the expanded list itself:
 * - A todo reworded on a stable id reads as a new task. Reworded while still
 *   `in_progress` it emits a spurious `started`; reworded straight to
 *   `completed` (`1 "Write report"` → `1 "Write the final report" completed`)
 *   the completion is treated as first-seen and dropped.
 * - Two unrelated plans that reuse both the id AND the exact content (a generic
 *   recurring todo like `"Run tests"`) still collide. computeTodoDetails resets
 *   a task's window when a completed key restarts as `in_progress`, so the
 *   common reuse keeps correct numbers; a reused id+content that goes *straight*
 *   to `completed` (never observed `in_progress`) still shares the earlier
 *   task's detail slot.
 *
 * 日本語
 * スナップショットをまたいで項目を追跡するための識別子。TODO の id はグローバルに一意では「ない」ため、
 * content もキーに含める。新しい Qwen の plan メタデータは core の id を保持するが、古い ACP の記録は
 * 位置ベースの id（`plan-0`、`plan-1`、…）にフォールバックするし、モデルは新しい `todo_write` の計画で
 * よく番号を `1, 2, 3` から振り直す。id だけをキーにすると、新しい計画の項目を前の計画の古い終了状態と
 * 比較してしまう。id+content なら別々のタスクを区別でき、しかもユーザーターンでリセットする方式と違って、
 * リストがターンをまたぐ場合（前から持ち越した項目を「続けて」のターンで完了する場合）も正しく追跡できる。
 *
 * その代わりに次の 2 つのまれなケースを犠牲にしている（影響するのは折りたたみ時の差分と、タスクごとの詳細
 * {@link computeTodoDetails} で、展開したリスト自体には影響しない）:
 * - 同じ id のまま文言を変えた TODO は新しいタスクとして扱われる。`in_progress` のまま文言を変えると
 *   誤った `started` が出る。文言変更と同時に `completed` になった場合（`1 "Write report"` →
 *   `1 "Write the final report" completed`）は初見の完了とみなされて無視される。
 * - 無関係な 2 つの計画が id も content も完全に同じ項目を再利用する場合（`"Run tests"` のような汎用の
 *   繰り返し TODO）はやはり衝突する。computeTodoDetails は、完了済みのキーが再び `in_progress` に
 *   なったときにタスクの区間をリセットするので、よくある再利用では正しい数値になる。ただし再利用された
 *   id+content が（`in_progress` を経ずに）いきなり `completed` になった場合は、前のタスクの詳細枠を共有してしまう。
 * 【補足】JSON.stringify で配列にするのは、id や content に区切り文字が含まれても曖昧にならないようにするため。
 */
export function todoStateKey(todo: TodoItem): string {
  return JSON.stringify([todo.id, todo.content]);
}

/**
 * The todo snapshots carried by one message, in order. In the web-shell daemon
 * path todos arrive as `todo_write` tool calls; the ACP bridge instead emits
 * `plan` messages. Handle both so the timeline works regardless of source.
 *
 * 日本語
 * 1 つのメッセージに含まれる TODO スナップショットを順番どおりに返す。web-shell のデーモン経路では
 * TODO は `todo_write` ツール呼び出しとして届き、ACP ブリッジでは代わりに `plan` メッセージが出る。
 * どちらの出所でもタイムラインが動くよう両方を扱う。
 * 【補足】timestamp はツールの終了時刻 → 開始時刻 → メッセージ時刻の順に採用する（タスクの境界時刻として使う）。
 */
function todoSnapshotsOf(message: Message): TodoSnapshot[] {
  if (message.role === 'plan') {
    return [
      { key: message.id, todos: message.todos, timestamp: message.timestamp },
    ];
  }
  if (message.role === 'tool_group') {
    const snapshots: TodoSnapshot[] = [];
    for (const tool of message.tools) {
      const todos = extractTodosFromToolCall(tool);
      if (todos) {
        snapshots.push({
          key: tool.callId,
          todos,
          stats: extractTodoStats(tool),
          timestamp: tool.endTime ?? tool.startTime ?? message.timestamp,
        });
      }
    }
    return snapshots;
  }
  return [];
}

/**
 * Walk the todo snapshots in order and, for each one, derive what changed
 * relative to the running state: which items just started and which just
 * completed.
 *
 * Keyed by snapshot id (tool callId or plan message id) so a history row can
 * look up its own diff. Only transitions actually witnessed produce events — an
 * item first seen already completed (e.g. a restored session's opening
 * snapshot) is recorded silently so its old completion is not replayed as if it
 * just happened.
 *
 * 日本語
 * TODO スナップショットを順に辿り、それぞれについて、それまでの状態と比べて何が変わったか
 * （どの項目が開始したか、どの項目が完了したか）を導く。
 *
 * スナップショットの ID（ツールの callId か plan メッセージの id）をキーにするので、履歴の各行が自分の
 * 差分を引ける。イベントを出すのは実際に目撃した遷移だけ — 最初に見たときにすでに完了していた項目
 * （例: 復元したセッションの最初のスナップショット）は黙って記録するだけにして、古い完了をたった今
 * 起きたかのように再生しないようにする。
 * 【補足】判定: in_progress になった（直前が in_progress でない）→ started。completed になった
 * （直前が completed でも未登場でもない）→ completed。lastStatus に各項目の直前の状態を保持する状態機械。
 */
export function computeTodoTimeline(
  messages: readonly Message[],
): Map<string, TodoSnapshotDiff> {
  const result = new Map<string, TodoSnapshotDiff>();
  const lastStatus = new Map<string, TodoItem['status']>();

  for (const message of messages) {
    for (const { key, todos } of todoSnapshotsOf(message)) {
      const events: TodoEvent[] = [];

      for (const todo of todos) {
        const stateKey = todoStateKey(todo);
        const prev = lastStatus.get(stateKey);
        if (todo.status === 'in_progress' && prev !== 'in_progress') {
          events.push({ kind: 'started', id: todo.id, content: todo.content });
        } else if (
          todo.status === 'completed' &&
          prev !== 'completed' &&
          prev !== undefined
        ) {
          events.push({
            kind: 'completed',
            id: todo.id,
            content: todo.content,
          });
        }
        lastStatus.set(stateKey, todo.status);
      }

      result.set(key, { events });
    }
  }

  return result;
}

/**
 * A cheap signature of the todo snapshots in a transcript: each snapshot's key
 * plus its items' id, status, and content. App memoizes the timeline on this so
 * the context provider value stays referentially stable across unrelated
 * streaming ticks (which would otherwise re-render every todo/plan row that
 * consumes the timeline).
 *
 * 日本語
 * transcript 内の TODO スナップショットの軽量な署名: 各スナップショットのキーと、その項目の id・状態・内容。
 * App はこれを依存値としてタイムラインをメモ化（useMemo）するので、無関係なストリーミング更新の間も
 * コンテキストプロバイダーの値が参照として同一に保たれる（そうでないと、タイムラインを使う TODO/plan の
 * 行がすべて再レンダリングされてしまう）。
 * 【補足】React は値を参照（===）で比較するため、毎回新しい Map を作ると中身が同じでも再描画が起きる。
 * 文字列の署名が同じ間は計算をやり直さない、という最適化。
 */
export function todoTimelineSignature(messages: readonly Message[]): string {
  const parts: string[] = [];
  for (const message of messages) {
    for (const { key, todos } of todoSnapshotsOf(message)) {
      parts.push(
        JSON.stringify([key, todos.map((t) => [t.id, t.status, t.content])]),
      );
    }
  }
  return parts.join('\n');
}

/**
 * Like {@link todoTimelineSignature} but folds in everything
 * {@link computeTodoDetails} reads beyond item status: each snapshot's boundary
 * timestamp and stamped stats, plus every tool span (non-todo spans feed tool
 * time; todo spans supply snapshot boundaries). App memoizes the detail map on
 * this so the TodoDetailContext value stays referentially stable across
 * streaming ticks that touch none of it.
 *
 * 日本語
 * {@link todoTimelineSignature} と同様だが、{@link computeTodoDetails} が項目の状態以外に読むものも
 * すべて含める: 各スナップショットの境界時刻と刻まれた統計、さらにすべてのツールの実行区間（TODO 以外の
 * 区間はツール時間に、TODO の区間はスナップショットの境界に使われる）。App はこれで詳細マップをメモ化し、
 * それらに触れないストリーミング更新の間は TodoDetailContext の値が参照として同一に保たれる。
 */
export function todoDetailSignature(messages: readonly Message[]): string {
  const parts: string[] = [];
  for (const message of messages) {
    if (message.role === 'tool_group') {
      for (const tool of message.tools) {
        if (tool.startTime !== undefined || tool.endTime !== undefined) {
          parts.push(
            JSON.stringify(['span', tool.callId, tool.startTime, tool.endTime]),
          );
        }
      }
    }
    for (const { key, todos, stats, timestamp } of todoSnapshotsOf(message)) {
      parts.push(
        JSON.stringify([
          key,
          timestamp,
          todos.map((t) => [t.id, t.status, t.content]),
          stats,
        ]),
      );
    }
  }
  return parts.join('\n');
}

// 【補足】長い TODO リストのうち表示する範囲 [start, end)（end は含まない）。
export interface TodoWindow {
  start: number;
  end: number;
}

/**
 * Natural-order window of up to maxVisible items anchored on the current
 * item (first in_progress, else first pending): one item of completed
 * context above the anchor, the rest of the budget below it.
 *
 * 日本語
 * 現在の項目（最初の in_progress、無ければ最初の pending）を基準にした、元の順序のままの最大 maxVisible 件の
 * 表示範囲: 基準の上に文脈として完了済み項目を 1 件、残りの枠を基準より下に割り当てる。
 * 【補足】例: 10 件中 6 件目が進行中で maxVisible=4 → 5〜8 件目（start=4, end=8）。末尾に近い場合は
 * end を基準に start を前へずらし、常に maxVisible 件表示されるようにする。
 */
export function getTodoWindow(
  todos: readonly TodoItem[],
  maxVisible: number,
): TodoWindow {
  if (todos.length <= maxVisible) return { start: 0, end: todos.length };
  const inProgressIdx = todos.findIndex((t) => t.status === 'in_progress');
  const anchor =
    inProgressIdx >= 0
      ? inProgressIdx
      : todos.findIndex((t) => t.status === 'pending');
  let start = Math.max(0, Math.max(0, anchor) - 1);
  const end = Math.min(todos.length, start + maxVisible);
  start = Math.max(0, end - maxVisible);
  return { start, end };
}

/**
 * Cumulative-usage baseline the agent stamps onto each todo update
 * (`_meta.stats`, surfaced via the tool call's rawOutput). The web-shell diffs
 * consecutive snapshots to attribute a task's spend. `apiTimeMs` only advances
 * live — replayed sessions carry tokens but not per-turn durations.
 *
 * 日本語
 * エージェントが TODO 更新ごとに刻む累積使用量の基準値（`_meta.stats`。ツール呼び出しの rawOutput 経由で
 * 渡される）。web-shell は連続するスナップショットの差分を取って、タスクごとの消費量を割り当てる。
 * `apiTimeMs` はライブ実行時にしか増えない — 再生（replay）されたセッションはトークン数は持つが、
 * ターンごとの所要時間は持たない。
 * 【補足】promptTokens = 入力トークン、cachedTokens = キャッシュから読まれた入力トークン、
 * candidateTokens = 出力（生成）トークン、apiTimeMs = LLM API の呼び出しにかかった時間（ミリ秒）。
 */
export interface TodoStatsSnapshot {
  promptTokens: number;
  cachedTokens: number;
  candidateTokens: number;
  apiTimeMs: number;
}

/**
 * Read the cumulative-usage snapshot the agent stamped onto a todo_write tool
 * call's rawOutput. Absent for snapshots emitted by an agent that predates the
 * stamping, or non-tool todo sources (plain plan messages).
 *
 * 日本語
 * エージェントが todo_write ツール呼び出しの rawOutput に刻んだ累積使用量のスナップショットを読む。
 * この刻印に対応する前のエージェントが出したスナップショットや、ツール以外の TODO の出所
 * （単純な plan メッセージ）には存在しない（undefined を返す）。
 * 【補足】3 種類のトークン数のどれかが数値でなければ、信頼できないので全体を undefined にする。
 */
export function extractTodoStats(
  tool: ACPToolCall,
): TodoStatsSnapshot | undefined {
  const stats = getRecord(getRecord(tool.rawOutput)?.['stats']);
  if (!stats) return undefined;
  const num = (key: string): number | undefined => {
    const value = stats[key];
    return typeof value === 'number' && Number.isFinite(value)
      ? value
      : undefined;
  };
  const promptTokens = num('promptTokens');
  const cachedTokens = num('cachedTokens');
  const candidateTokens = num('candidateTokens');
  if (
    promptTokens === undefined ||
    cachedTokens === undefined ||
    candidateTokens === undefined
  ) {
    return undefined;
  }
  // apiTimeMs is the "live-only" field — a snapshot may legitimately omit it
  // (e.g. a future agent on the replay path). Default it to 0 rather than
  // dropping the whole snapshot and losing the valid token counts.
  // （訳）apiTimeMs は「ライブ専用」のフィールド — スナップショットが正当に省略することがある
  // （例: 将来のエージェントが再生経路で出す場合）。スナップショット全体を捨てて正しいトークン数まで
  // 失うのではなく、0 を既定値にする。
  return {
    promptTokens,
    cachedTokens,
    candidateTokens,
    apiTimeMs: num('apiTimeMs') ?? 0,
  };
}

/**
 * Resource usage consumed during a single todo's [start, end] window. Every
 * field is optional: tokens/API time come from the snapshot diff (absent on
 * sessions whose agent didn't stamp snapshots; API time is also absent on
 * replay), while tool time comes from transcript tool durations and is shown
 * whenever any tool ran in the window.
 *
 * 日本語
 * 1 つの TODO の [開始, 終了] 区間で消費されたリソース。全フィールドが省略可能: トークン数と API 時間は
 * スナップショットの差分から求まる（エージェントがスナップショットに刻印しないセッションでは無い。
 * API 時間は再生時にも無い）。一方ツール時間は transcript のツール実行時間から求まり、区間内で
 * 何かツールが動いていれば表示される。
 */
export interface TodoResources {
  inputTokens?: number;
  cachedTokens?: number;
  outputTokens?: number;
  apiTimeMs?: number;
  toolTimeMs?: number;
}

/** Per-todo timing and resource breakdown. （TODO ごとの時刻とリソースの内訳） */
export interface TodoDetail {
  /** Wall-clock ms when the item first became in_progress. （項目が最初に in_progress になった実時刻。ミリ秒） */
  startTs?: number;
  /** Wall-clock ms when the item became completed. （項目が completed になった実時刻。ミリ秒） */
  endTs?: number;
  /**
   * Tokens and time spent while this item was the active task. Tokens and API
   * time come from diffing the cumulative-usage snapshots stamped on its start
   * and end todo boundaries; tool time is summed from the transcript's tool
   * durations in the window. Undefined when nothing could be measured.
   *
   * 日本語
   * この項目が進行中のタスクだった間に使われたトークンと時間。トークン数と API 時間は、開始と終了の
   * TODO 境界に刻まれた累積使用量スナップショットの差分から求める。ツール時間は区間内の transcript の
   * ツール実行時間を合計する。何も測定できなければ undefined。
   */
  resources?: TodoResources;
}

// 【補足】1 つのツール呼び出しの実行区間（開始・終了の実時刻、ミリ秒）。
interface ToolSpan {
  start: number;
  end: number;
}

/**
 * Wall-clock spans of every non-todo tool call that has both a start and end
 * time, sorted by start. Used to attribute tool time to the task window a tool
 * ran in; sorting once lets {@link sumToolTimeInWindow} binary-search each
 * window rather than scan every span per task.
 *
 * 日本語
 * 開始・終了時刻の両方を持つ、TODO 以外のすべてのツール呼び出しの実時間区間を、開始順に並べたもの。
 * ツールが動いたタスク区間にツール時間を割り当てるために使う。一度だけソートしておけば、
 * {@link sumToolTimeInWindow} がタスクごとに全区間を走査せず、各区間を二分探索できる。
 */
function collectToolSpans(messages: readonly Message[]): ToolSpan[] {
  const spans: ToolSpan[] = [];
  for (const message of messages) {
    if (message.role !== 'tool_group') continue;
    for (const tool of message.tools) {
      if (isTodoWriteToolName(tool.toolName)) continue;
      const { startTime, endTime } = tool;
      if (
        typeof startTime === 'number' &&
        typeof endTime === 'number' &&
        endTime >= startTime
      ) {
        spans.push({ start: startTime, end: endTime });
      }
    }
  }
  spans.sort((a, b) => a.start - b.start);
  return spans;
}

/**
 * Total duration of tool spans whose start falls within [startTs, endTs].
 * `sortedSpans` must be sorted by start (see {@link collectToolSpans}); binary
 * search finds the window's first span, then we walk until past its end —
 * O(log S + matched) instead of a full scan per task.
 *
 * 日本語
 * 開始時刻が [startTs, endTs] に入るツール区間の合計時間。`sortedSpans` は開始順にソート済みであること
 * （{@link collectToolSpans} を参照）。二分探索で区間内の最初の要素を見つけ、終わりを超えるまで辿る —
 * タスクごとの全走査ではなく O(log S + 該当数) で済む。
 */
function sumToolTimeInWindow(
  sortedSpans: readonly ToolSpan[],
  startTs: number,
  endTs: number,
): number {
  let lo = 0;
  let hi = sortedSpans.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sortedSpans[mid].start < startTs) lo = mid + 1;
    else hi = mid;
  }
  let total = 0;
  for (
    let i = lo;
    i < sortedSpans.length && sortedSpans[i].start <= endTs;
    i++
  ) {
    total += sortedSpans[i].end - sortedSpans[i].start;
  }
  return total;
}

// 【補足】2 つの累積スナップショットの差分（= その区間で消費した量）。
interface TokenDiff {
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  apiTimeMs: number;
}

function diffStats(
  start: TodoStatsSnapshot,
  end: TodoStatsSnapshot,
): TokenDiff {
  // Clamp to zero: snapshots are cumulative, so a smaller end (a reset, or two
  // snapshots that coincided) must never surface a negative count.
  // （訳）0 で下限を切る: スナップショットは累積値なので、終了側が小さい場合（リセットや、2 つの
  // スナップショットが同時だった場合）でも負の数を表示してはならない。
  const nonNeg = (a: number, b: number) => Math.max(0, b - a);
  return {
    inputTokens: nonNeg(start.promptTokens, end.promptTokens),
    cachedTokens: nonNeg(start.cachedTokens, end.cachedTokens),
    outputTokens: nonNeg(start.candidateTokens, end.candidateTokens),
    apiTimeMs: nonNeg(start.apiTimeMs, end.apiTimeMs),
  };
}

/**
 * Combine the token snapshot diff and the windowed tool time into the resource
 * fields to show. Token fields are included only when the diff measured
 * something (a coincident diff of all zeros reads as not-captured, not a row of
 * zeros); API time only when it advanced (live); tool time only when nonzero.
 * Returns undefined when nothing was measured.
 *
 * 日本語
 * トークンのスナップショット差分と区間内のツール時間を、表示するリソースのフィールドにまとめる。
 * トークンのフィールドは差分で何かが測れた場合だけ含める（全部 0 の差分は「0 の行」ではなく
 * 「取得できなかった」とみなす）。API 時間は増えた場合（ライブ）だけ、ツール時間は 0 でない場合だけ含める。
 * 何も測定できなければ undefined を返す。
 */
function buildResources(
  tokenDiff: TokenDiff | undefined,
  toolTimeMs: number | undefined,
): TodoResources | undefined {
  const resources: TodoResources = {};
  if (
    tokenDiff &&
    (tokenDiff.inputTokens > 0 ||
      tokenDiff.outputTokens > 0 ||
      tokenDiff.cachedTokens > 0 ||
      tokenDiff.apiTimeMs > 0)
  ) {
    resources.inputTokens = tokenDiff.inputTokens;
    resources.cachedTokens = tokenDiff.cachedTokens;
    resources.outputTokens = tokenDiff.outputTokens;
    if (tokenDiff.apiTimeMs > 0) resources.apiTimeMs = tokenDiff.apiTimeMs;
  }
  if (toolTimeMs !== undefined && toolTimeMs > 0) {
    resources.toolTimeMs = toolTimeMs;
  }
  return Object.keys(resources).length > 0 ? resources : undefined;
}

/**
 * Per-todo detail keyed by {@link todoStateKey}: when each item started and
 * completed, plus the resources spent in that window.
 *
 * Mirrors {@link computeTodoTimeline}'s state machine — a todo's start is its
 * first in_progress transition and its end the completed transition — but
 * records timestamps, the snapshot diff (tokens + API time) between the start
 * and end boundaries, and the transcript tool time in the window. An item first
 * seen already completed (a restored opening snapshot) yields no detail, exactly
 * as it produces no timeline event.
 *
 * 日本語
 * {@link todoStateKey} をキーにした TODO ごとの詳細: 各項目がいつ開始・完了したか、そしてその区間で
 * 消費したリソース。
 *
 * {@link computeTodoTimeline} の状態機械と同じ考え方 — TODO の開始は最初の in_progress への遷移、
 * 終了は completed への遷移 — だが、こちらは時刻、開始と終了の境界間のスナップショット差分
 * （トークン + API 時間）、区間内の transcript のツール時間を記録する。最初に見たときすでに完了していた
 * 項目（復元された最初のスナップショット）は、タイムラインのイベントを出さないのと同じく詳細も出さない。
 * 【補足】処理の流れ（項目ごと）:
 *   1. in_progress になったら: 過去に完了済みなら区間をリセットし、開始時の統計と時刻を記録
 *   2. completed になったら: 開始時の統計との差分、開始〜終了のツール時間を求めて終了時刻と共に記録
 *   3. 完了したキーを completedKeys に入れ、直前の状態を更新
 */
export function computeTodoDetails(
  messages: readonly Message[],
): Map<string, TodoDetail> {
  const result = new Map<string, TodoDetail>();
  const lastStatus = new Map<string, TodoItem['status']>();
  const startStatsByKey = new Map<string, TodoStatsSnapshot | undefined>();
  // Keys that have reached `completed`. Going active again afterwards (directly,
  // or via an intervening `pending`) is a re-activation that must start a fresh
  // window rather than diff against the prior completion's baseline.
  // （訳）`completed` に到達したキー。その後に再びアクティブになる（直接、または間に `pending` を挟んで）のは
  // 再アクティブ化であり、前回の完了の基準値と比較するのではなく、新しい区間を始めなければならない。
  const completedKeys = new Set<string>();
  const toolSpans = collectToolSpans(messages);

  // 【補足】キーに対応する詳細オブジェクトを取得し、無ければ作って登録する（get-or-create）。
  const ensure = (stateKey: string): TodoDetail => {
    let detail = result.get(stateKey);
    if (!detail) {
      detail = {};
      result.set(stateKey, detail);
    }
    return detail;
  };

  for (const message of messages) {
    for (const { todos, stats, timestamp: ts } of todoSnapshotsOf(message)) {
      for (const todo of todos) {
        const stateKey = todoStateKey(todo);
        const prev = lastStatus.get(stateKey);
        if (todo.status === 'in_progress' && prev !== 'in_progress') {
          // Re-activated after a completion (a reopened task, or a new task
          // reusing a positional `plan-N` id) — reset so its window diffs
          // against its own start, not the prior completion's far-earlier
          // boundary, which would render a window spanning both with wildly
          // inflated token/time numbers. Keyed on "ever completed" so an
          // intervening `pending` (completed → pending → in_progress) still
          // resets, while a pause/resume that never completed
          // (in_progress → pending → in_progress) keeps its first baseline.
          // （訳）完了後に再アクティブ化された（タスクが再開された、または位置ベースの `plan-N` id を再利用した
          // 新しいタスク）— リセットして、区間が前回の完了よりずっと前の境界ではなく自分自身の開始と比較される
          // ようにする。そうしないと両方にまたがる区間になり、トークン/時間の数値が大きく膨らんでしまう。
          // 「一度でも完了したか」をキーにするので、間に `pending` を挟んでも（completed → pending → in_progress）
          // リセットされる一方、完了せずに一時停止/再開した場合（in_progress → pending → in_progress）は
          // 最初の基準値を保つ。
          if (completedKeys.has(stateKey)) {
            completedKeys.delete(stateKey);
            startStatsByKey.delete(stateKey);
            result.delete(stateKey);
          }
          // First start *with stats* wins: record the baseline for the resource
          // diff even when this message has no timestamp. Checking the stored
          // value (not `Map.has`) lets a real snapshot upgrade a baseline that a
          // stats-less start (e.g. a plain `plan` message) recorded as
          // `undefined`, which `has` would otherwise treat as already set.
          // （訳）「統計付きの」最初の開始を採用する: このメッセージに時刻が無くても、リソース差分の基準値は
          // 記録する。`Map.has` ではなく格納値を確認することで、統計の無い開始（例: 単純な `plan` メッセージ）が
          // `undefined` として記録した基準値を、本物のスナップショットで上書きできる。`has` だと設定済みと
          // みなされてしまう。
          if (startStatsByKey.get(stateKey) === undefined) {
            startStatsByKey.set(stateKey, stats);
            if (ts !== undefined) ensure(stateKey).startTs = ts;
          }
        } else if (
          todo.status === 'completed' &&
          prev !== 'completed' &&
          prev !== undefined
        ) {
          const startStats = startStatsByKey.get(stateKey);
          const tokenDiff =
            startStats && stats ? diffStats(startStats, stats) : undefined;
          const startTs = result.get(stateKey)?.startTs;
          const toolTimeMs =
            startTs !== undefined && ts !== undefined
              ? sumToolTimeInWindow(toolSpans, startTs, ts)
              : undefined;
          const resources = buildResources(tokenDiff, toolTimeMs);
          if (ts !== undefined || resources) {
            const detail = ensure(stateKey);
            if (ts !== undefined) detail.endTs = ts;
            if (resources) detail.resources = resources;
          }
        }
        if (todo.status === 'completed') completedKeys.add(stateKey);
        lastStatus.set(stateKey, todo.status);
      }
    }
  }

  return result;
}

// 【補足】以下は外部データ（unknown）を安全に読むための小さなヘルパー群。
//   getTodoArray : record.todos が配列なら返す
//   getTodoStatus / getTodoPriority : 既知の値だけを通し、それ以外は既定値/undefined
//   getRecord    : 配列でないオブジェクトなら Record として返す
//   getString    : 空でない文字列なら返す
//   getStringArray : すべて文字列の配列なら返す
function getTodoArray(
  record: Record<string, unknown> | undefined,
): readonly unknown[] | undefined {
  const todos = record?.['todos'];
  return Array.isArray(todos) ? todos : undefined;
}

function getTodoStatus(value: string | undefined): TodoItem['status'] {
  return value === 'completed' || value === 'in_progress' || value === 'pending'
    ? value
    : 'pending';
}

function getTodoPriority(
  value: string | undefined,
): TodoItem['priority'] | undefined {
  return value === 'high' || value === 'medium' || value === 'low'
    ? value
    : undefined;
}

function getRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function getString(
  record: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  const value = record?.[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function getStringArray(
  record: Record<string, unknown> | undefined,
  key: string,
): string[] | undefined {
  const value = record?.[key];
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
    ? value
    : undefined;
}

// 【補足】ツール呼び出しの rawOutput.plan.id（TODO が属する計画の ID）を返す。無ければ null。
export function getTodoPlanId(tool: ACPToolCall): string | null {
  const rawOutput = getRecord(tool.rawOutput);
  const plan = getRecord(rawOutput?.['plan']);
  return getString(plan, 'id') ?? null;
}
