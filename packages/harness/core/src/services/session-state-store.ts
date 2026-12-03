/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { isNodeError } from '../utils/errors.js';
import { getSessionStatePath } from './session-state-paths.js';
import {
  FixedSessionStateKeyProvider,
  SessionStateCrypto,
  SessionStateCryptoError,
  SessionStateDecryptionError,
  type SessionStateKeyProvider,
  type SessionStateSealedRecord,
} from './session-state-crypto.js';
import { ENV_SESSION_STATE_PLAINTEXT } from '../config/brand.js';
import { runLogger } from '../utils/runLogger.js';

// 【補足】このファイルの役割: セッションごとの状態ファイル（<設定ホーム>/.../<sessionId>/state.json）を
// 読み書きするストア。トークン使用量のキャッシュ（セグメント 's0'。./session-state-usage.ts が管理）や
// ワークスペースのディレクトリ一覧などを保存し、セッション再開（resume）時に復元できるようにする。
// - 「セグメント（segment）」= キーごとに区切られた保存単位。秘匿したいセグメントは
//   ./session-state-crypto.ts で暗号化して items に、そうでないものは平文のまま data に入れる。
// - 主な利用者: packages/harness/cli/src/thread-manager/thread-session/query/sessionQueryRunner.ts、
//   packages/harness/cli/src/services/contextUsage/contextUsageCollector.ts、
//   packages/harness/cli/src/ui/hooks/useLocalTuiSessionOrchestrator.ts など。
// - 安全性への配慮:
//   1. 同じファイルへの操作はファイルパス単位の Promise チェーンで直列化（同時書き込みで壊れないように）
//   2. 書き込みは一時ファイル → rename の原子的置換（途中でクラッシュしても半端なファイルが残らない）
//   3. ファイル/ディレクトリの権限を 0600/0700 に絞る（他ユーザーから読めないように）
//   4. persist=false の場合はディスクに書かずメモリ上だけで状態を持つ

// 【補足】セグメント名 → 値（復号済み・平文）の辞書。Record<K, V> は Java の Map<K, V> 相当の型。

export type SessionStateSegments = Record<string, unknown>;

// 【補足】プログラム内で扱う「復号済み」の状態。revision は更新のたびに 1 増える版数、
// encryptedSegmentKeys は保存時に暗号化すべきセグメント名の一覧。
export interface SessionStatePayload {
  sessionId: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
  workspaceDirectories?: string[];
  segments: SessionStateSegments;
  encryptedSegmentKeys: string[];
}

// 【補足】ディスク上の state.json の形。data は平文セグメント、items は暗号化済みセグメント。
// SessionStatePayload との相互変換は writePayload() / parseSessionStateFile() が行う。
export interface SessionStateFile {
  sessionId: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
  workspaceDirectories?: string[];
  data: SessionStateSegments;
  items: Record<string, SessionStateSealedRecord>;
}

// 【補足】コンストラクタのオプション。configHomeDir / keyProvider / now はテストで差し替えるための注入口
// （now を固定すれば日時に依存するテストが安定する）。encryptPrivateSegments を省略すると
// 環境変数 ENV_SESSION_STATE_PLAINTEXT（デバッグ用に平文保存したい時に使う）で決まる。
export interface SessionStateStoreOptions {
  projectRoot: string;
  sessionId: string;
  configHomeDir?: string;
  keyProvider?: SessionStateKeyProvider;
  now?: () => Date;
  encryptPrivateSegments?: boolean;
  /**
   * Whether state changes are written to disk.
   *
   * When disabled, an existing state file is loaded once so a resumed session
   * can restore its runtime state, then all changes remain in memory.
   *
   * 日本語
   * 状態の変更をディスクに書き込むかどうか。
   *
   * 無効にした場合、既存の状態ファイルは 1 回だけ読み込まれ（再開したセッションが実行時の状態を
   * 復元できるように）、以降の変更はすべてメモリ上にだけ保持される。
   */
  persist?: boolean;
}

// 【補足】ファイルパスごとの「直前の操作の Promise」。モジュール全体で共有するため、同じファイルを
// 指す SessionStateStore インスタンスが複数あっても操作が直列化される（Java の synchronized の代わり。
// Node.js はシングルスレッドだが、await を挟むと処理が交互に進むので順序制御が必要）。
const operationChainsByFilePath = new Map<string, Promise<void>>();

