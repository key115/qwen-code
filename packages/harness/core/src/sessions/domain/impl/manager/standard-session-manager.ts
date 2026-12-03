/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as nodePath from 'node:path';
import { randomUUID } from 'node:crypto';
import type { SessionManager } from '../../interface/manager/session-manager.js';
import type { SessionDeleteOptions } from '../../interface/manager/session-delete-options.js';
import type { SessionLoadOptions } from '../../interface/manager/session-load-options.js';
import type { SessionForkOptions } from '../../interface/manager/session-fork-options.js';
import type { SessionRenameOptions } from '../../interface/manager/session-rename-options.js';
import { getConfigHomeDir } from '../../../config/sessions-config.js';
import { SessionError } from '../../interface/exception/session-error.js';
import type { Session } from '../../interface/session/session.js';
import type { SessionStamp } from '../../interface/stamp/session-stamp.js';
import type { MessageStamp } from '../../interface/stamp/message-stamp.js';
import { buildSession } from '../../../factory/session-factory.js';
import type { FileSystemSessionReader } from '../../../infra/reader/file-system-reader.js';
import type { SessionFileMetadata } from '../../../infra/entry/file-metadata-entry.js';
import type { SessionTranscriptStore } from '../../interface/writer/session-transcript-store.js';
import { isTranscriptMessageEntry } from '../../../infra/entry/transcript-entry.js';
import type { TranscriptEntry } from '../../../infra/entry/transcript-entry.js';
import type { TranscriptMessageEntry } from '../../../infra/entry/transcript-message-entry.js';
import {
  isNumericSessionIndex,
  isSafeSessionFileStem,
  isUuidSessionId,
  resolveBucketDir,
} from '../../../utils/session-utils.js';

// 【補足】このファイルの役割:
// - SessionManager インターフェースの標準実装。セッション（会話記録 transcript）の一覧・読み込み・
//   新規作成・削除・リネーム・フォーク（分岐コピー）を提供する。
// - 実際のファイル I/O は FileSystemSessionReader（infra/reader/file-system-reader.ts）に、
//   メタデータ書き込み（タイトル変更）は SessionTranscriptStore に委譲する。
// - 生成元: `sessions/factory/session-manager-factory.ts` の createSessionManager()。
// - セッションファイルの配置: `<configHomeDir>/projects/<サニタイズしたプロジェクトパス>/<sessionId>.jsonl`
//   （この「プロジェクトごとのディレクトリ」を bucket（バケット）と呼ぶ。resolveBucketDir() 参照）。
// - Session オブジェクトの組み立ては factory/session-factory.ts の buildSession() が担う。
//
// 【補足】定数: セッションファイルの拡張子 / 一覧取得時に同時に読むファイル数の上限 /
// セッションタイトルの最大文字数。
const SESSION_FILE_EXTENSION = '.jsonl';
const LIST_READ_CONCURRENCY = 8;
const MAX_SESSION_TITLE_LENGTH = 200;

export interface StandardSessionManagerOptions {
  readonly repository: FileSystemSessionReader;
  /**
   * Required for operations that mutate transcript metadata, such as
   * {@link SessionManager.rename}.
   *
   * 日本語
   * transcript のメタデータを書き換える操作（{@link SessionManager.rename} など）に必要。
   * 【補足】省略可能（`?`）なので、読み取り専用で使う場合は渡さなくてよい。未設定で rename() を呼ぶと例外になる。
   */
  readonly store?: SessionTranscriptStore;
}

/** Default {@link SessionManager} implementation backed by the file-system repository. （ファイルシステム上のリポジトリを使う、{@link SessionManager} の既定実装） */
export class StandardSessionManager implements SessionManager {
  private readonly repository: FileSystemSessionReader;
  private readonly store: SessionTranscriptStore | undefined;

  constructor(options: StandardSessionManagerOptions) {
    this.repository = options.repository;
    this.store = options.store;
  }

