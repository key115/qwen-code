/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import lockfile from 'proper-lockfile';
import {
  isUnverifiableIdentityError,
  openNoFollow,
} from '@qwen-code/qwen-code-core/noFollowOpen';
import { MAX_WORKSPACE_PATH_LENGTH } from '@qwen-code/acp-bridge/workspacePaths';
import { getGlobalQwenDirLite } from '../config/storage-paths-lite.js';
import {
  MAX_REGISTERED_WORKSPACES,
  MAX_CONFIGURED_REGISTERED_WORKSPACES,
  resolveMaxRegisteredWorkspaces,
} from './workspace-inputs.js';

// 【補足】このファイルの役割: serve デーモン（`qwen serve`）に「追加登録された（セカンダリ）ワークスペース」の
// 一覧を、ディスク上の JSON ファイル（~/.qwen/daemon/workspaces/<プライマリパスの sha256>.json）に永続化する。
// プライマリワークスペース（デーモン起動時の作業ディレクトリ）ごとに別ファイルとなり、表示名・並び順も保存する。
// 主な利用箇所: serve/run-qwen-serve.ts（起動時に生成し復元に使う）、serve/routes/workspace-management.ts
// （ワークスペース追加・削除・改名・並べ替えの HTTP ルート）、serve/server.ts（依存として受け渡し）。
// 安全性の工夫:
// 1. 書き込みはプロセス内の直列化（withInProcessLock）＋ファイルロック（proper-lockfile）の二重ロック。
// 2. 読み込みはシンボリックリンクを辿らない（openNoFollow）＆サイズ上限付きで、改ざん・巨大ファイルに備える。
// 3. 書き込みは atomicWriteFile（一時ファイル→rename）でパーミッション 0600 に固定する。
// 4. 読み込んだ JSON は厳格に検証し、不正なら例外にする（黙って修復しない＝fail closed）。

// 【補足】主要な定数:
// - SCHEMA_VERSION: 保存形式のバージョン。一致しないファイルは読まずにエラーにする。
// - MAX_SECONDARY_WORKSPACES: 登録上限（プライマリ 1 件を含めた上限 - 1）。
// - MAX_STORE_BYTES: ストアファイルの最大サイズ（8MiB）。
// - LOCK_OPTIONS: proper-lockfile の設定。stale=10 秒更新が止まったロックは放棄扱い、update=2 秒ごとに
//   ロックの mtime を更新、retries はロック取得の再試行（最大 120 回、10〜100ms、ジッター付き）。
//   realpath:false はロック対象ファイルがまだ存在しなくてもロックできるようにするため。
const SCHEMA_VERSION = 1;
const MAX_SECONDARY_WORKSPACES = MAX_CONFIGURED_REGISTERED_WORKSPACES - 1;
const MAX_STORE_BYTES = 8 * 1024 * 1024;
export const MAX_WORKSPACE_DISPLAY_NAME_LENGTH = 256;
const LOCK_OPTIONS: lockfile.LockOptions = {
  realpath: false,
  stale: 10_000,
  update: 2_000,
  retries: {
    retries: 120,
    minTimeout: 10,
    maxTimeout: 100,
    factor: 1.2,
    randomize: true,
  },
};

// 【補足】ストアファイルの中身（＝読み込み結果）の型。
// - workspaces: セカンダリワークスペースの絶対パス一覧（プライマリは含まない）。
// - displayNames: 登録 ID（workspaceRegistrationId() のハッシュ）→ 表示名。省略可能。
// - workspaceOrder: UI 上の並び順（管理下ワークスペースの cwd 配列。プライマリも含み得る）。省略可能。
// `schemaVersion: 1` はリテラル型で、値 1 以外を型レベルで禁止する（Java には無い TypeScript の機能）。
export interface WorkspaceRegistrationSnapshot {
  schemaVersion: 1;
  primaryWorkspace: string;
  workspaces: string[];
  displayNames?: Record<string, string>;
  workspaceOrder?: string[];
}

