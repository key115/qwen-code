/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ローカル保存のマネージドセッション・ジャーナル（JSONL ファイル）が
// 「スナップショット化（圧縮）」されている場合の読み取り・検証ユーティリティ（低レベル部分）。
// スナップショット化されたジャーナルの構造【推測を含む】:
//   1. ヘッダー行（subtype: managed_session_header_v1）。minimumReader が 'managed-session/2' で、
//      旧形式しか読めないリーダーが誤って読まないようにする「リーダーバリア」になる
//   2. ベース行（subtype: managed_session_snapshot_base_v1）。マニフェスト資源への参照を持つ
//   3. 以降、スナップショット後に追記された新しいイベント・コミット行（物理的な末尾 tail）
// マニフェストと、過去のジャーナル内容を最大 16MiB ごとに分割した「ページ」は、
// `<runtimeBaseDir>/resources/<sessionId>/<kind>/<resourceId>` に内容アドレス（SHA-256 = resourceId）で保存される。
// 主な利用元: packages/core/src/managed-runtime/local-managed-journal-snapshot.ts（再エクスポートして完全な
// 再構成を行う）、managed-runtime/local-managed-session-writer.ts、utils/sessionStorageUtils.ts（一覧表示用の
// ヘッダー・タイトル読み取り）。
// 信頼できないファイルを読む前提で、シンボリックリンク拒否・サイズ上限・ダイジェスト照合・読み取り中の変更検出など
// 厳格な検証を行い、違反時は ManagedSessionRecordError を投げる。

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { openSyncNoFollow } from './no-follow-open.js';
import {
  MANAGED_SESSION_LIMITS,
  ManagedSessionRecordError,
} from './managed-session-format.js';
import type {
  ManagedSessionDurableRef,
  ManagedSessionHeader,
  ManagedSessionJsonValue,
  ManagedSessionKey,
} from '../managed-runtime/managed-session-records.js';

// 【補足】以下は資源の kind 名・記録の subtype 名・形式識別子などの定数。
//   SNAPSHOT_KIND: マニフェスト資源の kind / SNAPSHOT_PAGE_KIND: ページ資源の kind
//   SNAPSHOT_BASE: ベース行の subtype / SNAPSHOT_FORMAT: マニフェスト・ベース本文の format 値
//   SNAPSHOT_PAGE_BYTES: 1 ページの最大バイト数（16MiB）/ JOURNAL_FORMAT: ジャーナル形式のバージョン
export const LOCAL_MANAGED_SNAPSHOT_KIND = 'managed-local-journal-snapshot';

export const LOCAL_MANAGED_SNAPSHOT_PAGE_KIND =
  'managed-local-journal-snapshot-page';

export const LOCAL_MANAGED_SNAPSHOT_BASE = 'managed_session_snapshot_base_v1';

export const LOCAL_MANAGED_SNAPSHOT_FORMAT =
  'qwen-managed-local-journal-snapshot/1';

export const LOCAL_MANAGED_SNAPSHOT_PAGE_BYTES = 16 * 1024 * 1024;

export const LOCAL_MANAGED_JOURNAL_FORMAT = 2;

// 【補足】マニフェストの内容。pages: 過去ジャーナルのページ参照（順序どおり）、byteLength / digest: 連結した
// 全ページのサイズとハッシュ、committedSequence / lastCommitDigest / lastRecordUuid: スナップショット時点の
// コミット済み状態、resources: 参照される他の資源、titleRef / sourceRef: セッションのタイトル・ソース情報の参照。
export interface LocalManagedJournalManifest {
  readonly format: typeof LOCAL_MANAGED_SNAPSHOT_FORMAT;
  readonly sessionKey: ManagedSessionKey;
  readonly pages: readonly ManagedSessionDurableRef[];
  readonly byteLength: number;
  readonly digest: string;
  readonly committedSequence: number;
  readonly lastCommitDigest: string;
  readonly lastRecordUuid: string;
  readonly resources: readonly ManagedSessionDurableRef[];
  readonly titleRef: ManagedSessionDurableRef | null;
  readonly sourceRef: ManagedSessionDurableRef | null;
}

// 【補足】ベース行の解析結果。headerEnd: ヘッダー行の直後のバイト位置、baseEnd: ベース行の直後のバイト位置
// （ここから後ろが物理的な tail）。
export interface LocalManagedJournalBase {
  readonly manifest: ManagedSessionDurableRef;
  readonly header: ManagedSessionHeader;
  readonly headerEnd: number;
  readonly baseEnd: number;
}

