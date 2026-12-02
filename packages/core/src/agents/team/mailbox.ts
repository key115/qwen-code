/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 *
 * 日本語
 * 構造化された制御メッセージを扱う、ファイルベースのメールボックスです。
 * 各エージェントの受信箱は ~/.qwen/teams/{teamName}/inboxes/{agentName}.json にあります。
 * 同時実行は二段階で制御します。受信箱ごとのプロセス内 Mutex が同じプロセスの書き込みを直列化し、proper-lockfile のファイルロックが別のエージェントプロセスからの書き込みを調整します。ファイルロックは 10 回再試行し、5～100 ms の無作為化した指数バックオフを使います。プロセス内のミューテックスがファイルロックへの集中を防ぎます。これがなければ、Windows の遅いファイルシステム呼び出しでは、同時書き込みで再試行回数を使い切って ELOCKED になる場合があります。
 * フェーズ 1 は、終了、計画の承認、タスクの割り当てなどの構造化メッセージにだけ使います。プレーンテキストのメッセージは AgentInteractive.enqueueMessage() を通します。
 * @fileoverview File-based mailbox for structured control messages.
 *
 * Each agent has an inbox file at
 * `~/.qwen/teams/{teamName}/inboxes/{agentName}.json`.
 *
 * Concurrency is handled in two layers: a per-inbox in-process
 * `Mutex` serializes writers within this process, and a
 * `proper-lockfile` file lock (10 retries, randomized 5–100ms
 * exponential backoff) guards against writers in other agent
 * processes. The in-process mutex is what keeps same-process
 * writers from stampeding the file lock — without it, slower
 * Windows fs syscalls let concurrent writers exhaust the lock
 * retry budget and throw `ELOCKED`.
 *
 * Phase 1 uses this for structured messages only (shutdown,
 * plan approval, task assignment). Plain text messages go through
 * `AgentInteractive.enqueueMessage()`.
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import lockfile from 'proper-lockfile';
import { Mutex } from 'async-mutex';
import { isNodeError } from '../../utils/errors.js';
import { createDebugLogger } from '../../utils/debugLogger.js';
import { atomicWriteJSON } from '../../utils/atomicFileWrite.js';
import { getInboxesDir } from './teamHelpers.js';

// 【補足】このファイルの役割: エージェントチームのメンバー間で構造化制御メッセージ（終了要求・計画承認・
// タスク割り当て）をやり取りする、JSON ファイルベースの受信箱（mailbox）。受信箱は MailboxMessage の配列を
// 1 ファイルに保存し、書き込みは「ロック → 読み込み → 配列を更新 → atomicWriteJSON で原子的に置換」の流れ。
// 主な利用元:
// - packages/core/src/agents/team/TeamManager.ts（sendStructuredMessage でメンバーへ送信、リーダー受信箱を
//   500ms ごとに readInbox でロック無し確認し、未読があれば consumeUnread で取り出す）
// - packages/core/src/tools/team-create.ts（clearAllInboxes）、packages/core/src/tools/team-delete.ts（disposeInboxLocks）
// - ./index.ts が `export *` で再エクスポート
// 同種の二段ロックは ./board-lock.ts にもある。
const debug = createDebugLogger('AGENTS_TEAM_MAILBOX');

// ─── Types ──────────────────────────────────────────────────
//
// 日本語
// ─── 型の定義（タイプ） ───

/** Structured message types for Phase 1. （フェーズ 1 の構造化メッセージの種類です。） */
export type MailboxMessageType =
  | 'shutdown_request'
  | 'shutdown_approved'
  | 'shutdown_rejected'
  | 'plan_approval_request'
  | 'plan_approval_response'
  | 'task_assignment';

/**
 * A single mailbox message.
 *
 * 日本語
 * メールボックスのメッセージ一件です。
 */
export interface MailboxMessage {
  /** Sender agent name. （送信元のエージェント名です。） */
  from: string;
  /** Message text content. （メッセージの本文です。） */
  text: string;
  /** ISO 8601 timestamp. （ISO 8601 のタイムスタンプです。） */
  timestamp: string;
  /** Whether the message has been read. （メッセージを読んだかを示します。） */
  read: boolean;
  /** Structured message type. （構造化メッセージの種類です。） */
  type?: MailboxMessageType;
  /** Sender's assigned color for UI. （UI に表示する送信元の色です。） */
  color?: string;
  /** 5–10 word preview for UI. （UI に表示する 5～10 語のプレビューです。） */
  summary?: string;
}

