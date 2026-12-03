/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Live-session registry.
 *
 * Each gated session publishes `~/.qwen/sessions/<pid>.json` describing itself
 * and, crucially, the socket path peers should connect to. The registry is only
 * a directory: it is never trusted, is re-validated field by field on read, and
 * liveness always comes from probing the socket rather than from the file.
 *
 * 日本語
 * 生存セッションのレジストリ（登録簿）。
 *
 * 機能が有効な各セッションは `~/.qwen/sessions/<pid>.json` を公開し、自分自身の情報と、
 * 何より重要な「ピアが接続すべきソケットのパス」を書き込む。レジストリはただのディレクトリで、
 * 決して信用されない。読み込むたびにフィールド単位で再検証し、生存判定は常にファイルではなく
 * ソケットへの接続確認（probe）で行う。
 */

// 【補足】このファイルの役割:
// - 書き込み側: 自セッションのエントリを公開・更新・削除する
//   （packages/harness/cli/src/startup/crossSessionMessaging.ts が起動時に
//   writeSessionRegistryEntry、終了時に removeSessionRegistryEntry を呼ぶ。状態変化は
//   cli/src/ui/hooks/useSessionRegistryStatus.ts などが refreshSessionRegistryEntry で反映）。
// - 読み込み側: 他セッションのエントリを読み、ソケットに接続して生きているピアだけを返す
//   （listLivePeerSessions。peer-listing.ts の listAllPeers から呼ばれる）。
// - 受信側の簡易チェック: 返信先アドレスがレジストリに載っているか（isKnownPeerAddress。
//   uds-server.ts の受信ゲートから呼ばれる）。
// 【補足】設計上のポイント:
//   1. 書き込みは一時ファイル → rename で原子的（atomic）に行い、読み手が壊れた JSON を見ないようにする。
//   2. 書き込みは Promise チェーンで直列化し、同一プロセス内の競合と順序逆転を防ぐ。
//   3. 頻繁な状態更新は 250ms でまとめ（coalesce）、最大 2 秒以上は待たせない。

import * as fs from 'node:fs/promises';
import * as net from 'node:net';
import * as path from 'node:path';
import { Storage } from '../config/storage.js';
import { runLogger } from '../utils/runLogger.js';
import {
  UDS_ADDRESS_PREFIX,
  isLocalIpcPath,
  parsePeerAddress,
} from './peer-address.js';

/** Wire version of the registry entry, bumped on incompatible field changes. （レジストリエントリのプロトコルバージョン。互換性の無いフィールド変更時に上げる） */
export const PEER_PROTOCOL_VERSION = 1;

/** Registry files larger than this are treated as corrupt. （これより大きいレジストリファイルは壊れているとみなす） */
const MAX_REGISTRY_FILE_BYTES = 256 * 1024;

/** Hard timeout for one socket liveness probe. （ソケット生存確認 1 回あたりの絶対タイムアウト） */
const PROBE_TIMEOUT_MS = 250;

/** Sanity bound on timestamps read from disk. （ディスクから読んだタイムスタンプの妥当性上限） */
const MAX_SANE_EPOCH_MS = 4e15;

// 【補足】セッションの種類と状態。文字列リテラルのユニオン型で、Java の enum に相当する。
// kind: interactive=対話 TUI、bg=バックグラウンド、daemon/daemon-worker=常駐プロセス系。
// status: busy=処理中、shell=シェル実行中、idle=待機、waiting=ユーザー応答待ち。
// 型は実行時に消えるため、ファイルから読んだ値の検証用に同じ値の配列も別に用意している。
export type SessionKind = 'interactive' | 'bg' | 'daemon' | 'daemon-worker';
export type SessionStatus = 'busy' | 'shell' | 'idle' | 'waiting';

const SESSION_KINDS: readonly string[] = [
  'interactive',
  'bg',
  'daemon',
  'daemon-worker',
];
const SESSION_STATUSES: readonly string[] = [
  'busy',
  'shell',
  'idle',
  'waiting',
];

