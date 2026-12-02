/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { managedToolDigest } from '../tools/managed-tool-protocol.js';
import {
  MANAGED_SESSION_COMMIT_SUBTYPE,
  MANAGED_SESSION_EVENT_SUBTYPE,
  MANAGED_SESSION_HEADER_SUBTYPE,
  MANAGED_SESSION_LIMITS,
  ManagedSessionRecordError,
  managedSessionEventsDigest,
  managedSessionKeysEqual,
  parseManagedSessionCommitMarker,
  parseManagedSessionEvent,
  parseManagedSessionHeader,
  parseManagedSessionRecordJson,
  type ManagedSessionDurableRef,
  type ManagedSessionEvent,
  type ManagedSessionHeader,
  type ManagedSessionKey,
} from './managed-session-records.js';

// 【補足】このファイルの役割: マネージドセッションの「ジャーナル（追記専用ログ）」と「resource ストア」の
// 抽象インターフェース、およびジャーナル JSONL のパーサー（scanManagedSessionJournal）を定義する。
// ジャーナルは 1 行 1 レコードの JSONL で、ヘッダー → イベント… → コミットマーカー → イベント… → … と並び、
// コミットマーカーが直前のイベント群をまとめて確定する（トランザクション）。マーカーは前のマーカーの
// ダイジェストを持つハッシュチェーンになっており、改ざんや欠落を検出できる。
// 実装: local-jsonl-managed-session-journal-store.ts（ローカルファイル）、http-managed-session-store.ts（リモート）。
// 主な利用元: managed-session-authority.ts（ジャーナルを読み書きする権威側）、managed-session-assembly.ts。

/** A durable store refused the transaction without appending any records. （永続ストアがレコードを 1 件も追記せずにトランザクションを拒否した） */
export class ManagedSessionCommitRejectedError extends ManagedSessionRecordError {
  constructor(cause: Error) {
    super(cause.message);
    this.cause = cause;
    this.name = 'ManagedSessionCommitRejectedError';
  }
}

// 【補足】1 トランザクションのコミット結果。同じ (operation, commandId) の再送は新たに追記せず、
// 元のコミットを replayed=true で返す（冪等性）。
export interface ManagedSessionCommitReceipt {
  readonly transactionId: string;
  readonly commandId: string;
  readonly operation: string;
  readonly firstSequence: number;
  readonly lastSequence: number;
  readonly committedSequence: number;
  /** True when the original commit was returned instead of appending again. （再追記せず元のコミットを返した場合に true） */
  readonly replayed: boolean;
}

// 【補足】アクティベーション（あるワーカーがこのセッションに書き込む権利を持つ期間＝リース）の状態。
// epoch は新しいアクティベーションごとに 1 ずつ増える世代番号（managed-session-authority.ts で
// 直前の epoch + 1 を要求）で、古い所有者の書き込みを弾くフェンシングに使う。
export interface ManagedSessionActivationState {
  readonly activationId: string;
  readonly epoch: number;
  readonly workerId: string;
  readonly phase: string;
  /** The horizon the install recorded; a release restates it unchanged. （インストール時に記録された有効期限。リリース時もそのまま再記載される） */
  readonly expiresAt: number;
  /** Renewal count of the current activation; 0 for the install itself. （現アクティベーションの更新回数。インストール自体は 0） */
  readonly renewalSeq: number;
  /** The install evidence a renewal must restate; null on old logs. （更新時に再提示が必要なインストールの証拠。古いログでは null） */
  readonly installRef: ManagedSessionDurableRef | null;
}

export interface ManagedSessionActivationLease {
  readonly activationId: string;
  readonly epoch: number;
  readonly renewalSeq: number;
  readonly expiresAt: number;
}

export interface ManagedSessionCommittedTransaction {
  readonly receipt: ManagedSessionCommitReceipt;
  readonly contentDigest: string;
}

// 【補足】ジャーナルを先頭から走査した結果。events はコミット済みのイベントのみ、
// transactions は (operation, commandId) キー → コミット結果の表（冪等再送の判定に使う）。
export interface ManagedSessionJournalScan {
  readonly header?: ManagedSessionHeader;
  readonly events: ManagedSessionEvent[];
  readonly transactions: Map<string, ManagedSessionCommittedTransaction>;
  readonly committed: number;
  readonly lastMarkerDigest: string | null;
  readonly lastRecordUuid: string | null;
  readonly activation: ManagedSessionActivationState | undefined;
  /** Byte length of the prefix ending at the last commit marker. （最後のコミットマーカーまでの先頭部分のバイト長） */
  readonly committedBytes: number;
  /** Byte length through the Managed header. （マネージドヘッダーまでのバイト長） */
  readonly headerBytes: number;
  /** Byte length of records after the committed prefix. （コミット済み部分より後ろのレコードのバイト長） */
  readonly uncommittedBytes: number;
  readonly uncommitted: number;
  readonly foreignRecords: number;
  /** Engine ownership records written before the Managed header. （マネージドヘッダーより前に書かれたエンジン所有権レコードの数） */
  readonly engineRecords: number;
}

