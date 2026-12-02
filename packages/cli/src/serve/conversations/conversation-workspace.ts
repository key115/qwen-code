/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { constants as fsConstants } from 'node:fs';
import { open, readdir, rename, rm, rmdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  assertExactConversationRootIdentity,
  ConversationDirectoryIdentityError,
  createConversationRootIdentity,
  getConversationDirectoryName,
  getConversationStagedDirectoryName,
  inspectConversationDirectoryIdentity,
  inspectConversationStagedDirectoryIdentity,
  isSameConversationDirectoryObject,
  materializeConversationDirectoryIdentity,
  revalidateConversationRootIdentity,
  type ConversationDirectoryIdentity,
  type ConversationRootIdentity,
} from '../../utils/conversation-directory-identity.js';
import { normalizeSessionIdForLookup } from '../../config/session-id.js';
import { isFullyQualifiedPath } from '../../config/storage-paths-lite.js';

export type { ConversationRootIdentity } from '../../utils/conversation-directory-identity.js';

// 【補足】このファイルの役割: Live 会話（Conversations）用ルートディレクトリ
// （既定 ~/Documents/Qwen Code/Conversations、--conversations-dir / QWEN_CONVERSATIONS_DIR で変更可）と、
// その直下のセッションごとのプライベートディレクトリ（conversation-<sha256>）を安全に扱うクラス。
// 「同一性（identity）」= デバイス番号 + inode を記録し、操作のたびに再検証することで、
// シンボリックリンク差し替えや別ユーザー所有ディレクトリへのすり替え（TOCTOU 攻撃）を防ぐ。
// 低レベルの検証は packages/cli/src/utils/conversation-directory-identity.ts が担う。
// 生成: packages/cli/src/serve/run-qwen-serve.ts。利用: conversation-runtime-manager.ts（revalidate/assertExactRoot）、
// standalone-session-service.ts（standalone セッションのディレクトリ作成・削除）、server.ts / acp-http/dispatch.ts。

// 【補足】ConversationWorkspace のコンストラクタオプション。homeDir は既定ルート算出用、rootPath は明示指定。

export interface ConversationWorkspaceOptions {
  homeDir?: string;
  rootPath?: string;
}

// 【補足】以下 3 つは status で判別する判別共用体（discriminated union）。
// ready=存在して同一性 OK / missing=存在しない / compromised=同一性違反（所有者・権限・inode 不一致等）。
// created=新規作成 / recreated=以前の同一性を記録済みだったが消えていたので作り直した。
// 削除用の検査では normal=通常名で存在 / staged=削除待ち（".deleting" 付き名）で存在 / absent=どちらも無い。
export type StandaloneDirectoryInspection =
  | { status: 'ready'; identity: ConversationDirectoryIdentity }
  | { status: 'missing' }
  | {
      status: 'compromised';
      error: ConversationDirectoryIdentityError;
    };

export type StandaloneDirectoryEnsureResult =
  | { status: 'ready'; identity: ConversationDirectoryIdentity }
  | { status: 'created'; identity: ConversationDirectoryIdentity }
  | { status: 'recreated'; identity: ConversationDirectoryIdentity }
  | {
      status: 'compromised';
      error: ConversationDirectoryIdentityError;
    };

export type StandaloneDeletionPathsInspection =
  | { status: 'absent' }
  | { status: 'normal'; identity: ConversationDirectoryIdentity }
  | { status: 'staged'; identity: ConversationDirectoryIdentity }
  | {
      status: 'compromised';
      error: ConversationDirectoryIdentityError;
    };