// 【補足】`~/.qwen/sessions/<pid>.json` に書かれる JSON の形。
// pid=プロセス ID、procStart=プロセス開始時刻（pid 再利用の検出用）、startedAt=セッション開始時刻、
// messagingSocketPath=他セッションが接続する Unix ドメインソケット（UDS）のパス。
export interface SessionRegistryEntry {
  pid: number;
  procStart: number;
  startedAt: number;
  cwd: string;
  sessionId?: string;
  name?: string;
  kind?: SessionKind;
  status?: SessionStatus;
  /** Empty when this session has no cross-session socket. （セッション間通信用ソケットが無い場合は空文字） */
  messagingSocketPath: string;
  peerProtocol: number;
}

/** A sanitized registry row plus the file it came from. （サニタイズ済みのレジストリ行と、その読み込み元ファイル） */
export interface SessionRegistryRow extends SessionRegistryEntry {
  file: string;
}

/** A peer that answered a liveness probe. （生存確認に応答したピア） */
// 【補足】Omit<T, 'file'> は T から file プロパティを除いた型を作るユーティリティ型。
export type LivePeerSession = Omit<SessionRegistryRow, 'file'>;

/** Trailing window over which rapid refreshes collapse into one write. （短時間に連続した更新を 1 回の書き込みにまとめる待ち時間） */
const REFRESH_COALESCE_MS = 250;

/** Longest a pending refresh may wait before it is forced through. （保留中の更新を強制的に書き込むまでの最大待ち時間） */
const REFRESH_MAX_WAIT_MS = 2_000;

/** Epoch ms at which this process started; guards against pid reuse. （このプロセスが開始したエポックミリ秒。pid 再利用の検出に使う） */
export function getProcessStartMs(): number {
  return Date.now() - Math.round(process.uptime() * 1000);
}