export class SessionStateStore {
  private readonly projectRoot: string;
  private readonly sessionId: string;
  private readonly filePath: string;
  private readonly crypto: SessionStateCrypto;
  private readonly now: () => Date;
  private readonly encryptPrivateSegments: boolean;
  private readonly persist: boolean;
  // 【補足】persist=false 時のメモリ上の状態。undefined = まだ読み込んでいない、
  // null = 読み込んだがファイルが無かった/削除済み、と意味を区別している。
  private inMemoryPayload: SessionStatePayload | null | undefined;
  // 【補足】既にバックアップを取った壊れた状態ファイルのハッシュ集合（同じ内容で何度も警告/バックアップしないため）。
  private readonly recoveredStateBackups = new Set<string>();

  constructor(options: SessionStateStoreOptions) {
    this.projectRoot = options.projectRoot;
    this.sessionId = options.sessionId;
    this.filePath = getSessionStatePath(
      options.projectRoot,
      options.sessionId,
      options.configHomeDir,
    );
    this.crypto = new SessionStateCrypto(
      options.keyProvider ?? new FixedSessionStateKeyProvider(),
    );
    this.now = options.now ?? (() => new Date());
    this.encryptPrivateSegments =
      options.encryptPrivateSegments ?? shouldEncryptPrivateSegments();
    this.persist = options.persist ?? true;
  }

  getSessionStatePath(): string {
    return this.filePath;
  }

  // 【補足】状態を読み込み、暗号化セグメントも復号した SessionStatePayload を返す。ファイルが無ければ null。
  // persist=false の場合は初回だけファイルを読み、以後はメモリのコピーを返す（呼び出し側が戻り値を
  // 書き換えても内部状態が壊れないよう structuredClone で複製して渡す）。
  async load(): Promise<SessionStatePayload | null> {
    if (!this.persist && this.inMemoryPayload !== undefined) {
      return cloneSessionStatePayload(this.inMemoryPayload);
    }

    const stateFile = await this.readStateFile();
    if (!stateFile) {
      if (!this.persist) {
        this.inMemoryPayload = null;
      }
      return null;
    }

    const payload = await parseSessionStateFile(
      stateFile,
      this.sessionId,
      (segmentKey, envelope) =>
        this.decryptSegment(stateFile, segmentKey, envelope),
    );
    if (!this.persist) {
      this.inMemoryPayload = cloneSessionStatePayload(payload);
    }
    return payload;
  }

  async loadOrCreate(): Promise<SessionStatePayload> {
    return (await this.load()) ?? this.createEmptyPayload();
  }

  // 【補足】渡された状態をそのまま保存する（版数の更新はしない。読み-変更-書きには update() を使う）。
  async save(payload: SessionStatePayload): Promise<void> {
    await this.enqueueOperation(async () => {
      await this.writePayload(payload);
    });
  }

  // 【補足】読み込み → updater で変更 → revision+1・updatedAt 更新 → 保存、を 1 つの直列化された
  // 操作として行う（途中で他の書き込みが割り込まない）。更新後の状態を返す。
  async update(
    updater: (payload: SessionStatePayload) => void | Promise<void>,
  ): Promise<SessionStatePayload> {
    let updatedPayload: SessionStatePayload | undefined;

    await this.enqueueOperation(async () => {
      const payload = (await this.load()) ?? this.createEmptyPayload();
      await updater(payload);
      updatedPayload = {
        ...payload,
        revision: payload.revision + 1,
        updatedAt: this.now().toISOString(),
        ...(payload.workspaceDirectories
          ? { workspaceDirectories: [...payload.workspaceDirectories] }
          : {}),
        segments: { ...payload.segments },
        encryptedSegmentKeys: [...payload.encryptedSegmentKeys],
      };
      await this.writePayload(updatedPayload);
    });

    if (!updatedPayload) {
      throw new Error('Session state update did not produce a payload.');
    }
    return updatedPayload;
  }

  // 【補足】1 つのセグメントだけを読む。全体を復号する load() より軽い（必要な 1 件だけ復号する）。
  // ジェネリクス T は呼び出し側が期待する型だが、実行時の検証はしない（as T はキャストに過ぎない）。
  async getSegment<T = unknown>(segmentKey: string): Promise<T | undefined> {
    if (!this.persist) {
      const payload = await this.load();
      return payload?.segments[segmentKey] as T | undefined;
    }

    const stateFile = await this.readStateFile();
    if (!stateFile) {
      return undefined;
    }
    validateSessionStateFile(stateFile, this.sessionId);

    const encryptedRecord = stateFile.items[segmentKey];
    if (encryptedRecord) {
      return (await this.decryptSegment(
        stateFile,
        segmentKey,
        encryptedRecord,
      )) as T;
    }
    return stateFile.data[segmentKey] as T | undefined;
  }

