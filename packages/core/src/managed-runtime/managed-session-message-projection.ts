/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Managed Session の権威ログ（authoritative journal）と、
// 従来の会話履歴レコード（ChatRecord）との相互変換を担う。
// - 書き込み: ManagedSessionMessageProjection.commit が ChatRecord を本文リソースとして
//   公開し、`message.committed` イベントとしてジャーナルに追記する
//   （managed-session-record-sink.ts の ManagedSessionRecordSink から呼ばれる）。
// - 読み出し（射影 = projection）: ジャーナルのイベントを順に辿り、本文を読んで
//   ChatRecord の配列を再構築する。
//   * projectManagedModelRecords: モデル向け履歴（managed-side-query.ts からも使用）
//   * readManagedSessionRecords / readManagedSessionRecordsAndTitle: 書き手ロックを
//     取らない読み取り専用経路（../config/config.ts、../services/session-transcript-reader.ts）
// - ManagedMessageBodyCache: 何度も再構築される本文をプロセス内でキャッシュする LRU 風の仕組み。
import { createHash } from 'node:crypto';
import type { ChatRecord } from '../services/chatRecordingService.js';
import {
  getManagedExecutionDiagnostics,
  executionDiagnosticDigest,
  type ManagedInvocationObservation,
} from './managed-execution-diagnostics.js';
import {
  assertManagedSessionDurableRef,
  MANAGED_SESSION_FORMAT_VERSION,
  ManagedSessionRecordError,
  managedSessionReaderFacingBody,
  safeErrorValue,
  validateManagedReaderFacingRecord,
  type ManagedSessionDurableRef,
  type ManagedSessionEvent,
  type ManagedSessionKey,
} from './managed-session-records.js';
import {
  readManagedSessionLog,
  type LocalManagedSessionAuthority,
  type ManagedSessionActor,
  type ManagedSessionCommand,
  type ManagedSessionCommitReceipt,
} from './managed-session-authority.js';
import {
  MANAGED_MESSAGE_KIND,
  publishManagedMessageBody,
  readManagedMessageBody,
} from './managed-message-chunks.js';
import {
  LocalManagedSessionResourceStore,
  readManagedBranchCheckpoint,
} from './managed-session-resources.js';
import type {
  ManagedSessionJournalScan,
  ManagedSessionResourceStore,
} from './managed-session-storage.js';

/**
 * Raised while projecting a Managed journal when the caller supplied a byte
 * budget and the next reader-facing record would cross it. Thrown before the
 * remaining resource bodies are read, so an all-replay budget bounds decode
 * allocation rather than only the already-materialized record list.
 *
 * 日本語
 * Managed ジャーナルを射影する際、呼び出し側がバイト予算を指定していて、次の
 * 読者向け（reader-facing）レコードがそれを超えるときに投げられる。残りのリソース
 * 本体を読む前に投げるので、全再生（all-replay）の予算は既に実体化したレコード一覧
 * だけでなく、デコード時のメモリ確保量も制限する。
 */
export class ManagedSessionProjectionLimitError extends Error {
  constructor(
    readonly measuredBytes: number,
    readonly maxBytes: number,
  ) {
    super(
      `Managed session projection exceeds ${maxBytes} bytes (measured ${measuredBytes})`,
    );
    this.name = 'ManagedSessionProjectionLimitError';
  }
}

/**
 * Charged bytes (bodies plus a fixed per-entry overhead) of the verified
 * message bodies that the projections of one process keep.
 * A Harness rebuilds a Session's history from its message bodies several times
 * per Turn; without a cache every rebuild read every body of the Session again.
 * The bound keeps resident Sessions from each holding their whole history:
 * active Sessions stay warm and idle ones fall out first, except that a Session
 * found to exceed the bound on its own only uses free room (see
 * `ManagedMessageBodyCache`).
 *
 * 日本語
 * 1 プロセスの射影群が保持する、検証済みメッセージ本文の課金バイト数（本文 +
 * エントリごとの固定オーバーヘッド）の上限。Harness は 1 ターンの間に何度も
 * メッセージ本文から Session の履歴を再構築する。キャッシュが無いと、再構築の
 * たびに Session の全本文を読み直していた。この上限により、常駐する Session が
 * それぞれ履歴全体を抱え込むことを防ぐ: 活発な Session はキャッシュに残り、
 * アイドルな Session から先に追い出される。ただし単独で上限を超えると判明した
 * Session は空き領域しか使わない（`ManagedMessageBodyCache` を参照）。
 */
export const MANAGED_MESSAGE_BODY_CACHE_BYTES = 64 * 1024 * 1024;