// ─── Lock options ───────────────────────────────────────────
//
// 日本語
// ロックの設定（オプション）

// 【補足】stale: 5000 は「5 秒以上更新されないロックは放棄されたものとみなして奪ってよい」の意味。
const LOCK_OPTIONS: lockfile.LockOptions = {
  retries: {
    retries: 10,
    minTimeout: 5,
    maxTimeout: 100,
    factor: 2,
    // Jitter the backoff so cross-process contenders don't retry in
    // lockstep (thundering herd) and starve each other out of the
    // retry budget.
    //
    // 日本語
    // バックオフの待ち時間に無作為なばらつきを持たせます。
    // 別プロセスの要求が同時に再試行し続け、互いに
    // 再試行回数を使い切ることを防ぎます。
    randomize: true,
  },
  stale: 5000,
  // Stale locks from crashed processes are expected in multi-agent
  // scenarios; log at debug level for traceability without noise.
  //
  // 日本語
  // 複数のエージェントが動く場合、クラッシュしたプロセスの古いロックが残ることは想定内です。
  // 通常ログの量を増やさず追跡できるよう、デバッグレベルで記録します。
  onCompromised: (err) => {
    debug.debug('mailbox lock compromised:', err);
  },
};

// ─── In-process serialization ───────────────────────────────
//
// One `Mutex` per inbox path, keyed by absolute path. Distinct
// inboxes never block each other; concurrent operations on the same
// inbox queue in memory so only one of them ever reaches for the
// `proper-lockfile` file lock at a time. Entries are evicted on team
// teardown (`disposeInboxLocks`) so a long-running process doesn't
// accumulate a dead `Mutex` per inbox across team create/delete cycles.
//
// 日本語
// プロセス内での直列化
//
// 受信箱の絶対パスごとに一つの Mutex を使います。
// 別の受信箱同士は待ち合わせません。同じ受信箱の同時操作は
// メモリ上で順番を待つため、一度に一つの操作だけが
// proper-lockfile のファイルロックを取りに行きます。チームの後片付けでは
// disposeInboxLocks で項目を取り除きます。長時間動くプロセスでチームを作成、削除するたびに
// 使われなくなった受信箱の Mutex がたまることを防ぎます。

const inboxLocks = new Map<string, Mutex>();

// 【補足】受信箱パスに対応する Mutex を返す（無ければ作成して登録）。Node.js はシングルスレッドなので
// get → set の間に割り込まれることはなく、この遅延生成は安全。
function getInboxLock(inboxPath: string): Mutex {
  let lock = inboxLocks.get(inboxPath);
  if (!lock) {
    lock = new Mutex();
    inboxLocks.set(inboxPath, lock);
  }
  return lock;
}

/**
 * Evict the in-process inbox locks for a team. The lock map keys on
 * absolute inbox path and would otherwise retain a `Mutex` for every
 * inbox the process ever touched — a slow leak across many team
 * create/delete cycles in a long-lived daemon. All of a team's inbox
 * paths sit directly under its inboxes dir, so match on the parent.
 *
 * Best-effort: a teammate's late `writeMessage` racing team teardown
 * can re-create an entry afterwards, but the next same-name
 * `team_create` resets inboxes and evicts it again.
 *
 * Returns the number of locks evicted.
 *
 * 日本語
 * チームの受信箱のプロセス内ロックを取り除きます。ロックのマップは受信箱の絶対パスをキーにしており、取り除かなければ、プロセスが一度でも使った全ての受信箱の Mutex が残ります。長時間動くデーモンでは、チームの作成と削除の繰り返しで少しずつ蓄積します。チームの受信箱は全て inboxes ディレクトリの直下にあるため、親ディレクトリを照合します。
 * 後片付けは可能な範囲で行います。チームメンバーの遅い writeMessage が終了処理と競合すると再び項目を作る場合がありますが、次に同じ名前で team_create すると受信箱をリセットして項目も取り除きます。
 * 取り除いたロック数を返します。
 */
