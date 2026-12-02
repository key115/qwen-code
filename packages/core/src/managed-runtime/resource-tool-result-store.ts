/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ToolResultSegmentStore（managed-tool-result-store.ts）の実装。
// シェル等の stdout / stderr 出力を「セグメント」（最大 1MiB）単位でセッションのリソースストアに
// 決定的なリソース ID で公開し、最後に封印（seal）する。読み出し時はマニフェスト → ページ → セグメントの
// 順に辿って任意のバイト範囲を再構成する。
// - 利用元: packages/cli/src/serve/hosted-shell-publisher.ts、hosted-runtime-recovery.ts、
//   managed-background-delivery.ts、hosted-harness-session/workspace-restore.ts など。
// - HOSTED_TOOL_RESULT_RESOURCE_LIMITS は http-managed-session-store.ts で種類別サイズ上限として使われる。
// - データ形式（マニフェスト・ページ・要求のパーサー）は managed-tool-result.ts にある。
import { createHash } from 'node:crypto';
import type { ManagedSessionDurableRef } from './managed-session-records.js';
import { assertManagedSessionDurableRef } from './managed-session-records.js';
import type { ManagedSessionResourceStore } from './managed-session-storage.js';
import {
  MANAGED_TOOL_RESULT_KINDS as KINDS,
  MANAGED_TOOL_RESULT_LIMITS as LIMITS,
  isToolResultPageAt,
  parseToolResultManifestBytes,
  parseToolResultPageBytes,
  parseToolResultPrefixRequest,
  parseToolResultPublishRequest,
  parseToolResultSealRequest,
  type ToolResultPrefix,
  type ToolResultSealReceipt,
  type ToolResultSegmentReceipt,
  type ToolResultStoreOutcome,
} from './managed-tool-result.js';
import type {
  ToolResultRangeRequest,
  ToolResultSegmentStore,
} from './managed-tool-result-store.js';

// 【補足】リソース ID を呼び出し側が指定して公開できるリソースストア。ID を決定的にすることで、
// 同じセグメントの再公開が同じリソースになり冪等になる。
export interface DurableToolResultResourceStore
  extends ManagedSessionResourceStore {
  publish(
    kind: string,
    bytes: Buffer,
    resourceId?: string,
  ): Promise<ManagedSessionDurableRef>;
}

export const HOSTED_TOOL_RESULT_RESOURCE_LIMITS: Readonly<
  Record<string, number>
> = {
  [KINDS.content]: 1024 * 1024,
  [KINDS.page]: LIMITS.maxPageBytes,
  [KINDS.manifest]: LIMITS.maxManifestBytes,
};

