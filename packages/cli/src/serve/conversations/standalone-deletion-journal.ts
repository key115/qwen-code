/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { parseCallerSuppliedSessionId } from '../../config/session-id.js';
import {
  getConversationDirectoryName,
  isSameConversationPath,
  type ConversationRootIdentity,
} from '../../utils/conversation-directory-identity.js';

// 【補足】このファイルの役割: standalone 会話セッションの削除を「クラッシュ安全」に行うための
// 先行書き込みジャーナル（write-ahead journal）。削除は 2 段階で、各段階の開始前にレコードを書く:
//   1. prepared: 削除対象（セッション ID・トランスクリプト位置・ルート/ディレクトリの device+inode）を記録
//   2. staged:   ディレクトリを ".deleting" 名へ退避した後に記録（prepared と内容は phase 以外同一）
//   3. 完了後 clear() でレコードを消す
// デーモン再起動時は listSessionIds()/read() で未完了の削除を見つけ、再開または巻き戻す。
// 保存先: <stableBaseDir>/conversations/deletions/delete-<uuid>.<phase>.json（権限 0600、ディレクトリ 0700）。
// 生成: packages/cli/src/serve/server.ts、利用: packages/cli/src/serve/conversations/standalone-session-service.ts。
// 全操作で「ディレクトリが同じ実体か（device+inode）」を再検証し、すり替え・改ざんを検出したら
// StandaloneDeletionJournalError('compromised') を投げる（安全側に倒す設計）。