/**
 * What the cache charges each entry on top of its body: the key, the map entry,
 * the buffer objects and the buffer's own allocation, measured at 520 to 740
 * bytes on Node 22 and rounded up, so that many small bodies cannot hold
 * several times the bound.
 *
 * 日本語
 * キャッシュが本文に加えて各エントリに課金するバイト数: キー、Map のエントリ、
 * Buffer オブジェクト、Buffer 自体の確保領域。Node 22 で 520〜740 バイトと計測され
 * それを切り上げた値。小さな本文が大量にあっても上限の何倍ものメモリを
 * 保持できないようにするため。
 */
export const MANAGED_MESSAGE_BODY_ENTRY_BYTES = 768;

/** The cached bodies of one resource store, least recently read first. （1 つのリソースストアのキャッシュ済み本文。最も昔に読まれたものが先頭） */
// 【補足】JS の Map は挿入順を保持するので、「削除して再挿入」で末尾へ移すだけで
// LRU（Least Recently Used）順を表現できる。
interface StoreBodies {
  readonly entries: Map<string, Buffer>;
  /** Charged bytes of the entries. （エントリの課金バイト数の合計） */
  bytes: number;
  /**
   * Keeping another of the store's own bodies, one that fits the bound alone,
   * once would have taken them past the bound.
   *
   * 日本語
   * （単独では上限内に収まる）自ストアの本文をもう 1 つ保持しようとした際に、
   * 自ストア分の合計が上限を超えることが一度でもあったか。
   */
  oversized: boolean;
}

// 【補足】キャッシュキー。ref の全識別要素を NUL 区切りで連結し、内容が異なる参照が
// 同じキーにならないようにする。
function bodyKey(ref: ManagedSessionDurableRef): string {
  return [
    ref.resourceId,
    ref.kind,
    ref.schemaVersion,
    ref.byteLength,
    ref.digest,
  ].join('\u0000');
}

/**
 * Message bodies already read through a projection, or handed over by a caller
 * that read them through the same store (`remember`). A body is immutable and
 * its ref names its kind, length and digest, so an entry is exactly the body
 * the store's verified read returned for that ref, assembled whole for a
 * chunked one. A cached body is not read through the store again, so a store
 * check that runs on every read, such as a writer fence, no longer runs for
 * it. Entries are kept per resource store, so Sessions never share them, and a
 * store's entries are released when the store itself is collected. Only reads
 * fill the cache, a projection's own or one the caller made through the same
 * store and hands over (`remember`): a body nobody has read through the store
 * is still read from it, and fails the projection if the store no longer has
 * it.
 *
 * The resource store's own read contract does not change. Readers that open
 * their own store, such as `readManagedSessionRecords`, read it on every call,
 * so if a store loses a body that a committed event references, they fail,
 * while a projection whose cache kept that body keeps serving it until the
 * entry is evicted or its store object is collected. Losing such a body is
 * damage: while the Session can still be read, nothing removes it.
 *
 * A projection reads every body of its Session in commit order, so plain LRU
 * would let a Session whose bodies exceed the bound evict each body just
 * before its next projection reached it, and never hit. Instead a store never
 * evicts its own bodies to keep a new one: such a Session keeps the bodies it
 * kept first and reads the rest from the store. Room for a new body comes from
 * the other stores, the store least recently hit or kept first and, within
 * it, its least recently read bodies first. A body whose charge alone exceeds
 * the bound is returned but never kept, and does not cap its store. Once
 * keeping another of a store's own bodies would take them past the bound, the
 * store only uses free room from then on (room no store holds, such as what a
 * collected store or an eviction leaves) and never takes room from another
 * store, idle or not. Such a Session reads part
 * of its history from the store on every projection anyway; letting it take
 * room back would make the Sessions it took the room from re-read their whole
 * history instead, every time they and it alternate. The flag only sees what
 * a store holds, so two such Sessions projecting at the same time can keep
 * displacing each other before either holds the bound alone. At worst a
 * Session reads as it did without the cache.
 *
 * Every entry is charged its body's length plus a fixed overhead, and the
 * body is kept in a buffer of its own, so a slice of a pooled buffer does not
 * pin the whole pool. The returned buffer is shared with the cache and must
 * not be modified.
 *
 * 日本語
 * 射影を通じて既に読まれた、または同じストア経由で読んだ呼び出し側から渡された
 * （`remember`）メッセージ本文。本文は不変で、その ref が種類・長さ・ダイジェストを
 * 示すので、エントリはその ref に対してストアの検証付き読み込みが返した本文そのもの
 * （チャンク分割されたものは結合済みの全体）である。キャッシュ済みの本文はストアを
 * 通して再読込されないので、読み込みごとに走るストア側のチェック（書き手フェンス等）は
 * それに対しては走らなくなる。エントリはリソースストアごとに保持されるので Session 間で
 * 共有されることはなく、ストアオブジェクト自体が GC されるとそのエントリも解放される。
 * キャッシュを埋めるのは読み込みだけ（射影自身の読み込みか、呼び出し側が同じストア経由で
 * 読んで渡したもの）: ストア経由で誰も読んでいない本文は引き続きストアから読まれ、
 * ストアにもう無ければ射影は失敗する。
 *
 * リソースストア自身の読み込み契約は変わらない。`readManagedSessionRecords` のように
 * 自前でストアを開く読み手は毎回ストアを読むので、コミット済みイベントが参照する本文を
 * ストアが失えば失敗する。一方、キャッシュがその本文を保持している射影は、エントリが
 * 追い出されるかストアオブジェクトが GC されるまでそれを返し続ける。そうした本文の消失は
 * 破損であり、Session が読める間は何もそれを削除しない。
 *
 * 射影は Session の全本文をコミット順に読むので、単純な LRU だと本文の合計が上限を
 * 超える Session では、次の射影が各本文に到達する直前にそれを追い出してしまい、
 * 一度もヒットしない。そこで、ストアは新しい本文を保持するために自分自身の本文を
 * 追い出さない: そのような Session は先に保持した本文を持ち続け、残りはストアから読む。
 * 新しい本文のための領域は他のストアから確保する。最も昔にヒットまたは保持したストアから、
 * その中では最も昔に読まれた本文から順に追い出す。単独の課金が上限を超える本文は
 * 返されるが保持されず、そのストアに上限フラグも立てない。自ストアの本文をもう 1 つ
 * 保持すると自ストア分が上限を超える状態になったら、そのストアは以後空き領域
 * （どのストアも保持していない領域。GC されたストアや追い出しが残した分など）だけを使い、
 * アイドルかどうかに関わらず他ストアから領域を奪わない。そのような Session はどのみち
 * 射影のたびに履歴の一部をストアから読む。領域を奪い返させると、奪われた側の Session が
 * 交互に動くたびに履歴全体を読み直すことになる。このフラグはストアが保持している量しか
 * 見ないので、そのような Session が 2 つ同時に射影すると、どちらかが単独で上限分を
 * 保持するまで互いに追い出し合うことがある。最悪でも、キャッシュが無い場合と同じ
 * 読み込み量になるだけである。
 *
 * 各エントリには本文の長さ + 固定オーバーヘッドが課金され、本文は専用の Buffer に
 * 保持されるので、プール化された Buffer のスライスがプール全体を掴み続けることはない。
 * 返される Buffer はキャッシュと共有されるため、変更してはならない。
 *
 * 【補足】sharedMessageBodies としてプロセス全体で 1 インスタンスが共有される。
 * WeakMap + FinalizationRegistry により、ストア（≒ Session）が GC されたときに
 * 課金バイト数を自動で差し引く（Java の Cleaner/PhantomReference に近い）。
 */
