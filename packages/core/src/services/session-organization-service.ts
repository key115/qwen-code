/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { Storage } from '../config/storage.js';
import { atomicWriteJSON } from '../utils/atomicFileWrite.js';

// 【補足】このファイルの役割: セッション一覧の「整理情報」— グループ（名前・色・並び順）、
// セッションごとのグループ所属、色タグ、ピン留め — をプロジェクトディレクトリ配下の
// `session-organization.v1.json` に保存・読込する。
// 主な呼び出し元:
// - packages/cli/src/serve/routes/session.ts / routes/session-catalog.ts / acp-http/dispatch.ts
//   （HTTP / ACP-HTTP API でのグループ CRUD・ピン留め。多くは session-organization-helpers.ts 経由）
// - packages/cli/src/serve/server/session-list.ts（一覧表示時に readSnapshot()）
// - packages/cli/src/serve/server/worktree-retention.ts（isSessionPinnedStrict() で削除可否を判定）
// - packages/core/src/services/sessionService.ts（セッション削除時に removeSession(s)）
// 設計上のポイント:
// - 書き込みは withStoreLock() でストアパスごとに直列化（プロセス内のみ）し、atomicWriteJSON で原子的に保存。
// - 読み込みは寛容（壊れたエントリは警告して捨てる）だが、ストア自体が読めなかった場合は
//   readFailed フラグを立て、データ消失を防ぐため、読めない状態が続く間は書き込みを拒否する。

// 【補足】`as const` を付けると配列が readonly のタプル型 ['red', 'orange', ...] になり、
// 各要素が文字列リテラル型として扱われる。下の `(typeof GROUP_COLOR_OPTIONS)[number]` で
// 'red' | 'orange' | ... というユニオン型を値の配列から自動生成している（Java の enum.values() に相当）。
export const GROUP_COLOR_OPTIONS = [
  'red',
  'orange',
  'yellow',
  'green',
  'blue',
  'purple',
] as const;

export type SessionGroupPresetColor = (typeof GROUP_COLOR_OPTIONS)[number];
// 【補足】`#${string}` はテンプレートリテラル型（template literal type）で、「# で始まる任意の文字列」を表す。
/** Shape hint only; runtime validation below enforces exactly six Hex digits. （形のヒントに過ぎない。16 進数ちょうど 6 桁であることは下の実行時検証で強制する。） */
export type SessionGroupHexColor = `#${string}`;
// 【補足】グループの色はプリセット名か #RRGGBB のどちらか。セッション個別の色タグはプリセットのみ。
export type SessionGroupColor = SessionGroupPresetColor | SessionGroupHexColor;

// 【補足】ユーザーが作成するセッショングループ。order は表示順（小さいほど先）。
export interface SessionGroup {
  id: string;
  name: string;
  color: SessionGroupColor;
  order: number;
  createdAt: string;
  updatedAt: string;
}

// 【補足】1 セッション分の整理情報（ファイルに保存される形）。pinnedAt があればピン留め中。
export interface SessionOrganization {
  groupId: string | null;
  /**
   * Quick color grouping tag. Independent of `groupId`: the UI treats the two
   * as mutually exclusive (a color is a lightweight, name-free bucket), but the
   * store only records whatever fields callers provide. Absent/unknown → null.
   *
   * 日本語
   * 手軽な色分けタグ。`groupId` とは独立している: UI は両者を排他的に扱う（色は名前を持たない
   * 軽量な分類）が、ストアは呼び出し側が渡したフィールドをそのまま記録するだけ。
   * 未設定/不明な値は null 扱い。
   */
  color?: SessionGroupPresetColor | null;
  pinnedAt?: string;
  updatedAt: string;
}

// 【補足】API/UI に返す正規化済みのビュー。color を必須化し、isPinned（pinnedAt の有無）を追加した形。
// `extends` でインターフェースを継承しつつ、color の型を必須に狭めている。
export interface SessionOrganizationView extends SessionOrganization {
  color: SessionGroupPresetColor | null;
  isPinned: boolean;
}