/** Whether a pid names a live process owned by someone we can signal. （pid が、シグナルを送れる相手の生存プロセスを指しているか） */
// 【補足】`process.kill(pid, 0)` はシグナル 0（実際には何も送らない）で存在確認だけを行う
// POSIX の定番手法。プロセスが無ければ ESRCH 例外になる。
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to another user.
    // （EPERM はプロセスは存在するが別ユーザーの所有であることを意味する → 生存扱い）
    return (error as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

export function getSessionRegistryDir(): string {
  return path.join(Storage.getGlobalConfigDir(), 'sessions');
}

export function getSessionRegistryPath(pid: number = process.pid): string {
  return path.join(getSessionRegistryDir(), `${pid}.json`);
}

// 【補足】以下はモジュールレベルの可変状態（Java の static フィールドに相当）。
// 1 プロセス = 1 セッションなので、プロセス全体で 1 組だけ持つ。

/** The entry this process last published, or undefined when nothing is live. （このプロセスが最後に公開したエントリ。公開中のものが無ければ undefined） */
let publishedEntry: SessionRegistryEntry | undefined;

/** Tail of the write queue; see {@link enqueueWrite}. （書き込みキューの末尾。{@link enqueueWrite} を参照） */
let writeChain: Promise<unknown> = Promise.resolve();

/** Mutable fields changed since the last write, awaiting the coalesce window. （前回の書き込み以降に変わった可変フィールド。まとめ待ち中） */
let pendingPatch: Partial<SessionRegistryEntry> | undefined;
let coalesceTimer: ReturnType<typeof setTimeout> | undefined;
let pendingSince = 0;

/** Refresh writes that failed, reported in aggregate at teardown. （失敗した更新書き込み。終了時にまとめて報告する） */
// 【注意: 実装との差異】このコメントが説明する失敗カウンター変数はこのファイルに存在しない
// （削除された変数のコメントだけが残っていると思われる）。flushRefresh の空の else 節も同じ名残。

/**
 * Fields fixed for the life of the entry.
 *
 * `startedAt` feeds the peer listing's age column and `procStart` is the
 * pid-reuse guard, so recomputing either on refresh would corrupt a fact rather
 * than update it.
 *
 * 日本語
 * エントリの存続期間中は固定のフィールド（を除いた、更新可能なフィールドの型）。
 *
 * `startedAt` はピア一覧の経過時間表示に使われ、`procStart` は pid 再利用の検出に使われる。
 * 更新時にどちらかを再計算すると、事実を更新するのではなく壊してしまう。
 */
type MutableEntryFields = Omit<
  SessionRegistryEntry,
  'pid' | 'procStart' | 'startedAt'
>;

/**
 * Queues work behind every earlier registry write.
 *
 * The temp path is derived from the pid alone, so two concurrent writes from
 * this process would truncate each other's file and race their renames. Ordering
 * matters as much as atomicity: refreshes are fire-and-forget, and an unordered
 * queue could publish a stale patch over a fresh one.
 *
 * 日本語
 * それまでのすべてのレジストリ書き込みの後ろに処理を並べる。
 *
 * 一時ファイルのパスは pid だけから作られるので、このプロセスから 2 つの書き込みが同時に
 * 走ると互いのファイルを切り詰め、rename も競合する。原子性と同じくらい順序も重要で、
 * 更新は待たずに投げっぱなし（fire-and-forget）なので、順序の無いキューだと新しいパッチの上に
 * 古いパッチを公開してしまう可能性がある。
 * 【補足】仕組み: writeChain（直前の処理の Promise）に `.then(work, work)` でつなぐ。
 * 成功・失敗どちらでも次の work を実行する。writeChain 側は結果を捨てた Promise にして、
 * 1 つの失敗が後続のチェーン全体を reject させないようにする。Java でいえば
 * 単一スレッドの ExecutorService にタスクを submit するのに近い。
 */
function enqueueWrite<T>(work: () => Promise<T>): Promise<T> {
  const next = writeChain.then(work, work);
  writeChain = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

// 【補足】一時ファイル（<pid>.json.<pid>.tmp）に書いてから rename で置き換える。
// rename は同一ファイルシステム内では原子的なので、読み手は旧版か新版の完全な JSON しか見ない。
// ディレクトリは 0o700、ファイルは 0o600（本人のみ読み書き可）で作る。失敗時は false を返す。
async function writeEntryToDisk(entry: SessionRegistryEntry): Promise<boolean> {
  const file = getSessionRegistryPath(entry.pid);
  const temp = `${file}.${process.pid}.tmp`;
  try {
    await fs.mkdir(getSessionRegistryDir(), { recursive: true, mode: 0o700 });
    await fs.writeFile(temp, JSON.stringify(entry), { mode: 0o600 });
    await fs.rename(temp, file);
    return true;
  } catch (error) {
    runLogger.debug(`[session-registry] Failed to write ${file}: ${error}`);
    await fs.unlink(temp).catch(() => {});
    return false;
  }
}

/**
 * Publishes (or replaces) this process's registry entry.
 *
 * Writes through a temp file so a concurrent reader never sees a partial JSON
 * document, and through {@link enqueueWrite} so a concurrent *writer* cannot
 * corrupt one. Failures are logged and swallowed: an unpublished session is
 * invisible to peers, which is degraded but not broken.
 *
 * The entry is only remembered as published once the write succeeds, so a bind
 * that failed leaves {@link refreshSessionRegistryEntry} inert.
 *
 * 日本語
 * このプロセスのレジストリエントリを公開（または置き換え）する。
 *
 * 一時ファイル経由で書くので、同時に読む側が中途半端な JSON を見ることはなく、
 * {@link enqueueWrite} 経由なので、同時に *書く* 側が壊すこともない。失敗はログに残して
 * 握りつぶす。公開されていないセッションはピアから見えないだけで、機能低下ではあっても故障ではない。
 *
 * 書き込みが成功して初めて「公開済み」として記憶するので、bind に失敗した場合は
 * {@link refreshSessionRegistryEntry} は何もしない。
 */
export async function writeSessionRegistryEntry(
  entry: SessionRegistryEntry,
): Promise<boolean> {
  const ok = await enqueueWrite(() => writeEntryToDisk(entry));
  if (ok) publishedEntry = entry;
  return ok;
}

/**
 * Applies a patch, re-asserting the fields that must not move.
 *
 * The parameter type already forbids them, but this is the only place the
 * invariant is enforceable at runtime, and a caller reaching it through a cast
 * would otherwise corrupt a peer's age column or the pid-reuse guard rather
 * than merely publishing something stale.
 *
 * 日本語
 * パッチを適用し、動いてはならないフィールドを改めて元の値で上書きする。
 *
 * 引数の型ですでに禁止しているが、実行時にこの不変条件を強制できるのはここだけ。
 * キャスト経由でここに来た呼び出し側がいると、古い情報を公開するだけでは済まず、
 * ピアの経過時間表示や pid 再利用検出を壊してしまう。
 * 【補足】TypeScript の型は実行時に消えるので、`as` キャストで型チェックをすり抜けられる。
 * そのための実行時の保険。
 */
function mergePatch(
  base: SessionRegistryEntry,
  patch: Partial<SessionRegistryEntry>,
): SessionRegistryEntry {
  return {
    ...base,
    ...patch,
    pid: base.pid,
    procStart: base.procStart,
    startedAt: base.startedAt,
  };
}

// 【補足】保留中の更新（タイマーとパッチ）を破棄する。
function cancelPendingRefresh(): void {
  if (coalesceTimer) clearTimeout(coalesceTimer);
  coalesceTimer = undefined;
  pendingPatch = undefined;
  pendingSince = 0;
}

// 【補足】まとめ待ちタイマーが発火したときに呼ばれ、保留パッチを実際に書き込みキューへ投入する。
// `void enqueueWrite(...)` の void は「Promise を待たないことを意図している」ことを示す慣用句
// （未処理 Promise の lint 警告を抑える）。
function flushRefresh(): void {
  const patch = pendingPatch;
  cancelPendingRefresh();
  if (!patch || !publishedEntry) return;

  const merged = mergePatch(publishedEntry, patch);
  void enqueueWrite(async () => {
    // Teardown may have run while this sat in the queue. Writing now would
    // resurrect a registry file for a session whose socket is already closed.
    // （キューで待っている間に終了処理が走った可能性がある。ここで書くと、ソケットが
    // すでに閉じたセッションのレジストリファイルを復活させてしまう）
    if (!publishedEntry) return;
    if (await writeEntryToDisk(merged)) {
      publishedEntry = merged;
    } else {
    }
  });
}

/**
 * Schedules the pending patch.
 *
 * A plain trailing debounce starves: while changes keep arriving inside the
 * window the write never happens, which is precisely the busy turn a peer most
 * wants to observe. Clamping the delay against {@link REFRESH_MAX_WAIT_MS}
 * bounds how long a pending change can be held back.
 *
 * 日本語
 * 保留中のパッチの書き込みを予約する。
 *
 * 単純な後方デバウンス（trailing debounce）は飢餓状態を起こす: 待ち時間内に変更が来続ける限り
 * 書き込みが永遠に行われず、それはまさにピアが一番見たい「忙しいターン」の最中である。
 * 遅延を {@link REFRESH_MAX_WAIT_MS} で抑えることで、変更を保留できる時間に上限を設ける。
 * 【補足】例: 100ms ごとに状態が変わり続けても、最初の変更から 2 秒経てば必ず書き込まれる。
 */
function scheduleRefresh(): void {
  const now = Date.now();
  if (pendingSince === 0) pendingSince = now;
  if (coalesceTimer) clearTimeout(coalesceTimer);

  const remaining = REFRESH_MAX_WAIT_MS - (now - pendingSince);
  coalesceTimer = setTimeout(
    flushRefresh,
    Math.max(0, Math.min(REFRESH_COALESCE_MS, remaining)),
  );
  // A pending refresh must never be the reason the process stays alive.
  // （保留中の更新がプロセスを生かし続ける理由になってはならない。unref() したタイマーは
  // Node.js のイベントループを終了させない）
  coalesceTimer.unref?.();
}

/**
 * Updates this session's published entry in place.
 *
 * Fire-and-forget: callers are event listeners and React effects, neither of
 * which can await. A no-op until something has been published, so a gated-off
 * session or a failed bind never touches the filesystem.
 *
 * 日本語
 * このセッションの公開済みエントリをその場で更新する。
 *
 * 投げっぱなし（fire-and-forget）。呼び出し元はイベントリスナーや React の effect で、
 * どちらも await できないため。何かが公開されるまでは何もしないので、機能が無効な
 * セッションや bind に失敗したセッションがファイルシステムに触れることはない。
 * 【補足】主な呼び出し元: cli/src/startup/crossSessionMessaging.ts（タイトル変更時に name を更新）、
 * cli/src/ui/hooks/useSessionRegistryStatus.ts（busy/idle などの status を更新）。
 */
export function refreshSessionRegistryEntry(
  patch: Partial<MutableEntryFields>,
): void {
  if (!publishedEntry) return;

  const combined = { ...pendingPatch, ...patch };
  const merged = mergePatch(publishedEntry, combined);
  // 【補足】JSON 文字列化して比較する簡易的な深い等価判定。変化が無ければ書き込まない。
  if (JSON.stringify(merged) === JSON.stringify(publishedEntry)) {
    // Nothing left to say — including when a queued change has since been
    // reverted, in which case the scheduled write is dropped rather than run.
    // （書くべきことが無い。保留中の変更がその後元に戻された場合も含み、その場合は
    // 予約済みの書き込みを実行せずに破棄する）
    cancelPendingRefresh();
    return;
  }

  pendingPatch = combined;
  scheduleRefresh();
}

/** Refresh writes that failed since startup. （起動以降に失敗した更新書き込み） */
// 【注意: 実装との差異】このコメントが説明する関数/変数は存在しない（削除された実装の名残と思われる）。

/**
 * Removes a registry entry. Safe to call when none exists.
 *
 * Cancels any pending refresh and forgets the published entry before the unlink
 * is queued, so neither a scheduled nor an already-queued write can re-create
 * the file behind it.
 *
 * 日本語
 * レジストリエントリを削除する。存在しなくても安全に呼べる。
 *
 * unlink をキューに入れる前に、保留中の更新を取り消し、公開済みエントリを忘れる。
 * そうすることで、予約済みの書き込みも、すでにキューに入った書き込み（flushRefresh 内で
 * publishedEntry を再確認する）も、削除後にファイルを再作成できない。
 * 【補足】cli/src/startup/crossSessionMessaging.ts の終了処理から呼ばれる。
 */
export async function removeSessionRegistryEntry(
  pid: number = process.pid,
): Promise<void> {
  if (publishedEntry?.pid === pid) {
    cancelPendingRefresh();
    publishedEntry = undefined;
  }
  await enqueueWrite(() =>
    fs.unlink(getSessionRegistryPath(pid)).catch(() => {}),
  );
}

/** @internal Test helper — clears publish state, pending work and counters. （テスト用ヘルパー: 公開状態・保留中の処理・カウンターをクリアする） */
// 【補足】モジュールレベルの状態はテスト間で持ち越されるため、各テストの前にこれでリセットする。
// 【注意: 実装との差異】「counters」とあるが、現在クリア対象のカウンター変数は存在しない。
export function _resetSessionRegistryStateForTest(): void {
  cancelPendingRefresh();
  publishedEntry = undefined;
  writeChain = Promise.resolve();
  knownPeerSnapshot = undefined;
  knownPeerRefresh = undefined;
}

// 【補足】以下の parse* 系関数は、ディスクから読んだ信頼できない値（型は unknown）を
// 検証し、期待する型に合わなければ undefined を返す。`unknown` は Java の Object に近いが、
// 型チェック（typeof など）で絞り込むまでプロパティにアクセスできない安全な型。
function saneEpochMs(value: unknown): number | undefined {
  return typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= MAX_SANE_EPOCH_MS
    ? value
    : undefined;
}

function parseKind(value: unknown): SessionKind | undefined {
  return typeof value === 'string' && SESSION_KINDS.includes(value)
    ? (value as SessionKind)
    : undefined;
}

function parseStatus(value: unknown): SessionStatus | undefined {
  return typeof value === 'string' && SESSION_STATUSES.includes(value)
    ? (value as SessionStatus)
    : undefined;
}

function parseFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

function parseString(value: unknown, maxLength = 512): string | undefined {
  return typeof value === 'string' && value.length > 0
    ? value.slice(0, maxLength)
    : undefined;
}

// 【補足】1 つのレジストリファイルを読み、フィールドごとに検証して SessionRegistryRow を作る。
// 手順:
//   1. stat で通常ファイルかつ 256KB 以下であることを確認（巨大ファイルによる DoS を防ぐ）。
//   2. JSON.parse し、オブジェクトでなければ null。
//   3. 各フィールドを parse* で検証。省略可能フィールドは有効なときだけ追加する
//      （`...(条件 && { key: value })` は条件が false なら何も展開しないイディオム）。
//   4. ソケットパスはローカル IPC パスでなければ空文字にする（不正な接続先を排除）。
// 読めない・壊れている場合は例外を投げず null を返す。
async function readRegistryFile(
  file: string,
  pid: number,
): Promise<SessionRegistryRow | null> {
  let raw: string;
  try {
    const stat = await fs.stat(file);
    if (!stat.isFile() || stat.size > MAX_REGISTRY_FILE_BYTES) return null;
    raw = await fs.readFile(file, 'utf8');
  } catch {
    return null;
  }

  let parsed: Record<string, unknown>;
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== 'object' || value === null) return null;
    parsed = value as Record<string, unknown>;
  } catch {
    return null;
  }

  const socketPath = parseString(parsed['messagingSocketPath']) ?? '';
  return {
    pid,
    file,
    procStart: saneEpochMs(parsed['procStart']) ?? 0,
    startedAt: saneEpochMs(parsed['startedAt']) ?? 0,
    cwd: parseString(parsed['cwd']) ?? '?',
    ...(parseString(parsed['sessionId'], 120) !== undefined && {
      sessionId: parseString(parsed['sessionId'], 120),
    }),
    ...(parseString(parsed['name'], 120) !== undefined && {
      name: parseString(parsed['name'], 120),
    }),
    ...(parseKind(parsed['kind']) !== undefined && {
      kind: parseKind(parsed['kind']),
    }),
    ...(parseStatus(parsed['status']) !== undefined && {
      status: parseStatus(parsed['status']),
    }),
    messagingSocketPath: isLocalIpcPath(socketPath) ? socketPath : '',
    peerProtocol: parseFiniteNumber(parsed['peerProtocol']) ?? 0,
  };
}