// 【補足】ConversationDirectoryIdentityError を、ユーザー向けの分かりやすい Error に変換して投げ直す。
// 戻り値型 `never` は「必ず例外を投げて戻らない」ことを表す（Java には無い型）。
// scope==='root' ならルートディレクトリの問題（設定フラグ名を案内）、それ以外は子ディレクトリの問題。
// io_error で原因例外があれば、その原因（例: ENOENT）をそのまま投げる。
function liveIdentityError(
  error: unknown,
  rootPath: string,
  exactRoot = false,
  creatingRoot = false,
): never {
  if (!(error instanceof ConversationDirectoryIdentityError)) throw error;
  if (error.reason === 'io_error' && error.cause !== undefined) {
    throw error.cause;
  }
  if (error.scope === 'root') {
    switch (error.reason) {
      case 'not_directory':
        throw new Error(
          `Live conversation root ${JSON.stringify(rootPath)} must be a non-symlink directory; check --conversations-dir / QWEN_CONVERSATIONS_DIR.`,
        );
      case 'wrong_owner':
        throw new Error(
          `Live conversation root ${JSON.stringify(rootPath)} must be owned by the daemon user; check --conversations-dir / QWEN_CONVERSATIONS_DIR.`,
        );
      case 'wrong_mode':
        throw new Error(
          `Live conversation root ${JSON.stringify(rootPath)} must be accessible only to its owner; check --conversations-dir / QWEN_CONVERSATIONS_DIR.`,
        );
      case 'canonical_path_changed':
        throw new Error('Live conversation root canonical path changed');
      case 'identity_changed':
        throw new Error(
          creatingRoot
            ? 'Live conversation root identity changed during validation'
            : 'Live conversation root identity changed',
        );
      case 'unexpected_identity':
        if (exactRoot) {
          throw new Error('Workspace must be the exact Live conversation root');
        }
        throw new Error('Live conversation root identity changed');
      default:
        throw new Error('Live conversation root identity changed');
    }
  }
  switch (error.reason) {
    case 'invalid_session_id':
      throw new Error('Live conversation session id is invalid');
    case 'not_directory':
      throw new Error(
        'Live conversation directory must be a non-symlink directory',
      );
    case 'wrong_owner':
      throw new Error(
        'Live conversation directory must be owned by the daemon user',
      );
    case 'wrong_mode':
      throw new Error(
        'Live conversation directory must be accessible only to its owner',
      );
    default:
      throw new Error(
        'Live conversation directory must be an owned direct child',
      );
  }
}

// 【補足】既定のルートパス: <home>/Documents/Qwen Code/Conversations。
export function getConversationRootPath(homeDir: string = homedir()): string {
  return resolve(homeDir, 'Documents', 'Qwen Code', 'Conversations');
}

export async function revalidateConversationRoot(
  root: ConversationRootIdentity,
): Promise<ConversationRootIdentity> {
  try {
    return await revalidateConversationRootIdentity(root);
  } catch (error) {
    liveIdentityError(error, root.configuredRoot);
  }
}

export async function assertExactConversationRoot(
  root: ConversationRootIdentity,
  candidate: string,
): Promise<ConversationRootIdentity> {
  try {
    return await assertExactConversationRootIdentity(root, candidate);
  } catch (error) {
    liveIdentityError(error, root.configuredRoot, true);
  }
}

// 【補足】ルートの同一性は初回 getRoot() で一度だけ作成（ディレクトリが無ければ作成）してキャッシュし、
// 以後の操作ではそれを再検証（revalidate）してから使う。
export class ConversationWorkspace {
  readonly rootPath: string;
  private rootPromise?: Promise<ConversationRootIdentity>;

  constructor(options: ConversationWorkspaceOptions = {}) {
    if (options.rootPath === undefined) {
      this.rootPath = getConversationRootPath(options.homeDir);
    } else {
      if (
        typeof options.rootPath !== 'string' ||
        !isFullyQualifiedPath(options.rootPath) ||
        options.rootPath.includes('\0')
      ) {
        throw new TypeError(
          'Invalid Conversations directory (--conversations-dir / QWEN_CONVERSATIONS_DIR): expected a nonempty, fully qualified absolute path without NUL.',
        );
      }
      this.rootPath = resolve(options.rootPath);
    }
  }

  // 【補足】ルート同一性の Promise をキャッシュする。失敗した場合はキャッシュを消して次回再試行可能にする
  // （`void pending.catch(...)` は未処理 rejection 警告を避けつつ後始末だけを登録する書き方）。
  private getRootIdentity(): Promise<ConversationRootIdentity> {
    if (!this.rootPromise) {
      const pending = createConversationRootIdentity(this.rootPath);
      this.rootPromise = pending;
      void pending.catch(() => {
        if (this.rootPromise === pending) this.rootPromise = undefined;
      });
    }
    return this.rootPromise;
  }