// 【補足】資源の同一性確認に使う SHA-256（16 進文字列）。
export function localJournalDigest(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

// 【補足】値が（配列でない）プレーンなオブジェクトであることを確認して返す。そうでなければ例外。
export function localJournalObject(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new ManagedSessionRecordError(
      'Local journal snapshot is not an object.',
    );
  }
  return value as Record<string, unknown>;
}

// 【補足】アサーション関数（戻り値型 `asserts condition`）。false なら例外を投げ、戻った後は TypeScript が
// condition を true とみなして型を絞り込む。Java の assert や Guava の checkState に近いが、型推論にも効く。
function requireSnapshot(
  condition: boolean,
  detail: string,
): asserts condition {
  if (!condition)
    throw new ManagedSessionRecordError(`Local journal snapshot ${detail}.`);
}

// 【補足】資源参照（resourceId / kind / schemaVersion / byteLength / digest の 5 項目）として検証して返す。
export function localJournalRef(value: unknown): ManagedSessionDurableRef {
  return assertManagedSessionDurableRef(value as ManagedSessionJsonValue);
}

/** Read one physical generation, including when a frozen byte bound is supplied. （物理的な 1 世代分のファイルを読む。固定されたバイト上限が与えられた場合も含む） */
// 【補足】引数: maxBytes = 読む上限（呼び出し側が事前に決めた「凍結された境界」）、
// expectedBytes = ファイルサイズがこれと一致すべき値（資源ファイル用）。
// シンボリックリンクを辿らずに開き、読み取り前後の stat を比較して、読んでいる最中に差し替え・書き換えが
// 無かったことを確認する。追記で伸びただけなら、先頭部分が変わっていないことをバイト比較で確認する。
export function readLocalJournalBytes(
  filePath: string,
  maxBytes?: number,
  expectedBytes?: number,
): Buffer {
  const fd = openSyncNoFollow(filePath);
  try {
    const before = fs.fstatSync(fd);
    requireSnapshot(before.isFile(), 'is not a regular file');
    requireSnapshot(
      expectedBytes === undefined || before.size === expectedBytes,
      'resource length differs',
    );
    const size =
      maxBytes === undefined ? before.size : Math.min(maxBytes, before.size);
    requireSnapshot(
      Number.isSafeInteger(size) && size >= 0,
      'byte bound is invalid',
    );
    const bytes = readDescriptorPrefix(fd, size);
    const after = fs.fstatSync(fd);
    const current = fs.lstatSync(filePath);
    // Timestamps come from a coarse clock, so a write in the same tick as the
    // previous one leaves them equal. They stand for the bytes only while the
    // size is unchanged too, which assumes no writer brings the file back to
    // the same length with different bytes within one tick, by rewriting it
    // in place or by truncating it and appending again. Comparing the bytes
    // on this path too would catch that, at the cost of reading every
    // unchanged file twice. A file that grew is read again up to the size
    // read the first time, the bound or the size its first stat saw, and
    // those bytes must match.
    // タイムスタンプは粗い時計に由来するので、前回と同じ刻み（tick）内の書き込みでは値が等しいままになる。
    // タイムスタンプがバイト内容を代表できるのはサイズも変わっていない間だけで、これは「1 tick 内に、その場で
    // 書き換えたり、切り詰めて再追記したりして、同じ長さの別内容に戻す書き手はいない」ことを前提としている。
    // この経路でもバイトを比較すればそれも検出できるが、変化していないすべてのファイルを 2 回読むコストがかかる。
    // 伸びたファイルは最初に読んだサイズ（上限、または最初の stat で見たサイズ）まで再度読み、そのバイトが
    // 一致しなければならない。
    requireSnapshot(
      !current.isSymbolicLink() &&
        current.isFile() &&
        current.dev === before.dev &&
        current.ino === before.ino &&
        after.size >= size &&
        ((after.size === before.size &&
          after.ctimeMs === before.ctimeMs &&
          after.mtimeMs === before.mtimeMs) ||
          (after.size > before.size && descriptorPrefixEquals(fd, bytes))),
      'file changed while reading',
    );
    return bytes;
  } catch (error) {
    // 【補足】読み取り中にファイルが消えた（別プロセスによる世代交代など）場合は、記録エラーとして報告する。
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new ManagedSessionRecordError(
        'Local journal generation disappeared while reading.',
      );
    }
    throw error;
  } finally {
    fs.closeSync(fd);
  }
}

