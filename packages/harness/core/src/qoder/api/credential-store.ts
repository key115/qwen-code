/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Qoder アカウントの資格情報（アクセストークン・リフレッシュトークン等）を
// グローバル設定ディレクトリ（Storage.getGlobalConfigDir()）配下の qoder_oauth_creds.json に保存・読み込みするファイルリポジトリ。
// リージョン（global / cn）ごとに 1 件のレコードを持つ。
// 主な利用者: auth-service.ts（ログイン・更新時の保存）、token-manager.ts（推論時の読み出し）、
// packages/harness/cli/src/auth/qoderProviders.ts（hasQoderStoredAccount でログイン済みリージョンを判定）。
// セキュリティ: ファイルは 0600（所有者のみ読み書き）、ディレクトリは 0700 で作成し、一時ファイル経由のアトミック書き込みで壊れを防ぐ。

import * as fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';

import { Storage } from '../../config/storage.js';
import { isNodeError } from '../../utils/errors.js';
import { runLogger } from '../../utils/runLogger.js';
import {
  QODER_CREDENTIAL_VERSION,
  toQoderAccountSummary,
  type QoderAccountInput,
  type QoderAccountRecord,
  type QoderAccountSummary,
  type QoderCredentialsSnapshot,
} from './account.js';
import { QODER_ACCOUNT_REGIONS, isQoderAccountRegion } from './regions.js';

const CREDENTIAL_FILENAME = 'qoder_oauth_creds.json';
const CREDENTIAL_FILE_MODE = 0o600;
const CREDENTIAL_DIR_MODE = 0o700;

// 【補足】資格情報ファイルの形式バージョンが未対応のときに投げる例外。読めないファイルを黙って空扱いにすると
// 新しい形式のファイルを上書きして壊しかねないため、バージョン不一致だけは明示的に失敗させる【推測】。
export class QoderCredentialError extends Error {
  readonly code: 'unsupported_version';

  constructor(message: string, code: 'unsupported_version') {
    super(message);
    this.name = 'QoderCredentialError';
    this.code = code;
  }
}

export interface QoderCredentialStoreOptions {
  readonly filePath?: string;
  readonly now?: () => number;
}

export function getQoderCredentialsPath(): string {
  return path.join(Storage.getGlobalConfigDir(), CREDENTIAL_FILENAME);
}

/**
 * File-backed repository for Qoder accounts. One record per region; the file
 * is private to the OS user and written atomically.
 *
 * 日本語
 * Qoder アカウントをファイルに保存するリポジトリ。リージョンごとに 1 レコード。
 * ファイルは OS ユーザー専用の権限で、アトミックに書き込まれる。
 * 【補足】メモリ上にキャッシュは持たず、毎回ファイルを読み直す。別プロセス（別の CLI インスタンス）が
 * トークンを更新しても、次の読み取りで反映される。
 */
export class QoderCredentialStore {
  private readonly filePath: string;
  private readonly now: () => number;

  constructor(options: QoderCredentialStoreOptions = {}) {
    this.filePath = options.filePath ?? getQoderCredentialsPath();
    this.now = options.now ?? Date.now;
  }

  get path(): string {
    return this.filePath;
  }

  async read(): Promise<QoderCredentialsSnapshot> {
    return readQoderCredentials(this.filePath);
  }

  async getAccount(
    region: QoderAccountRecord['region'],
  ): Promise<QoderAccountRecord | undefined> {
    const snapshot = await this.read();
    return snapshot.accounts[region];
  }

  // 【補足】upsert = あれば更新、無ければ追加。createdAt は既存レコードの値を引き継ぎ、updatedAt は現在時刻にする。
  async upsert(input: QoderAccountInput): Promise<QoderAccountRecord> {
    const snapshot = await this.read();
    const existing = snapshot.accounts[input.region];
    const now = this.now();
    const record: QoderAccountRecord = {
      ...input,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    snapshot.accounts[input.region] = record;
    await writeQoderCredentials(this.filePath, snapshot);
    return record;
  }

  /** Remove one region's account; returns whether an account existed. （指定リージョンのアカウントを削除する。アカウントが存在したかどうかを返す。） */
  async clear(region: QoderAccountRecord['region']): Promise<boolean> {
    const snapshot = await this.read();
    if (!snapshot.accounts[region]) {
      return false;
    }
    delete snapshot.accounts[region];
    await writeQoderCredentials(this.filePath, snapshot);
    return true;
  }

  // 【補足】トークンを含まない概要（QoderAccountSummary）だけをリージョンごとに返す。UI 表示用。
  async listSummaries(): Promise<
    Partial<Record<QoderAccountRecord['region'], QoderAccountSummary>>
  > {
    const snapshot = await this.read();
    const summaries: Partial<
      Record<QoderAccountRecord['region'], QoderAccountSummary>
    > = {};
    for (const region of QODER_ACCOUNT_REGIONS) {
      const account = snapshot.accounts[region];
      if (account) {
        summaries[region] = toQoderAccountSummary(account);
      }
    }
    return summaries;
  }
}

// 【補足】資格情報ファイルを読み込む。
// - ファイルが無い（ENOENT）→ 空のスナップショット（未ログイン扱い）。
// - JSON として壊れている → 警告ログを出して空扱い。
// - それ以外の I/O エラー → そのまま投げる。
export async function readQoderCredentials(
  filePath: string = getQoderCredentialsPath(),
): Promise<QoderCredentialsSnapshot> {
  let raw: string;
  try {
    raw = await fs.readFile(filePath, 'utf8');
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') {
      return emptySnapshot();
    }
    throw error;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    runLogger.warn(
      `[qoder-credentials] ignoring unreadable credential file at ${filePath}`,
    );
    return emptySnapshot();
  }