// 【補足】表示名の入力値が不正なときの例外。serve/routes/workspace-management.ts で捕捉され、
// HTTP 400（code: 'invalid_display_name'）に変換される。
export class WorkspaceDisplayNameValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceDisplayNameValidationError';
  }
}

// 【補足】C0 制御文字（0x00〜0x1F）と DEL（0x7F）が含まれるかを判定する。
// for...of は文字列をコードポイント単位で走査する（サロゲートペアも 1 文字扱い）。
function containsDisplayNameControlCharacter(value: string): boolean {
  for (const character of value) {
    const codePoint = character.codePointAt(0)!;
    if (codePoint <= 0x1f || codePoint === 0x7f) return true;
  }
  return false;
}

// 【補足】表示名を検証・正規化する。前後の空白を除去し、空になったら undefined（＝表示名なし）を返す。
// 文字列以外・長すぎる・制御文字を含む場合は WorkspaceDisplayNameValidationError を投げる。
// 引数を unknown 型にしているのは、HTTP リクエストの JSON から来た未検証の値を受けるため
// （unknown は any と違い、型を確かめるまで操作できない安全な型）。
export function normalizeWorkspaceDisplayName(
  value: unknown,
): string | undefined {
  if (typeof value !== 'string') {
    throw new WorkspaceDisplayNameValidationError(
      'Workspace display name must be a string',
    );
  }
  const trimmed = value.trim();
  if (trimmed.length > MAX_WORKSPACE_DISPLAY_NAME_LENGTH) {
    throw new WorkspaceDisplayNameValidationError(
      `Workspace display name exceeds ${MAX_WORKSPACE_DISPLAY_NAME_LENGTH} characters`,
    );
  }
  if (containsDisplayNameControlCharacter(trimmed)) {
    throw new WorkspaceDisplayNameValidationError(
      'Workspace display name contains control characters',
    );
  }
  return trimmed.length === 0 ? undefined : trimmed;
}

// 【補足】ストア操作の例外階層。以下のサブクラスで原因を区別できる:
// - LimitError: 登録上限に達した / TooLargeError: ファイルサイズ超過 /
// - CommittedError: 書き込みは成功したがロック解放に失敗した（＝変更は反映済み）/
// - WorkspaceOrderValidationError: 並び順の入力が不正。
export class WorkspaceRegistrationStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceRegistrationStoreError';
  }
}

export class WorkspaceRegistrationStoreLimitError extends WorkspaceRegistrationStoreError {}

export class WorkspaceRegistrationStoreTooLargeError extends WorkspaceRegistrationStoreError {}

export class WorkspaceRegistrationStoreCommittedError extends WorkspaceRegistrationStoreError {}

export class WorkspaceOrderValidationError extends WorkspaceRegistrationStoreError {}

// 【補足】並び順（cwd の配列）を検証する。配列であること・件数上限・各要素が絶対パスであること・
// 重複がないこと（Windows では大文字小文字を無視）を確認し、問題があれば WorkspaceOrderValidationError を投げる。
export function normalizeWorkspaceOrder(value: unknown): string[] {
  if (
    !Array.isArray(value) ||
    value.length > MAX_CONFIGURED_REGISTERED_WORKSPACES
  ) {
    throw new WorkspaceOrderValidationError(
      'Workspace order must be an array of at most 256 paths',
    );
  }
  const seen = new Set<string>();
  return Array.from(value, (entry, index) => {
    let cwd: string;
    try {
      cwd = validateWorkspacePath(entry, `workspaceOrder[${index}]`);
    } catch (err) {
      throw new WorkspaceOrderValidationError((err as Error).message);
    }
    const key = normalizedScopePath(cwd);
    if (seen.has(key)) {
      throw new WorkspaceOrderValidationError(
        'Workspace order contains duplicate paths',
      );
    }
    seen.add(key);
    return cwd;
  });
}