export class ManagedMessageBodyCache {
  private readonly stores = new WeakMap<
    ManagedSessionResourceStore,
    StoreBodies
  >();
  /** Stores holding bodies, least recently hit or kept first. （本文を保持しているストア。最も昔にヒット/保持したものが先頭） */
  private readonly order = new Set<StoreBodies>();
  private readonly collected = new FinalizationRegistry<StoreBodies>((bodies) =>
    this.release(bodies),
  );
  private size = 0;

  constructor(
    private readonly limitBytes: number,
    private readonly entryBytes: number = MANAGED_MESSAGE_BODY_ENTRY_BYTES,
  ) {}

  /** Charged bytes of every entry. （全エントリの課金バイト数） */
  get bytes(): number {
    return this.size;
  }

  // 【補足】キャッシュヒットなら LRU 位置を更新して返し、ミスならストアから
  // （チャンク分割にも対応した）readManagedMessageBody で読み、keep で保持を試みる。
  async read(
    resources: ManagedSessionResourceStore,
    ref: ManagedSessionDurableRef,
  ): Promise<Buffer> {
    const bodies = this.bodiesOf(resources);
    const key = bodyKey(ref);
    const cached = bodies.entries.get(key);
    if (cached !== undefined) {
      bodies.entries.delete(key);
      bodies.entries.set(key, cached);
      this.touch(bodies);
      return cached;
    }
    const body = await readManagedMessageBody(
      (bodyRef) => resources.read(bodyRef),
      ref,
    );
    return this.keep(bodies, key, body);
  }