  return normalizeSnapshot(parsed, filePath);
}

/**
 * Synchronous presence check for provider composition: reports whether an
 * account is stored for the region without validating or refreshing it.
 *
 * 日本語
 * プロバイダーの組み立て用の同期的な存在チェック: そのリージョンのアカウントが保存されているかだけを報告し、
 * 有効性の検証やトークン更新はしない。
 * 【補足】起動時の同期処理（プロバイダー選択）から呼ばれるため readFileSync を使う。どんな例外でも false を返す。
 */
export function hasQoderStoredAccount(
  region: QoderAccountRecord['region'],
  filePath: string = getQoderCredentialsPath(),
): boolean {
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf8'));
    return normalizeSnapshot(parsed, filePath).accounts[region] !== undefined;
  } catch {
    return false;
  }
}

// 【補足】ディレクトリを 0700 で作成（既存なら何もしない）してから、整形済み JSON をアトミックに書き込む。
export async function writeQoderCredentials(
  filePath: string,
  snapshot: QoderCredentialsSnapshot,
): Promise<void> {
  await fs.mkdir(path.dirname(filePath), {
    recursive: true,
    mode: CREDENTIAL_DIR_MODE,
  });
  await atomicWriteFile(
    filePath,
    `${JSON.stringify(snapshot, null, 2)}\n`,
  );
}

function emptySnapshot(): QoderCredentialsSnapshot {
  return { version: QODER_CREDENTIAL_VERSION, accounts: {} };
}

// 【補足】読み込んだ JSON を検証して正規化する。
// 1. オブジェクトでなければ警告して空扱い。
// 2. version が現行と違えば QoderCredentialError（unsupported_version）を投げる。
// 3. 既知リージョンごとにレコードを検証し、不正なものは警告して捨てる（他リージョンは生かす）。
function normalizeSnapshot(
  value: unknown,
  filePath: string,
): QoderCredentialsSnapshot {
  if (!isRecord(value)) {
    runLogger.warn(
      `[qoder-credentials] ignoring malformed credential file at ${filePath}`,
    );
    return emptySnapshot();
  }

  if (value['version'] !== QODER_CREDENTIAL_VERSION) {
    throw new QoderCredentialError(
      `Unsupported Qoder credential version at ${filePath}: ${String(value['version'])}`,
      'unsupported_version',
    );
  }

  const rawAccounts = isRecord(value['accounts']) ? value['accounts'] : {};
  const accounts: Partial<Record<string, QoderAccountRecord>> = {};
  for (const region of QODER_ACCOUNT_REGIONS) {
    const account = rawAccounts[region];
    if (isQoderAccountRecord(account)) {
      accounts[region] = account;
    } else if (account !== undefined) {
      runLogger.warn(
        `[qoder-credentials] ignoring malformed account for region '${region}' at ${filePath}`,
      );
    }
  }

  return {
    version: QODER_CREDENTIAL_VERSION,
    accounts: accounts as QoderCredentialsSnapshot['accounts'],
  };
}

// 【補足】必須フィールドがすべて正しい型で揃っているかを確認する型ガード。
function isQoderAccountRecord(value: unknown): value is QoderAccountRecord {
  if (!isRecord(value)) return false;
  return (
    isQoderAccountRegion(value['region']) &&
    isNonEmptyString(value['userId']) &&
    isNonEmptyString(value['userName']) &&
    isNonEmptyString(value['accessToken']) &&
    isNonEmptyString(value['refreshToken']) &&
    isFiniteNumber(value['expiresAt']) &&
    isFiniteNumber(value['createdAt']) &&
    isFiniteNumber(value['updatedAt'])
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

// 【補足】アトミック書き込みの手順:
// 1. 同じディレクトリに一意な名前の一時ファイルを作る（'wx' = 既存なら失敗する排他作成、権限 0600）。
// 2. 内容を書き、sync() でディスクへ確実に書き出す（fsync）。
// 3. rename で本来のファイル名へ置き換える。同一ファイルシステム内の rename はアトミックなので、
//    読み手が書きかけのファイルを見ることはない。
// 4. 途中で失敗したら finally で一時ファイルを削除する。
async function atomicWriteFile(
  filePath: string,
  contents: string,
): Promise<void> {
  const temporaryPath = `${filePath}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`;
  let renamed = false;
  try {
    const handle = await fs.open(temporaryPath, 'wx', CREDENTIAL_FILE_MODE);
    try {
      await handle.writeFile(contents, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(temporaryPath, filePath);
    renamed = true;
  } finally {
    if (!renamed) {
      await fs.rm(temporaryPath, { force: true });
    }
  }
}
