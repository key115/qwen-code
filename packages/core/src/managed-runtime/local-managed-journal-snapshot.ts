/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ローカルのマネージドセッションのジャーナル（JSONL トランスクリプト）を読み、
// ManagedSessionJournalScan を返す readLocalManagedJournal() を提供する。
// ジャーナルは 2 形式あり得る:
//   - 通常形式: ファイル全体がそのままイベント列。
//   - スナップショット形式（形式 2）: ファイル先頭は「ヘッダー + スナップショットベース行」だけで、
//     過去のコミット済み部分（プレフィックス）はリソースストアに保存したページへ退避済み。
//     読むときはマニフェストのページを連結して論理的なジャーナルを復元する。
// スナップショットを作る側は local-managed-session-writer.ts の prepareLocalManagedSessionWriter()。
// 低レベルの読み取り関数は ../utils/local-managed-journal-snapshot.ts にあり、ここで再 export している。
// 主な呼び出し元: local-jsonl-managed-session-journal-store.ts、local-managed-session-writer.ts。
import {
  ManagedSessionRecordError,
  managedSessionEventRefs,
  type ManagedSessionKey,
} from './managed-session-records.js';
import { managedSessionNestedResourceRefs } from './managed-session-resource-references.js';
import {
  scanManagedSessionJournal,
  type ManagedSessionJournalScan,
} from './managed-session-storage.js';
import {
  readLocalJournalBytes,
  parseLocalJournalBase,
  readLocalJournalManifest,
  readLocalJournalResource,
  localJournalDigest,
  localJournalPhysicalPrefix,
} from '../utils/local-managed-journal-snapshot.js';
export * from '../utils/local-managed-journal-snapshot.js';

// 【補足】条件が偽なら例外を投げるアサーション関数。戻り値型 `asserts condition` により、
// 呼び出し後は TypeScript の型推論上 condition が真であると扱われる（型ガードの一種）。
function requireSnapshot(
  condition: boolean,
  detail: string,
): asserts condition {
  if (!condition)
    throw new ManagedSessionRecordError(`Local journal snapshot ${detail}.`);
}

// 【補足】処理の流れ（同期処理。ファイル I/O も同期 API を使う）:
//   1. トランスクリプトを読む（存在しなければ空のジャーナルとしてスキャン）。
//   2. スナップショットベース行が無ければ、通常形式としてそのままスキャンして返す。
//   3. マニフェストとページを読み、連結したプレフィックスの長さ・SHA-256・コミット証明を検証する。
//   4. 物理ファイル先頭（ヘッダー部）がプレフィックスから再構成したものと一致するか確認する。
//   5. マニフェスト記載のリソースと、ベース行以降（末尾）のイベントが参照するリソースを辿って検証する。
//   6. 「プレフィックス + 末尾」を論理ジャーナルとしてスキャンし、バイト位置は物理ファイル基準に換算して返す。
export function readLocalManagedJournal(options: {
  readonly transcriptPath: string;
  readonly runtimeBaseDir: string;
  readonly sessionKey: ManagedSessionKey;
  readonly maxBytes?: number;
}): ManagedSessionJournalScan {
  let bytes: Buffer;
  try {
    bytes = readLocalJournalBytes(options.transcriptPath, options.maxBytes);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return scanManagedSessionJournal(Buffer.alloc(0), options.sessionKey);
    throw error;
  }
  const base = parseLocalJournalBase(bytes, options.sessionKey);
  if (!base) return scanManagedSessionJournal(bytes, options.sessionKey);
  const manifest = readLocalJournalManifest(
    options.runtimeBaseDir,
    options.sessionKey,
    base.manifest,
  );
  const chunks = manifest.pages.map((ref) =>
    readLocalJournalResource(options.runtimeBaseDir, options.sessionKey, ref),
  );
  const prefix = Buffer.concat(chunks);
  requireSnapshot(
    prefix.length === manifest.byteLength &&
      localJournalDigest(prefix) === manifest.digest,
    'prefix bytes differ',
  );
  const original = scanManagedSessionJournal(prefix, options.sessionKey);
  requireSnapshot(
    original.uncommitted === 0 &&
      original.committedBytes === prefix.length &&
      original.committed === manifest.committedSequence &&
      original.lastMarkerDigest === manifest.lastCommitDigest &&
      original.lastRecordUuid === manifest.lastRecordUuid,
    'prefix commit proof differs',
  );
  requireSnapshot(
    localJournalPhysicalPrefix(prefix, original.header!).equals(
      bytes.subarray(0, base.headerEnd),
    ),
    'ownership prefix differs from its source',
  );
  for (const ref of manifest.resources)
    readLocalJournalResource(options.runtimeBaseDir, options.sessionKey, ref);
  const logical = scanManagedSessionJournal(
    Buffer.concat([prefix, bytes.subarray(base.baseEnd)]),
    options.sessionKey,
  );
  // 【補足】末尾（スナップショット後に追記された）イベントの参照を、入れ子も含めてスタックで辿る。
  // 既に検証済みの ID はメタデータの一致だけ確認し、新しい ID はリソースを読んで子参照を積む。
  const verified = new Map(
    manifest.resources.map((ref) => [ref.resourceId, ref]),
  );
  const pending = logical.events
    .filter((event) => event.sequence > manifest.committedSequence)
    .flatMap(managedSessionEventRefs);
  while (pending.length) {
    const ref = pending.pop()!;
    const previous = verified.get(ref.resourceId);
    if (previous) {
      requireSnapshot(
        previous.kind === ref.kind &&
          previous.schemaVersion === ref.schemaVersion &&
          previous.byteLength === ref.byteLength &&
          previous.digest === ref.digest,
        'tail resource references conflict',
      );
      continue;
    }
    verified.set(ref.resourceId, ref);
    pending.push(
      ...managedSessionNestedResourceRefs(
        ref,
        readLocalJournalResource(
          options.runtimeBaseDir,
          options.sessionKey,
          ref,
        ),
      ),
    );
  }
  // 【補足】論理ジャーナル上のバイト位置を、物理ファイル上の位置に換算する
  // （物理 = baseEnd + 論理 − プレフィックス長）。recoverUncommittedTail() の切り詰め位置などに使われる。
  return {
    ...logical,
    headerBytes: base.headerEnd,
    committedBytes: base.baseEnd + logical.committedBytes - prefix.length,
    uncommittedBytes:
      bytes.length - (base.baseEnd + logical.committedBytes - prefix.length),
  };
}