export interface ManagedSessionJournalReader {
  readonly sessionKey: ManagedSessionKey;
  read(options?: {
    readonly maxBytes?: number;
  }): Promise<ManagedSessionJournalScan>;
}

/**
 * The commit position a writer pins when sealing a Managed journal: the last
 * committed sequence and the digest-chain head at that point. A takeover
 * authenticates the scanned log against this proof before advancing it.
 *
 * 日本語
 * 書き込み主体がマネージドジャーナルを封印（seal）するときに固定するコミット位置: 最後にコミットした
 * シーケンス番号と、その時点のダイジェストチェーンの先頭。引き継ぎ（takeover）側は、読み込んだログを
 * この証明と照合して認証してから先へ進める。
 */
export interface ManagedSessionCommitProof {
  readonly lastCommitSequence: number;
  readonly committedPrefixHash: string;
}

// 【補足】一時停止（park）中のターン。wakeAt の時刻に再開される（承認待ちなどで使う）。
export interface ManagedSessionParkedTurn {
  readonly promptId: string;
  readonly wakeAt: number;
  readonly approvalRevision?: number;
  /** A wake-started Turn, which only the wake-recovery scan can resume. （wake によって開始されたターン。wake 復旧スキャンだけが再開できる） */
  readonly owner?: 'wake';
}

/** What the wake pump would pick from the committed prefix at suspension. （サスペンド時点で、wake ポンプがコミット済み部分から拾うであろうもの） */
// 【補足】セッションを停止（サスペンド）する際に、「いつ・何で再起動すべきか」をコントロールプレーンへ
// 伝えるためのスタンプ。seal() に渡される。
export interface ManagedSessionWakeStamp {
  /** Whether a deliverable wake input remains. （配送可能な wake 入力が残っているか） */
  readonly pending: boolean;
  /** When the earliest deliverable wake input is due; 0 when one is due now. （最も早い配送可能 wake 入力の期限。今すぐなら 0） */
  readonly dueAt: number;
  /**
   * Whether every unsettled run and owed cleanup of this prefix is a verified
   * background hold. Only the writer can run that per-run evidence check, so
   * the seal certifies it for the control plane's recovery view.
   *
   * 日本語
   * この部分に含まれる未決着の run と未実施のクリーンアップがすべて、検証済みのバックグラウンド保持
   * （background hold）かどうか。run ごとの証拠確認は書き込み主体にしかできないため、seal がそれを
   * コントロールプレーンの復旧ビュー向けに証明する。
   */
  readonly backgroundHeld?: boolean;
  readonly parkedTurn?: ManagedSessionParkedTurn;
}

/**
 * Physical writer for one Managed Session journal.
 *
 * A semantic transaction is handed to the store as one batch. The local JSONL
 * adapter deliberately preserves its historical line-by-line crash behavior;
 * durable adapters may commit the same batch atomically.
 *
 * 日本語
 * 1 つのマネージドセッションジャーナルに対する物理的な書き込み口。
 *
 * 意味上の 1 トランザクションは 1 バッチとしてストアに渡される。ローカル JSONL アダプターは
 * 従来の「1 行ずつ書く」クラッシュ時挙動を意図的に維持しており、永続（リモート）アダプターは
 * 同じバッチをアトミックにコミットしてよい。
 * 【補足】`?` 付きのメソッド（renewActivation? など）は実装が任意のメソッド。
 * 呼び出し側は `handle.renewActivation?.(...)` のように存在確認して使う。
 */