/**
 * Reads every well-formed registry entry.
 *
 * Files whose name is not exactly `<pid>.json` are deleted rather than parsed:
 * a name like `007.json` cannot have been written by us, and leaving it in place
 * would keep the directory growing.
 *
 * 日本語
 * 正しい形式のレジストリエントリをすべて読む。
 *
 * ファイル名がちょうど `<pid>.json` でないものは解析せずに削除する。`007.json` のような名前は
 * 自分たちが書いたものではあり得ず、残しておくとディレクトリが増え続けるため。
 * 【補足】全ファイルを Promise.all で並列に読む。生存確認はここでは行わない
 * （listLivePeerSessions が別途行う）。
 */
export async function readSessionRegistry(): Promise<SessionRegistryRow[]> {
  const dir = getSessionRegistryDir();
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch {
    return [];
  }

  const rows = await Promise.all(
    names
      .filter((name) => name.endsWith('.json'))
      .map(async (name) => {
        const file = path.join(dir, name);
        const stem = name.slice(0, -'.json'.length);
        const pid = Number.parseInt(stem, 10);
        if (!Number.isInteger(pid) || pid <= 0 || String(pid) !== stem) {
          await fs.unlink(file).catch(() => {});
          return null;
        }
        return readRegistryFile(file, pid);
      }),
  );

  return rows.filter((row): row is SessionRegistryRow => row !== null);
}