// 【補足】パス比較用のキーを作る。Windows はファイルシステムが大文字小文字を区別しないため小文字化する。
function normalizedScopePath(primaryWorkspace: string): string {
  return os.platform() === 'win32'
    ? primaryWorkspace.toLowerCase()
    : primaryWorkspace;
}

// 【補足】プライマリワークスペースのパスから、ストアファイル名に使う sha256 ハッシュ（16 進）を作る。
export function workspaceRegistrationScopeHash(
  primaryWorkspace: string,
): string {
  return createHash('sha256')
    .update(normalizedScopePath(primaryWorkspace))
    .digest('hex');
}

// 【補足】セカンダリワークスペースの登録 ID（パスの sha256 先頭 16 桁）。HTTP API で削除・改名対象を
// 指定するときや displayNames のキーとして使う。こちらは大文字小文字の正規化をしない点に注意。
export function workspaceRegistrationId(workspace: string): string {
  return createHash('sha256').update(workspace).digest('hex').slice(0, 16);
}

// 【補足】ストアファイルのパスを返す。qwenHome の既定値は ~/.qwen（getGlobalQwenDirLite）。
// テストでは qwenHome を一時ディレクトリに差し替える。
export function getWorkspaceRegistrationStorePath(
  primaryWorkspace: string,
  qwenHome = getGlobalQwenDirLite(),
): string {
  return path.join(
    qwenHome,
    'daemon',
    'workspaces',
    `${workspaceRegistrationScopeHash(primaryWorkspace)}.json`,
  );
}

function emptySnapshot(
  primaryWorkspace: string,
): WorkspaceRegistrationSnapshot {
  return {
    schemaVersion: SCHEMA_VERSION,
    primaryWorkspace,
    workspaces: [],
  };
}

// 【補足】絶対パスかつ NUL 文字を含まず、長さ上限内であることを確認する。ファイルから読んだ値にも
// API 入力にも共通で使う（label はエラーメッセージ内でどのフィールドかを示す）。
function validateWorkspacePath(value: unknown, label: string): string {
  if (typeof value !== 'string' || !path.isAbsolute(value)) {
    throw new WorkspaceRegistrationStoreError(
      `${label} must be an absolute path`,
    );
  }
  if (value.includes('\0') || value.length > MAX_WORKSPACE_PATH_LENGTH) {
    throw new WorkspaceRegistrationStoreError(`${label} is invalid`);
  }
  return value;
}