const PREFIX_COMPARE_CHUNK_BYTES = 64 * 1024;

/**
 * Whether the descriptor's first bytes are still `expected`, read again in
 * chunks so that a large file is not held twice.
 *
 * 日本語
 * ディスクリプタの先頭バイト列がまだ `expected` と同じかどうか。大きなファイルをメモリに 2 つ分
 * 保持しないよう、チャンク（64KiB）単位で読み直して比較する。
 */
function descriptorPrefixEquals(fd: number, expected: Buffer): boolean {
  const chunk = Buffer.allocUnsafe(
    Math.min(PREFIX_COMPARE_CHUNK_BYTES, expected.length),
  );
  let offset = 0;
  while (offset < expected.length) {
    const count = fs.readSync(
      fd,
      chunk,
      0,
      Math.min(chunk.length, expected.length - offset),
      offset,
    );
    if (
      count <= 0 ||
      !chunk
        .subarray(0, count)
        .equals(expected.subarray(offset, offset + count))
    ) {
      return false;
    }
    offset += count;
  }
  return true;
}

// 【補足】ファイルの先頭 size バイトを確実に読み切る（readSync は要求より少なく返すことがあるためループする）。
// 途中で EOF になれば例外。
function readDescriptorPrefix(fd: number, size: number): Buffer {
  const bytes = Buffer.alloc(size);
  let offset = 0;
  while (offset < size) {
    const count = fs.readSync(fd, bytes, offset, size - offset, offset);
    requireSnapshot(count > 0, 'file ended before its frozen boundary');
    offset += count;
  }
  return bytes;
}

// 【補足】ジャーナル先頭からヘッダー行とベース行を探して検証する。
// 戻り値: スナップショット化されていれば LocalManagedJournalBase、そうでない（通常の）ジャーナルなら undefined。
// ヘッダーがリーダーバリア（managed-session/2）付きなのにベースが無い・壊れている場合は例外にする
// （スナップショット前提のファイルを通常ジャーナルとして誤読しないため）。
// バイト 10 は改行（'\n'）。Buffer のまま行を切り出すことで、バイトオフセットを正確に保つ。
export function parseLocalJournalBase(
  bytes: Buffer,
  sessionKey: ManagedSessionKey,
): LocalManagedJournalBase | undefined {
  let header: ManagedSessionHeader | undefined;
  let headerEnd = 0;
  let offset = 0;
  while (offset < bytes.length) {
    const start = offset;
    const end = bytes.indexOf(10, offset);
    if (end < 0) break;
    const line = bytes.subarray(offset, end).toString('utf8');
    if (line.length === 0) return undefined;
    let record: Record<string, unknown>;
    try {
      record = localJournalObject(
        parseManagedSessionRecordJson(
          line,
          MANAGED_SESSION_LIMITS.maxEventBytes,
        ),
      );
    } catch {
      return undefined;
    }
    offset = end + 1;
    if (record['subtype'] === 'managed_session_header_v1') {
      if (
        localJournalObject(record['managedSession'])['minimumReader'] !==
        'managed-session/2'
      )
        return undefined;
      requireSnapshot(header === undefined, 'header is repeated');
      requireSnapshot(
        end - start <= MANAGED_SESSION_LIMITS.maxHeaderBytes,
        'header exceeds its byte limit',
      );
      header = parseManagedSessionHeader(record['managedSession']);
      requireSnapshot(
        managedSessionKeysEqual(header.sessionKey, sessionKey),
        'scope differs',
      );
      headerEnd = offset;
      continue;
    }
    if (record['subtype'] === LOCAL_MANAGED_SNAPSHOT_BASE) {
      requireSnapshot(
        header !== undefined && headerEnd === start,
        'base precedes its header',
      );
      requireSnapshot(
        header.minimumReader === 'managed-session/2',
        'base has no reader barrier',
      );
      const body = localJournalObject(record['managedSessionSnapshot']);
      requireSnapshot(
        body['format'] === LOCAL_MANAGED_SNAPSHOT_FORMAT &&
          Object.keys(body).length === 3 &&
          record['type'] === 'system' &&
          typeof record['uuid'] === 'string' &&
          record['uuid'].length > 0 &&
          (typeof record['parentUuid'] === 'string' ||
            record['parentUuid'] === null) &&
          record['sessionId'] === sessionKey.sessionId,
        'base fields are invalid',
      );
      requireSnapshot(
        managedSessionKeysEqual(
          assertManagedSessionKey(
            body['sessionKey'] as ManagedSessionJsonValue,
          ),
          sessionKey,
        ),
        'base scope differs',
      );
      const manifest = localJournalRef(body['manifest']);
      requireSnapshot(
        manifest.kind === LOCAL_MANAGED_SNAPSHOT_KIND &&
          manifest.resourceId === manifest.digest,
        'manifest ref is invalid',
      );
      return { manifest, header, headerEnd, baseEnd: offset };
    }
    if (header !== undefined) {
      requireSnapshot(
        header.minimumReader !== 'managed-session/2',
        'base is missing',
      );
      return undefined;
    }
  }
  requireSnapshot(
    header?.minimumReader !== 'managed-session/2',
    'base is incomplete',
  );
  return undefined;
}