  /**
   * Keeps a body as if a projection had read it, so the next projection of
   * that store does not read it again. The caller must have read `body`
   * through `resources.read` itself, the store's verified read, for example
   * while verifying the resources a journal references before projecting it.
   *
   * Only a `managed-message` body qualifies. The entry of a chunked one
   * (`managed-message-chunks`) is the body assembled from its parts, not the
   * manifest its ref names. Bytes that do not match the ref's length and
   * digest are not kept. The cache may keep `body` itself, so the caller must
   * not modify it afterwards; a slice of a larger buffer is kept as a copy.
   *
   * 日本語
   * 射影が読んだかのように本文を保持し、そのストアの次の射影で再読込しないようにする。
   * 呼び出し側は `body` をストアの検証付き読み込みである `resources.read` で自ら読んで
   * いなければならない（例: 射影前に、ジャーナルが参照するリソースを検証する際など）。
   *
   * 対象は `managed-message` の本文だけ。チャンク分割されたもの（`managed-message-chunks`）
   * のエントリは、ref が指すマニフェストではなく各パートから組み立てた本文である。
   * ref の長さとダイジェストに一致しないバイト列は保持しない。キャッシュは `body` 自体を
   * 保持しうるので、呼び出し側は以後それを変更してはならない。より大きな Buffer の
   * スライスはコピーとして保持される。
   */
  remember(
    resources: ManagedSessionResourceStore,
    ref: ManagedSessionDurableRef,
    body: Buffer,
  ): void {
    if (
      ref.kind !== MANAGED_MESSAGE_KIND ||
      body.byteLength !== ref.byteLength ||
      createHash('sha256').update(body).digest('hex') !== ref.digest
    )
      return;
    this.keep(this.bodiesOf(resources), bodyKey(ref), body);
  }

  // 【補足】ストアごとのエントリ集合を取得（無ければ作成し、GC 時の解放を登録）。
  private bodiesOf(resources: ManagedSessionResourceStore): StoreBodies {
    let bodies = this.stores.get(resources);
    if (bodies === undefined) {
      bodies = { entries: new Map(), bytes: 0, oversized: false };
      this.stores.set(resources, bodies);
      this.collected.register(resources, bodies);
    }
    return bodies;
  }

  /** Keeps `body` under `key` if the bound allows, and returns what to serve. （上限が許せば `body` を `key` で保持し、返すべき Buffer を返す） */
  // 【補足】判定順:
  //   1. 単独で上限超過、または既に保持済み → 保持せずそのまま返す
  //   2. 自ストア分が上限を超える → oversized フラグを立てて保持しない
  //   3. oversized なストアは全体の空き領域が無ければ保持しない
  //   4. 保持（必要ならプールから切り離したコピー）→ LRU 更新 → 他ストアから追い出し
  private keep(bodies: StoreBodies, key: string, body: Buffer): Buffer {
    const cost = body.byteLength + this.entryBytes;
    // An entry may exist already: a concurrent read of the same ref, or a
    // handed-over body, kept it.
    // エントリが既に存在する場合がある: 同じ ref の並行読み込み、または
    // 引き渡された本文が既に保持している。
    if (cost > this.limitBytes || bodies.entries.has(key)) return body;
    if (bodies.bytes + cost > this.limitBytes) {
      bodies.oversized = true;
      return body;
    }
    if (bodies.oversized && this.size + cost > this.limitBytes) return body;
    let kept = body;
    if (body.buffer.byteLength !== body.byteLength) {
      // Buffer.from would copy into the shared pool again.
      // Buffer.from だと再び共有プールへコピーしてしまう（allocUnsafeSlow はプール外に確保する）。
      kept = Buffer.allocUnsafeSlow(body.byteLength);
      body.copy(kept);
    }
    bodies.entries.set(key, kept);
    bodies.bytes += cost;
    this.size += cost;
    this.touch(bodies);
    this.evict();
    return kept;
  }

  private touch(bodies: StoreBodies): void {
    this.order.delete(bodies);
    this.order.add(bodies);
  }

  /**
   * The store that just kept a body is the most recently read and holds at
   * most the bound, so the other stores make room before the loop reaches it.
   *
   * 日本語
   * 直前に本文を保持したストアは最も最近読まれたもの（order の末尾）で、保持量は
   * 高々上限分なので、ループがそこに到達する前に他のストアが領域を空ける。
   */
  private evict(): void {
    for (const bodies of this.order) {
      if (this.size <= this.limitBytes) return;
      for (const [key, body] of bodies.entries) {
        if (this.size <= this.limitBytes) break;
        bodies.entries.delete(key);
        bodies.bytes -= body.byteLength + this.entryBytes;
        this.size -= body.byteLength + this.entryBytes;
      }
      if (bodies.entries.size === 0) this.order.delete(bodies);
    }
  }

  // 【補足】FinalizationRegistry のコールバック: ストアが GC されたら課金分を戻す。
  private release(bodies: StoreBodies): void {
    this.order.delete(bodies);
    this.size -= bodies.bytes;
    bodies.entries.clear();
    bodies.bytes = 0;
  }
}

const sharedMessageBodies = new ManagedMessageBodyCache(
  MANAGED_MESSAGE_BODY_CACHE_BYTES,
);

