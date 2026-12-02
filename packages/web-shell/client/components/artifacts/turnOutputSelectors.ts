// 【補足】このファイルの役割: 会話メッセージ列（Message[]）から「ターンごとの成果物」を導く
// セレクター（純粋関数）群。ターン = ユーザー発話（user / user_shell）から次のユーザー発話までの区間で、
// ターン ID にはそのユーザーメッセージの id を使う。
// - getArtifactsByTurn: daemon が保持する成果物（artifact）を、それを生んだターンに対応付ける
// - getFileChangesByTurn: write_file / edit ツールの実行結果から、ターンごとの変更ファイルと差分・行数を集計
// - getScheduledTasksByTurn / enrichScheduledTasksByTurn: cron_create ツールで作られた予約タスクを集める
// - getToolFilePath: ツール呼び出しから対象ファイルパスを取り出す
// 主な呼び出し元: App.tsx、ChatPane.tsx、SubagentDetail.tsx、useWorkspaceFileChanges.ts、
// messages/ToolFilePreviewButton.tsx。結果は TurnOutputs.tsx（ターン出力の表示）で描画される。
import type { DaemonSessionArtifact } from '@qwen-code/sdk/daemon';
import type { ACPToolCall, Message } from '../../adapters/types';
import { parseUnifiedDiff } from '../../utils/unifiedDiff';
import type {
  TurnOutputFileChange,
  TurnOutputScheduledTask,
} from './TurnOutputs';
import { scheduledTaskRuntimeKey } from '../dialogs/scheduledTasksSchedule';
import { isSamePath, normalizePath, stripWorkspacePath } from './artifactUtils';

// 【補足】ツール呼び出しに関係する ID（自身の callId、親の callId、サブツールの ID を再帰的に）を重複なく集める。
function getToolCallIds(tool: ACPToolCall): string[] {
  const ids = new Set<string>();
  if (tool.callId) ids.add(tool.callId);
  if (tool.parentToolCallId) ids.add(tool.parentToolCallId);
  for (const subTool of tool.subTools ?? []) {
    for (const id of getToolCallIds(subTool)) ids.add(id);
  }
  return Array.from(ids);
}

// 【補足】「この成果物はこのターンで報告された」という参照情報。record_artifact ツールの引数や、
// アシスタントメッセージの reportedArtifacts から作る。成果物の特定には workspacePath・managedId・url の
// いずれかを使う。
interface RecordArtifactReference {
  turnId: string;
  callId?: string;
  workspacePath?: string;
  managedId?: string;
  url?: string;
}

