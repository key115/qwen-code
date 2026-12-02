/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ローカルのマネージドセッションのライター（書き込み権）を扱う。
// - acquireLocalManagedSessionWriter(): 既存トランスクリプトのヘッダーから形式を判定し、
//   証明付き引き継ぎ（certified takeover）方式で SessionWriterLease を取得する。
// - prepareLocalManagedSessionWriter(): 引き継いだ形式 2 のジャーナルを「スナップショット形式」に
//   書き換える。コミット済みの内容をページ（最大 16 MiB）に分けてリソースストアへ公開し、
//   トランスクリプトは「ヘッダー + スナップショットベース行」だけに置き換える（ファイルの肥大化対策）。
// 主な呼び出し元: local-jsonl-managed-session-journal-store.ts、config/config.ts、
// managed-session-authority.ts。読み取り側は local-managed-journal-snapshot.ts。
import { randomUUID } from 'node:crypto';
import {
  SessionWriterLease,
  type AcquireSessionWriterLeaseOptions,
} from '../services/session-writer-lease.js';
import {
  managedSessionEventRefs,
  managedSessionKeysEqual,
  type ManagedSessionKey,
  ManagedSessionRecordError,
  parseManagedSessionHeader,
  type ManagedSessionDurableRef,
} from './managed-session-records.js';
import { LocalManagedSessionResourceStore } from './managed-session-resources.js';
import { managedSessionNestedResourceRefs } from './managed-session-resource-references.js';
import { scanManagedSessionJournal } from './managed-session-storage.js';
import {
  LOCAL_MANAGED_JOURNAL_FORMAT,
  LOCAL_MANAGED_SNAPSHOT_BASE,
  LOCAL_MANAGED_SNAPSHOT_FORMAT,
  LOCAL_MANAGED_SNAPSHOT_KIND,
  LOCAL_MANAGED_SNAPSHOT_PAGE_BYTES,
  LOCAL_MANAGED_SNAPSHOT_PAGE_KIND,
  localJournalDigest,
  localJournalObject,
  localJournalPhysicalPrefix,
  parseLocalJournalBase,
  readLocalJournalBytes,
  readLocalManagedJournal,
  type LocalManagedJournalManifest,
} from './local-managed-journal-snapshot.js';

// 【補足】トランスクリプトの各行を JSON として調べ、最初のマネージドセッションヘッダー
// （subtype 'managed_session_header_v1'）を解析して返す。見つからなければ undefined。
function sourceHeader(bytes: Buffer) {
  for (const line of bytes.toString('utf8').split('\n')) {
    if (!line) continue;
    const record = localJournalObject(JSON.parse(line));
    if (record['subtype'] === 'managed_session_header_v1') {
      return parseManagedSessionHeader(record['managedSession']);
    }
  }
  return undefined;
}