  async getRoot(): Promise<ConversationRootIdentity> {
    try {
      return await this.getRootIdentity();
    } catch (error) {
      liveIdentityError(error, this.rootPath, false, true);
    }
  }

  // 【補足】standalone 用はエラーをユーザー向けメッセージに変換せず、ConversationDirectoryIdentityError の
  // まま投げる（呼び出し側 standalone-session-service.ts が scope/reason で分岐するため）。
  private async revalidateStandaloneRoot(): Promise<ConversationRootIdentity> {
    return revalidateConversationRootIdentity(await this.getRootIdentity());
  }

  async revalidate(): Promise<ConversationRootIdentity> {
    return revalidateConversationRoot(await this.getRoot());
  }

  async assertExactRoot(candidate: string): Promise<ConversationRootIdentity> {
    return assertExactConversationRoot(await this.getRoot(), candidate);
  }

  /**
   * The private directory is derived from the canonical session id, not from
   * whatever spelling a caller happens to hold.
   *
   * `getConversationDirectoryName()` is a case-sensitive hash, and callers reach
   * these methods with a mix of request ids, live-entry ids and ids echoed back
   * from tool arguments. Canonicalizing here makes one session resolve to one
   * directory by construction instead of leaving it to every call site.
   *
   * 日本語
   * プライベートディレクトリは、呼び出し側がたまたま持っている表記ではなく、正規化された
   * セッション ID から導出される。
   *
   * `getConversationDirectoryName()` は大文字小文字を区別するハッシュであり、呼び出し側は
   * リクエスト ID、Live エントリ ID、ツール引数から返ってきた ID などが混在した状態でこれらの
   * メソッドに到達する。ここで正規化することで、各呼び出し箇所に任せるのではなく、構造的に
   * 1 セッションが 1 ディレクトリに解決されるようにする。
   */
  private directoryKey(sessionId: string): string {
    return normalizeSessionIdForLookup(sessionId);
  }

  // 【補足】Live 会話セッション用ディレクトリを（無ければ作成して）実体化し、正規パスを返す。
  // packages/cli/src/serve/server.ts / acp-http/dispatch.ts からセッションの cwd 決定時に呼ばれる。
  async materializeConversationDirectory(sessionId: string): Promise<string> {
    const root = await this.revalidate();
    try {
      return (
        await materializeConversationDirectoryIdentity(
          root,
          this.directoryKey(sessionId),
        )
      ).identity.canonicalPath;
    } catch (error) {
      liveIdentityError(error, this.rootPath);
    }
  }

