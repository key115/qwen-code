/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 拡張機能（extension）のインストール状態と有効/無効設定を管理する「拡張ストア」。
// - 状態は storeDir（既定 ~/.qwen/extension-store）の state.json に世代番号（generation）付きで保存する。
// - インストール/更新/アンインストールはジャーナル（transactions/*.json）付きのトランザクションで行い、
//   クラッシュ後も次回のロック取得時に復旧（ロールバック）する。Windows のディレクトリロックにも対応。
// - 旧形式の extensions/extension-enablement.json を互換用の「投影（projection）」として書き出し、外部編集も取り込む。
// - 実行中のエージェントターンが拡張を読んでいる間は書き込みを拒否する（turn-readers.ts の読み取りリース）。
// 主な利用者: packages/core/src/extension/extensionManager.ts（ExtensionManager）、
// packages/cli/src/serve/routes/workspace-extensions-controller.ts、packages/cli/src/config/managed-compatibility.ts。
// 関連: override.ts（パスルール）、turn-readers.ts、../utils/atomicFileWrite.ts（アトミック書き込み）。

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import { promises as fsp } from 'node:fs';
import type { Dirent } from 'node:fs';
import * as path from 'node:path';
import {
  createExtensionTurnReader,
  assertNoExtensionTurnReaders,
  ExtensionStoreInUseError,
} from './turn-readers.js';
export {
  ExtensionStoreInUseError,
  supportsLocalExtensionTurnStore,
} from './turn-readers.js';
import lockfile from 'proper-lockfile';
import { AsyncLocalStorage } from 'node:async_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { Mutex } from 'async-mutex';
import { Storage } from '../config/storage.js';
import { atomicWriteJSON, renameWithRetry } from '../utils/atomicFileWrite.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { isNodeError } from '../utils/errors.js';
import { realPathWithin } from './gemini-converter.js';
import { Override, type AllExtensionsEnablementConfig } from './override.js';

const debugLogger = createDebugLogger('EXTENSION_STORE');

// 【補足】文字列リテラルのユニオン型（Java の enum に近いが、実体はただの文字列）。
// WorkspaceActivation の 'inherit' は「ワークスペース固有の指定なし＝デフォルトに従う」を明示的に記録する値。
export type ExtensionActivation = 'enabled' | 'disabled';
export type WorkspaceActivation = ExtensionActivation | 'inherit';

// 【補足】拡張 1 件ぶんのポリシー（state.json の extensions[id] に保存される）。
// - name: 拡張名（ストア内で大文字小文字を区別せず一意）。
// - artifactDirectory: extensionsDir 直下の実ディレクトリ名。未設定なら name と同じ（リネーム時に旧名を保持するため）。
// - artifactGeneration: そのアーティファクトを書き込んだストア世代。更新競合の検出に使う。
// - declarationOnly: 未インストールだが有効/無効の設定だけ先に宣言されているエントリ（後のインストールで採用される）。
// - preserveActivationOnNextInstall: 次回インストール時に既存の有効化設定を引き継ぐ印。
// - defaultActivation / workspaceOverrides: ユーザー全体のデフォルトと、ワークスペース（正規化パス）ごとの上書き。
// - skillWorkspaceOverrides: ワークスペース → スキル名 → 有効/無効。
// - legacyPathRules: 旧 extension-enablement.json から取り込んだパスルール文字列（例: "!/foo/*"）。
export interface ExtensionPolicy {
  name: string;
  artifactDirectory?: string;
  artifactGeneration?: number;
  declarationOnly?: true;
  preserveActivationOnNextInstall?: true;
  defaultActivation: ExtensionActivation;
  workspaceOverrides: Record<string, WorkspaceActivation>;
  skillWorkspaceOverrides?: Record<string, Record<string, boolean>>;
  legacyPathRules?: string[];
}

// 【補足】state.json の中身全体。generation は書き込みのたびに +1 される単調増加カウンタで、
// 楽観的な競合検出やトランザクション復旧の判定（どちらが新しいか）に使う。
// legacyProjectionHash は最後に書き出した extension-enablement.json の SHA-256。
// 外部（旧 CLI 等）が enablement ファイルを書き換えたかどうかをこのハッシュの不一致で検知する。
// legacyProjectionRemainder は、ストアにポリシーが無い拡張名についての旧ルール（インストール待ち）。
export interface ExtensionStoreSnapshot {
  version: 2;
  generation: number;
  legacyProjectionHash: string;
  legacyProjectionRemainder?: AllExtensionsEnablementConfig;
  extensions: Record<string, ExtensionPolicy>;
}

export interface ExtensionStoreBatchMutationOutcome {
  snapshot: ExtensionStoreSnapshot;
  updated: boolean;
}

// 【補足】拡張の識別子。id は 64 桁の 16 進（SHA-256 由来）、name は拡張名。assertIdentity() で検証される。
export interface ExtensionIdentity {
  id: string;
  name: string;
}

// 【補足】getActivation() の戻り値。default/workspace は設定値、effective は最終的に適用される状態、
// source はその判定根拠（どの設定が効いたか）を表す。
// 'cli_override' はこのファイル内では返さない。extensionManager.ts が CLI 引数による上書き時に effective/source を差し替えて設定する。
export interface ExtensionActivationResult {
  default: ExtensionActivation;
  workspace: WorkspaceActivation;
  effective: ExtensionActivation;
  source:
    | 'cli_override'
    | 'workspace_override'
    | 'legacy_path_rule'
    | 'default';
}

interface TurnDrainWait {
  deadline: number;
  signal: AbortSignal;
  checkOwnership?: () => void;
}

// 【補足】AsyncLocalStorage は Node.js の「非同期コンテキスト変数」。Java の ThreadLocal に相当するが、
// スレッドではなく async/await の呼び出しチェーン単位で値が引き継がれる。
// withExtensionTurnDrainWait() の run() 内から呼ばれた withWritableLock() だけがこの待機設定を参照できる。
const turnDrainWait = new AsyncLocalStorage<TurnDrainWait>();

/** Scope a caller's wait budget to mutations it owns. No setting or global queue is changed. （呼び出し元が所有する変更操作に限って待機予算を適用する。設定やグローバルなキューは一切変更しない。） */
// 【補足】実行中のエージェントターンが拡張を読み取り中（turn reader が存在）だと書き込みは
// ExtensionStoreInUseError で拒否される。この関数で包むと、その拒否を milliseconds（最大 300 秒）まで
// バックオフしながら再試行する（実際の再試行は withWritableLock() 内）。
// signal で中断でき、checkOwnership は再試行の都度呼ばれて操作の所有権が失われていないか確認する。
// 呼び出し元: packages/cli/src/serve/routes/workspace-extensions-controller.ts（waitForTurnDrainMs 指定時）。
export function withExtensionTurnDrainWait<T>(
  milliseconds: number,
  signal: AbortSignal,
  checkOwnership: (() => void) | undefined,
  run: () => Promise<T>,
): Promise<T> {
  if (
    !Number.isSafeInteger(milliseconds) ||
    milliseconds < 0 ||
    milliseconds > 300_000
  )
    throw new Error('Invalid extension turn drain budget');
  return turnDrainWait.run(
    { deadline: performance.now() + milliseconds, signal, checkOwnership },
    run,
  );
}

// 【補足】コンストラクタ引数。すべて省略可（? はオプショナルプロパティ）。省略時は
// ~/.qwen/extensions、~/.qwen/extension-store、extensions/extension-enablement.json を使う。テストで一時ディレクトリを渡す用途が主。
export interface ExtensionStoreOptions {
  extensionsDir?: string;
  storeDir?: string;
  enablementPath?: string;
}

// 【補足】判別可能なユニオン型（discriminated union）。status の値で他のプロパティの有無が決まる。
// 'empty' は「拡張が 1 つも無いと証明できた」場合のみ。不確かなら 'unknown' と理由を返す。
export type ExtensionStoreEmptiness =
  | { status: 'empty' }
  | { status: 'installed' | 'unknown'; reason: string };

// 【補足】staging: インストール/更新前に新しいアーティファクトを展開する作業場所、
// rollback: 入れ替え前の旧アーティファクトの退避先、transactions: ジャーナル（<uuid>.json）の置き場。
const STORE_TRANSACTION_DIRS = ['staging', 'rollback', 'transactions'];
const STORE_FILES = new Set(['state.json', 'state.previous.json', 'lock']);
// Temporary files left by atomicWriteJSON before publishing its target.
// atomicWriteJSON が対象ファイルを公開（rename）する前に残す一時ファイル名のパターン。
const JOURNAL_WRITE_LEFTOVER = /^[0-9a-f-]{36}\.json\.[0-9a-f]{12}\.tmp$/;
const STATE_WRITE_LEFTOVER = /^state(?:\.previous)?\.json\.[0-9a-f]{12}\.tmp$/;

// Hidden entries do not denote installed artifacts; they include read leases
// and filesystem metadata such as `.DS_Store`.
//
// 日本語
// 隠しエントリ（ドット始まり）はインストール済みアーティファクトを表さない。
// 読み取りリース（turn reader のソケット等）や `.DS_Store` のようなファイルシステムのメタデータが該当する。
function isStoreName(name: string): boolean {
  return !name.startsWith('.');
}

// 【補足】インストール時の初期有効化範囲。'user' = 全ワークスペースで有効、
// 'workspace' = デフォルト無効にして指定ワークスペースだけ有効。
export type InitialExtensionActivation =
  | { scope: 'user' }
  | { scope: 'workspace'; workspacePath: string };

// 【補足】commitArtifact() の入力。
// - destinationDirectory: extensionsDir 直下の配置先（直下の子でなければ拒否）。
// - stagingDirectory: storeDir/staging 直下に用意した新アーティファクト（install/update で必須、uninstall では不可）。
// - expectedArtifactGeneration: update 準備中に他の更新が割り込んでいないかの楽観ロック値。
export interface CommitExtensionArtifactInput {
  operation: 'install' | 'update' | 'uninstall';
  identity: ExtensionIdentity;
  destinationDirectory: string;
  stagingDirectory?: string;
  initialActivation?: InitialExtensionActivation;
  expectedArtifactGeneration?: number;
}

// 【補足】トランザクションジャーナル（storeDir/transactions/<transactionId>.json）。
// commitArtifact() が作業開始前に書き、各段階で phase を更新する。プロセスがクラッシュしても
// 次回のロック取得時に recoverTransactionsUnlocked() がこれを読み、未完了ならロールバックする（WAL に近い考え方）。
// phase: 'prepared'（入れ替え前）→ 'artifact_swapped'（ディレクトリ入れ替え済み）→ 'state_committed'（state.json 書き込み済み）。
// CommitExtensionArtifactInput['operation'] は「インデックスアクセス型」で、別の型のプロパティ型を参照する TS 構文。
interface ExtensionTransactionJournal {
  version: 1;
  transactionId: string;
  operation: CommitExtensionArtifactInput['operation'];
  phase: 'prepared' | 'artifact_swapped' | 'state_committed';
  destinationDirectory: string;
  stagingDirectory?: string;
  backupDirectory: string;
  /** Absent means 'rename'. 'copy' is the Windows fallback for a locked one. （未設定は 'rename' を意味する。'copy' はロックされたディレクトリに対する Windows 用のフォールバック。） */
  swapStrategy?: 'rename' | 'copy';
  /** Absent means false. Set when a rollback could not complete. （未設定は false。ロールバックを完了できなかったときに設定される。） */
  rollbackBlocked?: boolean;
  /** Absent means false. Set when only the transaction's teardown is owed. （未設定は false。トランザクションの後片付け（teardown）だけが残っているときに設定される。） */
  cleanupPending?: boolean;
  /** Absent means now. Epoch ms before recovery retries the owed step. （未設定は「今すぐ」。復旧処理が残りの手順を再試行するまでの時刻（エポックミリ秒）。） */
  rollbackRetryAt?: number;
  /** Set for a rollback mark: true when a holder may let go, false when a fault
   *  blocked the step, so a refusal never blames a held directory for a fault.
   *  Absent on journals written before this field, and on cleanup marks.
   *
   *  日本語
   *  ロールバック待ちの印に付ける値。保持者（ハンドルを開いているプロセス）がいずれ手放す見込みなら true、
   *  障害（fault）で手順が阻まれたなら false。これにより、障害による拒否を「ディレクトリが掴まれている」せいだと
   *  誤って報告しない。このフィールド導入前に書かれたジャーナルや、cleanup の印には存在しない。 */
  rollbackHeld?: boolean;
  /** Ordering key among journals of one generation: epoch ms, stamped once at
   *  creation and never recomputed, because marking a journal rewrites the
   *  file's mtime. Absent on journals written before this field, filled in from
   *  the mtime observed on first read.
   *
   *  日本語
   *  同一世代のジャーナル同士の並び順キー（エポックミリ秒）。作成時に一度だけ刻み、以後は再計算しない。
   *  ジャーナルに印を付けるとファイルの mtime が書き換わってしまうため。
   *  このフィールド導入前のジャーナルには無く、最初に読んだときに観測した mtime で補完される。 */
  orderMs?: number;
  previousGeneration: number;
  targetGeneration: number;
  targetSnapshot: ExtensionStoreSnapshot;
}

// 【補足】以下はストアが投げるエラー型。code プロパティで種類を判別でき、上位（CLI/serve の API 応答）でも利用される。
// - ExtensionStoreCorruptError: state.json/ジャーナル/enablement ファイルが壊れている。
// - ExtensionStoreBusyError: プロセス間ロック（proper-lockfile）を取得できなかった。
// - ExtensionConflictError: 名前衝突・未インストール・世代不一致など、操作の前提が満たされない。
// - ExtensionDirectoryLockedError: Windows で他プロセスがディレクトリを開いていて入れ替えられない。
export class ExtensionStoreCorruptError extends Error {
  readonly code = 'extension_store_corrupt';

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ExtensionStoreCorruptError';
  }
}

export class ExtensionStoreBusyError extends Error {
  readonly code = 'extension_store_busy';

  constructor(storeDir: string, options?: ErrorOptions) {
    super(`Extension store is busy at ${storeDir}.`, options);
    this.name = 'ExtensionStoreBusyError';
  }
}

// 【補足】ジャーナルに記録されたパスがストア管理外を指している場合のエラー（改ざん・破損対策）。
// ExtensionStoreCorruptError のサブクラスなので、読み込み時は破損扱いで隔離（quarantine）される。
class UnsafeRecoveredJournalError extends ExtensionStoreCorruptError {}

export class ExtensionConflictError extends Error {
  readonly code = 'extension_conflict';

  constructor(message: string) {
    super(message);
    this.name = 'ExtensionConflictError';
  }
}

export class ExtensionDirectoryLockedError extends Error {
  readonly code = 'extension_directory_locked';

  constructor(directory: string, options?: ErrorOptions) {
    super(
      `Extension directory ${directory} is in use by a process holding it open. Exit any Qwen Code session that has this extension loaded - including this one - or close any other program holding this directory open, then try again.`,
      options,
    );
    this.name = 'ExtensionDirectoryLockedError';
  }
}

// On Windows a permission denial arrives as EPERM too, so the code alone cannot
// separate it from a held handle; a `symlink` failure can be - and is not a lock.
//
// 日本語
// Windows では権限拒否も EPERM で届くため、エラーコードだけでは「ハンドルが掴まれている」状態と区別できない。
// ただし `symlink` の失敗は区別でき、これはロックではない。
function isDirectoryLockError(error: unknown): boolean {
  return (
    isNodeError(error) &&
    (error.code === 'EPERM' || error.code === 'EBUSY') &&
    error.syscall !== 'symlink'
  );
}

function isNotFoundError(error: unknown): boolean {
  return isNodeError(error) && error.code === 'ENOENT';
}

// Synthetic lock error for marking an older journal whose newer was deferred
// this pass: no real lock happened, but the owed step needs its window.
//
// 日本語
// 今回のパスで新しい方のジャーナルが先送りされたとき、古い方のジャーナルに印を付けるための合成ロックエラー。
// 実際にロックが発生したわけではないが、残っている手順には再試行待ちの時間枠（window）が必要になる。
function lockErrorFor(path: string): NodeJS.ErrnoException {
  const error = new Error('EPERM') as NodeJS.ErrnoException;
  error.code = 'EPERM';
  error.path = path;
  return error;
}

// Move a journal whose restore is unrecoverable aside so the next pass
// does not re-enter the doomed branch.
//
// 日本語
// 復元不能なジャーナルを脇へ移動（隔離）し、次のパスが失敗確定の分岐に再び入らないようにする。
// 【補足】`<journal>.json.corrupt-<uuid>` にリネームする。拡張子が .json でなくなるため、
// 以降の走査（name.endsWith('.json')）の対象から外れる。成功なら true、リネーム失敗なら false。
async function quarantineJournal(
  journalPath: string,
  cause: unknown,
): Promise<boolean> {
  const quarantinePath = `${journalPath}.corrupt-${crypto.randomUUID()}`;
  try {
    await fsp.rename(journalPath, quarantinePath);
    debugLogger.warn(
      `Quarantined unrecoverable transaction journal at ${quarantinePath}:`,
      cause,
    );
    return true;
  } catch (renameError) {
    debugLogger.warn(
      `Extension transaction journal could not be quarantined at ${journalPath}:`,
      renameError,
    );
    return false;
  }
}

