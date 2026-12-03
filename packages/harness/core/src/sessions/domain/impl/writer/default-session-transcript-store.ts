/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as nodePath from 'node:path';
import type { Session } from '../../interface/session/session.js';
import type { SessionTranscriptWriter } from '../../interface/writer/session-transcript-writer.js';
import type { SessionTranscriptStore } from '../../interface/writer/session-transcript-store.js';
import type { SessionWriterOptions } from '../../interface/writer/session-writer-options.js';
import { WriterCoordinator } from '../../../infra/writer/writer-coordinator.js';
import type { WriterCoordinatorOptions } from '../../../infra/writer/writer-coordinator-options.js';
import type { SessionWriterStateReader } from '../../../infra/reader/session-writer-state-reader.js';
import { FileSystemSessionWriterStateReader } from '../../../infra/reader/file-system-state-reader.js';
import { resolveBucketDir } from '../../../utils/session-utils.js';
import { SessionTranscriptWriterImpl } from './session-transcript-writer-impl.js';
import { LeasedSessionTranscriptWriter } from './leased-session-transcript-writer.js';
import {
  SessionWriterState,
  type ManagedSessionWriterState,
} from './session-writer-state.js';

// 【補足】このファイルの役割: SessionTranscriptStore の標準実装。
// セッションごとに 1 つの SessionTranscriptWriterImpl を作って参照カウントで共有し、呼び出し側には
// LeasedSessionTranscriptWriter（リース）を配る。ファイル書き込みの排他・バッファリングは
// infra/writer/writer-coordinator.ts の WriterCoordinator に任せる。
// 生成元: factory/session-transcript-store-factory.ts の createSessionTranscriptStore()。

// 【補足】主にテスト用の差し替え口。coordinator / stateReader を渡せばファイルシステムに触れずに検証できる。
export interface DefaultSessionTranscriptStoreOptions {
  readonly coordinator?: WriterCoordinator;
  readonly coordinatorOptions?: WriterCoordinatorOptions;
  readonly stateReader?: SessionWriterStateReader;
}

/**
 * Process-scoped composition root for transcript writers.
 *
 * Mirrors the legacy `TranscriptStore`: it maintains a map of active writer
 * states keyed by session id and canonical file path, hands out reference-
 * counted handles, and coordinates process-wide flush/close.
 *
 * 日本語
 * トランスクリプトライターを束ねる、プロセス単位のコンポジションルート。
 *
 * 旧実装の `TranscriptStore` と同じ動き: 「セッション ID + 正規化済みファイルパス」をキーに
 * 有効なライター状態の Map を持ち、参照カウント付きのハンドルを配り、プロセス全体の flush/close を調整する。
 */