export function disposeInboxLocks(teamName: string): number {
  const dir = getInboxesDir(teamName);
  let evicted = 0;
  for (const key of inboxLocks.keys()) {
    if (path.dirname(key) === dir) {
      inboxLocks.delete(key);
      evicted++;
    }
  }
  return evicted;
}

/**
 * Run `fn` while holding both the in-process inbox mutex and the
 * cross-process file lock for `inboxPath`.
 *
 * The mutex serializes writers in this process so they don't stampede
 * the file lock (the cause of the Windows `ELOCKED` flakiness); the
 * file lock runs inside it to still guard against writers in other
 * agent processes.
 *
 * 日本語
 * プロセス内の受信箱のミューテックスと、inboxPath のプロセス間ファイルロックの両方を保持したまま fn を実行します。
 * ミューテックスは同じプロセスの書き込みを直列化し、ファイルロックへの要求が集中して Windows で ELOCKED が断続的に起きるのを防ぎます。その内側でファイルロックを取るため、別のエージェントプロセスの書き込みも調整できます。
 */
async function withInboxLock<T>(
  inboxPath: string,
  fn: () => Promise<T>,
): Promise<T> {
  // 【補足】runExclusive は Mutex 取得 → コールバック実行 → 解放を行い、コールバックの戻り値（Promise）を返す。
  // lockfile.lock は対象ファイルが存在しないと ENOENT で失敗するため、呼び出し側は先に ensureInboxFile() を呼ぶ。
  return getInboxLock(inboxPath).runExclusive(async () => {
    const release = await lockfile.lock(inboxPath, LOCK_OPTIONS);
    try {
      return await fn();
    } finally {
      try {
        await release();
      } catch (error) {
        debug.debug('Failed to release mailbox lock:', error);
      }
    }
  });
}

// ─── Path helpers ───────────────────────────────────────────
//
// 日本語
// パスの補助処理（ヘルパー）

/**
 * Absolute path to an agent's inbox file.
 *
 * 日本語
 * エージェントの受信箱ファイルの絶対パスです。
 */
export function getInboxPath(teamName: string, agentName: string): string {
  return path.join(getInboxesDir(teamName), `${agentName}.json`);
}

// ─── Core operations ────────────────────────────────────────
//
// 日本語
// 基本となる操作（コア処理）

/**
 * Read all messages from an agent's inbox.
 * Returns an empty array if the inbox doesn't exist.
 *
 * Reads happen without a lock: writes go through a tmp-file +
 * `rename` (atomicWriteJSON), so a reader can race with a writer
 * but will always observe either the pre-write or post-write
 * file — never a partial one. This avoids paying lock-contention
 * cost on the hot 500ms leader poll.
 *
 * 日本語
 * エージェントの受信箱から全メッセージを読みます。受信箱がなければ空の配列を返します。
 * 読み取り時はロックを取りません。書き込みは atomicWriteJSON で一時ファイルに書いてから rename するため、書き込みと競合しても、更新前か更新後のファイル全体を読み取れます。これにより、リーダーが 500 ms ごとに確認する処理でロック待ちが発生しません。
 */
export async function readInbox(
  teamName: string,
  agentName: string,
): Promise<MailboxMessage[]> {
  // 【補足】readInboxRaw() と違い、破損ファイルの隔離はせず例外をそのまま投げる。
  // TeamManager はこの例外を受けて自前でリーダー受信箱を隔離（quarantineLeaderInbox）する。
  // `as MailboxMessage[]` は型アサーションで、JSON の中身を実行時に検証してはいない。
  const inboxPath = getInboxPath(teamName, agentName);
  try {
    const raw = await fs.readFile(inboxPath, 'utf-8');
    return JSON.parse(raw) as MailboxMessage[];
  } catch (err) {
    if (isNodeError(err) && err.code === 'ENOENT') return [];
    throw err;
  }
}

/**
 * How long a `read: true` message stays in the inbox before
 * `writeMessage` compacts it out. Long enough that a
 * polling-window's worth of recent context is preserved for
 * debugging, short enough to keep the file bounded over a
 * long-running team session.
 *
 * 日本語
 * read: true のメッセージを、writeMessage が受信箱から整理するまでの保持時間です。デバッグ用に直近の確認間隔に相当する履歴を残しつつ、長時間のチームセッションでもファイルが増え続けない時間にしています。
 */