// 【補足】定数: ジャーナルのサブディレクトリ名、1 レコードの最大バイト数、保存用セッション ID の形式、
// ジャーナルファイル名の形式（UUID とフェーズを抽出する正規表現）。
const JOURNAL_DIRECTORY = 'deletions';
const MAX_RECORD_BYTES = 8 * 1024;
const STORAGE_SESSION_ID_PATTERN = /^[0-9a-fA-F-]{32,36}$/;
const JOURNAL_FILE_PATTERN =
  /^delete-([0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.(prepared|staged)\.json$/;

// 【補足】レコードに保存される同一性情報。JSON にシリアライズするため number（安全整数の範囲）で持つ。
export interface StandaloneDeletionRootIdentity {
  canonicalPath: string;
  device: number;
  inode: number;
  inodeVerifiable: boolean;
}

export interface StandaloneDeletionTranscriptParentIdentity {
  device: number;
  inode: number;
  inodeVerifiable: boolean;
}

export type StandaloneDeletionDirectory =
  | { kind: 'absent' }
  | {
      kind: 'present';
      normalName: string;
      stagedName: string;
      device: number;
      inode: number;
      inodeVerifiable: boolean;
    };

// 【補足】レコード本体。V1 は旧形式（読み取りのみ対応）、V2 はトランスクリプト（会話ログ）の親ディレクトリの
// 同一性も持ち、書き込みは V2 のみ許可される。version で判別する判別共用体。
interface StandaloneDeletionRecordBase {
  phase: 'prepared' | 'staged';
  sessionId: string;
  storageSessionId: string;
  transcriptLocation: 'active' | 'archived';
  root: StandaloneDeletionRootIdentity;
  directory: StandaloneDeletionDirectory;
}

export interface StandaloneDeletionRecordV1
  extends StandaloneDeletionRecordBase {
  version: 1;
}

export interface StandaloneDeletionRecordV2
  extends StandaloneDeletionRecordBase {
  version: 2;
  transcriptParent: StandaloneDeletionTranscriptParentIdentity;
}

export type StandaloneDeletionRecord =
  | StandaloneDeletionRecordV1
  | StandaloneDeletionRecordV2;

export interface StandaloneDeletionJournalEntry {
  prepared: StandaloneDeletionRecord;
  staged?: StandaloneDeletionRecord;
}

// 【補足】conflict=既にレコードがある等の競合（状態の前提違い）、compromised=改ざん・すり替え・不正形式の検出。
export type StandaloneDeletionJournalErrorReason = 'conflict' | 'compromised';

export class StandaloneDeletionJournalError extends Error {
  override readonly name = 'StandaloneDeletionJournalError';

  constructor(readonly reason: StandaloneDeletionJournalErrorReason) {
    super(`Standalone deletion journal is ${reason}.`);
  }
}

// The journal's internal identity pair. These are IN-MEMORY only (cached in
// `directoryIdentities` and carried by open durable-directory handles) —
// never serialised into a record — so they keep the filesystem's ids as
// bigints: exact end to end on volumes whose 64-bit file ids exceed the JS
// safe-integer range (NTFS), where a number-backed `Stats` would round two
// distinct directories into one identity and the swap checks below would
// compare a private replacement tree EQUAL to the real one (#11848).
// `inodeVerifiable` is `ino !== 0n` — with exact ids the only unverifiable
// case left is a volume reporting no id at all (FAT/exFAT/SMB-style).
//
// 日本語
// ジャーナル内部の同一性ペア。これらはメモリ上のみ（`directoryIdentities` にキャッシュされ、
// 開いている永続化用ディレクトリハンドルが保持する）で、レコードにはシリアライズされない。
// そのためファイルシステムの ID を bigint のまま保持する: 64 ビットのファイル ID が JS の
// 安全整数範囲を超えるボリューム（NTFS）でも端から端まで正確になる。number ベースの `Stats`
// では異なる 2 つのディレクトリが丸められて同じ同一性になり、下の差し替えチェックが
// 私的な置換ツリーを本物と「等しい」と判定してしまう（#11848）。
// `inodeVerifiable` は `ino !== 0n` — 正確な ID であれば、検証不能なのは ID をまったく報告しない
// ボリューム（FAT/exFAT/SMB 系）だけになる。
interface DirectoryIdentity {
  device: bigint;
  inode: bigint;
  inodeVerifiable: boolean;
}

// 【補足】fsync 用に開いたままのディレクトリハンドルと、その期待同一性の組。
interface DurableDirectory {
  path: string;
  identity: DirectoryIdentity;
  handle: fs.FileHandle;
}

// 【補足】レコードの unlink は済んだがディレクトリの fsync に失敗した clear() を保持する。
// メモリ上で「まだ存在する」扱いにし、次回 clear() で fsync を再試行する。
interface PendingJournalClear {
  entry: StandaloneDeletionJournalEntry;
  directory: DurableDirectory;
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

// 【補足】呼び出し側から渡されたセッション ID を検証・正規化する。不正ならパストラバーサル等を
// 防ぐため compromised として拒否する（ID はファイル名の一部になるため）。
function parseSessionId(value: string): string {
  const parsed = parseCallerSuppliedSessionId(value);
  if (parsed.kind !== 'valid') {
    throw new StandaloneDeletionJournalError('compromised');
  }
  return parsed.sessionId;
}

// 【補足】device と inodeVerifiable が一致し、inode 検証可能なら inode も一致すれば同一ディレクトリとみなす。
function sameDirectoryIdentity(
  left: DirectoryIdentity,
  right: DirectoryIdentity,
): boolean {
  return (
    left.device === right.device &&
    left.inodeVerifiable === right.inodeVerifiable &&
    (!left.inodeVerifiable || left.inode === right.inode)
  );
}

// Verifiability is the bigint non-zero rule: with `{ bigint: true }` stats
// the filesystem's id is exact, so only a volume reporting no id at all
// (`ino === 0` — FAT/exFAT/SMB-style) is unverifiable. On such a volume the
// comparator above degrades to device-only, so ANY two same-device journal
// directories compare equal — an accepted fail-open, since refusing there
// would make the journal unusable on those volumes altogether.
//
// The rule is restated here rather than called, and both alternatives are
// deliberate (this restatement is listed in the ledger at the cli
// predicate's declaration site, utils/conversation-directory-identity.ts):
// - core's `hasVerifiableInode` (packages/core/src/utils/file-identity.ts)
//   states the same non-zero rule and accepts `number | bigint`, but this
//   module is loaded from the serve entry and keeps core out of its import
//   graph — the bundle-closure trade-off serve/managed-scratch-workspace.ts
//   records for that very predicate;
// - the cli's number-typed predicate of the same name is a DIFFERENT rule
//   (`Number.isSafeInteger(ino) && ino > 0`). Applying it to the exact
//   bigint ids this module now stats would report every >2^53 NTFS id
//   unverifiable and re-open #11848.
//
// 日本語
// 検証可能性は bigint の非ゼロ規則: `{ bigint: true }` の stats ではファイルシステムの ID が正確なので、
// 検証不能なのは ID をまったく報告しないボリューム（`ino === 0` — FAT/exFAT/SMB 系）だけである。
// そのようなボリュームでは上の比較関数は device のみの比較に劣化し、同一デバイス上のどの 2 つの
// ジャーナルディレクトリも等しいと判定される — これは受け入れ済みのフェイルオープン（fail-open）で、
// そこで拒否するとそれらのボリュームではジャーナルがまったく使えなくなるためである。
//
// この規則は関数呼び出しではなくここで再記述しており、2 つの代替案はいずれも意図的に退けている
// （この再記述は cli 側の判定関数の宣言箇所 utils/conversation-directory-identity.ts の台帳に記載済み）:
// - core の `hasVerifiableInode`（packages/core/src/utils/file-identity.ts）は同じ非ゼロ規則で
//   `number | bigint` を受け付けるが、このモジュールは serve のエントリから読み込まれ、core を
//   import グラフに含めない — serve/managed-scratch-workspace.ts がまさにこの判定関数について
//   記録しているバンドル閉包（bundle-closure）上のトレードオフである。
// - cli にある同名の number 型の判定関数は「別の」規則（`Number.isSafeInteger(ino) && ino > 0`）である。
//   このモジュールが現在取得している正確な bigint ID にそれを適用すると、2^53 を超える NTFS の ID が
//   すべて検証不能と判定され、#11848 が再発する。
function directoryIdentityOf(stat: BigIntStats): DirectoryIdentity {
  return {
    device: stat.dev,
    inode: stat.ino,
    inodeVerifiable: stat.ino !== 0n,
  };
}

// 【補足】オブジェクトのキー集合が expected（ソート済み前提）と完全一致するか。余分なキーを持つ
// 改ざんレコードを拒否するために使う。
function exactKeys(
  value: Record<string, unknown>,
  expected: readonly string[],
): boolean {
  const keys = Object.keys(value).sort();
  return (
    keys.length === expected.length &&
    keys.every((key, index) => key === expected[index])
  );
}

// 【補足】`value is Record<...>` はユーザー定義型ガード（type guard）。true を返した分岐では
// TypeScript が value の型をその型に絞り込む（Java の instanceof パターンマッチに近い）。
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isIdentityNumber(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

// 【補足】device/inode/inodeVerifiable（と pathField が true なら canonicalPath）を検証して取り出す。
// inodeVerifiable と inode===0 の整合性も確認する。不正なら undefined。
function parseIdentity(
  value: unknown,
  pathField: boolean,
): StandaloneDeletionRootIdentity | undefined {
  if (!isRecord(value)) return undefined;
  if (
    !isIdentityNumber(value['device']) ||
    !isIdentityNumber(value['inode']) ||
    typeof value['inodeVerifiable'] !== 'boolean' ||
    (value['inodeVerifiable'] ? value['inode'] === 0 : value['inode'] !== 0)
  ) {
    return undefined;
  }
  if (
    pathField &&
    (typeof value['canonicalPath'] !== 'string' ||
      value['canonicalPath'].length === 0 ||
      value['canonicalPath'].length > 4096 ||
      !path.isAbsolute(value['canonicalPath']))
  ) {
    return undefined;
  }
  return {
    canonicalPath: pathField ? (value['canonicalPath'] as string) : '',
    device: value['device'],
    inode: value['inode'],
    inodeVerifiable: value['inodeVerifiable'],
  };
}

// 【補足】ディスクから読んだ（または書き込もうとする）レコードを厳格に検証する。
// キー集合の完全一致、phase・sessionId の一致、ルート同一性が現在のルートと一致すること、
// ディレクトリ名がセッション ID から導出される名前と一致すること等を確認し、1 つでも
// 外れれば compromised。戻り値は検証済みの値だけで再構築した新しいオブジェクト（余計なものを持ち込まない）。
function parseRecord(
  value: unknown,
  expectedSessionId: string,
  expectedPhase: 'prepared' | 'staged',
  currentRoot: ConversationRootIdentity,
): StandaloneDeletionRecord {
  const version = isRecord(value) ? value['version'] : undefined;
  if (
    !isRecord(value) ||
    (version !== 1 && version !== 2) ||
    !exactKeys(value, [
      'directory',
      'phase',
      'root',
      'sessionId',
      'storageSessionId',
      'transcriptLocation',
      ...(version === 2 ? ['transcriptParent'] : []),
      'version',
    ]) ||
    value['phase'] !== expectedPhase ||
    value['sessionId'] !== expectedSessionId ||
    typeof value['storageSessionId'] !== 'string' ||
    !STORAGE_SESSION_ID_PATTERN.test(value['storageSessionId']) ||
    value['storageSessionId'].toLowerCase() !== expectedSessionId ||
    (value['transcriptLocation'] !== 'active' &&
      value['transcriptLocation'] !== 'archived')
  ) {
    throw new StandaloneDeletionJournalError('compromised');
  }

  const root = parseIdentity(value['root'], true);
  if (
    !root ||
    !isRecord(value['root']) ||
    !exactKeys(value['root'], [
      'canonicalPath',
      'device',
      'inode',
      'inodeVerifiable',
    ]) ||
    !isSameConversationPath(root.canonicalPath, currentRoot.canonicalRoot) ||
    root.device !== currentRoot.device ||
    root.inodeVerifiable !== currentRoot.inodeVerifiable ||
    (root.inodeVerifiable && root.inode !== currentRoot.inode)
  ) {
    throw new StandaloneDeletionJournalError('compromised');
  }

  const transcriptParent =
    version === 2 ? parseIdentity(value['transcriptParent'], false) : undefined;
  if (version === 2) {
    if (
      !transcriptParent ||
      !isRecord(value['transcriptParent']) ||
      !exactKeys(value['transcriptParent'], [
        'device',
        'inode',
        'inodeVerifiable',
      ])
    ) {
      throw new StandaloneDeletionJournalError('compromised');
    }
  }

  const rawDirectory = value['directory'];
  let directory: StandaloneDeletionDirectory;
  if (
    isRecord(rawDirectory) &&
    exactKeys(rawDirectory, ['kind']) &&
    rawDirectory['kind'] === 'absent'
  ) {
    directory = { kind: 'absent' };
  } else {
    const identity = parseIdentity(rawDirectory, false);
    const normalName = getConversationDirectoryName(expectedSessionId);
    if (
      !identity ||
      !isRecord(rawDirectory) ||
      !exactKeys(rawDirectory, [
        'device',
        'inode',
        'inodeVerifiable',
        'kind',
        'normalName',
        'stagedName',
      ]) ||
      rawDirectory['kind'] !== 'present' ||
      rawDirectory['normalName'] !== normalName ||
      rawDirectory['stagedName'] !== `${normalName}.deleting`
    ) {
      throw new StandaloneDeletionJournalError('compromised');
    }
    directory = {
      kind: 'present',
      normalName,
      stagedName: `${normalName}.deleting`,
      device: identity.device,
      inode: identity.inode,
      inodeVerifiable: identity.inodeVerifiable,
    };
  }

  const base = {
    phase: expectedPhase,
    sessionId: expectedSessionId,
    storageSessionId: value['storageSessionId'],
    transcriptLocation: value['transcriptLocation'] as 'active' | 'archived',
    root,
    directory,
  };
  if (version === 1) return { version: 1, ...base };
  return {
    version: 2,
    ...base,
    transcriptParent: {
      device: transcriptParent!.device,
      inode: transcriptParent!.inode,
      inodeVerifiable: transcriptParent!.inodeVerifiable,
    },
  };
}

// 【補足】staged レコードが prepared レコードと phase 以外まったく同じかを JSON 文字列比較で確認する。
function sameImmutableRecord(
  prepared: StandaloneDeletionRecord,
  staged: StandaloneDeletionRecord,
): boolean {
  return (
    JSON.stringify({ ...prepared, phase: 'staged' }) === JSON.stringify(staged)
  );
}

// 【補足】ジャーナル本体。フィールド:
// - stateDirectory / journalDirectory: <base>/conversations と <base>/conversations/deletions。
// - directoryIdentities: 3 つの管理ディレクトリについて初回観測時の同一性を記憶し、以後の差し替えを検出する。
// - canonicalBaseDir: base の realpath。途中で変わったら compromised。
// - pendingClears: fsync 未完了の clear（PendingJournalClear 参照）。
export class StandaloneDeletionJournal {
  private readonly stateDirectory: string;
  private readonly journalDirectory: string;
  private readonly directoryIdentities = new Map<string, DirectoryIdentity>();
  private canonicalBaseDir?: string;
  private readonly pendingClears = new Map<string, PendingJournalClear>();

  constructor(private readonly stableBaseDir: string) {
    if (!path.isAbsolute(stableBaseDir)) {
      throw new TypeError('Standalone deletion journal base must be absolute.');
    }
    this.stateDirectory = path.join(stableBaseDir, 'conversations');
    this.journalDirectory = path.join(this.stateDirectory, JOURNAL_DIRECTORY);
  }

  // 【補足】そのセッションの削除レコード（prepared か staged）が存在するか。存在すれば
  // standalone-session-service.ts 側は削除進行中としてセッションを扱わない。
  async hasRecord(rawSessionId: string): Promise<boolean> {
    const sessionId = parseSessionId(rawSessionId);
    const identity = await this.inspectJournalDirectory();
    if (this.pendingClears.has(sessionId)) return true;
    if (!identity) return false;
    const exists =
      (await this.pathExists(this.recordPath(sessionId, 'prepared'))) ||
      (await this.pathExists(this.recordPath(sessionId, 'staged')));
    await this.assertDirectoryIdentity(this.journalDirectory, identity);
    return exists;
  }

  // 【補足】未完了の削除レコードを持つセッション ID を最大 limit 件（ソート順）返す。起動時の回復処理で使われる。
  async listSessionIds(limit = 32): Promise<string[]> {
    const ids = new Set(this.pendingClears.keys());
    const identity = await this.inspectJournalDirectory();
    if (!identity) {
      return [...ids].sort().slice(0, Math.max(0, limit));
    }
    let names: string[];
    try {
      names = await fs.readdir(this.journalDirectory);
    } catch (error) {
      if (isMissing(error)) {
        return [...ids].sort().slice(0, Math.max(0, limit));
      }
      throw error;
    }
    await this.assertDirectoryIdentity(this.journalDirectory, identity);
    for (const name of names) {
      const match = JOURNAL_FILE_PATTERN.exec(name);
      if (match?.[1]) ids.add(match[1]);
    }
    return [...ids].sort().slice(0, Math.max(0, limit));
  }

  // 【補足】prepared/staged を読み、整合性（staged があるなら prepared も必須かつ同一内容）を確認して返す。
  async read(
    rawSessionId: string,
    currentRoot: ConversationRootIdentity,
  ): Promise<StandaloneDeletionJournalEntry | undefined> {
    const sessionId = parseSessionId(rawSessionId);
    const identity = await this.inspectJournalDirectory();
    const pending = this.pendingClears.get(sessionId);
    if (pending) {
      return this.validatePendingEntry(pending.entry, currentRoot);
    }
    if (!identity) return undefined;
    const prepared = await this.readPhase(sessionId, 'prepared', currentRoot);
    const staged = await this.readPhase(sessionId, 'staged', currentRoot);
    await this.assertDirectoryIdentity(this.journalDirectory, identity);
    if (!prepared && !staged) return undefined;
    if (!prepared || (staged && !sameImmutableRecord(prepared, staged))) {
      throw new StandaloneDeletionJournalError('compromised');
    }
    return { prepared, ...(staged ? { staged } : {}) };
  }

  // 【補足】第 1 段階のレコードを書く。既存レコードがあれば conflict。
  async writePrepared(
    record: StandaloneDeletionRecordV2,
    currentRoot: ConversationRootIdentity,
  ): Promise<void> {
    const validated = parseRecord(
      record,
      parseSessionId(record.sessionId),
      'prepared',
      currentRoot,
    );
    if (validated.version !== 2) {
      throw new StandaloneDeletionJournalError('compromised');
    }
    if (await this.hasRecord(validated.sessionId)) {
      throw new StandaloneDeletionJournalError('conflict');
    }
    await this.writePhase(validated);
  }

  // 【補足】第 2 段階のレコードを書く。prepared が存在し staged がまだ無く、内容が同一であることが前提。
  async writeStaged(
    record: StandaloneDeletionRecordV2,
    currentRoot: ConversationRootIdentity,
  ): Promise<void> {
    const sessionId = parseSessionId(record.sessionId);
    const validated = parseRecord(record, sessionId, 'staged', currentRoot);
    if (validated.version !== 2) {
      throw new StandaloneDeletionJournalError('compromised');
    }
    const existing = await this.read(sessionId, currentRoot);
    if (!existing || existing.staged) {
      throw new StandaloneDeletionJournalError('conflict');
    }
    if (!sameImmutableRecord(existing.prepared, validated)) {
      throw new StandaloneDeletionJournalError('compromised');
    }
    await this.writePhase(validated);
  }

  // 【補足】削除完了後にレコードを消す。staged → prepared の順に unlink してからディレクトリを fsync する。
  // unlink 後の fsync で失敗した場合は pendingClears に保持し（ハンドルも開いたまま）、次回 clear で再試行する。
  async clear(
    rawSessionId: string,
    currentRoot: ConversationRootIdentity,
  ): Promise<void> {
    const sessionId = parseSessionId(rawSessionId);
    await this.inspectJournalDirectory();
    const pending = this.pendingClears.get(sessionId);
    if (pending) {
      this.validatePendingEntry(pending.entry, currentRoot);
      await this.syncDurableDirectory(pending.directory);
      this.pendingClears.delete(sessionId);
      await pending.directory.handle.close().catch(() => undefined);
      return;
    }
    const existing = await this.read(sessionId, currentRoot);
    if (!existing) return;
    const identity = await this.inspectJournalDirectory();
    if (!identity) throw new StandaloneDeletionJournalError('compromised');
    const directory = await this.openDurableDirectory(
      this.journalDirectory,
      identity,
    );
    let unlinksComplete = false;
    let retained = false;
    try {
      await this.assertDirectoryIdentity(this.journalDirectory, identity);
      await this.unlinkIfExists(this.recordPath(sessionId, 'staged'));
      await this.unlinkIfExists(this.recordPath(sessionId, 'prepared'));
      unlinksComplete = true;
      await this.syncDurableDirectory(directory);
    } catch (error) {
      if (unlinksComplete) {
        this.pendingClears.set(sessionId, { entry: existing, directory });
        retained = true;
      }
      throw error;
    } finally {
      if (!retained) {
        await directory.handle.close().catch(() => undefined);
      }
    }
  }

  private validatePendingEntry(
    entry: StandaloneDeletionJournalEntry,
    currentRoot: ConversationRootIdentity,
  ): StandaloneDeletionJournalEntry {
    const sessionId = entry.prepared.sessionId;
    const prepared = parseRecord(
      entry.prepared,
      sessionId,
      'prepared',
      currentRoot,
    );
    const staged = entry.staged
      ? parseRecord(entry.staged, sessionId, 'staged', currentRoot)
      : undefined;
    if (staged && !sameImmutableRecord(prepared, staged)) {
      throw new StandaloneDeletionJournalError('compromised');
    }
    return { prepared, ...(staged ? { staged } : {}) };
  }

  private recordPath(sessionId: string, phase: 'prepared' | 'staged'): string {
    return path.join(
      this.journalDirectory,
      `delete-${sessionId}.${phase}.json`,
    );
  }

  // 【補足】レコードファイルを安全に読む手順:
  // 1. lstat でファイル属性を確認（通常ファイル・リンク数 1・サイズ・権限 0600・所有者）。
  // 2. O_NOFOLLOW で開き（シンボリックリンクなら ELOOP → compromised）、開いたハンドルの stat が
  //    lstat と同じ実体・サイズであることを確認（開く間のすり替え検出）。
  // 3. JSON として解析し parseRecord で厳格に検証する。
  private async readPhase(
    sessionId: string,
    phase: 'prepared' | 'staged',
    currentRoot: ConversationRootIdentity,
  ): Promise<StandaloneDeletionRecord | undefined> {
    const filePath = this.recordPath(sessionId, phase);
    let pathStat: Awaited<ReturnType<typeof fs.lstat>>;
    try {
      pathStat = await fs.lstat(filePath);
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw error;
    }
    this.assertRecordFile(pathStat);
    let handle: fs.FileHandle;
    try {
      handle = await fs.open(
        filePath,
        fsConstants.O_RDONLY |
          (process.platform === 'win32' ? 0 : (fsConstants.O_NOFOLLOW ?? 0)),
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ELOOP') {
        throw new StandaloneDeletionJournalError('compromised');
      }
      throw error;
    }
    try {
      const handleStat = await handle.stat();
      this.assertRecordFile(handleStat);
      if (
        handleStat.dev !== pathStat.dev ||
        handleStat.ino !== pathStat.ino ||
        handleStat.size !== pathStat.size
      ) {
        throw new StandaloneDeletionJournalError('compromised');
      }
      const serialized = await handle.readFile('utf8');
      let parsed: unknown;
      try {
        parsed = JSON.parse(serialized);
      } catch {
        throw new StandaloneDeletionJournalError('compromised');
      }
      return parseRecord(parsed, sessionId, phase, currentRoot);
    } finally {
      await handle.close();
    }
  }

  // 【補足】レコードをアトミックに書く手順（一時ファイル + rename の定石）:
  // 1. ジャーナルディレクトリを用意し、対象ファイルが無いことを確認。
  // 2. 一時ファイルを O_CREAT|O_EXCL（既存なら失敗）で 0600 作成し、書き込み・fsync。
  // 3. ディレクトリ同一性と対象不在を再確認してから rename し、ディレクトリを fsync して永続化。
  // 失敗時は一時ファイルを削除。EEXIST は conflict に変換する。
  private async writePhase(record: StandaloneDeletionRecordV2): Promise<void> {
    const serialized = `${JSON.stringify(record)}\n`;
    if (Buffer.byteLength(serialized) > MAX_RECORD_BYTES) {
      throw new StandaloneDeletionJournalError('compromised');
    }
    const identity = await this.ensureJournalDirectory();
    const target = this.recordPath(record.sessionId, record.phase);
    await this.assertPathAbsent(target);
    const temporary = path.join(
      this.journalDirectory,
      `.${path.basename(target)}.${randomUUID()}.tmp`,
    );
    const directory = await this.openDurableDirectory(
      this.journalDirectory,
      identity,
    );
    let handle: fs.FileHandle | undefined;
    try {
      await this.assertDirectoryIdentity(this.journalDirectory, identity);
      handle = await fs.open(
        temporary,
        fsConstants.O_CREAT |
          fsConstants.O_EXCL |
          fsConstants.O_WRONLY |
          (process.platform === 'win32' ? 0 : (fsConstants.O_NOFOLLOW ?? 0)),
        0o600,
      );
      await handle.writeFile(serialized, 'utf8');
      await handle.sync();
      await handle.close();
      handle = undefined;
      await this.assertDirectoryIdentity(this.journalDirectory, identity);
      await this.assertPathAbsent(target);
      await fs.rename(temporary, target);
      if (process.platform !== 'win32') await fs.chmod(target, 0o600);
      await this.syncDurableDirectory(directory);
    } catch (error) {
      await handle?.close().catch(() => undefined);
      await fs.unlink(temporary).catch(() => undefined);
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new StandaloneDeletionJournalError('conflict');
      }
      throw error;
    } finally {
      await directory.handle.close().catch(() => undefined);
    }
  }

  // 【補足】base → conversations（0700 必須）→ deletions の順にディレクトリを作成し、親を fsync する。
  private async ensureJournalDirectory(): Promise<DirectoryIdentity> {
    await this.ensureStateDirectory(this.stableBaseDir, false);
    const owner = await this.ensureStateDirectory(this.stateDirectory, true);
    const ownerHandle = await this.openDurableDirectory(
      this.stateDirectory,
      owner,
    );
    try {
      let created = false;
      try {
        await fs.mkdir(this.journalDirectory, { mode: 0o700 });
        created = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      if (created && process.platform !== 'win32') {
        await fs.chmod(this.journalDirectory, 0o700);
      }
      await this.syncDurableDirectory(ownerHandle);
    } finally {
      await ownerHandle.handle.close().catch(() => undefined);
    }
    return (await this.inspectJournalDirectory())!;
  }

  // 【補足】ディレクトリを（必要なら親から再帰的に）作成する。作成前後で親の同一性が変わっていないこと、
  // 親を fsync して作成を永続化することを確認する。ルート（dirname が自分自身）まで来たら compromised。
  private async ensureStateDirectory(
    directory: string,
    requirePrivate: boolean,
  ): Promise<DirectoryIdentity> {
    try {
      return await this.inspectPrivateDirectory(directory, requirePrivate);
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    const parent = path.dirname(directory);
    if (parent === directory)
      throw new StandaloneDeletionJournalError('compromised');
    const before = await this.ensureStateDirectory(parent, false);
    let created = false;
    try {
      await fs.mkdir(directory, { mode: 0o700 });
      created = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    if (created && process.platform !== 'win32')
      await fs.chmod(directory, 0o700);
    const after = await this.inspectPrivateDirectory(parent, false);
    if (!sameDirectoryIdentity(before, after)) {
      throw new StandaloneDeletionJournalError('compromised');
    }
    const handle = await fs.open(parent, fsConstants.O_RDONLY);
    try {
      if (process.platform !== 'win32') await handle.sync();
    } finally {
      await handle.close();
    }
    return this.inspectPrivateDirectory(directory, requirePrivate);
  }

  // 【補足】base ディレクトリと conversations ディレクトリを検査し、base の realpath が以前と同じかを確認する。
  private async inspectStateParent(): Promise<void> {
    await this.inspectPrivateDirectory(this.stableBaseDir, false);
    const canonical = await fs.realpath(this.stableBaseDir);
    if (
      this.canonicalBaseDir !== undefined &&
      this.canonicalBaseDir !== canonical
    ) {
      throw new StandaloneDeletionJournalError('compromised');
    }
    this.canonicalBaseDir = canonical;
    await this.inspectPrivateDirectory(this.stateDirectory);
  }

  // 【補足】ジャーナルディレクトリを検査して同一性を返す。まだ存在しなければ undefined（レコード無し扱い）。
  private async inspectJournalDirectory(): Promise<
    DirectoryIdentity | undefined
  > {
    try {
      await this.inspectStateParent();
      return await this.inspectPrivateDirectory(this.journalDirectory);
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw error;
    }
  }

  private async inspectPrivateDirectory(
    directory: string,
    requirePrivate = true,
  ): Promise<DirectoryIdentity> {
    // `{ bigint: true }`: the swap checks keyed off this identity must see
    // a 64-bit NTFS file id exactly — a number-backed `Stats` rounds it,
    // `hasVerifiableInode` then reports false on both sides of a comparison,
    // and a complete private replacement of the journal tree compares EQUAL
    // to the original (#11848).
    // `{ bigint: true }`: この同一性に基づく差し替えチェックは 64 ビットの NTFS ファイル ID を正確に
    // 見る必要がある — number ベースの `Stats` では丸められ、`hasVerifiableInode` が比較の両側で
    // false を報告し、ジャーナルツリーの完全な私的置換が元のものと「等しい」と判定されてしまう（#11848）。
    // 【補足】このあと: シンボリックリンク・非ディレクトリ・（POSIX で）権限 0700 以外・他ユーザー所有を拒否し、
    // 管理対象の 3 ディレクトリについては初回の同一性と比較する。一度見たディレクトリが消えたのも compromised。
    let stat: BigIntStats;
    try {
      stat = await fs.lstat(directory, { bigint: true });
    } catch (error) {
      if (isMissing(error) && this.directoryIdentities.has(directory)) {
        throw new StandaloneDeletionJournalError('compromised');
      }
      throw error;
    }
    if (
      !stat.isDirectory() ||
      stat.isSymbolicLink() ||
      (process.platform !== 'win32' &&
        ((requirePrivate && (stat.mode & 0o777n) !== 0o700n) ||
          (typeof process.getuid === 'function' &&
            stat.uid !== BigInt(process.getuid()))))
    ) {
      throw new StandaloneDeletionJournalError('compromised');
    }
    const identity = directoryIdentityOf(stat);
    if (
      directory === this.stableBaseDir ||
      directory === this.stateDirectory ||
      directory === this.journalDirectory
    ) {
      const expected = this.directoryIdentities.get(directory);
      if (expected && !sameDirectoryIdentity(identity, expected)) {
        throw new StandaloneDeletionJournalError('compromised');
      }
      this.directoryIdentities.set(directory, identity);
    }
    return identity;
  }

  private async assertDirectoryIdentity(
    directory: string,
    expected: DirectoryIdentity,
  ): Promise<void> {
    await this.inspectStateParent();
    const current = await this.inspectPrivateDirectory(directory);
    if (!sameDirectoryIdentity(current, expected)) {
      throw new StandaloneDeletionJournalError('compromised');
    }
  }

  // 【補足】レコードファイルとして許される条件: 通常ファイル、非シンボリックリンク、ハードリンク数 1
  // （別の場所からの改ざんを防ぐ）、サイズ 1〜MAX_RECORD_BYTES、POSIX では 0600 かつ自ユーザー所有。
  private assertRecordFile(stat: Awaited<ReturnType<typeof fs.lstat>>): void {
    if (
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      stat.nlink !== 1 ||
      stat.size <= 0 ||
      stat.size > MAX_RECORD_BYTES ||
      (process.platform !== 'win32' &&
        ((Number(stat.mode) & 0o777) !== 0o600 ||
          (typeof process.getuid === 'function' &&
            stat.uid !== process.getuid())))
    ) {
      throw new StandaloneDeletionJournalError('compromised');
    }
  }

  private async assertPathAbsent(filePath: string): Promise<void> {
    try {
      await fs.lstat(filePath);
    } catch (error) {
      if (isMissing(error)) return;
      throw error;
    }
    throw new StandaloneDeletionJournalError('conflict');
  }

  private async pathExists(filePath: string): Promise<boolean> {
    try {
      await fs.lstat(filePath);
      return true;
    } catch (error) {
      if (isMissing(error)) return false;
      throw error;
    }
  }

  private async unlinkIfExists(filePath: string): Promise<void> {
    try {
      await fs.unlink(filePath);
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }

  // 【補足】fsync のためにディレクトリを O_NOFOLLOW で開き、開いた実体が期待同一性と一致することを確認する。
  private async openDurableDirectory(
    directory: string,
    expected: DirectoryIdentity,
  ): Promise<DurableDirectory> {
    let handle: fs.FileHandle | undefined;
    try {
      handle = await fs.open(
        directory,
        fsConstants.O_RDONLY |
          (process.platform === 'win32' ? 0 : (fsConstants.O_NOFOLLOW ?? 0)),
      );
      const opened = await handle.stat({ bigint: true });
      const openedIdentity = directoryIdentityOf(opened);
      if (
        !opened.isDirectory() ||
        !sameDirectoryIdentity(openedIdentity, expected)
      ) {
        throw new StandaloneDeletionJournalError('compromised');
      }
      await this.assertDirectoryIdentity(directory, expected);
      return { path: directory, identity: expected, handle };
    } catch (error) {
      await handle?.close().catch(() => undefined);
      if ((error as NodeJS.ErrnoException).code === 'ELOOP') {
        throw new StandaloneDeletionJournalError('compromised');
      }
      throw error;
    }
  }

  // 【補足】開いておいたディレクトリハンドルを fsync し、前後で同一性を再確認する。
  // Windows はディレクトリ fsync が EACCES/EINVAL/EPERM で失敗しうるため、それらは無視する。
  private async syncDurableDirectory(
    directory: DurableDirectory,
  ): Promise<void> {
    const opened = await directory.handle.stat({ bigint: true });
    const openedIdentity = directoryIdentityOf(opened);
    if (
      !opened.isDirectory() ||
      !sameDirectoryIdentity(openedIdentity, directory.identity)
    ) {
      throw new StandaloneDeletionJournalError('compromised');
    }
    try {
      await directory.handle.sync();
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
    await this.assertDirectoryIdentity(directory.path, directory.identity);
  }
}
