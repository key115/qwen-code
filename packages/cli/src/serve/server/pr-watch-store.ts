/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import * as path from 'node:path';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { isSameProcess } from '@qwen-code/qwen-code-core/utils/process-liveness.js';
import {
  isLocalIdentity,
  readPidfileNamespaceId,
  readPidfileProcessToken,
} from '../../commands/channel/pidfile.js';
import { withChannelPidfileLock } from '../../commands/channel/pidfile-lock.js';

// 【補足】このファイルの役割: PR ウォッチの永続化層（ストア）。PR ごとの「ウォッチファイル」
// （~/.qwen/serve/pr-watch/<sha256 先頭 40 桁>.json。前回の観測値・CI 発火済み head・保留遷移・配信済みキー）
// の型定義・検証・読み書き・削除と、ウォッチディレクトリの「所有者レコード」（owner.pid）による
// 所有権の取得・解放を担う。複数の daemon プロセスが同じホームを共有しても、観測・配信を行うのは
// 所有者 1 つだけになるようにする。
// 利用側: pr-watch-observation.ts（読み書き・所有権取得）、pr-watch-drain.ts（読み書き・削除・解放）、
// pr-watch-config.ts（PR_TRANSITION_TYPES）、session-pr-refresh.ts。
// セキュリティ面の要点: ディレクトリは 0700・ファイルは 0600、実効 UID と異なる所有者のファイルは拒否、
// シンボリックリンクや FIFO を辿らない、書き込みは一時ファイル + rename でアトミックに行う。
// 【補足】ここの関数は *Sync（同期 I/O）で、呼び出し側が PathMutexRegistry のロック内で使う前提。

// 【補足】遷移の種類: CI 失敗 / マージコンフリクト / head（最新コミット）変更 / 状態変更（merged・closed）。
// 文字列リテラルのユニオン型は Java の enum に近いが、実行時は単なる文字列。
export type PrTransitionType =
  | 'ci_failure'
  | 'merge_conflict'
  | 'head_change'
  | 'state_change';

// 【補足】配信先セッションのロールグループ。ロール未指定の紐付けは 'untyped' に分類される。
export type PrWatchRoleGroup = 'review' | 'verify' | 'fix' | 'untyped';

// 【補足】ウォッチ対象 PR の識別子（ホスト・owner/repo・PR 番号）。
export interface PrWatchIdentity {
  /**
   * API host, already normalised by the caller (design §1's `pullRequestKey`
   * strips `www.` and drops the port). See {@link prWatchFileKey}.
   *
   * 日本語
   * API ホスト。呼び出し側で正規化済み（design §1 の `pullRequestKey` が `www.` を除去しポートを落とす）。
   */
  host: string;
  /** `owner/repo`, without the host. （ホストを含まない `owner/repo`） */
  repo: string;
  number: number;
}

// 【補足】配信待ちの遷移 1 件。key は冪等キー、served は配信済みのロールグループ（ロール対応配信時）。
export interface PrWatchPendingEntry {
  type: PrTransitionType;
  key: string;
  summary: string;
  detectedAt: string;
  served?: PrWatchRoleGroup[];
  /**
   * The head a `head_change` was detected for. Delivery judges self-push
   * against this, not the file's current head, which a later observation may
   * have moved on. Absent on entries written before the field existed.
   *
   * 日本語
   * `head_change` が検出された時点の head。配信時の「自分の push か」の判定はファイルの現在の head ではなく
   * これに対して行う（現在の head は後の観測で先に進んでいる可能性がある）。このフィールドができる前に
   * 書かれたエントリには無い。
   */
  headSha?: string;
}

// 【補足】ウォッチファイルの中身（JSON にシリアライズされる）。
// lastBoundAt: 最後に紐付けが確認された時刻、observedAt: 最後の観測時刻、state/title/headSha/checks/mergeable: 観測値、
// ciFired: CI 失敗通知を発火済みの head、delivered: 配信済みキー、pending: 配信待ち遷移。
// 簡易一覧（slim listing）だけから書かれたファイルは state と observedAt しか持たないことがある。
export interface PrWatchState {
  pr: PrWatchIdentity;
  lastBoundAt?: string;
  observedAt?: string;
  state?: 'open' | 'merged' | 'closed';
  title?: string;
  headSha?: string;
  checks?: 'passing' | 'failing' | 'pending' | 'none';
  mergeable?: 'mergeable' | 'conflicting';
  ciFired?: string[];
  delivered?: string[];
  pending?: PrWatchPendingEntry[];
}

// 【補足】ファイル肥大化を防ぐ各配列の上限件数（超えたら古いものから捨てる。検証時は超過をエラー扱い）。
export const PR_WATCH_CI_FIRED_CAP = 16;
export const PR_WATCH_DELIVERED_CAP = 64;
export const PR_WATCH_PENDING_CAP = 16;

