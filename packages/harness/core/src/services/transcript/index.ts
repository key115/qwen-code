/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { drainTranscriptSteps } from './cooperative.js';
import type {
  ActiveLeafEntry,
  ContentReplacementEntry,
  Entry,
  FileHistorySnapshotEntry,
  RuntimeConfigEntry,
  SessionMode,
  TranscriptWorktreeSession,
  TranscriptMessage,
} from '../../protocol/transcript/entry.js';
import { isTranscriptMessage } from '../../protocol/transcript/entry.js';
import type {
  ScannedTranscriptLine,
  TranscriptFileSnapshot,
  TranscriptScanDiagnostic,
  TranscriptScanResult,
} from './scanner.js';

// 【補足】このファイルの役割: scanner.ts が JSONL ファイルを 1 行ずつ読み込んだ結果
// （TranscriptScanResult）から、読み取り側が使う不変（immutable）なインデックスを構築する。
// インデックスには次が含まれる:
// - ファイル順のエントリ一覧（バイト位置・行番号付き）
// - UUID → メッセージ、UUID → 出現順序、親 UUID → 子 UUID 一覧（会話のツリー構造）
// - 葉（子を持たない末端メッセージ）の集合
// - タイトル・タグ・モードなどのメタデータ（セッション ID ごとに「最後に書かれた値」が勝つ）
// - 壊れた行や重複 UUID、親が見つからないメッセージなどの診断情報（diagnostics）
// 主な利用元: repository.ts、graph-resolver.ts（会話チェーンの解決）、resume-reader.ts。

// 【補足】1 行分のエントリと、そのファイル内の位置情報。order はファイル内での通し番号で、
// 同じ UUID が複数ある場合などに「どちらが後か」を判定するのに使う。
export interface IndexedTranscriptEntry {
  readonly entry: Entry;
  readonly order: number;
  readonly byteOffset: number;
  readonly byteLength: number;
  readonly line: number;
}

// 【補足】インデックス構築時に見つかった問題の種類（判別可能ユニオン: kind で分岐する）。
// - malformed: JSON として壊れている行 / unknown: 未知の type / invalid-shape: 既知 type だが必須項目不足
// - duplicate-uuid: 同じ UUID が複数行に存在（最後のもの = winningOrder が採用される）
// - broken-parent: parentUuid が指すメッセージがファイル内に無い
// 例外で止めずに診断として集めることで、一部が壊れた履歴でも読める部分は復元できる。
export type TranscriptIndexDiagnostic =
  | TranscriptScanDiagnostic
  | {
      readonly kind: 'malformed' | 'unknown' | 'invalid-shape';
      readonly byteOffset: number;
      readonly byteLength: number;
      readonly line: number;
      readonly type?: string;
    }
  | {
      readonly kind: 'duplicate-uuid';
      readonly uuid: string;
      readonly winningOrder: number;
      readonly orders: readonly number[];
    }
  | {
      readonly kind: 'broken-parent';
      readonly uuid: string;
      readonly parentUuid: string;
    };

// 【補足】メッセージ以外のメタデータエントリを集約した読み取り専用ビュー。キーは主に sessionId
// （summaries だけは葉の UUID がキー）。ReadonlyMap は「変更メソッドを持たない Map 型」で、
// Java の Collections.unmodifiableMap に相当する（ただし型レベルのみの制約）。
export interface TranscriptMetadataView {
  readonly summaries: ReadonlyMap<string, string>;
  readonly customTitles: ReadonlyMap<string, string>;
  readonly aiTitles: ReadonlyMap<string, string>;
  readonly lastPrompts: ReadonlyMap<string, string>;
  readonly tags: ReadonlyMap<string, string>;
  readonly workspaceDirectories: ReadonlyMap<string, readonly string[]>;
  readonly runtimeConfigs: ReadonlyMap<string, RuntimeConfigEntry>;
  readonly modes: ReadonlyMap<string, SessionMode>;
  readonly activeLeaves: ReadonlyMap<string, ActiveLeafEntry>;
  readonly relocatedCwds: ReadonlyMap<string, string>;
  readonly worktreeSessions: ReadonlyMap<
    string,
    TranscriptWorktreeSession | null
  >;
  readonly latestActiveLeaf?: ActiveLeafEntry;
}