export class DefaultSessionTranscriptStore
  implements SessionTranscriptStore
{
  private readonly coordinator: WriterCoordinator;
  private readonly stateReader: SessionWriterStateReader;
  // 【補足】値を「状態そのもの」ではなく Promise で持つのがポイント。
  // 同じセッションに対して acquireWriter() がほぼ同時に 2 回呼ばれても、2 回目は 1 回目の
  // 初期化中 Promise を await するだけになり、ライターが二重に作られない（非同期版の二重チェック）。
  private readonly states = new Map<
    string,
    Promise<ManagedSessionWriterState>
  >();
  private closed = false;

  constructor(options: DefaultSessionTranscriptStoreOptions = {}) {
    this.coordinator =
      options.coordinator ?? new WriterCoordinator(options.coordinatorOptions);
    this.stateReader =
      options.stateReader ?? new FileSystemSessionWriterStateReader();
  }

  // 【補足】ライター取得の流れ:
  // 1. バケットディレクトリを決め、<sessionId>.jsonl のパスを組み立てる。
  // 2. WriterCoordinator から追記チャネルを借りる（channel.filePath は正規化済みパス）。
  // 3. 既に同じキーの状態があれば、借りたチャネルは不要なので返却し、既存状態を再利用する。
  //    無ければ createState() で新規作成し Map に登録する（初期化失敗時は Map から除去）。
  // 4. retain() で参照カウントを +1。ライターが閉じかけ（retain 失敗）なら、
  //    古い状態を閉じ切って Map から外し、再帰呼び出しで作り直す。
  // 5. 呼び出し側には、close 時に releaseWriter() を呼ぶリースを返す。
  async acquireWriter(
    session: Session,
    options?: SessionWriterOptions,
  ): Promise<SessionTranscriptWriter> {
    this.assertOpen();

    const sessionId = session.getSessionId();
    const projectDir = session.getProjectDir();
    const bucketDir = resolveBucketDir(
      projectDir,
      options?.bucketDir ?? session.getTranscriptBucketDir(),
    );
    const filePath = nodePath.join(bucketDir, `${sessionId}.jsonl`);

    const channel = await this.coordinator.acquire(filePath);
    const key = makeWriterStateKey(sessionId, channel.filePath);

    let statePromise = this.states.get(key);
    if (statePromise) {
      await channel.release();
    } else {
      statePromise = this.createState(key, channel.filePath, channel, session, options);
      this.states.set(key, statePromise);
      // 【補足】`void` は「戻り値の Promise を意図的に待たない」ことを示す書き方（lint の floating promise 対策）。
      // 初期化に失敗した Promise を Map に残すと、以後の取得がずっと失敗するため取り除く。
      // ただし既に別の Promise に差し替わっていたら触らない（=== で同一性を確認）。
      void statePromise.catch(() => {
        if (this.states.get(key) === statePromise) {
          this.states.delete(key);
        }
      });
    }

    const state = await statePromise;
    if (!state.retain()) {
      await state.forceClose();
      if (this.states.get(key) === statePromise) {
        this.states.delete(key);
      }
      return this.acquireWriter(session, options);
    }

    return new LeasedSessionTranscriptWriter(state.writer, () =>
      this.releaseWriter(state),
    );
  }

  async flushAll(): Promise<void> {
    this.assertOpen();
    return this.coordinator.flushAll();
  }

  // 【補足】ストア全体の終了処理（プロセス終了時などに呼ばれる）。
  // Promise.allSettled を使い、どれか 1 つが失敗しても残りのライターとコーディネーターは必ず閉じる。
  // 全部閉じ終えてから、最初に見つかった失敗理由だけを投げ直す。
  // 初期化に失敗した状態（rejected）は閉じる対象が無いので除外している。
  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    const states = await Promise.allSettled([...this.states.values()]);
    const initializedStates = states.flatMap((result) =>
      result.status === 'fulfilled' ? [result.value] : [],
    );
    const writerResults = await Promise.allSettled(
      initializedStates.map((state) => state.forceClose()),
    );
    this.states.clear();
    const coordinatorResult = await Promise.allSettled([
      this.coordinator.close(),
    ]);
    const rejected = [...writerResults, ...coordinatorResult].find(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );
    if (rejected) {
      throw rejected.reason;
    }
  }

  // 【補足】リースの close() から呼ばれる。参照カウントが 0 になってライターが閉じたら Map から外す。
  // release() 自体が例外を投げた場合も closed=true のまま finally に入るので、壊れた状態を Map に残さない。
  private async releaseWriter(state: ManagedSessionWriterState): Promise<void> {
    let closed = true;
    try {
      closed = await state.release();
    } finally {
      if (closed) {
        await this.deleteStateIfCurrent(state);
      }
    }
  }

  // 【補足】Map の現在値がまさにこの state のときだけ削除する。既に新しいライターへ差し替わっている
  // （閉じた後に再取得された）場合に、新しい方を誤って消さないためのガード。
  private async deleteStateIfCurrent(
    state: ManagedSessionWriterState,
  ): Promise<void> {
    const current = this.states.get(state.key);
    if (current && (await current.catch(() => undefined)) === state) {
      this.states.delete(state.key);
    }
  }

  private async createState(
    key: string,
    canonicalPath: string,
    channel: Awaited<ReturnType<WriterCoordinator['acquire']>>,
    session: Session,
    options?: SessionWriterOptions,
  ): Promise<SessionWriterState> {
    // 【補足】新しいライター状態を作る:
    // 1. 既存のトランスクリプトを読み、書き込み済み uuid・最後の親・メタデータを復元（snapshot）。
    // 2. ライターを生成。cwd / gitBranch などはオプション優先、無ければ Session の値を使う。
    //    `...(条件 ? { k: v } : {})` は「条件が真のときだけプロパティを足す」TS/JS の定番イディオム。
    // 3. 既存ファイルがあれば、続きから追記できるようカーソルを初期化する。
    // 4. 失敗したら借りたチャネルを必ず返却してから例外を投げ直す（リソースリーク防止）。
    try {
      const snapshot = await this.stateReader.load(canonicalPath, session.getSessionId());
      const writer = new SessionTranscriptWriterImpl({
        channel,
        sessionId: session.getSessionId(),
        cwd: options?.cwd ?? session.getCwd(),
        entrypoint: options?.entrypoint ?? 'unknown',
        ...(options?.userType ? { userType: options.userType } : {}),
        ...(options?.version ? { version: options.version } : {}),
        ...(options?.gitBranch
          ? { gitBranch: options.gitBranch }
          : session.getGitBranch()
            ? { gitBranch: session.getGitBranch() }
            : {}),
      });
      if (snapshot.fileExisted) {
        writer.initializeExistingTranscript(
          snapshot.messageUuids,
          snapshot.mainParentUuid,
          snapshot.activeLeafUuid,
        );
      }
      writer.hydrateSessionMetadata(snapshot);
      if (session.getWorkspaceDirectories().length > 0) {
        writer.primeWorkspaceDirectories(session.getWorkspaceDirectories());
      }
      return new SessionWriterState(key, canonicalPath, writer);
    } catch (error) {
      await channel.release();
      throw error;
    }
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error('SessionTranscriptStore is closed');
    }
  }
}

// 【補足】Map のキー。区切りに NUL 文字（\0）を使うのは、ID やパスに通常含まれない文字で衝突を避けるため。
function makeWriterStateKey(sessionId: string, canonicalPath: string): string {
  return `${sessionId}\0${canonicalPath}`;
}