  // 【補足】1 セグメントを復号して JSON として解析する。
  // 例外的に、使用量キャッシュ 's0' が認証失敗（改ざん/鍵違い等）した場合だけは回復を試みる:
  // 1. 証拠として元ファイルの内容を <state.json>.s0-<sha256>.bak に退避する（persist 時のみ）
  // 2. 警告ログを 1 回だけ出す
  // 3. 「履歴が不完全」を示すマーカー値を返し、セッション自体は継続できるようにする
  private async decryptSegment(
    stateFile: SessionStateFile,
    segmentKey: string,
    envelope: SessionStateSealedRecord,
  ): Promise<unknown> {
    try {
      const decrypted = await this.crypto.decrypt(envelope, {
        sessionId: this.sessionId,
        projectRoot: this.projectRoot,
        segmentKey,
      });
      return JSON.parse(decrypted) as unknown;
    } catch (error) {
      // Only the disposable usage cache may recover. Format/JSON errors and
      // other private segments remain strict failures.
      //
      // 日本語
      // 回復を許すのは使い捨て可能な使用量キャッシュだけ。形式/JSON のエラーや
      // その他の秘匿セグメントは厳格に失敗として扱う。
      if (
        segmentKey !== 's0' ||
        !(error instanceof SessionStateDecryptionError)
      ) {
        throw error;
      }
      const contents = JSON.stringify(stateFile, null, 2) + '\n';
      const digest = createHash('sha256').update(contents).digest('hex');
      const backupPath = `${this.filePath}.s0-${digest}.bak`;
      if (!this.recoveredStateBackups.has(digest)) {
        // Do not change state if preserving the evidence fails. Ephemeral
        // sessions keep the original file untouched and must not write backups.
        //
        // 日本語
        // 証拠の保存に失敗したら状態を変えない（例外がそのまま伝播する）。一時的な（ephemeral）
        // セッションは元ファイルに手を付けず、バックアップも書いてはならない。
        if (this.persist) await atomicWriteFile(backupPath, contents);
        this.recoveredStateBackups.add(digest);
        runLogger.warn(
          '[session-state] usage authentication failed; estimating context; historical totals unavailable',
          {
            sessionId: this.sessionId,
            segmentKey,
            ...(this.persist ? { backupPath } : {}),
          },
        );
      }
      // Keep a marker rather than zero usage: credits-only flushes must not
      // manufacture a token anchor, and new charges cannot restore old totals.
      //
      // 日本語
      // 使用量ゼロではなくマーカーを残す: クレジットだけの書き出し（flush）がトークンの基準点
      // （anchor）をでっち上げてはならず、また新たな課金を足しても過去の合計は復元できないため。
      // 【補足】ゼロを返すと「このセッションはまだ 0 トークン」と誤認され、コンテキスト使用量表示や
      // 累計が誤った値になる。historyIncomplete: true で「過去分は不明」と後段に伝える。
      return {
        updatedAt: stateFile.updatedAt,
        historyIncomplete: true,
      };
    }
  }

  // 【補足】セッションに追加されたワークスペースディレクトリ一覧（/directory add 等で増える）を読む。
  async getWorkspaceDirectories(): Promise<string[] | undefined> {
    if (!this.persist) {
      const payload = await this.load();
      return payload?.workspaceDirectories
        ? [...payload.workspaceDirectories]
        : undefined;
    }

    const stateFile = await this.readStateFile();
    if (!stateFile) {
      return undefined;
    }
    validateSessionStateFile(stateFile, this.sessionId);
    return parseStringArray(stateFile.workspaceDirectories);
  }

  // 【補足】ワークスペースディレクトリ一覧を書き込む。persist 時は暗号化セグメントを復号せずに
  // ファイルのトップレベル項目だけを書き換える（全体を復号→再暗号化するより軽く、復号失敗の影響も受けない）。
  async setWorkspaceDirectories(directories: readonly string[]): Promise<void> {
    if (!this.persist) {
      await this.update((payload) => {
        payload.workspaceDirectories = [...directories];
      });
      return;
    }

    await this.enqueueOperation(async () => {
      const now = this.now().toISOString();
      const existingStateFile = await this.readStateFile();
      const stateFile: SessionStateFile = existingStateFile ?? {
        sessionId: this.sessionId,
        revision: 0,
        createdAt: now,
        updatedAt: now,
        data: {},
        items: {},
      };
      validateSessionStateFile(stateFile, this.sessionId);

      await atomicWriteStateFile(this.filePath, {
        ...stateFile,
        revision: stateFile.revision + 1,
        updatedAt: now,
        workspaceDirectories: [...directories],
      });
    });
  }