/**
 * The closed transition vocabulary. Exported so the operator setting's
 * validation and the persisted-entry check cannot drift apart.
 *
 * 日本語
 * 閉じた（追加されない）遷移の語彙。オペレーター設定の検証と、永続化されたエントリのチェックが
 * ずれないように export している。
 * 【補足】TEMP_FILE_PATTERN は書き込み途中でクラッシュした一時ファイル（`.<40桁hex>.json.<UUID>.tmp`）の名前パターン。
 */
export const PR_TRANSITION_TYPES: ReadonlySet<PrTransitionType> =
  new Set<PrTransitionType>([
    'ci_failure',
    'merge_conflict',
    'head_change',
    'state_change',
  ]);
const ROLE_GROUPS = new Set<PrWatchRoleGroup>([
  'review',
  'verify',
  'fix',
  'untyped',
]);
const TEMP_FILE_PATTERN = /^\.[0-9a-f]{40}\.json\.[0-9a-f-]+\.tmp$/;

// 【補足】既定のウォッチディレクトリ: <グローバル Qwen ディレクトリ（通常 ~/.qwen）>/serve/pr-watch。
export function defaultPrWatchDir(): string {
  return path.join(Storage.getGlobalQwenDir(), 'serve', 'pr-watch');
}

/**
 * Lowercased `host/owner/repo#number` file key. This only lowercases: the
 * caller must pass a host already normalised by `pullRequestKey` (design §1),
 * or `www.github.com` and `github.com` would split one PR across two files —
 * two baselines and a double delivery.
 *
 * 日本語
 * 小文字化した `host/owner/repo#number` 形式のファイルキー。ここでは小文字化しかしない: 呼び出し側は
 * `pullRequestKey`（design §1）で正規化済みのホストを渡さなければならない。さもないと
 * `www.github.com` と `github.com` で 1 つの PR が 2 つのファイルに分かれ、ベースラインが 2 つになり、
 * 二重配信が起きる。
 */
export function prWatchFileKey(identity: PrWatchIdentity): string {
  return `${identity.host}/${identity.repo}#${identity.number}`.toLowerCase();
}

// 【補足】ウォッチファイルのパス。ファイルキーの SHA-256 先頭 40 桁をファイル名にする
// （リポジトリ名などに含まれうる記号をファイル名に使わず、長さも固定するため）。
export function prWatchFilePath(
  watchDir: string,
  identity: PrWatchIdentity,
): string {
  const digest = createHash('sha256')
    .update(prWatchFileKey(identity))
    .digest('hex')
    .slice(0, 40);
  return path.join(watchDir, `${digest}.json`);
}

export function prWatchOwnerPath(watchDir: string): string {
  return path.join(watchDir, 'owner.pid');
}

// 【補足】以下は JSON から読んだ unknown 値を検証する型ガード群。`value is T` を返す関数は、
// true のとき呼び出し側で value の型を T に絞り込む（Java の instanceof パターンマッチに近い効果）。
function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isTimestamp(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    !Number.isNaN(Date.parse(value))
  );
}

function isStringArray(value: unknown, cap: number): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= cap &&
    value.every((entry) => isNonEmptyString(entry))
  );
}

function isIdentity(value: unknown): value is PrWatchIdentity {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const identity = value as Partial<PrWatchIdentity>;
  return (
    isNonEmptyString(identity.host) &&
    isNonEmptyString(identity.repo) &&
    typeof identity.number === 'number' &&
    Number.isSafeInteger(identity.number) &&
    identity.number > 0
  );
}

function sameIdentity(a: PrWatchIdentity, b: PrWatchIdentity): boolean {
  return (
    a.host.toLowerCase() === b.host.toLowerCase() &&
    a.repo.toLowerCase() === b.repo.toLowerCase() &&
    a.number === b.number
  );
}

function parsePendingEntry(value: unknown): PrWatchPendingEntry | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  const entry = value as Partial<PrWatchPendingEntry>;
  if (
    !isNonEmptyString(entry.type) ||
    !PR_TRANSITION_TYPES.has(entry.type as PrTransitionType) ||
    !isNonEmptyString(entry.key) ||
    typeof entry.summary !== 'string' ||
    !isTimestamp(entry.detectedAt)
  ) {
    return null;
  }
  if (entry.served !== undefined) {
    if (
      !Array.isArray(entry.served) ||
      entry.served.length > ROLE_GROUPS.size ||
      !entry.served.every((group) => ROLE_GROUPS.has(group)) ||
      new Set(entry.served).size !== entry.served.length
    ) {
      return null;
    }
  }
  if (entry.headSha !== undefined && !isNonEmptyString(entry.headSha)) {
    return null;
  }
  return {
    type: entry.type as PrTransitionType,
    key: entry.key,
    summary: entry.summary,
    detectedAt: entry.detectedAt,
    ...(entry.served !== undefined ? { served: [...entry.served] } : {}),
    ...(entry.headSha !== undefined ? { headSha: entry.headSha } : {}),
  };
}