  // 【補足】指定プロジェクトのセッション一覧を返す。処理の流れ:
  //   1. bucket ディレクトリ内の .jsonl ファイルを列挙し、除外 ID（excludeSessionIds）を外す
  //   2. LIST_READ_CONCURRENCY（8）件ずつ Promise.all で並列にメタデータを読む
  //      （全ファイルを一度に開くとファイルディスクリプタを使い切る恐れがあるため、バッチに分けている）
  //   3. 読み込みに失敗したファイルは .catch(() => null) で黙って捨てる（壊れたファイル 1 つで一覧全体が失敗しないように）
  //   4. 同じ sessionId が複数あれば updatedAt が新しい方を残す（重複排除）
  //   5. 更新日時の新しい順に並べ、1 始まりの index を振る（`/resume 3` のような番号指定で使う）
  async list(
    projectDir: string,
    options?: SessionLoadOptions,
  ): Promise<readonly Session[]> {
    const bucketDir = resolveBucketDir(projectDir, options?.bucketDir);
    const currentSessionId = options?.currentSessionId;
    const excludes = new Set(options?.excludeSessionIds ?? []);

    const filePaths = (await this.repository.listSessionFiles(bucketDir))
      .filter((path) => !excludes.has(nodePath.basename(path, SESSION_FILE_EXTENSION)));

    const rawSessions: Array<Session | null> = [];
    for (
      let offset = 0;
      offset < filePaths.length;
      offset += LIST_READ_CONCURRENCY
    ) {
      const batch = filePaths.slice(offset, offset + LIST_READ_CONCURRENCY);
      rawSessions.push(
        ...(await Promise.all(
          batch.map((sessionPath) =>
            this.repository
              .readSessionMetadata(sessionPath)
              .then((metadata) =>
                this.toSession(metadata, currentSessionId, projectDir),
              )
              .catch(() => null),
          ),
        )),
      );
    }

    const dedupedById = new Map<string, Session>();
    for (const session of rawSessions) {
      if (!session) continue;
      const existing = dedupedById.get(session.getSessionId());
      if (
        !existing ||
        new Date(session.getUpdatedAt()).getTime() >
          new Date(existing.getUpdatedAt()).getTime()
      ) {
        dedupedById.set(session.getSessionId(), session);
      }
    }

    const sessions = Array.from(dedupedById.values()).sort(
      (left, right) =>
        new Date(right.getUpdatedAt()).getTime() -
        new Date(left.getUpdatedAt()).getTime(),
    );

    sessions.forEach((session, index) => {
      session.setIndex(index + 1);
    });

    return sessions;
  }

  // 【補足】全プロジェクト横断のセッション一覧。configHomeDir 配下を対象に list() と同じ手順で読み込むが、
  // 並び順は「プロジェクトディレクトリ名の昇順 → 同じプロジェクト内では更新日時の新しい順」。
  // projectDir を渡さないので、toSession() 側でメタデータの directories / cwd からプロジェクトを推定する。
  async listAll(
    options?: SessionLoadOptions,
  ): Promise<readonly Session[]> {
    const currentSessionId = options?.currentSessionId;
    const excludes = new Set(options?.excludeSessionIds ?? []);

    const filePaths = (
      await this.repository.listAllSessionFiles(
        getConfigHomeDir(),
        options?.filter,
      )
    ).filter((path) => !excludes.has(nodePath.basename(path, SESSION_FILE_EXTENSION)));

    const rawSessions: Array<Session | null> = [];
    for (
      let offset = 0;
      offset < filePaths.length;
      offset += LIST_READ_CONCURRENCY
    ) {
      const batch = filePaths.slice(offset, offset + LIST_READ_CONCURRENCY);
      rawSessions.push(
        ...(await Promise.all(
          batch.map((sessionPath) =>
            this.repository
              .readSessionMetadata(sessionPath)
              .then((metadata) => this.toSession(metadata, currentSessionId))
              .catch(() => null),
          ),
        )),
      );
    }

    const dedupedById = new Map<string, Session>();
    for (const session of rawSessions) {
      if (!session) continue;
      const existing = dedupedById.get(session.getSessionId());
      if (
        !existing ||
        new Date(session.getUpdatedAt()).getTime() >
          new Date(existing.getUpdatedAt()).getTime()
      ) {
        dedupedById.set(session.getSessionId(), session);
      }
    }

    const sessions = Array.from(dedupedById.values()).sort((left, right) => {
      const projectDirCompare = left.getProjectDir().localeCompare(right.getProjectDir());
      if (projectDirCompare !== 0) {
        return projectDirCompare;
      }
      return (
        new Date(right.getUpdatedAt()).getTime() -
        new Date(left.getUpdatedAt()).getTime()
      );
    });

    sessions.forEach((session, index) => {
      session.setIndex(index + 1);
    });

    return sessions;
  }

