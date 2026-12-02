/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import type { Stats } from 'node:fs';
import { lstat, mkdir, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

/**
 * True iff `ino` can be used as proof of file identity.
 *
 * FAT/exFAT and some SMB-style filesystems report `Stats.ino === 0`, while
 * Windows can expose file IDs that exceed JavaScript's safe integer range.
 * Neither value can be compared as an exact identity proof by a
 * number-backed `Stats`. A stat taken with `{ bigint: true }` reports the
 * 64-bit id exactly, so there the safe-integer half of this rule is wrong
 * and only `ino === 0` stays unverifiable — see the two bigint
 * restatements in the ledger below.
 *
 * This predicate is the shared verifiability semantics for the
 * conversation-identity check that imports it
 * (`acp-integration/acpAgent.ts`). Four call sites keep a deliberate local
 * restatement — edit them in lockstep with this predicate:
 *
 * - `syncStandaloneRoot` (serve/conversations/conversation-workspace.ts)
 *   inlines the predicate and the root-identity composite around the open
 *   file handle it re-validates before and after `sync`;
 * - `hasExpectedManagedDirectoryIdentity` (acp-integration/acpAgent.ts)
 *   inlines the composite because the wire expectation `{ device, inode }`
 *   carries no `inodeVerifiable` field and must keep deriving verifiability
 *   from `inode !== 0`;
 * - `isSameFile` (commands/review/lib/same-file.ts) and
 *   `directoryIdentityOf`
 *   (serve/conversations/standalone-deletion-journal.ts) restate only the
 *   NON-ZERO half, over exact `{ bigint: true }` ids. Do not re-unify these
 *   two onto the safe-integer rule above: their ids are exact, so refusing
 *   them degrades both comparators and re-opens the >2^53 NTFS fail-open
 *   tracked in #11848.
 *
 * Core's canonical predicate (packages/core/src/utils/file-identity.ts)
 * states the non-zero rule and is bigint-tolerant (`Number(ino) !== 0`).
 * Do not align THIS predicate with it: widening it here would also flip
 * `assertVerifiableTranscriptIdentity` on >2^53 Windows transcript inodes.
 * The comment block above `tryStat` in commands/review/lib/same-file.ts
 * records the full argument. The two bigint sites restate the rule instead
 * of importing core's, each for the reason recorded at its own site:
 * `standalone-deletion-journal.ts` is loaded from the serve entry and keeps
 * core out of its import graph — the bundle-closure trade-off
 * serve/managed-scratch-workspace.ts cites this docblock for — and
 * `same-file.ts` is a leaf helper that imports only node builtins.
 *
 * 日本語
 * ファイルの同一性を `ino` で証明できる場合に限り true を返す。
 * FAT、exFAT、および SMB 系ファイルシステムの一部は `Stats.ino === 0` を返す。
 * Windows ではファイル ID が JavaScript の安全な整数範囲を超える場合がある。
 * どちらも number 型の `Stats` では、同一性を厳密に証明するために使えない。
 * 一方、`{ bigint: true }` で stat を取れば 64 ビット ID を正確に取得できる。
 * その場合は安全な整数の条件は適用せず、`ino === 0` だけが検証不能になる。
 * 下に挙げる 2 つの bigint の実装を参照。
 * この述語が、インポート元である会話ディレクトリの同一性チェック
 * （`acp-integration/acpAgent.ts`）の検証可否を定める。
 * 下記 4 箇所では意図的に条件をインラインで実装している。この述語を変更するときは、そちらもそろえる。
 * - `syncStandaloneRoot`（serve/conversations/conversation-workspace.ts）は、開いたファイルハンドルを
 *   `sync` の前後で再検証するため、述語とルートの同一性を判定する複合条件をインラインで持つ。
 * - `hasExpectedManagedDirectoryIdentity`（acp-integration/acpAgent.ts）は、通信で受け取る
 *   `{ device, inode }` に `inodeVerifiable` がなく、`inode !== 0` で検証可否を判断する必要があるため、
 *   複合条件をインラインで持つ。
 * - `isSameFile`（commands/review/lib/same-file.ts）と `directoryIdentityOf`
 *   （serve/conversations/standalone-deletion-journal.ts）は、`{ bigint: true }` の正確な ID に対し、
 *   0 でない条件だけをそれぞれ実装する。この 2 箇所を上の安全な整数の条件に統一してはいけない。
 *   ID は正確なので、範囲外で拒否すると両方の比較が弱まり、#11848 で追跡している
 *   2^53 を超える NTFS の ID で、検証に失敗したまま通過する問題が再発する。
 * core の標準の述語（packages/core/src/utils/file-identity.ts）は、0 でないことを判定し、
 * bigint も扱える（`Number(ino) !== 0`）。ここをその述語に合わせて条件を広げると、
 * Windows の 2^53 を超えるトランスクリプトの inode に対する `assertVerifiableTranscriptIdentity` の
 * 判定まで変わる。詳しい理由は commands/review/lib/same-file.ts の `tryStat` の上にある。
 * bigint を使う 2 箇所は、それぞれの理由から core をインポートせず条件を直接記述する。
 * `standalone-deletion-journal.ts` は serve のエントリーポイントから読み込まれるので、
 * インポートの依存関係に core を含めない。このバンドル上の判断については、
 * serve/managed-scratch-workspace.ts がこのコメントを参照する。
 * `same-file.ts` は Node.js の組み込みモジュールだけに依存する末端のヘルパー。
 */
export function hasVerifiableInode(ino: number): boolean {
  return Number.isSafeInteger(ino) && ino > 0;
}

/** The inode value to store: the input when verifiable, else 0. （保存する inode の値。検証できる場合は入力値、できない場合は 0。） */
export function normalizedInode(ino: number): number {
  return hasVerifiableInode(ino) ? ino : 0;
}

export interface ConversationRootIdentity {
  readonly configuredRoot: string;
  readonly canonicalRoot: string;
  readonly device: number;
  readonly inode: number;
  /**
   * False when the hosting filesystem does not expose inode numbers, so
   * identity cannot be proven by `dev:ino`.
   *
   * Comparisons then fall back to device, canonical path and stat shape, which
   * cannot detect a same-path replacement. That is a real reduction in
   * guarantee, but refusing to establish the root would make Conversations
   * permanently unusable on exFAT/FAT and some SMB mounts: "cannot prove
   * unchanged" is not "changed". Callers should surface this once per root.
   *
   * 日本語
   * ファイルシステムが inode 番号を公開せず、`dev:ino` による同一性の証明ができない場合は false。
   * この場合はデバイス、正規化したパス、stat の属性で比較する。同じパスへの置き換えは検出できず、
   * 保証は弱まる。一方、ルートの確立を拒否すると exFAT、FAT、および一部の SMB マウントで
   * 会話機能が常に使えなくなる。同一性を証明できないだけでは、変更があったとは判断できない。
   * 呼び出し元はルートごとに一度、この制約を知らせる。
   */
  readonly inodeVerifiable: boolean;
}

export interface ConversationDirectoryIdentity {
  readonly root: ConversationRootIdentity;
  readonly storageSessionId: string;
  readonly name: string;
  readonly canonicalPath: string;
  readonly device: number;
  readonly inode: number;
}

export type ConversationDirectoryIdentityScope = 'root' | 'child';

export type ConversationDirectoryIdentityFailureReason =
  | 'invalid_session_id'
  | 'not_directory'
  | 'wrong_owner'
  | 'wrong_mode'
  | 'io_error'
  | 'identity_changed'
  | 'canonical_path_changed'
  | 'not_direct_child'
  | 'unexpected_identity'
  | 'not_empty';

export class ConversationDirectoryIdentityError extends Error {
  override readonly name = 'ConversationDirectoryIdentityError';

  constructor(
    readonly scope: ConversationDirectoryIdentityScope,
    readonly reason: ConversationDirectoryIdentityFailureReason,
    cause?: unknown,
  ) {
    // Passing the options bag through to Error keeps `cause` a non-enumerable
    // own property that exists only when one was provided; a class field
    // declaration would define an enumerable `cause: undefined` on every
    // instance instead.
    //
    // 日本語
    // オプションをまとめて Error に渡すと、指定された場合だけ `cause` が
    // 列挙不可の自身のプロパティになる。一方、クラスフィールドとして宣言すると
    // 全インスタンスに列挙可能な `cause: undefined` が
    // 定義される。
    super(
      `Conversation ${scope} identity validation failed: ${reason}`,
      cause !== undefined ? { cause } : undefined,
    );
  }
}

function throwIdentityIoError(
  scope: ConversationDirectoryIdentityScope,
  cause: unknown,
): never {
  throw new ConversationDirectoryIdentityError(scope, 'io_error', cause);
}

export const isSameConversationPath = (left: string, right: string): boolean =>
  process.platform === 'win32'
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;

export function getConversationDirectoryName(storageSessionId: string): string {
  if (storageSessionId.length === 0 || storageSessionId.length > 256) {
    throw new ConversationDirectoryIdentityError('child', 'invalid_session_id');
  }
  return `conversation-${createHash('sha256')
    .update(storageSessionId)
    .digest('hex')}`;
}

export function getConversationStagedDirectoryName(
  storageSessionId: string,
): string {
  return `${getConversationDirectoryName(storageSessionId)}.deleting`;
}

function validateDirectoryStats(
  stats: Stats,
  scope: ConversationDirectoryIdentityScope,
): void {
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new ConversationDirectoryIdentityError(scope, 'not_directory');
  }
  if (
    process.platform !== 'win32' &&
    typeof process.getuid === 'function' &&
    stats.uid !== process.getuid()
  ) {
    throw new ConversationDirectoryIdentityError(scope, 'wrong_owner');
  }
  if (process.platform !== 'win32' && (stats.mode & 0o077) !== 0) {
    throw new ConversationDirectoryIdentityError(scope, 'wrong_mode');
  }
}