// 【補足】成果物をターン ID ごとにまとめた Map を返す。手順:
// 1. メッセージを順に走査し、ツール呼び出し ID → ターン ID の対応表と、成果物参照の一覧を作る。
//    最初のユーザー発話より前のメッセージは、そのメッセージ自身の id をターン ID とする。
// 2. 各成果物について、参照（パス・managedId・URL の一致）からターンを決める。参照が無いか、
//    ワークスペースのファイル成果物なら、toolCallId（最後に書き込んだツール呼び出し）のターンにも入れる。
// 3. 同じターンで同一成果物を重複させない。
// 4. ローカル保存済みスナップショット（web_preview_snapshot）と同じ file:// URL を持つ公開成果物は重複として除く。
export function getArtifactsByTurn(
  messages: readonly Message[],
  artifacts: readonly DaemonSessionArtifact[],
  workspaceCwd?: string,
): ReadonlyMap<string, readonly DaemonSessionArtifact[]> {
  const toolCallTurn = new Map<string, string>();
  const recordArtifactReferences: RecordArtifactReference[] = [];
  let currentTurnId: string | null = null;
  for (const message of messages) {
    if (message.role === 'user' || message.role === 'user_shell') {
      currentTurnId = message.id;
      continue;
    }
    if (!currentTurnId) currentTurnId = message.id;
    if (message.role === 'assistant') {
      for (const artifact of message.reportedArtifacts ?? []) {
        recordArtifactReferences.push({
          turnId: currentTurnId,
          workspacePath: artifact.workspacePath,
        });
      }
    }
    if (message.role !== 'tool_group') continue;
    for (const tool of message.tools) {
      for (const id of getToolCallIds(tool)) {
        toolCallTurn.set(id, currentTurnId);
      }
      collectRecordArtifactReferences(
        tool,
        currentTurnId,
        recordArtifactReferences,
      );
    }
  }

  const byTurn = new Map<string, DaemonSessionArtifact[]>();
  for (const artifact of artifacts) {
    const turnIds = getRecordArtifactTurnIds(
      recordArtifactReferences,
      artifact,
      workspaceCwd,
    );
    // A workspace file's toolCallId follows its latest agent write, so it
    // joins that turn as well as the turns that recorded it.
    // ワークスペースファイルの toolCallId は、エージェントによる最新の書き込みを指すので、
    // それを記録したターンに加えて、その書き込みのターンにも加える。
    if (
      artifact.toolCallId &&
      (turnIds.size === 0 || artifact.storage === 'workspace')
    ) {
      const turnId = toolCallTurn.get(artifact.toolCallId);
      if (turnId) turnIds.add(turnId);
    }
    for (const turnId of turnIds) {
      const list = byTurn.get(turnId);
      if (list) {
        if (!list.some((item) => item.id === artifact.id)) list.push(artifact);
      } else {
        byTurn.set(turnId, [artifact]);
      }
    }
  }
  for (const [turnId, list] of byTurn) {
    const savedUrls = new Set(
      list
        .filter(
          (artifact) =>
            artifact.metadata?.['artifactType'] === 'web_preview_snapshot',
        )
        .map((artifact) => artifact.metadata?.['publishedUrl']),
    );
    byTurn.set(
      turnId,
      list.filter(
        (artifact) =>
          artifact.metadata?.['artifactType'] === 'web_preview_snapshot' ||
          artifact.storage !== 'published' ||
          !artifact.url ||
          // Only a file:// publication is indistinguishable from its saved
          // twin: the preview cannot frame it either way. A browser-openable
          // live card opens the hosted page, so it is not a duplicate.
          // file:// で公開されたものだけは、保存済みの双子（スナップショット）と見分けがつかない（どちらにせよ
          // プレビューで枠内表示できない）。ブラウザーで開ける（http/https の）ライブカードはホストされた
          // ページを開くので、重複ではない。
          /^https?:/i.test(artifact.url) ||
          !savedUrls.has(artifact.url),
      ),
    );
  }
  return byTurn;
}

// 【補足】完了した（または状態不明の）record_artifact ツール呼び出しから成果物参照を集める（サブツールも再帰）。
function collectRecordArtifactReferences(
  tool: ACPToolCall,
  turnId: string,
  references: RecordArtifactReference[],
) {
  if (
    tool.toolName.toLowerCase() === 'record_artifact' &&
    (!tool.status || tool.status === 'completed')
  ) {
    references.push({
      turnId,
      callId: tool.callId,
      workspacePath: getStringField(tool.args, 'workspacePath'),
      managedId: getStringField(tool.args, 'managedId'),
      url: getStringField(tool.args, 'url'),
    });
  }
  for (const subTool of tool.subTools ?? []) {
    collectRecordArtifactReferences(subTool, turnId, references);
  }
}

// 【補足】成果物に一致する参照のターン ID 集合を返す。一致の判定順:
// (1) ワークスペースパスが同一、(2) 参照パスが成果物パスの親ディレクトリで、かつ toolCallId が
// 無いか参照の callId と一致（ディレクトリ単位で記録された成果物向け）、(3) managedId が一致、(4) URL が一致。
function getRecordArtifactTurnIds(
  references: readonly RecordArtifactReference[],
  artifact: DaemonSessionArtifact,
  workspaceCwd?: string,
) {
  const turnIds = new Set<string>();
  for (const reference of references) {
    if (reference.workspacePath && artifact.workspacePath) {
      if (
        isSameWorkspacePath(
          reference.workspacePath,
          artifact.workspacePath,
          workspaceCwd,
        )
      ) {
        turnIds.add(reference.turnId);
        continue;
      }
      if (
        isSameWorkspacePathOrChild(
          reference.workspacePath,
          artifact.workspacePath,
          workspaceCwd,
        ) &&
        (!artifact.toolCallId || artifact.toolCallId === reference.callId)
      ) {
        turnIds.add(reference.turnId);
        continue;
      }
    }
    if (reference.managedId && reference.managedId === artifact.managedId) {
      turnIds.add(reference.turnId);
      continue;
    }
    if (reference.url && reference.url === artifact.url) {
      turnIds.add(reference.turnId);
    }
  }
  return turnIds;
}