/**
 * Whether a transaction no longer needs its rollback: its state is committed,
 * or a rollback already restored the destination and only left its backup
 * behind.
 *
 * 日本語
 * トランザクションにロールバックがもう不要かどうか。状態がコミット済みであるか、
 * ロールバックがすでに配置先を復元済みでバックアップだけが残っている場合に true。
 * 【補足】3 つ目の条件: ロールバック未阻止で、現在の state.json の世代がジャーナルの目標世代以上なら、
 * state_committed の phase 更新が書けなかっただけでコミット自体は済んでいると判断できる。
 * `snapshot?.generation ?? -1` は「snapshot が null/undefined なら -1」（オプショナルチェーンと Null 合体演算子）。
 */
function isTransactionResolved(
  journal: ExtensionTransactionJournal,
  snapshot: ExtensionStoreSnapshot | null | undefined,
): boolean {
  return (
    journal.phase === 'state_committed' ||
    journal.cleanupPending === true ||
    (!journal.rollbackBlocked &&
      (snapshot?.generation ?? -1) >= journal.targetGeneration)
  );
}

/** Total sleep one store operation may spend on lock retries. （1 回のストア操作がロック再試行のスリープに使える合計時間。） */
const LOCK_RETRY_BUDGET_MS = 1000;

/**
 * The owed step of a transaction blocked by a lock waits this long before a
 * retry: far longer than a transient hold, so reads stop re-copying a held
 * tree while the directory heals on its own once the holder lets go. A
 * deadline further out than this reads as a moved clock, not a live window.
 *
 * 日本語
 * ロックで阻まれたトランザクションの残り手順は、再試行までこの時間だけ待つ。一時的な保持よりはるかに長いので、
 * 掴まれたツリーを読み取りのたびに再コピーすることを避けられ、保持者が手放せばディレクトリは自然に回復する。
 * これより先の期限が記録されていたら、有効な待機枠ではなく「時計が動いた（巻き戻った）」と解釈する（retryDue() 参照）。
 */
const ROLLBACK_RETRY_DELAY_MS = 5000;

/** Keeps one operation's retries from scaling with the entries it walks. （1 回の操作の再試行回数が、走査するエントリ数に比例して増えないようにする。） */
// 【補足】オブジェクトにして参照渡しすることで、再帰的なツリー操作の全段で残り予算を共有する。
interface LockRetryBudget {
  remainingMs: number;
}

// 【補足】コピー中・削除中のバックアップに付ける一時名（`<backup>.partial`）。
// 完成したバックアップだけが本来の名前を持つので、中途半端なバックアップから復元してしまうことを防ぐ。
function partialBackupPath(backupDirectory: string): string {
  return `${backupDirectory}.partial`;
}

async function lstatOrNull(
  target: string,
): Promise<Awaited<ReturnType<typeof fsp.lstat>> | undefined> {
  try {
    return await fsp.lstat(target);
  } catch (error) {
    if (!isNotFoundError(error)) throw error;
    return undefined;
  }
}

function entryKind(stats: {
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}): 'link' | 'dir' | 'file' {
  if (stats.isSymbolicLink()) return 'link';
  return stats.isDirectory() ? 'dir' : 'file';
}

// 【補足】同一プロセス内の排他用ミューテックス（storeDir ごとに 1 つ）。プロセス間の排他は
// proper-lockfile のロックファイルで行う（withLock() 参照）。2 段構えにしているのは、同一プロセス内の
// 並行 async 処理がロックファイル取得で互いにリトライし合うのを避けるため【推測】。
const storeMutexes = new Map<string, Mutex>();

function getStoreMutex(storeDir: string): Mutex {
  let mutex = storeMutexes.get(storeDir);
  if (!mutex) {
    mutex = new Mutex();
    storeMutexes.set(storeDir, mutex);
  }
  return mutex;
}

// 【補足】Override.matchesPath() と比較できる形にパスを正規化する（区切りを / に、先頭と末尾に / を付ける）。
// 例: "C:\\work\\proj" → "/C:/work/proj/"
function normalizeRulePath(workspacePath: string): string {
  let normalized = workspacePath.replace(/\\/g, '/');
  if (!normalized.startsWith('/')) normalized = `/${normalized}`;
  if (!normalized.endsWith('/')) normalized = `${normalized}/`;
  return normalized;
}

// 【補足】ワークスペースパスを絶対パス化し、シンボリックリンクを解決した実パスにする（workspaceOverrides のキーになる）。
// 存在しないパスは解決できないので path.resolve() の結果をそのまま使う。
function canonicalizeWorkspacePath(workspacePath: string): string {
  const resolved = path.resolve(workspacePath);
  try {
    return fs.realpathSync.native(resolved);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return resolved;
    throw error;
  }
}