  // 【補足】最も新しく更新されたセッションを返す（`--continue` のような「直前の会話を再開」用途）。
  // 1 件も無ければ SessionError を投げる。
  async loadLatest(
    projectDir: string,
    options?: SessionLoadOptions,
  ): Promise<Session> {
    const sessions = await this.list(projectDir, options);
    if (sessions.length === 0) {
      throw SessionError.noSessionsFound();
    }
    return sessions[0];
  }

  // 【補足】sessionId を指定して 1 件読み込む。ファイルが無ければ null を返す（例外ではない）。
  // index は一覧上の番号が決まらないので 0 にする。
  async loadById(
    projectDir: string,
    sessionId: string,
    options?: SessionLoadOptions,
  ): Promise<Session | null> {
    // 【補足】sessionId はそのままファイル名に使われるため、`../` などを含む値を弾いて
    // パストラバーサル（想定外のディレクトリへのアクセス）を防ぐ。
    if (!isSafeSessionFileStem(sessionId)) {
      return null;
    }

    if (options?.excludeSessionIds?.includes(sessionId)) {
      throw SessionError.sessionNotFound(
        sessionId,
        resolveBucketDir(projectDir, options?.bucketDir),
      );
    }

    const bucketDir = resolveBucketDir(projectDir, options?.bucketDir);
    const sessionPath = nodePath.join(bucketDir, `${sessionId}${SESSION_FILE_EXTENSION}`);

    let metadata: SessionFileMetadata;
    try {
      metadata = await this.repository.readSessionMetadata(sessionPath);
    } catch (error) {
      // 【補足】ENOENT =「ファイルが存在しない」。これだけは null 扱いにし、権限エラー等はそのまま再送出する。
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return null;
      }
      throw error;
    }