// 【補足】ターン ID → 変更ファイル一覧 の Map を返す。各ツール呼び出し（サブツール含む）から
// getFileChange() で変更情報を作り、同じファイルへの複数回の変更は upsertFileChange() で 1 件に統合する。
// そのターンの成果物と同じパスなら isArtifact=true にする（UI で成果物として目印を付けるため）。
// useWorkspaceFileChanges.ts から呼ばれ、その後ワークスペース外/.gitignore 対象のパスが除外される。
export function getFileChangesByTurn(
  messages: readonly Message[],
  artifactsByTurn: ReadonlyMap<string, readonly DaemonSessionArtifact[]>,
  workspaceCwd?: string,
): ReadonlyMap<string, readonly TurnOutputFileChange[]> {
  const byTurn = new Map<string, TurnOutputFileChange[]>();
  let currentTurnId: string | null = null;
  for (const message of messages) {
    if (message.role === 'user' || message.role === 'user_shell') {
      currentTurnId = message.id;
      continue;
    }
    if (!currentTurnId) currentTurnId = message.id;
    if (message.role !== 'tool_group') continue;
    const artifactPaths = new Set(
      (artifactsByTurn.get(currentTurnId) ?? [])
        .map((artifact) => normalizePath(artifact.workspacePath))
        .filter((path): path is string => Boolean(path)),
    );
    for (const tool of message.tools) {
      collectFileChanges(
        tool,
        currentTurnId,
        artifactPaths,
        byTurn,
        workspaceCwd,
      );
    }
  }
  return byTurn;
}

// 【補足】予約タスクの「現在の状態」のスナップショット。taskStatusById はタスク ID → 'active' | 'paused'。
// hasLiveDurableSnapshot / hasLiveSessionSnapshot は、永続（durable）タスク・セッション内タスクの
// 最新一覧を取得できているかどうか。
export interface SessionScheduledTaskLiveSnapshots {
  taskStatusById: ReadonlyMap<string, 'active' | 'paused'>;
  hasLiveDurableSnapshot: boolean;
  hasLiveSessionSnapshot: boolean;
}

// 【補足】ターンごとの予約タスク（作成時の記録）に、現在の状態（liveStatus）を付け加えた新しい Map を返す。
// 最新の状態を 1 つも取得できていなければ元の Map をそのまま返す（無駄な再生成を避ける）。
// 永続タスクは ID そのもの、セッション内タスクは scheduledTaskRuntimeKey() で作るキーで照合する。
export function enrichScheduledTasksByTurn(
  byTurn: ReadonlyMap<string, readonly TurnOutputScheduledTask[]>,
  live: SessionScheduledTaskLiveSnapshots,
): ReadonlyMap<string, readonly TurnOutputScheduledTask[]> {
  if (
    byTurn.size === 0 ||
    (!live.hasLiveDurableSnapshot && !live.hasLiveSessionSnapshot)
  ) {
    return byTurn;
  }
  const next = new Map<string, readonly TurnOutputScheduledTask[]>();
  for (const [turnId, items] of byTurn) {
    next.set(
      turnId,
      items.map((item) => {
        const status = live.taskStatusById.get(
          item.durable
            ? item.id
            : scheduledTaskRuntimeKey({
                scope: 'session',
                source: 'cron',
                id: item.id,
              }),
        );
        if (status) return { ...item, liveStatus: status };
        // Absence is not a cancellation event: durable filtering, a consumed
        // one-shot, an expired recurring job and task-owner changes all look
        // identical in this list. Keep the historical creation snapshot.
        // 一覧に無いことはキャンセルを意味しない。永続タスクの絞り込み、実行済みの単発タスク、期限切れの
        // 定期ジョブ、タスク所有者の変更は、この一覧ではすべて同じ（存在しない）に見える。
        // そのため作成時の履歴スナップショットをそのまま残す。
        return item;
      }),
    );
  }
  return next;
}

