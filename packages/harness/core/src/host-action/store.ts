/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { BRAND_LEGACY_ENV_PREFIX } from '../config/brand.js';
import { Storage } from '../config/storage.js';

// 【補足】このファイルの役割: 「host action」の完了関連付け（correlation）レコードを
// ローカルディスクに永続化する小さなファイルストア。
// 背景: デーモン（常駐プロセス）が処理した result と、後から別プロセスとして起動される
// 使い捨ての CLI（SDK のフォールバック）を結び付けるため、(sessionId, resultUuid) をキーに
// 「この result はどのリクエストセット（requestSetId）由来か」をファイルに書いておく。
// 主な呼び出し元: packages/harness/cli/src/thread-manager/thread-session/query/sessionQueryRunner.ts
// の stageHostActionCorrelation()（stageCompletedResult → commitCompletedResult の 2 段階で書く）。
// 保存先: <グローバル設定ディレクトリ>/host-actions/result-index/ 配下（環境変数で上書き可）。

// 【補足】レコード形式のバージョン。形式を変えたら上げ、古い形式は読み込み時に無視される。
// `1 as const` により型は number ではなくリテラル型 1 になる。
const SCHEMA_VERSION = 1 as const;
// 【補足】レコードの有効期限（30 日）。期限切れは getCompletedResult() 時に削除される。
const RESULT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
// External contract set by hosts and CI; see BRAND_LEGACY_ENV_PREFIX.
// ホストや CI が設定する外部との取り決め（名前を変えると外部が壊れる）。BRAND_LEGACY_ENV_PREFIX を参照。
const ENV_HOST_ACTION_STORAGE_DIR = `${BRAND_LEGACY_ENV_PREFIX}HOST_ACTION_STORAGE_DIR`;

// 【補足】ディスクに保存される 1 件分の関連付けレコード。origin* は呼び出し元クライアントの
// 識別情報（種別・製品名・CLI バージョン）で、任意項目。日時は ISO 8601 文字列。
export interface CompletedResultCorrelationRecord {
  schemaVersion: 1;
  resultUuid: string;
  sessionId: string;
  requestSetId: string;
  originClientType?: string;
  originProduct?: string;
  originCliVersion?: string;
  createdAt: string;
  expiresAt: string;
}

// 【補足】stage（一時書き込み）済みで、まだ commit（本配置）されていない状態を表す。
// stagedPath の一時ファイルを committedPath へ rename すると確定する。
export interface StagedCompletedResultRecord {
  record: CompletedResultCorrelationRecord;
  stagedPath: string;
  committedPath: string;
}

// 【補足】sessionId をそのままファイル名に使うと「/」や「..」でパストラバーサルや
// 不正なファイル名になりうるため、SHA-256 の 16 進文字列に変換して安全なキーにする。
function safeKey(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

// 【補足】所有者だけが読み書きできる（0o700）ディレクトリを作る。mkdir の mode は
// umask の影響を受け、既存ディレクトリには適用されないため、念のため chmod でも明示する。
async function ensurePrivateDirectory(directory: string): Promise<void> {
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  await fs.chmod(directory, 0o700);
}

// 【補足】JSON をアトミック（atomic）かつ所有者限定（0o600）で書き込む。手順:
//   1. 親ディレクトリを 0o700 で用意
//   2. pid + UUID 付きの一意な一時ファイルへ書く（flag 'wx' = 既存なら失敗、flush で fsync 相当）
//   3. rename で目的のパスに置き換える（同一ファイルシステム内の rename はアトミックなので、
//      読み手が書きかけの JSON を読むことがない）
//   4. finally で一時ファイルを削除（rename 成功時はもう無いので catch で無視）
async function writePrivateJson(
  filePath: string,
  value: unknown,
): Promise<void> {
  await ensurePrivateDirectory(path.dirname(filePath));
  const temporaryPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporaryPath, `${JSON.stringify(value)}\n`, {
      encoding: 'utf8',
      flag: 'wx',
      mode: 0o600,
      flush: true,
    });
    await fs.rename(temporaryPath, filePath);
    await fs.chmod(filePath, 0o600);
  } finally {
    await fs.unlink(temporaryPath).catch(() => undefined);
  }
}