const READ_RETENTION_MS = 5 * 60 * 1000;

/**
 * Write a message to an agent's inbox.
 * Creates the inbox file and parent directories if needed.
 * Uses file locking to prevent concurrent write corruption.
 *
 * Drops `read: true` entries older than `READ_RETENTION_MS` so
 * the file stays bounded under long-running teams. Unread
 * messages are never dropped — they're still owed to the
 * recipient.
 *
 * 日本語
 * エージェントの受信箱にメッセージを書き込みます。必要に応じて受信箱と親ディレクトリを作ります。同時書き込みでファイルを壊さないよう、ファイルをロックします。
 * 長時間動くチームでもファイルが増え続けないよう、READ_RETENTION_MS より古い read: true の項目を除きます。未読メッセージはまだ受信者へ届ける必要があるので削除しません。
 */
export async function writeMessage(
  teamName: string,
  toAgentName: string,
  message: MailboxMessage,
): Promise<void> {
  const inboxPath = getInboxPath(teamName, toAgentName);
  await ensureInboxFile(inboxPath);

  // 【補足】ロック内で「最新の配列を読む → 古い既読を除外 → 末尾に追加 → 原子的に書き戻す」。
  // タイムスタンプが解析できない既読メッセージは、誤削除を避けるため残す（Number.isNaN の分岐）。
  await withInboxLock(inboxPath, async () => {
    const messages = await readInboxRaw(inboxPath);
    const cutoff = Date.now() - READ_RETENTION_MS;
    const compacted = messages.filter((m) => {
      if (!m.read) return true;
      const ts = Date.parse(m.timestamp);
      return Number.isNaN(ts) || ts >= cutoff;
    });
    compacted.push(message);
    await atomicWriteJSON(inboxPath, compacted);
  });
}

/**
 * Read and remove all unread messages from an inbox,
 * optionally filtered by type. Marks matched messages as read.
 *
 * 日本語
 * 受信箱の未読メッセージを読み、未読の一覧から外します。種類で絞り込むこともでき、一致するメッセージを既読にします。
 */
export async function consumeUnread(
  teamName: string,
  agentName: string,
  type?: MailboxMessageType,
): Promise<MailboxMessage[]> {
  const inboxPath = getInboxPath(teamName, agentName);
  await ensureInboxFile(inboxPath);

  // 【補足】【注意: 実装との差異】英語の説明は「未読を読み取って削除（remove）」だが、実際には
  // ファイルから削除せず read: true に書き換えるだけ（既読の物理削除は writeMessage の整理で行われる）。
  // 一致が無ければファイルを書き換えずに空配列を返す。
  return withInboxLock(inboxPath, async () => {
    const messages = await readInboxRaw(inboxPath);
    const predicate = (m: MailboxMessage) =>
      !m.read && (type === undefined || m.type === type);
    const matching = messages.filter(predicate);
    if (matching.length === 0) return [];

    const updated = messages.map((m) =>
      predicate(m) ? { ...m, read: true } : m,
    );
    await atomicWriteJSON(inboxPath, updated);
    return matching;
  });
}

/**
 * Clear an agent's entire inbox (delete the file).
 *
 * 日本語
 * エージェントの受信箱を空にするため、ファイル全体を削除します。
 */
export async function clearInbox(
  teamName: string,
  agentName: string,
): Promise<void> {
  const inboxPath = getInboxPath(teamName, agentName);
  try {
    await fs.unlink(inboxPath);
  } catch (err) {
    if (!isNodeError(err) || err.code !== 'ENOENT') throw err;
  }
}

/**
 * Clear all inboxes for a team (delete the inboxes directory).
 *
 * 日本語
 * チームの全ての受信箱を空にするため、inboxes ディレクトリを削除します。
 */
export async function clearAllInboxes(teamName: string): Promise<void> {
  const dir = getInboxesDir(teamName);
  await fs.rm(dir, { recursive: true, force: true });
  disposeInboxLocks(teamName);
}

// ─── Convenience: send structured message ───────────────────
//
// 日本語
// 構造化メッセージを送る補助関数（コンビニエンス API）

