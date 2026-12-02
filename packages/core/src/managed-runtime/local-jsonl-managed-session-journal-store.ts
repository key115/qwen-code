/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: マネージドセッション（Managed Session）のジャーナルを、ローカルの
// JSONL トランスクリプトファイルに保存する ManagedSessionJournalStore 実装（HTTP 版は
// http-managed-session-store.ts）。書き込みの排他制御はセッションライターリース
// （services/session-writer-lease.ts の SessionWriterLease）に任せ、読み取りは
// local-managed-journal-snapshot.ts の readLocalManagedJournal() に委譲する。
// 主な呼び出し元: packages/core/src/config/config.ts、managed-session-authority.ts、managed-session-assembly.ts。
import { readFile, rename, unlink, writeFile } from 'node:fs/promises';
import type { SessionWriterLease } from '../services/session-writer-lease.js';
import {
  acquireLocalManagedSessionWriter,
  prepareLocalManagedSessionWriter,
} from './local-managed-session-writer.js';
import { readLocalManagedJournal } from './local-managed-journal-snapshot.js';
import { ManagedSessionRecordError } from './managed-session-records.js';
import {
  type ManagedSessionCommitProof,
  type ManagedSessionJournalHandle,
  type ManagedSessionJournalScan,
  type ManagedSessionJournalStore,
} from './managed-session-storage.js';
import type { ManagedSessionKey } from './managed-session-records.js';

// 【補足】lease を渡すと既存のリースを「採用（adopt）」し、ストア側では解放しない。省略時は open() で新規取得する。
// requireNew が true なら、読み取り時の準備処理（スナップショット化）を行わない。
interface LocalJsonlManagedSessionJournalStoreOptions {
  readonly runtimeBaseDir: string;
  readonly sessionId: string;
  readonly transcriptPath: string;
  readonly lease?: SessionWriterLease;
  readonly requireNew?: boolean;
}

/** Local-file implementation retained for standalone CLI and development. （スタンドアロン CLI と開発用に残しているローカルファイル実装） */
export class LocalJsonlManagedSessionJournalStore
  implements ManagedSessionJournalStore
{
  constructor(
    private readonly options: LocalJsonlManagedSessionJournalStoreOptions,
  ) {}

  // 【補足】ジャーナルを開いてハンドルを返す。リースを自分で取得した場合だけ、ハンドルがリースを
  // 所有する（ownsLease = !adopted）。`??` は左辺が null/undefined のときだけ右辺を評価する演算子。
  async open(request: {
    readonly sessionKey: ManagedSessionKey;
  }): Promise<LocalJsonlManagedSessionJournalHandle> {
    const adopted = this.options.lease !== undefined;
    const lease =
      this.options.lease ??
      (await acquireLocalManagedSessionWriter({
        runtimeBaseDir: this.options.runtimeBaseDir,
        sessionId: this.options.sessionId,
        transcriptPath: this.options.transcriptPath,
      }));
    return new LocalJsonlManagedSessionJournalHandle(
      lease,
      request.sessionKey,
      !adopted,
      this.options.requireNew !== true,
    );
  }

  // 【補足】既存リースからハンドルを直接作る（リースは所有しない）。
  static fromLease(
    lease: SessionWriterLease,
    sessionKey: ManagedSessionKey,
  ): LocalJsonlManagedSessionJournalHandle {
    return new LocalJsonlManagedSessionJournalHandle(lease, sessionKey, false);
  }

  // 【補足】リースを取らずにジャーナルを読む静的メソッド（検査用）。準備処理は一切行わない。
  static async read(options: {
    readonly transcriptPath: string;
    readonly runtimeBaseDir: string;
    readonly sessionKey: ManagedSessionKey;
    readonly maxBytes?: number;
  }): Promise<ManagedSessionJournalScan> {
    return readLocalManagedJournal(options);
  }
}