// 【補足】資源ファイル `<runtimeBaseDir>/resources/<sessionId>/<kind>/<resourceId>` を読み、
// 長さとダイジェストが参照と一致することを検証して返す。
// パス要素に '.'、'..'、'/'、'\\' を許さずパストラバーサルを防ぎ、途中のディレクトリがシンボリックリンクで
// ないことも確認する。資源 1 つの上限は 64MiB。
export function readLocalJournalResource(
  runtimeBaseDir: string,
  sessionKey: ManagedSessionKey,
  ref: ManagedSessionDurableRef,
): Buffer {
  const root = path.join(runtimeBaseDir, 'resources', sessionKey.sessionId);
  for (const segment of [sessionKey.sessionId, ref.kind, ref.resourceId]) {
    requireSnapshot(
      segment.length > 0 &&
        segment !== '.' &&
        segment !== '..' &&
        !/[/\\]/.test(segment),
      'resource path is invalid',
    );
  }
  for (const directory of [
    path.dirname(root),
    root,
    path.join(root, ref.kind),
  ]) {
    const stat = fs.lstatSync(directory);
    requireSnapshot(
      stat.isDirectory() && !stat.isSymbolicLink(),
      'resource directory is not private',
    );
  }
  requireSnapshot(
    ref.byteLength <= 64 * 1024 * 1024,
    'resource exceeds its byte limit',
  );
  const bytes = readLocalJournalBytes(
    path.join(root, ref.kind, ref.resourceId),
    undefined,
    ref.byteLength,
  );
  requireSnapshot(
    bytes.length === ref.byteLength && localJournalDigest(bytes) === ref.digest,
    'resource length or digest differs',
  );
  return bytes;
}