function hasRootIdentity(
  stats: Stats,
  root: ConversationRootIdentity,
): boolean {
  const inodeVerifiable = hasVerifiableInode(stats.ino);
  return (
    stats.dev === root.device &&
    inodeVerifiable === root.inodeVerifiable &&
    (!inodeVerifiable || stats.ino === root.inode)
  );
}

/**
 * True iff `before` and `after` may be treated as the same directory.
 *
 * These comparisons are the anti-swap checks around `realpath`. Where inodes
 * are available they must match; where the filesystem reports none, there is
 * nothing to compare and reporting a change would be a false positive that
 * blocks the feature outright, so only the device is required.
 *
 * Also the anti-swap comparator for ACP managed relocation: acpAgent.ts
 * imports it directly rather than restating it.
 *
 * 日本語
 * `before` と `after` を同じディレクトリとして扱える場合に限り true を返す。
 * これらの比較は `realpath` の前後でディレクトリの差し替えを検出する。
 * inode を得られる場合は一致する必要がある。ファイルシステムが inode を報告しなければ、
 * 比較できず、変更と報告すると誤検出で機能が使えなくなるため、デバイスの一致だけを求める。
 * ACP が管理対象ディレクトリを移動するときの差し替え検出にも使う。
 * acpAgent.ts は条件を再実装せず、直接インポートする。
 */