// 【補足】ローカル JSONL ジャーナルのハンドル。読み取り・トランザクション追記・シール（引き渡し）・
// 中断・未コミット末尾の回収を、SessionWriterLease の操作で実現する。
// コンストラクタ引数の `private readonly` / `readonly` は TypeScript の「パラメータプロパティ」で、
// 引数宣言と同時にフィールドを定義・代入する（Java のコンストラクタで this.x = x と書くのを省略できる）。
export class LocalJsonlManagedSessionJournalHandle
  implements ManagedSessionJournalHandle
{
  constructor(
    private readonly lease: SessionWriterLease,
    readonly sessionKey: ManagedSessionKey,
    private readonly ownsLease: boolean,
    private readonly prepareOnRead = true,
  ) {}

  private preparation: Promise<boolean> | undefined;

  async read(
    options: {
      readonly maxBytes?: number;
    } = {},
  ): Promise<ManagedSessionJournalScan> {
    if (this.prepareOnRead) {
      // This handle already owns the writer; static inspection never prepares.
      // このハンドルは既にライターを所有している。静的な検査（LocalJsonlManagedSessionJournalStore.read()）では準備処理を行わない。
      // 【補足】`??=` は未設定のときだけ代入する演算子。準備（スナップショット化）は初回 read で 1 度だけ走り、
      // 以後は同じ Promise を待つ。
      this.preparation ??= prepareLocalManagedSessionWriter(
        this.lease,
        this.sessionKey,
      );
      await this.preparation;
    }
    return LocalJsonlManagedSessionJournalStore.read({
      transcriptPath: this.lease.transcriptPath,
      runtimeBaseDir: this.lease.runtimeBaseDir,
      sessionKey: this.sessionKey,
      ...options,
    });
  }

  // 【補足】レコードを 1 行ずつ JSONL として追記する。原子性はファイル側では保証されず、
  // 最後のコミットマーカー行が書けたかどうかで「コミット済み」かが判定される（途中で落ちた分は
  // 未コミット末尾として recoverUncommittedTail() で回収できる）。
  async appendTransaction(records: readonly unknown[]): Promise<void> {
    for (const record of records) {
      await this.lease.appendJsonLine(record);
    }
  }

  // 【補足】コミット証明（最終コミット番号・プレフィックスハッシュ）付きでリースを封印し、次のプロセスへ
  // 引き渡せる状態にする。TS 側の camelCase をリースの snake_case 形式へ詰め替えている。
  seal(commit: ManagedSessionCommitProof): Promise<void> {
    return this.lease.sealForHandoff({
      last_commit_sequence: commit.lastCommitSequence,
      committed_prefix_hash: commit.committedPrefixHash,
    });
  }

  get writerSealed(): boolean {
    return this.lease.isReleased;
  }

  get takeoverCommitProof(): ManagedSessionCommitProof | undefined {
    const proof = this.lease.takeoverCommitProof;
    if (proof === undefined) return undefined;
    return {
      lastCommitSequence: proof.last_commit_sequence,
      committedPrefixHash: proof.committed_prefix_hash,
    };
  }

  // 【補足】ハンドルを中断する。リースを所有している場合のみ後始末する。
  async abort(): Promise<void> {
    if (!this.ownsLease) return;
    if ((this.lease.managedJournalFormatVersion ?? 0) >= 2) {
      // Retain the format barrier so an older writer cannot acquire the Session.
      // 形式バリアを保持し、古いライターがこのセッションを取得できないようにする。
      // 【補足】形式 2 以上ではリースを単純に release() せず、引き継ぎ証明付きで封印して残す
      // （引き継ぎ証明が無ければ何もせずに戻る）。
      const proof = this.lease.takeoverCommitProof;
      if (proof) await this.lease.sealForHandoff(proof);
      return;
    }
    await this.lease.release();
  }

  // 【補足】クラッシュ等で残った「未コミットの末尾」を切り捨てて回復する。手順:
  //   1. ジャーナルを読み、未コミット部分が無ければエラー。
  //   2. 残すバイト数 = max(コミット済みバイト数, ヘッダーバイト数)。これが 0、またはファイルが既に
  //      その長さ以下（読み取り中に変化した）ならエラー。
  //   3. 切り捨てる部分を `<transcript>.uncommitted-tail.pending` に書き出す（診断用、パーミッション 0600）。
  //   4. リース経由でファイルを切り詰め（truncateTo）、失敗したら pending ファイルを消して再送出。
  //   5. pending を `.uncommitted-tail` にリネームして確定させる（rename は原子的なため途中状態が残らない）。
  async recoverUncommittedTail(): Promise<{
    discardedBytes: number;
    diagnosticPath: string;
  }> {
    const scan = await this.read();
    if (scan.uncommitted === 0) {
      throw new ManagedSessionRecordError(
        'session log has no uncommitted tail to discard.',
      );
    }
    const retain = Math.max(scan.committedBytes, scan.headerBytes);
    if (retain === 0) {
      throw new ManagedSessionRecordError(
        'session log has no committed prefix to retain.',
      );
    }
    const bytes = await readFile(this.lease.transcriptPath);
    if (bytes.byteLength <= retain) {
      throw new ManagedSessionRecordError(
        'session log changed while preparing tail recovery.',
      );
    }
    const discarded = bytes.subarray(retain);
    const diagnosticPath = `${this.lease.transcriptPath}.uncommitted-tail`;
    const pendingPath = `${diagnosticPath}.pending`;
    await writeFile(pendingPath, discarded, { mode: 0o600 });
    try {
      await this.lease.truncateTo(retain);
    } catch (cause) {
      await unlink(pendingPath).catch(() => undefined);
      throw cause;
    }
    await rename(pendingPath, diagnosticPath);
    return { discardedBytes: discarded.byteLength, diagnosticPath };
  }
}
