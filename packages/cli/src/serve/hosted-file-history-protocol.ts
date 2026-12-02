/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { parseManagedToolFileHistoryState } from '@qwen-code/qwen-code-core/tools/managed-tool-file-history-protocol.js';
import type { SerializedFileHistorySnapshot } from '@qwen-code/qwen-code-core/services/fileHistoryService.js';
import { normalizeWorkspaceRelativePath } from './managed-workspace-binding.js';

// 【補足】このファイルの役割: Hosted（ホスト型）ハーネスセッションにおける「ファイル履歴（file history）」の
// データ形式（プロトコル）と、その厳密な検証（パース）関数を定義する。
// ファイル履歴とは、ツール（Write/Edit 等）がワークスペースのファイルを書き換える前に取ったバックアップと
// スナップショットの集合で、プロンプト単位の巻き戻し（rewind / undo）に使われる。
// 主な利用元:
//   - packages/cli/src/serve/hosted-file-history.ts（Session Store への読み書き。parseHostedFileHistoryRecord を使用）
//   - packages/cli/src/serve/managed-runtime-provider-protocol.ts（ワーカーとの制御メッセージ。RawFileHistoryOperation / parseHostedFileHistoryState）
//   - packages/cli/src/serve/managed-runtime-file-history.ts（historyPath によるパス検証）
// 外部（Store やワーカー）から来る値は信頼できないため、`unknown` で受けて形・キー集合・値域まで全て検査する設計。

// 【補足】ファイル履歴の状態本体。
//   - ownerSessionId: この履歴を所有するセッション ID（他セッションの履歴の取り違えを防ぐ）
//   - snapshots: コア側 fileHistoryService のスナップショット（プロンプトごとのバックアップ一覧）
//   - files: ワークスペース相対パス → 最後に確認したファイルの指紋（SHA-256 ダイジェストとパーミッション mode）。
//     null は「ファイルが存在しない」ことを表す。外部からの改変検出に使われる。
// `Record<string, T>` は Java の Map<String, T> に相当する（実体はプレーンなオブジェクト）。
export interface HostedFileHistoryState {
  ownerSessionId: string;
  snapshots: SerializedFileHistorySnapshot[];
  files: Record<string, { digest: string; mode: number } | null>;
}

// 【補足】ワーカー（ランタイム側）へ送るファイル履歴操作の判別共用体（discriminated union）。
// `action` で操作を区別する（Java の sealed interface + record に近い）:
//   - bind: 保存済み状態（または null = 新規）をワーカーの履歴に結び付ける
//   - prepare: promptId のターンで paths を変更する前にバックアップを準備する
//   - snapshot: 現在の状態を取得する
//   - rewind: promptId のスナップショット時点までファイルを巻き戻す
// 送信例: packages/cli/src/serve/hosted-harness-session/lifecycle-routes.ts の undo ルート（bind → rewind）。
export type RawFileHistoryOperation =
  | {
      kind: 'raw-file-history';
      action: 'bind';
      state: HostedFileHistoryState | null;
    }
  | {
      kind: 'raw-file-history';
      action: 'prepare';
      promptId: string;
      paths: string[];
    }
  | { kind: 'raw-file-history'; action: 'snapshot' }
  | { kind: 'raw-file-history'; action: 'rewind'; promptId: string };

// 【補足】履歴に記録するパスの検証。文字列で、'.'（ワークスペースルート自体）でなく、
// 正規化しても変化しない（＝'..' や重複スラッシュ、絶対パス等を含まない正規形の相対パス）ことを要求する。
// 不正なら例外を投げ、正しければそのまま返す（検証付き恒等関数）。パストラバーサル対策の要。
export function historyPath(value: unknown): string {
  if (
    typeof value !== 'string' ||
    value === '.' ||
    normalizeWorkspaceRelativePath(value) !== value
  )
    throw new Error('Invalid Hosted file history path.');
  return value;
}

