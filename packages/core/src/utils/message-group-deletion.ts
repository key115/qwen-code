/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 会話記録（トランスクリプト。ChatRecord を 1 行 1 JSON で並べた JSONL）を
// 「メッセージグループ」（ユーザーの 1 入力と、それに続くモデル応答・ツール呼び出し・関連システム記録のまとまり）
// に分割し、指定したグループを削除して記録を書き換える処理。
// 呼び出し元: packages/core/src/services/chatRecordingService.ts の getMessageGroups()（一覧と snapshot を返す）と
// deleteMessageGroups()（snapshot が一致する場合だけ削除して記録ファイルを置き換える）。
// 記録は uuid / parentUuid で木構造（分岐を持つ）になっているため、単に行を消すのではなく:
//   - 残る記録の parentUuid を「削除されていない最も近い祖先」につなぎ直す
//   - 会話圧縮（chat_compression）チェックポイント内のコピーやファイル履歴スナップショットも整合させる
//   - 安全に判定できない古い形式の記録などは MessageGroupDeletionError で拒否する
// といった整合性維持を行う。

import { createHash, randomUUID } from 'node:crypto';
import type {
  ChatCompressionRecordPayload,
  CustomTitleRecordPayload,
  ChatRecord,
  FileHistorySnapshotRecordPayload,
  SlashCommandRecordPayload,
  UiTelemetryRecordPayload,
} from '../services/chatRecordingService.js';
import {
  prepareTranscriptRecords,
  selectActiveGeneratedUiStateRecordUuids,
  selectActiveSideArtifactRecordUuids,
} from './transcript-records.js';

import type { SerializedFileHistorySnapshot } from '../services/fileHistoryService.js';
import { removeFileHistorySnapshots } from './file-history-snapshots.js';

// 【補足】メッセージグループ。id はグループ代表の記録 uuid、recordIds は属する記録の uuid 一覧、
// promptId / promptIds は daemon（サーバー側）で付与されたプロンプト ID。
export interface MessageGroup {
  id: string;
  promptId?: string;
  promptIds?: string[];
  recordIds: string[];
}

// 【補足】一覧取得の結果。snapshot は記録内容のハッシュで、削除要求時に「一覧取得後に記録が変わっていないか」を
// 確かめる楽観的排他制御（optimistic concurrency）のトークンとして使う。
export interface MessageGroupsSnapshot {
  snapshot: string;
  groups: MessageGroup[];
}

export interface DeleteMessageGroupsRequest {
  snapshot: string;
  groupIds: string[];
}

// 【補足】削除結果。deletedPromptIds は daemon 側のプロンプト ID、removedApiPromptIds は API 呼び出し用の
// promptId。chatRecordingService はこれらを使って削除済みターンのテレメトリを除外する。
export interface DeleteMessageGroupsResult {
  deletedGroupIds: string[];
  deletedPromptIds: string[];
  removedApiPromptIds: string[];
}

// 【補足】削除処理のエラー。code の意味:
//   unsupported: 保存先が削除に対応していない / conflict: snapshot 不一致（記録が更新された）
//   invalid_groups: 存在しないグループ指定 / invalid_history: 記録が不完全・曖昧で安全に削除できない
// コンストラクタ引数の `readonly code` は「パラメータプロパティ」で、宣言と代入を同時に行う TypeScript 構文。
export class MessageGroupDeletionError extends Error {
  constructor(
    readonly code:
      | 'unsupported'
      | 'conflict'
      | 'invalid_groups'
      | 'invalid_history',
    message: string,
  ) {
    super(message);
    this.name = 'MessageGroupDeletionError';
  }
}

// 【補足】記録の SHA-256 ハッシュ（snapshot）を計算する。UI テレメトリ・生成 UI の状態保存・自動生成タイトルなど、
// 会話内容と無関係に頻繁に追記される記録は除外し、それらが増えただけで conflict にならないようにする。
export function messageGroupsSnapshot(records: readonly ChatRecord[]): string {
  const history = records.filter(
    (record) =>
      record.type !== 'system' ||
      (record.subtype !== 'ui_telemetry' &&
        // View state saves never belong to a message group.
        // 表示状態の保存は決してメッセージグループに属さない。
        record.subtype !== 'generated_ui_state' &&
        !(
          record.subtype === 'custom_title' &&
          (record.systemPayload as CustomTitleRecordPayload | undefined)
            ?.titleSource === 'auto'
        )),
  );
  return createHash('sha256').update(JSON.stringify(history)).digest('hex');
}