// 【補足】ウォッチファイルの JSON 値を厳密に検証して PrWatchState に変換する。不正なら null。
// expected を渡すと、ファイル内の pr がその識別子と一致しない場合も null（ハッシュ衝突や取り違えへの防御）。
// 未知のフィールドは捨て、既知のフィールドだけをコピーした新しいオブジェクトを返す。
// writePrWatchStateSync() も書き込み前にこれを通して、不正な状態を書かないようにしている。
export function parsePrWatchState(
  value: unknown,
  expected?: PrWatchIdentity,
): PrWatchState | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  const state = value as Partial<PrWatchState>;
  if (!isIdentity(state.pr)) return null;
  if (expected && !sameIdentity(state.pr, expected)) return null;
  if (state.lastBoundAt !== undefined && !isTimestamp(state.lastBoundAt)) {
    return null;
  }
  if (state.observedAt !== undefined && !isTimestamp(state.observedAt)) {
    return null;
  }
  if (
    state.state !== undefined &&
    state.state !== 'open' &&
    state.state !== 'merged' &&
    state.state !== 'closed'
  ) {
    return null;
  }
  if (state.title !== undefined && typeof state.title !== 'string') return null;
  if (state.headSha !== undefined && !isNonEmptyString(state.headSha)) {
    return null;
  }
  if (
    state.checks !== undefined &&
    state.checks !== 'passing' &&
    state.checks !== 'failing' &&
    state.checks !== 'pending' &&
    state.checks !== 'none'
  ) {
    return null;
  }
  if (
    state.mergeable !== undefined &&
    state.mergeable !== 'mergeable' &&
    state.mergeable !== 'conflicting'
  ) {
    return null;
  }
  if (
    state.ciFired !== undefined &&
    !isStringArray(state.ciFired, PR_WATCH_CI_FIRED_CAP)
  ) {
    return null;
  }
  if (
    state.delivered !== undefined &&
    !isStringArray(state.delivered, PR_WATCH_DELIVERED_CAP)
  ) {
    return null;
  }
  let pending: PrWatchPendingEntry[] | undefined;
  if (state.pending !== undefined) {
    if (
      !Array.isArray(state.pending) ||
      state.pending.length > PR_WATCH_PENDING_CAP
    ) {
      return null;
    }
    pending = [];
    for (const raw of state.pending) {
      const entry = parsePendingEntry(raw);
      if (!entry) return null;
      pending.push(entry);
    }
  }
  return {
    pr: {
      host: state.pr.host,
      repo: state.pr.repo,
      number: state.pr.number,
    },
    ...(state.lastBoundAt !== undefined
      ? { lastBoundAt: state.lastBoundAt }
      : {}),
    ...(state.observedAt !== undefined ? { observedAt: state.observedAt } : {}),
    ...(state.state !== undefined ? { state: state.state } : {}),
    ...(state.title !== undefined ? { title: state.title } : {}),
    ...(state.headSha !== undefined ? { headSha: state.headSha } : {}),
    ...(state.checks !== undefined ? { checks: state.checks } : {}),
    ...(state.mergeable !== undefined ? { mergeable: state.mergeable } : {}),
    ...(state.ciFired !== undefined ? { ciFired: [...state.ciFired] } : {}),
    ...(state.delivered !== undefined
      ? { delivered: [...state.delivered] }
      : {}),
    ...(pending !== undefined ? { pending } : {}),
  };
}

// 【補足】読み取り結果: absent（ファイル無し）、invalid（壊れている → 黙って初期化してよい）、
// state（正常）、error（それ以外の I/O エラー等 → そのティックはスキップ＝フェイルクローズ）。
export type PrWatchReadResult =
  | { kind: 'absent' }
  | { kind: 'invalid'; filePath: string }
  | { kind: 'state'; filePath: string; state: PrWatchState }
  | { kind: 'error'; filePath: string; error: unknown };

// 【補足】実効 UID。Windows では process.geteuid が無いので undefined（UID チェックを行わない）。
function effectiveUid(): number | undefined {
  return process.geteuid?.();
}

function uidMismatchError(
  filePath: string,
  owner: number,
): NodeJS.ErrnoException {
  const uid = effectiveUid();
  return Object.assign(
    new Error(
      `PR watch file ${filePath} is owned by uid ${owner}, not the effective uid ${uid}; skipping it.`,
    ),
    { code: 'EUID_MISMATCH' },
  );
}