    const session = this.toSession(
      metadata,
      options?.currentSessionId,
      projectDir,
    );
    session.setIndex(0);
    return session;
  }

  // 【補足】list() で振った 1 始まりの番号でセッションを取得する。範囲外なら SessionError。
  async loadByIndex(
    projectDir: string,
    index: number,
    options?: SessionLoadOptions,
  ): Promise<Session> {
    const sessions = await this.list(projectDir, options);
    if (sessions.length === 0) {
      throw SessionError.noSessionsFound();
    }
    if (index <= 0 || index > sessions.length) {
      throw SessionError.invalidSessionIdentifier(
        String(index),
        resolveBucketDir(projectDir, options?.bucketDir),
      );
    }
    return sessions[index - 1];
  }

  // 【補足】ユーザー入力（ID か番号か分からない文字列）からセッションを解決する。判定順:
  //   1. 正の整数の形でなければ → ID として loadById()。見つからなければエラー
  //   2. 数字の形なら → まず一覧から「その文字列と同じ ID」を探す（数字だけの ID もあり得るため）
  //   3. それも無ければ → 一覧の番号として扱う
  async loadByIdOrIndex(
    projectDir: string,
    idOrIndex: string,
    options?: SessionLoadOptions,
  ): Promise<Session> {
    const trimmed = idOrIndex.trim();

    if (!isNumericSessionIndex(trimmed)) {
      const direct = await this.loadById(projectDir, trimmed, options);
      if (direct) {
        return direct;
      }
      throw SessionError.invalidSessionIdentifier(
        trimmed,
        resolveBucketDir(projectDir, options?.bucketDir),
      );
    }

    const sessions = await this.list(projectDir, options);
    if (sessions.length === 0) {
      throw SessionError.noSessionsFound();
    }

    const byId = sessions.find((session) => session.getSessionId() === trimmed);
    if (byId) {
      return byId;
    }

    const index = Number.parseInt(trimmed, 10);
    if (index > 0 && index <= sessions.length) {
      return sessions[index - 1];
    }

    throw SessionError.invalidSessionIdentifier(
      trimmed,
      resolveBucketDir(projectDir, options?.bucketDir),
    );
  }

  // 【補足】新しいセッションをメモリ上に作る（ファイルはまだ書かない）。stamp（初期値の束）が無ければ
  // ランダムな UUID と現在時刻で作成する。
  async create(stamp?: SessionStamp): Promise<Session> {
    return buildSession(
      stamp ?? {
        sessionId: randomUUID(),
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    );
  }

  // 【補足】stamp に sessionPath があればファイルから読み直し、読めなければ stamp の値だけで Session を組み立てる。
  async loadByStamp(stamp: SessionStamp): Promise<Session> {
    if (stamp.sessionPath) {
      try {
        const metadata = await this.repository.readSessionMetadata(
          stamp.sessionPath,
        );
        return this.toSession(
          metadata,
          stamp.isCurrentSession ? stamp.sessionId : undefined,
          stamp.projectDir,
        );
      } catch {
        // Fall through to construction from stamp.
        // 読み込みに失敗したら、下の stamp からの構築にそのまま進む。
      }
    }
    return buildSession(stamp);
  }

  // 【補足】セッションファイルを削除する。不正な ID の場合は何もせず false を返す。
  async delete(
    projectDir: string,
    sessionId: string,
    options?: SessionDeleteOptions,
  ): Promise<boolean> {
    if (!isSafeSessionFileStem(sessionId)) {
      return false;
    }
    const bucketDir = resolveBucketDir(projectDir, options?.bucketDir);
    const sessionPath = nodePath.join(bucketDir, `${sessionId}${SESSION_FILE_EXTENSION}`);
    return this.repository.deleteSessionFile(sessionPath);
  }

  // 【補足】セッションにユーザー指定のタイトルを付ける。手順:
  //   1. タイトルを正規化（改行→空白、前後空白除去、空・200 文字超はエラー）
  //   2. 対象セッションを読み込み、store から writer（書き込み担当）を取得
  //   3. custom-title エントリを追記して flush。finally で必ず writer を close（ロック等の解放漏れ防止）
  //   4. 読み直して最新状態の Session を返す（読み直せなければ元の Session）
  async rename(
    projectDir: string,
    sessionId: string,
    title: string,
    options?: SessionRenameOptions,
  ): Promise<Session> {
    if (!this.store) {
      throw new Error(
        'SessionTranscriptStore is required to rename a session.',
      );
    }

    const normalizedTitle = normalizeSessionTitle(title);
    const bucketDir = resolveBucketDir(projectDir, options?.bucketDir);
    const session = await this.loadById(projectDir, sessionId, {
      bucketDir,
    });
    if (!session) {
      throw SessionError.sessionNotFound(sessionId, bucketDir);
    }

    const writer = await this.store.acquireWriter(session, { bucketDir });
    try {
      await writer.recordCustomTitle(normalizedTitle);
      await writer.flush();
    } finally {
      await writer.close();
    }

    const reloaded = await this.loadById(projectDir, sessionId, { bucketDir });
    return reloaded ?? session;
  }

  // 【補足】loadById() と同じだが、見つからない場合は null ではなく SessionError を投げる。
  async info(
    projectDir: string,
    sessionId: string,
    options?: SessionLoadOptions,
  ): Promise<Session> {
    const session = await this.loadById(projectDir, sessionId, options);
    if (!session) {
      throw SessionError.sessionNotFound(
        sessionId,
        resolveBucketDir(projectDir, options?.bucketDir),
      );
    }
    return session;
  }

  // 【補足】既存セッションを新しい sessionId へコピーして分岐（fork）させる。手順:
  //   1. 元 ID と新 ID を検証（安全なファイル名か、新 ID は UUID 形式か、同じ ID でないか）
  //   2. 元セッションの全エントリを読み、メッセージ行だけを取り出す
  //   3. resumeSessionAt が指定されていれば、その uuid のメッセージまでで切り詰める（途中から分岐）
  //   4. 各メッセージの sessionId を新 ID に書き換え、forkedFrom（分岐元情報）を付ける
  //   5. relocated（作業ディレクトリ）、worktree-state（worktree は引き継がない = null）、tag、
  //      custom-title のメタデータ行を追加し、新しい .jsonl として書き出す
  //   6. 書いた内容から Session オブジェクトを組み立てて返す
  async fork(
    projectDir: string,
    sessionId: string,
    options?: SessionForkOptions,
  ): Promise<Session> {
    if (!isSafeSessionFileStem(sessionId)) {
      throw SessionError.invalidSessionIdentifier(
        sessionId,
        resolveBucketDir(projectDir, options?.bucketDir),
      );
    }

    const targetSessionId = options?.targetSessionId ?? randomUUID();
    if (
      !isSafeSessionFileStem(targetSessionId) ||
      !isUuidSessionId(targetSessionId)
    ) {
      throw SessionError.invalidSessionIdentifier(
        targetSessionId,
        resolveBucketDir(projectDir, options?.bucketDir),
      );
    }
    if (targetSessionId === sessionId) {
      throw SessionError.invalidSessionIdentifier(
        targetSessionId,
        resolveBucketDir(projectDir, options?.bucketDir),
      );
    }

    const bucketDir = resolveBucketDir(projectDir, options?.bucketDir);
    const sourceSession = await this.loadById(projectDir, sessionId, {
      bucketDir,
    });
    if (!sourceSession) {
      throw SessionError.sessionNotFound(sessionId, bucketDir);
    }

    const sourcePath = nodePath.join(
      bucketDir,
      `${sessionId}${SESSION_FILE_EXTENSION}`,
    );
    const targetPath = nodePath.join(
      bucketDir,
      `${targetSessionId}${SESSION_FILE_EXTENSION}`,
    );

    const sourceEntries = await this.repository.readSessionEntries(sourcePath);
    if (sourceEntries.length === 0) {
      throw SessionError.sessionNotFound(sessionId, bucketDir);
    }

    let messages = sourceEntries.filter(isTranscriptMessageEntry);
    if (options?.resumeSessionAt) {
      const cutoffIndex = messages.findIndex(
        (message) => message.uuid === options!.resumeSessionAt,
      );
      if (cutoffIndex === -1) {
        throw SessionError.invalidSessionIdentifier(
          options.resumeSessionAt,
          bucketDir,
        );
      }
      messages = messages.slice(0, cutoffIndex + 1);
    }

    if (messages.length === 0) {
      throw new Error('No conversation to branch.');
    }

    // Aligned with ForkSessionService.buildForkEntries:
    // each copied message gets its own forkedFrom pointing at itself, and
    // isSidechain is explicitly reset to false.  When the caller supplies
    // an explicit forkedFrom override (e.g. interactive re-branch) every
    // message shares that single provenance instead.
    //
    // 日本語
    // ForkSessionService.buildForkEntries と挙動を揃えている:
    // コピーした各メッセージには自分自身（元セッション内の同じメッセージ）を指す forkedFrom を付け、
    // isSidechain は明示的に false に戻す。呼び出し側が forkedFrom を明示的に指定した場合
    // （例: 対話的な再分岐）は、全メッセージがその 1 つの分岐元情報を共有する。
    // 【補足】`{ ...obj, key: value }` はスプレッド構文。元オブジェクトをコピーしつつ一部キーを上書きする
    // （元の entry は変更しない）。
    const explicitForkedFrom = options?.forkedFrom;

    const forkedMessageEntries: TranscriptMessageEntry[] = messages.map(
      (message) =>
        ({
          ...(message as Record<string, unknown>),
          sessionId: targetSessionId,
          isSidechain: false,
          forkedFrom: explicitForkedFrom ?? {
            sessionId,
            messageUuid: message.uuid,
          },
        }) as TranscriptMessageEntry,
    );

    const forkEntries: TranscriptEntry[] = [...forkedMessageEntries];

    forkEntries.push({
      type: 'relocated',
      sessionId: targetSessionId,
      relocatedCwd: sourceSession.getCwd(),
    });

    forkEntries.push({
      type: 'worktree-state',
      sessionId: targetSessionId,
      worktreeSession: null,
    });

    const tag = sourceSession.getTag();
    if (tag) {
      forkEntries.push({
        type: 'tag',
        sessionId: targetSessionId,
        tag,
      });
    }

    const targetTitle = options?.targetTitle?.trim();
    if (targetTitle) {
      forkEntries.push({
        type: 'custom-title',
        sessionId: targetSessionId,
        customTitle: targetTitle,
      });
    }

    await this.repository.writeSessionEntries(targetPath, forkEntries);

    const forkedMessageStamps = buildMessageStampsFromTranscriptEntries(
      forkedMessageEntries,
    );
    return buildSession({
      sessionId: targetSessionId,
      projectDir: sourceSession.getProjectDir(),
      sessionPath: targetPath,
      cwd: sourceSession.getCwd(),
      transcriptProjectDir: sourceSession.getTranscriptProjectDir(),
      transcriptBucketDir: bucketDir,
      startedAt: messages[0].timestamp,
      updatedAt: messages[messages.length - 1].timestamp,
      messages: forkedMessageStamps,
      customTitle: targetTitle || sourceSession.getCustomTitle(),
      aiTitle: sourceSession.getAiTitle(),
      lastPrompt: sourceSession.getLastPrompt(),
      summary: sourceSession.getSummary(),
      tag,
    });
  }

  // 【補足】ファイルから読んだメタデータ（SessionFileMetadata）を Session ドメインオブジェクトへ変換する。
  // projectDir の決め方: 明示指定 → メタデータの directories[0] → cwd → ''（listAll() では明示指定が無い）。
  // currentSessionId と一致すれば「現在のセッション」フラグを立てる（一覧での強調表示用）。
  private toSession(
    metadata: SessionFileMetadata,
    currentSessionId: string | undefined,
    explicitProjectDir?: string,
  ): Session {
    const projectDir =
      explicitProjectDir ?? metadata.directories?.[0] ?? metadata.cwd ?? '';

    return buildSession({
      sessionId: metadata.sessionId,
      projectDir,
      sessionPath: metadata.sessionPath,
      cwd: metadata.cwd,
      gitBranch: metadata.gitBranch,
      startedAt: metadata.startedAt,
      updatedAt: metadata.updatedAt,
      fileSize: metadata.fileSize,
      transcriptProjectDir: projectDir,
      transcriptBucketDir: metadata.transcriptBucketDir,
      directories: metadata.directories,
      isCurrentSession: currentSessionId === metadata.sessionId,
      customTitle: metadata.customTitle,
      aiTitle: metadata.aiTitle,
      lastPrompt: metadata.lastPrompt,
      summary: metadata.summary,
      tag: metadata.tag,
    });
  }
}

