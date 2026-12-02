/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ネイティブセッションの「退役（retirement）」をディスク上に記録する台帳
// （ledger）。退役とは、アイドル状態のセッションを厳密に閉じ、以後同じセッション ID で
// 再オープン・復元・プロンプト送信ができないようにフェンス（fence、締め出し）する操作のこと。
// 記録はファイルなのでデーモンを再起動しても残り、二重退役や退役後の再利用を防げる。
// 主な呼び出し元: packages/acp-bridge/src/session-control-plane.ts
// - 起動時に new SessionRetirementLedger(artifactSnapshotRuntimeBaseDir, boundWorkspace) を作る（Windows 以外のみ）
// - retireSessionIfIdle() で begin() → closeSessionImpl() → settle() の順に呼ぶ
// - セッションの load/resume/prompt 等の入口で assertOpen() を呼び、退役済みなら拒否する
// 状態遷移: (記録なし) --begin--> retiring --settle--> retired / result_unknown
//           result_unknown --settle--> retired（後から確定できた場合）
//           retiring --releaseNotStarted--> (記録なし)（close を実際には開始しなかった場合）
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fsyncSync,
  fstatSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';

// 【補足】operationId / eventEpoch は UUID 形式でなければならない。記録ファイルの最大サイズは
// 4KiB に制限し、壊れた／悪意あるファイルを巨大なまま読み込まないようにしている。
const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const MAX_BYTES = 4096;

// 【補足】1 回の退役操作を識別する 3 つ組。
// - sessionId: 退役対象のネイティブセッション ID
// - operationId: 退役操作ごとの UUID（同じ操作の再試行かどうかの判定に使う、冪等キー）
// - eventEpoch: セッションのイベント世代（entry.events.epoch）。世代が変わっていれば別物として扱う
export interface SessionRetirementIdentity {
  sessionId: string;
  operationId: string;
  eventEpoch: string;
}

export interface SessionRetirementReceipt extends SessionRetirementIdentity {
  state: 'retiring' | 'retired' | 'result_unknown';
  // 【補足】state: 'retiring'＝退役処理中（フェンス設置済み）、'retired'＝退役完了、
  // 'result_unknown'＝close の成否が確定できなかった（タイムアウトや通信失敗など）。
  // TypeScript の文字列リテラルのユニオン型で、Java の enum に近い役割を果たす。
  /** The current owner has not dispatched close and can retry syncing this fence. （現在の所有者はまだ close を発行しておらず、このフェンスの同期（fsync）を再試行できる） */
  awaitingFenceSync?: true;
}

// 【補足】退役関連の失敗を表すエラー。code の意味:
// - session_retire_busy: 実行中の作業・未確認の権限要求などがあり退役できない
// - session_retire_unavailable: ネイティブ側（子プロセス）が厳密な退役の確認に対応していない
// - session_retire_epoch_mismatch: セッションの世代（eventEpoch）が変わっている
// - session_retire_identity_conflict: 別の退役操作がすでにこのセッションを所有している
// - session_retirement_fenced: 退役済み（またはその途中）のセッションに対する操作
// コンストラクタ引数の `readonly code` はパラメータプロパティで、宣言と同時にフィールドになる
// （Java で言えばフィールド宣言＋コンストラクタ内代入を 1 つに書く省略記法）。
export class SessionRetirementError extends Error {
  constructor(
    readonly code:
      | 'session_retire_busy'
      | 'session_retire_unavailable'
      | 'session_retire_epoch_mismatch'
      | 'session_retire_identity_conflict'
      | 'session_retirement_fenced',
    message: string,
    readonly identity?: SessionRetirementIdentity,
  ) {
    super(message);
  }
}

// 【補足】`value is string` は型ガード（type guard）。true を返した分岐では value が string 型として扱われる。
export function isRetirementId(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value);
}