// 【補足】cron_create ツールの完了済み呼び出しから、ターンごとに作成された予約タスクを集める。
export function getScheduledTasksByTurn(
  messages: readonly Message[],
): ReadonlyMap<string, readonly TurnOutputScheduledTask[]> {
  const byTurn = new Map<string, TurnOutputScheduledTask[]>();
  let currentTurnId: string | null = null;
  for (const message of messages) {
    if (message.role === 'user' || message.role === 'user_shell') {
      currentTurnId = message.id;
      continue;
    }
    if (!currentTurnId) currentTurnId = message.id;
    if (message.role !== 'tool_group') continue;
    for (const tool of message.tools) {
      collectScheduledTasks(tool, currentTurnId, byTurn);
    }
  }
  return byTurn;
}

function collectScheduledTasks(
  tool: ACPToolCall,
  turnId: string,
  byTurn: Map<string, TurnOutputScheduledTask[]>,
) {
  const task = getScheduledTask(tool);
  if (task) {
    const list = byTurn.get(turnId);
    if (list) {
      list.push(task);
    } else {
      byTurn.set(turnId, [task]);
    }
  }
  for (const subTool of tool.subTools ?? []) {
    collectScheduledTasks(subTool, turnId, byTurn);
  }
}

// 【補足】1 つのツール呼び出しを予約タスクの記録に変換する。完了済みの cron_create で、エラーが無く、
// cron 式と prompt があるものだけが対象。タスク ID はツール出力のテキスト（例: "Scheduled recurring job abc ..."）
// から getCronTaskId() で抜き出し、取れなければ callId で代用する。title は prompt の 1 行目（36 文字まで）。
// durable（永続）かつ sessionMode が 'current' でない場合は、どのセッションにも紐付かない作成として印を付ける。
function getScheduledTask(tool: ACPToolCall): TurnOutputScheduledTask | null {
  if (tool.status !== 'completed') return null;
  if (tool.toolName.toLowerCase() !== 'cron_create') return null;
  const raw = getRawOutputRecord(tool);
  if (raw?.error) return null;
  const cron = getStringField(tool.args, 'cron');
  const prompt = getStringField(tool.args, 'prompt');
  if (!cron || !prompt) return null;
  const outputText =
    getStringField(raw, 'returnDisplay') ??
    getStringField(raw, 'llmContent') ??
    (typeof tool.rawOutput === 'string' ? tool.rawOutput : undefined);
  const display = outputText ? getFirstLine(outputText) : undefined;
  const durable = getBooleanField(tool.args, 'durable') ?? false;
  const sessionMode = getStringField(tool.args, 'sessionMode');
  return {
    id: outputText ? (getCronTaskId(outputText) ?? tool.callId) : tool.callId,
    toolCallId: tool.callId,
    title: getScheduledTaskTitle(prompt),
    cron,
    prompt,
    recurring: getBooleanField(tool.args, 'recurring') ?? true,
    durable,
    ...(durable && sessionMode !== 'current' ? { unboundCreation: true } : {}),
    ...(display ? { display } : {}),
  };
}

function collectFileChanges(
  tool: ACPToolCall,
  turnId: string,
  artifactPaths: ReadonlySet<string>,
  byTurn: Map<string, TurnOutputFileChange[]>,
  workspaceCwd?: string,
) {
  const change = getFileChange(tool, artifactPaths, workspaceCwd);
  if (change) {
    const list = byTurn.get(turnId);
    if (list) {
      upsertFileChange(list, change);
    } else {
      byTurn.set(turnId, [change]);
    }
  }
  for (const subTool of tool.subTools ?? []) {
    collectFileChanges(subTool, turnId, artifactPaths, byTurn, workspaceCwd);
  }
}