// 【補足】信頼できない値を HostedFileHistoryState として検証・複製する。手順:
//   1. プレーンなオブジェクトで、キーがちょうど files / ownerSessionId / snapshots の 3 つであり、
//      所有者が引数 owner と一致すること（余計なキーも不足も許さない）
//   2. snapshots はコア側の parseManagedToolFileHistoryState に委譲して検証
//   3. スナップショットが追跡しているパス集合と files のキー集合が完全一致すること
//   4. 各 files の値は null か、{digest: 'sha256:<64桁hex>', mode: 0〜0o7777 の整数} であること
// 最後に structuredClone でディープコピーを返し、呼び出し元の入力オブジェクトとの共有を断つ。
export function parseHostedFileHistoryState(
  value: unknown,
  owner: string,
): HostedFileHistoryState {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid Hosted file history state.');
  const state = value as Record<string, unknown>;
  if (
    Object.keys(state).sort().join(',') !== 'files,ownerSessionId,snapshots' ||
    state['ownerSessionId'] !== owner
  )
    throw new Error('Hosted file history owner conflicts.');
  const { snapshots } = parseManagedToolFileHistoryState({
    ownerSessionId: owner,
    revision: 0,
    snapshots: state['snapshots'],
  });
  const paths = new Set(
    snapshots.flatMap((s) =>
      Object.keys(s.trackedFileBackups).map(historyPath),
    ),
  );
  const files = state['files'];
  if (
    !files ||
    typeof files !== 'object' ||
    Array.isArray(files) ||
    Object.keys(files).length !== paths.size
  )
    throw new Error('Hosted file history files conflict.');
  for (const [file, expected] of Object.entries(files)) {
    if (!paths.has(historyPath(file)))
      throw new Error('Hosted file history file is untracked.');
    if (
      expected !== null &&
      (typeof expected !== 'object' ||
        Array.isArray(expected) ||
        Object.keys(expected).sort().join(',') !== 'digest,mode' ||
        !/^sha256:[a-f0-9]{64}$/.test(expected.digest) ||
        !Number.isSafeInteger(expected.mode) ||
        expected.mode < 0 ||
        expected.mode > 0o7777)
    )
      throw new Error('Invalid Hosted file history file state.');
  }
  return structuredClone({
    ownerSessionId: owner,
    snapshots,
    files: files as HostedFileHistoryState['files'],
  });
}

// 【補足】Session Store に永続化されるファイル履歴レコード（ドメインレコード 'file_history' の中身）。
//   - schemaVersion: リテラル型 1（将来の形式変更検出用）
//   - state: 上記の履歴状態
//   - pendingTurn: ファイル変更を伴うターンが進行中ならその promptId（未決着の義務を示すマーカー）
//   - pendingMessageId: そのターンでツール呼び出しを含むアシスタントメッセージの uuid（pendingTurn がある時のみ）
//   - pendingUndo: undo（巻き戻し）処理中ならその requestId / promptId。クラッシュ後の回復判定に使う
//   - undoReceipts: 完了した undo の受領記録。同じ requestId の再送に同じ結果を返す（冪等性）ために保持
// `?:` はオプショナルプロパティ（存在しない＝undefined を許す）。【推測】後から追加されたフィールドで、古いレコードとの互換のため。
export interface HostedFileHistoryRecord {
  schemaVersion: 1;
  state: HostedFileHistoryState;
  pendingTurn: string | null;
  pendingMessageId?: string;
  pendingUndo: { requestId: string; promptId: string } | null;
  undoReceipts?: Array<{
    requestId: string;
    promptId: string;
    filesChanged: string[];
    conflict: boolean;
  }>;
}

// 【補足】小文字のみの UUID（バージョン 1〜5、RFC 4122 バリアント）にマッチする正規表現。
// requestId / promptId の形式検証に使い、lifecycle-routes.ts 等の HTTP ルートでも再利用される。
export const HOSTED_UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