// 【補足】マニフェスト資源を読み込み、全 11 フィールドの形と値（ページ参照、ハッシュ形式、シーケンス番号等）を
// 厳格に検証して LocalManagedJournalManifest に変換する。
export function readLocalJournalManifest(
  runtimeBaseDir: string,
  sessionKey: ManagedSessionKey,
  ref: ManagedSessionDurableRef,
): LocalManagedJournalManifest {
  requireSnapshot(
    ref.kind === LOCAL_MANAGED_SNAPSHOT_KIND &&
      ref.resourceId === ref.digest &&
      ref.schemaVersion === 1,
    'manifest reference is invalid',
  );
  const value = localJournalObject(
    parseManagedSessionRecordJson(
      readLocalJournalResource(runtimeBaseDir, sessionKey, ref).toString(
        'utf8',
      ),
      ref.byteLength,
    ),
  );
  requireSnapshot(
    value['format'] === LOCAL_MANAGED_SNAPSHOT_FORMAT &&
      Object.keys(value).length === 11,
    'manifest fields are invalid',
  );
  const key = assertManagedSessionKey(
    value['sessionKey'] as ManagedSessionJsonValue,
  );
  requireSnapshot(
    managedSessionKeysEqual(key, sessionKey),
    'manifest scope differs',
  );
  const list = (field: string) => {
    const items = value[field];
    requireSnapshot(Array.isArray(items), `${field} is not an array`);
    return items.map(localJournalRef);
  };
  const pages = list('pages');
  requireSnapshot(
    pages.length > 0 &&
      pages.every(
        (page) =>
          page.kind === LOCAL_MANAGED_SNAPSHOT_PAGE_KIND &&
          page.schemaVersion === 1 &&
          page.resourceId === page.digest &&
          page.byteLength <= LOCAL_MANAGED_SNAPSHOT_PAGE_BYTES,
      ),
    'page reference is invalid',
  );
  requireSnapshot(
    Number.isSafeInteger(value['byteLength']) &&
      (value['byteLength'] as number) > 0 &&
      Number.isSafeInteger(value['committedSequence']) &&
      (value['committedSequence'] as number) > 0 &&
      typeof value['digest'] === 'string' &&
      /^[0-9a-f]{64}$/.test(value['digest']) &&
      typeof value['lastCommitDigest'] === 'string' &&
      /^[0-9a-f]{64}$/.test(value['lastCommitDigest']) &&
      typeof value['lastRecordUuid'] === 'string',
    'manifest head is invalid',
  );
  return {
    format: LOCAL_MANAGED_SNAPSHOT_FORMAT,
    sessionKey: key,
    pages,
    byteLength: value['byteLength'] as number,
    digest: value['digest'],
    committedSequence: value['committedSequence'] as number,
    lastCommitDigest: value['lastCommitDigest'],
    lastRecordUuid: value['lastRecordUuid'],
    resources: list('resources'),
    titleRef:
      value['titleRef'] === null ? null : localJournalRef(value['titleRef']),
    sourceRef:
      value['sourceRef'] === null ? null : localJournalRef(value['sourceRef']),
  };
}

/** Metadata readers need only the manifest and current physical tail. （メタデータの読み取りにはマニフェストと現在の物理的な末尾だけがあればよい） */
// 【補足】セッション一覧等でタイトル（session_metadata）やソース（session_source）だけが欲しい場合に、
// 全ページを再構成せずに最新値を得る。手順:
//   1. ヘッダーとベースを見つけ、マニフェストの titleRef / sourceRef を初期値にする
//   2. tail の domain.committed イベントを pending に溜め、commit 行が来たらそのシーケンス範囲に含まれるものだけを
//      確定させる（コミットされていない書きかけのイベントは無視する）
//   3. 最終的な参照先の資源を読んで JSON として返す
// スナップショット化されていなければ undefined、値が無ければ {}。
export function readLocalSnapshotDomainBody(
  bytes: Buffer,
  runtimeBaseDir: string,
  domain: 'session_metadata' | 'session_source',
): { body?: unknown } | undefined {
  let header: ManagedSessionHeader | undefined;
  for (const line of bytes.toString('utf8').split('\n')) {
    if (!line) break;
    const record = localJournalObject(JSON.parse(line));
    if (record['subtype'] === 'managed_session_header_v1') {
      header = parseManagedSessionHeader(record['managedSession']);
      break;
    }
  }
  if (!header) return undefined;
  const base = parseLocalJournalBase(bytes, header.sessionKey);
  if (!base) return undefined;
  const manifest = readLocalJournalManifest(
    runtimeBaseDir,
    header.sessionKey,
    base.manifest,
  );
  const pending = new Map<number, ManagedSessionDurableRef>();
  let latest =
    domain === 'session_metadata' ? manifest.titleRef : manifest.sourceRef;
  const lines = bytes.subarray(base.baseEnd).toString('utf8').split('\n');
  lines.pop();
  for (const line of lines) {
    const record = localJournalObject(JSON.parse(line));
    const body = localJournalObject(record['managedSession']);
    if (
      record['subtype'] === 'managed_session_event_v1' &&
      body['kind'] === 'domain.committed'
    ) {
      const payload = localJournalObject(body['payload']);
      if (payload['domain'] === domain)
        pending.set(
          body['sequence'] as number,
          localJournalRef(payload['recordRef']),
        );
    }
    if (record['subtype'] === 'managed_session_commit_v1') {
      for (const [sequence, ref] of pending) {
        if (
          sequence >= (body['firstSequence'] as number) &&
          sequence <= (body['lastSequence'] as number)
        )
          latest = ref;
      }
      pending.clear();
    }
  }
  return latest
    ? {
        body: JSON.parse(
          readLocalJournalResource(
            runtimeBaseDir,
            header.sessionKey,
            latest,
          ).toString('utf8'),
        ) as unknown,
      }
    : {};
}