// 【補足】JSONL テキストを ChatRecord 配列に解析し、削除処理に耐える健全さかを検証する。
// 検証内容: 末尾が改行で終わる（書き込み途中で切れた「ちぎれた末尾（torn tail）」でない）、
// prepareTranscriptRecords の診断で完全性に問題が無い、全記録の祖先をたどって親が存在し循環が無い。
// どれかに失敗すれば invalid_history エラーにする。
export function parseMessageGroupTranscript(text: string): ChatRecord[] {
  try {
    if (text.length > 0 && !text.endsWith('\n')) throw new Error('Torn tail');
    const records: ChatRecord[] = text
      .split('\n')
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as ChatRecord);
    const prepared = prepareTranscriptRecords(records);
    if (prepared.diagnostics.some((item) => item.affectsCompleteness)) {
      throw new Error('Incomplete transcript');
    }
    // 【補足】toReversed() で逆順にしてから Map 化するので、同じ uuid が複数あれば先頭側（最初の記録）が勝つ。
    const byId = new Map(
      records.toReversed().map((record) => [record.uuid, record]),
    );
    // Also check abandoned branches, whose edges a physical rewrite retains.
    // 放棄された分岐も確認する。物理的な書き換えではそれらの辺（親子関係）も保持されるため。
    // 【補足】checked は検証済みの祖先集合で、同じ祖先を何度もたどらないための最適化。
    const checked = new Set<string>();
    for (const record of records) {
      const seen = new Set<string>();
      let parent: string | null = record.uuid;
      while (parent !== null && !checked.has(parent)) {
        if (seen.has(parent) || !byId.has(parent)) {
          throw new Error('Invalid transcript ancestry');
        }
        seen.add(parent);
        parent = byId.get(parent)!.parentUuid;
      }
      for (const id of seen) checked.add(id);
    }
    return records;
  } catch (error) {
    if (error instanceof MessageGroupDeletionError) throw error;
    throw new MessageGroupDeletionError(
      'invalid_history',
      'The session history is incomplete or has ambiguous identities',
    );
  }
}

// 【補足】ターンに付随するものとしてグループに含める system 記録の種別。ここに無い system 記録
// （圧縮チェックポイント、ファイル履歴スナップショット等）はグループに含めず、削除時は別途書き換える。
const GROUP_SYSTEM_SUBTYPES = new Set([
  'slash_command',
  'ui_telemetry',
  'at_command',
  'omni_recall',
  'user_text_elements',
  'turn_result',
  'turn_attempt',
  'branch_checkpoint',
  // The snapshot records a catalog part this turn appended to the model
  // history. Keeping it after the turn is gone would reattach it to an
  // earlier turn on replay, restoring content the rewound session never
  // had; the next durable request re-appends the current catalog anyway.
  // このスナップショットは、このターンがモデル履歴に追加したカタログ部品を記録している。ターンが消えた後も
  // 残すと、再生時に以前のターンに付け直され、巻き戻したセッションが持っていなかった内容を復元してしまう。
  // どのみち次の永続的なリクエストで現在のカタログが再追加される。
  'memory_catalog_snapshot',
  'permission_context_snapshot',
]);

// 【補足】ui_telemetry 記録から、どのプロンプト／ツール呼び出しに属するかの ID を取り出す。
// イベント種別によってキー名が snake_case（prompt_id）と camelCase（promptId）で異なるため両方を見る。
export function telemetryRecordIdentity(record: ChatRecord): {
  promptId?: string;
  callId?: string;
} {
  if (record.subtype !== 'ui_telemetry') return {};
  const event = (record.systemPayload as UiTelemetryRecordPayload | undefined)
    ?.uiEvent;
  if (!event) return {};
  const promptId =
    'prompt_id' in event
      ? event.prompt_id
      : 'promptId' in event
        ? event.promptId
        : undefined;
  const callId =
    'call_id' in event
      ? event.call_id
      : 'callId' in event
        ? event.callId
        : undefined;
  return {
    promptId: typeof promptId === 'string' ? promptId : undefined,
    callId: typeof callId === 'string' ? callId : undefined,
  };
}