/**
 * Carries the existing transcript history inside the authoritative log.
 *
 * A Managed session must not append an equivalent legacy record beside each
 * committed event, so the domain content is the only copy and every reader-facing
 * record is projected back out of it. Storing the whole original record as the
 * content body is what makes that projection lossless: subtype, message parts,
 * usage metadata and tool-call details all survive, while the event carries the
 * identity and ordering facts a reader indexes on.
 *
 * 日本語
 * 既存の会話履歴（transcript）を権威ログの中に載せて運ぶ。
 *
 * Managed Session は、コミットした各イベントの横に同等の旧形式レコードを追記しては
 * ならない。そのためドメインの内容が唯一のコピーであり、読者向けのレコードはすべて
 * そこから射影し直される。元のレコード全体を内容の本文として保存することで、
 * この射影は損失なし（lossless）になる: subtype、メッセージのパーツ、usage メタデータ、
 * ツール呼び出しの詳細がすべて残り、イベント側は読み手が索引に使う識別・順序の
 * 情報を持つ。
 */
export class ManagedSessionMessageProjection {
  constructor(
    private readonly authority: LocalManagedSessionAuthority,
    private readonly resources: ManagedSessionResourceStore,
    private readonly bodies: ManagedMessageBodyCache = sharedMessageBodies,
  ) {}

  /**
   * Commits one record as a `message.committed` event. The caller supplies the
   * actor: the current Harness for model-facing records, or a trusted entry for
   * the projected form of an accepted input, which has no activation to name.
   *
   * 日本語
   * 1 件のレコードを `message.committed` イベントとしてコミットする。actor は
   * 呼び出し側が渡す: モデル向けレコードなら現在の Harness、受理済み入力の射影形
   * （指すべきアクティベーションが無い）なら信頼済みエントリ（trusted entry）。
   *
   * 【補足】処理の流れ:
   *   1. record.uuid を必須チェック（eventId `message:<uuid>` と messageId に使う）
   *   2. レコード全体を JSON 化して本文リソースとして公開（大きければチャンク分割）
   *   3. 実行診断が有効なら診断リソースも公開し、contentDigest に診断を合成
   *   4. Harness のアクティベーションがあれば subject に記録
   *   5. authority.appendExecutionEvent でイベントを追記し、受領（receipt）を返す
   */
  async commit(
    command: ManagedSessionCommand,
    input: {
      record: ChatRecord;
      modelAttemptId?: string | null;
      diagnostics?: readonly ManagedInvocationObservation[];
    },
    actor: ManagedSessionActor,
  ): Promise<{ receipt: ManagedSessionCommitReceipt; messageId: string }> {
    const record = input.record;
    if (typeof record.uuid !== 'string' || record.uuid.length === 0) {
      throw new ManagedSessionRecordError(
        'a projected record must carry its own uuid.',
      );
    }
    const body = Buffer.from(JSON.stringify(record), 'utf8');
    const contentRef = await publishManagedMessageBody(this.resources, body);
    const diagnosticsRef = await getManagedExecutionDiagnostics(
      this.authority,
    )?.message(record, input.diagnostics);
    const subject =
      actor.class === 'harness' && actor.activation !== undefined
        ? {
            type: 'activation',
            scopeId: actor.activation.activationId,
            activationId: actor.activation.activationId,
            epoch: actor.activation.epoch,
          }
        : undefined;
    const receipt = await this.authority.appendExecutionEvent(
      diagnosticsRef
        ? {
            ...command,
            contentDigest: executionDiagnosticDigest(
              contentRef.digest,
              diagnosticsRef,
            ),
          }
        : command,
      (sequence) => ({
        v: MANAGED_SESSION_FORMAT_VERSION,
        sequence,
        eventId: `message:${record.uuid}`,
        sessionKey: command.sessionKey,
        kind: 'message.committed',
        occurredAt: Date.parse(record.timestamp) || Date.now(),
        ...(subject === undefined ? {} : { subject }),
        payload: {
          messageId: record.uuid,
          role: record.type,
          contentRef,
          ...(diagnosticsRef ? { diagnosticsRef } : {}),
          parentMessageId: record.parentUuid,
          ...(input.modelAttemptId === undefined
            ? {}
            : { modelAttemptId: input.modelAttemptId }),
        },
      }),
      actor,
    );
    return { receipt, messageId: record.uuid };
  }

  /**
   * Rebuilds the reader-facing records from the committed prefix, in commit
   * order. A content body that cannot be resolved fails the projection rather
   * than silently dropping a record, which would present a short history as a
   * complete one.
   *
   * Deliberately narrower than the reader-facing list: this projection
   * carries branch checkpoints and committed messages only. Turn results,
   * compaction summaries and record-carrying domains are projected by
   * `projectManagedSessionRecords` — the reader-facing list used both to
   * rebuild a session for a reader and by the live recorder's chain view
   * (`ChatRecordingService.readActiveTranscriptChain`).
   *
   * 日本語
   * コミット済みの先頭部分（prefix）から読者向けレコードをコミット順に再構築する。
   * 解決できない本文があれば、レコードを黙って落とすのではなく射影を失敗させる
   * （短い履歴を完全な履歴として見せてしまうのを防ぐため）。
   *
   * 意図的に読者向け一覧より狭い: この射影が運ぶのはブランチのチェックポイントと
   * コミット済みメッセージだけ。ターン結果、圧縮サマリー、レコードを運ぶドメインは
   * `projectManagedSessionRecords` が射影する — これは読者向けに Session を再構築する
   * ときと、ライブの記録係（recorder）のチェーン表示
   * （`ChatRecordingService.readActiveTranscriptChain`）の両方で使われる読者向け一覧である。
   */
  async project(throughSequence?: number): Promise<ChatRecord[]> {
    return this.projectRecords(throughSequence, false);
  }