// 【補足】JSON を読んでパースする。ファイルが無い・壊れている場合は例外にせず undefined。
// `as T` は実行時チェックのない型アサーションなので、呼び出し側で schemaVersion を確認している。
async function readJson<T>(filePath: string): Promise<T | undefined> {
  try {
    return JSON.parse(await fs.readFile(filePath, 'utf8')) as T;
  } catch {
    return undefined;
  }
}

// 【補足】host action 完了関連付けストア本体。インスタンスは保存ルートのパスを持つだけで、
// 状態はすべてファイルにある（複数プロセスから同じディレクトリを共有できる）。
export class HostActionStore {
  private readonly root: string;

  // 【補足】storageDir の既定値: 環境変数 <PREFIX>HOST_ACTION_STORAGE_DIR があればそれ、
  // 無ければグローバル設定ディレクトリ。`??` は左辺が null/undefined のときだけ右辺を使う演算子。
  constructor(
    storageDir = process.env[ENV_HOST_ACTION_STORAGE_DIR] ??
      Storage.getGlobalConfigDir(),
  ) {
    this.root = path.join(storageDir, 'host-actions');
  }

  private resultPath(sessionId: string, resultUuid: string): string {
    return path.join(
      this.root,
      'result-index',
      `${safeKey(sessionId)}-${resultUuid}.json`,
    );
  }

  // 【補足】ステップ 1（stage）: レコードを作り、.staged/ 配下の一時的なパスに書き込む。
  // まだ getCompletedResult() からは見えない。戻り値を commitCompletedResult() に渡して確定させる。
  async stageCompletedResult(input: {
    resultUuid: string;
    sessionId: string;
    requestSetId: string;
    originClientType?: string;
    originProduct?: string;
    originCliVersion?: string;
  }): Promise<StagedCompletedResultRecord> {
    const now = new Date();
    const record: CompletedResultCorrelationRecord = {
      schemaVersion: SCHEMA_VERSION,
      ...input,
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + RESULT_TTL_MS).toISOString(),
    };
    const stagedPath = path.join(
      this.root,
      'result-index',
      '.staged',
      `${input.resultUuid}.${process.pid}.${Date.now()}.json`,
    );
    await writePrivateJson(stagedPath, record);
    return {
      record,
      stagedPath,
      committedPath: this.resultPath(input.sessionId, input.resultUuid),
    };
  }

  // 【補足】ステップ 2（commit）: stage 済みファイルを本来のパスへ rename して確定させる。
  // 失敗したら stage ファイルを掃除してから例外を再送出する（ゴミファイルを残さないため）。
  async commitCompletedResult(
    staged: StagedCompletedResultRecord,
  ): Promise<void> {
    try {
      await ensurePrivateDirectory(path.dirname(staged.committedPath));
      await fs.rename(staged.stagedPath, staged.committedPath);
      await fs.chmod(staged.committedPath, 0o600);
    } catch (error) {
      await fs.unlink(staged.stagedPath).catch(() => undefined);
      throw error;
    }
  }

  // 【補足】(sessionId, resultUuid) でレコードを引く。次の場合は undefined を返す:
  //   - ファイルが無い / パースできない
  //   - schemaVersion が現行と異なる（古い形式）
  //   - 有効期限切れ（このときファイルも削除する＝読み取り時の遅延クリーンアップ）
  async getCompletedResult(
    sessionId: string,
    resultUuid: string,
  ): Promise<CompletedResultCorrelationRecord | undefined> {
    const record = await readJson<CompletedResultCorrelationRecord>(
      this.resultPath(sessionId, resultUuid),
    );
    if (!record || record.schemaVersion !== SCHEMA_VERSION) return undefined;
    if (Date.parse(record.expiresAt) <= Date.now()) {
      await fs
        .unlink(this.resultPath(sessionId, resultUuid))
        .catch(() => undefined);
      return undefined;
    }
    return record;
  }
}