/** Acquire writer capability; preparation waits for restore admission. （ライター権を取得する。準備処理は復元の受け入れを待ってから行う） */
// 【補足】ヘッダーの minimumReader が 'managed-session/2' なら形式 2、それ以外（ヘッダー無しを含む）は形式 1
// としてロックを取る。resumeFormatVersion は再開時に使う形式。ファイルが無い（ENOENT）場合は新規扱い。
export async function acquireLocalManagedSessionWriter(
  options: AcquireSessionWriterLeaseOptions,
): Promise<SessionWriterLease> {
  let header;
  try {
    header = sourceHeader(readLocalJournalBytes(options.transcriptPath));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const lease = await SessionWriterLease.acquire({
    ...options,
    takeoverPolicy: 'certified',
    lockSchema: {
      schemaVersion: 3,
      formatVersion:
        header?.minimumReader === 'managed-session/2'
          ? LOCAL_MANAGED_JOURNAL_FORMAT
          : 1,
      resumeFormatVersion: LOCAL_MANAGED_JOURNAL_FORMAT,
    },
  });
  return lease;
}

// 【補足】戻り値: スナップショット化を実行したら true、不要・対象外なら false。処理の流れ:
//   1. 引き継ぎ証明が無い、または形式 2 でなければ何もしない（false）。
//   2. トランスクリプトのヘッダーを確認（別セッションなら例外）。既にスナップショット形式なら false。
//   3. スキャン結果が封印時のコミット証明と一致するか確認（不一致なら ManagedSessionConflictError）。
//      未コミット末尾がある・コミットが 0 件なら false。
//   4. ヘッダーとイベントが参照するリソースを入れ子まで辿って一覧化する（矛盾があれば例外）。
//   5. コミットマーカー行の境界でトランザクション単位にページ分割し、各ページを公開する。
//   6. マニフェストを公開し、トランスクリプトを「物理プレフィックス + ベース行」に置き換える。
//      置き換え後に読み直して論理的なコミット証明が変わっていないことをコールバックで検証する。
// 失敗時は catch でリースを封印し直し（形式バリアを保持）、例外を再送出する。
// 呼び出し元: LocalJsonlManagedSessionJournalHandle.read()、config/config.ts。
export async function prepareLocalManagedSessionWriter(
  lease: SessionWriterLease,
  expectedSessionKey: ManagedSessionKey,
): Promise<boolean> {
  const options = {
    runtimeBaseDir: lease.runtimeBaseDir,
    transcriptPath: lease.transcriptPath,
    sessionId: lease.sessionId,
  };
  const proof = lease.takeoverCommitProof;
  if (
    !proof ||
    lease.managedJournalFormatVersion !== LOCAL_MANAGED_JOURNAL_FORMAT
  )
    return false;
  let header;
  try {
    const bytes = Buffer.from(await lease.readTranscript());
    header = sourceHeader(bytes);
    if (!header) return false;
    if (
      header.sessionKey.sessionId !== options.sessionId ||
      !managedSessionKeysEqual(header.sessionKey, expectedSessionKey)
    ) {
      throw new ManagedSessionRecordError(
        'Local snapshot source has a different Session.',
      );
    }
    if (parseLocalJournalBase(bytes, header.sessionKey)) return false;
    const scan = scanManagedSessionJournal(bytes, header.sessionKey);
    if (
      scan.committed !== proof.last_commit_sequence ||
      (scan.lastMarkerDigest ?? '0'.repeat(64)) !== proof.committed_prefix_hash
    ) {
      // 【補足】動的 import（await import(...)）で必要なときだけ読み込む。
      // 【推測】managed-session-authority.ts がこのファイルを import しているため、循環 import を避ける目的。
      const { ManagedSessionConflictError } = await import(
        './managed-session-authority.js'
      );
      throw new ManagedSessionConflictError(
        'Local snapshot source does not match the sealed writer proof.',
      );
    }
    if (scan.uncommitted > 0 || scan.committed === 0) return false;
    const resources = LocalManagedSessionResourceStore.create({
      runtimeBaseDir: options.runtimeBaseDir,
      sessionKey: header.sessionKey,
    });
    const pending = [
      header.definitionRef,
      header.rootSnapshotRef,
      ...(header.baseTranscriptProof ? [header.baseTranscriptProof] : []),
      ...scan.events.flatMap(managedSessionEventRefs),
    ];
    const refs = new Map<string, ManagedSessionDurableRef>();
    while (pending.length) {
      const ref = pending.pop()!;
      const previous = refs.get(ref.resourceId);
      if (previous) {
        if (
          previous.kind !== ref.kind ||
          previous.schemaVersion !== ref.schemaVersion ||
          previous.byteLength !== ref.byteLength ||
          previous.digest !== ref.digest
        ) {
          throw new ManagedSessionRecordError(
            'Local snapshot resource references conflict.',
          );
        }
        continue;
      }
      refs.set(ref.resourceId, ref);
      pending.push(
        ...managedSessionNestedResourceRefs(ref, await resources.read(ref)),
      );
    }
    // 【補足】ページ分割: 1 行ずつ走査し、コミットマーカー行（トランザクションの終わり）ごとに境界候補を更新する。
    // 現ページにこのトランザクションを足すと上限を超えるなら、直前のトランザクション境界までを 1 ページとして公開する。
    // 1 トランザクション単体で上限を超える場合はページに収められないため例外にする。
    const pages: ManagedSessionDurableRef[] = [];
    let pageStart = 0;
    let transactionEnd = 0;
    let offset = 0;
    while (offset < bytes.length) {
      const end = bytes.indexOf(10, offset);
      if (end < 0)
        throw new ManagedSessionRecordError(
          'Local snapshot source has a torn line.',
        );
      const record = localJournalObject(
        JSON.parse(bytes.subarray(offset, end).toString('utf8')),
      );
      if (record['subtype'] === 'managed_session_commit_v1') {
        if (end + 1 - pageStart > LOCAL_MANAGED_SNAPSHOT_PAGE_BYTES) {
          if (transactionEnd === pageStart)
            throw new ManagedSessionRecordError(
              'Local snapshot transaction exceeds its page budget.',
            );
          pages.push(
            await resources.publishJournalSnapshot(
              LOCAL_MANAGED_SNAPSHOT_PAGE_KIND,
              bytes.subarray(pageStart, transactionEnd),
            ),
          );
          pageStart = transactionEnd;
        }
        transactionEnd = end + 1;
        if (transactionEnd - pageStart > LOCAL_MANAGED_SNAPSHOT_PAGE_BYTES)
          throw new ManagedSessionRecordError(
            'Local snapshot transaction exceeds its page budget.',
          );
      }
      offset = end + 1;
    }
    pages.push(
      await resources.publishJournalSnapshot(
        LOCAL_MANAGED_SNAPSHOT_PAGE_KIND,
        bytes.subarray(pageStart),
      ),
    );
    // 【補足】指定ドメインの最新の domain.committed イベントが持つレコード参照（タイトル・ソース情報）を探す。
    // findLast は配列を末尾から検索する（ES2023）。
    const latestRef = (domain: string) =>
      scan.events.findLast(
        (event) =>
          event.kind === 'domain.committed' &&
          event.payload['domain'] === domain,
      )?.payload['recordRef'] as ManagedSessionDurableRef | undefined;
    const manifest: LocalManagedJournalManifest = {
      format: LOCAL_MANAGED_SNAPSHOT_FORMAT,
      sessionKey: header.sessionKey,
      pages,
      byteLength: bytes.length,
      digest: localJournalDigest(bytes),
      committedSequence: scan.committed,
      lastCommitDigest: scan.lastMarkerDigest!,
      lastRecordUuid: scan.lastRecordUuid!,
      resources: [...refs.values()].sort((a, b) =>
        a.resourceId.localeCompare(b.resourceId),
      ),
      titleRef: latestRef('session_metadata') ?? null,
      sourceRef: latestRef('session_source') ?? null,
    };
    const manifestRef = await resources.publishJournalSnapshot(
      LOCAL_MANAGED_SNAPSHOT_KIND,
      Buffer.from(JSON.stringify(manifest)),
    );
    const physicalPrefix = localJournalPhysicalPrefix(bytes, header);
    const headerRecord = localJournalObject(
      JSON.parse(physicalPrefix.toString('utf8').trimEnd().split('\n').at(-1)!),
    );
    const base = {
      uuid: randomUUID(),
      parentUuid: headerRecord['uuid'],
      type: 'system',
      subtype: LOCAL_MANAGED_SNAPSHOT_BASE,
      sessionId: options.sessionId,
      managedSessionSnapshot: {
        format: LOCAL_MANAGED_SNAPSHOT_FORMAT,
        sessionKey: header.sessionKey,
        manifest: manifestRef,
      },
    };
    const sessionKey = header.sessionKey;
    await lease.replaceManagedTranscript(
      `${physicalPrefix.toString('utf8')}${JSON.stringify(base)}\n`,
      manifest.digest,
      () => {
        const restored = readLocalManagedJournal({ ...options, sessionKey });
        if (
          restored.committed !== scan.committed ||
          restored.lastMarkerDigest !== scan.lastMarkerDigest ||
          restored.lastRecordUuid !== scan.lastRecordUuid ||
          JSON.stringify([...restored.transactions]) !==
            JSON.stringify([...scan.transactions])
        ) {
          throw new ManagedSessionRecordError(
            'Local snapshot replacement changed the logical commit proof.',
          );
        }
      },
    );
    return true;
  } catch (error) {
    // This preserves the barrier; an uncertain physical replacement refuses seal.
    // これにより形式バリアが保たれる。物理的な置き換えが成功したか不確かな場合は、封印が拒否される。
    await lease.sealForHandoff(proof).catch(() => undefined);
    throw error;
  }
}
