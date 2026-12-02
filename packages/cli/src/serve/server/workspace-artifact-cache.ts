/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import type { SessionListItem } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  SessionNotFoundError,
  type BridgeSessionSummary,
} from '../acp-session-bridge.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import {
  readPersistedWorkspaceArtifactLibrary,
  readPersistedWorkspaceSessionMetadata,
  type WorkspaceSessionArtifactsEnvelope,
} from './session-artifact-library.js';

// 【補足】このファイルの役割: ワークスペース単位で、各セッションの「成果物（artifact）
// ライブラリ」の読み込み結果をメモリにキャッシュする。
// - serve/routes/session.ts の artifactCache()（ランタイムごとに WeakMap で 1 インスタンス）から
//   生成され、成果物ライブラリ API（一覧・読み取り・削除）で sessionIds() / read() / invalidate()
//   が呼ばれる。
// - 実際の読み込みは session-artifact-library.ts の readPersistedWorkspaceArtifactLibrary()
//   （停止中＝cold セッション）と readPersistedWorkspaceSessionMetadata()（稼働中＝live セッション）。
// - キャッシュの有効性はファイルの stat 情報から作る「指紋（fingerprint）」で判定し、
//   ファイルが変わればキャッシュを捨てて読み直す。総サイズは MAX_CACHE_BYTES で上限を設ける。

// 【補足】セッションのトランスクリプトファイル名（UUID 形式の 32〜36 文字 + `.jsonl`）。
const SESSION_FILE = /^[0-9a-fA-F-]{32,36}\.jsonl$/;
// 【補足】キャッシュ全体の上限サイズ（32 MiB、JSON 文字列化したバイト数で概算）。
const MAX_CACHE_BYTES = 32 * 1024 * 1024;
// 【補足】ディレクトリ内のセッション一覧（discovery）結果を再利用する最大時間（2 秒）。
const DISCOVERY_REFRESH_INTERVAL_MS = 2_000;

// 【補足】キャッシュエントリの型。`&` は交差型（intersection）、`|` はユニオン型で、
// 「共通フィールド（fingerprint, bytes）」＋「kind によって promise の型が異なる 2 種類」を表す。
// kind が判別子（discriminant）になり、`cached.kind === 'cold'` で分岐すると promise の型が
// 自動的に絞り込まれる（Java の sealed interface + パターンマッチに近い）。
// - cold: 停止中セッション。成果物ライブラリ全体をファイルから読んだ結果をキャッシュ。
// - live: 稼働中セッション。永続メタデータのみをキャッシュし、成果物はブリッジから毎回取得する。
// promise を保持するのは、同時に来た同じ読み取り要求で読み込みを共有する（重複読み込みを防ぐ）ため。
type CachedArtifacts = {
  fingerprint: string;
  bytes: number;
} & (
  | { kind: 'cold'; promise: Promise<WorkspaceSessionArtifactsEnvelope> }
  | { kind: 'live'; promise: Promise<SessionListItem | undefined> }
);

// 【補足】指定パス群の stat 情報（デバイス・inode・モード・サイズ・更新時刻など）を並べた
// JSON 文字列を「指紋」として返す。値が変われば内容が変わった可能性があるとみなす。
// - 存在しないファイル（ENOENT）は null として扱い、それ以外のエラーは呼び出し元へ伝播。
// - followSymlinks=true の場合、シンボリックリンクならリンク先の stat も指紋に含める。
async function fingerprint(
  paths: string[],
  followSymlinks = true,
): Promise<string> {
  return JSON.stringify(
    await Promise.all(
      paths.map(async (file) => {
        try {
          const stat = await fs.lstat(file);
          // Let storage readers validate links whose targets cannot be read.
          // リンク先を読めないリンクの検証はストレージ読み込み側に任せる（ここでは失敗を undefined として無視）。
          const target =
            followSymlinks && stat.isSymbolicLink()
              ? await fs.stat(file).catch(() => undefined)
              : undefined;
          return [
            stat.dev,
            stat.ino,
            stat.mode,
            stat.size,
            stat.mtimeMs,
            stat.ctimeMs,
            ...(target
              ? [
                  target.dev,
                  target.ino,
                  target.size,
                  target.mtimeMs,
                  target.ctimeMs,
                ]
              : []),
          ];
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
          throw error;
        }
      }),
    ),
  );
}