// 【補足】ファイルに保存済みの表示名を検証する。保存時には空文字を保存しないので、空なら破損とみなしエラーにする。
function validateStoredDisplayName(value: unknown, label: string): string {
  let displayName: string | undefined;
  try {
    displayName = normalizeWorkspaceDisplayName(value);
  } catch (err) {
    throw new WorkspaceRegistrationStoreError(
      `${label} is invalid: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (displayName === undefined) {
    throw new WorkspaceRegistrationStoreError(`${label} must not be empty`);
  }
  return displayName;
}

// 【補足】スナップショットの表示名を設定・削除する。変更があれば true を返す（書き込み要否の判定に使う）。
// displayName が undefined なら削除し、表示名が 1 件も無くなれば displayNames プロパティごと消す。
// `??=` は「左辺が null/undefined のときだけ代入する」演算子。
function setSnapshotDisplayName(
  snapshot: WorkspaceRegistrationSnapshot,
  registrationId: string,
  displayName: string | undefined,
): boolean {
  if (displayName === undefined) {
    if (
      !snapshot.displayNames ||
      !Object.hasOwn(snapshot.displayNames, registrationId)
    ) {
      return false;
    }
    delete snapshot.displayNames[registrationId];
    if (Object.keys(snapshot.displayNames).length === 0) {
      delete snapshot.displayNames;
    }
    return true;
  }
  if (snapshot.displayNames?.[registrationId] === displayName) return false;
  snapshot.displayNames ??= {};
  snapshot.displayNames[registrationId] = displayName;
  return true;
}

// 【補足】ストアファイルの JSON 文字列をパースし、厳格に検証してスナップショットを返す。
// 検証内容: JSON 形式 / ルートがオブジェクト / schemaVersion 一致 / 保存されたプライマリが現在のデーモンと一致 /
// workspaces が配列・件数上限内・各要素が妥当なパスでプライマリと重複しない・重複なし /
// displayNames のキーが既知の登録 ID で値が空でない / workspaceOrder が妥当。
// どれか 1 つでも不正なら例外を投げ、部分的な読み込みはしない。
function parseSnapshot(
  raw: string,
  primaryWorkspace: string,
): WorkspaceRegistrationSnapshot {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new WorkspaceRegistrationStoreError(
      'Workspace registration store contains malformed JSON',
    );
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new WorkspaceRegistrationStoreError(
      'Workspace registration store root must be an object',
    );
  }
  const record = value as Record<string, unknown>;
  if (record['schemaVersion'] !== SCHEMA_VERSION) {
    throw new WorkspaceRegistrationStoreError(
      `Unsupported workspace registration schema ${String(record['schemaVersion'])}`,
    );
  }
  const storedPrimary = validateWorkspacePath(
    record['primaryWorkspace'],
    'primaryWorkspace',
  );
  if (
    normalizedScopePath(storedPrimary) !== normalizedScopePath(primaryWorkspace)
  ) {
    throw new WorkspaceRegistrationStoreError(
      'Workspace registration store primary does not match this daemon',
    );
  }
  if (!Array.isArray(record['workspaces'])) {
    throw new WorkspaceRegistrationStoreError(
      'Workspace registration store workspaces must be an array',
    );
  }
  if (record['workspaces'].length > MAX_SECONDARY_WORKSPACES) {
    throw new WorkspaceRegistrationStoreError(
      `Workspace registration store exceeds ${MAX_SECONDARY_WORKSPACES} entries`,
    );
  }
  const seen = new Set<string>();
  const workspaces = record['workspaces'].map((entry, index) => {
    const workspace = validateWorkspacePath(entry, `workspaces[${index}]`);
    const normalizedWorkspace = normalizedScopePath(workspace);
    if (normalizedWorkspace === normalizedScopePath(primaryWorkspace)) {
      throw new WorkspaceRegistrationStoreError(
        'Primary workspace cannot be stored as a secondary registration',
      );
    }
    if (seen.has(normalizedWorkspace)) {
      throw new WorkspaceRegistrationStoreError(
        'Workspace registration store contains duplicate paths',
      );
    }
    seen.add(normalizedWorkspace);
    return workspace;
  });
  const rawDisplayNames = record['displayNames'];
  let displayNames: Record<string, string> | undefined;
  if (rawDisplayNames !== undefined) {
    if (
      typeof rawDisplayNames !== 'object' ||
      rawDisplayNames === null ||
      Array.isArray(rawDisplayNames)
    ) {
      throw new WorkspaceRegistrationStoreError(
        'Workspace registration store displayNames must be an object',
      );
    }
    const registrationIds = new Set(workspaces.map(workspaceRegistrationId));
    for (const [registrationId, value] of Object.entries(rawDisplayNames)) {
      if (!registrationIds.has(registrationId)) {
        throw new WorkspaceRegistrationStoreError(
          `Workspace registration store displayNames contains unknown registration id ${JSON.stringify(registrationId)}`,
        );
      }
      displayNames ??= {};
      displayNames[registrationId] = validateStoredDisplayName(
        value,
        `displayNames[${JSON.stringify(registrationId)}]`,
      );
    }
  }
  return {
    schemaVersion: SCHEMA_VERSION,
    primaryWorkspace,
    workspaces,
    ...(displayNames ? { displayNames } : {}),
    ...(record['workspaceOrder'] !== undefined
      ? { workspaceOrder: normalizeWorkspaceOrder(record['workspaceOrder']) }
      : {}),
  };
}

// 【補足】同一プロセス内での更新の直列化用。ファイルパスごとに「最後に積まれた処理の Promise」を保持する。
// ファイルロック（proper-lockfile）はプロセス間の排他だが、同じプロセス内で同時に lock を取ろうとすると
// 互いに再試行で待ち合うことになるため、先にプロセス内で順番待ちさせている。
const updateChains = new Map<string, Promise<unknown>>();

// 【補足】Promise チェーンによる簡易ミューテックス。
// 1. 直前の処理（previous）の完了を待ち、成功・失敗どちらでも work を実行する（then(work, work)）。
// 2. 例外を握りつぶした settled をチェーンの末尾として登録し、後続が前の失敗に巻き込まれないようにする。
// 3. 自分が末尾のまま完了したら Map から削除してメモリリークを防ぐ。
// 呼び出し元には work の結果（失敗なら例外）そのものを返す。
async function withInProcessLock<T>(
  filePath: string,
  work: () => Promise<T>,
): Promise<T> {
  const previous = updateChains.get(filePath) ?? Promise.resolve();
  const next = previous.then(work, work);
  const settled = next
    .catch(() => undefined)
    .finally(() => {
      if (updateChains.get(filePath) === settled) updateChains.delete(filePath);
    });
  updateChains.set(filePath, settled);
  return next;
}

// 【補足】取得したファイルロックのハンドル。assertOwned() はロックが奪われて（compromised）いないかを確認し、
// 奪われていれば例外を投げる。release() はロックを解放する。
interface AcquiredFileLock {
  assertOwned(): void;
  release(): Promise<void>;
}

function compromisedLockError(): WorkspaceRegistrationStoreError {
  return new WorkspaceRegistrationStoreError(
    'Workspace registration store lock was compromised',
  );
}

// 【補足】ストアファイルに対するプロセス間ロックを取得する。親ディレクトリを 0700 で作成してから lock する。
// onCompromised は、ロックの更新に失敗した・他プロセスに stale と判定されて奪われた等の場合に呼ばれる。
// 既定ではそこで例外が投げられプロセスが落ちるため、フラグを立てるだけにして、書き込み直前の assertOwned() と
// release() で検出してエラーにする。
async function acquireFileLock(filePath: string): Promise<AcquiredFileLock> {
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  let compromised = false;
  const release = await lockfile.lock(filePath, {
    ...LOCK_OPTIONS,
    onCompromised: () => {
      compromised = true;
    },
  });
  return {
    assertOwned: () => {
      if (compromised) throw compromisedLockError();
    },
    release: async () => {
      try {
        await release();
      } catch (err) {
        if (!compromised) throw err;
      }
      if (compromised) throw compromisedLockError();
    },
  };
}

// 【補足】セカンダリワークスペース登録ストア本体。プライマリワークスペースごとに 1 インスタンス。
// run-qwen-serve.ts で `new WorkspaceRegistrationStore(boundWorkspace)` として生成される。
// 読み取りは read()（ロックなし）、変更系（add / removeByIds / setDisplayNameByIds / setWorkspaceOrder）は
// すべて private な update() を通り、ロック下で「再読み込み→変更→アトミック書き込み」を行う。
// constructor の `readonly primaryWorkspace` はパラメータプロパティ（引数宣言だけでフィールドも定義される TS 構文）。
export class WorkspaceRegistrationStore {
  readonly filePath: string;

  constructor(
    readonly primaryWorkspace: string,
    qwenHome?: string,
  ) {
    validateWorkspacePath(primaryWorkspace, 'primaryWorkspace');
    this.filePath = getWorkspaceRegistrationStorePath(
      primaryWorkspace,
      qwenHome,
    );
  }

  /** Returns an unlocked point-in-time snapshot; mutations re-read under lock. （ロックを取らずにその時点のスナップショットを返す。変更操作はロック下で読み直す） */
  async read(): Promise<WorkspaceRegistrationSnapshot> {
    // 【補足】処理の流れ:
    // 1. lstat でシンボリックリンクでない通常ファイルかを確認（無ければ空スナップショットを返す）。
    // 2. openNoFollow でリンクを辿らずに開く（lstat と open の間の差し替え攻撃＝TOCTOU 対策）。
    // 3. fstat で通常ファイル・サイズ上限を再確認し、上限 + 1 バイトまで読み込んで超過を検出する。
    // 4. parseSnapshot で検証して返す。
    try {
      const entry = await fs.lstat(this.filePath);
      if (entry.isSymbolicLink() || !entry.isFile()) {
        throw new WorkspaceRegistrationStoreError(
          'Workspace registration store must be a regular file',
        );
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return emptySnapshot(this.primaryWorkspace);
      }
      throw err;
    }
    let file: Awaited<ReturnType<typeof fs.open>>;
    try {
      // Where O_NOFOLLOW does not exist (Windows) the helper compensates
      // with an lstat/open/fstat identity check instead of collapsing to a
      // plain open that follows symlinks (#8227).
      //
      // 日本語
      // O_NOFOLLOW が存在しない環境（Windows）では、シンボリックリンクを辿る通常の open に
      // 退化させる代わりに、ヘルパーが lstat/open/fstat による同一性チェックで補う（#8227）。
      file = await openNoFollow(this.filePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return emptySnapshot(this.primaryWorkspace);
      }
      if (isUnverifiableIdentityError(err)) {
        // inode-0 volume: the store could not be proven identical to the
        // file the pre-open check saw. Fail closed, but do not claim it
        // "must be a regular file" — the lstat gate above already proved
        // it is one (#8227 follow-up).
        //
        // 日本語
        // inode が 0 になるボリューム: 事前チェックで見たファイルとストアが同一であることを証明できなかった。
        // 安全側に倒して失敗させるが、「通常ファイルでなければならない」とは主張しない
        // — 上の lstat チェックで既に通常ファイルであることは確認済みのため（#8227 の追加対応）。
        throw new WorkspaceRegistrationStoreError(
          'Workspace registration store identity could not be verified',
        );
      }
      if ((err as NodeJS.ErrnoException).code === 'ELOOP') {
        throw new WorkspaceRegistrationStoreError(
          'Workspace registration store must be a regular file',
        );
      }
      throw err;
    }
    try {
      const stat = await file.stat();
      if (!stat.isFile()) {
        throw new WorkspaceRegistrationStoreError(
          'Workspace registration store must be a regular file',
        );
      }
      if (stat.size > MAX_STORE_BYTES) {
        throw new WorkspaceRegistrationStoreTooLargeError(
          `Workspace registration store exceeds ${MAX_STORE_BYTES} bytes`,
        );
      }
      // 【補足】stat.size は読み込み中に変わり得る（他プロセスの書き込み）ため信用しきらず、
      // バッファが満杯になったら倍々で拡張しつつ EOF（bytesRead === 0）まで読む。
      // 上限 + 1 バイトまで読めた時点で打ち切り、サイズ超過として扱う。
      let buffer = Buffer.alloc(
        Math.max(1, Math.min(stat.size + 1, MAX_STORE_BYTES + 1)),
      );
      let totalBytesRead = 0;
      for (;;) {
        if (totalBytesRead === buffer.length) {
          if (totalBytesRead > MAX_STORE_BYTES) break;
          const grown = Buffer.alloc(
            Math.min(
              MAX_STORE_BYTES + 1,
              Math.max(buffer.length * 2, totalBytesRead + 1),
            ),
          );
          buffer.copy(grown, 0, 0, totalBytesRead);
          buffer = grown;
        }
        const { bytesRead } = await file.read(
          buffer,
          totalBytesRead,
          buffer.length - totalBytesRead,
          totalBytesRead,
        );
        if (bytesRead === 0) break;
        totalBytesRead += bytesRead;
      }
      if (totalBytesRead > MAX_STORE_BYTES) {
        throw new WorkspaceRegistrationStoreTooLargeError(
          `Workspace registration store exceeds ${MAX_STORE_BYTES} bytes`,
        );
      }
      return parseSnapshot(
        buffer.toString('utf8', 0, totalBytesRead),
        this.primaryWorkspace,
      );
    } finally {
      await file.close();
    }
  }

  // 【補足】セカンダリワークスペースを追加する。追加したら true、既に登録済みなら false を返す。
  // maxRegisteredWorkspaces はプライマリを含む上限（設定値）で、セカンダリ上限はそこから 1 を引いた値。
  // プライマリ自身の登録や上限超過は例外。入力検証はロック取得前に済ませ、重複・上限判定はロック下の最新値で行う。
  async add(
    workspace: string,
    displayName?: string,
    maxRegisteredWorkspaces = MAX_REGISTERED_WORKSPACES,
  ): Promise<boolean> {
    const maxSecondaries =
      resolveMaxRegisteredWorkspaces(maxRegisteredWorkspaces, {}) - 1;
    validateWorkspacePath(workspace, 'workspace');
    const normalizedDisplayName =
      displayName === undefined
        ? undefined
        : normalizeWorkspaceDisplayName(displayName);
    if (
      normalizedScopePath(workspace) ===
      normalizedScopePath(this.primaryWorkspace)
    ) {
      throw new WorkspaceRegistrationStoreError(
        'Primary workspace cannot be stored as a secondary registration',
      );
    }
    return this.update((snapshot) => {
      const normalizedWorkspace = normalizedScopePath(workspace);
      if (
        snapshot.workspaces.some(
          (stored) => normalizedScopePath(stored) === normalizedWorkspace,
        )
      ) {
        return false;
      }
      if (snapshot.workspaces.length >= maxSecondaries) {
        throw new WorkspaceRegistrationStoreLimitError(
          `Workspace registration store limit of ${maxSecondaries} reached`,
        );
      }
      snapshot.workspaces.push(workspace);
      if (normalizedDisplayName !== undefined) {
        snapshot.displayNames ??= {};
        snapshot.displayNames[workspaceRegistrationId(workspace)] =
          normalizedDisplayName;
      }
      return true;
    });
  }

  // 【補足】登録 ID 1 件を削除する（removeByIds の単数版）。削除できたら true。
  async removeById(id: string): Promise<boolean> {
    return (await this.removeByIds([id])) > 0;
  }

  // 【補足】指定した登録 ID 群の表示名を設定する（displayName 省略時は表示名を削除）。
  // 戻り値は「ID が一致したワークスペース数」で、値が変わらなくても一致すればカウントされる。
  // 実際に変更があったときだけファイルに書き込む（mutate が changed を返す）。
  async setDisplayNameByIds(
    ids: readonly string[],
    displayName?: string,
  ): Promise<number> {
    const normalizedDisplayName =
      displayName === undefined
        ? undefined
        : normalizeWorkspaceDisplayName(displayName);
    const requested = new Set(ids);
    if (requested.size === 0) return 0;
    let matched = 0;
    await this.update((snapshot) => {
      let changed = false;
      for (const workspace of snapshot.workspaces) {
        const registrationId = workspaceRegistrationId(workspace);
        if (!requested.has(registrationId)) continue;
        matched++;
        changed =
          setSnapshotDisplayName(
            snapshot,
            registrationId,
            normalizedDisplayName,
          ) || changed;
      }
      return changed;
    });
    return matched;
  }

  // 【補足】指定した登録 ID 群を削除し、削除件数を返す。対応する表示名も一緒に消す。
  // splice で配列を中身ごと置き換えているのは、snapshot.workspaces の参照を保ったまま要素を入れ替えるため。
  async removeByIds(ids: readonly string[]): Promise<number> {
    const requested = new Set(ids);
    if (requested.size === 0) return 0;
    let removed = 0;
    await this.update((snapshot) => {
      const removedIds = new Set<string>();
      const retained = snapshot.workspaces.filter((workspace) => {
        const registrationId = workspaceRegistrationId(workspace);
        if (!requested.has(registrationId)) return true;
        removed++;
        removedIds.add(registrationId);
        return false;
      });
      if (removed === 0) return false;
      snapshot.workspaces.splice(0, snapshot.workspaces.length, ...retained);
      for (const registrationId of removedIds) {
        setSnapshotDisplayName(snapshot, registrationId, undefined);
      }
      return true;
    });
    return removed;
  }

  // 【補足】UI の並び順を保存する。JSON 文字列比較で前回と同じなら書き込まない。
  async setWorkspaceOrder(cwds: readonly string[]): Promise<void> {
    const order = normalizeWorkspaceOrder(cwds);
    await this.update((snapshot) => {
      if (JSON.stringify(snapshot.workspaceOrder) === JSON.stringify(order))
        return false;
      snapshot.workspaceOrder = order;
      return true;
    });
  }

  // 【補足】すべての変更操作の共通処理（読み込み→変更→書き込みのトランザクション）。
  // 1. atomicWriteFile を動的 import（core 全体の読み込みを必要な時まで遅らせ、起動を軽くするため【推測】）。
  // 2. プロセス内ロック → ファイルロックの順に取得。
  // 3. ロック下で最新のスナップショットを読み直し、mutate を適用。変更があればサイズを確認して
  //    書き込み直前にロック所有を再確認し、0600・シンボリックリンク非追従でアトミックに書き込む。
  // 4. 成否にかかわらずロックを解放。書き込み済みなのに解放失敗なら CommittedError（＝変更は反映済み）。
  // 5. 本処理のエラーを優先して投げ、解放エラーは cause に添付する。本処理が成功なら解放エラーを投げる。
  private async update(
    mutate: (snapshot: WorkspaceRegistrationSnapshot) => boolean,
  ): Promise<boolean> {
    const { atomicWriteFile } = await import(
      '../utils/deferred-core-runtime.js'
    );
    return withInProcessLock(this.filePath, async () => {
      const lock = await acquireFileLock(this.filePath);
      let committed = false;
      let changed = false;
      let workError: unknown;
      try {
        const snapshot = await this.read();
        lock.assertOwned();
        changed = mutate(snapshot);
        if (changed) {
          const serialized = `${JSON.stringify(snapshot, null, 2)}\n`;
          if (Buffer.byteLength(serialized, 'utf8') > MAX_STORE_BYTES) {
            throw new WorkspaceRegistrationStoreTooLargeError(
              `Workspace registration store exceeds ${MAX_STORE_BYTES} bytes`,
            );
          }
          lock.assertOwned();
          await atomicWriteFile(this.filePath, serialized, {
            mode: 0o600,
            forceMode: true,
            noFollow: true,
          });
          committed = true;
        }
      } catch (err) {
        workError = err;
      }
      let releaseError: unknown;
      try {
        await lock.release();
      } catch (err) {
        releaseError = committed
          ? new WorkspaceRegistrationStoreCommittedError(
              `Workspace registration update committed but lock release failed: ${
                err instanceof Error ? err.message : String(err)
              }`,
            )
          : err;
      }
      if (
        workError instanceof Error &&
        releaseError !== undefined &&
        workError.cause === undefined
      ) {
        workError.cause = releaseError;
      }
      if (workError !== undefined) throw workError;
      if (releaseError !== undefined) throw releaseError;
      return changed;
    });
  }
}