export function isSameDirectoryIdentity(before: Stats, after: Stats): boolean {
  const beforeVerifiable = hasVerifiableInode(before.ino);
  const afterVerifiable = hasVerifiableInode(after.ino);
  return (
    before.dev === after.dev &&
    beforeVerifiable === afterVerifiable &&
    (!beforeVerifiable || before.ino === after.ino)
  );
}

function hasExpectedDirectoryIdentity(
  identity: ConversationDirectoryIdentity,
  expected: ConversationDirectoryIdentity,
): boolean {
  const identityInodeVerifiable = hasVerifiableInode(identity.inode);
  const expectedInodeVerifiable = hasVerifiableInode(expected.inode);
  return (
    identity.storageSessionId === expected.storageSessionId &&
    identity.name === expected.name &&
    isSameConversationPath(identity.canonicalPath, expected.canonicalPath) &&
    identity.device === expected.device &&
    identityInodeVerifiable === expectedInodeVerifiable &&
    (!identityInodeVerifiable || identity.inode === expected.inode) &&
    isSameConversationPath(
      identity.root.configuredRoot,
      expected.root.configuredRoot,
    ) &&
    isSameConversationPath(
      identity.root.canonicalRoot,
      expected.root.canonicalRoot,
    ) &&
    identity.root.device === expected.root.device &&
    identity.root.inodeVerifiable === expected.root.inodeVerifiable &&
    (!identity.root.inodeVerifiable ||
      identity.root.inode === expected.root.inode)
  );
}