/** How long one registry snapshot may answer known-peer questions. （1 つのレジストリスナップショットで既知ピアの問い合わせに答えてよい期間） */
const KNOWN_PEER_TTL_MS = 1_000;

/**
 * How old a snapshot must be before a miss is allowed to re-read it.
 *
 * A miss holds the message for review, so a peer that registered just after
 * our last snapshot deserves a second look — but a flood of forged addresses
 * must not turn into a `readdir` per message. This caps it at four a second.
 *
 * 日本語
 * 見つからなかった（miss）ときに再読み込みを許可するまでに、スナップショットが経過して
 * いなければならない時間。
 *
 * miss になるとメッセージは確認待ちとして保留されるので、前回のスナップショット直後に登録した
 * ピアにはもう一度確認する価値がある。ただし偽造アドレスの洪水がメッセージごとの `readdir` に
 * 化けてはならない。これで再読み込みを最大で毎秒 4 回に抑える。
 */
const KNOWN_PEER_MISS_REFRESH_MS = 250;

// 【補足】既知ピアのソケットパス集合のキャッシュ。at は取得時刻。
let knownPeerSnapshot: { at: number; paths: Set<string> } | undefined;

/**
 * The registry read currently in flight, shared by every caller that needs one.
 *
 * Without it, a burst arriving inside one event-loop turn starts one `readdir`
 * per message before any of them has updated the snapshot.
 *
 * 日本語
 * 現在実行中のレジストリ読み込み。必要とするすべての呼び出し元で共有する。
 *
 * これが無いと、1 回のイベントループの間にまとめて届いたメッセージそれぞれが、どれもまだ
 * スナップショットを更新していないうちに `readdir` を 1 回ずつ開始してしまう。
 * 【補足】同時に来た要求を 1 つの Promise にまとめる「single-flight」パターン。
 */