// 【補足】インデックス本体。snapshot は読み込み時点のファイル状態（サイズ等）で、
// 後で「ファイルが変わっていないか」を確認するのに使われる。
export interface TranscriptIndex {
  readonly filePath: string;
  readonly snapshot: TranscriptFileSnapshot;
  readonly entriesInFileOrder: readonly IndexedTranscriptEntry[];
  readonly messagesByUuid: ReadonlyMap<string, TranscriptMessage>;
  readonly orderByUuid: ReadonlyMap<string, number>;
  readonly childrenByParentUuid: ReadonlyMap<string, readonly string[]>;
  readonly leafUuids: ReadonlySet<string>;
  readonly metadata: TranscriptMetadataView;
  readonly snapshots: readonly FileHistorySnapshotEntry[];
  readonly contentReplacements: readonly ContentReplacementEntry[];
  readonly diagnostics: readonly TranscriptIndexDiagnostic[];
  readonly bytesRead: number;
}

/** Builds the immutable, file-order-preserving representation used by readers. （リーダーが使う、ファイル順を保った不変の表現を構築する。） */
// 【補足】function* はジェネレーター関数。各ループの先頭の `yield;` は cooperative.ts の実行器に
// 「ここで中断してイベントループに制御を返してよい」と知らせる区切り点。
// 処理手順:
// 1. 全行を走査し、デコード失敗行は診断に回す。成功行はファイル順リストに追加し、
//    メタデータを更新、スナップショット/置換エントリを分類、メッセージなら UUID で登録
//    （同じ UUID は後勝ちで上書き）。
// 2. 同じ UUID が複数回出たものを duplicate-uuid 診断として記録。
// 3. 親子関係を組み立てる。親が存在しない場合は broken-parent 診断。
// 4. 一度も親として参照されなかったメッセージを葉（leaf）とする。
export function* buildTranscriptIndexSteps(
  scan: TranscriptScanResult,
): Generator<void, TranscriptIndex> {
  const entriesInFileOrder: IndexedTranscriptEntry[] = [];
  const messagesByUuid = new Map<string, TranscriptMessage>();
  const orderByUuid = new Map<string, number>();
  const uuidOrders = new Map<string, number[]>();
  const diagnostics: TranscriptIndexDiagnostic[] = [...scan.diagnostics];
  const snapshots: FileHistorySnapshotEntry[] = [];
  const contentReplacements: ContentReplacementEntry[] = [];
  const metadata = createMutableMetadata();

  for (const scanned of scan.lines) {
    yield;
    if (scanned.decoded.kind !== 'entry') {
      diagnostics.push(toDecodeDiagnostic(scanned));
      continue;
    }
    const indexed: IndexedTranscriptEntry = {
      entry: scanned.decoded.entry,
      order: scanned.order,
      byteOffset: scanned.byteOffset,
      byteLength: scanned.byteLength,
      line: scanned.line,
    };
    entriesInFileOrder.push(indexed);
    const entry = indexed.entry;
    reduceMetadata(metadata, entry);
    if (entry.type === 'file-history-snapshot') {
      snapshots.push(entry);
    } else if (entry.type === 'content-replacement') {
      contentReplacements.push(entry);
    }
    if (!isTranscriptMessage(entry)) {
      continue;
    }
    const orders = uuidOrders.get(entry.uuid) ?? [];
    orders.push(indexed.order);
    uuidOrders.set(entry.uuid, orders);
    messagesByUuid.set(entry.uuid, entry);
    orderByUuid.set(entry.uuid, indexed.order);
  }

  for (const [uuid, orders] of uuidOrders) {
    yield;
    if (orders.length > 1) {
      diagnostics.push({
        kind: 'duplicate-uuid',
        uuid,
        winningOrder: orders.at(-1) as number,
        orders,
      });
    }
  }

  const childrenByParentUuid = new Map<string, string[]>();
  const referencedParents = new Set<string>();
  for (const message of messagesByUuid.values()) {
    yield;
    if (message.parentUuid === null) {
      continue;
    }
    if (!messagesByUuid.has(message.parentUuid)) {
      diagnostics.push({
        kind: 'broken-parent',
        uuid: message.uuid,
        parentUuid: message.parentUuid,
      });
      continue;
    }
    referencedParents.add(message.parentUuid);
    const children = childrenByParentUuid.get(message.parentUuid) ?? [];
    children.push(message.uuid);
    childrenByParentUuid.set(message.parentUuid, children);
  }
  const leafUuids = new Set(
    [...messagesByUuid.keys()].filter((uuid) => !referencedParents.has(uuid)),
  );

  return {
    filePath: scan.filePath,
    snapshot: scan.snapshot,
    entriesInFileOrder,
    messagesByUuid,
    orderByUuid,
    childrenByParentUuid,
    leafUuids,
    metadata,
    snapshots,
    contentReplacements,
    diagnostics,
    bytesRead: scan.bytesRead,
  };
}