async function readDirectoryIfPresent(
  directory: string,
): Promise<string[] | null> {
  try {
    return await fsp.readdir(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

// 【補足】レガシー投影（enablement ファイルの内容）の SHA-256。JSON.stringify はキー順に依存するため、
// 同じ手順（buildLegacyProjection）で生成した投影同士を比較する前提。
function projectionHash(projection: AllExtensionsEnablementConfig): string {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(projection))
    .digest('hex');
}

// 【補足】戻り値型 `projection is ...` は型ガード（type guard）。true を返した後の呼び出し側では
// projection がその型として扱われる（Java の instanceof 後のキャスト不要化に近い）。
// 検証内容: オブジェクトであり、拡張名が大文字小文字を無視して重複せず、各値が { overrides: string[] } であること。
function validLegacyProjection(
  projection: unknown,
): projection is AllExtensionsEnablementConfig {
  if (
    !projection ||
    Array.isArray(projection) ||
    typeof projection !== 'object'
  ) {
    return false;
  }
  const names = new Set<string>();
  return Object.entries(projection).every(([name, config]) => {
    const normalizedName = name.toLowerCase();
    if (names.has(normalizedName)) return false;
    names.add(normalizedName);
    return (
      !!config &&
      !Array.isArray(config) &&
      typeof config === 'object' &&
      Array.isArray((config as { overrides?: unknown }).overrides) &&
      (config as { overrides: unknown[] }).overrides.every(
        (rule) => typeof rule === 'string',
      )
    );
  });
}

// 【補足】レガシー投影から拡張名（大文字小文字無視）に対応するルール配列を取り出す。無ければ空配列。
function findLegacyRules(
  projection: AllExtensionsEnablementConfig,
  name: string,
): readonly string[] {
  const normalizedName = name.toLowerCase();
  return (
    Object.entries(projection).find(
      ([candidate]) => candidate.toLowerCase() === normalizedName,
    )?.[1].overrides ?? []
  );
}

// 【補足】id（64 桁の小文字 16 進）と name（英数字・-_.のみ）を検証する。name は extensionsDir 直下の
// ディレクトリ名にもなるため、パストラバーサル（"../" 等）を防ぐセキュリティ上の意味もある。
function assertIdentity(identity: ExtensionIdentity): void {
  if (!/^[a-f0-9]{64}$/.test(identity.id)) {
    throw new Error(`Invalid extension id "${identity.id}".`);
  }
  if (!/^[a-zA-Z0-9-_.]+$/.test(identity.name)) {
    throw new Error('Invalid extension name.');
  }
}

// 【補足】旧形式と同じ「パス配下すべて（サブディレクトリ含む）」のルールで有効/無効を設定する。
// 手順:
// 1. scopePath 配下に該当する既存の workspaceOverrides を削除（新ルールで上書きされるため）。
// 2. 新ルール（無効なら "!<path>/*"）を作り、それと衝突・同一・子にあたる既存ルールを取り除く。
// 3. 新ルールを末尾に追加（後のルールほど優先されるので末尾が勝つ）。
function setLegacyPathActivation(
  policy: ExtensionPolicy,
  scopePath: string,
  activation: ExtensionActivation,
): void {
  const canonicalScope = canonicalizeWorkspacePath(scopePath);
  const scope = Override.fromInput(canonicalScope, true);
  for (const workspacePath of Object.keys(policy.workspaceOverrides)) {
    if (scope.matchesPath(normalizeRulePath(workspacePath))) {
      delete policy.workspaceOverrides[workspacePath];
    }
  }
  const nextRule = Override.fromInput(
    activation === 'disabled' ? `!${canonicalScope}` : canonicalScope,
    true,
  );
  const rules = (policy.legacyPathRules ?? []).filter((rule) => {
    const existing = Override.fromFileRule(rule);
    return (
      !existing.conflictsWith(nextRule) &&
      !existing.isEqualTo(nextRule) &&
      !existing.isChildOf(nextRule)
    );
  });
  rules.push(nextRule.output());
  policy.legacyPathRules = rules;
}

// 【補足】ワークスペース固有の指定を解除する。ただしレガシーパスルールがそのワークスペースに一致する場合は、
// 単に削除するとレガシールールが効いてしまうため、明示的に 'inherit'（デフォルトに従う）を記録する。
// canonicalWorkspace はデフォルト引数（呼び出し時に評価される）。一括処理では呼び出し側で一度だけ計算して渡す。
function clearWorkspaceActivation(
  policy: ExtensionPolicy,
  workspacePath: string,
  canonicalWorkspace = canonicalizeWorkspacePath(workspacePath),
): void {
  const legacyCandidates = [
    normalizeRulePath(workspacePath),
    normalizeRulePath(canonicalWorkspace),
  ];
  const legacyMatches = (policy.legacyPathRules ?? []).some((rule) => {
    const override = Override.fromFileRule(rule);
    return legacyCandidates.some((candidate) =>
      override.matchesPath(candidate),
    );
  });
  if (legacyMatches) {
    policy.workspaceOverrides[canonicalWorkspace] = 'inherit';
  } else {
    delete policy.workspaceOverrides[canonicalWorkspace];
  }
}

// 【補足】state.json の文字列をパースし、スキーマを手書きで厳密に検証する（Zod 等は使っていない）。
// JSON 構文エラーもスキーマ不一致も ExtensionStoreCorruptError として投げ、withLock() 内の
// recoverCorruptStateUnlocked() が state.previous.json やジャーナルから復旧を試みるきっかけになる。
// ジャーナル内の targetSnapshot の検証にも再利用される（readJournalUnlocked()）。
function parseState(
  content: string,
  statePath: string,
): ExtensionStoreSnapshot {
  let value: unknown;
  try {
    value = JSON.parse(content);
  } catch (error) {
    throw new ExtensionStoreCorruptError(
      `Extension store state is corrupt at ${statePath}.`,
      { cause: error },
    );
  }
  const candidate = value as Partial<ExtensionStoreSnapshot> | null;
  const validPolicy = (extensionId: string, policy: unknown): boolean => {
    if (
      !/^[a-f0-9]{64}$/.test(extensionId) ||
      !policy ||
      typeof policy !== 'object'
    ) {
      return false;
    }
    const parsed = policy as Partial<ExtensionPolicy>;
    return (
      typeof parsed.name === 'string' &&
      /^[a-zA-Z0-9-_.]+$/.test(parsed.name) &&
      (parsed.artifactDirectory === undefined ||
        (typeof parsed.artifactDirectory === 'string' &&
          /^[a-zA-Z0-9-_.]+$/.test(parsed.artifactDirectory) &&
          parsed.artifactDirectory !== '.' &&
          parsed.artifactDirectory !== '..')) &&
      (parsed.artifactGeneration === undefined ||
        (Number.isSafeInteger(parsed.artifactGeneration) &&
          parsed.artifactGeneration >= 0)) &&
      (parsed.declarationOnly === undefined ||
        parsed.declarationOnly === true) &&
      (parsed.preserveActivationOnNextInstall === undefined ||
        parsed.preserveActivationOnNextInstall === true) &&
      (parsed.defaultActivation === 'enabled' ||
        parsed.defaultActivation === 'disabled') &&
      !!parsed.workspaceOverrides &&
      !Array.isArray(parsed.workspaceOverrides) &&
      typeof parsed.workspaceOverrides === 'object' &&
      Object.values(parsed.workspaceOverrides).every(
        (activation) =>
          activation === 'enabled' ||
          activation === 'disabled' ||
          activation === 'inherit',
      ) &&
      (parsed.skillWorkspaceOverrides === undefined ||
        (parsed.skillWorkspaceOverrides !== null &&
          typeof parsed.skillWorkspaceOverrides === 'object' &&
          !Array.isArray(parsed.skillWorkspaceOverrides) &&
          Object.values(parsed.skillWorkspaceOverrides).every(
            (states) =>
              states !== null &&
              typeof states === 'object' &&
              !Array.isArray(states) &&
              Object.values(states).every(
                (enabled) => typeof enabled === 'boolean',
              ),
          ))) &&
      (parsed.legacyPathRules === undefined ||
        (Array.isArray(parsed.legacyPathRules) &&
          parsed.legacyPathRules.every((rule) => typeof rule === 'string')))
    );
  };
  if (
    !candidate ||
    typeof candidate !== 'object' ||
    candidate.version !== 2 ||
    !Number.isSafeInteger(candidate.generation) ||
    candidate.generation! < 0 ||
    typeof candidate.legacyProjectionHash !== 'string' ||
    !/^[a-f0-9]{64}$/.test(candidate.legacyProjectionHash) ||
    (candidate.legacyProjectionRemainder !== undefined &&
      !validLegacyProjection(candidate.legacyProjectionRemainder)) ||
    !candidate.extensions ||
    Array.isArray(candidate.extensions) ||
    typeof candidate.extensions !== 'object' ||
    !Object.entries(candidate.extensions).every(([id, policy]) =>
      validPolicy(id, policy),
    )
  ) {
    throw new ExtensionStoreCorruptError(
      `Extension store state has an invalid schema at ${statePath}.`,
    );
  }
  return value as ExtensionStoreSnapshot;
}

// 【補足】拡張ストア本体。公開メソッドはすべて withLock()（プロセス内ミューテックス＋プロセス間ロックファイル）
// の中で動き、ロック取得のたびに破損状態の復旧と未完了トランザクションの回復を先に行う。
// 「Unlocked」で終わる private メソッドはロック保持中に呼ぶ前提で、自身ではロックを取らない。
// 主な利用者は ExtensionManager（packages/core/src/extension/extensionManager.ts のコンストラクタで生成・保持）。
// そのほか packages/cli/src/config/managed-compatibility.ts（inspectEmptiness() のみ）や
// packages/cli/src/serve/workspace-skills-status.ts でも生成される。
export class ExtensionStore {
  readonly extensionsDir: string;
  readonly storeDir: string;
  readonly enablementPath: string;
  private readonly statePath: string;
  private readonly previousStatePath: string;
  private readonly lockPath: string;

  constructor(options: ExtensionStoreOptions = {}) {
    this.extensionsDir =
      options.extensionsDir ?? Storage.getUserExtensionsDir();
    this.storeDir =
      options.storeDir ??
      path.join(Storage.getGlobalQwenDir(), 'extension-store');
    this.enablementPath =
      options.enablementPath ??
      path.join(this.extensionsDir, 'extension-enablement.json');
    this.statePath = path.join(this.storeDir, 'state.json');
    this.previousStatePath = path.join(this.storeDir, 'state.previous.json');
    this.lockPath = path.join(this.storeDir, 'lock');
  }

  // 【補足】エージェントプラグインが永続データを置くディレクトリのパス（storeDir/plugin-data/agent-plugins/<id>）を返す（作成はしない）。
  // id を検証してからパスに埋め込むので、パストラバーサルを防げる。
  // 呼び出し元: extensionManager.ts（loadAgentPluginMcpServers() に渡し、stdio MCP サーバー用のデータルートにする）。
  agentPluginDataRoot(extensionId: string): string {
    if (!/^[a-f0-9]{64}$/.test(extensionId)) {
      throw new Error(`Invalid extension id "${extensionId}".`);
    }
    return path.join(
      this.storeDir,
      'plugin-data',
      'agent-plugins',
      extensionId,
    );
  }

  /**
   * Whether the installed extension set is provably empty, read without the
   * store's lock, recovery or initialization and without writing anything.
   * Evidence that is inconsistent, in flight or changes while it is read is
   * `unknown`, never `empty`.
   *
   * 日本語
   * インストール済み拡張の集合が「空であると証明できるか」を、ストアのロック・復旧・初期化を行わず、
   * 何も書き込まずに読み取る。矛盾している、処理途中である、読み取り中に変化した、といった証拠は
   * 決して `empty` ではなく `unknown` とする。
   * 【補足】読み取り前後でディレクトリ一覧と主要ファイルの stat から作った指紋（fingerprint）を比較し、
   * 変化していれば結果を信用しない（楽観的な一貫性チェック）。例外はすべて 'unknown' に変換して返す。
   * 呼び出し元: packages/cli/src/config/managed-compatibility.ts（管理設定の互換性判定）。
   */
  async inspectEmptiness(): Promise<ExtensionStoreEmptiness> {
    try {
      const before = await this.emptinessFingerprint();
      const result = await this.inspectEmptinessOnce();
      if ((await this.emptinessFingerprint()) !== before) {
        return {
          status: 'unknown',
          reason: 'the extension store changed while it was read',
        };
      }
      return result;
    } catch (error) {
      return {
        status: 'unknown',
        reason:
          error instanceof ExtensionStoreCorruptError
            ? 'the extension store state is corrupt'
            : `the extension store could not be read (${
                (error as NodeJS.ErrnoException).code ?? 'error'
              })`,
      };
    }
  }

  // 【補足】空判定の本体。順に (1) extensionsDir にディレクトリ（またはディレクトリへのシンボリックリンク）があれば installed、
  // (2) storeDir に進行中トランザクションや想定外のエントリがあれば unknown、
  // (3) enablement ファイルの状態、(4) state.json にポリシーがあれば installed、無ければレガシー投影ハッシュの一致、を確認する。
  private async inspectEmptinessOnce(): Promise<ExtensionStoreEmptiness> {
    // The manager loads directories only; files there are control files.
    // マネージャーが読み込むのはディレクトリだけで、そこにあるファイルは制御用ファイルである。
    for (const entry of (await readDirectoryIfPresent(this.extensionsDir)) ??
      []) {
      const entryPath = path.join(this.extensionsDir, entry);
      const stats = await fsp.lstat(entryPath);
      if (
        stats.isDirectory() ||
        (stats.isSymbolicLink() && (await fsp.stat(entryPath)).isDirectory())
      ) {
        return {
          status: 'installed',
          reason: 'an extension directory is present',
        };
      }
    }
    const storeEntries = await readDirectoryIfPresent(this.storeDir);
    for (const entry of (storeEntries ?? []).filter(isStoreName)) {
      const stats = await fsp.lstat(path.join(this.storeDir, entry));
      if (STORE_TRANSACTION_DIRS.includes(entry) && stats.isDirectory()) {
        const contents = await fsp.readdir(path.join(this.storeDir, entry));
        if (entry === 'transactions') {
          // Recovery acts only on `.json` journals. It leaves the journals it
          // quarantined, and temporary files, where they are for good.
          // 復旧処理が扱うのは `.json` のジャーナルだけ。隔離したジャーナルや一時ファイルは恒久的にその場に残す。
          if (contents.some((name) => name.endsWith('.json'))) {
            return {
              status: 'unknown',
              reason:
                'an extension store transaction is in progress or awaits recovery',
            };
          }
        } else if (contents.some(isStoreName)) {
          // An install prepares its staging directory without the lock or a
          // journal, so nothing removes one it leaves before it commits;
          // recovery clears only what a journal names.
          // インストールはロックもジャーナルも無しにステージングディレクトリを用意するので、コミット前に
          // 残されたものを消す仕組みは無い。復旧処理が片付けるのはジャーナルに記載されたものだけである。
          return {
            status: 'unknown',
            reason:
              'an extension install or removal is in progress or was interrupted',
          };
        }
      } else if (
        !(entry === 'plugin-data' && stats.isDirectory()) &&
        !(
          (STORE_FILES.has(entry) || STATE_WRITE_LEFTOVER.test(entry)) &&
          stats.isFile()
        )
      ) {
        return {
          status: 'unknown',
          reason:
            entry === 'lock.lock'
              ? 'the extension store is locked'
              : 'the extension store holds an unexpected entry',
        };
      }
    }
    const state = await this.readSnapshotUnlocked();
    let enablement: fs.Stats | undefined;
    try {
      enablement = await fsp.stat(this.enablementPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (enablement && !enablement.isFile()) {
      return {
        status: 'unknown',
        reason: 'the extension enablement file is not a regular file',
      };
    }
    let projection: AllExtensionsEnablementConfig;
    try {
      projection = await this.readLegacyProjection();
    } catch (error) {
      if (!(error instanceof ExtensionStoreCorruptError)) throw error;
      return {
        status: 'unknown',
        reason: 'the extension enablement file is corrupt',
      };
    }
    if (!state) {
      if (storeEntries?.includes('state.previous.json')) {
        return {
          status: 'unknown',
          reason: 'the extension store state was replaced incompletely',
        };
      }
      return Object.keys(projection).length === 0
        ? { status: 'empty' }
        : {
            status: 'unknown',
            reason: 'extension enablement exists without a store state',
          };
    }
    if (Object.keys(state.extensions).length > 0) {
      return {
        status: 'installed',
        reason: 'the extension store records extensions',
      };
    }
    // Legacy rules the state keeps for extensions that are not installed wait
    // for an install of that name; they enable nothing.
    // state が保持している未インストール拡張向けのレガシールールは、その名前の拡張がインストールされるのを
    // 待っているだけで、何も有効化しない（だから空判定を妨げない）。
    if (projectionHash(projection) !== state.legacyProjectionHash) {
      return {
        status: 'unknown',
        reason: 'the extension enablement projection needs reconciliation',
      };
    }
    return { status: 'empty' };
  }

  // 【補足】ディレクトリ一覧（ソート済み）と、state/previous/enablement ファイルの
  // dev:ino:size:mtimeNs:ctimeNs を連結した文字列。bigint: true でナノ秒精度の時刻を得る。
  private async emptinessFingerprint(): Promise<string> {
    const parts: string[] = [];
    for (const directory of [
      this.extensionsDir,
      this.storeDir,
      ...STORE_TRANSACTION_DIRS.map((name) => path.join(this.storeDir, name)),
    ]) {
      const entries = await readDirectoryIfPresent(directory);
      parts.push(entries === null ? '-' : [...entries].sort().join('/'));
    }
    for (const file of [
      this.statePath,
      this.previousStatePath,
      this.enablementPath,
    ]) {
      let stats: fs.BigIntStats | undefined;
      try {
        stats = await fsp.stat(file, { bigint: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      parts.push(
        stats
          ? `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`
          : '-',
      );
    }
    return parts.join('\n');
  }

  // 【補足】ディスク上で読み込んだ拡張一覧（extensions）とストアの状態を突き合わせ、必要ならポリシーを作成・修復して
  // 最新スナップショットを返す（ロック付き）。
  async ensureInitialized(
    extensions: readonly ExtensionIdentity[],
  ): Promise<ExtensionStoreSnapshot> {
    return await this.withLock(
      async () => await this.ensureInitializedUnlocked(extensions),
    );
  }

  // 【補足】ロックを保持したまま readArtifacts()（拡張ディレクトリの読み込み）と初期化を行い、
  // 読み込んだ値とスナップショットの一貫性を保証する（途中で他プロセスがインストール等をできない）。
  // ジェネリクス <T> は読み込み結果の型を呼び出し側が決めるためのもの。
  // 呼び出し元: extensionManager.ts の拡張一覧読み込み処理。
  async readConsistent<T>(
    readArtifacts: () => Promise<{
      value: T;
      extensions: readonly ExtensionIdentity[];
    }>,
  ): Promise<{ value: T; snapshot: ExtensionStoreSnapshot }> {
    return await this.withLock(async () => {
      const { value, extensions } = await readArtifacts();
      const snapshot = await this.ensureInitializedUnlocked(extensions);
      return { value, snapshot };
    });
  }

  // 【補足】初期化・整合処理の本体（ロック保持中に呼ぶ）。大まかな流れ:
  // 1. 読み込まれた拡張同士で名前（大文字小文字無視）が衝突していないか検証。
  // 2. state.json がある場合:
  //    a. id 変更・名前変更・declarationOnly エントリの採用など、ポリシーを読み込み済み拡張に合わせて付け替える。
  //    b. enablement ファイルのハッシュが state と違う場合、どちらが新しいか（mtime）で
  //       「state から enablement を再生成する」か「外部で編集された enablement を取り込む」かを決める。
  //    c. ポリシーの無い拡張にはデフォルト（有効）のポリシーを作る。
  //    d. 変更があれば generation を進めて保存。
  // 3. state.json が無い場合: 全拡張のポリシーを新規作成し、generation 0 で保存（旧形式からの初回移行）。
  private async ensureInitializedUnlocked(
    extensions: readonly ExtensionIdentity[],
  ): Promise<ExtensionStoreSnapshot> {
    const loadedNames = new Map<string, ExtensionIdentity>();
    for (const identity of extensions) {
      assertIdentity(identity);
      const normalizedName = identity.name.toLowerCase();
      const existingIdentity = loadedNames.get(normalizedName);
      if (
        existingIdentity &&
        (existingIdentity.id !== identity.id ||
          existingIdentity.name !== identity.name)
      ) {
        throw new ExtensionConflictError(
          `Extension name "${identity.name}" conflicts with loaded extension "${existingIdentity.name}".`,
        );
      }
      loadedNames.set(normalizedName, identity);
    }
    const existing = await this.readSnapshotUnlocked();
    const legacy = await this.readLegacyProjection();
    if (existing) {
      let changed = false;
      const renamedPolicyNames = new Set<string>();
      const importUnmappedLegacy =
        existing.legacyProjectionHash === projectionHash(legacy);
      let legacyProjectionIsNewer = false;
      // An id-formula change (e.g. #7568 added the plugin name to the hash)
      // leaves installed extensions pointing at ids the store has never
      // seen. Without this re-key, the blocks below would mint a fresh
      // default policy under the new id — resetting activation state — and
      // strand the old policy as an orphan that later trips the
      // name-conflict guard on update/uninstall. Names are unique in the
      // store (enforced case-insensitively on every commit), so a loaded
      // identity whose id is unknown safely claims the policy stored under
      // its name, provided no loaded extension still owns that entry.
      //
      // 日本語
      // id の算出式が変わる（例: #7568 でプラグイン名がハッシュに追加された）と、インストール済み拡張が
      // ストアの知らない id を指すようになる。この付け替え（re-key）が無いと、以下のブロックが新しい id で
      // デフォルトのポリシーを新規作成して有効化状態をリセットしてしまい、旧ポリシーは孤児として残って、
      // 後の update/uninstall で名前衝突ガードに引っかかる。ストア内の名前は（コミットごとに大文字小文字を
      // 無視して強制されるため）一意なので、id が未知の読み込み済み拡張は、その名前で保存されたポリシーを
      // 安全に引き継げる。ただし、そのエントリをまだ所有している読み込み済み拡張がいない場合に限る。
      const loadedIds = new Set(extensions.map((identity) => identity.id));
      for (const identity of extensions) {
        assertIdentity(identity);
        const directPolicy = existing.extensions[identity.id];
        if (directPolicy) {
          // 【補足】同じ id のポリシーがあるが名前が変わった（拡張がリネームされた）ケース。
          // 新しい名前が declarationOnly（事前宣言のみ）のエントリと一致すれば、その宣言の有効化設定を引き継いで統合する。
          // 実ディレクトリ名は旧名のままなので artifactDirectory に旧名を記録しておく（??= は「未設定なら代入」）。
          if (directPolicy.name !== identity.name) {
            const nameOwner = Object.entries(existing.extensions).find(
              ([id, policy]) =>
                id !== identity.id &&
                policy.name.toLowerCase() === identity.name.toLowerCase(),
            );
            if (nameOwner && !nameOwner[1].declarationOnly) {
              throw new ExtensionConflictError(
                `Extension name "${identity.name}" conflicts with an installed extension.`,
              );
            }
            if (!directPolicy.declarationOnly) {
              directPolicy.artifactDirectory ??= directPolicy.name;
            }
            if (
              directPolicy.name.toLowerCase() !== identity.name.toLowerCase()
            ) {
              renamedPolicyNames.add(directPolicy.name.toLowerCase());
            }
            if (nameOwner) {
              const [declarationId, declaration] = nameOwner;
              directPolicy.defaultActivation = declaration.defaultActivation;
              directPolicy.workspaceOverrides = {
                ...declaration.workspaceOverrides,
              };
              if (declaration.legacyPathRules) {
                directPolicy.legacyPathRules = [...declaration.legacyPathRules];
              } else {
                delete directPolicy.legacyPathRules;
              }
              delete existing.extensions[declarationId];
              changed = true;
            }
            directPolicy.name = identity.name;
            changed = true;
          }
          // 【補足】宣言のみだったエントリに実体が現れた（ストア外の手段で配置された等）ので、インストール済みに昇格する。
          if (directPolicy.declarationOnly) {
            delete directPolicy.declarationOnly;
            directPolicy.artifactGeneration = existing.generation + 1;
            directPolicy.preserveActivationOnNextInstall = true;
            changed = true;
          }
          continue;
        }
        // 【補足】id は未知だが、同名のポリシーが「読み込まれていない id」で残っている → 上記コメントの re-key を行う。
        const staleEntry = Object.entries(existing.extensions).find(
          ([id, policy]) =>
            !loadedIds.has(id) &&
            policy.name.toLowerCase() === identity.name.toLowerCase(),
        );
        if (staleEntry) {
          const [staleId, policy] = staleEntry;
          if (!policy.declarationOnly && policy.name !== identity.name) {
            policy.artifactDirectory ??= policy.name;
          }
          if (policy.declarationOnly) {
            delete policy.declarationOnly;
            policy.artifactGeneration = existing.generation + 1;
            policy.preserveActivationOnNextInstall = true;
          }
          delete existing.extensions[staleId];
          policy.name = identity.name;
          existing.extensions[identity.id] = policy;
          changed = true;
        }
      }
      // 【補足】enablement ファイルが state から生成した内容と異なる = 誰か（旧 CLI やユーザー）が編集したか、
      // 前回の投影書き込みが失敗した。mtime を比べて新しい方を正とする。
      if (existing.legacyProjectionHash !== projectionHash(legacy)) {
        legacyProjectionIsNewer = await this.legacyProjectionIsNewerThanState();
        if (!legacyProjectionIsNewer) {
          // 【補足】state の方が新しい → enablement を state から書き直して修復する。
          try {
            await this.writeLegacyProjectionUnlocked(existing);
          } catch {
            // state.json remains authoritative; a later access retries repair.
            // state.json が引き続き正。後のアクセスで修復を再試行する。
          }
          for (const identity of extensions) {
            assertIdentity(identity);
            if (existing.extensions[identity.id]) continue;
            const rules = findLegacyRules(
              existing.legacyProjectionRemainder ?? {},
              identity.name,
            );
            existing.extensions[identity.id] = {
              name: identity.name,
              defaultActivation: 'enabled',
              workspaceOverrides: {},
              ...(rules.length > 0 ? { legacyPathRules: [...rules] } : {}),
            };
            changed = true;
          }
        } else {
          // 【補足】enablement の方が新しい → 外部編集をストアの全ポリシー（＋読み込み済み拡張）に取り込む。
          // importLegacyProjection() が「state から生成されるはずのルール」と差分を取り、反転したルールは
          // 有効化状態の変更として反映、それ以外は legacyPathRules として保持する。
          const identities = new Map(
            Object.entries(existing.extensions).map(([id, policy]) => [
              id,
              { id, name: policy.name },
            ]),
          );
          for (const identity of extensions)
            identities.set(identity.id, identity);
          for (const identity of identities.values()) {
            assertIdentity(identity);
            const existingPolicy = existing.extensions[identity.id];
            const { rules, activationChanged } = this.importLegacyProjection(
              findLegacyRules(legacy, identity.name),
              existingPolicy,
            );
            if (existingPolicy) {
              const previousRules = existingPolicy.legacyPathRules ?? [];
              const policyChanged =
                activationChanged ||
                existingPolicy.name !== identity.name ||
                previousRules.length !== rules.length ||
                previousRules.some((rule, index) => rule !== rules[index]);
              if (!policyChanged) continue;
              existingPolicy.name = identity.name;
              if (rules.length > 0) {
                existingPolicy.legacyPathRules = [...rules];
              } else {
                delete existingPolicy.legacyPathRules;
              }
              changed = true;
            } else {
              existing.extensions[identity.id] = {
                name: identity.name,
                defaultActivation: 'enabled',
                workspaceOverrides: {},
                ...(rules.length > 0 ? { legacyPathRules: [...rules] } : {}),
              };
              changed = true;
            }
          }
          if (!changed) {
            // 【補足】取り込んでも state に変化が無い（書式だけ違う等）場合は、投影を書き直してハッシュを揃える。
            try {
              await this.writeLegacyProjectionUnlocked(existing);
            } catch {
              // state.json remains authoritative; a later access retries repair.
              // state.json が引き続き正。後のアクセスで修復を再試行する。
            }
          }
        }
      } else {
        for (const identity of extensions) {
          assertIdentity(identity);
          if (existing.extensions[identity.id]) continue;
          const rules = findLegacyRules(legacy, identity.name);
          existing.extensions[identity.id] = {
            name: identity.name,
            defaultActivation: 'enabled',
            workspaceOverrides: {},
            ...(rules.length > 0 ? { legacyPathRules: [...rules] } : {}),
          };
          changed = true;
        }
      }
      // 【補足】ポリシーの無い拡張名についてのレガシールール（remainder）の取り込み元を決める。
      // enablement が新しい、またはハッシュ一致（＝内容が state と同期済み）なら enablement、それ以外は既存の remainder。
      // リネームされた拡張の旧名ルールは、別拡張のものとして残らないよう除外する。
      let remainderSource = legacyProjectionIsNewer
        ? legacy
        : importUnmappedLegacy
          ? legacy
          : (existing.legacyProjectionRemainder ?? {});
      if (renamedPolicyNames.size > 0) {
        remainderSource = Object.fromEntries(
          Object.entries(remainderSource).filter(
            ([name]) => !renamedPolicyNames.has(name.toLowerCase()),
          ),
        );
      }
      changed =
        this.updateLegacyProjectionRemainder(existing, remainderSource) ||
        changed;
      if (changed) {
        existing.generation += 1;
        await this.writeSnapshotUnlocked(existing);
      }
      return existing;
    }
    // 【補足】state.json がまだ無い（初回起動・旧バージョンからの移行）: 読み込み済み拡張すべてを既定で有効として登録し、
    // 旧 enablement ファイルのルールは legacyPathRules に引き継ぐ。
    const policies: Record<string, ExtensionPolicy> = {};
    for (const identity of extensions) {
      assertIdentity(identity);
      const rules = findLegacyRules(legacy, identity.name);
      policies[identity.id] = {
        name: identity.name,
        defaultActivation: 'enabled',
        workspaceOverrides: {},
        ...(rules.length > 0 ? { legacyPathRules: [...rules] } : {}),
      };
    }
    const snapshot: ExtensionStoreSnapshot = {
      version: 2,
      generation: 0,
      legacyProjectionHash: projectionHash(legacy),
      extensions: policies,
    };
    this.updateLegacyProjectionRemainder(snapshot, legacy);
    await this.writeSnapshotUnlocked(snapshot);
    return snapshot;
  }

  // 【補足】storeDir/staging/transaction-XXXXXX という一意な作業ディレクトリを作って返す（ロックは取らない）。
  // 呼び出し元（extensionManager.ts のインストール/更新処理）がここへ新しい拡張を展開し、commitArtifact() に渡す。
  async createStagingDirectory(): Promise<string> {
    await this.prepareDirectories();
    const stagingRoot = path.join(this.storeDir, 'staging');
    await fsp.mkdir(stagingRoot, { recursive: true, mode: 0o700 });
    return await fsp.mkdtemp(path.join(stagingRoot, 'transaction-'));
  }

  /** Reserve one verified generation atomically with all managed Store writes. （ストアのすべての管理下の書き込みに対してアトミックに、検証済みの 1 世代を予約する。） */
  // 【補足】エージェントのターン実行中に拡張が書き換わらないよう「読み取りリース」を取る。
  // ロック中に現在の世代が expectedGeneration と一致し、未処理ジャーナルが無いことを確認してから
  // turn-readers.ts の createExtensionTurnReader() でリースを作成する。戻り値は解放用の関数。
  // リースがある間、writeSnapshotUnlocked()/withWritableLock() は ExtensionStoreInUseError で書き込みを拒否する。
  // 呼び出し元: extensionManager.ts（ターン開始時）。
  async acquireTurnReader(
    expectedGeneration: number,
  ): Promise<() => Promise<void>> {
    return this.withLock(async () => {
      const snapshot = await this.readSnapshotUnlocked();
      const entries = await fsp.readdir(
        path.join(this.storeDir, 'transactions'),
        {
          withFileTypes: true,
        },
      );
      // Unpublished temp files and Finder metadata cannot affect the installed
      // artifact. A remaining journal (including a quarantined one) can.
      // 未公開の一時ファイルや Finder のメタデータはインストール済みアーティファクトに影響しない。
      // 残っているジャーナル（隔離済みのものを含む）は影響しうる。
      if (
        (snapshot?.generation ?? 0) !== expectedGeneration ||
        entries.some(
          (entry) =>
            !entry.isFile() ||
            (entry.name !== '.DS_Store' &&
              !JOURNAL_WRITE_LEFTOVER.test(entry.name)),
        )
      ) {
        throw new Error('Extension store generation unavailable');
      }
      return createExtensionTurnReader(this.storeDir);
    });
  }

  // 【補足】書き込み用のロック取得。withLock() の中で turn reader（実行中ターン）が無いことを確認してから write() を実行する。
  // withExtensionTurnDrainWait() のコンテキスト（wait）がある場合のみ、reader が居て拒否されたときに
  // 50ms から倍々（最大 500ms）で期限まで再試行する。wait が無ければ ExtensionStoreInUseError をそのまま投げる。
  // 再試行はロックを一度手放してから行う（ロックを握ったまま待つと他の操作を塞ぐため）。
  // `for (;;)` は無限ループ（Java の while (true) と同じ）。
  private async withWritableLock<T>(write: () => Promise<T>): Promise<T> {
    const wait = turnDrainWait.getStore();
    let retryDelay = 50;
    let waiting = false;
    for (;;) {
      let busy: ExtensionStoreInUseError | undefined;
      try {
        return await this.withLock(async () => {
          wait?.signal.throwIfAborted();
          wait?.checkOwnership?.();
          try {
            await assertNoExtensionTurnReaders(this.storeDir);
          } catch (error) {
            if (error instanceof ExtensionStoreInUseError) busy = error;
            throw error;
          }
          wait?.signal.throwIfAborted();
          wait?.checkOwnership?.();
          if (waiting && wait && performance.now() >= wait.deadline)
            throw new ExtensionStoreInUseError();
          // Only a pre-transaction refusal may be retried. Never replay a
          // callback after an artifact swap, journal write or acknowledgement.
          // 再試行してよいのはトランザクション開始前の拒否だけ。アーティファクトの入れ替え、ジャーナル書き込み、
          // 完了通知の後でコールバックを再実行してはならない。
          // 【補足】busy は assertNoExtensionTurnReaders() の失敗時だけ設定されるので、write() 内部の
          // エラーは catch 側で busy !== error となり再試行されない。
          return write();
        });
      } catch (error) {
        if (!wait || !busy || busy !== error) throw error;
        waiting = true;
        const remaining = wait.deadline - performance.now();
        if (remaining <= 0) throw error;
        await delay(Math.min(remaining, retryDelay), undefined, {
          signal: wait.signal,
          ref: false,
        });
        retryDelay = Math.min(500, retryDelay * 2);
      }
    }
  }

  // 【補足】拡張のインストール/更新/アンインストールを、クラッシュに耐えるトランザクションとして確定させる中核メソッド。
  // 手順:
  // 1. 前提検証（存在有無、名前衝突、id と名前の対応、update の楽観ロック）。
  // 2. 目標スナップショット targetSnapshot を作る（install は新規ポリシー作成または宣言エントリの採用）。
  // 3. 同じ配置先に未解決トランザクションが無いことを確認（assertNoPendingTransaction）。
  // 4. ジャーナルを phase='prepared' で書く。
  // 5. 既存ディレクトリを rollback/<transactionId> へ退避（rename。Windows でロック中なら copy に切替）。
  // 6. staging を配置先へ移動（copy 戦略ならコピー＋不要ファイルの削除）。phase='artifact_swapped'。
  // 7. state.json を書く（ここがコミットポイント）。phase='state_committed'。
  // 8. バックアップ・staging・ジャーナルを削除（失敗しても次回の復旧で再試行）。
  // 7 より前に失敗した場合はその場でロールバックし、ロールバックも失敗したら AggregateError で両方を報告する。
  // 呼び出し元: extensionManager.ts のインストール/更新/アンインストール処理。
  async commitArtifact(
    input: CommitExtensionArtifactInput,
  ): Promise<ExtensionStoreSnapshot> {
    assertIdentity(input.identity);
    this.assertArtifactPaths(input);
    return await this.withWritableLock(async () => {
      const snapshot =
        (await this.readSnapshotUnlocked()) ?? this.emptySnapshot();
      const transactionId = crypto.randomUUID();
      const transactionsDir = path.join(this.storeDir, 'transactions');
      const backupDirectory = path.join(
        this.storeDir,
        'rollback',
        transactionId,
      );
      const journalPath = path.join(transactionsDir, `${transactionId}.json`);
      const currentPolicy = snapshot.extensions[input.identity.id];
      // 【補足】update/uninstall では、リネーム後も実ディレクトリは旧名のままのことがあるため artifactDirectory を優先する。
      const destinationDirectory =
        input.operation !== 'install' && currentPolicy?.artifactDirectory
          ? path.join(this.extensionsDir, currentPolicy.artifactDirectory)
          : input.destinationDirectory;
      this.assertArtifactDestination(destinationDirectory);
      const destinationExists = await this.pathExists(destinationDirectory);
      if (input.operation === 'install' && destinationExists) {
        throw new ExtensionConflictError(
          `Extension "${input.identity.name}" is installed.`,
        );
      }
      if (input.operation === 'update' && !destinationExists) {
        throw new ExtensionConflictError(
          `Extension "${input.identity.name}" is not installed.`,
        );
      }
      if (input.operation === 'install' && !input.initialActivation) {
        throw new Error('Install requires an initial activation.');
      }
      const nameConflict = Object.entries(snapshot.extensions).find(
        ([extensionId, policy]) =>
          extensionId !== input.identity.id &&
          policy.name.toLowerCase() === input.identity.name.toLowerCase(),
      );
      // 【補足】「採用可能（adoptable）」= install 時に既存ポリシーを引き継いでよいエントリ。
      // declarationOnly（設定だけ先に宣言されたもの）か、preserveActivationOnNextInstall が付いていて
      // 実ディレクトリが存在しないもの（外部で削除された拡張の設定を再インストール時に復活させる）。
      const currentPolicyIsAdoptable =
        input.operation === 'install' &&
        !!currentPolicy &&
        (currentPolicy.declarationOnly ||
          (currentPolicy.preserveActivationOnNextInstall &&
            !(await this.extensionArtifactExists(currentPolicy))));
      const nameConflictIsAdoptable =
        input.operation === 'install' &&
        !currentPolicy &&
        !!nameConflict &&
        (nameConflict[1].declarationOnly ||
          (nameConflict[1].preserveActivationOnNextInstall &&
            !(await this.extensionArtifactExists(nameConflict[1]))));
      if (
        input.operation !== 'uninstall' &&
        nameConflict &&
        !nameConflictIsAdoptable
      ) {
        throw new ExtensionConflictError(
          `Extension name "${input.identity.name}" conflicts with an installed extension.`,
        );
      }

      if (
        currentPolicy &&
        currentPolicy.name.toLowerCase() !== input.identity.name.toLowerCase()
      ) {
        throw new ExtensionConflictError(
          `Extension id belongs to "${currentPolicy.name}", not "${input.identity.name}".`,
        );
      }
      if (input.operation === 'uninstall' && !currentPolicy) {
        if (!destinationExists) return snapshot;
        throw new ExtensionConflictError(
          `Extension "${input.identity.name}" has no matching policy.`,
        );
      }
      if (input.operation === 'uninstall' && currentPolicy.declarationOnly) {
        throw new ExtensionConflictError(
          `Extension "${input.identity.name}" is not installed.`,
        );
      }
      if (input.operation === 'update' && !currentPolicy) {
        throw new ExtensionConflictError(
          `Extension "${input.identity.name}" is not installed.`,
        );
      }
      if (
        input.operation === 'update' &&
        input.expectedArtifactGeneration !== undefined &&
        (currentPolicy?.artifactGeneration ?? 0) !==
          input.expectedArtifactGeneration
      ) {
        throw new ExtensionConflictError(
          `Extension "${input.identity.name}" changed while its update was being prepared.`,
        );
      }

      // 【補足】structuredClone はディープコピー。失敗時に元の snapshot を汚さないよう、複製上で目標状態を組み立てる。
      const targetSnapshot = structuredClone(snapshot);
      if (input.operation === 'install') {
        const declarationEntry = currentPolicyIsAdoptable
          ? ([input.identity.id, currentPolicy] as const)
          : nameConflictIsAdoptable
            ? nameConflict!
            : undefined;
        if (declarationEntry) {
          const [declarationId] = declarationEntry;
          const policy = targetSnapshot.extensions[declarationId]!;
          delete targetSnapshot.extensions[declarationId];
          delete policy.declarationOnly;
          delete policy.preserveActivationOnNextInstall;
          delete policy.artifactDirectory;
          policy.name = input.identity.name;
          policy.artifactGeneration = targetSnapshot.generation + 1;
          targetSnapshot.extensions[input.identity.id] = policy;
        } else {
          // 【補足】新規ポリシー。`!` は非 null アサーション（上で install には initialActivation 必須と検証済み）。
          const initial = input.initialActivation!;
          const rules = findLegacyRules(
            snapshot.legacyProjectionRemainder ?? {},
            input.identity.name,
          );
          targetSnapshot.extensions[input.identity.id] = {
            name: input.identity.name,
            artifactGeneration: targetSnapshot.generation + 1,
            defaultActivation:
              initial.scope === 'user' ? 'enabled' : 'disabled',
            workspaceOverrides:
              initial.scope === 'workspace'
                ? {
                    [canonicalizeWorkspacePath(initial.workspacePath)]:
                      'enabled',
                  }
                : {},
            ...(rules.length > 0 ? { legacyPathRules: [...rules] } : {}),
          };
        }
        this.updateLegacyProjectionRemainder(
          targetSnapshot,
          targetSnapshot.legacyProjectionRemainder ?? {},
        );
      } else if (input.operation === 'uninstall') {
        delete targetSnapshot.extensions[input.identity.id];
      } else {
        const policy = targetSnapshot.extensions[input.identity.id];
        if (policy && policy.name !== input.identity.name) {
          throw new ExtensionConflictError(
            `Extension update changed name from "${policy.name}" to "${input.identity.name}".`,
          );
        }
        targetSnapshot.extensions[input.identity.id] = policy!;
        delete targetSnapshot.extensions[input.identity.id]!
          .preserveActivationOnNextInstall;
        targetSnapshot.extensions[input.identity.id]!.artifactGeneration =
          targetSnapshot.generation + 1;
      }
      targetSnapshot.generation = snapshot.generation + 1;
      targetSnapshot.legacyProjectionHash = projectionHash(
        this.buildLegacyProjection(targetSnapshot),
      );

      await this.assertNoPendingTransaction(destinationDirectory);

      const journal: ExtensionTransactionJournal = {
        version: 1,
        transactionId,
        operation: input.operation,
        phase: 'prepared',
        destinationDirectory,
        ...(input.stagingDirectory
          ? { stagingDirectory: input.stagingDirectory }
          : {}),
        backupDirectory,
        orderMs: Date.now(),
        previousGeneration: snapshot.generation,
        targetGeneration: targetSnapshot.generation,
        targetSnapshot,
      };
      await atomicWriteJSON(journalPath, journal, {
        mode: 0o600,
        forceMode: true,
        noFollow: true,
      });

      // One allowance per transaction: a transient hold spends it once, so the
      // store lock is not held longer for a tree with many held entries.
      // 再試行の許容量はトランザクションごとに 1 つ。一時的な保持で一度消費されるので、
      // 掴まれたエントリが多いツリーでもストアのロックを長く握り続けない。
      const swapBudget: LockRetryBudget = {
        remainingMs: LOCK_RETRY_BUDGET_MS,
      };
      let stateCommitted = false;
      try {
        if (destinationExists) {
          try {
            await renameWithRetry(destinationDirectory, backupDirectory, 3, 50);
          } catch (error) {
            // 【補足】Windows では拡張を読み込んだプロセスがディレクトリを開いているとリネームできない。
            // その場合だけ「コピーで退避し、中身を上書きする」戦略に切り替え、先にジャーナルへ記録する
            // （ロールバック時に rename ではなく copy で戻す必要があるため）。
            if (process.platform !== 'win32' || !isDirectoryLockError(error)) {
              throw error;
            }
            journal.swapStrategy = 'copy';
            await atomicWriteJSON(journalPath, journal, {
              mode: 0o600,
              forceMode: true,
              noFollow: true,
            });
            if (!realPathWithin(destinationDirectory, this.extensionsDir)) {
              throw new Error(
                `Extension destination ${destinationDirectory} resolves outside the extensions directory.`,
              );
            }
            // The walks below refuse a linked root, so the swap must not start one.
            // 以下のツリー走査はリンクされたルートを拒否するので、入れ替えをそのような状態で始めてはならない。
            const destinationStats = await lstatOrNull(destinationDirectory);
            if (destinationStats && !destinationStats.isDirectory()) {
              throw new Error(
                `Extension destination ${destinationDirectory} is not a directory this store can replace.`,
              );
            }
            // A half-copied backup would be restored over an intact destination.
            // The failure names the extension directory; rollback paths are internal.
            // コピー途中のバックアップが無傷の配置先に上書き復元されてしまうのを防ぐ（.partial に書いてから rename）。
            // 失敗時のメッセージには拡張ディレクトリを示す。rollback 配下のパスは内部的なものなので出さない。
            const partialBackup = partialBackupPath(backupDirectory);
            await this.withLockHint(destinationDirectory, async () => {
              await this.removeWithRetry(partialBackup, swapBudget);
              await this.copyTree(
                destinationDirectory,
                partialBackup,
                swapBudget,
              );
              await renameWithRetry(partialBackup, backupDirectory, 3, 50);
            });
          }
        }
        if (journal.swapStrategy === 'copy') {
          if (input.operation === 'uninstall') {
            await this.removeDirectoryInPlace(destinationDirectory, swapBudget);
          } else {
            const stagingDirectory = input.stagingDirectory!;
            await this.withLockHint(destinationDirectory, async () => {
              await this.removeKindConflicts(
                stagingDirectory,
                destinationDirectory,
                swapBudget,
              );
              // Copy first, then prune: deleting ahead of the copy would widen the
              // window in which a crash leaves the extension missing content.
              // 先にコピーし、その後で不要ファイルを削除する。コピーより前に削除すると、
              // クラッシュ時に拡張の中身が欠けた状態になる時間帯が広がってしまう。
              await this.copyTree(
                stagingDirectory,
                destinationDirectory,
                swapBudget,
              );
              await this.pruneStalePaths(
                stagingDirectory,
                destinationDirectory,
                swapBudget,
              );
            });
          }
        } else if (input.operation !== 'uninstall') {
          await this.withLockHint(destinationDirectory, () =>
            renameWithRetry(
              input.stagingDirectory!,
              destinationDirectory,
              3,
              50,
            ),
          );
        }
        journal.phase = 'artifact_swapped';
        await atomicWriteJSON(journalPath, journal, {
          mode: 0o600,
          forceMode: true,
          noFollow: true,
        });

        await this.writeSnapshotUnlocked(targetSnapshot);
        stateCommitted = true;
        journal.phase = 'state_committed';
        try {
          await atomicWriteJSON(journalPath, journal, {
            mode: 0o600,
            forceMode: true,
            noFollow: true,
          });
        } catch {
          // The snapshot generation is enough for recovery to recognize the
          // commit even if this advisory phase update could not be persisted.
          // この参考情報としての phase 更新を保存できなくても、復旧処理はスナップショットの世代から
          // コミット済みと判断できる（isTransactionResolved() 参照）。
        }
      } catch (error) {
        if (!stateCommitted) {
          try {
            await this.rollbackJournal(journal, swapBudget);
            await this.finishRollback(journal, journalPath, swapBudget);
          } catch (rollbackError) {
            throw new AggregateError(
              [error, rollbackError],
              'Extension transaction failed and rollback recovery did not complete.',
              { cause: error },
            );
          }
        }
        throw error;
      }

      try {
        await this.removeTransactionTeardown(journal, journalPath, swapBudget);
      } catch {
        // The committed state is authoritative. Recovery retries cleanup on
        // the next store operation without reporting a false mutation failure.
        // コミット済みの状態が正。後片付けは次のストア操作で復旧処理が再試行するので、
        // 変更が失敗したかのような誤った報告はしない。
      }
      return targetSnapshot;
    });
  }

  // 【補足】ロックを取って（＝復旧処理も済ませて）現在のスナップショットを返す。state.json が無ければ空のスナップショット。
  async readSnapshot(): Promise<ExtensionStoreSnapshot> {
    return await this.withLock(async () => {
      const snapshot = await this.readSnapshotUnlocked();
      if (!snapshot) return this.emptySnapshot();
      return snapshot;
    });
  }

  // 【補足】指定ワークスペースで拡張が有効かどうかを判定する純粋関数（I/O は realpath のみ、ロック不要）。
  // 優先順位: (1) ワークスペースの明示指定 enabled/disabled → (2) 'inherit' ならデフォルト →
  // (3) レガシーパスルール（一致したもののうち最後のものが勝つ）→ (4) デフォルト。
  // ポリシーが無い、または名前が一致しない場合は「有効」とみなす。
  // 呼び出し元: extensionManager.ts（拡張の読み込み時・状態表示時）。
  getActivation(
    snapshot: ExtensionStoreSnapshot,
    extensionId: string,
    extensionName: string,
    workspacePath: string,
  ): ExtensionActivationResult {
    const policy = snapshot.extensions[extensionId];
    if (!policy || policy.name !== extensionName) {
      return {
        default: 'enabled',
        workspace: 'inherit',
        effective: 'enabled',
        source: 'default',
      };
    }
    const canonicalWorkspace = canonicalizeWorkspacePath(workspacePath);
    const exact = policy.workspaceOverrides[canonicalWorkspace];
    if (exact === 'enabled' || exact === 'disabled') {
      return {
        default: policy.defaultActivation,
        workspace: exact,
        effective: exact,
        source: 'workspace_override',
      };
    }
    if (exact === 'inherit') {
      return {
        default: policy.defaultActivation,
        workspace: 'inherit',
        effective: policy.defaultActivation,
        source: 'default',
      };
    }
    let effective = policy.defaultActivation;
    let matched = false;
    const legacyCandidates = [
      normalizeRulePath(workspacePath),
      normalizeRulePath(canonicalWorkspace),
    ];
    for (const rule of policy.legacyPathRules ?? []) {
      const override = Override.fromFileRule(rule);
      if (
        !legacyCandidates.some((candidate) => override.matchesPath(candidate))
      ) {
        continue;
      }
      effective = override.isDisable ? 'disabled' : 'enabled';
      matched = true;
    }
    return {
      default: policy.defaultActivation,
      workspace: 'inherit',
      effective,
      source: matched ? 'legacy_path_rule' : 'default',
    };
  }

  // 【補足】以下 set*/clear* 系はいずれも mutate()（単一）または mutateMany()（複数）に
  // 「ポリシーをどう変えるか」のコールバックを渡す形で実装されている（Strategy パターン的な書き方）。
  async setDefaultActivation(
    identity: ExtensionIdentity,
    activation: ExtensionActivation,
  ): Promise<ExtensionStoreSnapshot> {
    return await this.mutate(identity, (policy) => {
      policy.defaultActivation = activation;
    });
  }

  async setDefaultActivations(
    identities: readonly ExtensionIdentity[],
    activation: ExtensionActivation,
  ): Promise<ExtensionStoreSnapshot> {
    const outcome = await this.mutateMany(identities, (policy) => {
      policy.defaultActivation = activation;
    });
    return outcome.snapshot;
  }

  // 【補足】有効化範囲を丸ごと置き換える（ワークスペース上書きとレガシールールは破棄）。
  async setActivationScope(
    identity: ExtensionIdentity,
    activation: InitialExtensionActivation,
  ): Promise<ExtensionStoreSnapshot> {
    return await this.mutate(identity, (policy) => {
      policy.defaultActivation =
        activation.scope === 'user' ? 'enabled' : 'disabled';
      policy.workspaceOverrides =
        activation.scope === 'workspace'
          ? {
              [canonicalizeWorkspacePath(activation.workspacePath)]: 'enabled',
            }
          : {};
      delete policy.legacyPathRules;
    });
  }

  async setWorkspaceActivation(
    identity: ExtensionIdentity,
    workspacePath: string,
    activation: ExtensionActivation,
  ): Promise<ExtensionStoreSnapshot> {
    return await this.mutate(identity, (policy) => {
      policy.workspaceOverrides[canonicalizeWorkspacePath(workspacePath)] =
        activation;
    });
  }

  // 【補足】拡張内スキルのワークスペース別の有効/無効を返す。指定が無ければ null（呼び出し側で既定値を使う）。
  // スキル名は前後空白除去・小文字化して比較する。Object.hasOwn はプロトタイプ由来のキーを除外するための判定。
  getSkillWorkspaceOverride(
    snapshot: ExtensionStoreSnapshot,
    extensionId: string,
    workspacePath: string,
    skillName: string,
  ): boolean | null {
    const states =
      snapshot.extensions[extensionId]?.skillWorkspaceOverrides?.[
        canonicalizeWorkspacePath(workspacePath)
      ];
    const name = skillName.trim().toLowerCase();
    return states && Object.hasOwn(states, name) ? states[name]! : null;
  }

  // 【補足】スキルのワークスペース別設定を既存の値にマージ（スプレッド構文 `...` で浅いコピー＋上書き）して保存する。
  // expectedArtifactGeneration が現在のアーティファクト世代と違えば、準備中に拡張が更新されたとして拒否（楽観ロック）。
  // beforeCommit は書き込み直前に呼ばれるフックで、呼び出し側が最終確認（例外で中断）するために使う。
  // 呼び出し元: extensionManager.ts。
  async setSkillWorkspaceOverrides(
    identity: ExtensionIdentity,
    workspacePath: string,
    states: Readonly<Record<string, boolean>>,
    expectedArtifactGeneration: number,
    beforeCommit?: () => void,
  ): Promise<ExtensionStoreSnapshot> {
    const workspace = canonicalizeWorkspacePath(workspacePath);
    return await this.mutate(identity, (policy) => {
      if ((policy.artifactGeneration ?? 0) !== expectedArtifactGeneration) {
        throw new ExtensionConflictError(
          `Extension "${identity.name}" changed while its skill states were being prepared.`,
        );
      }
      beforeCommit?.();
      policy.skillWorkspaceOverrides = {
        ...policy.skillWorkspaceOverrides,
        [workspace]: {
          ...policy.skillWorkspaceOverrides?.[workspace],
          ...states,
        },
      };
    });
  }

  async setWorkspaceActivations(
    identities: readonly ExtensionIdentity[],
    workspacePath: string,
    activation: ExtensionActivation,
  ): Promise<ExtensionStoreSnapshot> {
    const canonicalWorkspace = canonicalizeWorkspacePath(workspacePath);
    const outcome = await this.mutateMany(identities, (policy) => {
      policy.workspaceOverrides[canonicalWorkspace] = activation;
    });
    return outcome.snapshot;
  }

  async clearWorkspaceActivation(
    identity: ExtensionIdentity,
    workspacePath: string,
  ): Promise<ExtensionStoreSnapshot> {
    return await this.mutate(identity, (policy) => {
      clearWorkspaceActivation(policy, workspacePath);
    });
  }

  // 【補足】mutateMany() の第 3 引数 false（declareUnknown=false）により、ストアに無い拡張は
  // 宣言エントリを作らずスキップする（解除操作のために新しいエントリを作る意味が無いため）。
  async clearWorkspaceActivations(
    identities: readonly ExtensionIdentity[],
    workspacePath: string,
  ): Promise<ExtensionStoreBatchMutationOutcome> {
    const canonicalWorkspace = canonicalizeWorkspacePath(workspacePath);
    return await this.mutateMany(
      identities,
      (policy) => {
        clearWorkspaceActivation(policy, workspacePath, canonicalWorkspace);
      },
      false,
    );
  }

  async setLegacyPathActivation(
    identity: ExtensionIdentity,
    scopePath: string,
    activation: ExtensionActivation,
  ): Promise<ExtensionStoreSnapshot> {
    return await this.mutate(identity, (policy) => {
      setLegacyPathActivation(policy, scopePath, activation);
    });
  }

  // 【補足】単一拡張のポリシー変更の共通処理。書き込みロック下で最新状態を読み、インストール済み（宣言のみでない）
  // かつ名前一致を確認してから update() を適用し、generation を進めて保存する。
  private async mutate(
    identity: ExtensionIdentity,
    update: (policy: ExtensionPolicy) => void,
  ): Promise<ExtensionStoreSnapshot> {
    assertIdentity(identity);
    return await this.withWritableLock(async () => {
      const snapshot =
        (await this.readSnapshotUnlocked()) ?? this.emptySnapshot();
      const policy = snapshot.extensions[identity.id];
      if (!policy) {
        throw new ExtensionConflictError(
          `Extension "${identity.name}" is not installed.`,
        );
      }
      if (policy.declarationOnly) {
        throw new ExtensionConflictError(
          `Extension "${identity.name}" is not installed.`,
        );
      }
      if (policy.name !== identity.name) {
        throw new Error(
          `Extension id ${identity.id} belongs to "${policy.name}", not "${identity.name}".`,
        );
      }
      update(policy);
      snapshot.extensions[identity.id] = policy;
      snapshot.generation += 1;
      await this.writeSnapshotUnlocked(snapshot);
      return snapshot;
    });
  }

  // 【補足】複数拡張への一括変更。mutate() と違い、未インストールの拡張にも declareUnknown=true なら
  // declarationOnly のエントリを作って設定を先に記録できる（後のインストールで採用される）。
  // 手順:
  // 1. enablement ファイルが外部で更新されていれば、ensureInitializedUnlocked() と同様に取り込む。
  // 2. 各 identity のポリシーを id → 名前の順で探し、無ければ宣言エントリを作る（または skip）。
  // 3. 実ディレクトリが消えているインストール済みポリシーは宣言のみに格下げする。
  // 4. update() を全ポリシーに適用して保存。対象が 0 件なら書き込まずに updated: false を返す。
  private async mutateMany(
    identities: readonly ExtensionIdentity[],
    update: (policy: ExtensionPolicy) => void,
    declareUnknown = true,
  ): Promise<ExtensionStoreBatchMutationOutcome> {
    identities.forEach(assertIdentity);
    if (identities.length === 0) {
      throw new Error('At least one extension identity is required.');
    }
    return await this.withWritableLock(async () => {
      const existing = await this.readSnapshotUnlocked();
      const snapshot = existing ?? this.emptySnapshot();
      const legacy = await this.readLegacyProjection();
      let legacyForImport = legacy;
      let legacyForRemainder = legacy;
      if (
        existing &&
        existing.legacyProjectionHash !== projectionHash(legacy)
      ) {
        if (await this.legacyProjectionIsNewerThanState()) {
          for (const policy of Object.values(snapshot.extensions)) {
            const { rules } = this.importLegacyProjection(
              findLegacyRules(legacy, policy.name),
              policy,
            );
            if (rules.length > 0) {
              policy.legacyPathRules = [...rules];
            } else {
              delete policy.legacyPathRules;
            }
          }
          legacyForRemainder = legacy;
        } else {
          legacyForImport = snapshot.legacyProjectionRemainder ?? {};
          legacyForRemainder = snapshot.legacyProjectionRemainder ?? {};
        }
      }
      const policies: ExtensionPolicy[] = [];
      for (const identity of identities) {
        let policy = snapshot.extensions[identity.id];
        if (!policy) {
          const existingByName = Object.values(snapshot.extensions).find(
            (existing) =>
              existing.name.toLowerCase() === identity.name.toLowerCase(),
          );
          if (existingByName) {
            policy = existingByName;
          } else if (!declareUnknown) {
            continue;
          } else {
            const rules = findLegacyRules(legacyForImport, identity.name);
            policy = {
              name: identity.name,
              declarationOnly: true,
              defaultActivation: 'enabled',
              workspaceOverrides: {},
              ...(rules.length > 0 ? { legacyPathRules: [...rules] } : {}),
            };
            snapshot.extensions[identity.id] = policy;
          }
        }
        if (
          !policy.declarationOnly &&
          policy.artifactGeneration !== undefined &&
          !(await this.extensionArtifactExists(policy))
        ) {
          delete policy.artifactGeneration;
          delete policy.preserveActivationOnNextInstall;
          policy.declarationOnly = true;
        }
        if (policy.name.toLowerCase() !== identity.name.toLowerCase()) {
          throw new ExtensionConflictError(
            `Extension id ${identity.id} belongs to "${policy.name}", not "${identity.name}".`,
          );
        }
        policies.push(policy);
      }
      if (policies.length === 0) {
        return { snapshot, updated: false };
      }
      for (const policy of policies) update(policy);
      this.updateLegacyProjectionRemainder(snapshot, legacyForRemainder);
      snapshot.generation += 1;
      await this.writeSnapshotUnlocked(snapshot);
      return { snapshot, updated: true };
    });
  }

  // 【補足】ポリシーに対応する拡張ディレクトリが extensionsDir に存在するか。完全一致が無ければ
  // 大文字小文字を無視して一覧から探す（大文字小文字を区別しないファイルシステムとの差を吸収するため【推測】）。
  private async extensionArtifactExists(
    policy: ExtensionPolicy,
  ): Promise<boolean> {
    const directory = policy.artifactDirectory ?? policy.name;
    if (await this.pathExists(path.join(this.extensionsDir, directory))) {
      return true;
    }
    let entries: string[];
    try {
      entries = await fsp.readdir(this.extensionsDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
    const normalizedName = directory.toLowerCase();
    return entries.some((entry) => entry.toLowerCase() === normalizedName);
  }

  private emptySnapshot(): ExtensionStoreSnapshot {
    return {
      version: 2,
      generation: 0,
      legacyProjectionHash: projectionHash({}),
      extensions: {},
    };
  }

  // 【補足】ロック無しで state.json を読む。ファイルが無ければ null、壊れていれば ExtensionStoreCorruptError。
  private async readSnapshotUnlocked(): Promise<ExtensionStoreSnapshot | null> {
    let content: string;
    try {
      content = await fsp.readFile(this.statePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
    return parseState(content, this.statePath);
  }

  // 【補足】旧形式の extension-enablement.json を読む。無ければ空オブジェクト、壊れていれば ExtensionStoreCorruptError。
  private async readLegacyProjection(): Promise<AllExtensionsEnablementConfig> {
    try {
      const projection: unknown = JSON.parse(
        await fsp.readFile(this.enablementPath, 'utf8'),
      );
      if (!validLegacyProjection(projection)) {
        throw new ExtensionStoreCorruptError(
          `Extension enablement projection has an invalid schema at ${this.enablementPath}.`,
        );
      }
      return projection;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
      if (error instanceof SyntaxError) {
        throw new ExtensionStoreCorruptError(
          `Extension enablement projection is corrupt at ${this.enablementPath}.`,
          { cause: error },
        );
      }
      throw error;
    }
  }

  // 【補足】state（V2）から旧形式の enablement 設定を生成する（旧 CLI が読める互換出力）。
  // 各拡張について: デフォルト無効なら "!/*"（全パス無効）、続けてレガシールール、最後にワークスペースごとの
  // 上書き（サブディレクトリを含まない完全一致ルール）を並べる。旧形式は後のルールほど優先される。
  // Object.create(null) はプロトタイプを持たないオブジェクトで、"__proto__" 等の拡張名でも安全に辞書として使える。
  private buildLegacyProjection(
    snapshot: ExtensionStoreSnapshot,
  ): AllExtensionsEnablementConfig {
    const projection = Object.create(null) as AllExtensionsEnablementConfig;
    const representedNames = new Set(
      Object.values(snapshot.extensions).map((policy) =>
        policy.name.toLowerCase(),
      ),
    );
    for (const [name, config] of Object.entries(
      snapshot.legacyProjectionRemainder ?? {},
    )) {
      if (representedNames.has(name.toLowerCase())) continue;
      projection[name] = { overrides: [...config.overrides] };
    }
    for (const policy of Object.values(snapshot.extensions)) {
      const overrides: string[] = [];
      if (policy.defaultActivation === 'disabled') overrides.push('!/*');
      overrides.push(...(policy.legacyPathRules ?? []));
      for (const [workspacePath, activation] of Object.entries(
        policy.workspaceOverrides,
      )) {
        const effective =
          activation === 'inherit' ? policy.defaultActivation : activation;
        overrides.push(
          Override.fromInput(
            effective === 'disabled' ? `!${workspacePath}` : workspacePath,
            false,
          ).output(),
        );
      }
      if (overrides.length > 0) projection[policy.name] = { overrides };
    }
    return projection;
  }

  // 【補足】legacy のうちストアにポリシーが無い拡張名のルールだけを remainder として snapshot に保存する。
  // 内容が変化したかどうかを返す（呼び出し側が保存の要否を判断するため）。
  private updateLegacyProjectionRemainder(
    snapshot: ExtensionStoreSnapshot,
    legacy: AllExtensionsEnablementConfig,
  ): boolean {
    const representedNames = new Set(
      Object.values(snapshot.extensions).map((policy) =>
        policy.name.toLowerCase(),
      ),
    );
    const remainder = Object.create(null) as AllExtensionsEnablementConfig;
    for (const [name, config] of Object.entries(legacy)) {
      if (representedNames.has(name.toLowerCase())) continue;
      remainder[name] = { overrides: [...config.overrides] };
    }
    const previous = snapshot.legacyProjectionRemainder ?? {};
    if (Object.keys(remainder).length > 0) {
      snapshot.legacyProjectionRemainder = remainder;
    } else {
      delete snapshot.legacyProjectionRemainder;
    }
    return projectionHash(previous) !== projectionHash(remainder);
  }

  // 【補足】外部で編集された enablement のルール（incomingRules）を既存ポリシーへ取り込む。
  // 1. ポリシーから本来生成されるはずのルール（generatedRules）を再現する（buildLegacyProjection と同じ規則）。
  // 2. incoming の各ルールについて:
  //    - 生成ルールと完全一致 → state で表現済みなので捨てる。
  //    - 同じパスで有効/無効だけ反転 → ユーザーが切り替えたとみなし、workspaceOverrides または
  //      defaultActivation を書き換えて捨てる（activationChanged = true）。
  //    - それ以外 → legacyPathRules として残す（戻り値 rules）。
  // consumed は同じ生成ルールを二重に照合しないための既使用インデックス集合。
  // なお defaultActivation を書き換えるのは「デフォルト無効（"!/*"）が反転された」場合（→ 'enabled'）だけ。
  // デフォルト有効の拡張に "!/*" が追加された場合は対応する生成ルールが無いので、legacyPathRules として残り、
  // getActivation() ではレガシールールとして全パス無効に効く。
  private importLegacyProjection(
    incomingRules: readonly string[],
    policy: ExtensionPolicy | undefined,
  ): { rules: string[]; activationChanged: boolean } {
    if (!policy) return { rules: [...incomingRules], activationChanged: false };
    const generatedRules: Array<{
      rule: Override;
      workspacePath?: string;
    }> = [];
    if (policy.defaultActivation === 'disabled') {
      generatedRules.push({
        rule: Override.fromFileRule('!/*'),
      });
    }
    for (const [workspacePath, activation] of Object.entries(
      policy.workspaceOverrides,
    )) {
      const effective =
        activation === 'inherit' ? policy.defaultActivation : activation;
      generatedRules.push({
        rule: Override.fromInput(
          effective === 'disabled' ? `!${workspacePath}` : workspacePath,
          false,
        ),
        workspacePath,
      });
    }
    let activationChanged = false;
    const consumed = new Set<number>();
    const rules = incomingRules.filter((rule) => {
      const incoming = Override.fromFileRule(rule);
      const exactIndex = generatedRules.findIndex(
        (generated, index) =>
          !consumed.has(index) && generated.rule.isEqualTo(incoming),
      );
      if (exactIndex >= 0) {
        consumed.add(exactIndex);
        return false;
      }
      const oppositeIndex = generatedRules.findIndex(
        (generated, index) =>
          !consumed.has(index) &&
          generated.rule.baseRule === incoming.baseRule &&
          generated.rule.includeSubdirs === incoming.includeSubdirs &&
          generated.rule.isDisable !== incoming.isDisable,
      );
      if (oppositeIndex < 0) return true;
      consumed.add(oppositeIndex);
      const opposite = generatedRules[oppositeIndex];
      if (opposite.workspacePath) {
        policy.workspaceOverrides[opposite.workspacePath] = incoming.isDisable
          ? 'disabled'
          : 'enabled';
      } else {
        policy.defaultActivation = 'enabled';
      }
      activationChanged = true;
      return false;
    });
    return { rules, activationChanged };
  }

  // 【補足】state.json の書き込み（コミットポイント）。手順:
  // 1. 実行中ターンの読み取りリースが無いことを確認（あれば ExtensionStoreInUseError）。
  // 2. 現在の state.json を state.previous.json にバックアップ（破損時の復旧用）。
  // 3. 新しい state.json をアトミックに書く（一時ファイル → rename。mode 0o600 で本人のみ読み書き可、
  //    noFollow でシンボリックリンク経由の書き込みを拒否）。
  // 4. 互換用の enablement ファイルを書く（失敗しても無視。次回アクセスで修復）。
  private async writeSnapshotUnlocked(
    snapshot: ExtensionStoreSnapshot,
  ): Promise<void> {
    await assertNoExtensionTurnReaders(this.storeDir);
    await this.prepareDirectories();
    const projection = this.buildLegacyProjection(snapshot);
    snapshot.legacyProjectionHash = projectionHash(projection);
    try {
      const previous = parseState(
        await fsp.readFile(this.statePath, 'utf8'),
        this.statePath,
      );
      await atomicWriteJSON(this.previousStatePath, previous, {
        mode: 0o600,
        forceMode: true,
        noFollow: true,
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    await atomicWriteJSON(this.statePath, snapshot, {
      mode: 0o600,
      forceMode: true,
      noFollow: true,
    });
    try {
      await this.writeLegacyProjectionUnlocked(snapshot, projection);
    } catch {
      // state.json is the commit point. A later V2-aware store access repairs
      // a stale projection instead of reporting a mutation failure after the
      // authoritative state has already changed.
      // state.json がコミットポイント。正となる状態がすでに変わった後で変更失敗を報告するのではなく、
      // 後で V2 対応のストアアクセスが古くなった投影を修復する。
    }
  }

  private async writeLegacyProjectionUnlocked(
    snapshot: ExtensionStoreSnapshot,
    projection = this.buildLegacyProjection(snapshot),
  ): Promise<void> {
    await atomicWriteJSON(this.enablementPath, projection, {
      mode: 0o600,
      forceMode: true,
      noFollow: true,
    });
  }

  // 【補足】enablement ファイルの mtime が state.json より新しいか（ナノ秒比較）。どちらかが無ければ false。
  // mtime が完全に同じなら、どちらが正しいか判断できないので破損扱いで例外にする。
  private async legacyProjectionIsNewerThanState(): Promise<boolean> {
    try {
      const [state, projection] = await Promise.all([
        fsp.stat(this.statePath, { bigint: true }),
        fsp.stat(this.enablementPath, { bigint: true }),
      ]);
      if (projection.mtimeNs === state.mtimeNs) {
        throw new ExtensionStoreCorruptError(
          `Extension store state and projection disagree at the same timestamp in ${this.storeDir}.`,
        );
      }
      return projection.mtimeNs > state.mtimeNs;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }

  // 【補足】ストア用ディレクトリを作成し、権限を 0o700（本人のみ）に揃え、ロックファイルを 0o600 で用意する。
  // 他ユーザーから拡張の状態やジャーナルを読まれたり改ざんされたりしないためのセキュリティ対策。
  private async prepareDirectories(): Promise<void> {
    await fsp.mkdir(this.extensionsDir, { recursive: true, mode: 0o700 });
    await fsp.mkdir(this.storeDir, { recursive: true, mode: 0o700 });
    const privateDirectories = [
      this.storeDir,
      ...STORE_TRANSACTION_DIRS.map((directory) =>
        path.join(this.storeDir, directory),
      ),
    ];
    await Promise.all(
      privateDirectories.slice(1).map((directory) =>
        fsp.mkdir(directory, {
          recursive: true,
          mode: 0o700,
        }),
      ),
    );
    await Promise.all(
      privateDirectories.map((directory) => fsp.chmod(directory, 0o700)),
    );
    const handle = await fsp.open(this.lockPath, 'a', 0o600);
    try {
      await handle.chmod(0o600);
    } finally {
      await handle.close();
    }
  }

  // 【補足】ストアの排他ロック。2 段構え:
  // 1. プロセス内: async-mutex の runExclusive（同じ storeDir への並行 async 処理を直列化）。
  // 2. プロセス間: proper-lockfile（lock.lock ディレクトリを作るロック）。stale=60 秒で放置ロックを奪取可能、
  //    update=5 秒ごとに mtime を更新して生存を示す。最大 60 回リトライしても取れなければ ExtensionStoreBusyError。
  // ロック取得後、run() の前に必ず「state.json の破損復旧」と「未完了トランザクションの復旧」を行う。
  // finally で必ずロックを解放する（解放失敗はログのみ）。
  private async withLock<T>(run: () => Promise<T>): Promise<T> {
    return await getStoreMutex(this.storeDir).runExclusive(async () => {
      await this.prepareDirectories();
      let release: () => Promise<void>;
      try {
        release = await lockfile.lock(this.lockPath, {
          stale: 60_000,
          update: 5_000,
          retries: {
            retries: 60,
            factor: 1.2,
            minTimeout: 50,
            maxTimeout: 500,
            randomize: true,
          },
          onCompromised: (err) => {
            debugLogger.warn('extension store lock compromised:', err);
          },
        });
      } catch (error) {
        throw new ExtensionStoreBusyError(this.storeDir, { cause: error });
      }
      try {
        await this.recoverCorruptStateUnlocked();
        await this.recoverTransactionsUnlocked();
        return await run();
      } finally {
        try {
          await release();
        } catch (error) {
          debugLogger.warn('Failed to release extension store lock:', error);
        }
      }
    });
  }

  // 【補足】commitArtifact() の入力パス検証。配置先は extensionsDir の直下の子、staging は storeDir/staging の直下の子
  // でなければならない（任意パスの削除・上書きを防ぐ）。uninstall では staging を受け付けない。
  private assertArtifactPaths(input: CommitExtensionArtifactInput): void {
    this.assertArtifactDestination(input.destinationDirectory);
    if (input.operation === 'uninstall') {
      if (input.stagingDirectory !== undefined) {
        throw new Error('Uninstall does not accept a staging directory.');
      }
      return;
    }
    if (!input.stagingDirectory) {
      throw new Error(`${input.operation} requires a staging directory.`);
    }
    const stagingRoot = path.resolve(this.storeDir, 'staging');
    const staging = path.resolve(input.stagingDirectory);
    if (path.dirname(staging) !== stagingRoot) {
      throw new Error('Extension staging directory is outside the store.');
    }
  }

  private assertArtifactDestination(destinationDirectory: string): void {
    const extensionsRoot = path.resolve(this.extensionsDir);
    const destination = path.resolve(destinationDirectory);
    if (
      path.dirname(destination) !== extensionsRoot ||
      destination === extensionsRoot
    ) {
      throw new Error('Extension destination must be a direct child.');
    }
  }

  private async pathExists(filePath: string): Promise<boolean> {
    try {
      await fsp.access(filePath);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }

  /** Pending transactions in replay order, shared by recovery and the commit
   *  guard: newest transaction first. The ordering key must be one a pass
   *  cannot move itself - marking a journal rewrites its mtime - so the
   *  store-wide targetGeneration decides, and journals of one generation fall
   *  back to the order key stamped when the journal was first seen. A
   *  comparator switching keys on a pairwise property is not a valid ordering
   *  at all. The live guard cannot stack two rollback-owed journals for one
   *  destination; this orders the stacks a copied or older-build store can
   *  still carry on disk.
   *
   *  日本語
   *  未処理トランザクションを再実行順（新しいトランザクションが先）に並べて返す。復旧処理とコミット時のガードで共用する。
   *  並び順のキーは、パス自身が動かせないものでなければならない（ジャーナルに印を付けると mtime が書き換わる）。
   *  そのためストア全体で一意な targetGeneration で決め、同一世代のジャーナル同士は、そのジャーナルを最初に
   *  観測したときに刻んだ順序キーで決める。ペアごとの性質でキーを切り替える比較関数は、そもそも正しい順序関係にならない。
   *  稼働中のガードは 1 つの配置先にロールバック待ちのジャーナルを 2 つ積ませないが、
   *  これはコピーされたストアや旧ビルドのストアがディスク上にまだ持ちうる積み重なりを順序付けるためのもの。
   *  【補足】壊れたジャーナルは readRecoverableJournalUnlocked() 内で隔離され、ここでは読み飛ばされる。 */
  private async orderedPendingTransactions(
    transactionsDir: string,
  ): Promise<
    Array<{ journalPath: string; journal: ExtensionTransactionJournal }>
  > {
    const names = await fsp.readdir(transactionsDir);
    const pending: Array<{
      journalPath: string;
      journal: ExtensionTransactionJournal;
      targetGeneration: number;
      orderMs: number;
    }> = [];
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const journalPath = path.join(transactionsDir, name);
      const journal = await this.readRecoverableJournalUnlocked(journalPath);
      if (!journal) continue;
      const stats = await lstatOrNull(journalPath);
      if (!stats) continue;
      let orderMs = journal.orderMs;
      if (orderMs === undefined) {
        // Stamp once, from the only evidence this store has about which of two
        // same-generation journals was written later; after that no pass reads
        // the mtime, so marking cannot reorder. Whole ms, as the schema holds.
        // 同一世代の 2 つのジャーナルのどちらが後に書かれたかについて、このストアが持つ唯一の証拠（mtime）から
        // 一度だけ刻む。以後どのパスも mtime を読まないので、印付けで順序が入れ替わることはない。
        // スキーマに合わせて整数ミリ秒にする。
        orderMs = Math.floor(Number(stats.mtimeMs));
        journal.orderMs = orderMs;
        try {
          await atomicWriteJSON(journalPath, journal, {
            mode: 0o600,
            forceMode: true,
            noFollow: true,
          });
        } catch (error: unknown) {
          debugLogger.warn(
            'extension transaction order key not persisted:',
            error,
          );
        }
      }
      pending.push({
        journalPath,
        journal,
        targetGeneration: journal.targetGeneration,
        orderMs,
      });
    }
    pending.sort(
      (left, right) =>
        right.targetGeneration - left.targetGeneration ||
        right.orderMs - left.orderMs,
    );
    return pending;
  }

  // 【補足】未完了トランザクションの復旧（withLock() のたびに実行）。手順:
  // 1. ジャーナルを新しい順に並べ、配置先ディレクトリごとにグループ化する。
  // 2. 各グループを新しい順に処理:
  //    - 解決済み（コミット済み等）→ 期限が来ていれば後片付けだけ行う（ロックで失敗したら cleanup 待ちの印）。
  //    - 同グループの新しいジャーナルが先送り（decided）された → 古い方も同じ理由で印を付けて待たせる。
  //    - ロールバック阻止中で再試行期限前 → 配置先が実質復元済みなら待機扱い、そうでなければ拒否例外。
  //    - それ以外 → ロールバックを試みる。失敗したら held/fault を分類して記録する。
  // 3. ロールバック試行で発生した最初のエラーを最後に投げる（他のグループの復旧は続行してから）。
  //    ただし待機枠中の拒否（windowRefusal）と印の書き込み失敗は、その場で即座に投げる。
  private async recoverTransactionsUnlocked(): Promise<void> {
    const transactionsDir = path.join(this.storeDir, 'transactions');
    // One allowance per recovery pass, so stacked journals cannot multiply it.
    // 再試行の許容量は復旧パスごとに 1 つ。積み重なったジャーナルによって何倍にも増えないようにする。
    const budget: LockRetryBudget = { remainingMs: LOCK_RETRY_BUDGET_MS };
    const snapshot = await this.readSnapshotUnlocked();
    const groups = new Map<
      string,
      Array<{ journalPath: string; journal: ExtensionTransactionJournal }>
    >();
    for (const entry of await this.orderedPendingTransactions(
      transactionsDir,
    )) {
      const destination = path.resolve(entry.journal.destinationDirectory);
      if (!groups.has(destination)) groups.set(destination, []);
      groups.get(destination)!.push(entry);
    }
    let firstUnrecoverable: unknown = null;
    for (const journals of groups.values()) {
      let decided: 'held' | 'fault' | null = null;
      for (const { journalPath, journal } of journals) {
        if (isTransactionResolved(journal, snapshot)) {
          if (this.retryDue(journal)) {
            try {
              await this.removeTransactionTeardown(
                journal,
                journalPath,
                budget,
              );
            } catch (error: unknown) {
              if (isDirectoryLockError(error)) {
                await this.recordPendingStep(
                  journal,
                  journalPath,
                  'cleanup',
                  'held',
                );
              }
            }
          }
          continue;
        }
        if (decided !== null) {
          // A newer journal of this destination still owes its restore, so this
          // older one waits, marked under the same reason: applying an older
          // rollback first would leave the destination below the generation
          // the newer transaction was moving to.
          // この配置先の新しいジャーナルがまだ復元を終えていないので、古い方は同じ理由の印を付けて待たせる。
          // 古いロールバックを先に適用すると、配置先が新しいトランザクションの移行先世代より古い状態になってしまう。
          if (
            !(await this.recordPendingStep(
              journal,
              journalPath,
              'rollback',
              decided,
            ))
          ) {
            throw lockErrorFor(journal.backupDirectory);
          }
          continue;
        }
        if (journal.rollbackBlocked && !this.retryDue(journal)) {
          // A fault is no evidence the restore got anywhere, so only a held
          // step may be absorbed on the strength of its top-level entries.
          // 障害（fault）は復元がどこまで進んだかの証拠にならない。したがってトップレベルのエントリが揃っている
          // ことを根拠に待機扱いにしてよいのは、保持（held）で止まっている手順だけである。
          if (
            journal.rollbackHeld === false ||
            !(await this.canRetryRollback(journal))
          ) {
            throw this.windowRefusal(journal);
          }
          decided = journal.rollbackHeld ? 'held' : 'fault';
          continue;
        }
        try {
          if (!(await this.attemptRollback(journal, journalPath, budget))) {
            decided = 'held';
          }
        } catch (error: unknown) {
          decided = await this.classifyJournal(journal, journalPath, error);
          if (firstUnrecoverable === null) firstUnrecoverable = error;
        }
      }
    }
    if (firstUnrecoverable !== null) throw firstUnrecoverable;
  }

  /** Note why the owed step is blocked after `attemptRollback` throws: 'held'
   *  when a holder may let go, 'fault' otherwise. No answer removes the journal
   *  from the scan - only an unparseable file is quarantined, and that is
   *  decided where the file is read.
   *
   *  日本語
   *  `attemptRollback` が例外を投げた後、残りの手順がなぜ阻まれているかを記録する。保持者がいずれ手放しうるなら
   *  'held'、そうでなければ 'fault'。どちらの答えでもジャーナルは走査対象から外れない。隔離されるのはパースできない
   *  ファイルだけで、それはファイルを読む箇所で判断される。 */
  private async classifyJournal(
    journal: ExtensionTransactionJournal,
    journalPath: string,
    error: unknown,
  ): Promise<'held' | 'fault'> {
    if (error instanceof ExtensionDirectoryLockedError) return 'held';
    if (isDirectoryLockError(error)) throw error;
    // Rollback completed but teardown failed: cleanupPending is on disk and
    // rethrowing keeps the journal as the owner of its residue.
    // ロールバックは完了したが後片付けに失敗した場合: cleanupPending がディスクに記録済みなので、
    // 再スローしてジャーナルを残骸の所有者のままにしておく。
    if (await this.journalCleanupPendingOnDisk(journalPath)) throw error;
    // A failed attempt is evidence about the operation, not about the journal
    // file: keep it in the scan, where it remains the only owner of the
    // rollback and staging trees, and record the owed step so a later pass
    // retries it under the window and a refusal can name it.
    // 試行の失敗は操作についての証拠であって、ジャーナルファイルについての証拠ではない。だからジャーナルを
    // 走査対象に残し（ロールバックツリーとステージングツリーの唯一の所有者であり続ける）、残りの手順を記録する。
    // こうすれば後のパスが待機枠の下で再試行でき、拒否時にもその手順を示せる。
    if (
      !(await this.recordPendingStep(journal, journalPath, 'rollback', 'fault'))
    ) {
      throw error;
    }
    return 'fault';
  }

  // 【補足】メモリ上のコピーではなく、ディスク上のジャーナルに cleanupPending が記録されているかを読み直して確認する。
  private async journalCleanupPendingOnDisk(
    journalPath: string,
  ): Promise<boolean> {
    try {
      const text = await fsp.readFile(journalPath, 'utf8');
      return Boolean(JSON.parse(text).cleanupPending);
    } catch {
      return false;
    }
  }

  /** The refusal for a blocked rollback whose retry could not leave a loadable
   *  artifact: never a held-handle diagnosis for a journal that records a fault;
   *  one written before that record existed keeps the platform rule.
   *
   *  日本語
   *  再試行しても読み込み可能なアーティファクトを残せない、阻止中のロールバックに対する拒否エラーを作る。
   *  障害（fault）を記録しているジャーナルに対しては決して「ハンドルが掴まれている」という診断を返さない。
   *  その記録の導入前に書かれたジャーナルは、従来どおりプラットフォームで判断する（Windows なら DirectoryLocked）。 */
  private windowRefusal(journal: ExtensionTransactionJournal): Error {
    return journal.rollbackHeld !== false && process.platform === 'win32'
      ? new ExtensionDirectoryLockedError(journal.destinationDirectory)
      : new ExtensionConflictError(
          `Extension transaction ${journal.transactionId} for ${journal.destinationDirectory} is still unresolved.`,
        );
  }

  /** Rolls a journal back and tears it down, reporting whether the transaction
   *  is now gone. A lock-defeated restore that got its mark and can still
   *  recover returns false - deferred, not resolved. A non-lock failure,
   *  an un-landable marker, and a restore that cannot leave a loadable
   *  artifact all throw - the recovery loop decides whether to quarantine.
   *
   *  日本語
   *  ジャーナルをロールバックして後片付けし、トランザクションが消えたかどうかを返す。ロックで復元が阻まれたが
   *  印は付けられ、なお回復可能なら false（解決ではなく先送り）。ロック以外の失敗、印を書き込めない場合、
   *  読み込み可能なアーティファクトを残せない復元は、いずれも例外を投げる。隔離するかどうかは復旧ループが決める。 */
  private async attemptRollback(
    journal: ExtensionTransactionJournal,
    journalPath: string,
    budget: LockRetryBudget,
  ): Promise<boolean> {
    try {
      await this.rollbackJournal(journal, budget);
      await this.finishRollback(journal, journalPath, budget);
      return true;
    } catch (error: unknown) {
      if (!isDirectoryLockError(error)) throw error;
      debugLogger.warn('extension transaction rollback blocked:', error);
      // Marked before anything decides, so even a rollback that ends in
      // refusal has its window and later passes reject from the window check.
      // 何かを判断する前に印を付ける。こうすれば拒否で終わるロールバックにも待機枠が設定され、
      // 後のパスは（重いロールバックを再実行せず）待機枠のチェックで拒否できる。
      if (
        !(await this.recordPendingStep(
          journal,
          journalPath,
          'rollback',
          'held',
        ))
      ) {
        throw error;
      }
      if (!(await this.canRetryRollback(journal))) {
        // The raw errno stays honest off Windows, where it may not be a hold.
        // Windows 以外では EPERM/EBUSY が保持を意味するとは限らないので、元の errno をそのまま投げるのが正直な報告になる。
        throw process.platform === 'win32'
          ? new ExtensionDirectoryLockedError(journal.destinationDirectory, {
              cause: error,
            })
          : error;
      }
      return false;
    }
  }

  /** Whether retrying this rollback can still leave a loadable artifact: the
   *  destination already carries the backup's top-level entries, so the owed
   *  restore is effectively complete and any extra path is the disclosed
   *  residue a later prune clears. An unreadable side or an empty artifact
   *  answers "no" - existence is not integrity.
   *
   *  日本語
   *  このロールバックを再試行して、なお読み込み可能なアーティファクトを残せるかどうか。配置先がすでにバックアップの
   *  トップレベルエントリを（同じ種類で）すべて持っていれば、残りの復元は実質完了しており、余分なパスは後の prune で
   *  消える既知の残骸とみなせる。どちらかが読めない場合や空のアーティファクトなら「不可」と答える（存在は完全性ではない）。 */
  private async canRetryRollback(
    journal: ExtensionTransactionJournal,
  ): Promise<boolean> {
    const [backup, destination] = await Promise.all([
      this.topLevelEntries(journal.backupDirectory),
      this.topLevelEntries(journal.destinationDirectory),
    ]);
    if (!backup || !destination) return false;
    if (backup.size === 0) return false;
    for (const [name, kind] of backup) {
      if (destination.get(name) !== kind) return false;
    }
    return true;
  }

  /** The directory's top-level name to kind map, or undefined if unreadable. （ディレクトリ直下の「名前 → 種類（link/dir/file）」のマップ。読めなければ undefined。） */
  private async topLevelEntries(
    directory: string,
  ): Promise<Map<string, 'link' | 'dir' | 'file'> | undefined> {
    try {
      const entries = await fsp.readdir(directory, { withFileTypes: true });
      return new Map(entries.map((entry) => [entry.name, entryKind(entry)]));
    } catch {
      return undefined;
    }
  }

  /** Whether the persisted retry deadline on the owed step has come due. （残っている手順について保存済みの再試行期限が到来したかどうか。） */
  // 【補足】残り時間が ROLLBACK_RETRY_DELAY_MS を超えている場合も「期限到来」扱いにする。
  // システム時計が巻き戻ると期限が異常に遠くなり、永久に再試行されなくなるのを防ぐため。
  private retryDue(journal: ExtensionTransactionJournal): boolean {
    const remainingMs = (journal.rollbackRetryAt ?? 0) - Date.now();
    return remainingMs <= 0 || remainingMs > ROLLBACK_RETRY_DELAY_MS;
  }

  /** Persists the step a later operation must retry. Returns whether the marker
   *  landed. `reason` decides who a later refusal blames; a failed restore waits
   *  one window either way, since an unclassified errno is no evidence that
   *  repeating a tree-sized copy is free.
   *
   *  日本語
   *  後の操作が再試行すべき手順をジャーナルに保存する。印が書き込めたかどうかを返す。`reason` は後の拒否で
   *  誰のせいにするか（保持か障害か）を決める。失敗した復元はどちらの理由でも 1 待機枠だけ待つ。分類できない
   *  errno は、ツリー全体の再コピーを繰り返しても無害だという証拠にはならないため。
   *  【補足】pendingStep='rollback' なら rollbackBlocked/rollbackHeld/期限を、'cleanup' なら cleanupPending を設定し、
   *  反対側のフィールドは undefined にする（JSON 化で消える）。 */
  private async recordPendingStep(
    journal: ExtensionTransactionJournal,
    journalPath: string,
    pendingStep: 'rollback' | 'cleanup',
    reason: 'held' | 'fault',
  ): Promise<boolean> {
    const rollbackBlocked = pendingStep === 'rollback' ? true : undefined;
    const cleanupPending = pendingStep === 'cleanup' ? true : undefined;
    const rollbackRetryAt =
      pendingStep === 'rollback' || reason === 'held'
        ? Date.now() + ROLLBACK_RETRY_DELAY_MS
        : undefined;
    const rollbackHeld =
      pendingStep === 'rollback' ? reason === 'held' : undefined;
    try {
      await atomicWriteJSON(
        journalPath,
        {
          ...journal,
          rollbackBlocked,
          cleanupPending,
          rollbackRetryAt,
          rollbackHeld,
        },
        { mode: 0o600, forceMode: true, noFollow: true },
      );
    } catch (writeError) {
      debugLogger.warn(
        'extension transaction marker not persisted:',
        writeError,
      );
      return false;
    }
    // Keep the caller's copy in step with disk: the same pass reads these back
    // when it decides whether an older journal of this destination may proceed.
    // 呼び出し側のコピー（メモリ上のオブジェクト）をディスクと同期させる。同じパスの中で、この配置先の
    // 古いジャーナルを進めてよいか判断するときにこれらの値を読み返すため。
    journal.rollbackBlocked = rollbackBlocked;
    journal.cleanupPending = cleanupPending;
    journal.rollbackRetryAt = rollbackRetryAt;
    journal.rollbackHeld = rollbackHeld;
    return true;
  }

  /** A destination with an unresolved transaction must not stack another. （未解決のトランザクションがある配置先に、別のトランザクションを積み重ねてはならない。） */
  // 【補足】commitArtifact() から呼ばれる。同じ配置先の未解決ジャーナルがあれば、その場でロールバックを試み、
  // 解決できなければ例外（windowRefusal または元のエラー）で新しいトランザクションの開始を拒否する。
  // 構造は recoverTransactionsUnlocked() の 1 グループ分と同様。
  private async assertNoPendingTransaction(
    destinationDirectory: string,
  ): Promise<void> {
    const transactionsDir = path.join(this.storeDir, 'transactions');
    const snapshot = await this.readSnapshotUnlocked();
    const resolvedDestination = path.resolve(destinationDirectory);
    const budget: LockRetryBudget = { remainingMs: LOCK_RETRY_BUDGET_MS };
    let decided: 'held' | 'fault' | null = null;
    let deferredJournal: ExtensionTransactionJournal | null = null;
    for (const {
      journalPath,
      journal,
    } of await this.orderedPendingTransactions(transactionsDir)) {
      if (
        path.resolve(journal.destinationDirectory) !== resolvedDestination ||
        isTransactionResolved(journal, snapshot)
      ) {
        continue;
      }
      if (decided !== null) {
        if (
          !(await this.recordPendingStep(
            journal,
            journalPath,
            'rollback',
            decided,
          ))
        ) {
          throw lockErrorFor(journal.backupDirectory);
        }
        continue;
      }
      try {
        if (!(await this.attemptRollback(journal, journalPath, budget))) {
          decided = 'held';
          deferredJournal = journal;
        }
      } catch (error: unknown) {
        await this.classifyJournal(journal, journalPath, error);
        throw error;
      }
    }
    if (decided !== null) {
      // Still blocked after a fresh attempt, so the diagnosis is current.
      // 新たに試行してもなお阻まれているので、この診断は現時点のものとして正しい。
      throw this.windowRefusal(deferredJournal!);
    }
  }

  // 【補足】state.json が壊れている、または存在しない場合の復旧（正常に読めればすぐ return）。
  // 候補: (a) phase='state_committed' のジャーナルの targetSnapshot、(b) state.previous.json。
  // 最も世代の大きい候補で state.json と enablement を書き直す。
  // 候補が無く、state も previous も単に存在しない（初回起動）なら何もしない。それ以外は破損として例外。
  private async recoverCorruptStateUnlocked(): Promise<void> {
    let stateMissing = false;
    try {
      const snapshot = await this.readSnapshotUnlocked();
      if (snapshot) return;
      stateMissing = true;
    } catch (error) {
      if (!(error instanceof ExtensionStoreCorruptError)) throw error;
    }

    const candidates: Array<{
      snapshot: ExtensionStoreSnapshot;
      recoveryGeneration: number;
    }> = [];
    const transactionsDir = path.join(this.storeDir, 'transactions');
    for (const name of await fsp.readdir(transactionsDir)) {
      if (!name.endsWith('.json')) continue;
      const journal = await this.readRecoverableJournalUnlocked(
        path.join(transactionsDir, name),
      );
      if (journal?.phase === 'state_committed') {
        candidates.push({
          snapshot: journal.targetSnapshot,
          recoveryGeneration: journal.targetGeneration,
        });
      }
    }

    let backupError: unknown;
    try {
      const previous = parseState(
        await fsp.readFile(this.previousStatePath, 'utf8'),
        this.previousStatePath,
      );
      candidates.push({
        snapshot: previous,
        recoveryGeneration: previous.generation,
      });
    } catch (error) {
      backupError = error;
    }

    const latest = candidates.sort(
      (left, right) => right.recoveryGeneration - left.recoveryGeneration,
    )[0];
    if (latest) {
      const recovered = {
        ...latest.snapshot,
        generation: latest.recoveryGeneration,
      };
      await atomicWriteJSON(this.statePath, recovered, {
        mode: 0o600,
        forceMode: true,
        noFollow: true,
      });
      await this.writeLegacyProjectionUnlocked(recovered);
      return;
    }
    if (
      stateMissing &&
      (backupError as NodeJS.ErrnoException | undefined)?.code === 'ENOENT'
    ) {
      return;
    }
    throw new ExtensionStoreCorruptError(
      `Extension store state and recovery data are corrupt at ${this.storeDir}.`,
      { cause: backupError },
    );
  }

  // 【補足】ジャーナルを読み、全フィールドの型・値域、世代の整合（target = previous + 1）、targetSnapshot のスキーマ、
  // 記録パスの安全性を検証する。どれかが不正なら ExtensionStoreCorruptError（呼び出し側で隔離される）。
  private async readJournalUnlocked(
    journalPath: string,
  ): Promise<ExtensionTransactionJournal> {
    try {
      const journal = JSON.parse(
        await fsp.readFile(journalPath, 'utf8'),
      ) as ExtensionTransactionJournal;
      if (
        journal.version !== 1 ||
        !/^[a-zA-Z0-9-]{1,128}$/.test(journal.transactionId) ||
        !['install', 'update', 'uninstall'].includes(journal.operation) ||
        !['prepared', 'artifact_swapped', 'state_committed'].includes(
          journal.phase,
        ) ||
        (journal.swapStrategy !== undefined &&
          !['rename', 'copy'].includes(journal.swapStrategy)) ||
        (journal.rollbackBlocked !== undefined &&
          typeof journal.rollbackBlocked !== 'boolean') ||
        (journal.cleanupPending !== undefined &&
          typeof journal.cleanupPending !== 'boolean') ||
        (journal.rollbackRetryAt !== undefined &&
          (!Number.isSafeInteger(journal.rollbackRetryAt) ||
            (journal.rollbackRetryAt as number) < 0)) ||
        (journal.rollbackHeld !== undefined &&
          typeof journal.rollbackHeld !== 'boolean') ||
        (journal.orderMs !== undefined &&
          (!Number.isSafeInteger(journal.orderMs) ||
            (journal.orderMs as number) < 0)) ||
        !Number.isSafeInteger(journal.previousGeneration) ||
        journal.targetGeneration !== journal.previousGeneration + 1
      ) {
        throw new Error('invalid transaction journal schema');
      }
      journal.targetSnapshot = parseState(
        JSON.stringify(journal.targetSnapshot),
        journalPath,
      );
      if (journal.targetSnapshot.generation !== journal.targetGeneration) {
        throw new Error('transaction target generation does not match');
      }
      this.assertRecoveredJournalPaths(journal, journalPath);
      return journal;
    } catch (error) {
      if (error instanceof ExtensionStoreCorruptError) throw error;
      throw new ExtensionStoreCorruptError(
        `Extension transaction journal is corrupt at ${journalPath}.`,
        { cause: error },
      );
    }
  }

  // 【補足】壊れたジャーナルは隔離して undefined を返す（走査を続けられるように）。隔離にも失敗したら例外。
  private async readRecoverableJournalUnlocked(
    journalPath: string,
  ): Promise<ExtensionTransactionJournal | undefined> {
    try {
      return await this.readJournalUnlocked(journalPath);
    } catch (error) {
      if (!(error instanceof ExtensionStoreCorruptError)) throw error;
      const quarantined = await quarantineJournal(journalPath, error);
      if (!quarantined) {
        throw new ExtensionStoreCorruptError(
          `Extension transaction journal is corrupt and could not be quarantined at ${journalPath}.`,
          { cause: error },
        );
      }
      return undefined;
    }
  }

  // 【補足】ジャーナルのパスがすべてストア管理下（extensionsDir / rollback / staging / transactions の直下）にあり、
  // operation と staging の有無が整合しているかを検証する。改ざんされたジャーナルによる任意パス削除を防ぐ。
  private assertRecoveredJournalPaths(
    journal: ExtensionTransactionJournal,
    journalPath: string,
  ): void {
    const extensionsRoot = path.resolve(this.extensionsDir);
    const rollbackRoot = path.resolve(this.storeDir, 'rollback');
    const stagingRoot = path.resolve(this.storeDir, 'staging');
    const transactionsRoot = path.resolve(this.storeDir, 'transactions');
    if (
      path.dirname(path.resolve(journalPath)) !== transactionsRoot ||
      path.basename(journalPath) !== `${journal.transactionId}.json` ||
      path.dirname(path.resolve(journal.destinationDirectory)) !==
        extensionsRoot ||
      path.dirname(path.resolve(journal.backupDirectory)) !== rollbackRoot ||
      (journal.stagingDirectory !== undefined &&
        path.dirname(path.resolve(journal.stagingDirectory)) !== stagingRoot) ||
      (journal.operation === 'uninstall' &&
        journal.stagingDirectory !== undefined) ||
      (journal.operation !== 'uninstall' && !journal.stagingDirectory)
    ) {
      throw new UnsafeRecoveredJournalError(
        `Extension transaction ${journal.transactionId} contains unsafe paths.`,
      );
    }
  }

  /** Enumerates only a real directory: `readdir` follows a link at the root. （実ディレクトリだけを列挙する。`readdir` はルートがリンクだとリンク先を辿ってしまうため。） */
  // 【補足】ルートがシンボリックリンクや非ディレクトリなら undefined を返し、リンク先の中身を誤って操作しないようにする。
  private async readRealDirectory(
    directory: string,
  ): Promise<Dirent[] | undefined> {
    const stats = await lstatOrNull(directory);
    if (!stats?.isDirectory()) return undefined;
    return await fsp.readdir(directory, { withFileTypes: true });
  }

  // 【補足】copy 戦略の後処理。配置先にあって参照元（staging またはバックアップ）に無いエントリを再帰的に削除し、
  // 配置先の内容を参照元と一致させる（rename なら不要な作業）。
  private async pruneStalePaths(
    stagingDirectory: string,
    destinationDirectory: string,
    budget: LockRetryBudget,
  ): Promise<void> {
    const entries = await this.readRealDirectory(destinationDirectory);
    if (!entries) return;
    for (const entry of entries) {
      const destination = path.join(destinationDirectory, entry.name);
      const staged = path.join(stagingDirectory, entry.name);
      const stagedStats = await lstatOrNull(staged);
      if (!stagedStats) {
        await this.removeWithRetry(destination, budget);
        continue;
      }
      if (stagedStats.isDirectory() && entry.isDirectory()) {
        await this.pruneStalePaths(staged, destination, budget);
      }
    }
  }

  /** Removes what `fsp.cp` cannot replace, so the copy ahead of the prune runs. （`fsp.cp` が置き換えられないもの（種類の異なるエントリ）を削除し、prune の前のコピーが通るようにする。） */
  // 【補足】例: 配置先ではファイルだが参照元ではディレクトリ、のように種類が食い違うエントリは cp で上書きできないので先に消す。
  private async removeKindConflicts(
    referenceDirectory: string,
    destinationDirectory: string,
    budget: LockRetryBudget,
  ): Promise<void> {
    const entries = await this.readRealDirectory(destinationDirectory);
    if (!entries) return;
    for (const entry of entries) {
      const destination = path.join(destinationDirectory, entry.name);
      const reference = path.join(referenceDirectory, entry.name);
      const referenceStats = await lstatOrNull(reference);
      if (!referenceStats) continue;
      if (entryKind(referenceStats) !== entryKind(entry)) {
        await this.removeWithRetry(destination, budget);
        continue;
      }
      if (referenceStats.isDirectory()) {
        await this.removeKindConflicts(reference, destination, budget);
      }
    }
  }

  private async emptyDirectory(
    directory: string,
    budget: LockRetryBudget,
  ): Promise<void> {
    const entries = await this.readRealDirectory(directory);
    if (!entries) {
      // A linked root: unlink it instead of emptying what it points at.
      // ルートがリンク: リンク先を空にするのではなく、リンク自体を外す。
      await this.removeWithRetry(directory, budget);
      return;
    }
    for (const entry of entries) {
      await this.removeWithRetry(path.join(directory, entry.name), budget);
    }
  }

  /** A linked or non-directory root fails every copy over it, so replace it. （リンクや非ディレクトリのルートの上にはどのコピーも失敗するので、削除して置き換えられるようにする。） */
  private async removeNonDirectoryRoot(
    directory: string,
    budget: LockRetryBudget,
  ): Promise<void> {
    const stats = await lstatOrNull(directory);
    if (stats && !stats.isDirectory()) {
      await this.removeWithRetry(directory, budget);
    }
  }

  /**
   * Runs a filesystem step, retrying the lock errors the rename path absorbs.
   * The sleeps come out of a shared budget, so a tree whose entries are each
   * held retries each of them once instead of four times.
   *
   * 日本語
   * ファイルシステム操作を実行し、rename 経路でも吸収しているロックエラー（EPERM/EBUSY）なら再試行する。
   * スリープ時間は共有の予算から差し引くので、各エントリが掴まれているツリーでも、エントリごとに 4 回ではなく
   * 1 回程度の再試行で済む。
   * 【補足】待ち時間は 50→100→200ms（最大 3 回再試行）。予算が足りなければ即座に元のエラーを投げる。
   */
  private async retryLock<T>(
    step: () => Promise<T>,
    budget: LockRetryBudget,
  ): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await step();
      } catch (error: unknown) {
        const delayMs = 50 * 2 ** attempt;
        if (
          !isDirectoryLockError(error) ||
          attempt >= 3 ||
          budget.remainingMs < delayMs
        ) {
          throw error;
        }
        budget.remainingMs -= delayMs;
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }

  /** Copies a tree, keeping symlink targets verbatim. （ツリーをコピーする。シンボリックリンクのリンク先文字列はそのまま保つ。） */
  private async copyTree(
    sourceDirectory: string,
    destinationDirectory: string,
    budget: LockRetryBudget,
  ): Promise<void> {
    await this.retryLock(
      () =>
        fsp.cp(sourceDirectory, destinationDirectory, {
          recursive: true,
          force: true,
          preserveTimestamps: true,
          verbatimSymlinks: true,
        }),
      budget,
    );
  }

  private async removeWithRetry(
    target: string,
    budget: LockRetryBudget,
  ): Promise<void> {
    await this.retryLock(
      () => fsp.rm(target, { recursive: true, force: true }),
      budget,
    );
  }

  private async removeDirectoryInPlace(
    directory: string,
    budget: LockRetryBudget,
  ): Promise<void> {
    await this.withLockHint(directory, async () => {
      await this.emptyDirectory(directory, budget);
      // `rm`, not `rmdir`: emptying a linked root already unlinked it.
      // `rmdir` ではなく `rm` を使う。ルートがリンクだった場合は、空にする段階ですでにリンクが外されているため。
      await this.removeWithRetry(directory, budget);
    });
  }

  private async withLockHint<T>(
    directory: string,
    step: () => Promise<T>,
  ): Promise<T> {
    try {
      return await step();
    } catch (error) {
      // The hint is actionable only where EPERM/EBUSY mean a held handle;
      // elsewhere the raw errno is the honest report, as at the sibling
      // rename sites.
      // このヒント（「プロセスが開いているので閉じて」）が実際に役立つのは、EPERM/EBUSY が掴まれたハンドルを
      // 意味する環境（Windows）だけ。それ以外では、兄弟の rename 箇所と同様に元の errno をそのまま報告する。
      if (process.platform === 'win32' && isDirectoryLockError(error)) {
        throw new ExtensionDirectoryLockedError(directory, { cause: error });
      }
      throw error;
    }
  }

  private async removeTransactionBackup(
    journal: ExtensionTransactionJournal,
    budget: LockRetryBudget,
  ): Promise<void> {
    // Demoting the backup to the `.partial` name first means a removal that
    // dies half-way can never be restored from: the next pass sees no backup.
    // 先にバックアップを `.partial` 名へ格下げしておくことで、途中で止まった削除から復元されることが決してなくなる
    // （次のパスからはバックアップが存在しないように見える）。
    const partial = partialBackupPath(journal.backupDirectory);
    await this.removeWithRetry(partial, budget);
    if (await this.pathExists(journal.backupDirectory)) {
      await renameWithRetry(journal.backupDirectory, partial, 3, 50);
      await this.removeWithRetry(partial, budget);
    }
  }

  /**
   * Removes the journal once its rollback is done. A backup a lock error keeps
   * is retried by a later operation, so the journal stays and says which step
   * is left - re-running the restore would copy an already-restored backup.
   *
   * 日本語
   * ロールバック完了後にジャーナルを削除する。ロックエラーで残ったバックアップは後の操作で再試行するので、
   * ジャーナルは残し、どの手順が残っているかを示しておく。復元を再実行すると、すでに復元済みのバックアップを
   * もう一度コピーすることになってしまうため。
   */
  private async finishRollback(
    journal: ExtensionTransactionJournal,
    journalPath: string,
    budget: LockRetryBudget,
  ): Promise<void> {
    try {
      await this.removeTransactionTeardown(journal, journalPath, budget);
    } catch (error: unknown) {
      debugLogger.warn('extension transaction cleanup blocked:', error);
      // The rollback is done, so the step owed is the cleanup even when the
      // error is not a lock: marking first stops a later pass restoring again
      // from a backup this call already half-deleted. A marker that cannot
      // land reports instead of leaving the journal unrecorded.
      // ロールバックは済んでいるので、残っている手順はエラーがロックでなくても cleanup である。先に印を付けることで、
      // この呼び出しが半分削除したバックアップから後のパスが再び復元することを防ぐ。印を書き込めなければ、
      // ジャーナルを未記録のまま放置せずエラーを報告する。
      if (
        !(await this.recordPendingStep(
          journal,
          journalPath,
          'cleanup',
          isDirectoryLockError(error) ? 'held' : 'fault',
        ))
      ) {
        throw error;
      }
      if (!isDirectoryLockError(error)) throw error;
    }
  }

  // 【補足】ジャーナルに従って配置先をトランザクション開始前の状態へ戻す。
  // - rename 戦略: バックアップがあれば配置先を削除してバックアップを rename で戻す。バックアップが無い install で
  //   staging も消えている（＝staging が配置先へ移動済み）なら、新しく置いた配置先を削除する。
  // - copy 戦略: 配置先を残したまま、種類の食い違いを除去 → バックアップを上書きコピー → 余分なファイルを削除。
  private async rollbackJournal(
    journal: ExtensionTransactionJournal,
    budget: LockRetryBudget,
  ): Promise<void> {
    const hasBackup = await this.pathExists(journal.backupDirectory);
    const copySwap = journal.swapStrategy === 'copy';
    // Restore over the live tree: emptying first would leave a manifest-less
    // destination that still reads as installed and blocks a reinstall.
    // 稼働中のツリーの上に復元する（copy 戦略の場合）。先に空にすると、マニフェストの無い配置先が
    // インストール済みに見えたまま残り、再インストールを妨げてしまう。
    if (
      !copySwap &&
      (hasBackup ||
        (journal.operation === 'install' &&
          !(journal.stagingDirectory
            ? await this.pathExists(journal.stagingDirectory)
            : false)))
    ) {
      await this.removeWithRetry(journal.destinationDirectory, budget);
    }
    if (hasBackup) {
      if (copySwap) {
        await this.removeNonDirectoryRoot(journal.destinationDirectory, budget);
        await this.removeKindConflicts(
          journal.backupDirectory,
          journal.destinationDirectory,
          budget,
        );
        await this.copyTree(
          journal.backupDirectory,
          journal.destinationDirectory,
          budget,
        );
        await this.pruneStalePaths(
          journal.backupDirectory,
          journal.destinationDirectory,
          budget,
        );
      } else {
        await renameWithRetry(
          journal.backupDirectory,
          journal.destinationDirectory,
          3,
          50,
        );
      }
    }
  }

  /** The removals every transaction ends on, in one order, all retried. （すべてのトランザクションの最後に行う削除処理。順序は固定で、いずれも再試行付き。） */
  // 【補足】順序: バックアップ → staging → ジャーナル。ジャーナルを最後に消すことで、途中で失敗しても
  // 残骸の所有者（ジャーナル）が残り、次回の復旧で再試行される。
  private async removeTransactionTeardown(
    journal: ExtensionTransactionJournal,
    journalPath: string,
    budget: LockRetryBudget,
  ): Promise<void> {
    await this.removeTransactionBackup(journal, budget);
    if (journal.stagingDirectory) {
      await this.removeWithRetry(journal.stagingDirectory, budget);
    }
    await this.removeWithRetry(journalPath, budget);
  }
}