export interface ManagedSessionJournalHandle
  extends ManagedSessionJournalReader {
  appendTransaction(records: readonly unknown[]): Promise<void>;
  /** Undefined means the store requires event-based activation renewal. （未実装の場合、そのストアはイベントによるアクティベーション更新を必要とする） */
  renewActivation?(request: {
    readonly activationId: string;
    readonly epoch: number;
    readonly renewalSeq: number;
    readonly leaseDurationMs: number;
  }): Promise<ManagedSessionActivationLease | undefined>;
  /**
   * Settles the append that last failed with an unknown outcome, by comparing
   * the durable head against the attempt it kept. `landed` means those exact
   * records are committed; `absent` means the head proves they never were.
   * Implemented only by stores whose head is authoritative and re-acquirable
   * after a lapsed writer lease; a local journal leaves an unknown outcome
   * permanently fenced.
   *
   * 日本語
   * 結果不明（unknown outcome）で失敗した直近の追記を、永続化された先頭（head）と保持していた試行内容を
   * 比べて確定させる。`landed` はそのレコードが正確にコミット済み、`absent` は先頭がそれらが一度も
   * コミットされていないことを証明している、という意味。先頭が権威的で、書き込みリース失効後に
   * 再取得可能なストアだけが実装する。ローカルジャーナルでは結果不明は永久にフェンスされたままになる。
   */
  settleAppend?(): Promise<'landed' | 'absent'>;
  // 【補足】復旧を「ブロック状態」（resource / workspace / 実行のいずれが原因か）としてストアに記録する任意メソッド。
  blockRecovery?(request: {
    readonly status:
      | 'BLOCKED_RESOURCE'
      | 'BLOCKED_WORKSPACE'
      | 'BLOCKED_EXECUTION';
    readonly detailCode: string;
  }): Promise<void>;
  /**
   * `wake` is a clean suspension's wake projection of the committed prefix
   * it seals; a store that consumes it certifies that prefix's wake state.
   *
   * 日本語
   * `wake` は、正常なサスペンドで封印するコミット済み部分の wake 投影。これを利用するストアは、
   * その部分の wake 状態を証明する。
   * 【補足】seal() はこの書き込み主体によるジャーナルへの書き込みを終了させ、次の所有者への引き継ぎ境界を作る。
   */
  seal(
    commit: ManagedSessionCommitProof,
    wake?: ManagedSessionWakeStamp,
  ): Promise<void>;
  /**
   * True once the seal committed. A `seal()` rejection before that point
   * left the writer open and still able to append, so durability decisions
   * must key on this outcome rather than on the call having been attempted.
   *
   * 日本語
   * 封印がコミットされたら true。それより前に `seal()` が reject された場合、書き込み主体は開いたままで
   * まだ追記可能なので、永続性に関する判断は「呼び出しを試みたか」ではなくこの結果に基づかなければならない。
   */
  readonly writerSealed: boolean;
  /**
   * The commit proof this handle took over from a sealed writer, when it did.
   * Durable stores keep the proof server-side and omit it here.
   *
   * 日本語
   * このハンドルが封印済みの書き込み主体から引き継いだ場合の、そのコミット証明。
   * 永続ストアは証明をサーバー側で保持するため、ここでは省略する。
   */
  readonly takeoverCommitProof?: ManagedSessionCommitProof;
  /** Abandons an unsuccessful open without publishing a handoff boundary. （失敗した open を、引き継ぎ境界を公開せずに破棄する） */
  abort(): Promise<void>;
}

// 【補足】ジャーナルストア本体。セッションキーを指定して open するとハンドル（書き込み口）が得られる。
export interface ManagedSessionJournalStore {
  open(request: {
    readonly sessionKey: ManagedSessionKey;
  }): Promise<ManagedSessionJournalHandle>;
}

export interface ManagedSessionResourceStore {
  /**
   * An explicit resourceId republishes bytes another owner already named
   * (a worker-owned delivery entry carries its complete refs); omitting it
   * mints a fresh identity.
   *
   * 日本語
   * resourceId を明示すると、別の所有者が既に名付けたバイト列を再公開する（ワーカー所有の配送エントリは
   * 完全な参照を持っているため）。省略すると新しい ID を発行する。
   * 【補足】resource ストアは kind 付きのバイト列を保存し、後から durable ref で読み出せる BLOB ストア。
   * ジャーナルには大きな内容を直接書かず、この ref だけを書く。
   */
  publish(
    kind: string,
    bytes: Buffer,
    resourceId?: string,
  ): Promise<ManagedSessionDurableRef>;
  read(ref: ManagedSessionDurableRef): Promise<Buffer>;
}

// 【補足】transactions マップのキー。NUL 文字（\u0000）で区切ることで operation と commandId の
// 連結が曖昧にならないようにしている。
export function managedSessionCommandKey(
  operation: string,
  commandId: string,
): string {
  return `${operation}\u0000${commandId}`;
}