/**
 * Read one PR's watch file. The caller holds the PR's PathMutexRegistry lock;
 * this function takes no lock of its own. Absent and invalid content initialise
 * silently; any other read error fails closed so the caller skips the tick.
 *
 * 日本語
 * 1 つの PR のウォッチファイルを読む。呼び出し側がその PR の PathMutexRegistry ロックを保持していること。
 * この関数自身はロックを取らない。ファイル無しと不正な内容は黙って初期化扱いにし、それ以外の
 * 読み取りエラーはフェイルクローズにして、呼び出し側がそのティックをスキップするようにする。
 * 【補足】lstat（リンクを辿らない stat）で、所有者 UID が自分と一致し、通常ファイルであることを確認してから読む。
 */
export function readPrWatchStateSync(
  watchDir: string,
  identity: PrWatchIdentity,
): PrWatchReadResult {
  const filePath = prWatchFilePath(watchDir, identity);
  let stats;
  try {
    stats = lstatSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { kind: 'absent' };
    }
    return { kind: 'error', filePath, error };
  }
  const uid = effectiveUid();
  if (uid !== undefined && stats.uid !== uid) {
    return {
      kind: 'error',
      filePath,
      error: uidMismatchError(filePath, stats.uid),
    };
  }
  if (!stats.isFile()) {
    return {
      kind: 'error',
      filePath,
      error: Object.assign(
        new Error(`PR watch path ${filePath} is not a regular file.`),
        { code: 'ENOTREG' },
      ),
    };
  }
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf-8');
  } catch (error) {
    return { kind: 'error', filePath, error };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { kind: 'invalid', filePath };
  }
  const state = parsePrWatchState(parsed, identity);
  if (!state) return { kind: 'invalid', filePath };
  return { kind: 'state', filePath, state };
}

// 【補足】ウォッチディレクトリを（無ければ 0700 で）作る。既存ならディレクトリであり自分の UID 所有であることを確認する。
function ensureWatchDir(watchDir: string): void {
  if (!existsSync(watchDir)) {
    mkdirSync(watchDir, { recursive: true, mode: 0o700 });
    return;
  }
  const stats = lstatSync(watchDir);
  if (!stats.isDirectory()) {
    throw Object.assign(
      new Error(`PR watch directory ${watchDir} is not a directory.`),
      { code: 'ENOTDIR' },
    );
  }
  const uid = effectiveUid();
  if (uid !== undefined && stats.uid !== uid) {
    throw uidMismatchError(watchDir, stats.uid);
  }
}

/**
 * Replace one PR's watch file with a temp file beside the target renamed over
 * it. The caller holds the PR's lock and must already have read the file in
 * this lock hold; a target owned by another uid is refused, never written in
 * place.
 *
 * 日本語
 * 対象の隣に一時ファイルを作り、それを rename で上書きすることで、PR のウォッチファイルを置き換える。
 * 呼び出し側はその PR のロックを保持し、同じロック保持中に既にファイルを読んでいなければならない。
 * 別 UID 所有の対象は拒否し、決してその場で書き込まない。
 *
 * 【補足】アトミック書き込みの手順:
 *   1. parsePrWatchState() で検証（不正なら例外）。
 *   2. 一時ファイルを O_EXCL（既存なら失敗）・0600 で作成し、全バイトを書き込む（短い書き込みはループ）。
 *   3. fsync でディスクに確実に書き出してから close。
 *   4. rename で本ファイルに置き換える（同一ディレクトリ内の rename は POSIX でアトミック）。
 *   失敗時は一時ファイルを閉じて削除し、例外を再 throw する。
 */
export function writePrWatchStateSync(
  watchDir: string,
  identity: PrWatchIdentity,
  state: PrWatchState,
): void {
  const validated = parsePrWatchState(state, identity);
  if (!validated) {
    throw new Error('Refusing to write an invalid PR watch state.');
  }
  ensureWatchDir(watchDir);
  const filePath = prWatchFilePath(watchDir, identity);
  if (existsSync(filePath)) {
    const stats = lstatSync(filePath);
    const uid = effectiveUid();
    if (uid !== undefined && stats.uid !== uid) {
      throw uidMismatchError(filePath, stats.uid);
    }
    if (!stats.isFile()) {
      throw Object.assign(
        new Error(`PR watch path ${filePath} is not a regular file.`),
        { code: 'ENOTREG' },
      );
    }
  }
  const tempPath = path.join(
    watchDir,
    `.${path.basename(filePath)}.${randomUUID()}.tmp`,
  );
  let fd: number | undefined;
  try {
    fd = openSync(
      tempPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
      0o600,
    );
    const data = Buffer.from(JSON.stringify(validated, null, 2), 'utf-8');
    let offset = 0;
    while (offset < data.length) {
      const written = writeSync(fd, data, offset, data.length - offset);
      if (written <= 0) {
        throw Object.assign(
          new Error(`Short write to PR watch temp file ${tempPath}.`),
          { code: 'EIO' },
        );
      }
      offset += written;
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tempPath, filePath);
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // The temp file is removed below.
        // 一時ファイルは下で削除する。
      }
    }
    try {
      unlinkSync(tempPath);
    } catch {
      // A failed write may never have created the temp file.
      // 失敗した書き込みでは、一時ファイルがそもそも作られていないこともある。
    }
    throw error;
  }
}