interface MutableMetadata {
  summaries: Map<string, string>;
  customTitles: Map<string, string>;
  aiTitles: Map<string, string>;
  lastPrompts: Map<string, string>;
  tags: Map<string, string>;
  workspaceDirectories: Map<string, readonly string[]>;
  runtimeConfigs: Map<string, RuntimeConfigEntry>;
  modes: Map<string, SessionMode>;
  activeLeaves: Map<string, ActiveLeafEntry>;
  relocatedCwds: Map<string, string>;
  worktreeSessions: Map<string, TranscriptWorktreeSession | null>;
  latestActiveLeaf?: ActiveLeafEntry;
}

function createMutableMetadata(): MutableMetadata {
  return {
    summaries: new Map(),
    customTitles: new Map(),
    aiTitles: new Map(),
    lastPrompts: new Map(),
    tags: new Map(),
    workspaceDirectories: new Map(),
    runtimeConfigs: new Map(),
    modes: new Map(),
    activeLeaves: new Map(),
    relocatedCwds: new Map(),
    worktreeSessions: new Map(),
  };
}

// 【補足】メタデータ系エントリを種類ごとの Map に反映する。ファイル順に呼ばれるので、
// 同じキーは後から来た値で上書きされる（= 最新の値が有効）。メッセージ等は default で無視。
function reduceMetadata(metadata: MutableMetadata, entry: Entry): void {
  switch (entry.type) {
    case 'summary':
      metadata.summaries.set(entry.leafUuid, entry.summary);
      break;
    case 'custom-title':
      metadata.customTitles.set(entry.sessionId, entry.customTitle);
      break;
    case 'ai-title':
      metadata.aiTitles.set(entry.sessionId, entry.aiTitle);
      break;
    case 'last-prompt':
      metadata.lastPrompts.set(entry.sessionId, entry.lastPrompt);
      break;
    case 'tag':
      metadata.tags.set(entry.sessionId, entry.tag);
      break;
    case 'workspace-directories':
      metadata.workspaceDirectories.set(entry.sessionId, [
        ...entry.directories,
      ]);
      break;
    case 'runtime-config':
      metadata.runtimeConfigs.set(entry.sessionId, entry);
      break;
    case 'mode':
      metadata.modes.set(entry.sessionId, entry.mode);
      break;
    case 'active-leaf':
      metadata.activeLeaves.set(entry.sessionId, entry);
      metadata.latestActiveLeaf = entry;
      break;
    case 'relocated':
      metadata.relocatedCwds.set(entry.sessionId, entry.relocatedCwd);
      break;
    case 'worktree-state':
      metadata.worktreeSessions.set(entry.sessionId, entry.worktreeSession);
      break;
    default:
      break;
  }
}

// 【補足】デコード失敗行を診断オブジェクトに変換する。'entry' はここに来ないはずなので例外。
function toDecodeDiagnostic(
  scanned: ScannedTranscriptLine,
): TranscriptIndexDiagnostic {
  switch (scanned.decoded.kind) {
    case 'malformed':
      return {
        kind: 'malformed',
        byteOffset: scanned.byteOffset,
        byteLength: scanned.byteLength,
        line: scanned.line,
      };
    case 'unknown':
      return {
        kind: 'unknown',
        byteOffset: scanned.byteOffset,
        byteLength: scanned.byteLength,
        line: scanned.line,
        ...(scanned.decoded.type ? { type: scanned.decoded.type } : {}),
      };
    case 'invalid-shape':
      return {
        kind: 'invalid-shape',
        byteOffset: scanned.byteOffset,
        byteLength: scanned.byteLength,
        line: scanned.line,
        type: scanned.decoded.type,
      };
    case 'entry':
      throw new Error('Entry lines do not produce decode diagnostics');
    default:
      throw new Error('Unsupported transcript decode result');
  }
}

// 【補足】同期版。ジェネレーターを最後まで一気に実行して結果を返す（非同期版は runTranscriptSteps を使う側で実行）。
export function buildTranscriptIndex(
  scan: TranscriptScanResult,
): TranscriptIndex {
  return drainTranscriptSteps(buildTranscriptIndexSteps(scan));
}