// 【補足】有効な分岐（active branch）の記録を先頭から走査してメッセージグループを組み立てる。
// 手順:
//   1. 通常のユーザー入力（subtype 無しの user 記録）で新グループを開始する。ただし直前が同じ daemonPromptId の
//      turn_attempt なら、そのグループに合流して代表 id をユーザー記録に付け替える。
//   2. turn_attempt は同じ promptId のグループがあれば再利用、無ければ新グループ。
//   3. スラッシュコマンドの invocation、または直前と異なるコマンドの result で新グループ。
//   4. それ以外の user 記録（バックグラウンドターンや外部注入入力など）でグルーピングを中断する。
//   5. 現在のグループに、独立入力でない記録（非 system、または GROUP_SYSTEM_SUBTYPES の system）を追加。
//   6. 最後に ui_telemetry 記録を promptId またはツール呼び出し ID で所属グループに割り当てる。
//   7. 空のグループを除き、daemonPromptId の一覧を promptIds として付ける。
export function getTranscriptMessageGroups(
  records: ChatRecord[],
): MessageGroup[] {
  const active = prepareTranscriptRecords(records).records as ChatRecord[];
  const groups: MessageGroup[] = [];
  const groupsByPromptId = new Map<string, MessageGroup>();
  let group: MessageGroup | undefined;
  let owner: ChatRecord | undefined;
  let command: string | undefined;
  const telemetry: ChatRecord[] = [];
  for (const record of active) {
    if (record.subtype === 'ui_telemetry') {
      telemetry.push(record);
      continue;
    }
    const independentInput =
      record.type === 'user' &&
      ((record.subtype === 'notification' &&
        record.deliveredTurn !== true &&
        !record.backgroundTurn) ||
        record.subtype === 'agent_message' ||
        record.subtype === 'agent_mention');
    const slash =
      record.subtype === 'slash_command'
        ? (record.systemPayload as SlashCommandRecordPayload | undefined)
        : undefined;
    if (
      record.subtype === 'slash_command' &&
      (!slash ||
        !['invocation', 'result'].includes(slash.phase) ||
        typeof slash.rawCommand !== 'string')
    ) {
      throw new MessageGroupDeletionError(
        'invalid_history',
        'Invalid slash command record',
      );
    }
    if (record.type === 'user' && record.subtype === undefined) {
      if (
        owner?.subtype === 'turn_attempt' &&
        record.daemonPromptId !== undefined &&
        owner.daemonPromptId === record.daemonPromptId
      ) {
        group!.id = record.uuid;
      } else {
        group = {
          id: record.uuid,
          ...(record.daemonPromptId ? { promptId: record.daemonPromptId } : {}),
          recordIds: [],
        };
        groups.push(group);
      }
      command =
        record.message?.parts?.length === 1
          ? record.message.parts[0]?.text
          : undefined;
      owner = record;
      if (record.promptId) groupsByPromptId.set(record.promptId, group!);
    } else if (record.subtype === 'turn_attempt') {
      group = record.promptId
        ? groupsByPromptId.get(record.promptId)
        : undefined;
      if (!group) {
        group = {
          id: record.uuid,
          ...(record.daemonPromptId ? { promptId: record.daemonPromptId } : {}),
          recordIds: [],
        };
        groups.push(group);
        if (record.promptId) groupsByPromptId.set(record.promptId, group);
      }
      command = undefined;
      owner = record;
    } else if (slash?.phase === 'invocation') {
      group = { id: record.uuid, recordIds: [] };
      groups.push(group);
      command = slash.rawCommand;
      owner = record;
    } else if (slash?.phase === 'result' && command !== slash.rawCommand) {
      group = { id: record.uuid, recordIds: [] };
      groups.push(group);
      command = slash.rawCommand;
      owner = record;
    } else if (
      record.type === 'user' &&
      record.subtype !== 'mid_turn_user_message' &&
      !independentInput
    ) {
      // Background turns and injected external input are not ordinary turns.
      // バックグラウンドターンや注入された外部入力は通常のターンではない。
      group = undefined;
      command = undefined;
      owner = undefined;
    }
    if (
      group &&
      !independentInput &&
      (record.type !== 'system' ||
        GROUP_SYSTEM_SUBTYPES.has(record.subtype ?? ''))
    ) {
      group.recordIds.push(record.uuid);
    }
  }
  const byId = new Map(active.map((record) => [record.uuid, record]));
  const byCall = new Map<string, MessageGroup>();
  for (const item of groups) {
    for (const id of item.recordIds) {
      const record = byId.get(id)!;
      if (record.promptId) groupsByPromptId.set(record.promptId, item);
      if (record.daemonPromptId)
        groupsByPromptId.set(record.daemonPromptId, item);
      for (const part of record.message?.parts ?? []) {
        if (part.functionCall?.id) byCall.set(part.functionCall.id, item);
      }
    }
  }
  for (const record of telemetry) {
    const { promptId, callId } = telemetryRecordIdentity(record);
    const owner = promptId
      ? groupsByPromptId.get(promptId)
      : callId
        ? byCall.get(callId)
        : undefined;
    owner?.recordIds.push(record.uuid);
  }
  return groups
    .filter((item) => item.recordIds.length > 0)
    .map((item) => {
      const promptIds = [
        ...new Set(
          item.recordIds
            .map((id) => byId.get(id)?.daemonPromptId)
            .filter(
              (id): id is string => typeof id === 'string' && id.length > 0,
            ),
        ),
      ];
      return { ...item, ...(promptIds.length > 0 ? { promptIds } : {}) };
    });
}