  /**
   * Hands a message body the caller read through this projection's own
   * store to the body cache, so that projecting does not read it again (see
   * `ManagedMessageBodyCache.remember`).
   *
   * 日本語
   * 呼び出し側がこの射影自身のストア経由で読んだメッセージ本文を本文キャッシュに
   * 渡し、射影時に再読込しないようにする（`ManagedMessageBodyCache.remember` を参照）。
   */
  rememberBody(ref: ManagedSessionDurableRef, body: Buffer): void {
    this.bodies.remember(this.resources, ref, body);
  }

  // 【補足】project と異なり `context.compacted`（圧縮サマリー）も含めた、モデルへ渡す
  // 履歴用のレコード列を返す。ManagedSessionRecordSink.projectModelRecords 経由で
  // projectModelHistory から使われる。
  async projectModelRecords(throughSequence?: number): Promise<ChatRecord[]> {
    return this.projectRecords(throughSequence, true);
  }

  private async projectRecords(
    throughSequence: number | undefined,
    includeCompactions: boolean,
  ): Promise<ChatRecord[]> {
    return projectManagedModelRecords(
      this.authority.eventsInSequenceRange(
        1,
        throughSequence ?? this.authority.committedSequence,
      ),
      this.resources,
      throughSequence ?? this.authority.committedSequence,
      {
        includeCompactions,
        readBody: (ref) => this.bodies.read(this.resources, ref),
      },
    );
  }
}

/** Pure journal projection shared by live Sessions and frozen side queries. （ライブ Session と凍結されたサイドクエリが共有する純粋なジャーナル射影） */
// 【補足】throughSequence までのイベントを順に処理する: ブランチチェックポイントは
// readManagedBranchCheckpoint で ChatRecord 化し、`message.committed`（と
// includeCompactions 時の `context.compacted`）は本文を読んで JSON.parse する。
// readBody を渡せばキャッシュ経由、無ければ毎回ストアから読む。
// managed-side-query.ts（サイドクエリ用の凍結スナップショット）からも呼ばれる。
export async function projectManagedModelRecords(
  events: Iterable<ManagedSessionEvent>,
  resources: ManagedSessionResourceStore,
  throughSequence: number,
  options: {
    includeCompactions?: boolean;
    readBody?: (ref: ManagedSessionDurableRef) => Promise<Buffer>;
  } = {},
): Promise<ChatRecord[]> {
  const records: ChatRecord[] = [];
  const checkpoints = new Map<string, number>();
  const readBody =
    options.readBody ??
    ((ref) => readManagedMessageBody((part) => resources.read(part), ref));
  for (const event of events) {
    if (event.sequence > throughSequence) break;
    const branch = await readManagedBranchCheckpoint(
      event,
      resources,
      (id) => checkpoints.get(id),
      throughSequence,
    );
    if (event.kind === 'checkpoint.committed')
      checkpoints.set(event.payload['checkpointId'] as string, event.sequence);
    if (branch !== undefined) records.push(branch);
    else if (
      event.kind === 'message.committed' ||
      (options.includeCompactions && event.kind === 'context.compacted')
    ) {
      const ref = assertManagedSessionDurableRef(
        event.payload[
          event.kind === 'context.compacted' ? 'summaryRef' : 'contentRef'
        ],
        `${event.kind} event ${event.eventId} body`,
      );
      records.push(
        JSON.parse((await readBody(ref)).toString('utf8')) as ChatRecord,
      );
    }
  }
  return records;
}

// 【補足】ref を検証し、（チャンク対応で）本文を読んで ChatRecord として解析する。
async function readRecordBody(
  resources: ManagedSessionResourceStore,
  ref: ManagedSessionEvent['payload'][string],
  at: string,
): Promise<ChatRecord> {
  const body = await readManagedMessageBody(
    (bodyRef) => resources.read(bodyRef),
    assertManagedSessionDurableRef(ref, at),
  );
  return JSON.parse(body.toString('utf8')) as ChatRecord;
}

