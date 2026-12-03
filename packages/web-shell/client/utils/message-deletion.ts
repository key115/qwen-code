import { randomUUID } from './random-uuid.js';
import type {
  DaemonTranscriptBlock,
  DaemonTranscriptStore,
} from '@qwen-code/sdk/daemon';
import type { Message } from '../adapters/types.js';

// 【補足】このファイルの役割: 会話履歴から「メッセージ（1 往復分のまとまり）を削除する」機能の補助ロジック。
// 主な呼び出し元: hooks/useMessageDeletion.ts（削除 UI の状態管理と削除 API 呼び出し）、
// components/ChatPane.tsx（ローカルコマンド実行の開始登録）。
// 用語:
// - 削除グループ（MessageDeletionGroup）: 一緒に削除される単位。ユーザーのプロンプトと、それに続く
//   アシスタント応答・思考・ツール呼び出しなどをまとめたもの。サーバー側の記録 ID（recordIds）や
//   プロンプト ID で識別する。
// - ローカルコマンドのブロック: /stats など、ブラウザ内だけで生成された表示（サーバーに保存されない）。
//   サーバーから履歴を再読み込みすると消えてしまうので、削除後の再読み込みで元の位置に戻す処理が必要になる。
// 削除の全体の流れ（hooks/useMessageDeletion.ts）:
// 1. removeDeletedMessageBlocks で、画面上のストアから該当ブロックを即座に取り除く（楽観的更新）。
// 2. サーバーからセッションを再読み込み（reloadSession）する。
// 3. restoreLocalDeletionBlocks で、再読み込みで消えたローカルコマンドのブロックを元の位置に差し戻す。

// 【補足】削除グループの定義。promptId（単数）と promptIds（複数）の両方を受け付ける。
export interface MessageDeletionGroup {
  id: string;
  promptId?: string;
  promptIds?: string[];
  recordIds: string[];
}

// 【補足】表示用メッセージ ID → 削除グループ ID の対応表を作る（UI でどのメッセージをまとめて選択・削除するかに使う）。
// 手順:
// 1. プロンプト ID → グループ、記録 ID → グループの逆引き Map を作る。
// 2. メッセージを順に走査し、ローカルコマンド ID / プロンプト ID / 元の記録 ID のいずれかから
//    明示的なグループ（explicit）を探す。
// 3. ユーザーメッセージ、または明示的なグループを持つメッセージで「現在のグループ」（current）を更新する。
// 4. アシスタント応答・思考・ツール・エラー・キャンセル表示など、プロンプト ID を持たない後続メッセージは
//    直前のユーザーメッセージのグループ（current）を引き継ぐ。
export function messageDeletionGroups(
  messages: readonly Message[],
  groups: readonly MessageDeletionGroup[],
): Map<string, string> {
  const byPrompt = new Map(
    groups.flatMap((group) =>
      [
        ...new Set([
          ...(group.promptIds ?? []),
          ...(group.promptId ? [group.promptId] : []),
        ]),
      ].map((id) => [id, group.id] as const),
    ),
  );
  const byRecord = new Map(
    groups.flatMap((group) =>
      group.recordIds.map((id) => [id, group.id] as const),
    ),
  );
  const result = new Map<string, string>();
  let current: string | undefined;
  for (const message of messages) {
    const explicit =
      message.localCommandId ??
      (message.promptId ? byPrompt.get(message.promptId) : undefined) ??
      message.sourceRecordIds?.map((id) => byRecord.get(id)).find(Boolean);
    if (message.role === 'user' && !message.localCommandId) current = explicit;
    if (explicit && !message.localCommandId) current = explicit;
    // A different, unmapped prompt must never inherit a neighbouring group.
    // 対応付けのない別のプロンプトが、隣のグループを引き継ぐことがあってはならない
    // （そのため promptId を持つメッセージは引き継ぎ対象外にしている）。
    const inherits =
      ['assistant', 'thinking', 'tool_group', 'error'].includes(message.role) ||
      (message.role === 'system' && message.source === 'prompt_cancelled');
    const group =
      explicit ?? (!message.promptId && inherits ? current : undefined);
    if (group) result.set(message.id, group);
  }
  return result;
}

// 【補足】ローカルコマンドのメッセージから、ローカルコマンド ID ごとの削除グループ（記録 ID なし）を作る。
// サーバーに記録がないので、削除はブラウザ内の表示を消すだけで済む。
export function localMessageDeletionGroups(messages: readonly Message[]) {
  return [
    ...new Set(
      messages.flatMap((message) =>
        message.localCommandId ? [message.localCommandId] : [],
      ),
    ),
  ].map((id) => ({ id, recordIds: [] }));
}

