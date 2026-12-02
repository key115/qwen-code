/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ホスト型セッションで、メッセージ本文（最終応答の ChatRecord など）を
// リソースストアへ保存する際のチャンク分割と再組み立て。64 KiB 以下なら 1 リソース、超える場合は
// 60 KiB ごとのパーツ + パーツ一覧（マニフェスト）として保存する。
// 主な利用箇所: managed-hook-activation.ts（最終出力の保存）、managed-session-message-projection.ts（読み出し）、
// managed-session-resource-references.ts（参照の閉包計算）、packages/cli/src/serve/workspace-recovery-session.ts。
import {
  assertManagedSessionDurableRef,
  ManagedSessionRecordError,
  type ManagedSessionDurableRef,
  type ManagedSessionJsonValue,
} from './managed-session-records.js';
import type { ManagedSessionResourceStore } from './managed-session-storage.js';

// 【補足】リソース種別: 単一本文 / 分割パーツ / パーツ一覧のマニフェスト。
export const MANAGED_MESSAGE_KIND = 'managed-message';
export const MANAGED_MESSAGE_PART_KIND = 'managed-message-part';
export const MANAGED_MESSAGE_CHUNKS_KIND = 'managed-message-chunks';

/**
 * A part stays under the 64 KiB inline resource limit with margin, matching
 * the Hook message chunking precedent. A model answer routinely outgrows that
 * limit, and the final record must not fail its turn after the delta stream
 * already published the same text in full.
 *
 * 日本語
 * 1 パーツは 64 KiB のインラインリソース上限に余裕を持って収まるサイズにする（Hook メッセージの
 * チャンク分割の前例に合わせた）。モデルの回答はこの上限を日常的に超えるが、差分ストリーム（delta stream）が
 * 同じテキストを既に全文公開した後で、最終レコードの保存失敗によりターンが失敗してはならない。
 */
export const MANAGED_MESSAGE_PART_BYTES = 60 * 1024;
export const MANAGED_MESSAGE_INLINE_BYTES = 64 * 1024;

/**
 * Publishes a reader-facing record body as one inline resource, or — past the
 * inline bound — as ordered byte parts behind a chunk manifest. Parts split on
 * byte offsets, not character boundaries; reassembly concatenates bytes before
 * decoding, so a split never damages the document.
 *
 * 日本語
 * 読み手向けのレコード本文を 1 つのインラインリソースとして、またはインライン上限を超える場合は
 * チャンクマニフェストの背後にある順序付きのバイトパーツとして公開する。パーツは文字境界ではなく
 * バイトオフセットで分割する。再組み立てではデコード前にバイトを連結するので、分割によって文書が
 * 壊れることはない（UTF-8 のマルチバイト文字が途中で切れても問題ない）。
 *
 * 【補足】戻り値は単一本文またはマニフェストへの参照。各パーツを順に await で公開してから最後にマニフェストを公開する。
 */
export async function publishManagedMessageBody(
  resources: ManagedSessionResourceStore,
  body: Buffer,
): Promise<ManagedSessionDurableRef> {
  if (body.byteLength <= MANAGED_MESSAGE_INLINE_BYTES) {
    return resources.publish(MANAGED_MESSAGE_KIND, body);
  }
  const parts: ManagedSessionDurableRef[] = [];
  for (
    let offset = 0;
    offset < body.byteLength;
    offset += MANAGED_MESSAGE_PART_BYTES
  ) {
    parts.push(
      await resources.publish(
        MANAGED_MESSAGE_PART_KIND,
        body.subarray(offset, offset + MANAGED_MESSAGE_PART_BYTES),
      ),
    );
  }
  return resources.publish(
    MANAGED_MESSAGE_CHUNKS_KIND,
    Buffer.from(JSON.stringify({ parts }), 'utf8'),
  );
}

/**
 * Reads a body published by {@link publishManagedMessageBody} through any
 * digest-verifying read: a plain resource comes back as stored, a chunk
 * manifest is reassembled from its parts in order.
 *
 * 日本語
 * {@link publishManagedMessageBody} で公開された本文を、ダイジェストを検証する任意の読み取り関数
 * 経由で読む。通常のリソースは保存されたままの内容が返り、チャンクマニフェストはそのパーツから順番どおりに
 * 再組み立てされる。
 */
export async function readManagedMessageBody(
  read: (ref: ManagedSessionDurableRef) => Promise<Buffer>,
  ref: ManagedSessionDurableRef,
): Promise<Buffer> {
  if (ref.kind !== MANAGED_MESSAGE_CHUNKS_KIND) {
    return read(ref);
  }
  const { parts } = parseManagedMessageChunkManifest(await read(ref));
  // Workspace recovery uses a single-flight RPC for these reads.
  // ワークスペース回復はこれらの読み取りに同時 1 件のみの RPC を使うため、並列化せず順番に読む。
  const buffers: Buffer[] = [];
  for (const part of parts) buffers.push(await read(part));
  return Buffer.concat(buffers);
}

/**
 * The parts a chunk manifest names, for transaction reference closure. Bodies
 * of any other kind reference nothing.
 *
 * 日本語
 * トランザクションの参照閉包（transaction reference closure）のために、チャンクマニフェストが指すパーツを返す。
 * それ以外の種類の本文は何も参照しない（空配列）。
 */
export function managedMessageChunkParts(
  kind: string,
  body: Buffer,
): ManagedSessionDurableRef[] {
  return kind === MANAGED_MESSAGE_CHUNKS_KIND
    ? parseManagedMessageChunkManifest(body).parts
    : [];
}

// 【補足】マニフェスト JSON を検証する。parts が空でない配列で、各要素が managed-message-part 種別の
// 永続参照であることを要求する。
function parseManagedMessageChunkManifest(bytes: Buffer): {
  parts: ManagedSessionDurableRef[];
} {
  const manifest = JSON.parse(bytes.toString('utf8')) as Record<
    string,
    unknown
  >;
  const parts = manifest['parts'];
  if (!Array.isArray(parts) || parts.length === 0) {
    throw new ManagedSessionRecordError(
      'a Managed message chunk manifest must carry parts.',
    );
  }
  return {
    parts: parts.map((part) => {
      const ref = assertManagedSessionDurableRef(
        part as ManagedSessionJsonValue,
        'message chunk part',
      );
      if (ref.kind !== MANAGED_MESSAGE_PART_KIND) {
        throw new ManagedSessionRecordError(
          'a Managed message chunk manifest must reference message parts.',
        );
      }
      return ref;
    }),
  };
}