  /** Creates and owns a new state file without replacing existing session state. （既存のセッション状態を置き換えずに、新しい状態ファイルを作成して所有する） */
  // 【補足】'wx' フラグ（存在すれば失敗する排他的作成）で開くので、同じ sessionId のファイルが既にあると
  // EEXIST エラーになる。新規セッション作成時に、既存セッションの状態を誤って上書きしないための仕組み。
  // 途中で失敗したら、自分が作ったファイルだけを削除して後始末する。
  async createExclusive(
    workspaceDirectories?: readonly string[],
  ): Promise<void> {
    await this.enqueueOperation(async () => {
      if (!this.persist) {
        if (this.inMemoryPayload !== undefined && this.inMemoryPayload !== null) {
          throw Object.assign(new Error('Session state already exists.'), {
            code: 'EEXIST',
          });
        }
        const payload = this.createEmptyPayload();
        if (workspaceDirectories) {
          payload.workspaceDirectories = [...workspaceDirectories];
        }
        this.inMemoryPayload = payload;
        return;
      }

      const now = this.now().toISOString();
      const stateFile: SessionStateFile = {
        sessionId: this.sessionId,
        revision: 1,
        createdAt: now,
        updatedAt: now,
        ...(workspaceDirectories
          ? { workspaceDirectories: [...workspaceDirectories] }
          : {}),
        data: {},
        items: {},
      };
      const directory = path.dirname(this.filePath);
      await fs.mkdir(directory, { recursive: true, mode: 0o700 });
      await chmodIfSupported(directory, 0o700);

      let created = false;
      let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
      try {
        handle = await fs.open(this.filePath, 'wx', 0o600);
        created = true;
        await handle.writeFile(`${JSON.stringify(stateFile, null, 2)}\n`, 'utf8');
        await handle.sync();
        await handle.close();
        handle = undefined;
        await chmodIfSupported(this.filePath, 0o600);
        await fsyncDirectoryIfSupported(directory);
      } catch (error) {
        await handle?.close().catch(() => undefined);
        if (created) {
          await fs.rm(this.filePath, { force: true });
        }
        throw error;
      }
    });
  }

  // 【補足】セグメントを 1 件設定する。暗号化するかは options.encrypted で指定でき、省略時は
  // 既存セグメントならその設定を引き継ぎ、新規セグメントなら暗号化する（安全側の既定値）。
  async setSegment(
    segmentKey: string,
    value: unknown,
    options: { encrypted?: boolean } = {},
  ): Promise<SessionStatePayload> {
    return this.update((payload) => {
      const hadSegment = Object.prototype.hasOwnProperty.call(
        payload.segments,
        segmentKey,
      );
      payload.segments[segmentKey] = value;
      const encryptedKeys = new Set(payload.encryptedSegmentKeys);
      const shouldEncrypt =
        options.encrypted ??
        (hadSegment ? encryptedKeys.has(segmentKey) : true);
      if (shouldEncrypt) {
        encryptedKeys.add(segmentKey);
      } else {
        encryptedKeys.delete(segmentKey);
      }
      payload.encryptedSegmentKeys = [...encryptedKeys].sort();
    });
  }

  async deleteSegment(segmentKey: string): Promise<SessionStatePayload> {
    return this.update((payload) => {
      delete payload.segments[segmentKey];
      payload.encryptedSegmentKeys = payload.encryptedSegmentKeys.filter(
        (key) => key !== segmentKey,
      );
    });
  }

  async delete(): Promise<void> {
    await this.enqueueOperation(async () => {
      if (!this.persist) {
        this.inMemoryPayload = null;
        return;
      }
      await fs.rm(this.filePath, { force: true });
    });
  }

  private createEmptyPayload(): SessionStatePayload {
    const now = this.now().toISOString();
    return {
      sessionId: this.sessionId,
      revision: 0,
      createdAt: now,
      updatedAt: now,
      segments: {},
      encryptedSegmentKeys: [],
    };
  }