/** Ownership and a maximal header need not fit together in a display window. （所有権記録と最大サイズのヘッダーが表示用の読み取り窓に一緒に収まる必要はない） */
// 【補足】ファイル先頭から行を順に読み、マネージドセッションのヘッダーを返す。先頭に
// session_execution_engine（実行エンジンの所有権を示す記録）が来るのは許すが、それ以外が来たらマネージド
// セッションではないとして undefined。ファイル全体を読まずに済むようジェネレーターで逐次読む。
export function readLocalJournalHeader(
  filePath: string,
): ManagedSessionHeader | undefined {
  for (const { line, complete } of localJournalPrefixLines(filePath)) {
    if (!complete) return undefined;
    const record = localJournalObject(
      parseManagedSessionRecordJson(
        line.toString('utf8'),
        MANAGED_SESSION_LIMITS.maxEventBytes,
      ),
    );
    if (record['subtype'] === 'managed_session_header_v1') {
      requireSnapshot(
        line.length <= MANAGED_SESSION_LIMITS.maxHeaderBytes,
        'header exceeds its byte limit',
      );
      return parseManagedSessionHeader(record['managedSession']);
    }
    if (record['subtype'] !== 'session_execution_engine') return undefined;
  }
  return undefined;
}

// 【補足】ファイルの最初の 1 行だけを返す（ジェネレーターの最初の値だけ取り出して終了する）。
export function readLocalJournalFirstLine(
  filePath: string,
): string | undefined {
  for (const { line } of localJournalPrefixLines(filePath))
    return line.toString('utf8');
  return undefined;
}

// 【補足】ジェネレーター関数（`function*`）。ファイルを 64KiB ずつ読み、改行ごとに行を yield する。
// 呼び出し側がループを抜けると finally が走り、ファイルが閉じられる。1 行が maxEventBytes を超えたら例外。
// 最後の改行で終わらない残りは complete: false として返す。
function* localJournalPrefixLines(
  filePath: string,
): Generator<{ line: Buffer; complete: boolean }> {
  const fd = openSyncNoFollow(filePath);
  try {
    const chunk = Buffer.alloc(64 * 1024);
    let pending = Buffer.alloc(0);
    for (;;) {
      const count = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (!count) {
        if (pending.length) yield { line: pending, complete: false };
        return;
      }
      pending = Buffer.concat([pending, chunk.subarray(0, count)]);
      let end: number;
      while ((end = pending.indexOf(10)) >= 0) {
        const line = pending.subarray(0, end);
        requireSnapshot(
          line.length <= MANAGED_SESSION_LIMITS.maxEventBytes,
          'ownership record exceeds its byte limit',
        );
        pending = pending.subarray(end + 1);
        yield { line, complete: true };
      }
      requireSnapshot(
        pending.length <= MANAGED_SESSION_LIMITS.maxEventBytes,
        'ownership record exceeds its byte limit',
      );
    }
  } finally {
    fs.closeSync(fd);
  }
}

// 【補足】ジャーナル先頭からヘッダー行までを取り出し、ヘッダーの minimumReader を 'managed-session/2' に
// 書き換えた新しい先頭部分を作る。スナップショット化したファイルを書き出す際の先頭部分として使われる
// （managed-runtime/local-managed-session-writer.ts 等）。
export function localJournalPhysicalPrefix(
  bytes: Buffer,
  header: ManagedSessionHeader,
): Buffer {
  const lines: string[] = [];
  for (const line of bytes.toString('utf8').split('\n')) {
    const record = localJournalObject(JSON.parse(line));
    if (record['subtype'] === 'managed_session_header_v1') {
      lines.push(
        JSON.stringify({
          ...record,
          managedSession: { ...header, minimumReader: 'managed-session/2' },
        }),
      );
      return Buffer.from(`${lines.join('\n')}\n`);
    }
    lines.push(line);
  }
  throw new ManagedSessionRecordError('Local snapshot source has no header.');
}