let knownPeerRefresh: Promise<Set<string> | undefined> | undefined;

// 【補足】レジストリを読み直してスナップショットを更新する。実行中なら同じ Promise を返す。
// `(async () => { ... })()` は即時実行の async 関数（IIFE）で、Promise を得るための書き方。
// finally で、自分が最新の実行中 Promise である場合だけ knownPeerRefresh をクリアする。
function refreshKnownPeers(): Promise<Set<string> | undefined> {
  if (knownPeerRefresh) return knownPeerRefresh;
  const refresh = (async () => {
    const at = Date.now();
    try {
      const rows = await readSessionRegistry();
      const paths = new Set(rows.map((row) => row.messagingSocketPath));
      knownPeerSnapshot = { at, paths };
      return paths;
    } catch {
      // Fail closed, and without caching: a directory we could not read this
      // once should not go on answering for the rest of the window.
      // （安全側に倒し（fail closed）、キャッシュもしない。今回読めなかったディレクトリの結果で
      // 有効期間の残りずっと答え続けるべきではない）
      return undefined;
    }
  })().finally(() => {
    if (knownPeerRefresh === refresh) knownPeerRefresh = undefined;
  });
  knownPeerRefresh = refresh;
  return refresh;
}

/**
 * Whether a claimed reply address names a session in the local registry.
 *
 * The weakest useful check, and offered as exactly that. We have no
 * kernel-verified sender identity (no `SO_PEERCRED` binding in Node), so this
 * only distinguishes "a peer this machine has a record of" from "a string
 * someone supplied" — and a registry entry is itself written by an ordinary
 * process of this user, so it is evidence about mistakes, not about adversaries.
 *
 * Answered from a snapshot with a bounded lifetime. Every inbound message asks
 * this question, including one that is about to be refused, so a `readdir` per
 * message would let a peer whose traffic we reject amplify into filesystem load.
 * A miss may re-read once the snapshot is {@link KNOWN_PEER_MISS_REFRESH_MS} old,
 * because the inbound gate holds an unregistered sender for review.
 *
 * 日本語
 * 自称の返信先アドレスが、ローカルのレジストリにあるセッションを指しているか。
 *
 * 役に立つ中では最も弱いチェックであり、そのつもりで提供している。カーネルが検証した送信者の
 * 識別情報は無い（Node には `SO_PEERCRED` のバインディングが無い）ので、これは「このマシンに
 * 記録のあるピア」と「誰かが渡した文字列」を区別するだけ。しかもレジストリのエントリ自体が
 * このユーザーの普通のプロセスによって書かれるので、これは攻撃者に対する証拠ではなく、
 * 間違いに対する証拠にすぎない。
 *
 * 有効期間付きのスナップショットから答える。受信メッセージのすべて（拒否される予定のものも含む）
 * がこの問い合わせをするので、メッセージごとに `readdir` すると、拒否しているピアの通信が
 * ファイルシステム負荷に増幅されてしまう。miss の場合は、スナップショットが
 * {@link KNOWN_PEER_MISS_REFRESH_MS} 経過していれば再読み込みしてよい。受信ゲートは未登録の
 * 送信者を確認待ちとして保留するため。
 * 【補足】判定の流れ:
 *   1. `uds:` 形式でなければ false。
 *   2. スナップショットが 1 秒以内なら: 含まれていれば true。250ms 未満なら miss でも false。
 *   3. それ以外は読み直して判定（読めなければ false）。
 * 呼び出し元は uds-server.ts の受信処理。
 */