// 【補足】transcript のメッセージ行（JSONL の生エントリ）を、buildSession() が受け取る MessageStamp 形式に
// 詰め替える。フィールド名の違い（parentUuid → parent、type → role など）を吸収する。
// attachment 行は message を持たないため、{ attachment } を payload として包む。
function buildMessageStampsFromTranscriptEntries(
  entries: readonly TranscriptMessageEntry[],
): MessageStamp[] {
  return entries.map((entry) => ({
    uuid: entry.uuid,
    sessionId: entry.sessionId,
    parent: entry.parentUuid,
    logicalParent: entry.logicalParentUuid,
    timestamp: entry.timestamp,
    role: entry.type,
    payload: entry.message ?? (entry.attachment ? { attachment: entry.attachment } : undefined),
    promptId: entry.promptId,
    requestSetId: entry.requestSetId,
    agentId: entry.agentId,
    forkedFrom: entry.forkedFrom,
    isMeta: entry['isMeta'] as boolean | undefined,
    isSidechain: entry.isSidechain,
    origin: entry['origin'] as { readonly kind: string } | undefined,
  }));
}

// 【補足】タイトルの改行を空白にまとめて前後の空白を除く。空文字や MAX_SESSION_TITLE_LENGTH 超はエラー。
// 改行を潰すのは、一覧表示が 1 行で崩れないようにするため【推測】。
function normalizeSessionTitle(title: string): string {
  const normalized = title.replace(/[\r\n]+/g, ' ').trim();
  if (!normalized) {
    throw SessionError.invalidSessionTitle(title, MAX_SESSION_TITLE_LENGTH);
  }
  if (normalized.length > MAX_SESSION_TITLE_LENGTH) {
    throw SessionError.invalidSessionTitle(title, MAX_SESSION_TITLE_LENGTH);
  }
  return normalized;
}