// 【補足】完了済みの write_file / edit 呼び出しを 1 件の変更情報（TurnOutputFileChange）に変換する。
// 対象パス、作成/変更の別、差分（diffs）、追加/削除行数を求める。行数が算出できない場合は省略する。
function getFileChange(
  tool: ACPToolCall,
  artifactPaths: ReadonlySet<string>,
  workspaceCwd?: string,
): TurnOutputFileChange | null {
  if (tool.status !== 'completed') return null;
  const toolName = tool.toolName.toLowerCase();
  if (toolName !== 'write_file' && toolName !== 'edit') return null;
  const filePath = getToolFilePath(tool);
  if (!filePath) return null;
  const normalizedPath = normalizePath(filePath);
  const status = inferFileChangeStatus(tool);
  const diffs = getFileChangeDiffs(tool);
  const lineStats = getFileChangeLineStats(diffs);
  return {
    path: filePath,
    status,
    toolCallId: tool.callId,
    isArtifact: Array.from(artifactPaths).some((artifactPath) =>
      isSameWorkspacePath(normalizedPath, artifactPath, workspaceCwd),
    ),
    ...(lineStats
      ? { additions: lineStats.additions, deletions: lineStats.deletions }
      : {}),
    diffs,
  };
}

// 【補足】ツール呼び出しの対象ファイルパスを取り出す。優先順: 引数の file_path / filePath / path、
// 次に content 内の path、最後に locations の先頭。ツールや ACP 実装によって格納場所が違うための吸収処理。
export function getToolFilePath(tool: ACPToolCall): string | undefined {
  const fromArgs = getStringContentField(
    tool.args,
    'file_path',
    'filePath',
    'path',
  );
  if (fromArgs !== undefined && fromArgs.length > 0) return fromArgs;
  for (const content of tool.content ?? []) {
    if (content.path) return content.path;
  }
  return tool.locations?.[0]?.file;
}

// 【補足】record から、指定キーのうち最初に見つかった「空白以外を含む文字列」を返す（`...keys` は可変長引数で Java の String... に相当）。
function getStringField(
  record: Record<string, unknown> | undefined,
  ...keys: string[]
): string | undefined {
  if (!record) return undefined;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) return value;
  }
  return undefined;
}

// 【補足】getStringField と違い、空文字も有効な値として返す（ファイル内容は空でも意味があるため）。
function getStringContentField(
  record: Record<string, unknown> | undefined,
  ...keys: string[]
): string | undefined {
  if (!record) return undefined;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string') return value;
  }
  return undefined;
}

// 【補足】作成（created）か変更（modified）かを推定する。write_file は常に created 扱い。edit は
// ツール出力の表示テキストに「created new file」等の文言があれば created（新規ファイルへの edit）。
// 【推測】write_file が既存ファイルを上書きした場合も created と表示される簡略化。
function inferFileChangeStatus(
  tool: ACPToolCall,
): TurnOutputFileChange['status'] {
  if (tool.toolName.toLowerCase() === 'write_file') return 'created';
  const raw = getRawOutputRecord(tool);
  const output = (getStringField(raw, 'returnDisplay') ?? '').toLowerCase();
  if (
    output.includes('created new file') ||
    output.includes('successfully created') ||
    output.includes('created and wrote')
  ) {
    return 'created';
  }
  return 'modified';
}

// 【補足】差分一覧から追加/削除行数を求める。最後の差分がファイル全体の内容（fullContent）なら、
// その前後の全文を比較して数える。そうでなければ各差分を全文比較または unified diff の解析で数えて合計し、
// どれか 1 つでも数えられなければ undefined（不正確な数字を出さない）。
function getFileChangeLineStats(diffs: TurnOutputFileChange['diffs']):
  | {
      additions: number;
      deletions: number;
    }
  | undefined {
  const fullDiff = getFinalFullContentDiff(diffs);
  if (fullDiff) return countChangedLines(fullDiff.oldText, fullDiff.newText);
  if (diffs.length === 0) return undefined;
  const total = { additions: 0, deletions: 0 };
  for (const diff of diffs) {
    const stats = diff.fullContent
      ? countChangedLines(diff.oldText, diff.newText)
      : diff.fileDiff
        ? parseUnifiedDiff(diff.fileDiff)
        : undefined;
    if (!stats) return undefined;
    total.additions += stats.additions;
    total.deletions += stats.deletions;
  }
  return total;
}