function digest(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

// 【補足】(captureId, streamId, ordinal|'seal') の SHA-256 を決定的なリソース ID にする。
// 'seal' は封印レコード用の特別な ID。
function id(
  captureId: string,
  streamId: string,
  ordinal: number | 'seal',
): string {
  return digest(Buffer.from(JSON.stringify([captureId, streamId, ordinal])));
}

function ref(resourceId: string, bytes: Buffer): ManagedSessionDurableRef {
  return {
    resourceId,
    kind: KINDS.content,
    schemaVersion: 1,
    byteLength: bytes.length,
    digest: digest(bytes),
  };
}

// 【補足】拒否応答の定数: conflict=状態・識別子の矛盾、invalid=要求形式の不正、
// corrupt=ダイジェスト不一致（データ破損）。`as const` で status/code をリテラル型に固定している。
const conflict = {
  status: 'refused',
  code: 'managed_tool_result_conflict',
} as const;
const invalid = {
  status: 'refused',
  code: 'managed_tool_result_invalid',
} as const;
const corrupt = {
  status: 'refused',
  code: 'managed_tool_result_digest_mismatch',
} as const;
const ok = <T>(result: T): ToolResultStoreOutcome<T> => ({
  status: 'ok',
  result,
});

// 【補足】ストリーム（stdout / stderr）ごとのメモリ上の状態。receipts は ordinal 順のセグメントレシート、
// hash はこれまでの全バイトの累積 SHA-256（逐次更新）、sealed は封印済みフラグ。
interface Stream {
  readonly receipts: ToolResultSegmentReceipt[];
  readonly hash: ReturnType<typeof createHash>;
  byteLength: number;
  sealed: boolean;
}

/** One foreground producer, in ordinal order. Active uploads are never resumed. （フォアグラウンドの生産者は 1 つで、ordinal 順に書き込む。進行中のアップロードを再開することはない） */
// 【補足】1 インスタンスは 1 つの captureId 専用（最初の要求で固定され、別 ID は conflict）。
// 状態はメモリ上だけなので、プロセス再起動後に途中から再開することはできない。
export class ResourceToolResultSegmentStore implements ToolResultSegmentStore {
  private captureId: string | undefined;
  private readonly streams = new Map<string, Stream>();
  private closed = false;
  private tail: Promise<unknown> = Promise.resolve();

  constructor(private readonly resources: DurableToolResultResourceStore) {}

  // 【補足】Promise チェーン（tail）で全操作を直列化する簡易ミューテックス。前の操作が失敗しても
  // 後続が実行されるよう tail 側では catch で握りつぶすが、呼び出し元には元の結果（失敗含む）を返す。
  private enqueue<T>(action: () => Promise<T>): Promise<T> {
    if (this.closed)
      return Promise.reject(new Error('Tool result store closed.'));
    const result = this.tail.then(action);
    this.tail = result.catch(() => undefined);
    return result;
  }

  private stream(captureId: string, streamId: string): Stream | undefined {
    if (
      (streamId !== 'stdout' && streamId !== 'stderr') ||
      (this.captureId !== undefined && this.captureId !== captureId)
    )
      return undefined;
    this.captureId = captureId;
    let stream = this.streams.get(streamId);
    if (!stream) {
      stream = {
        receipts: [],
        hash: createHash('sha256'),
        byteLength: 0,
        sealed: false,
      };
      this.streams.set(streamId, stream);
    }
    return stream;
  }

  // 【補足】セグメント 1 つを公開する:
  // 1. 要求を検証（1MiB 超は invalid）。expectedDigest があれば実データと照合（不一致は corrupt）。
  // 2. 同じ ordinal が既にあれば、同一レシートなら冪等に成功、違えば conflict。
  // 3. 封印済み、または ordinal が次の番号でなければ conflict（順序どおりの追記のみ許可）。
  // 4. 決定的 ID でリソースを公開し、返された参照が期待どおりか確認してからメモリ状態を更新する。
  publish(
    request: unknown,
  ): Promise<ToolResultStoreOutcome<ToolResultSegmentReceipt>> {
    return this.enqueue(async () => {
      let input;
      try {
        input = parseToolResultPublishRequest(request);
      } catch {
        return invalid;
      }
      if (input.bytes.byteLength > 1024 * 1024) return invalid;
      const bytes = Buffer.from(input.bytes);
      const receipt = {
        ordinal: input.ordinal,
        byteLength: bytes.length,
        digest: digest(bytes),
      };
      if (
        input.expectedDigest !== null &&
        input.expectedDigest !== receipt.digest
      )
        return corrupt;
      const stream = this.stream(input.captureId, input.streamId);
      if (!stream) return conflict;
      const prior = stream.receipts[input.ordinal];
      if (prior)
        return JSON.stringify(prior) === JSON.stringify(receipt)
          ? ok(prior)
          : conflict;
      if (stream.sealed || input.ordinal !== stream.receipts.length)
        return conflict;
      const resourceId = id(input.captureId, input.streamId, input.ordinal);
      const published = await this.resources.publish(
        KINDS.content,
        bytes,
        resourceId,
      );
      const expected = ref(resourceId, bytes);
      if (
        Object.entries(expected).some(
          ([key, value]) =>
            published[key as keyof ManagedSessionDurableRef] !== value,
        )
      )
        throw new Error('Tool result publication receipt changed.');
      stream.receipts.push(receipt);
      stream.hash.update(bytes);
      stream.byteLength += bytes.length;
      return ok(receipt);
    });
  }

  // 【補足】ストリームを封印する。要求のセグメント数・総バイト数・ダイジェストが実際の累積値と
  // 一致した場合のみ、封印レコード（JSON）を 'seal' ID で公開して sealed にする。
  // 不一致時: セグメント数の違いは conflict、バイト数・ダイジェストの違いは未封印なら corrupt、
  // 封印済みなら conflict。封印済みでも値が一致すれば再公開して成功を返す（冪等）。
  seal(
    request: unknown,
  ): Promise<ToolResultStoreOutcome<ToolResultSealReceipt>> {
    return this.enqueue(async () => {
      let input;
      try {
        input = parseToolResultSealRequest(request);
      } catch {
        return invalid;
      }
      const stream = this.stream(input.captureId, input.streamId);
      if (!stream) return conflict;
      const receipt = this.prefixOf(stream);
      if (input.segmentCount !== receipt.segmentCount) return conflict;
      if (
        input.byteLength !== receipt.byteLength ||
        input.digest !== receipt.digest
      )
        return stream.sealed ? conflict : corrupt;
      const seal = {
        segmentCount: input.segmentCount,
        byteLength: input.byteLength,
        digest: input.digest,
      };
      const bytes = Buffer.from(JSON.stringify(seal));
      await this.resources.publish(
        KINDS.content,
        bytes,
        id(input.captureId, input.streamId, 'seal'),
      );
      stream.sealed = true;
      return ok(seal);
    });
  }

  // 【補足】hash.copy() でハッシュ状態を複製してから digest する（digest() するとハッシュが確定して
  // 以後 update できなくなるため、元のハッシュは追記用に残す）。
  private prefixOf(stream: Stream): ToolResultPrefix {
    return {
      segmentCount: stream.receipts.length,
      byteLength: stream.byteLength,
      digest: stream.hash.copy().digest('hex'),
      sealed: stream.sealed,
    };
  }

  prefix(request: unknown): Promise<ToolResultStoreOutcome<ToolResultPrefix>> {
    return this.enqueue(async () => {
      let input;
      try {
        input = parseToolResultPrefixRequest(request);
      } catch {
        return invalid;
      }
      const stream = this.stream(input.captureId, input.streamId);
      return stream ? ok(this.prefixOf(stream)) : conflict;
    });
  }

  // 【補足】リソースを読み、種類・スキーマ版・サイズ上限・実際の長さとダイジェストをすべて検証する。
  private async read(
    resource: ManagedSessionDurableRef,
    kind: string,
    max: number,
  ): Promise<Buffer> {
    const validated = assertManagedSessionDurableRef(
      { ...resource },
      'tool result resource',
    );
    if (
      validated.kind !== kind ||
      validated.schemaVersion !== 1 ||
      validated.byteLength > max
    ) {
      throw new Error('Tool result resource exceeds its bound.');
    }
    const bytes = await this.resources.read(validated);
    if (
      bytes.length !== validated.byteLength ||
      digest(bytes) !== validated.digest
    )
      throw new Error('Corrupt tool result resource.');
    return bytes;
  }

  // 【補足】バイト範囲 [offset, offset+length) を再構成する:
  // 1. 範囲の妥当性（length はセグメント上限以下）を確認。
  // 2. マニフェストを読み、期待する識別子（テナント〜revision）と完全一致するか確認。
  // 3. 対象ストリームのエントリを探し、範囲がエントリ長に収まるか確認。
  // 4. sealed なら封印レコードが実在し内容が一致することを検証。
  // 5. 各ページを読み、ページ内の各セグメントの [position, end) が要求範囲と重なる部分だけを
  //    セグメントリソースから読んで output バッファへコピーする。
  readRange(
    request: ToolResultRangeRequest,
  ): Promise<ToolResultStoreOutcome<Buffer>> {
    return this.enqueue(async () => {
      const { offset, length } = request;
      if (
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        !Number.isSafeInteger(length) ||
        length < 0 ||
        length > LIMITS.maxSegmentBytes
      )
        return invalid;
      const manifest = parseToolResultManifestBytes(
        await this.read(
          request.manifestRef,
          KINDS.manifest,
          LIMITS.maxManifestBytes,
        ),
      );
      for (const key of [
        'tenantId',
        'sessionId',
        'turnId',
        'executionCallId',
        'callId',
        'invocationDigest',
        'bindingGeneration',
        'captureId',
        'revision',
      ] as const) {
        if (manifest[key] !== request.expectedIdentity?.[key]) return conflict;
      }
      const index = manifest.contents.findIndex(
        (entry) => entry.streamId === request.streamId,
      );
      const entry = manifest.contents[index];
      if (
        !entry ||
        !('pages' in entry.body) ||
        offset > entry.byteLength ||
        length > entry.byteLength - offset
      )
        return invalid;
      if (entry.state === 'sealed') {
        const seal = Buffer.from(
          JSON.stringify({
            segmentCount: entry.body.pages.reduce(
              (sum, page) => sum + page.segmentCount,
              0,
            ),
            byteLength: entry.byteLength,
            digest: entry.digest,
          }),
        );
        await this.read(
          ref(id(manifest.captureId, entry.streamId, 'seal'), seal),
          KINDS.content,
          1024,
        );
      }
      const output = Buffer.alloc(length);
      for (const [pageIndex, pageRef] of entry.body.pages.entries()) {
        const page = parseToolResultPageBytes(
          await this.read(pageRef.ref, KINDS.page, LIMITS.maxPageBytes),
        );
        if (!isToolResultPageAt(manifest, index, pageIndex, page))
          return conflict;
        let position = page.offset;
        for (const [segmentIndex, segment] of page.segments.entries()) {
          const end = position + segment.byteLength;
          if (position < offset + length && end > offset) {
            const bytes = await this.read(
              {
                resourceId: id(
                  manifest.captureId,
                  entry.streamId,
                  page.firstOrdinal + segmentIndex,
                ),
                kind: KINDS.content,
                schemaVersion: 1,
                ...segment,
              },
              KINDS.content,
              1024 * 1024,
            );
            const from = Math.max(position, offset);
            const to = Math.min(end, offset + length);
            bytes.copy(output, from - offset, from - position, to - position);
          }
          position = end;
        }
      }
      return ok(output);
    });
  }

  // 【補足】新規操作を拒否し、キュー中の操作の完了を待ってから状態を破棄する。
  async close(): Promise<void> {
    this.closed = true;
    await this.tail;
    this.streams.clear();
  }
}