// 【補足】一覧表示用のスナップショット（全グループ + セッション ID → ビューの Map）。
export interface SessionOrganizationSnapshot {
  groups: SessionGroup[];
  sessions: Map<string, SessionOrganizationView>;
}

// 【補足】グループ一覧 API の戻り値。選択可能なプリセット色も一緒に返す。
export interface SessionGroupCatalog {
  groups: SessionGroup[];
  colorOptions: SessionGroupPresetColor[];
}

// 【補足】以下はグループ作成/更新、セッション整理情報更新の入力型。更新系は
// 「undefined = 変更しない」「null = クリア」という三値の意味を持つ。
export interface CreateSessionGroupInput {
  name: string;
  color: SessionGroupColor;
}

export interface UpdateSessionGroupInput {
  name?: string;
  color?: SessionGroupColor;
  order?: number;
}

export interface UpdateSessionOrganizationInput {
  isPinned?: boolean;
  groupId?: string | null;
  color?: SessionGroupPresetColor | null;
}

// 【補足】ストアファイル（JSON）全体の形。`Partial<T>` は T の全プロパティを省略可能にした型。
interface SessionOrganizationStoreV1 {
  schemaVersion: 1;
  groups: SessionGroup[];
  sessions: Record<string, Partial<SessionOrganization>>;
}

// 【補足】入力検証やストア状態のエラー。code（例: 'group_not_found'）と field は
// packages/cli/src/serve/acp-http/dispatch.ts などでエラー応答の errorKind / field に変換される
// （'session_organization_store_unreadable' はサーバー側エラー、それ以外は入力不正扱い）。
export class SessionOrganizationError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly field?: string,
  ) {
    super(message);
    this.name = 'SessionOrganizationError';
  }
}

const STORE_FILE = 'session-organization.v1.json';
const SCHEMA_VERSION = 1;
const MAX_GROUP_NAME_LENGTH = 64;
const MAX_GROUPS = 200;
const FALLBACK_GROUP_COLOR: SessionGroupColor = 'blue';
// 【補足】モジュールレベル（プロセス内で共有）の状態:
// - locks: ストアパス → 直近の処理の Promise。withStoreLock() の直列化キュー。
//   サービスのインスタンスが複数あっても同じパスなら同じキューを共有する。
// - warningKeysByStorePath: 同じ警告を何度も出さないための既出キー集合（warnOnce() で使用）。
const locks = new Map<string, Promise<unknown>>();
const warningKeysByStorePath = new Map<string, Set<string>>();

// 【補足】制御文字や不可視の書式文字（ゼロ幅スペース、双方向テキスト制御 U+202A〜U+202E /
// U+2066〜U+2069、BOM U+FEFF）を含むか判定する。グループ名を使った表示の偽装
// （Trojan Source 型の文字列反転など）を防ぐためのセキュリティ上のチェック【推測】。
// `[...value]` で文字列をコードポイント単位に分割している（サロゲートペア対策）。
function hasControlCharacter(value: string): boolean {
  return [...value].some((char) => {
    const codePoint = char.codePointAt(0);
    return (
      codePoint !== undefined &&
      ((codePoint >= 0x00 && codePoint <= 0x1f) ||
        (codePoint >= 0x7f && codePoint <= 0x9f) ||
        (codePoint >= 0x200b && codePoint <= 0x200f) ||
        (codePoint >= 0x202a && codePoint <= 0x202e) ||
        (codePoint >= 0x2066 && codePoint <= 0x2069) ||
        codePoint === 0xfeff)
    );
  });
}

// 【補足】グループ名を検証・正規化（前後空白除去）する。1〜64 文字・制御文字なしでなければ例外。
function normalizeGroupName(name: unknown): string {
  if (typeof name !== 'string') {
    throw new SessionOrganizationError(
      '`name` must be a string',
      'invalid_group_name',
      'name',
    );
  }
  const trimmed = name.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_GROUP_NAME_LENGTH ||
    hasControlCharacter(trimmed)
  ) {
    throw new SessionOrganizationError(
      '`name` must be 1-64 characters and contain no control characters',
      'invalid_group_name',
      'name',
    );
  }
  return trimmed;
}