  // 【補足】state.json を読んで JSON 解析する。ファイルが無い（ENOENT）なら null、
  // JSON が壊れていれば SessionStateCryptoError に変換して投げる。
  private async readStateFile(): Promise<SessionStateFile | null> {
    try {
      const raw = await fs.readFile(this.filePath, 'utf8');
      return JSON.parse(raw) as SessionStateFile;
    } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT') {
        return null;
      }
      if (error instanceof SyntaxError) {
        throw new SessionStateCryptoError(
          `Session state file contains invalid JSON: ${this.filePath}`,
        );
      }
      throw error;
    }
  }

  // 【補足】SessionStatePayload をディスク形式（SessionStateFile）に変換して原子的に書き込む。
  // 暗号化対象のセグメントは items に暗号化して入れ、それ以外は data に平文で入れる。
  // 作成日時（createdAt）は既存ファイルの値を引き継ぐ。
  private async writePayload(payload: SessionStatePayload): Promise<void> {
    if (payload.sessionId !== this.sessionId) {
      throw new Error('Session state payload sessionId does not match store.');
    }

    if (!this.persist) {
      this.inMemoryPayload = cloneSessionStatePayload(payload);
      return;
    }

    const existingStateFile = await this.readStateFile();
    const encryptedSegmentKeys = new Set(payload.encryptedSegmentKeys);
    const data: SessionStateSegments = {};
    const items: Record<string, SessionStateSealedRecord> = {};

    for (const [segmentKey, segmentValue] of Object.entries(payload.segments)) {
      if (encryptedSegmentKeys.has(segmentKey) && this.encryptPrivateSegments) {
        items[segmentKey] = await this.crypto.encrypt(
          JSON.stringify(segmentValue),
          {
            sessionId: this.sessionId,
            projectRoot: this.projectRoot,
            segmentKey,
          },
          {
            createdAt:
              existingStateFile?.items[segmentKey]?.c ?? payload.createdAt,
            updatedAt: payload.updatedAt,
          },
        );
      } else {
        data[segmentKey] = segmentValue;
      }
    }

    const stateFile: SessionStateFile = {
      sessionId: payload.sessionId,
      revision: payload.revision,
      createdAt: existingStateFile?.createdAt ?? payload.createdAt,
      updatedAt: payload.updatedAt,
      ...(payload.workspaceDirectories
        ? { workspaceDirectories: [...payload.workspaceDirectories] }
        : existingStateFile?.workspaceDirectories
          ? {
              workspaceDirectories: [...existingStateFile.workspaceDirectories],
            }
          : {}),
      data,
      items,
    };

    await atomicWriteStateFile(this.filePath, stateFile);
  }

  private async enqueueOperation<T>(operation: () => Promise<T>): Promise<T> {
    return enqueueStateFileOperation(this.filePath, operation);
  }
}

function cloneSessionStatePayload(
  payload: SessionStatePayload | null,
): SessionStatePayload | null {
  return payload === null ? null : structuredClone(payload);
}

// 【補足】同じファイルパスへの操作を順番に実行するための簡易キュー。
// 1. 直前の操作の Promise を取り出し、その完了（成否問わず: catch で失敗を握りつぶす）後に operation を実行
// 2. 「次の操作が待つべき Promise」として、結果を捨てた next を登録
// 3. 自分が最後の操作なら、完了後に Map から削除（メモリリーク防止）
// 呼び出し元には operation 自身の結果（run）を返すので、エラーは呼び出し元に正しく伝わる。
function enqueueStateFileOperation<T>(
  filePath: string,
  operation: () => Promise<T>,
): Promise<T> {
  const previous = operationChainsByFilePath.get(filePath) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(() => operation());
  const next = run.then(
    () => undefined,
    () => undefined,
  );
  operationChainsByFilePath.set(filePath, next);
  void next.finally(() => {
    if (operationChainsByFilePath.get(filePath) === next) {
      operationChainsByFilePath.delete(filePath);
    }
  });
  return run;
}

function shouldEncryptPrivateSegments(): boolean {
  return !isTruthyEnv(process.env[ENV_SESSION_STATE_PLAINTEXT]);
}

function isTruthyEnv(value: string | undefined): boolean {
  return value === '1' || value === 'true' || value === 'yes';
}