  // 【補足】セッションのディレクトリが空なら削除し true を返す。存在しない・空でない場合は false。
  async discardEmptyConversationDirectory(sessionId: string): Promise<boolean> {
    const root = await this.revalidate();
    let identity: ConversationDirectoryIdentity | undefined;
    try {
      identity = await inspectConversationDirectoryIdentity(
        root,
        this.directoryKey(sessionId),
      );
    } catch (error) {
      // A root that vanished mid-inspection means there is nothing left to
      // discard: keep the ENOENT-race → `false` contract instead of
      // reporting an identity violation.
      // 検査中にルートが消えたなら破棄すべきものは何も残っていない: 同一性違反として報告せず、
      // 「ENOENT 競合 → `false`」という契約を守る。
      if (
        error instanceof ConversationDirectoryIdentityError &&
        error.reason === 'io_error' &&
        (error.cause as NodeJS.ErrnoException | undefined)?.code === 'ENOENT'
      ) {
        return false;
      }
      liveIdentityError(error, this.rootPath);
    }
    if (!identity) return false;
    try {
      await rmdir(identity.canonicalPath);
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException).code === 'ENOENT' ||
        (error as NodeJS.ErrnoException).code === 'ENOTEMPTY'
      ) {
        return false;
      }
      throw error;
    }
    await revalidateConversationRoot(root);
    return true;
  }

  // 【補足】standalone セッション用ディレクトリを作成（または既存を採用）し、空であることを確認する。
  // standalone-session-service.ts のセッション作成時に呼ばれる。中身があれば not_empty エラー。
  async prepareStandaloneDirectory(
    storageSessionId: string,
  ): Promise<{ identity: ConversationDirectoryIdentity; created: boolean }> {
    const root = await this.revalidateStandaloneRoot();
    const prepared = await materializeConversationDirectoryIdentity(
      root,
      storageSessionId,
    );
    const identity = await inspectConversationDirectoryIdentity(
      root,
      storageSessionId,
      prepared.identity,
    );
    if (!identity) {
      throw new ConversationDirectoryIdentityError('child', 'identity_changed');
    }
    // Entries are read after the final identity re-inspection so a same-uid
    // entry appearing across the inspect cannot slip past the emptiness
    // verdict on a stale snapshot.
    // エントリ一覧は最後の同一性再検査の後に読む。こうすることで、検査の合間に同一 uid の
    // エントリが現れても、古いスナップショットに基づく「空である」判定をすり抜けられない。
    let entries: string[];
    try {
      entries = await readdir(identity.canonicalPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new ConversationDirectoryIdentityError(
          'child',
          'identity_changed',
        );
      }
      throw new ConversationDirectoryIdentityError('child', 'io_error', error);
    }
    if (entries.length > 0) {
      throw new ConversationDirectoryIdentityError('child', 'not_empty');
    }
    return { identity, created: prepared.created };
  }

  // 【補足】ディレクトリを検査して ready/missing/compromised を返す。子ディレクトリの同一性違反は
  // 例外ではなく compromised として値で返し、ルート側の違反は例外のまま投げる。
  async inspectStandaloneDirectory(
    storageSessionId: string,
    expected?: ConversationDirectoryIdentity,
  ): Promise<StandaloneDirectoryInspection> {
    const root = await this.revalidateStandaloneRoot();
    try {
      const identity = await inspectConversationDirectoryIdentity(
        root,
        storageSessionId,
        expected,
      );
      return identity ? { status: 'ready', identity } : { status: 'missing' };
    } catch (error) {
      if (
        error instanceof ConversationDirectoryIdentityError &&
        error.scope === 'child'
      ) {
        return { status: 'compromised', error };
      }
      throw error;
    }
  }

  // 【補足】ディレクトリが無ければ作成する。expected（以前記録した同一性）があれば
  // 再作成扱い（recreated）になる。作成と同時に他者が作った場合（競合）は再検査を経て採用する。
  async ensureStandaloneDirectory(
    storageSessionId: string,
    expected?: ConversationDirectoryIdentity,
  ): Promise<StandaloneDirectoryEnsureResult> {
    const inspected = await this.inspectStandaloneDirectory(
      storageSessionId,
      expected,
    );
    if (inspected.status !== 'missing') return inspected;

    const root = await this.revalidateStandaloneRoot();
    try {
      const materialized = await materializeConversationDirectoryIdentity(
        root,
        storageSessionId,
      );
      if (!materialized.created) {
        // The directory appeared inside the race window, so it is adopted
        // only through the same inspection verdict as one found up front —
        // never as a blind 'ready' carrying whatever the racing creator put
        // there.
        // ディレクトリは競合ウィンドウ内に出現したため、最初から見つかったものと同じ検査判定を
        // 経由してのみ採用する — 競合した作成者が置いた中身をそのまま 'ready' として盲目的に扱わない。
        const raced = await this.inspectStandaloneDirectory(
          storageSessionId,
          expected,
        );
        if (raced.status !== 'missing') return raced;
        throw new ConversationDirectoryIdentityError(
          'child',
          'identity_changed',
        );
      }
      // 'recreated' is reserved for a directory that vanished after its
      // identity was captured; a first-ever creation reports 'created'.
      // 'recreated' は、同一性を記録した後に消失したディレクトリ用に予約されている。
      // 初めての作成は 'created' を報告する。
      return {
        status: expected ? 'recreated' : 'created',
        identity: materialized.identity,
      };
    } catch (error) {
      if (
        error instanceof ConversationDirectoryIdentityError &&
        error.scope === 'child'
      ) {
        return { status: 'compromised', error };
      }
      throw error;
    }
  }

  // 【補足】削除処理（standalone-deletion-journal.ts のジャーナルに従う 2 段階削除）用の検査。
  // 通常名と ".deleting" 付きの退避名の両方を調べ、両方存在する・expected と別物なら compromised。
  async inspectStandaloneDeletionPaths(
    storageSessionId: string,
    expected?: ConversationDirectoryIdentity,
  ): Promise<StandaloneDeletionPathsInspection> {
    const root = await this.revalidateStandaloneRoot();
    try {
      const normal = await inspectConversationDirectoryIdentity(
        root,
        storageSessionId,
      );
      const staged = await inspectConversationStagedDirectoryIdentity(
        root,
        storageSessionId,
      );
      if (normal && staged) {
        throw new ConversationDirectoryIdentityError(
          'child',
          'unexpected_identity',
        );
      }
      const identity = normal ?? staged;
      if (
        identity &&
        expected &&
        !isSameConversationDirectoryObject(identity, expected)
      ) {
        throw new ConversationDirectoryIdentityError(
          'child',
          'unexpected_identity',
        );
      }
      if (normal) return { status: 'normal', identity: normal };
      if (staged) return { status: 'staged', identity: staged };
      return { status: 'absent' };
    } catch (error) {
      if (
        error instanceof ConversationDirectoryIdentityError &&
        error.scope === 'child'
      ) {
        return { status: 'compromised', error };
      }
      throw error;
    }
  }

  // 【補足】ジャーナルに記録された device/inode から「期待する同一性」オブジェクトを復元する。
  // inode 検証可否フラグと inode 値（0 なら検証不能）が矛盾していれば不正なジャーナルとみなす。
  async createStandaloneDeletionExpectation(
    storageSessionId: string,
    recorded: { device: number; inode: number; inodeVerifiable: boolean },
  ): Promise<ConversationDirectoryIdentity> {
    if (recorded.inodeVerifiable !== (recorded.inode !== 0)) {
      throw new ConversationDirectoryIdentityError(
        'child',
        'unexpected_identity',
      );
    }
    const root = await this.revalidateStandaloneRoot();
    const name = getConversationDirectoryName(storageSessionId);
    return {
      root,
      storageSessionId,
      name,
      canonicalPath: join(root.canonicalRoot, name),
      device: recorded.device,
      inode: recorded.inode,
    };
  }

  // 【補足】削除の第 1 段階: 通常名 → ".deleting" 名へ rename で退避し、同一オブジェクトであることを
  // 確認してからルートディレクトリを fsync（永続化）する。クラッシュしても再開できるようにするため。
  async stageStandaloneDirectory(
    storageSessionId: string,
    expected: ConversationDirectoryIdentity,
  ): Promise<ConversationDirectoryIdentity> {
    const inspected = await this.inspectStandaloneDeletionPaths(
      storageSessionId,
      expected,
    );
    if (inspected.status === 'compromised') throw inspected.error;
    if (inspected.status !== 'normal') {
      throw new ConversationDirectoryIdentityError('child', 'identity_changed');
    }
    const root = await this.revalidateStandaloneRoot();
    await rename(
      inspected.identity.canonicalPath,
      join(
        root.canonicalRoot,
        getConversationStagedDirectoryName(storageSessionId),
      ),
    );
    await revalidateConversationRootIdentity(root);
    const staged = await inspectConversationStagedDirectoryIdentity(
      root,
      storageSessionId,
    );
    if (
      !staged ||
      !isSameConversationDirectoryObject(staged, inspected.identity)
    ) {
      throw new ConversationDirectoryIdentityError('child', 'identity_changed');
    }
    await this.syncStandaloneRoot(root);
    return staged;
  }

  // 【補足】削除の取り消し（ロールバック）: ".deleting" 名 → 通常名へ戻す。
  async restoreStagedStandaloneDirectory(
    storageSessionId: string,
    expected: ConversationDirectoryIdentity,
  ): Promise<ConversationDirectoryIdentity> {
    const inspected = await this.inspectStandaloneDeletionPaths(
      storageSessionId,
      expected,
    );
    if (inspected.status === 'compromised') throw inspected.error;
    if (inspected.status !== 'staged') {
      throw new ConversationDirectoryIdentityError('child', 'identity_changed');
    }
    const root = await this.revalidateStandaloneRoot();
    await rename(
      inspected.identity.canonicalPath,
      join(root.canonicalRoot, getConversationDirectoryName(storageSessionId)),
    );
    await revalidateConversationRootIdentity(root);
    const restored = await inspectConversationDirectoryIdentity(
      root,
      storageSessionId,
    );
    if (
      !restored ||
      !isSameConversationDirectoryObject(restored, inspected.identity)
    ) {
      throw new ConversationDirectoryIdentityError('child', 'identity_changed');
    }
    await this.syncStandaloneRoot(root);
    return restored;
  }

  // 【補足】削除の最終段階: 退避済みディレクトリを再確認してから再帰削除し、ルートを fsync する。
  async removeStagedStandaloneDirectory(
    storageSessionId: string,
    expected: ConversationDirectoryIdentity,
  ): Promise<void> {
    const inspected = await this.inspectStandaloneDeletionPaths(
      storageSessionId,
      expected,
    );
    if (inspected.status === 'compromised') throw inspected.error;
    if (inspected.status !== 'staged') {
      throw new ConversationDirectoryIdentityError('child', 'identity_changed');
    }
    const confirmed = await inspectConversationStagedDirectoryIdentity(
      inspected.identity.root,
      storageSessionId,
    );
    if (
      !confirmed ||
      !isSameConversationDirectoryObject(confirmed, inspected.identity)
    ) {
      throw new ConversationDirectoryIdentityError('child', 'identity_changed');
    }
    await rm(confirmed.canonicalPath, { recursive: true });
    await this.syncStandaloneRoot(confirmed.root);
  }

  async confirmStandaloneRootDurability(
    root: ConversationRootIdentity,
  ): Promise<void> {
    await this.syncStandaloneRoot(root);
  }

  // 【補足】ルートディレクトリを開いて fsync し、rename/rm の結果をディスクに永続化する。
  // 開いたハンドルと開いた後の stat の両方で device/inode がルートの同一性と一致するか確認する
  // （O_NOFOLLOW でシンボリックリンク経由のオープンを拒否。Windows では非対応なので 0）。
  // Windows ではディレクトリの fsync が EACCES/EINVAL/EPERM で失敗することがあるため、それらは無視する。
  private async syncStandaloneRoot(
    root: ConversationRootIdentity,
  ): Promise<void> {
    await revalidateConversationRootIdentity(root);
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      handle = await open(
        root.canonicalRoot,
        fsConstants.O_RDONLY |
          (process.platform === 'win32' ? 0 : (fsConstants.O_NOFOLLOW ?? 0)),
      );
      const stats = await handle.stat();
      const inodeVerifiable = Number.isSafeInteger(stats.ino) && stats.ino > 0;
      if (
        !stats.isDirectory() ||
        stats.dev !== root.device ||
        inodeVerifiable !== root.inodeVerifiable ||
        (root.inodeVerifiable && stats.ino !== root.inode)
      ) {
        throw new ConversationDirectoryIdentityError(
          'root',
          'identity_changed',
        );
      }
      try {
        await handle.sync();
      } catch (error) {
        if (
          process.platform !== 'win32' ||
          !['EACCES', 'EINVAL', 'EPERM'].includes(
            (error as NodeJS.ErrnoException).code ?? '',
          )
        ) {
          throw error;
        }
      }
      const current = await stat(root.canonicalRoot);
      const currentInodeVerifiable =
        Number.isSafeInteger(current.ino) && current.ino > 0;
      if (
        !current.isDirectory() ||
        current.dev !== root.device ||
        currentInodeVerifiable !== root.inodeVerifiable ||
        (root.inodeVerifiable && current.ino !== root.inode)
      ) {
        throw new ConversationDirectoryIdentityError(
          'root',
          'identity_changed',
        );
      }
    } finally {
      await handle?.close().catch(() => undefined);
    }
    await revalidateConversationRootIdentity(root);
  }
}