// 【補足】'activation.changed' イベントのペイロードからアクティベーション状態を取り出す。
// 古いログに無いフィールド（renewalSeq / installRef）は `??` で既定値（0 / null）にする。
export function managedSessionActivationStateFrom(
  event: ManagedSessionEvent,
): ManagedSessionActivationState {
  return {
    activationId: event.payload['activationId'] as string,
    epoch: event.payload['epoch'] as number,
    workerId: event.payload['workerId'] as string,
    phase: event.payload['phase'] as string,
    expiresAt: event.payload['expiresAt'] as number,
    renewalSeq: (event.payload['renewalSeq'] as number | undefined) ?? 0,
    installRef:
      (event.payload['installRef'] as ManagedSessionDurableRef | null) ?? null,
  };
}

// 【補足】まだジャーナルが存在しない場合などに使う、空の走査結果。
export function emptyManagedSessionJournalScan(): ManagedSessionJournalScan {
  return {
    events: [],
    transactions: new Map(),
    committed: 0,
    lastMarkerDigest: null,
    lastRecordUuid: null,
    activation: undefined,
    committedBytes: 0,
    headerBytes: 0,
    uncommittedBytes: 0,
    uncommitted: 0,
    foreignRecords: 0,
    engineRecords: 0,
  };
}

/**
 * Parses the exact JSONL representation shared by local files and remote
 * journal exports. Corrupt committed content fails closed; only a final torn
 * line is classified as an uncommitted tail.
 *
 * 日本語
 * ローカルファイルとリモートジャーナルのエクスポートで共通の、厳密な JSONL 表現をパースする。
 * コミット済み部分が壊れていれば安全側に失敗（fail closed）し、途中で切れた最終行（torn line）だけを
 * 未コミットの末尾として扱う。
 * 【補足】走査の手順:
 *   1. maxBytes で切り詰めて改行で分割。末尾が改行で終わっていなければ最終行は「切れた行」として数える。
 *   2. 各行を JSON としてパース。ヘッダー前の未知 subtype は foreignRecords として数えて無視
 *      （ヘッダー後に未知 subtype があればエラー）。
 *   3. ヘッダーはサイズ上限とセッションキー一致を検証。イベントはシーケンス番号が連番かを検証して pending に溜める。
 *   4. コミットマーカーが来たら、前マーカーとのチェーン、範囲（件数・先頭/末尾シーケンス）、
 *      イベント内容のダイジェストを検証してから pending を events に確定し、transactions に登録する。
 *   5. 最後のマーカー以降に残った pending は未コミット（uncommitted）として件数だけ返す。
 */