// 【補足】ウォッチファイルを削除する。無ければ false、削除したら true。UID 不一致・通常ファイル以外は例外。
// pr-watch-drain.ts で、紐付けが無くなった PR のファイル削除に使われる。
export function deletePrWatchStateSync(
  watchDir: string,
  identity: PrWatchIdentity,
): boolean {
  const filePath = prWatchFilePath(watchDir, identity);
  let stats;
  try {
    stats = lstatSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  const uid = effectiveUid();
  if (uid !== undefined && stats.uid !== uid) {
    throw uidMismatchError(filePath, stats.uid);
  }
  if (!stats.isFile()) {
    throw Object.assign(
      new Error(`PR watch path ${filePath} is not a regular file.`),
      { code: 'ENOTREG' },
    );
  }
  unlinkSync(filePath);
  return true;
}

/** Remove temp files left by a crash mid-write; called after a claim. （書き込み途中のクラッシュで残った一時ファイルを削除する。所有権取得後に呼ばれる） */
export function sweepPrWatchTempFilesSync(watchDir: string): number {
  let removed = 0;
  for (const entry of readdirSync(watchDir, { withFileTypes: true })) {
    if (!entry.isFile() || !TEMP_FILE_PATTERN.test(entry.name)) continue;
    try {
      unlinkSync(path.join(watchDir, entry.name));
      removed += 1;
    } catch {
      // Best-effort: a temp file may disappear between readdir and unlink.
      // ベストエフォート: readdir と unlink の間に一時ファイルが消えることもある。
    }
  }
  return removed;
}

// 【補足】所有者レコード（owner.pid の中身）。pid だけでは PID 再利用で別プロセスを指しうるため、
// procStart（プロセス開始を識別するトークン。boot ID を含む）と pidNs（PID 名前空間 ID）で
// 「同じマシン・同じ起動・同じプロセスか」を確かめる。チャネルの pidfile と同じ識別ルール。
export interface PrWatchOwnerRecord {
  pid: number;
  procStart?: string | null;
  pidNs?: number | null;
  startedAt: string;
}

// 【補足】現在のプロセスの所有者レコードを作る。
export function buildPrWatchOwnerRecord(): PrWatchOwnerRecord {
  return {
    pid: process.pid,
    procStart: readPidfileProcessToken(process.pid),
    pidNs: readPidfileNamespaceId(),
    startedAt: new Date().toISOString(),
  };
}

// 【補足】owner.pid の JSON 値を検証して所有者レコードに変換する。不正なら null。
function parseOwnerRecord(value: unknown): PrWatchOwnerRecord | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  const record = value as Partial<PrWatchOwnerRecord>;
  if (
    typeof record.pid !== 'number' ||
    !Number.isSafeInteger(record.pid) ||
    record.pid <= 0 ||
    !isTimestamp(record.startedAt)
  ) {
    return null;
  }
  if (
    record.procStart !== undefined &&
    record.procStart !== null &&
    typeof record.procStart !== 'string'
  ) {
    return null;
  }
  if (
    record.pidNs !== undefined &&
    record.pidNs !== null &&
    typeof record.pidNs !== 'number'
  ) {
    return null;
  }
  return {
    pid: record.pid,
    ...(record.procStart !== undefined ? { procStart: record.procStart } : {}),
    ...(record.pidNs !== undefined ? { pidNs: record.pidNs } : {}),
    startedAt: record.startedAt,
  };
}

/**
 * This process owns the record: ours, local, and still the same process. The
 * claim's `retained` branch and the shutdown release share this one predicate
 * so a future widening of the identity discriminator cannot land on only one
 * of them — which would let shutdown delete a record the claim refuses.
 *
 * 日本語
 * このプロセスがレコードを所有している: 自分の pid で、ローカル（同じマシン・起動・名前空間）で、
 * なおかつ同じプロセスである。所有権取得の `retained` 分岐とシャットダウン時の解放は、この 1 つの述語を
 * 共有する。これにより、将来識別条件を広げる変更が片方だけに入ることがない — 片方だけだと、
 * 取得側が拒否するレコードをシャットダウンが削除できてしまう。
 */
function isOwnedByThisProcess(record: PrWatchOwnerRecord): boolean {
  return (
    record.pid === process.pid &&
    isLocalIdentity(record) &&
    isSameProcess(record.pid, record.procStart)
  );
}