// 【補足】ツール呼び出しから差分情報を取り出す。優先順:
// 1. rawOutput の originalContent / newContent（変更前後の全文）
// 2. rawOutput の fileDiff（unified diff 文字列）
// 3. content 内の type: 'diff' 要素（ACP の差分コンテンツ）
// 4. write_file なら引数の content（新規全文、変更前は空とみなす）
function getFileChangeDiffs(tool: ACPToolCall): TurnOutputFileChange['diffs'] {
  const raw = getRawOutputRecord(tool);
  const originalContent = getStringContentField(raw, 'originalContent');
  const newContent = getStringContentField(raw, 'newContent');
  if (originalContent !== undefined || newContent !== undefined) {
    return [
      {
        oldText: originalContent ?? '',
        newText: newContent ?? '',
        fileDiff: getStringField(raw, 'fileDiff'),
        fullContent: true,
      },
    ];
  }
  const fileDiff = getStringField(raw, 'fileDiff');
  if (fileDiff) return [{ oldText: '', newText: '', fileDiff }];

  const diffs = [];
  for (const content of tool.content ?? []) {
    if (content.type !== 'diff') continue;
    diffs.push({
      oldText: content.oldText ?? '',
      newText: content.newText ?? '',
    });
  }
  if (diffs.length > 0) return diffs;
  if (tool.toolName.toLowerCase() === 'write_file') {
    const newText = getStringContentField(tool.args, 'content', 'newText');
    return newText !== undefined
      ? [{ oldText: '', newText, fullContent: true }]
      : [];
  }
  return [];
}

// 【補足】rawOutput がオブジェクトならキー参照できる Record として返す（文字列や null なら undefined）。
function getRawOutputRecord(
  tool: ACPToolCall,
): Record<string, unknown> | undefined {
  return tool.rawOutput && typeof tool.rawOutput === 'object'
    ? (tool.rawOutput as Record<string, unknown>)
    : undefined;
}

function getBooleanField(
  record: Record<string, unknown> | undefined,
  key: string,
) {
  const value = record?.[key];
  return typeof value === 'boolean' ? value : undefined;
}

function getFirstLine(text: string) {
  return text
    .split(/\r\n|\r|\n/)
    .map((line) => line.trim())
    .find(Boolean);
}