// 【補足】会話圧縮（chat_compression）記録の compressedHistory から、削除対象ターンに由来するエントリを取り除く。
// compressedHistory は圧縮後にモデルへ送る履歴（要約＋保持した最近のメッセージ）で、promptIds が各エントリの
// 所有ターンを示す。所有者を確実に特定できない場合（ID 欠落・重複・不整合）や、削除するツール呼び出しの
// コピーが残ってしまう場合は、壊れた履歴を作らないよう invalid_history で拒否する（フェイルクローズ）。
//   removedPromptIds: 削除するターンの promptId
//   earlierPromptIds: この圧縮記録より前（祖先）にある削除対象ユーザー入力の promptId
//   removedToolCalls: 削除するツール呼び出しの ID
// summaryPrefixLength より前のエントリ（要約部分）は常に保持する。
function pruneCompression(
  record: ChatRecord,
  removedPromptIds: ReadonlySet<string>,
  earlierPromptIds: ReadonlySet<string>,
  removedToolCalls: ReadonlySet<string>,
): ChatRecord {
  if (record.subtype !== 'chat_compression') return record;
  const payload = record.systemPayload as ChatCompressionRecordPayload;
  if (!Array.isArray(payload?.compressedHistory)) {
    throw new MessageGroupDeletionError(
      'invalid_history',
      'Invalid compression checkpoint',
    );
  }
  const affectsEarlierInput = earlierPromptIds.size > 0;
  const prefix = payload.summaryPrefixLength;
  if (
    prefix !== undefined &&
    (!Number.isInteger(prefix) ||
      prefix < 0 ||
      prefix > payload.compressedHistory.length)
  ) {
    throw new MessageGroupDeletionError(
      'invalid_history',
      'Invalid summary boundary',
    );
  }
  const assertNoRetainedToolCopies = (indices: number[]) => {
    if (
      indices.some((index) =>
        payload.compressedHistory[index]?.parts?.some((part) => {
          const id = part.functionCall?.id ?? part.functionResponse?.id;
          return id && removedToolCalls.has(id);
        }),
      )
    ) {
      throw new MessageGroupDeletionError(
        'invalid_history',
        'Cannot safely delete a tool call retained inside unowned compression context',
      );
    }
  };
  if (!payload.promptIds) {
    if (affectsEarlierInput && prefix !== payload.compressedHistory.length) {
      throw new MessageGroupDeletionError(
        'invalid_history',
        'This compression checkpoint has no reliable raw input identities',
      );
    }
    assertNoRetainedToolCopies(
      payload.compressedHistory.map((_, index) => index),
    );
    return record;
  }
  if (payload.promptIds.length !== payload.compressedHistory.length) {
    throw new MessageGroupDeletionError(
      'invalid_history',
      'Invalid compression identities',
    );
  }
  const known = new Set(payload.promptIds.filter(Boolean));
  const hasUnidentifiedSelectedInput = [...earlierPromptIds].some(
    (id) => !known.has(id),
  );
  let removing = false;
  let currentPromptId: string | undefined;
  const seen = new Set<string>();
  const retained: number[] = [];
  for (let index = 0; index < payload.compressedHistory.length; index++) {
    if (prefix !== undefined && index < prefix) {
      retained.push(index);
      continue;
    }
    const promptId = payload.promptIds[index];
    if (promptId !== null && typeof promptId !== 'string') {
      throw new MessageGroupDeletionError(
        'invalid_history',
        'Invalid compression identity',
      );
    }
    if (promptId) {
      const content = payload.compressedHistory[index]!;
      const continuation =
        content.role === 'user' &&
        content.parts?.some((part) => part.functionResponse);
      if (
        (seen.has(promptId) &&
          (!continuation || promptId !== currentPromptId)) ||
        (content.role !== 'user' &&
          !(index === prefix && content.role === 'model'))
      ) {
        throw new MessageGroupDeletionError(
          'invalid_history',
          'Ambiguous compression identity',
        );
      }
      seen.add(promptId);
      currentPromptId = promptId;
      removing = removedPromptIds.has(promptId);
    } else if (
      payload.compressedHistory[index]?.role === 'user' &&
      !payload.compressedHistory[index]?.parts?.some(
        (part) => part.functionResponse,
      )
    ) {
      if (removing || (affectsEarlierInput && hasUnidentifiedSelectedInput)) {
        throw new MessageGroupDeletionError(
          'invalid_history',
          'Cannot safely resolve injected input ownership in this compression checkpoint',
        );
      }
      // Unidentified injected input has no durable turn ownership.
      // 識別子の無い注入入力には、永続的なターンの所有者が無い。
      removing = false;
      currentPromptId = undefined;
    }
    // Unidentified prefix entries hold summaries and injected restore context.
    // 識別子の無い先頭部分のエントリは、要約と注入された復元コンテキストを保持している。
    if (!removing) retained.push(index);
  }
  assertNoRetainedToolCopies(retained);
  // 【補足】何も削らなかったら元の記録をそのまま返す。削った場合は promptIds と directoryContextIndices も
  // 新しいインデックスに合わせて詰め直す。
  if (retained.length === payload.compressedHistory.length) return record;
  return {
    ...record,
    systemPayload: {
      ...payload,
      compressedHistory: retained.map(
        (index) => payload.compressedHistory[index]!,
      ),
      promptIds: retained.map((index) => payload.promptIds![index]!),
      ...(Array.isArray(payload.directoryContextIndices)
        ? {
            directoryContextIndices: retained.flatMap((index, newIndex) =>
              payload.directoryContextIndices!.includes(index)
                ? [newIndex]
                : [],
            ),
          }
        : {}),
    },
  };
}