export function scanManagedSessionJournal(
  bytes: Buffer,
  sessionKey: ManagedSessionKey,
  maxBytes?: number,
): ManagedSessionJournalScan {
  const text = (
    maxBytes === undefined || maxBytes >= bytes.byteLength
      ? bytes
      : bytes.subarray(0, maxBytes)
  ).toString('utf8');
  const lines = text.split('\n');
  const tornTail = lines[lines.length - 1] !== '' ? 1 : 0;
  lines.pop();

  let header: ManagedSessionHeader | undefined;
  const events: ManagedSessionEvent[] = [];
  const transactions = new Map<string, ManagedSessionCommittedTransaction>();
  let committed = 0;
  let lastMarkerDigest: string | null = null;
  let lastRecordUuid: string | null = null;
  let activation: ManagedSessionActivationState | undefined;
  let scanned = 0;
  let committedBytes = 0;
  let headerBytes = 0;
  let foreignRecords = 0;
  let engineRecords = 0;
  let pending: ManagedSessionEvent[] = [];

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (line === '') {
      throw new ManagedSessionRecordError(
        `session log line ${index + 1} is blank.`,
      );
    }
    scanned += Buffer.byteLength(line, 'utf8') + 1;
    const record = parseManagedSessionRecordJson(
      line,
      MANAGED_SESSION_LIMITS.maxEventBytes,
    );
    if (
      record === null ||
      typeof record !== 'object' ||
      Array.isArray(record)
    ) {
      throw new ManagedSessionRecordError(
        `session log line ${index + 1} is not a record object.`,
      );
    }
    const envelope = record as Record<string, unknown>;
    const subtype = envelope['subtype'];
    if (typeof envelope['uuid'] === 'string') {
      lastRecordUuid = envelope['uuid'];
    }
    if (
      subtype !== MANAGED_SESSION_HEADER_SUBTYPE &&
      subtype !== MANAGED_SESSION_EVENT_SUBTYPE &&
      subtype !== MANAGED_SESSION_COMMIT_SUBTYPE
    ) {
      if (header !== undefined) {
        throw new ManagedSessionRecordError(
          `session log line ${index + 1} has the unknown subtype ${String(subtype)} after the Managed header.`,
        );
      }
      foreignRecords++;
      if (subtype === 'session_execution_engine') engineRecords++;
      continue;
    }
    const body = envelope['managedSession'];
    if (subtype === MANAGED_SESSION_HEADER_SUBTYPE) {
      if (header !== undefined) {
        throw new ManagedSessionRecordError(
          `session log line ${index + 1} repeats the Managed header.`,
        );
      }
      // The line kind is only known after the generic parse, so the
      // reader's own stricter header cap applies here: the value is
      // spec-pinned in managed-session-record-foundation.md, but no
      // shared contract or writer enforces it.
      // 行の種類は汎用パースの後でしか分からないので、ここで読み手独自のより厳しいヘッダー上限を適用する。
      // 値は managed-session-record-foundation.md の仕様で固定されているが、共有の契約や書き手は
      // これを強制していない。
      if (
        Buffer.byteLength(line, 'utf8') > MANAGED_SESSION_LIMITS.maxHeaderBytes
      ) {
        throw new ManagedSessionRecordError(
          `record exceeds ${MANAGED_SESSION_LIMITS.maxHeaderBytes} UTF-8 bytes.`,
        );
      }
      header = parseManagedSessionHeader(body);
      headerBytes = scanned;
      if (!managedSessionKeysEqual(header.sessionKey, sessionKey)) {
        throw new ManagedSessionRecordError(
          'session log header belongs to a different session.',
        );
      }
      continue;
    }
    if (header === undefined) {
      throw new ManagedSessionRecordError(
        `session log line ${index + 1} precedes the Managed header.`,
      );
    }
    if (subtype === MANAGED_SESSION_EVENT_SUBTYPE) {
      const event = parseManagedSessionEvent(body);
      if (!managedSessionKeysEqual(event.sessionKey, sessionKey)) {
        throw new ManagedSessionRecordError(
          `session log line ${index + 1} belongs to a different session.`,
        );
      }
      const expected = committed + pending.length + 1;
      if (event.sequence !== expected) {
        throw new ManagedSessionRecordError(
          `session log line ${index + 1} has sequence ${event.sequence} where ${expected} was expected.`,
        );
      }
      pending.push(event);
      continue;
    }
    const marker = parseManagedSessionCommitMarker(body);
    if (marker.previousCommitDigest !== lastMarkerDigest) {
      throw new ManagedSessionRecordError(
        `session log line ${index + 1} does not chain to the previous commit.`,
      );
    }
    if (
      marker.eventCount !== pending.length ||
      marker.firstSequence !== committed + 1 ||
      marker.lastSequence !== committed + pending.length
    ) {
      throw new ManagedSessionRecordError(
        `session log line ${index + 1} does not cover the preceding events.`,
      );
    }
    if (marker.eventsDigest !== managedSessionEventsDigest(pending)) {
      throw new ManagedSessionRecordError(
        `session log line ${index + 1} does not match the preceding event content.`,
      );
    }
    // 【補足】チェックポイントは自分より前のトランザクションで既にコミット済みのイベントしか
    // カバーしてはならない（同じトランザクション内の未確定イベントを含めると整合性が崩れるため）。
    for (const event of pending) {
      if (
        event.kind === 'checkpoint.committed' &&
        (event.payload['coveredSequence'] as number) > committed
      ) {
        throw new ManagedSessionRecordError(
          'checkpoint covers events not committed before its transaction.',
        );
      }
      events.push(event);
      if (event.kind === 'activation.changed') {
        activation = managedSessionActivationStateFrom(event);
      }
    }
    committed = marker.lastSequence;
    committedBytes = scanned;
    lastMarkerDigest = managedToolDigest(
      marker,
      MANAGED_SESSION_LIMITS.maxCommitMarkerBytes,
    );
    transactions.set(
      managedSessionCommandKey(marker.operation, marker.commandId),
      {
        contentDigest: marker.contentDigest,
        receipt: {
          transactionId: marker.transactionId,
          commandId: marker.commandId,
          operation: marker.operation,
          firstSequence: marker.firstSequence,
          lastSequence: marker.lastSequence,
          committedSequence: marker.lastSequence,
          replayed: false,
        },
      },
    );
    pending = [];
  }

  return {
    header,
    events,
    transactions,
    committed,
    lastMarkerDigest,
    lastRecordUuid,
    activation,
    committedBytes,
    headerBytes,
    uncommittedBytes: Buffer.byteLength(text, 'utf8') - committedBytes,
    uncommitted: pending.length + tornTail,
    foreignRecords,
    engineRecords,
  };
}