// 【補足】2 つの所有者レコードが完全に同一か（null と undefined は同一視）。解放時の取り違え防止に使う。
function sameOwnerRecord(
  a: PrWatchOwnerRecord,
  b: PrWatchOwnerRecord,
): boolean {
  return (
    a.pid === b.pid &&
    (a.procStart ?? null) === (b.procStart ?? null) &&
    (a.pidNs ?? null) === (b.pidNs ?? null) &&
    a.startedAt === b.startedAt
  );
}

type OwnerFileRead =
  | { kind: 'absent' }
  | { kind: 'content'; raw: string }
  | { kind: 'error'; reason: string };

/**
 * Read the owner record without following links or blocking on a FIFO. The
 * watch directory is private, but a same-uid session can still plant a special
 * file there; the claim runs on the refresh thread and must not hang.
 *
 * 日本語
 * リンクを辿らず、FIFO でブロックせずに所有者レコードを読む。ウォッチディレクトリは非公開だが、
 * 同じ UID のセッションならそこに特殊ファイルを仕込める。所有権の取得はリフレッシュのスレッドで
 * 実行されるので、ハングしてはならない。
 * 【補足】lstat で通常ファイルか確認 → O_NOFOLLOW | O_NONBLOCK で open → fstat で再確認、の二段構え
 * （lstat と open の間にファイルが差し替えられる TOCTOU 競合への対策）。
 */
function readOwnerFileGuardedSync(ownerPath: string): OwnerFileRead {
  let stats;
  try {
    stats = lstatSync(ownerPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { kind: 'absent' };
    }
    return {
      kind: 'error',
      reason: `cannot stat ${ownerPath}: ${String(error)}`,
    };
  }
  if (!stats.isFile()) {
    return { kind: 'error', reason: `${ownerPath} is not a regular file` };
  }
  let fd: number;
  try {
    fd = openSync(
      ownerPath,
      constants.O_RDONLY |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0),
    );
  } catch (error) {
    return {
      kind: 'error',
      reason: `cannot open ${ownerPath}: ${String(error)}`,
    };
  }
  try {
    if (!fstatSync(fd).isFile()) {
      return { kind: 'error', reason: `${ownerPath} is not a regular file` };
    }
    return { kind: 'content', raw: readFileSync(fd, 'utf-8') };
  } catch (error) {
    return {
      kind: 'error',
      reason: `cannot read ${ownerPath}: ${String(error)}`,
    };
  } finally {
    closeSync(fd);
  }
}

// 【補足】所有権取得の結果: claimed（新たに取得）、retained（既に自分が所有）、blocked（取得できない。理由付き）。
export type PrWatchClaimResult =
  | { kind: 'claimed'; record: PrWatchOwnerRecord }
  | { kind: 'retained'; record: PrWatchOwnerRecord }
  | { kind: 'blocked'; reason: string };

function defaultLog(message: string): void {
  process.stderr.write(`[pr-watch] ${message}\n`);
}

// 【補足】ウォッチディレクトリとその直下の全エントリが自分の実効 UID 所有であることを確認する。
// 他ユーザーが置いたファイルがあれば所有権取得を拒否する（他人のファイルを読み書きしないため）。
function checkDirectoryOwnership(
  watchDir: string,
): { ok: true } | { ok: false; reason: string } {
  let stats;
  try {
    stats = lstatSync(watchDir);
  } catch (error) {
    return { ok: false, reason: `cannot stat ${watchDir}: ${String(error)}` };
  }
  if (!stats.isDirectory()) {
    return { ok: false, reason: `${watchDir} is not a directory` };
  }
  const uid = effectiveUid();
  if (uid !== undefined && stats.uid !== uid) {
    return {
      ok: false,
      reason: `${watchDir} is owned by uid ${stats.uid}, not effective uid ${uid}`,
    };
  }
  let entries;
  try {
    entries = readdirSync(watchDir, { withFileTypes: true });
  } catch (error) {
    return { ok: false, reason: `cannot list ${watchDir}: ${String(error)}` };
  }
  for (const entry of entries) {
    const entryPath = path.join(watchDir, entry.name);
    let entryStats;
    try {
      entryStats = lstatSync(entryPath);
    } catch (error) {
      return {
        ok: false,
        reason: `cannot stat ${entryPath}: ${String(error)}`,
      };
    }
    if (uid !== undefined && entryStats.uid !== uid) {
      return {
        ok: false,
        reason: `${entryPath} is owned by uid ${entryStats.uid}, not effective uid ${uid}`,
      };
    }
  }
  return { ok: true };
}