export async function isKnownPeerAddress(address: string): Promise<boolean> {
  if (!address.startsWith(UDS_ADDRESS_PREFIX)) return false;
  const target = parsePeerAddress(address).target;
  if (!target) return false;

  const snapshot = knownPeerSnapshot;
  const age = snapshot === undefined ? Infinity : Date.now() - snapshot.at;
  if (snapshot !== undefined && age <= KNOWN_PEER_TTL_MS) {
    if (snapshot.paths.has(target)) return true;
    if (age < KNOWN_PEER_MISS_REFRESH_MS) return false;
  }

  const paths = await refreshKnownPeers();
  return paths?.has(target) ?? false;
}

/**
 * Connects to a socket to decide whether anyone is listening.
 *
 * `EBUSY` counts as alive: the peer is listening but its accept backlog is full,
 * which is a transient busy signal rather than a dead session.
 *
 * 日本語
 * ソケットに接続して、待ち受けている相手がいるかを判定する。
 *
 * `EBUSY` は生存とみなす。ピアは待ち受けているが accept のバックログが満杯という状態で、
 * セッションが死んでいるのではなく一時的に忙しいことを示すため。
 * 【補足】コールバック型の net API を Promise でラップしている。connect/error/timeout の
 * どれが先に起きても 1 回だけ resolve するよう、settled フラグで二重解決を防ぐ。
 * 接続できたらすぐ destroy するので、相手にメッセージは送らない。
 */