/**
 * Projects a Managed session's reader-facing records without taking the writer.
 *
 * Session loading runs on paths that never write, so it cannot go through the
 * authority: acquiring a lease there would fight the live writer and fail for a
 * session that is merely being read. The committed prefix is the whole history,
 * so a torn or uncommitted tail left by a crashed writer is simply not part of
 * what a reader sees.
 *
 * Every channel that carries a whole original record is projected, in commit
 * order; `readerFacingBody` is the list of them.
 *
 * 日本語
 * 書き手（writer）を取らずに Managed Session の読者向けレコードを射影する。
 *
 * Session の読み込みは書き込みを一切しない経路で走るので、authority を経由できない:
 * そこでリース（lease）を取得するとライブの書き手と競合し、単に読まれているだけの
 * Session で失敗してしまう。コミット済みの先頭部分が履歴の全体なので、クラッシュした
 * 書き手が残した途中書き（torn）や未コミットの末尾は、読者が見るものに含まれない。
 *
 * 元のレコード全体を運ぶすべてのチャネルがコミット順に射影される。
 * `readerFacingBody` がその一覧である。
 *
 * 【補足】../config/config.ts から呼ばれる。
 */
export async function readManagedSessionRecords(options: {
  readonly transcriptPath: string;
  readonly runtimeBaseDir: string;
  readonly sessionKey: ManagedSessionKey;
  /** Bounds the projection to a frozen snapshot's byte length. （射影を凍結スナップショットのバイト長までに制限する） */
  readonly maxBytes?: number;
  /** Stops projection before the next body would exceed this retained size. （次の本文がこの保持サイズを超える前に射影を止める） */
  readonly maxBodyBytes?: number;
}): Promise<ChatRecord[]> {
  const scan = await readManagedSessionLog(options);
  const resources = LocalManagedSessionResourceStore.create({
    runtimeBaseDir: options.runtimeBaseDir,
    sessionKey: options.sessionKey,
  });
  return projectManagedSessionRecords({
    scan,
    resources,
    ...(options.maxBodyBytes !== undefined
      ? { maxBodyBytes: options.maxBodyBytes }
      : {}),
  });
}

/**
 * The records a reader replays together with the session's title, from one
 * read of the log. The title is the last one committed anywhere in the log,
 * not only in the windows at each end that the session list scans. A title
 * whose body cannot be read is reported as none, as the session list reports
 * it: a damaged title costs the title, not the session.
 *
 * 日本語
 * 読者が再生するレコードと Session のタイトルを、ログの 1 回の読み込みから返す。
 * タイトルはログ内のどこかで最後にコミットされたもので、Session 一覧が走査する
 * 両端のウィンドウ内だけに限らない。本文を読めないタイトルは、Session 一覧と同様に
 * 「タイトルなし」として報告する: タイトルが壊れても失うのはタイトルだけで、
 * Session 全体は失わない。
 *
 * 【補足】../services/session-transcript-reader.ts から呼ばれる。signal（AbortSignal）
 * は各段階の間で throwIfAborted() により確認され、中断要求があれば即座に例外で抜ける。
 */