export async function createConversationRootIdentity(
  configuredRoot: string,
): Promise<ConversationRootIdentity> {
  try {
    await mkdir(configuredRoot, { recursive: true, mode: 0o700 });
  } catch (error) {
    let existing: Stats;
    try {
      existing = await lstat(configuredRoot);
    } catch {
      throwIdentityIoError('root', error);
    }
    validateDirectoryStats(existing, 'root');
    throwIdentityIoError('root', error);
  }

  let before: Stats;
  try {
    before = await lstat(configuredRoot);
  } catch (error) {
    throwIdentityIoError('root', error);
  }
  validateDirectoryStats(before, 'root');

  let canonicalRoot: string;
  let after: Stats;
  try {
    canonicalRoot = await realpath(configuredRoot);
    after = await lstat(canonicalRoot);
  } catch (error) {
    throwIdentityIoError('root', error);
  }
  validateDirectoryStats(after, 'root');
  if (!isSameDirectoryIdentity(before, after)) {
    throw new ConversationDirectoryIdentityError('root', 'identity_changed');
  }
  return {
    configuredRoot,
    canonicalRoot,
    device: after.dev,
    inode: normalizedInode(after.ino),
    inodeVerifiable: hasVerifiableInode(after.ino),
  };
}

export async function revalidateConversationRootIdentity(
  root: ConversationRootIdentity,
): Promise<ConversationRootIdentity> {
  let configuredStats: Stats;
  try {
    configuredStats = await lstat(root.configuredRoot);
  } catch (error) {
    throwIdentityIoError('root', error);
  }
  validateDirectoryStats(configuredStats, 'root');
  if (!hasRootIdentity(configuredStats, root)) {
    throw new ConversationDirectoryIdentityError('root', 'identity_changed');
  }

  let canonical: string;
  try {
    canonical = await realpath(root.configuredRoot);
  } catch (error) {
    throwIdentityIoError('root', error);
  }
  if (!isSameConversationPath(canonical, root.canonicalRoot)) {
    throw new ConversationDirectoryIdentityError(
      'root',
      'canonical_path_changed',
    );
  }

  let canonicalStats: Stats;
  try {
    canonicalStats = await lstat(root.canonicalRoot);
  } catch (error) {
    throwIdentityIoError('root', error);
  }
  validateDirectoryStats(canonicalStats, 'root');
  if (!hasRootIdentity(canonicalStats, root)) {
    throw new ConversationDirectoryIdentityError('root', 'identity_changed');
  }
  return root;
}

export async function assertExactConversationRootIdentity(
  root: ConversationRootIdentity,
  candidate: string,
): Promise<ConversationRootIdentity> {
  await revalidateConversationRootIdentity(root);
  const resolvedCandidate = resolve(candidate);
  if (
    !isSameConversationPath(resolvedCandidate, root.configuredRoot) &&
    !isSameConversationPath(resolvedCandidate, root.canonicalRoot)
  ) {
    throw new ConversationDirectoryIdentityError('root', 'unexpected_identity');
  }

  let stats: Stats;
  let canonical: string;
  try {
    stats = await lstat(resolvedCandidate);
    validateDirectoryStats(stats, 'root');
    canonical = await realpath(resolvedCandidate);
  } catch (error) {
    if (error instanceof ConversationDirectoryIdentityError) throw error;
    throwIdentityIoError('root', error);
  }
  if (
    !isSameConversationPath(canonical, root.canonicalRoot) ||
    !hasRootIdentity(stats, root)
  ) {
    throw new ConversationDirectoryIdentityError('root', 'unexpected_identity');
  }
  return root;
}