// 【補足】サイズ上限付きで JSON を解析し、さらに全ノードを走査して「数値が有限（NaN/Infinity でない）」
// 「ネストが maxJsonDepth 以内」を確認する。再帰ではなく明示的なスタック（pending）で走査するので、
// 深いネストでもコールスタックが溢れない。
function parseManagedSessionRecordJson(text: string, maximum: number): unknown {
  requireSnapshot(
    Buffer.byteLength(text) <= maximum,
    'record exceeds its byte limit',
  );
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new ManagedSessionRecordError(
      'Local journal snapshot JSON is invalid.',
    );
  }
  const pending: Array<{ value: unknown; depth: number }> = [
    { value, depth: 1 },
  ];
  while (pending.length) {
    const item = pending.pop()!;
    if (typeof item.value === 'number')
      requireSnapshot(Number.isFinite(item.value), 'number is not finite');
    if (item.value !== null && typeof item.value === 'object') {
      requireSnapshot(
        item.depth <= MANAGED_SESSION_LIMITS.maxJsonDepth,
        'JSON exceeds its depth limit',
      );
      for (const child of Object.values(item.value))
        pending.push({ value: child, depth: item.depth + 1 });
    }
  }
  return value;
}

// 【補足】セッションキー（tenantId / workspaceId / sessionId の 3 項目）を検証する。各値は空でなく 512 バイト以内で、
// 制御文字（コード 32 未満と 127）を含まないこと。
function assertManagedSessionKey(value: unknown): ManagedSessionKey {
  const key = localJournalObject(value);
  requireSnapshot(
    Object.keys(key).length === 3 &&
      [key['tenantId'], key['workspaceId'], key['sessionId']].every(
        (part) =>
          typeof part === 'string' &&
          part.length > 0 &&
          Buffer.byteLength(part) <= 512 &&
          [...part].every(
            (character) =>
              character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127,
          ),
      ),
    'scope is invalid',
  );
  return {
    tenantId: key['tenantId'] as string,
    workspaceId: key['workspaceId'] as string,
    sessionId: key['sessionId'] as string,
  };
}

function managedSessionKeysEqual(
  a: ManagedSessionKey,
  b: ManagedSessionKey,
): boolean {
  return (
    a.tenantId === b.tenantId &&
    a.workspaceId === b.workspaceId &&
    a.sessionId === b.sessionId
  );
}

// 【補足】資源参照の厳格な検証。キーがちょうど 5 個、digest は 64 桁の小文字 16 進（SHA-256）であること。
function assertManagedSessionDurableRef(
  value: unknown,
): ManagedSessionDurableRef {
  const ref = localJournalObject(value);
  requireSnapshot(
    Object.keys(ref).length === 5 &&
      [ref['resourceId'], ref['kind']].every(
        (part) =>
          typeof part === 'string' &&
          part.length > 0 &&
          Buffer.byteLength(part) <= 512,
      ) &&
      Number.isSafeInteger(ref['schemaVersion']) &&
      (ref['schemaVersion'] as number) > 0 &&
      Number.isSafeInteger(ref['byteLength']) &&
      (ref['byteLength'] as number) >= 0 &&
      typeof ref['digest'] === 'string' &&
      /^[0-9a-f]{64}$/.test(ref['digest']),
    'resource reference is invalid',
  );
  return {
    resourceId: ref['resourceId'] as string,
    kind: ref['kind'] as string,
    schemaVersion: ref['schemaVersion'] as number,
    byteLength: ref['byteLength'] as number,
    digest: ref['digest'] as string,
  };
}

// The filesystem envelope is checked here; native replay validates the complete source header.
// ここではファイルシステム上の外枠だけを検査し、完全なソースヘッダーの検証はネイティブの再生（replay）処理が行う。
function parseManagedSessionHeader(value: unknown): ManagedSessionHeader {
  const header = localJournalObject(value);
  requireSnapshot(
    header['formatVersion'] === 1 &&
      header['engine'] === 'managed' &&
      ['managed-session/1', 'managed-session/2'].includes(
        String(header['minimumReader']),
      ) &&
      typeof header['createdBy'] === 'string',
    'physical header is invalid',
  );
  return {
    formatVersion: 1,
    minimumReader: header['minimumReader'] as string,
    engine: 'managed',
    sessionKey: assertManagedSessionKey(header['sessionKey']),
    definitionRef: localJournalRef(header['definitionRef']),
    rootSnapshotRef: localJournalRef(header['rootSnapshotRef']),
    createdBy: header['createdBy'],
    ...(header['baseTranscriptProof'] === undefined
      ? {}
      : {
          baseTranscriptProof: localJournalRef(header['baseTranscriptProof']),
        }),
  };
}