// 【補足】指定したグループを記録から削除し、整合性を保った新しい記録配列と結果を返す（引数の配列自体は変更しない）。
//   anchor: 末尾に追加する新しい system 記録。有効な分岐の末端を明示し、最後のターンを削除しても
//           どの分岐が有効かが曖昧にならないようにする（chatRecordingService が createBaseRecord で作る）。
// 処理の流れ:
//   1. グループを再計算し、指定 ID がすべて存在するか確認
//   2. 削除する記録・promptId・ツール呼び出し ID を集める
//   3. 圧縮チェックポイントより前にある、promptId を持たない古い形式のターンは削除不可として拒否
//   4. 各記録を書き換え: 圧縮記録の刈り込み、ファイル履歴スナップショットの整理、branch_checkpoint の起点修正、
//      parentUuid を残っている祖先へつなぎ直し
//   5. anchor を末尾に追加
//   6. 生成 UI の状態保存が削除により有効分岐から外れる場合、新しいルート記録を作ってぶら下げ直す
export function deleteTranscriptMessageGroups(
  records: ChatRecord[],
  groupIds: string[],
  anchor: ChatRecord,
): { records: ChatRecord[]; result: DeleteMessageGroupsResult } {
  const groups = getTranscriptMessageGroups(records);
  const ids = new Set(groupIds);
  const selected = groups.filter((group) => ids.has(group.id));
  if (ids.size === 0 || selected.length !== ids.size) {
    throw new MessageGroupDeletionError(
      'invalid_groups',
      'Select existing message groups',
    );
  }
  const removed = new Set(selected.flatMap((group) => group.recordIds));
  const removedPromptIds = new Set(
    records
      .filter((record) => removed.has(record.uuid))
      .map((record) => record.promptId)
      .filter((id): id is string => typeof id === 'string' && id.length > 0),
  );
  const byId = new Map(
    records.toReversed().map((record) => [record.uuid, record]),
  );
  const displayCommandRecords = new Set(
    selected
      .filter((group) =>
        group.recordIds.some((id) => byId.get(id)?.subtype === 'slash_command'),
      )
      .flatMap((group) => group.recordIds),
  );
  const removedToolCalls = new Set(
    records
      .filter((record) => removed.has(record.uuid))
      .flatMap(
        (record) =>
          record.message?.parts?.flatMap((part) =>
            part.functionCall?.id ? [part.functionCall.id] : [],
          ) ?? [],
      ),
  );
  // 【補足】削除される祖先を飛ばして、残る最も近い祖先の uuid を返す（無ければ null）。
  const survivingParent = (parent: string | null): string | null => {
    while (parent !== null && removed.has(parent)) {
      parent = byId.get(parent)!.parentUuid;
    }
    return parent;
  };
  const active = prepareTranscriptRecords(records).records;
  // 【補足】有効分岐を末尾から走査し、「後ろに圧縮チェックポイントがある」削除対象のユーザー入力が
  // promptId を持たない（古い形式）なら、圧縮内のコピーを特定できないので拒否する。
  let compressionFollows = false;
  for (let index = active.length - 1; index >= 0; index--) {
    const record = active[index] as ChatRecord;
    if (record.subtype === 'chat_compression') compressionFollows = true;
    if (
      compressionFollows &&
      removed.has(record.uuid) &&
      record.type === 'user' &&
      record.subtype === undefined &&
      !record.promptId &&
      !displayCommandRecords.has(record.uuid)
    ) {
      throw new MessageGroupDeletionError(
        'invalid_history',
        'This legacy turn has no compression identity',
      );
    }
  }
  // 【補足】ファイル履歴スナップショット（ファイル編集の巻き戻し用バックアップ）を promptId ごとに集め、
  // 削除ターン分を除いた後の各スナップショットの終点（diffAfterBackups）を removeFileHistorySnapshots で再計算する。
  const fileHistory = new Map<string, SerializedFileHistorySnapshot>();
  for (const record of active) {
    if (record.type !== 'system' || record.subtype !== 'file_history_snapshot')
      continue;
    const payload = record.systemPayload as FileHistorySnapshotRecordPayload;
    if (!Array.isArray(payload?.snapshots)) {
      throw new MessageGroupDeletionError(
        'invalid_history',
        'Invalid file history snapshot',
      );
    }
    for (const snapshot of payload.snapshots)
      fileHistory.set(snapshot.promptId, snapshot);
  }
  const survivingSnapshots = new Map(
    removeFileHistorySnapshots([...fileHistory.values()], removedPromptIds).map(
      (snapshot) => [snapshot.promptId, snapshot],
    ),
  );
  const rewritten = records
    .filter((record) => !removed.has(record.uuid))
    .map((record) => {
      let parent = record.parentUuid;
      const earlierPromptIds = new Set<string>();
      // 【補足】圧縮記録の場合、祖先をたどって削除対象の通常ユーザー入力の promptId を集める。
      if (record.subtype === 'chat_compression') {
        while (parent !== null) {
          const ancestor = byId.get(parent)!;
          if (
            removed.has(parent) &&
            ancestor.type === 'user' &&
            ancestor.subtype === undefined &&
            !displayCommandRecords.has(ancestor.uuid)
          ) {
            if (!ancestor.promptId) {
              throw new MessageGroupDeletionError(
                'invalid_history',
                'This legacy turn has no compression identity',
              );
            }
            earlierPromptIds.add(ancestor.promptId);
          }
          parent = ancestor.parentUuid;
        }
      }
      let rewritten = pruneCompression(
        record,
        removedPromptIds,
        earlierPromptIds,
        removedToolCalls,
      );
      if (record.subtype === 'file_history_snapshot') {
        const payload =
          record.systemPayload as FileHistorySnapshotRecordPayload;
        if (!Array.isArray(payload?.snapshots)) {
          throw new MessageGroupDeletionError(
            'invalid_history',
            'Invalid file history snapshot',
          );
        }
        rewritten = {
          ...rewritten,
          systemPayload: {
            ...payload,
            snapshots: payload.snapshots
              .filter((snapshot) => !removedPromptIds.has(snapshot.promptId))
              .map((snapshot) => {
                const endpoint = survivingSnapshots.get(
                  snapshot.promptId,
                )?.diffAfterBackups;
                return endpoint
                  ? { ...snapshot, diffAfterBackups: endpoint }
                  : snapshot;
              }),
          },
        };
      } else if (record.subtype === 'branch_checkpoint') {
        // 【補足】分岐チェックポイントの開始位置（この記録より後が対象）が削除された場合、残る祖先に付け替える。
        const payload = record.systemPayload as {
          v: 1;
          startExclusiveRecordUuid: string | null;
          assistantRecordUuid: string;
        };
        if (
          payload?.v !== 1 ||
          (payload.startExclusiveRecordUuid !== null &&
            typeof payload.startExclusiveRecordUuid !== 'string') ||
          typeof payload.assistantRecordUuid !== 'string'
        ) {
          throw new MessageGroupDeletionError(
            'invalid_history',
            'Invalid branch checkpoint',
          );
        }
        rewritten = {
          ...rewritten,
          systemPayload: {
            ...payload,
            startExclusiveRecordUuid: survivingParent(
              payload.startExclusiveRecordUuid,
            ),
          },
        };
      }
      return { ...rewritten, parentUuid: survivingParent(record.parentUuid) };
    });
  // Keep the active branch authoritative even when its last/all turns vanish.
  // 最後の（あるいはすべての）ターンが消えても、有効な分岐が正となるよう維持する。
  rewritten.push({
    ...anchor,
    parentUuid: survivingParent(active.at(-1)?.uuid ?? null),
  });
  // 【補足】生成 UI（generated UI）の状態保存記録が、削除後に有効分岐から辿れなくなる（孤立する）かを調べる。
  // 孤立するなら新しいルート記録（parentUuid: null）を先頭に作り、孤立した保存や、最初に残るターン、
  // ルート直下にあったサイドアーティファクトをその下にぶら下げ直す。
  const activeUuids = active.map((record) => record.uuid);
  const activeSaves = selectActiveGeneratedUiStateRecordUuids(
    records,
    activeUuids,
  );
  if (activeSaves.length > 0) {
    const retained = activeUuids.filter((uuid) => !removed.has(uuid));
    const activeAfterDeletion = [...retained, anchor.uuid];
    const retainedSaves = new Set(
      selectActiveGeneratedUiStateRecordUuids(rewritten, activeAfterDeletion),
    );
    const orphanedSaves = new Set(
      activeSaves.filter((uuid) => !retainedSaves.has(uuid)),
    );
    if (orphanedSaves.size > 0) {
      const retainedArtifacts = new Set(
        selectActiveSideArtifactRecordUuids(rewritten, activeAfterDeletion),
      );
      const root = {
        ...anchor,
        uuid: randomUUID(),
        parentUuid: null,
        timestamp: records[0]?.timestamp ?? anchor.timestamp,
        cwd: records[0]?.cwd ?? anchor.cwd,
        gitBranch: records[0]?.gitBranch,
      };
      const firstRetained = retained[0] ?? anchor.uuid;
      // Preserve the saves before the first retained turn and the artifacts
      // that previously belonged to the conversation root.
      // 最初に残るターンより前の保存と、以前は会話のルートに属していたアーティファクトを保持する。
      for (const record of rewritten) {
        if (
          record.uuid === firstRetained ||
          orphanedSaves.has(record.uuid) ||
          (record.parentUuid === null && retainedArtifacts.has(record.uuid))
        )
          record.parentUuid = root.uuid;
      }
      rewritten.unshift(root);
    }
  }
  return {
    records: rewritten,
    result: {
      deletedGroupIds: selected.map((group) => group.id),
      deletedPromptIds: [
        ...new Set(
          records
            .filter((record) => removed.has(record.uuid))
            .map((record) => record.daemonPromptId)
            .filter(
              (id): id is string => typeof id === 'string' && id.length > 0,
            ),
        ),
      ],
      removedApiPromptIds: [...removedPromptIds],
    },
  };
}