/**
 * Claim the watch directory's owner record, following the channel pidfile's
 * identity rules at a caller-chosen path. A provably dead local record is
 * swept; a record this machine cannot verify blocks the claim and is named on
 * every attempt. Every blocked outcome is logged through `log`, so a daemon
 * that does not hold the record never silently skips PR watch. The caller runs
 * this only when its effective event set is non-empty and its refresh timer
 * runs.
 *
 * 日本語
 * ウォッチディレクトリの所有者レコードを取得する。チャネルの pidfile の識別ルールを、呼び出し側が
 * 選んだパスに適用する。確実に死んでいるローカルのレコードは掃除する。このマシンで検証できない
 * レコードは取得を阻み、試行のたびにそのファイル名を示す。阻まれた結果はすべて `log` に出すので、
 * レコードを持たない daemon が黙って PR ウォッチを飛ばすことはない。呼び出し側は、実効イベント集合が
 * 空でなく、リフレッシュタイマーが動いているときにだけこれを実行する。
 *
 * 【補足】attemptPrWatchClaimSync の手順:
 *   1. ディレクトリを 0700 で作成し、所有 UID を確認、パーミッションが緩ければ 0700 に直す（Windows 以外）。
 *   2. pidfile ロック（withChannelPidfileLock）内で owner.pid を安全に読む。
 *   3. 既存レコードが他マシン/他起動のもの → blocked（手動削除を促す）。
 *      生きているプロセスのもの → 自分なら retained、他人なら blocked。
 *      死んでいる/壊れている → 古いレコード（stale）として置き換え対象。
 *   4. 新しいレコードを作り、古いものを削除して 'wx'（排他作成）・0600 で書き込む。
 *   5. 残っている一時ファイルを掃除し、claimed を返す。
 * 観測ティックとドレインティックのそれぞれが毎回呼ぶ（2 回目以降は通常 retained）。
 */
export function claimPrWatchOwnershipSync(
  watchDir: string,
  log: (message: string) => void = defaultLog,
): PrWatchClaimResult {
  const result = attemptPrWatchClaimSync(watchDir, log);
  if (result.kind === 'blocked') {
    log(`not claiming PR watch: ${result.reason}`);
  }
  return result;
}

function attemptPrWatchClaimSync(
  watchDir: string,
  log: (message: string) => void,
): PrWatchClaimResult {
  try {
    mkdirSync(watchDir, { recursive: true, mode: 0o700 });
  } catch (error) {
    return {
      kind: 'blocked',
      reason: `cannot create ${watchDir}: ${String(error)}`,
    };
  }
  const ownership = checkDirectoryOwnership(watchDir);
  if (!ownership.ok) {
    return { kind: 'blocked', reason: ownership.reason };
  }
  if (process.platform !== 'win32') {
    try {
      const mode = lstatSync(watchDir).mode & 0o777;
      if ((mode & 0o077) !== 0) chmodSync(watchDir, 0o700);
    } catch (error) {
      return {
        kind: 'blocked',
        reason: `cannot secure ${watchDir}: ${String(error)}`,
      };
    }
  }
  const ownerPath = prWatchOwnerPath(watchDir);
  try {
    return withChannelPidfileLock(
      ownerPath,
      () => {
        let existing: PrWatchOwnerRecord | null = null;
        let staleRecord = false;
        const ownerFile = readOwnerFileGuardedSync(ownerPath);
        if (ownerFile.kind === 'error') {
          return { kind: 'blocked', reason: ownerFile.reason };
        }
        if (ownerFile.kind === 'content') {
          try {
            existing = parseOwnerRecord(JSON.parse(ownerFile.raw));
          } catch {
            existing = null;
          }
          if (existing && !isLocalIdentity(existing)) {
            return {
              kind: 'blocked',
              reason: `${ownerPath} holds a record this machine cannot verify, written before a reboot or by another machine or PID namespace sharing this home. Confirm no PR watch owner is running, then delete that file to claim again.`,
            };
          }
          if (existing && isSameProcess(existing.pid, existing.procStart)) {
            if (isOwnedByThisProcess(existing)) {
              return { kind: 'retained', record: existing };
            }
            return {
              kind: 'blocked',
              reason: `${ownerPath} is held by live pid ${existing.pid}`,
            };
          }
          // A dead or invalid local record is transient. Build the replacement
          // before sweeping it so a token-read failure leaves the old record in
          // place for the next attempt.
          // 死んだ、または不正なローカルのレコードは一時的なもの。掃除する前に置き換え用のレコードを作っておき、
          // トークンの読み取りに失敗したら古いレコードを次の試行のために残しておく。
          staleRecord = true;
        }
        let record: PrWatchOwnerRecord;
        try {
          record = buildPrWatchOwnerRecord();
        } catch (error) {
          return {
            kind: 'blocked',
            reason: `cannot build owner record: ${String(error)}`,
          };
        }
        if (staleRecord) {
          try {
            unlinkSync(ownerPath);
          } catch (error) {
            return {
              kind: 'blocked',
              reason: `cannot sweep stale ${ownerPath}: ${String(error)}`,
            };
          }
        }
        try {
          writeFileSync(ownerPath, JSON.stringify(record, null, 2), {
            encoding: 'utf-8',
            flag: 'wx',
            mode: 0o600,
          });
        } catch (error) {
          return {
            kind: 'blocked',
            reason: `cannot create ${ownerPath}: ${String(error)}`,
          };
        }
        try {
          sweepPrWatchTempFilesSync(watchDir);
        } catch (error) {
          // The claim already succeeded; a failed sweep must not report it as
          // blocked and leave the live owner record looking like a failure.
          // 取得自体は既に成功している。掃除の失敗で blocked と報告し、生きている所有者レコードを
          // 失敗のように見せてはならない。
          log(`claimed PR watch but temp sweep failed: ${String(error)}`);
        }
        return { kind: 'claimed', record };
      },
      { dirMode: 0o700 },
    );
  } catch (error) {
    return {
      kind: 'blocked',
      reason: `cannot lock ${ownerPath}: ${String(error)}`,
    };
  }
}