// 【補足】cron_create の出力テキストからタスク ID を抜き出す。対応する形式（大文字小文字は区別しない）:
// "Scheduled recurring job <id>" / "Scheduled one-shot task <id>" / "Scheduled <id> (" 。
function getCronTaskId(text: string) {
  const match = text.match(
    /\bScheduled\s+(?:(?:recurring job|one-shot task)\s+([a-z0-9_-]+)\b|([a-z0-9_-]+)\s*\()/i,
  );
  return match?.[1] ?? match?.[2];
}

function getScheduledTaskTitle(prompt: string) {
  const firstLine = getFirstLine(prompt) ?? prompt.trim();
  return firstLine.length > 36 ? `${firstLine.slice(0, 36)}...` : firstLine;
}

// 【補足】同じファイル（正規化パスで比較）の変更が既にあれば統合し、無ければ追加する（upsert = update or insert）。
// 統合時は: 差分を連結（全文差分同士なら最初の変更前〜最後の変更後に圧縮）、行数を再計算、どちらかが
// created なら created、どちらかが成果物なら isArtifact=true。古い行数は分割代入で取り除いてから再設定する
// （`_existingAdditions` の先頭 `_` は「使わない変数」を示す慣習）。
function upsertFileChange(
  list: TurnOutputFileChange[],
  change: TurnOutputFileChange,
) {
  const normalizedChangePath = normalizePath(change.path);
  const index = list.findIndex(
    (existing) => normalizePath(existing.path) === normalizedChangePath,
  );
  if (index < 0) {
    list.push(change);
    return;
  }
  const existing = list[index]!;
  const {
    additions: _existingAdditions,
    deletions: _existingDeletions,
    ...existingWithoutLineStats
  } = existing;
  const diffs = mergeFileDiffs(existing.diffs, change.diffs);
  const lineStats = getFileChangeLineStats(diffs);
  list[index] = {
    ...existingWithoutLineStats,
    status:
      existing.status === 'created' || change.status === 'created'
        ? 'created'
        : 'modified',
    isArtifact: existing.isArtifact || change.isArtifact,
    ...(lineStats
      ? { additions: lineStats.additions, deletions: lineStats.deletions }
      : {}),
    diffs,
  };
}

// 【補足】差分を連結する。すべてが全文差分なら、最初の変更前テキストと最後の変更後テキストの 1 件にまとめる
// （途中経過ではなくターン全体での正味の変更を見せるため）。`diffs.at(-1)` は末尾要素の取得。
function mergeFileDiffs(
  existingDiffs: TurnOutputFileChange['diffs'],
  nextDiffs: TurnOutputFileChange['diffs'],
): TurnOutputFileChange['diffs'] {
  const diffs = [...existingDiffs, ...nextDiffs];
  if (!diffs.every((diff) => diff.fullContent)) return diffs;
  const firstFullDiff = diffs[0];
  const lastFullDiff = diffs.at(-1);
  if (!firstFullDiff || !lastFullDiff) return diffs;
  return [
    {
      oldText: firstFullDiff.oldText,
      newText: lastFullDiff.newText,
      fullContent: true,
    },
  ];
}

function getFinalFullContentDiff(diffs: TurnOutputFileChange['diffs']) {
  const finalDiff = diffs.at(-1);
  return finalDiff?.fullContent ? finalDiff : undefined;
}

// Counts changed lines as a multiset difference rather than an exact LCS
// alignment: O(n+m) is fast enough for any file size (a 1000-line LCS is
// already ~1M comparisons), and for display stats it only miscounts when
// identical lines move to a different position.
// 変更行数を、厳密な LCS（最長共通部分列）による対応付けではなく多重集合（multiset）の差として数える。
// O(n+m) なのでどんなサイズのファイルでも十分速く（1000 行の LCS でもすでに約 100 万回の比較になる）、
// 表示用の統計としては、同一の行が別の位置へ移動した場合にだけ数え間違える。
// 【補足】例: 旧 [a,b,c]、新 [a,c,d] → 共通 2 行（a,c）なので 追加 1・削除 1。
function countChangedLines(oldText: string, newText: string) {
  const oldLines = splitDiffLines(oldText);
  const newLines = splitDiffLines(newText);
  const oldLineCounts = new Map<string, number>();
  for (const line of oldLines) {
    oldLineCounts.set(line, (oldLineCounts.get(line) ?? 0) + 1);
  }
  let commonLines = 0;
  for (const line of newLines) {
    const count = oldLineCounts.get(line) ?? 0;
    if (count > 0) {
      commonLines++;
      oldLineCounts.set(line, count - 1);
    }
  }
  return {
    additions: newLines.length - commonLines,
    deletions: oldLines.length - commonLines,
  };
}

// 【補足】テキストを行に分割する。末尾の改行 1 つは取り除き（最終行の後に空行を数えないため）、CRLF / CR / LF のいずれにも対応する。
function splitDiffLines(text: string) {
  if (!text) return [];
  return text.replace(/\r?\n$/, '').split(/\r\n|\r|\n/);
}

function isSameWorkspacePath(
  left: string,
  right: string,
  workspaceCwd?: string,
) {
  return isSamePath(left, right, workspaceCwd);
}

// 【補足】child が parent と同じパスか、parent ディレクトリ配下にあるかを判定する（ワークスペースの接頭辞は除いて比較）。
function isSameWorkspacePathOrChild(
  parent: string,
  child: string,
  workspaceCwd?: string,
) {
  if (isSamePath(parent, child, workspaceCwd)) {
    return true;
  }
  const normalizedParent = stripWorkspacePath(parent, workspaceCwd);
  const normalizedChild = stripWorkspacePath(child, workspaceCwd);
  return (
    Boolean(normalizedParent) &&
    normalizedChild.startsWith(`${normalizedParent}/`)
  );
}