// 【補足】1 つのワークスペースランタイムに対応するキャッシュ。entries はセッション ID →
// キャッシュエントリ、bytes は現在の合計サイズ、discovery はセッション ID 一覧取得の結果キャッシュ。
export class WorkspaceArtifactCache {
  private readonly storage: Storage;
  private readonly directories: string[];
  private readonly entries = new Map<string, CachedArtifacts>();
  private bytes = 0;
  private discovery?: {
    fingerprint: string;
    promise: Promise<string[]>;
    expiresAt: number;
  };

  constructor(private readonly runtime: WorkspaceRuntime) {
    this.storage = new Storage(
      runtime.workspaceCwd,
      runtime.sessionRuntimeBaseDir,
    );
    // 【補足】セッションの .jsonl は `<projectDir>/chats` とアーカイブ先 `chats/archive` に置かれる。
    const chats = path.join(this.storage.getProjectDir(), 'chats');
    this.directories = [chats, path.join(chats, 'archive')];
  }

  // 【補足】指定セッションのキャッシュを破棄し、合計サイズからも差し引く。
  // ルート側では成果物の削除前などに呼ばれる。
  invalidate(sessionId: string): void {
    const entry = this.entries.get(sessionId);
    if (entry) this.bytes -= entry.bytes;
    this.entries.delete(sessionId);
  }

  // 【補足】ワークスペース内の全セッション ID（ディスク上の永続セッション＋ブリッジ上の稼働中
  // セッション）を返す。処理の流れ:
  // 1. chats / chats/archive ディレクトリ自体の指紋を取り、前回と異なるか有効期限切れなら
  //    readdir し直す（読み込み中は expiresAt=Infinity にして、完了時点から 2 秒間有効にする）。
  // 2. 読み込みが失敗したら discovery を破棄し、次回呼び出しで再試行させる。
  // 3. 永続 ID とライブ ID を合わせ、どちらにも存在しない ID のキャッシュは破棄する。
  async sessionIds(): Promise<string[]> {
    const version = await fingerprint(this.directories);
    if (
      this.discovery?.fingerprint !== version ||
      Date.now() >= this.discovery.expiresAt
    ) {
      const load = {
        fingerprint: version,
        expiresAt: Infinity,
        promise: Promise.resolve().then(async () => {
          const names = await Promise.all(
            this.directories.map(async (directory) => {
              try {
                return await fs.readdir(directory);
              } catch (error) {
                if ((error as NodeJS.ErrnoException).code === 'ENOENT')
                  return [];
                throw error;
              }
            }),
          );
          return [
            ...new Set(names.flat().filter((name) => SESSION_FILE.test(name))),
          ]
            .map((name) => name.slice(0, -6))
            .sort();
        }),
      };
      this.discovery = load;
      void load.promise.then(
        () => {
          load.expiresAt = Date.now() + DISCOVERY_REFRESH_INTERVAL_MS;
        },
        () => {
          if (this.discovery === load) this.discovery = undefined;
        },
      );
    }
    const persisted = await this.discovery!.promise;
    const live = this.runtime.bridge.listWorkspaceSessions(
      this.runtime.workspaceCwd,
    );
    const ids = new Set([...persisted, ...live.map((item) => item.sessionId)]);
    for (const id of this.entries.keys()) {
      if (!ids.has(id)) this.invalidate(id);
    }
    return [...ids];
  }