async function inspectConversationNamedDirectoryIdentity(
  root: ConversationRootIdentity,
  storageSessionId: string,
  name: string,
  expected?: ConversationDirectoryIdentity,
): Promise<ConversationDirectoryIdentity | undefined> {
  await revalidateConversationRootIdentity(root);
  const candidate = join(root.canonicalRoot, name);
  let before: Stats;
  try {
    before = await lstat(candidate);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throwIdentityIoError('child', error);
  }
  validateDirectoryStats(before, 'child');

  let canonical: string;
  let after: Stats;
  try {
    canonical = await realpath(candidate);
    after = await lstat(canonical);
  } catch (error) {
    // A child deleted between the lstat and the realpath is "already gone" —
    // the same verdict as the initial-lstat ENOENT — not an identity change.
    //
    // 日本語
    // lstat と realpath の間に子が削除された場合は、すでに存在しないと扱う。
    // 最初の lstat が ENOENT を返す場合と同じで、同一性が変わったとは判定しない。
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throwIdentityIoError('child', error);
  }
  validateDirectoryStats(after, 'child');
  const child = relative(root.canonicalRoot, canonical);
  if (
    child !== name ||
    child.includes(sep) ||
    child.startsWith('..') ||
    isAbsolute(child)
  ) {
    throw new ConversationDirectoryIdentityError('child', 'not_direct_child');
  }
  if (!isSameDirectoryIdentity(before, after)) {
    throw new ConversationDirectoryIdentityError('child', 'identity_changed');
  }
  await revalidateConversationRootIdentity(root);
  const identity: ConversationDirectoryIdentity = {
    root,
    storageSessionId,
    name,
    canonicalPath: canonical,
    device: after.dev,
    inode: normalizedInode(after.ino),
  };
  if (expected && !hasExpectedDirectoryIdentity(identity, expected)) {
    throw new ConversationDirectoryIdentityError(
      'child',
      'unexpected_identity',
    );
  }
  return identity;
}

export async function inspectConversationDirectoryIdentity(
  root: ConversationRootIdentity,
  storageSessionId: string,
  expected?: ConversationDirectoryIdentity,
): Promise<ConversationDirectoryIdentity | undefined> {
  return inspectConversationNamedDirectoryIdentity(
    root,
    storageSessionId,
    getConversationDirectoryName(storageSessionId),
    expected,
  );
}

export async function inspectConversationStagedDirectoryIdentity(
  root: ConversationRootIdentity,
  storageSessionId: string,
): Promise<ConversationDirectoryIdentity | undefined> {
  return inspectConversationNamedDirectoryIdentity(
    root,
    storageSessionId,
    getConversationStagedDirectoryName(storageSessionId),
  );
}

export function isSameConversationDirectoryObject(
  identity: ConversationDirectoryIdentity,
  expected: ConversationDirectoryIdentity,
): boolean {
  const identityInodeVerifiable = hasVerifiableInode(identity.inode);
  const expectedInodeVerifiable = hasVerifiableInode(expected.inode);
  return (
    identity.storageSessionId === expected.storageSessionId &&
    identity.device === expected.device &&
    identityInodeVerifiable === expectedInodeVerifiable &&
    (!identityInodeVerifiable || identity.inode === expected.inode) &&
    isSameConversationPath(
      identity.root.canonicalRoot,
      expected.root.canonicalRoot,
    ) &&
    identity.root.device === expected.root.device &&
    identity.root.inodeVerifiable === expected.root.inodeVerifiable &&
    (!identity.root.inodeVerifiable ||
      identity.root.inode === expected.root.inode)
  );
}

export async function materializeConversationDirectoryIdentity(
  root: ConversationRootIdentity,
  storageSessionId: string,
): Promise<{ identity: ConversationDirectoryIdentity; created: boolean }> {
  await revalidateConversationRootIdentity(root);
  const name = getConversationDirectoryName(storageSessionId);
  const candidate = join(root.canonicalRoot, name);
  let created = false;
  try {
    await mkdir(candidate, { mode: 0o700 });
    created = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
      throwIdentityIoError('child', error);
    }
  }
  const identity = await inspectConversationDirectoryIdentity(
    root,
    storageSessionId,
  );
  if (!identity) {
    throw new ConversationDirectoryIdentityError('child', 'identity_changed');
  }
  return { identity, created };
}