// 【補足】ファイルが存在しない（ENOENT）エラーかどうか。Node.js の fs エラーは code プロパティを持つ。
function missing(error: unknown): boolean {
  return (
    error !== null &&
    typeof error === 'object' &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}

/** A record fences this native ID in this source workspace, even after restart. （記録が 1 件あれば、このソースワークスペース内のこのネイティブ ID は再起動後もフェンスされたままになる） */
export class SessionRetirementLedger {
  private readonly directory: string;
  // 【補足】このプロセスが排他的に作成したが、ディレクトリの fsync がまだ成功していない
  // フェンスの一覧（キーは記録ファイルのパス）。fsync が完了するまで close を発行してはならず、
  // 同じ操作 ID からの再試行時には fsync だけをやり直せるよう、ここで覚えておく。
  // メモリ上の状態なので、プロセスが落ちれば消える（その場合は result_unknown 扱いになる）。
  private readonly unsyncedFences = new Map<
    string,
    SessionRetirementIdentity
  >();

  // 【補足】保存先は <runtimeRoot>/session-retirements/<workspace の SHA-256>/ 。
  // ワークスペースのパスをハッシュ化することで、パス文字列をそのままディレクトリ名に使わずに済む。
  constructor(runtimeRoot: string, workspace: string) {
    this.directory = path.join(
      runtimeRoot,
      'session-retirements',
      createHash('sha256').update(workspace).digest('hex'),
    );
  }

  // 【補足】セッション ID を小文字化してから SHA-256 にかけ、ファイル名にする。
  // 大文字小文字違いの同じ UUID を同一セッションとして扱い、パス走査（../ 等）も防ぐ。
  private file(sessionId: string): string {
    return path.join(
      this.directory,
      createHash('sha256').update(sessionId.toLowerCase()).digest('hex') +
        '.json',
    );
  }

  // 【補足】記録を読み出す。存在しなければ undefined、壊れていれば例外。
  // O_NOFOLLOW でシンボリックリンクを辿らず（リンクを使った差し替え攻撃の防止）、
  // O_NONBLOCK で FIFO などが置かれていてもブロックしないようにしている。
  // `?? 0` は、プラットフォームにそのフラグが無い（undefined）場合に 0 を使うための null 合体演算子。
  // 中身はサイズ・型・ID 一致・UUID 形式・state を全て検証し、余計なフィールドは捨てて返す。
  read(sessionId: string): SessionRetirementReceipt | undefined {
    let fd: number;
    try {
      fd = openSync(
        this.file(sessionId),
        constants.O_RDONLY |
          (constants.O_NOFOLLOW ?? 0) |
          (constants.O_NONBLOCK ?? 0),
      );
    } catch (error) {
      if (missing(error)) return undefined;
      throw error;
    }
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > MAX_BYTES)
        throw new Error('Invalid session retirement record');
      const receipt = JSON.parse(
        readFileSync(fd, 'utf8'),
      ) as Partial<SessionRetirementReceipt> | null;
      if (
        !receipt ||
        typeof receipt.sessionId !== 'string' ||
        receipt.sessionId.toLowerCase() !== sessionId.toLowerCase() ||
        !isRetirementId(receipt.operationId) ||
        !isRetirementId(receipt.eventEpoch) ||
        (receipt.state !== 'retiring' &&
          receipt.state !== 'retired' &&
          receipt.state !== 'result_unknown')
      )
        throw new Error('Invalid session retirement record');
      return {
        sessionId: receipt.sessionId,
        operationId: receipt.operationId,
        eventEpoch: receipt.eventEpoch,
        state: receipt.state,
      };
    } finally {
      closeSync(fd);
    }
  }

  // 【補足】記録が 1 件でもあれば（状態を問わず）フェンス済みとして例外を投げる。
  // session-control-plane.ts のセッション読み込み・再開・プロンプト経路の入口で呼ばれる。
  assertOpen(sessionId: string): void {
    if (this.read(sessionId)) {
      throw new SessionRetirementError(
        'session_retirement_fenced',
        'This native session is fenced for retirement',
      );
    }
  }

  // 【補足】この記録が「このプロセスが作成し、まだ fsync が完了していない retiring のフェンス」で、
  // 3 つ組が完全に一致するときだけ true。true なら close はまだ発行されておらず、
  // 同じ操作の再試行として fsync をやり直してよい（awaitingFenceSync として呼び出し元に通知される）。
  canRetryFenceSync(receipt: SessionRetirementReceipt): boolean {
    const owner = this.unsyncedFences.get(this.file(receipt.sessionId));
    return (
      receipt.state === 'retiring' &&
      owner?.sessionId === receipt.sessionId &&
      owner.operationId === receipt.operationId &&
      owner.eventEpoch === receipt.eventEpoch
    );
  }

  // 【補足】退役を開始してフェンスを設置する。処理の流れ:
  // 1. 未同期フェンスが既にあれば、同一操作の再試行に限り fsync だけをやり直して終了。
  //    別の操作なら identity_conflict。
  // 2. そうでなければ retiring 状態の記録を排他的に作成（既存なら EEXIST → identity_conflict）。
  begin(identity: SessionRetirementIdentity): void {
    const file = this.file(identity.sessionId);
    if (this.unsyncedFences.has(file)) {
      const receipt = this.read(identity.sessionId);
      if (
        !receipt ||
        !this.canRetryFenceSync(receipt) ||
        receipt.sessionId !== identity.sessionId ||
        receipt.operationId !== identity.operationId ||
        receipt.eventEpoch !== identity.eventEpoch
      )
        throw new SessionRetirementError(
          'session_retire_identity_conflict',
          'A retirement already owns this native session',
          identity,
        );
      this.syncFence(file);
      return;
    }
    try {
      this.write({ ...identity, state: 'retiring' }, true);
    } catch (error) {
      if (
        error === null ||
        typeof error !== 'object' ||
        !('code' in error) ||
        error.code !== 'EEXIST'
      )
        throw error;
      throw new SessionRetirementError(
        'session_retire_identity_conflict',
        'A retirement already owns this native session',
        identity,
      );
    }
  }

  // 【補足】フェンスは設置したが close を実際には開始しなかった（開始前に拒否された等）場合に、
  // 記録を削除してフェンスを解除する。所有者（3 つ組）と retiring 状態を確認してから消し、
  // ディレクトリを fsync して削除を永続化する。
  releaseNotStarted(identity: SessionRetirementIdentity): void {
    const previous = this.read(identity.sessionId);
    if (
      !previous ||
      previous.operationId !== identity.operationId ||
      previous.eventEpoch !== identity.eventEpoch ||
      previous.state !== 'retiring'
    )
      throw new Error('Session retirement ownership changed');
    unlinkSync(this.file(identity.sessionId));
    this.syncDirectory(this.directory);
  }

  // 【補足】ディレクトリ自体を fsync する。ファイルの作成・リネーム・削除はディレクトリエントリの
  // 変更なので、ファイルの fsync だけでは電源断後に消えている可能性がある。これで永続性を保証する。
  private syncDirectory(directory: string): void {
    const fd = openSync(directory, 'r');
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }

  // 【補足】フェンスの永続化。ワークスペース別ディレクトリ、session-retirements、runtimeRoot の
  // 3 階層を fsync する（mkdirSync の recursive で新規作成された親ディレクトリのエントリも
  // 確実に残すため）。全て成功して初めて未同期一覧から外す。途中で例外が出れば一覧に残り、再試行できる。
  private syncFence(file: string): void {
    this.syncDirectory(this.directory);
    this.syncDirectory(path.dirname(this.directory));
    this.syncDirectory(path.dirname(path.dirname(this.directory)));
    this.unsyncedFences.delete(file);
  }

  // 【補足】退役結果を確定する。許される遷移は retiring → retired/result_unknown と
  // result_unknown → retired のみ。所有者（operationId/eventEpoch）が違えば例外。
  // 上書きなので exclusive=false（rename による原子的置き換え）で書く。
  settle(
    identity: SessionRetirementIdentity,
    state: 'retired' | 'result_unknown',
  ): SessionRetirementReceipt {
    const previous = this.read(identity.sessionId);
    if (
      !previous ||
      previous.operationId !== identity.operationId ||
      previous.eventEpoch !== identity.eventEpoch ||
      (previous.state !== 'retiring' &&
        !(previous.state === 'result_unknown' && state === 'retired'))
    )
      throw new Error('Session retirement ownership changed');
    const receipt = { ...identity, state };
    this.write(receipt, false);
    return receipt;
  }

  // 【補足】記録の書き込み（クラッシュ安全な書き方）:
  // 1. 同じディレクトリに一時ファイル（ランダム名 .tmp、'wx'＝既存なら失敗、権限 0600）を作り、内容を fsync。
  // 2. exclusive=true（新規フェンス）: linkSync でハードリンクを張る。対象が既にあれば EEXIST になり、
  //    「早い者勝ち」の排他制御になる。rename だと既存ファイルを上書きしてしまうため link を使う。
  // 3. exclusive=false（結果の上書き）: renameSync で原子的に置き換える。
  // 4. finally で一時ファイルを必ず削除（link 後も一時ファイル名側のリンクは不要なため）。
  private write(receipt: SessionRetirementReceipt, exclusive: boolean): void {
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const target = this.file(receipt.sessionId);
    const temporary = path.join(this.directory, randomUUID() + '.tmp');
    try {
      const fd = openSync(temporary, 'wx', 0o600);
      try {
        writeFileSync(fd, JSON.stringify(receipt));
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      if (exclusive) {
        linkSync(temporary, target);
        // This process performed the exclusive link. Until all syncs succeed,
        // the caller cannot reach the native close dispatch.
        // 日本語
        // 排他リンクを行ったのはこのプロセス。すべての同期が成功するまで、
        // 呼び出し元はネイティブ側への close 発行に進めない。
        this.unsyncedFences.set(target, receipt);
        this.syncFence(target);
      } else {
        renameSync(temporary, target);
        this.syncDirectory(this.directory);
      }
    } finally {
      try {
        unlinkSync(temporary);
      } catch {
        // Temporary files are never a fence or receipt. Cleanup cannot
        // change the result of the committed write.
        // 日本語
        // 一時ファイルはフェンスにも受領記録にもならない。後片付けが失敗しても、
        // すでにコミットされた書き込みの結果は変わらない。
      }
    }
  }
}