  // 【補足】セッションの成果物情報を返す。処理の流れ:
  // 1. ブリッジから稼働中セッションの要約（live）を取得（存在しなければ undefined）。
  // 2. セッション ID がファイル名として不正なら、稼働中セッションのみ応答し、それ以外は
  //    SessionNotFoundError（パストラバーサル等の不正 ID 対策も兼ねる【推測】）。
  // 3. トランスクリプトとランタイム状態ファイルの指紋を取り、キャッシュの指紋か kind
  //    （live/cold）が変わっていれば新しいエントリを作り直す。
  // 4. cold ならキャッシュした promise をそのまま返し、live なら永続メタデータに
  //    ブリッジからの最新成果物を合成して返す。
  async read(sessionId: string): Promise<WorkspaceSessionArtifactsEnvelope> {
    let live: BridgeSessionSummary | undefined;
    try {
      live = this.runtime.bridge.getSessionSummary(sessionId);
    } catch (error) {
      if (!(error instanceof SessionNotFoundError)) throw error;
    }
    if (!SESSION_FILE.test(`${sessionId}.jsonl`)) {
      if (live) return this.readLive(live);
      throw new SessionNotFoundError(sessionId);
    }
    const files = this.directories.map((directory) =>
      path.join(directory, `${sessionId}.jsonl`),
    );
    const readFingerprint = async () =>
      JSON.stringify(
        await Promise.all([
          fingerprint(files, false),
          fingerprint([this.storage.getRuntimeStatusPath(sessionId)]),
        ]),
      );
    const version = await readFingerprint();
    let cached = this.entries.get(sessionId);
    if (
      cached?.fingerprint !== version ||
      cached.kind !== (live ? 'live' : 'cold')
    ) {
      this.invalidate(sessionId);
      const entry: CachedArtifacts = live
        ? {
            kind: 'live',
            fingerprint: version,
            bytes: 0,
            promise: Promise.resolve().then(() =>
              this.load(
                sessionId,
                entry,
                () =>
                  readPersistedWorkspaceSessionMetadata(
                    this.runtime,
                    sessionId,
                  ),
                readFingerprint,
              ),
            ),
          }
        : {
            kind: 'cold',
            fingerprint: version,
            bytes: 0,
            promise: Promise.resolve().then(() =>
              this.load(
                sessionId,
                entry,
                () =>
                  readPersistedWorkspaceArtifactLibrary(
                    this.runtime,
                    sessionId,
                  ),
                readFingerprint,
              ),
            ),
          };
      this.entries.set(sessionId, entry);
      cached = entry;
    }
    return cached.kind === 'cold'
      ? cached.promise
      : this.readLive(live!, await cached.promise);
  }

  // 【補足】稼働中セッションの応答を組み立てる。成果物本体はブリッジ（メモリ上の最新状態）から
  // 取得する。作成時刻とソース種別は永続メタデータがあればそれを優先し、表示名はライブ側の
  // displayName を優先する（無ければ永続側のカスタムタイトル、次に最初のプロンプト）。
  private async readLive(
    live: BridgeSessionSummary,
    persisted?: SessionListItem,
  ): Promise<WorkspaceSessionArtifactsEnvelope> {
    const source = persisted?.sourceType !== undefined ? persisted : live;
    const displayName =
      live.displayName ?? (persisted?.customTitle || persisted?.prompt);
    return {
      ...(await this.runtime.bridge.getSessionArtifacts(live.sessionId)),
      session: {
        ...(displayName ? { displayName } : {}),
        createdAt: persisted?.startTime ?? live.createdAt,
        archiveState: 'active',
        sourceType: source.sourceType ?? 'default',
        ...(source.sourceId !== undefined ? { sourceId: source.sourceId } : {}),
      },
    };
  }

  // 【補足】実際の読み込みを行い、キャッシュに登録してよいかを判定する。
  // - 読み込み後に指紋を取り直し、読み込み中にファイルが変わっていたらキャッシュしない
  //   （古い内容を保持し続けるのを防ぐ）。
  // - 上限サイズを超える場合もキャッシュしない（結果自体は返す）。
  // - this.entries.get(sessionId) === entry の確認は、読み込み中に invalidate や別エントリへの
  //   差し替えが起きた場合に、古いエントリの結果で合計サイズを汚さないため。
  // - 失敗時はエントリを破棄し、次回呼び出しで再試行させる（失敗した promise を残さない）。
  private async load<T>(
    sessionId: string,
    entry: CachedArtifacts,
    read: () => Promise<T>,
    readFingerprint: () => Promise<string>,
  ): Promise<T> {
    try {
      const result = await read();
      const unchanged = entry.fingerprint === (await readFingerprint());
      if (this.entries.get(sessionId) === entry) {
        const bytes = Buffer.byteLength(JSON.stringify(result ?? null));
        if (!unchanged || this.bytes + bytes > MAX_CACHE_BYTES) {
          this.invalidate(sessionId);
        } else {
          entry.bytes = bytes;
          this.bytes += bytes;
        }
      }
      return result;
    } catch (error) {
      if (this.entries.get(sessionId) === entry) this.invalidate(sessionId);
      throw error;
    }
  }
}