// 【補足】グループ色を検証・正規化する。プリセット名ならそのまま、#RRGGBB なら小文字化して返す。
function normalizeGroupColor(color: unknown): SessionGroupColor {
  const normalized = typeof color === 'string' ? color.trim() : color;
  if (typeof normalized === 'string' && isPresetGroupColor(normalized)) {
    return normalized;
  }
  if (typeof normalized === 'string' && /^#[0-9a-f]{6}$/i.test(normalized)) {
    return normalized.toLowerCase() as SessionGroupHexColor;
  }
  throw new SessionOrganizationError(
    '`color` must be a supported preset or a #RRGGBB hex value',
    'invalid_group_color',
    'color',
  );
}

// 【補足】セッション個別の色タグはプリセットのみ許可（16 進は不可）。アサーション関数。
function assertSessionColor(
  color: unknown,
): asserts color is SessionGroupPresetColor {
  if (typeof color !== 'string' || !isPresetGroupColor(color)) {
    throw new SessionOrganizationError(
      '`color` must be one of the supported color options',
      'invalid_group_color',
      'color',
    );
  }
}

function normalizeOrder(order: unknown): number {
  if (
    typeof order !== 'number' ||
    !Number.isFinite(order) ||
    !Number.isSafeInteger(order)
  ) {
    throw new SessionOrganizationError(
      '`order` must be a safe integer',
      'invalid_group_order',
      'order',
    );
  }
  return order;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPresetGroupColor(color: string): color is SessionGroupPresetColor {
  return GROUP_COLOR_OPTIONS.includes(color as SessionGroupPresetColor);
}

// 【補足】空のストアを作る。sessions に `Object.create(null)`（プロトタイプを持たないオブジェクト）を
// 使うのは、セッション ID に '__proto__' や 'constructor' のようなキーが来ても
// Object.prototype のプロパティと衝突しない（プロトタイプ汚染を防ぐ）ため。
function emptyStore(): SessionOrganizationStoreV1 {
  return {
    schemaVersion: SCHEMA_VERSION,
    groups: [],
    sessions: Object.create(null) as Record<
      string,
      Partial<SessionOrganization>
    >,
  };
}

// 【補足】グループ名の重複判定用キー（大文字小文字を区別しない）。
function groupNameKey(name: string): string {
  return name.trim().toLowerCase();
}

// 【補足】保存形式（欠損があり得る Partial）→ 正規化済みビューへ変換する。
// 不正・欠損値はデフォルト（groupId/color は null、updatedAt はエポック 0）に置き換える。
function viewOrganization(
  organization: Partial<SessionOrganization> | undefined,
): SessionOrganizationView {
  const groupId =
    typeof organization?.groupId === 'string' ? organization.groupId : null;
  const color =
    typeof organization?.color === 'string' &&
    isPresetGroupColor(organization.color)
      ? organization.color
      : null;
  const pinnedAt =
    typeof organization?.pinnedAt === 'string'
      ? organization.pinnedAt
      : undefined;
  const updatedAt =
    typeof organization?.updatedAt === 'string'
      ? organization.updatedAt
      : new Date(0).toISOString();
  return {
    groupId,
    color,
    ...(pinnedAt !== undefined ? { pinnedAt } : {}),
    updatedAt,
    isPinned: pinnedAt !== undefined,
  };
}

// 【補足】ビュー → 保存形式へ戻す。isPinned は pinnedAt から導出できるので保存しない。
// `!= null`（緩い比較）は null と undefined の両方を除外する JavaScript の慣用表現。
function serializeOrganization(
  organization: SessionOrganizationView,
): SessionOrganization {
  return {
    groupId: organization.groupId,
    ...(organization.color != null ? { color: organization.color } : {}),
    ...(organization.pinnedAt !== undefined
      ? { pinnedAt: organization.pinnedAt }
      : {}),
    updatedAt: organization.updatedAt,
  };
}

// 【補足】セッション整理情報のサービス本体。プロジェクト（cwd）単位でインスタンス化される。
// readFailed: 直近の読み込みでストアが壊れていた（読めなかった）ことを示すフラグ。
// true の間は writeStore() が例外を投げ、空ストアで上書きしてユーザーデータを失うのを防ぐ。
export class SessionOrganizationService {
  private readonly storage: Storage;
  private readFailed = false;

  // 【補足】onWarning は破損エントリ等を見つけたときの警告出力先（ロガー）。省略可。
  constructor(
    cwd: string,
    private readonly onWarning?: (message: string) => void,
  ) {
    this.storage = new Storage(cwd);
  }

  // 【補足】ストアファイルのパス（Storage.getProjectDir() 配下、通常は ~/.qwen/projects/<プロジェクト>/）【推測】。
  getStorePath(): string {
    return path.join(this.storage.getProjectDir(), STORE_FILE);
  }

  // 【補足】グループ一覧（表示順にソート）と選択可能なプリセット色を返す。
  async listGroups(): Promise<SessionGroupCatalog> {
    const store = await this.readStore();
    return {
      groups: this.sortGroups(store.groups),
      colorOptions: [...GROUP_COLOR_OPTIONS],
    };
  }

  // 【補足】一覧表示用に全情報を返す。存在しないグループを指すセッション（孤立参照）は
  // 警告を出したうえで groupId を null として見せる（ファイル自体は書き換えない）。
  async readSnapshot(): Promise<SessionOrganizationSnapshot> {
    const store = await this.readStore();
    const validGroupIds = new Set(store.groups.map((group) => group.id));
    const sessions = new Map<string, SessionOrganizationView>();
    for (const [sessionId, raw] of Object.entries(store.sessions)) {
      const view = viewOrganization(raw);
      if (view.groupId !== null && !validGroupIds.has(view.groupId)) {
        this.warnOrphanedGroupReference(sessionId, view.groupId);
        view.groupId = null;
      }
      sessions.set(sessionId, view);
    }
    return { groups: this.sortGroups(store.groups), sessions };
  }

  // 【補足】戻り値は三値: true（エントリあり）/ false（エントリなし、またはストアファイル自体が無い）/
  // undefined（ストアが壊れていて判定不能）。セッション ID は大文字小文字を区別せず比較する。
  /** Returns undefined when the store cannot establish whether a session was organized. （セッションが整理済みかどうかをストアから確定できないときは undefined を返す。） */
  async hasStoredSessionOrganization(
    sessionId: string,
  ): Promise<boolean | undefined> {
    try {
      const store = await this.readStoreDocument();
      if (!isPlainRecord(store['sessions'])) return undefined;
      const id = sessionId.toLowerCase();
      return Object.keys(store['sessions']).some(
        (key) => key.toLowerCase() === id,
      );
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT'
        ? false
        : undefined;
    }
  }

  // 【補足】グループを作成する。入力検証はロック取得前に行い、名前重複・上限（200）チェックと
  // 書き込みはロック内で行う（読み込み→変更→書き込みの間に他の更新が割り込まないように）。
  // order は既存の最大値 + 1（末尾に追加）。
  async createGroup(input: CreateSessionGroupInput): Promise<SessionGroup> {
    const name = normalizeGroupName(input.name);
    const color = normalizeGroupColor(input.color);
    return this.withStoreLock(async () => {
      const store = await this.readStore();
      this.assertGroupNameAvailable(store.groups, name);
      if (store.groups.length >= MAX_GROUPS) {
        throw new SessionOrganizationError(
          `Maximum number of groups (${MAX_GROUPS}) reached`,
          'group_limit_reached',
        );
      }
      const now = new Date().toISOString();
      const group: SessionGroup = {
        id: randomUUID(),
        name,
        color,
        order: Math.min(
          store.groups.reduce(
            (maxOrder, existing) => Math.max(maxOrder, existing.order),
            -1,
          ) + 1,
          Number.MAX_SAFE_INTEGER,
        ),
        createdAt: now,
        updatedAt: now,
      };
      store.groups.push(group);
      await this.writeStore(store);
      return group;
    });
  }

  // 【補足】グループの名前・色・順序を部分更新する（undefined の項目は変更しない）。
  async updateGroup(
    groupId: string,
    input: UpdateSessionGroupInput,
  ): Promise<SessionGroup> {
    return this.withStoreLock(async () => {
      const store = await this.readStore();
      const group = store.groups.find((candidate) => candidate.id === groupId);
      if (!group) {
        throw new SessionOrganizationError(
          `Group not found: ${groupId}`,
          'group_not_found',
          'groupId',
        );
      }
      if (input.name !== undefined) {
        const name = normalizeGroupName(input.name);
        this.assertGroupNameAvailable(store.groups, name, groupId);
        group.name = name;
      }
      if (input.color !== undefined) {
        group.color = normalizeGroupColor(input.color);
      }
      if (input.order !== undefined) {
        group.order = normalizeOrder(input.order);
      }
      group.updatedAt = new Date().toISOString();
      await this.writeStore(store);
      return group;
    });
  }

  // 【補足】グループを削除し、そのグループに属していたセッションの groupId を null に戻す。
  // 存在しなければ false（書き込みもしない）。
  async deleteGroup(groupId: string): Promise<boolean> {
    return this.withStoreLock(async () => {
      const store = await this.readStore();
      const before = store.groups.length;
      store.groups = store.groups.filter((group) => group.id !== groupId);
      if (store.groups.length === before) {
        return false;
      }
      const now = new Date().toISOString();
      for (const session of Object.values(store.sessions)) {
        if (session.groupId === groupId) {
          session.groupId = null;
          session.updatedAt = now;
        }
      }
      await this.writeStore(store);
      return true;
    });
  }

  // 【補足】セッションの色タグ・グループ・ピン留めを更新する。更新項目が 1 つも無ければ
  // 現在値を返すだけ（書き込まない）。ピン留めは既に pinnedAt があれば元の時刻を保持する
  // （`??` は左辺が null/undefined のときだけ右辺を使う演算子）。
  async updateSessionOrganization(
    sessionId: string,
    input: UpdateSessionOrganizationInput,
  ): Promise<SessionOrganizationView> {
    const hasUpdate =
      input.groupId !== undefined ||
      input.isPinned !== undefined ||
      input.color !== undefined;
    return this.withStoreLock(async () => {
      const store = await this.readStore();
      const current = viewOrganization(store.sessions[sessionId]);
      if (!hasUpdate) {
        return current;
      }
      const now = new Date().toISOString();
      if (input.color !== undefined) {
        if (input.color !== null) {
          assertSessionColor(input.color);
        }
        current.color = input.color;
      }
      if (input.groupId !== undefined) {
        if (
          input.groupId !== null &&
          !store.groups.some((group) => group.id === input.groupId)
        ) {
          throw new SessionOrganizationError(
            `Group not found: ${input.groupId}`,
            'group_not_found',
            'groupId',
          );
        }
        current.groupId = input.groupId;
      }
      if (input.isPinned !== undefined) {
        if (input.isPinned) {
          current.pinnedAt = current.pinnedAt ?? now;
        } else {
          delete current.pinnedAt;
        }
      }
      current.updatedAt = now;
      store.sessions[sessionId] = serializeOrganization(current);
      await this.writeStore(store);
      return viewOrganization(store.sessions[sessionId]);
    });
  }

  // 【補足】セッション削除時にその整理情報を取り除く。assertCanCommit は atomicWriteJSON が
  // rename（確定）直前に呼ぶコールバックで、呼び出し側の削除処理がまだ有効か（中断されていないか）
  // を確認し、無効なら例外で書き込みを取りやめるためのもの。
  // hasOwnProperty.call を使うのは、プロトタイプのプロパティを誤検出しないため。
  async removeSession(
    sessionId: string,
    options: { assertCanCommit?: () => void } = {},
  ): Promise<void> {
    await this.withStoreLock(async () => {
      const store = await this.readStore();
      if (!Object.prototype.hasOwnProperty.call(store.sessions, sessionId)) {
        return;
      }
      delete store.sessions[sessionId];
      await this.writeStore(store, options);
    });
  }

  // 【補足】複数セッションを一括で取り除く（重複 ID は Set で除去）。変更があった場合だけ書き込む。
  async removeSessions(
    sessionIds: string[],
    options: { assertCanCommit?: () => void } = {},
  ): Promise<void> {
    const uniqueSessionIds = [...new Set(sessionIds)];
    if (uniqueSessionIds.length === 0) return;

    await this.withStoreLock(async () => {
      const store = await this.readStore();
      let changed = false;
      for (const sessionId of uniqueSessionIds) {
        if (Object.prototype.hasOwnProperty.call(store.sessions, sessionId)) {
          delete store.sessions[sessionId];
          changed = true;
        }
      }
      if (changed) {
        await this.writeStore(store, options);
      }
    });
  }

  // 【補足】ストアパスごとの非同期ロック（Promise チェーン方式）。手順:
  // 1. 同じパスの直前の処理 previous を取得（無ければ解決済み Promise）。
  // 2. `previous.then(work, work)` で、直前が成功しても失敗しても work を実行する。
  // 3. lock は next の失敗を握りつぶした版で、完了時に自分がまだ末尾なら Map から削除する。
  // 4. 呼び出し側には next（work の結果/例外そのもの）を返す。
  // Java の synchronized / ReentrantLock と異なり、スレッドではなく Promise の順番待ちで排他する。
  // プロセス内でのみ有効で、複数プロセス間の排他はしない。
  private async withStoreLock<T>(work: () => Promise<T>): Promise<T> {
    const storePath = this.getStorePath();
    const previous = locks.get(storePath) ?? Promise.resolve();
    const next = previous.then(work, work);
    const lock = next
      .catch(() => undefined)
      .finally(() => {
        if (locks.get(storePath) === lock) {
          locks.delete(storePath);
        }
      });
    locks.set(storePath, lock);
    return next;
  }

  /**
   * Strict read for destructive retention; degraded UI pin views must never
   * authorize deletion. Only a missing store or an explicitly unpinned entry
   * returns false. Any unreadable or invalid pin state is thrown to the caller.
   *
   * 日本語
   * 破壊的な保持処理（retention、古いものの削除）用の厳格な読み込み。UI 向けの劣化した
   * （壊れたエントリを捨てた）ピン表示を、削除の許可根拠にしてはならない。false を返すのは、
   * ストアが存在しない場合か、エントリが明示的にピン留めされていない場合のみ。読めない、
   * または不正なピン状態はすべて呼び出し側へ例外として投げる。
   * 【補足】packages/cli/src/serve/server/worktree-retention.ts から呼ばれ、ピン留めされた
   * セッションのワークツリーを誤って削除しないようにする。寛容な readStore() ではなく
   * readStoreDocument() を直接使うのはこのため。ID はまず完全一致、次に大文字小文字無視で探す。
   */
  async isSessionPinnedStrict(sessionId: string): Promise<boolean> {
    return this.withStoreLock(async () => {
      let store: Record<string, unknown>;
      try {
        store = await this.readStoreDocument();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
        throw error;
      }
      const sessions = store['sessions'];
      if (!isPlainRecord(sessions)) {
        throw new Error('session organization store sessions is not an object');
      }
      for (const [id, entry] of Object.entries(sessions)) {
        if (
          !isPlainRecord(entry) ||
          (entry['pinnedAt'] !== undefined &&
            typeof entry['pinnedAt'] !== 'string')
        ) {
          throw new Error(`invalid session organization entry: ${id}`);
        }
      }
      const directEntry = sessions[sessionId];
      if (
        isPlainRecord(directEntry) &&
        typeof directEntry['pinnedAt'] === 'string'
      ) {
        return true;
      }
      const lowerSessionId = sessionId.toLowerCase();
      for (const [id, entry] of Object.entries(sessions)) {
        if (
          id.toLowerCase() === lowerSessionId &&
          isPlainRecord(entry) &&
          typeof entry['pinnedAt'] === 'string'
        ) {
          return true;
        }
      }
      return false;
    });
  }

  // 【補足】ストアファイルを読み、ルートがオブジェクトで schemaVersion が 1 であることだけ確認した
  // 生のドキュメントを返す。ファイルが無ければ ENOENT の例外がそのまま投げられる。
  private async readStoreDocument(): Promise<Record<string, unknown>> {
    const raw = JSON.parse(
      await fs.readFile(this.getStorePath(), 'utf8'),
    ) as unknown;
    if (!isPlainRecord(raw)) {
      throw new Error('store root is not an object');
    }
    if (raw['schemaVersion'] !== SCHEMA_VERSION) {
      throw new Error(
        `store schema is unsupported (found schemaVersion ${String(
          raw['schemaVersion'],
        )}, expected ${SCHEMA_VERSION})`,
      );
    }
    return raw;
  }

  // 【補足】寛容な読み込み。手順:
  // 1. readStoreDocument() で生データを取得。
  // 2. groups を 1 件ずつ normalizeSessionGroup() で検証し、壊れたものは警告して捨てる。
  // 3. sessions の各エントリを正規化（不正なフィールドは省略/デフォルト化）。
  // 4. 名前が重複するグループは先勝ちで除去（dedupeGroups）。
  // ファイルが無い（ENOENT）なら空ストア、それ以外のエラーは handleUnreadableStore() で
  // readFailed=true にしたうえで空ストアを返す（読み取り系 API は動き続けるが書き込みは拒否される）。
  private async readStore(): Promise<SessionOrganizationStoreV1> {
    try {
      const raw = await this.readStoreDocument();
      const groups: SessionGroup[] = [];
      if (Array.isArray(raw['groups'])) {
        for (const rawGroup of raw['groups']) {
          const group = this.normalizeSessionGroup(rawGroup);
          if (group !== undefined) {
            groups.push(group);
          }
        }
      }
      const sessions = isPlainRecord(raw['sessions']) ? raw['sessions'] : {};
      const normalizedSessions = Object.create(null) as Record<
        string,
        Partial<SessionOrganization>
      >;
      for (const [sessionId, organization] of Object.entries(sessions)) {
        if (isPlainRecord(organization)) {
          normalizedSessions[sessionId] = {
            groupId:
              typeof organization['groupId'] === 'string'
                ? organization['groupId']
                : null,
            ...(typeof organization['color'] === 'string' &&
            isPresetGroupColor(organization['color'])
              ? { color: organization['color'] }
              : {}),
            ...(typeof organization['pinnedAt'] === 'string'
              ? { pinnedAt: organization['pinnedAt'] }
              : {}),
            updatedAt:
              typeof organization['updatedAt'] === 'string'
                ? organization['updatedAt']
                : new Date(0).toISOString(),
          };
        } else {
          this.warnMalformedSessionEntry(sessionId);
        }
      }
      this.readFailed = false;
      return {
        schemaVersion: SCHEMA_VERSION,
        groups: this.dedupeGroups(groups),
        sessions: normalizedSessions,
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        this.readFailed = false;
        return emptyStore();
      }
      return this.handleUnreadableStore(
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  private handleUnreadableStore(reason: string): SessionOrganizationStoreV1 {
    this.readFailed = true;
    this.warnOnce(
      `unreadable-store:${reason}`,
      `Failed to read session organization store at ${this.getStorePath()}: ${reason}`,
    );
    return emptyStore();
  }

  // 【補足】ストアを原子的に書き込む。readFailed なら、壊れたファイルを空データで上書きして
  // グループ/ピン情報を失わないよう、エラーで拒否する（エラーメッセージでファイル削除か
  // バックアップからの復元を案内する）。
  private async writeStore(
    store: SessionOrganizationStoreV1,
    options: { assertCanCommit?: () => void } = {},
  ): Promise<void> {
    await fs.mkdir(path.dirname(this.getStorePath()), { recursive: true });
    if (this.readFailed) {
      throw new SessionOrganizationError(
        `Cannot update session organization store because it could not be read: ${this.getStorePath()}. Delete the file to reset session organization (group/pin data will be lost), or restore it from backup.`,
        'session_organization_store_unreadable',
      );
    }
    await atomicWriteJSON(
      this.getStorePath(),
      {
        schemaVersion: SCHEMA_VERSION,
        groups: this.sortGroups(store.groups),
        sessions: store.sessions,
      },
      { assertCanCommit: options.assertCanCommit },
    );
    this.readFailed = false;
  }

  private assertGroupNameAvailable(
    groups: SessionGroup[],
    name: string,
    exceptGroupId?: string,
  ): void {
    const key = groupNameKey(name);
    if (
      groups.some(
        (group) =>
          group.id !== exceptGroupId && groupNameKey(group.name) === key,
      )
    ) {
      throw new SessionOrganizationError(
        `Group name already exists: ${name}`,
        'group_name_conflict',
        'name',
      );
    }
  }

  // 【補足】order → name → id の順で比較する安定した並び替え。元配列はコピーしてから sort する
  // （Array.prototype.sort は破壊的なため）。
  private sortGroups(groups: SessionGroup[]): SessionGroup[] {
    return [...groups].sort((a, b) => {
      const byOrder = a.order - b.order;
      if (byOrder !== 0) return byOrder;
      if (a.name !== b.name) return a.name < b.name ? -1 : 1;
      if (a.id !== b.id) return a.id < b.id ? -1 : 1;
      return 0;
    });
  }

  // 【補足】保存されたグループ 1 件を検証する。必須フィールドが欠けていれば捨てる（undefined）。
  // 色だけが未対応の値なら、グループは残して色をフォールバック（'blue'）に置き換え、警告する。
  private normalizeSessionGroup(value: unknown): SessionGroup | undefined {
    if (
      !isPlainRecord(value) ||
      typeof value['id'] !== 'string' ||
      typeof value['name'] !== 'string' ||
      typeof value['color'] !== 'string' ||
      typeof value['order'] !== 'number' ||
      !Number.isFinite(value['order']) ||
      typeof value['createdAt'] !== 'string' ||
      typeof value['updatedAt'] !== 'string'
    ) {
      this.warnMalformedGroupEntry(value);
      return undefined;
    }
    let color: SessionGroupColor = FALLBACK_GROUP_COLOR;
    let supported = true;
    try {
      color = normalizeGroupColor(value['color']);
    } catch {
      supported = false;
    }
    if (!supported) {
      this.warnOnce(
        `unknown-group-color:${value['id']}\0${value['color']}`,
        `Session group "${value['name']}" (id: ${value['id']}) uses unsupported color "${value['color']}"; using "${FALLBACK_GROUP_COLOR}"`,
      );
    }
    return {
      id: value['id'],
      name: value['name'],
      color,
      order: value['order'],
      createdAt: value['createdAt'],
      updatedAt: value['updatedAt'],
    };
  }

  private dedupeGroups(groups: SessionGroup[]): SessionGroup[] {
    const seen = new Set<string>();
    const deduped: SessionGroup[] = [];
    for (const group of groups) {
      const key = groupNameKey(group.name);
      if (seen.has(key)) {
        this.onWarning?.(
          `Dropped duplicate session group by name: "${group.name}" (id: ${group.id})`,
        );
        continue;
      }
      seen.add(key);
      deduped.push(group);
    }
    return deduped;
  }

  private warnOrphanedGroupReference(sessionId: string, groupId: string): void {
    this.warnOnce(
      `orphaned-group:${sessionId}\0${groupId}`,
      `Dropped orphaned session group reference: session ${sessionId} references missing group ${groupId}`,
    );
  }

  private warnMalformedSessionEntry(sessionId: string): void {
    this.warnOnce(
      `malformed-session:${sessionId}`,
      `Dropped malformed session organization entry: ${sessionId}`,
    );
  }

  private warnMalformedGroupEntry(value: unknown): void {
    const id =
      isPlainRecord(value) && typeof value['id'] === 'string'
        ? value['id']
        : '<unknown>';
    this.warnOnce(
      `malformed-group:${id}`,
      `Dropped malformed session group entry: ${id}`,
    );
  }

  // 【補足】ストアパス + キー単位で一度だけ警告を出す。readStore() は頻繁に呼ばれるため、
  // 同じ破損について毎回ログが出続けるのを防ぐ。
  private warnOnce(key: string, message: string): void {
    const storePath = this.getStorePath();
    let warningKeys = warningKeysByStorePath.get(storePath);
    if (warningKeys === undefined) {
      warningKeys = new Set();
      warningKeysByStorePath.set(storePath, warningKeys);
    }
    if (warningKeys.has(key)) return;
    warningKeys.add(key);
    this.onWarning?.(message);
  }
}