// 【補足】会話履歴ブロックのうち、ローカルコマンド由来のもの（meta.localCommandId を持つか、
// promptId が 'local-command:' で始まる）だけを返す。
export function localDeletionBlocks(blocks: readonly DaemonTranscriptBlock[]) {
  return blocks.filter((block) => {
    const meta = 'meta' in block ? block.meta : undefined;
    return (
      typeof meta?.['localCommandId'] === 'string' ||
      block.promptId?.startsWith('local-command:')
    );
  });
}

// 【補足】削除されたグループ/プロンプトに属するブロックを、画面上のストアから取り除く（サーバーの
// 再読み込みを待たずに即座に表示から消すため）。
// ブロックを前から順に見て、
// - ローカルコマンドのブロックは常に残す（後で restoreLocalDeletionBlocks が位置を調整する）。
// - ユーザー入力やプロンプト ID を持つブロックに来るたびに「削除中か」（removing）を判定し直す。
// - 削除中の区間にある応答系ブロック（assistant / thought / tool など）は一緒に削除する。
// 最後に、アクティブなブロック ID が消えていれば undefined に戻してストアを差し替える。
export function removeDeletedMessageBlocks(
  store: DaemonTranscriptStore,
  deletedGroupIds: readonly string[],
  deletedPromptIds: readonly string[],
) {
  const groups = new Set(deletedGroupIds);
  const prompts = new Set(deletedPromptIds);
  const snapshot = store.getSnapshot();
  const local = new Set(localDeletionBlocks(snapshot.blocks));
  let removing = false;
  const blocks = snapshot.blocks.filter((block) => {
    if (local.has(block)) return true;
    const selected =
      groups.has(block.id) ||
      block.sourceRecordIds?.some((id) => groups.has(id)) ||
      (block.promptId !== undefined && prompts.has(block.promptId));
    if (block.kind === 'user' || block.kind === 'user_shell' || block.promptId)
      removing = selected === true;
    if (selected) removing = true;
    const reply = [
      'assistant',
      'thought',
      'tool',
      'shell',
      'permission',
      'error',
      'prompt_cancelled',
    ].includes(block.kind);
    return !(selected || (removing && reply));
  });
  const retained = new Set(blocks.map((block) => block.id));
  store.reset({
    ...snapshot,
    retainedBytes: undefined,
    activeUserBlockId: retained.has(snapshot.activeUserBlockId ?? '')
      ? snapshot.activeUserBlockId
      : undefined,
    activeAssistantBlockId: retained.has(snapshot.activeAssistantBlockId ?? '')
      ? snapshot.activeAssistantBlockId
      : undefined,
    activeThoughtBlockId: retained.has(snapshot.activeThoughtBlockId ?? '')
      ? snapshot.activeThoughtBlockId
      : undefined,
    blocks,
  });
}

// 【補足】ストアごとの「差し戻し待ちのローカル履歴」。再読み込み直後にブロックが 0 件（まだ届いていない）
// だった場合、配置の基準となる並びをここに保存しておき、次の呼び出しで使う。
// WeakMap はキー（ストア）がガベージコレクションされると自動で消えるので、メモリリークしない。
// 要素は、ローカルブロック自体（オブジェクト）か、サーバー由来ブロックの識別キー（文字列）。
const pendingLocalHistory = new WeakMap<
  DaemonTranscriptStore,
  readonly (DaemonTranscriptBlock | string | undefined)[]
>();

// 【補足】再読み込みの前後で同じブロックを対応付けるための識別キー。ブロック ID は再読み込みで
// 変わりうるので、「元の記録 ID + 種類」「プロンプト ID + 種類」を使う。
function deletionBlockIdentities(block: DaemonTranscriptBlock) {
  return [
    ...(block.sourceRecordIds ?? []).map((id) => `record:${id}:${block.kind}`),
    ...(block.promptId ? [`prompt:${block.promptId}:${block.kind}`] : []),
  ];
}