export function probeSocket(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    if (!isLocalIpcPath(socketPath)) {
      resolve(false);
      return;
    }
    const socket = net.connect({ path: socketPath });
    let settled = false;
    const finish = (alive: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(alive);
    };
    socket.on('connect', () => finish(true));
    socket.on('error', (error) =>
      finish((error as NodeJS.ErrnoException)?.code === 'EBUSY'),
    );
    socket.setTimeout(PROBE_TIMEOUT_MS, () => finish(false));
  });
}

/**
 * Enumerates reachable peers, excluding this session, and collects the registry
 * files of sessions that are both unreachable and dead.
 *
 * Self-exclusion is by pid alone, and deliberately takes no socket path. A
 * session only has a registry row once it has bound, and that row carries this
 * pid; a process that never bound has no row to exclude. Passing a path
 * additionally excluded whichever session that path belonged to — which, for a
 * child holding an inherited `ENV_MESSAGING_SOCKET`, was its own parent.
 *
 * 日本語
 * 自セッションを除いた到達可能なピアを列挙し、到達不能かつプロセスも死んでいるセッションの
 * レジストリファイルを掃除する。
 *
 * 自分の除外は pid だけで行い、あえてソケットパスは受け取らない。セッションがレジストリ行を
 * 持つのは bind した後だけで、その行にはこの pid が書かれている。bind しなかったプロセスには
 * 除外すべき行が無い。以前のようにパスも渡すと、そのパスの持ち主のセッションまで除外して
 * しまい、継承した `ENV_MESSAGING_SOCKET` を持つ子プロセスの場合、それは自分の親だった。
 * 【補足】処理の流れ:
 *   1. ソケットを持ち、自分以外の行に絞る。
 *   2. 全行のソケットへ並列に probeSocket。
 *   3. 応答した行を生存ピアとして返す（file プロパティは分割代入で取り除く）。
 *   4. 応答せず pid も死んでいる行のファイルは削除する。
 * peer-listing.ts の listAllPeers から呼ばれる。
 */
export async function listLivePeerSessions(): Promise<LivePeerSession[]> {
  const rows = (await readSessionRegistry()).filter(
    (row) => row.messagingSocketPath !== '' && row.pid !== process.pid,
  );

  const alive = await Promise.all(
    rows.map((row) => probeSocket(row.messagingSocketPath)),
  );

  const live: LivePeerSession[] = [];
  for (const [index, row] of rows.entries()) {
    const { file, ...session } = row;
    if (alive[index]) {
      live.push(session);
      continue;
    }
    // Only reap once the pid is gone too: an unreachable-but-live process may
    // simply be mid-restart of its listener.
    // （pid も消えてから初めて片付ける。到達できないが生きているプロセスは、単にリスナーを
    // 再起動している最中かもしれない）
    if (!isProcessAlive(row.pid)) {
      await fs.unlink(file).catch(() => {});
    }
  }
  return live;
}