/**
 * Why a shutdown release did or did not remove the owner record. `absent` is
 * the ordinary "this daemon never claimed" case and stays silent; the other
 * refusals are worth a line, because otherwise an operator cannot tell them
 * apart from a clean release.
 *
 * 日本語
 * シャットダウン時の解放が所有者レコードを削除した、またはしなかった理由。`absent` は「この daemon は
 * 一度も取得しなかった」という通常のケースで、黙っておく。それ以外の拒否はログ 1 行に値する。
 * さもないとオペレーターは正常な解放と区別できない。
 * 【補足】foreign: 他プロセスの所有、unreadable: 読めない/壊れている、lock: ロック取得失敗または途中で入れ替わった。
 */
export type PrWatchReleaseOutcome =
  | 'released'
  | 'absent'
  | 'foreign'
  | 'unreadable'
  | 'lock';

/**
 * Release the owner record only when this process is the owner. Shutdown holds
 * no handle on the record a claim returned — the observation and the drain
 * each claim independently — so it reads the file and verifies identity by the
 * claim's own predicate. A daemon that never claimed, or whose record a
 * successor already replaced, removes nothing. The re-read inside the release
 * is still authoritative: this outer read only decides whether to try.
 *
 * 日本語
 * このプロセスが所有者であるときだけ所有者レコードを解放する。シャットダウンは、取得時に返された
 * レコードへのハンドルを持たない — 観測とドレインがそれぞれ独立に取得する — ので、ファイルを読み、
 * 取得時と同じ述語で識別を検証する。一度も取得しなかった daemon や、既に後継者がレコードを置き換えた
 * daemon は何も削除しない。解放内部での再読み込みが依然として権威を持つ: この外側の読み取りは
 * 試すかどうかを決めるだけ。
 * 【補足】pr-watch-drain.ts の stopPrWatch() から呼ばれる。
 */
export function releaseOwnedPrWatchSync(
  watchDir: string,
): PrWatchReleaseOutcome {
  if (!existsSync(watchDir)) return 'absent';
  const ownerFile = readOwnerFileGuardedSync(prWatchOwnerPath(watchDir));
  if (ownerFile.kind === 'absent') return 'absent';
  if (ownerFile.kind !== 'content') return 'unreadable';
  let current: PrWatchOwnerRecord | null;
  try {
    current = parseOwnerRecord(JSON.parse(ownerFile.raw));
  } catch {
    return 'unreadable';
  }
  if (!current) return 'unreadable';
  if (!isOwnedByThisProcess(current)) return 'foreign';
  return releasePrWatchOwnershipSync(watchDir, current) ? 'released' : 'lock';
}

/** Remove the owner record only when it is still the expected one. （所有者レコードが期待どおりのもののままであるときだけ削除する） */
// 【補足】pidfile ロック内で再読み込みし、sameOwnerRecord で一致を確かめてから unlink する（比較と削除の間の競合を防ぐ）。
export function releasePrWatchOwnershipSync(
  watchDir: string,
  expected: PrWatchOwnerRecord,
): boolean {
  // Stay missing when absent; if a concurrent removal slips past this check,
  // the lock helper still recreates the directory privately via dirMode.
  // 無いときは無いままにする。並行する削除がこのチェックをすり抜けても、ロックヘルパーが
  // dirMode により非公開（0700）でディレクトリを作り直す。
  if (!existsSync(watchDir)) return false;
  const ownerPath = prWatchOwnerPath(watchDir);
  try {
    return withChannelPidfileLock(
      ownerPath,
      () => {
        const ownerFile = readOwnerFileGuardedSync(ownerPath);
        if (ownerFile.kind !== 'content') return false;
        let current: PrWatchOwnerRecord | null;
        try {
          current = parseOwnerRecord(JSON.parse(ownerFile.raw));
        } catch {
          return false;
        }
        if (!current || !sameOwnerRecord(current, expected)) return false;
        try {
          unlinkSync(ownerPath);
          return true;
        } catch {
          return false;
        }
      },
      { dirMode: 0o700 },
    );
  } catch {
    return false;
  }
}