// 【補足】Store から読んだ JSON を HostedFileHistoryRecord として検証する。
// hosted-file-history.ts の readHostedFileHistory() から呼ばれる。
// `value as HostedFileHistoryRecord` は型アサーション（Java のキャストと違い実行時検査なし）なので、
// 直後の if で各フィールドの型を手作業で確認している。undoReceipts は各要素を細かく検証し、
// 不正箇所をインデックスと理由付きのエラーメッセージで報告する。
export function parseHostedFileHistoryRecord(
  value: unknown,
  owner: string,
): HostedFileHistoryRecord {
  const record = value as HostedFileHistoryRecord;
  if (
    !record ||
    typeof record !== 'object' ||
    Array.isArray(record) ||
    record.schemaVersion !== 1 ||
    !(record.pendingTurn === null || typeof record.pendingTurn === 'string') ||
    (record.pendingMessageId !== undefined &&
      (typeof record.pendingMessageId !== 'string' || !record.pendingTurn)) ||
    !(
      record.pendingUndo === null ||
      (typeof record.pendingUndo?.requestId === 'string' &&
        typeof record.pendingUndo.promptId === 'string')
    )
  )
    throw new Error('Invalid Hosted file history record.');
  const state = parseHostedFileHistoryState(record.state, owner);
  const undoReceipts =
    record.undoReceipts === undefined ? [] : record.undoReceipts;
  if (!Array.isArray(undoReceipts))
    throw new Error(
      'Invalid Hosted file history undo receipts: expected an array.',
    );
  const requests = new Set<string>();
  // Hosted rewind never truncates snapshots and prepare refuses at capacity.
  // Future retention (#13124) must prune dependent receipts in the same commit.
  //
  // 日本語
  // Hosted の rewind はスナップショットを切り詰めず、prepare は容量上限に達すると拒否する。
  // 将来の保持（retention）機能（#13124）を入れる場合は、依存する受領記録（receipt）も同じコミットで削除しなければならない。
  // 【補足】つまり現状は「受領記録の promptId は必ず保持中のスナップショットに存在する」が不変条件で、
  // 下の 'promptId is not a retained snapshot' チェックはその前提に依存している。
  const prompts = new Set(state.snapshots.map((snapshot) => snapshot.promptId));
  for (const [index, receipt] of undoReceipts.entries()) {
    // 【補足】戻り値型 `never` は「決して正常に戻らない（必ず throw する）」ことを表す TypeScript の型。
    const invalid = (reason: string): never => {
      throw new Error(
        `Invalid Hosted file history undo receipt ${index}: ${reason}.`,
      );
    };
    if (
      !receipt ||
      typeof receipt !== 'object' ||
      Array.isArray(receipt) ||
      Object.keys(receipt).sort().join(',') !==
        'conflict,filesChanged,promptId,requestId'
    )
      invalid(
        'expected exactly requestId, promptId, filesChanged and conflict',
      );
    if (
      typeof receipt.requestId !== 'string' ||
      !HOSTED_UUID.test(receipt.requestId)
    )
      invalid('requestId must be a lowercase UUID v1-v5');
    if (
      typeof receipt.promptId !== 'string' ||
      !HOSTED_UUID.test(receipt.promptId)
    )
      invalid('promptId must be a lowercase UUID v1-v5');
    if (!prompts.has(receipt.promptId))
      invalid('promptId is not a retained snapshot');
    if (requests.has(receipt.requestId)) invalid('requestId is duplicated');
    if (typeof receipt.conflict !== 'boolean')
      invalid('conflict must be a boolean');
    if (!Array.isArray(receipt.filesChanged))
      invalid('filesChanged must be an array');
    if (
      receipt.filesChanged.some(
        (file) => typeof file !== 'string' || !Object.hasOwn(state.files, file),
      )
    )
      invalid('filesChanged must contain only tracked paths');
    if (new Set(receipt.filesChanged).size !== receipt.filesChanged.length)
      invalid('filesChanged contains duplicate paths');
    if (receipt.conflict && receipt.filesChanged.length !== 0)
      invalid('conflict must have no changed paths');
    if (
      record.pendingUndo?.requestId === receipt.requestId &&
      record.pendingUndo.promptId !== receipt.promptId
    )
      invalid('promptId does not match pendingUndo');
    requests.add(receipt.requestId);
  }
  // 【補足】pendingMessageId は存在する場合のみスプレッド構文（...）で含める。
  // undefined のプロパティを作らないことで、isDeepStrictEqual による保存済みレコードとの比較が安定する。
  return {
    schemaVersion: 1,
    state,
    pendingTurn: record.pendingTurn,
    ...(record.pendingMessageId !== undefined
      ? { pendingMessageId: record.pendingMessageId }
      : {}),
    pendingUndo: record.pendingUndo,
    undoReceipts,
  };
}