// 【補足】サーバーからの再読み込み後に、ローカルコマンドのブロックを元の相対位置へ差し戻す。
// before は削除前（ローカルブロック以外は削除後）のブロック一覧。
// 手順:
// 1. 再読み込み結果（fresh）にすでに同じローカルブロックがあれば重複として除く。
// 2. 基準となる並び（reference）を決める。保存済みの差し戻し待ち履歴が使えればそれを、
//    なければ before を「ローカルブロックはそのまま、他は識別キー」に変換したものを使う。
// 3. 再読み込み結果のブロックが 0 件なら reference を保存して次回に回す（届いた後で再実行される想定）。
// 4. reference の各ローカルブロックについて、前後にあるサーバー由来ブロックの位置を識別キーで探し、
//    「直後のサーバーブロックの直前」（なければ「直前のサーバーブロックの直後」、どちらもなければ末尾）
//    のスロットに入れる。
// 5. 再読み込みで再び現れたローカルブロックの ID は 'reloaded:<uuid>' に付け替えて衝突を避ける。
// 6. スロットとサーバーブロックを交互に並べた一覧でストアを差し替える。
export function restoreLocalDeletionBlocks(
  store: DaemonTranscriptStore,
  before: readonly DaemonTranscriptBlock[],
) {
  const local = localDeletionBlocks(before);
  if (local.length === 0) return;
  const fresh = store.getSnapshot();
  const localIds = new Set(local.map((block) => block.id));
  const repeated = new Set(
    localDeletionBlocks(fresh.blocks)
      .filter((block) => localIds.has(block.id))
      .map((block) => block.id),
  );
  const blocks = fresh.blocks.filter((block) => !repeated.has(block.id));
  const saved = pendingLocalHistory.get(store);
  const savedLocalIds = new Set(
    saved?.flatMap((entry) =>
      entry && typeof entry === 'object' ? [entry.id] : [],
    ) ?? [],
  );
  const freshIdentities = new Set(blocks.flatMap(deletionBlockIdentities));
  const reference =
    saved &&
    local.some((block) => savedLocalIds.has(block.id)) &&
    (blocks.length === 0 ||
      saved.some(
        (entry) => typeof entry === 'string' && freshIdentities.has(entry),
      ))
      ? [
          ...saved.filter(
            (entry) =>
              !entry || typeof entry === 'string' || localIds.has(entry.id),
          ),
          ...local.filter((block) => !savedLocalIds.has(block.id)),
        ]
      : before.map((block) =>
          localIds.has(block.id) ? block : deletionBlockIdentities(block)[0],
        );
  const remapped = new Map<string, string>();
  if (blocks.length === 0) pendingLocalHistory.set(store, reference);
  else pendingLocalHistory.delete(store);
  for (const block of blocks) {
    if (localIds.has(block.id))
      remapped.set(block.id, `reloaded:${randomUUID()}`);
  }
  const indices = new Map(
    blocks.flatMap((block, index) => {
      return deletionBlockIdentities(block).map((key) => [key, index] as const);
    }),
  );
  const slots: DaemonTranscriptBlock[][] = Array.from(
    { length: blocks.length + 1 },
    () => [],
  );
  const left: (number | undefined)[] = [];
  let previous: number | undefined;
  for (const entry of reference) {
    if (typeof entry === 'string') previous = indices.get(entry) ?? previous;
    left.push(previous);
  }
  let next: number | undefined;
  for (let index = reference.length - 1; index >= 0; index--) {
    const block = reference[index]!;
    if (typeof block === 'object') {
      const slot =
        next ?? (left[index] !== undefined ? left[index]! + 1 : blocks.length);
      slots[slot]!.unshift(block);
    } else if (typeof block === 'string') {
      next = indices.get(block) ?? next;
    }
  }
  store.reset({
    ...fresh,
    retainedBytes: undefined,
    activeUserBlockId:
      fresh.activeUserBlockId &&
      (remapped.get(fresh.activeUserBlockId) ?? fresh.activeUserBlockId),
    activeAssistantBlockId:
      fresh.activeAssistantBlockId &&
      (remapped.get(fresh.activeAssistantBlockId) ??
        fresh.activeAssistantBlockId),
    activeThoughtBlockId:
      fresh.activeThoughtBlockId &&
      (remapped.get(fresh.activeThoughtBlockId) ?? fresh.activeThoughtBlockId),
    blocks: blocks
      .flatMap((block, index) => [
        ...slots[index]!,
        remapped.has(block.id)
          ? { ...block, id: remapped.get(block.id)! }
          : block,
      ])
      .concat(slots[blocks.length]!),
  });
}

// 【補足】ストアごとの「実行中のローカルコマンド ID」の集合。実行中のローカルコマンドがある間は
// メッセージ削除を無効化する（hooks/useMessageDeletion.ts が hasPendingLocalCommands で確認）。
// 結果の表示が後から追加されて、削除処理と競合するのを防ぐため。
// beginLocalCommand は components/ChatPane.tsx がローカルコマンド開始時に呼ぶ。
const pendingLocalCommands = new WeakMap<DaemonTranscriptStore, Set<string>>();

export function beginLocalCommand(store: DaemonTranscriptStore, id: string) {
  const pending = pendingLocalCommands.get(store) ?? new Set<string>();
  pending.add(id);
  pendingLocalCommands.set(store, pending);
}

export function finishLocalCommand(store: DaemonTranscriptStore, id?: string) {
  if (id) pendingLocalCommands.get(store)?.delete(id);
}

export function hasPendingLocalCommands(store: DaemonTranscriptStore) {
  return (pendingLocalCommands.get(store)?.size ?? 0) > 0;
}

export function clearPendingLocalCommands(store: DaemonTranscriptStore) {
  pendingLocalCommands.delete(store);
}