/**
 * Send a structured control message to an agent's mailbox.
 *
 * 日本語
 * エージェントのメールボックスへ構造化された制御メッセージを送ります。
 */
export async function sendStructuredMessage(
  teamName: string,
  toAgentName: string,
  opts: {
    from: string;
    type: MailboxMessageType;
    text: string;
    color?: string;
    summary?: string;
  },
): Promise<void> {
  // 【補足】未読（read: false）・現在時刻の ISO 8601 タイムスタンプを付けて MailboxMessage を組み立て、writeMessage に渡す。
  // TeamManager がメンバーへ終了要求（shutdown_request）などを送る際に使う。
  await writeMessage(teamName, toAgentName, {
    from: opts.from,
    text: opts.text,
    timestamp: new Date().toISOString(),
    read: false,
    type: opts.type,
    color: opts.color,
    summary: opts.summary,
  });
}

// ─── Helpers ────────────────────────────────────────────────
//
// 日本語
// 補助関数（ヘルパー）

/** Ensure the inbox file exists (create empty array if not). （受信箱のファイルがなければ、空の配列として作成します。） */
async function ensureInboxFile(inboxPath: string): Promise<void> {
  await fs.mkdir(path.dirname(inboxPath), { recursive: true });
  try {
    await fs.writeFile(inboxPath, '[]\n', { flag: 'wx' });
  } catch (err) {
    // EEXIST means file already exists — that's fine.
    //
    // 日本語
    // EEXIST はファイルがすでに存在することを表すので、そのまま処理します。
    if (!isNodeError(err) || err.code !== 'EEXIST') throw err;
  }
}

// 【補足】【注意: 実装との差異】下の説明が参照する `readLeaderInboxOrQuarantine` という関数は現在のコードに無く、
// 相当する処理は TeamManager.ts の quarantineLeaderInbox()（consumeLeaderInbox() から呼ばれる）にある。
/**
 * Read inbox without locking (caller must hold lock or accept races).
 *
 * Returns [] when the inbox file is missing — that's a legitimate
 * empty mailbox. A corrupt inbox (parse failure, unreadable file) is
 * quarantined to `.corrupt-{ts}` and treated as empty, mirroring the
 * leader path in `readLeaderInboxOrQuarantine`: without this, every
 * future `writeMessage` / `consumeUnread` for the teammate re-throws
 * on the same corrupt file, and the teammate can never receive
 * another message — including shutdown requests. Only if the
 * quarantine rename itself fails do we propagate the original error,
 * so a corrupt-but-recoverable file is never silently overwritten.
 *
 * 日本語
 * ロックを取らずに受信箱を読みます。呼び出し元はロックを保持するか、読み書きの競合を許容する必要があります。
 * ファイルが存在しなければ、正当な空の受信箱として [] を返します。解析に失敗するか読み取れない受信箱は、リーダーの readLeaderInboxOrQuarantine と同様に .corrupt-{ts} に隔離し、空として扱います。これをしないと、同じ壊れたファイルでチームメンバーの writeMessage や consumeUnread が例外を繰り返し、終了要求などの新しいメッセージが届きません。隔離のための改名自体が失敗したときだけ元のエラーを伝播し、復旧可能な破損ファイルを知らないうちに上書きすることを防ぎます。
 */
async function readInboxRaw(inboxPath: string): Promise<MailboxMessage[]> {
  try {
    const raw = await fs.readFile(inboxPath, 'utf-8');
    return JSON.parse(raw) as MailboxMessage[];
  } catch (err) {
    if (isNodeError(err) && err.code === 'ENOENT') return [];
    const errMsg = err instanceof Error ? err.message : String(err);
    debug.warn(`Quarantining corrupt inbox at ${inboxPath}: ${errMsg}`);
    try {
      await fs.rename(inboxPath, `${inboxPath}.corrupt-${Date.now()}`);
    } catch (renameErr) {
      const renameMsg =
        renameErr instanceof Error ? renameErr.message : String(renameErr);
      debug.warn(`Failed to quarantine ${inboxPath}: ${renameMsg}`);
      throw err instanceof Error
        ? err
        : new Error(`Failed to read inbox at ${inboxPath}: ${errMsg}`);
    }
    return [];
  }
}