export async function readManagedSessionRecordsAndTitle(options: {
  readonly transcriptPath: string;
  readonly runtimeBaseDir: string;
  readonly sessionKey: ManagedSessionKey;
  /** Bounds the projection to a frozen snapshot's byte length. （射影を凍結スナップショットのバイト長までに制限する） */
  readonly maxBytes?: number;
  /** Stops projection before the next body would exceed this retained size. （次の本文がこの保持サイズを超える前に射影を止める） */
  readonly maxBodyBytes?: number;
  readonly signal?: AbortSignal;
}): Promise<{
  records: ChatRecord[];
  titleInfo: { title?: string; source?: 'auto' | 'manual' };
}> {
  options.signal?.throwIfAborted();
  const scan = await readManagedSessionLog(options);
  options.signal?.throwIfAborted();
  const resources = LocalManagedSessionResourceStore.create({
    runtimeBaseDir: options.runtimeBaseDir,
    sessionKey: options.sessionKey,
  });
  const records = await projectManagedSessionRecords({
    scan,
    resources,
    ...(options.maxBodyBytes !== undefined
      ? { maxBodyBytes: options.maxBodyBytes }
      : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  });
  options.signal?.throwIfAborted();
  let titleInfo: { title?: string; source?: 'auto' | 'manual' } = {};
  try {
    titleInfo = await projectManagedSessionTitleInfo({ scan, resources });
  } catch {
    // Reported as no title.
    // タイトルなしとして報告する。
  }
  options.signal?.throwIfAborted();
  return { records, titleInfo };
}

// 【補足】射影済みバイト数を加算し、maxBodyBytes を超えたら
// ManagedSessionProjectionLimitError を投げる（未指定なら何もしない）。
function accountProjectedBytes(
  total: number,
  record: ChatRecord,
  maxBodyBytes: number | undefined,
): number {
  if (maxBodyBytes === undefined) return total;
  const next = total + Buffer.byteLength(JSON.stringify(record), 'utf8');
  if (next > maxBodyBytes) {
    throw new ManagedSessionProjectionLimitError(next, maxBodyBytes);
  }
  return next;
}

/** Projects an already-verified durable journal through its resource store. （検証済みの永続ジャーナルを、そのリソースストア経由で射影する） */
// 【補足】各イベントについて: ブランチチェックポイントならそれを、そうでなければ
// managedSessionReaderFacingBody が返す「レコードを運ぶ本文参照」を読んで射影する。
// inDomainEnvelope の場合は本文が `{ record: ... }` で包まれているので中身を取り出す。
// 各レコードは validateManagedReaderFacingRecord で検証（他 Session の ID 混入などを拒否）。
export async function projectManagedSessionRecords(options: {
  readonly scan: ManagedSessionJournalScan;
  readonly resources: ManagedSessionResourceStore;
  /** Stops before reading the body that would cross this retained size. （この保持サイズを超える本文を読む前に止める） */
  readonly maxBodyBytes?: number;
  readonly signal?: AbortSignal;
}): Promise<ChatRecord[]> {
  const { scan, resources, maxBodyBytes, signal } = options;
  signal?.throwIfAborted();
  if (scan.header === undefined) {
    throw new ManagedSessionRecordError(
      'session log has no Managed header, so it cannot be projected.',
    );
  }
  const records: ChatRecord[] = [];
  const checkpoints = new Map<string, number>();
  let projectedBytes = 0;
  for (const event of scan.events) {
    signal?.throwIfAborted();
    const branch = await readManagedBranchCheckpoint(
      event,
      resources,
      (id) => checkpoints.get(id),
      scan.committed,
    );
    if (event.kind === 'checkpoint.committed') {
      checkpoints.set(event.payload['checkpointId'] as string, event.sequence);
    }
    if (branch !== undefined) {
      const projected = requireProjectedRecord(
        branch,
        scan.header.sessionKey.sessionId,
        `${event.kind} event ${event.eventId} ref`,
      );
      projectedBytes = accountProjectedBytes(
        projectedBytes,
        projected,
        maxBodyBytes,
      );
      records.push(projected);
      continue;
    }
    const carried = managedSessionReaderFacingBody(event);
    if (carried === undefined) continue;
    const body: unknown = await readRecordBody(
      resources,
      carried.ref,
      `${event.kind} event ${event.eventId} ref`,
    );
    const projected = requireProjectedRecord(
      carried.inDomainEnvelope
        ? body !== null && typeof body === 'object'
          ? (body as { readonly record?: unknown }).record
          : undefined
        : body,
      scan.header.sessionKey.sessionId,
      `${event.kind} event ${event.eventId} ref`,
    );
    projectedBytes = accountProjectedBytes(
      projectedBytes,
      projected,
      maxBodyBytes,
    );
    records.push(projected);
  }
  return records;
}

/** Restores the latest committed title metadata from a durable journal. （永続ジャーナルから最後にコミットされたタイトルのメタデータを復元する） */
// 【補足】`session_metadata` ドメインの最後のイベント（findLast）だけを読む。
// タイトルが空や非文字列なら {}、titleSource は 'auto'/'manual' のときだけ返す。
export async function projectManagedSessionTitleInfo(options: {
  readonly scan: ManagedSessionJournalScan;
  readonly resources: ManagedSessionResourceStore;
}): Promise<{ title?: string; source?: 'auto' | 'manual' }> {
  const { scan, resources } = options;
  if (scan.header === undefined) {
    throw new ManagedSessionRecordError(
      'session log has no Managed header, so it cannot be projected.',
    );
  }
  const event = scan.events.findLast(
    (candidate) =>
      candidate.kind === 'domain.committed' &&
      candidate.payload['domain'] === 'session_metadata',
  );
  if (event === undefined) return {};
  const body = JSON.parse(
    (
      await resources.read(
        event.payload['recordRef'] as unknown as ManagedSessionDurableRef,
      )
    ).toString('utf8'),
  ) as { title?: unknown; titleSource?: unknown };
  if (typeof body.title !== 'string' || body.title.length === 0) return {};
  return {
    title: body.title,
    ...(body.titleSource === 'auto' || body.titleSource === 'manual'
      ? { source: body.titleSource }
      : {}),
  };
}

function requireProjectedRecord(
  value: unknown,
  sessionId: string,
  at: string,
): ChatRecord {
  const validated = validateManagedReaderFacingRecord(value, sessionId);
  if ('error' in validated) {
    // The reason is bounded the way the writer fence's own message is: the
    // predicate interpolates values decoded from the stored body.
    // 理由文字列は書き手フェンス自身のメッセージと同様に長さを制限する（safeErrorValue）:
    // 検証述語が保存済み本文からデコードした値を埋め込むため。
    throw new ManagedSessionRecordError(
      `Managed Session resource contains an invalid reader-facing record: ${safeErrorValue(validated.error)} (${at}).`,
    );
  }
  return validated.record;
}