// 【補足】ディスク形式（SessionStateFile）を検証し、暗号化セグメントを復号して SessionStatePayload に変換する。
async function parseSessionStateFile(
  stateFile: SessionStateFile,
  expectedSessionId: string,
  decryptSegment: (
    segmentKey: string,
    record: SessionStateSealedRecord,
  ) => Promise<unknown>,
): Promise<SessionStatePayload> {
  validateSessionStateFile(stateFile, expectedSessionId);

  const segments: SessionStateSegments = { ...stateFile.data };
  const encryptedSegmentKeys = Object.keys(stateFile.items).sort();
  for (const segmentKey of encryptedSegmentKeys) {
    const record = stateFile.items[segmentKey];
    if (!record) {
      continue;
    }
    segments[segmentKey] = await decryptSegment(segmentKey, record);
  }

  const workspaceDirectories = parseStringArray(stateFile.workspaceDirectories);

  return {
    sessionId: stateFile.sessionId,
    revision: stateFile.revision,
    createdAt: stateFile.createdAt,
    updatedAt: stateFile.updatedAt,
    ...(workspaceDirectories ? { workspaceDirectories } : {}),
    segments,
    encryptedSegmentKeys,
  };
}

// 【補足】読み込んだファイルが期待するセッションのものか・形が正しいかを実行時に検証する。
function validateSessionStateFile(
  stateFile: SessionStateFile,
  expectedSessionId: string,
): void {
  if (stateFile.sessionId !== expectedSessionId) {
    throw new Error('Session state file sessionId does not match store.');
  }
  if (
    typeof stateFile.revision !== 'number' ||
    typeof stateFile.createdAt !== 'string' ||
    typeof stateFile.updatedAt !== 'string' ||
    !stateFile.data ||
    typeof stateFile.data !== 'object' ||
    !stateFile.items ||
    typeof stateFile.items !== 'object'
  ) {
    throw new Error('Session state file has an invalid shape.');
  }
}

// 【補足】すべての要素が文字列の配列ならそれを返し、そうでなければ undefined（部分的に壊れた値は採用しない）。
// `item is string` は型ガード（type predicate）で、filter の結果の型を string[] に絞り込む。
function parseStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const strings = value.filter(
    (item): item is string => typeof item === 'string',
  );
  return strings.length === value.length ? strings : undefined;
}

async function atomicWriteStateFile(
  filePath: string,
  stateFile: SessionStateFile,
): Promise<void> {
  await atomicWriteFile(filePath, `${JSON.stringify(stateFile, null, 2)}\n`);
}

// 【補足】原子的な書き込み:
// 1. 同じディレクトリに一意な名前の一時ファイルを作成（'wx' で排他作成、権限 0600）
// 2. 内容を書き、sync() でディスクへ確実に反映
// 3. rename で本来のファイル名に置き換え（同一ファイルシステム内の rename は原子的）
// 4. ディレクトリも fsync して rename 自体を永続化
// 途中で失敗した場合は finally で一時ファイルを削除する。
async function atomicWriteFile(
  filePath: string,
  contents: string,
): Promise<void> {
  const directory = path.dirname(filePath);
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  await chmodIfSupported(directory, 0o700);

  const temporaryPath = `${filePath}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`;
  let renamed = false;
  try {
    const handle = await fs.open(temporaryPath, 'wx', 0o600);
    try {
      await handle.writeFile(contents, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }

    await fs.rename(temporaryPath, filePath);
    renamed = true;
    await chmodIfSupported(filePath, 0o600);
    await fsyncDirectoryIfSupported(directory);
  } finally {
    if (!renamed) {
      await fs.rm(temporaryPath, { force: true });
    }
  }
}

// 【補足】権限変更。chmod をサポートしない環境（ENOSYS）や Windows の EPERM は無視する。
async function chmodIfSupported(
  targetPath: string,
  mode: number,
): Promise<void> {
  try {
    await fs.chmod(targetPath, mode);
  } catch (error) {
    if (
      !isNodeError(error) ||
      (error.code !== 'ENOSYS' &&
        !(process.platform === 'win32' && error.code === 'EPERM'))
    ) {
      throw error;
    }
  }
}

// 【補足】ディレクトリの fsync。OS/ファイルシステムによってはディレクトリを開けない・sync できないので、
// その種のエラーは無視する（Windows では EISDIR/EPERM 等になる）。
async function fsyncDirectoryIfSupported(directory: string): Promise<void> {
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(directory, 'r');
    await handle.sync();
  } catch (error) {
    if (
      !isNodeError(error) ||
      (error.code !== 'EINVAL' &&
        error.code !== 'EISDIR' &&
        error.code !== 'ENOSYS' &&
        error.code !== 'ENOTSUP' &&
        error.code !== 'EPERM')
    ) {
      throw error;
    }
  } finally {
    await handle?.close();
  }
}
