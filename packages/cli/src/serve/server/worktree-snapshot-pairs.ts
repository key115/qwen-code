/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import {
  readWorktreeSnapshotMeta,
  selectWorktreeSnapshot,
} from '@qwen-code/qwen-code-core/services/worktree-snapshot-service.js';
import { GitWorktreeService } from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import { readWorktreeSessionStrict } from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import type {
  SessionService,
  SessionArchiveState,
} from '@qwen-code/qwen-code-core';
import { canonicalPathForTesting } from './worktree-orphan-cleanup.js';
import { reconcileUnrecordedRemovedWorktree } from './worktree-snapshot-binding.js';

// 【補足】このファイルの役割: worktree スナップショットの「組（pair）」= アーカイブ本体
// `<sessionId>.<...>.worktree-snapshot.tar.gz` とメタ情報 `<...>.worktree-snapshot.json` を、
// セッションのアーカイブ/アーカイブ解除に合わせて active ⇔ archived のディレクトリ間で移動する。
// 移動は 2 段階（two-phase）: Phase 1 で移動先にハードリンク（fs.link）を作り、Phase 2 で移動元を
// unlink する。こうすると途中でクラッシュしても組が両ディレクトリに分断されない
// （同じ inode を指すハードリンクの「双子（twin）」が一時的に両側に存在し、nlink === 2 になる）。
// 主な呼び出し元:
// - moveWorktreeSnapshotsWithSession: packages/cli/src/serve/server/session-archive.ts
// - finishInterruptedSnapshotMove: packages/cli/src/serve/server/session-worktree-restore.ts
// - canConvergeInterruptedSnapshotMove: packages/cli/src/serve/server/session-list.ts（一覧のプレビュー）
// 【補足】ファイル同一性の確認には lstat の `{ bigint: true }` で得る dev（デバイス番号）と
// ino（inode 番号）を使う。bigint にするのは、大きな inode 番号を number（倍精度浮動小数）で
// 表すと精度が落ちるため。`2n` / `1n` は BigInt リテラル。

// 【補足】反対側のアーカイブ状態を返す（active → archived、archived → active）。

function otherState(state: SessionArchiveState): SessionArchiveState {
  return state === 'active' ? 'archived' : 'active';
}

// 【補足】作成したハードリンク 1 本の記録。source = 移動元パス、target = 移動先パス、
// dev/ino = リンクした時点のファイル同一性（ロールバック時に「別のファイルにすり替わっていないか」を確認する）。
interface SnapshotLink {
  source: string;
  target: string;
  dev: bigint;
  ino: bigint;
}

// 【補足】Phase 1 で作ったハードリンクを取り消す。戻り値はロールバック中に発生したエラーの配列
// （空ならロールバック成功）。例外を投げずに集めるのは、呼び出し元が元のエラーと合わせて
// AggregateError にまとめるため。toReversed() は作成と逆順に処理する（元配列を変更しない ES2023 のメソッド）。
async function rollbackSnapshotLinks(
  links: SnapshotLink[],
): Promise<unknown[]> {
  const errors: unknown[] = [];
  // Pass 1: restore every missing source alias before unlinking any
  // destination twin. If any source cannot be restored, stop before touching
  // destination entries so the destination retains both members and remaining
  // twins stay at nlink === 2 for finishInterruptedSnapshotMove to converge.
  //
  // 日本語
  // パス 1: 移動先の双子を unlink する前に、欠けている移動元の別名（alias）をすべて復元する。
  // どれか 1 つでも移動元を復元できなければ、移動先のエントリに触れる前に止める。そうすれば
  // 移動先には組の両方が残り、残りの双子は nlink === 2 のままになるので、
  // finishInterruptedSnapshotMove が後で収束（converge）させられる。
  for (const link of links.toReversed()) {
    try {
      let source: { dev: bigint; ino: bigint } | undefined;
      try {
        source = await fs.lstat(link.source, { bigint: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      if (source !== undefined) {
        if (source.dev !== link.dev || source.ino !== link.ino) {
          throw new Error(
            `Refusing to roll back a replaced snapshot source: ${link.source}`,
          );
        }
        continue;
      }
      const target = await fs.lstat(link.target, { bigint: true });
      if (target.dev !== link.dev || target.ino !== link.ino) {
        throw new Error(
          `Refusing to roll back a replaced snapshot link: ${link.target}`,
        );
      }
      // Restore the source alias before dropping the only other known
      // alias. link() also refuses a concurrently created source path.
      // 既知の唯一の別名を消す前に、移動元の別名を復元する。link() は、並行して作られた移動元パスがあれば（EEXIST で）拒否もする。
      await fs.link(link.target, link.source);
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length > 0) {
    return errors;
  }
  // Pass 2: every source alias is verified intact; now drop destination twins.
  // パス 2: すべての移動元の別名が無傷であることを確認済み。ここで移動先の双子を削除する。
  for (const link of links.toReversed()) {
    try {
      const target = await fs.lstat(link.target, { bigint: true });
      if (target.dev !== link.dev || target.ino !== link.ino) {
        throw new Error(
          `Refusing to roll back a replaced snapshot link: ${link.target}`,
        );
      }
      const source = await fs.lstat(link.source, { bigint: true });
      if (source.dev !== link.dev || source.ino !== link.ino) {
        throw new Error(
          `Refusing to roll back a replaced snapshot source: ${link.source}`,
        );
      }
      await fs.unlink(link.target);
    } catch (error) {
      errors.push(error);
    }
  }
  return errors;
}

// 【補足】lstat（シンボリックリンクを辿らない stat）を行い、存在しなければ null を返す。それ以外のエラーは再送出。
// 戻り値型の `import('node:fs').BigIntStats` は、import 文を書かずに型だけを参照するインポート型（import type expression）。
async function statOrNull(
  filePath: string,
): Promise<import('node:fs').BigIntStats | null> {
  try {
    return await fs.lstat(filePath, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

// 【補足】中断された移動における組の各メンバー（tar.gz / json）の状態:
// - linked: 移動元と移動先が同じ inode の双子（nlink === 2）。Phase 1 完了・Phase 2 未完了。
// - sourceOnly: 移動元だけに存在（nlink === 1）。まだリンクされていない。
// - destOnly: 移動先だけに存在（nlink === 1）。移動済み。
interface InterruptedMemberState {
  source: string;
  target: string;
  kind: 'linked' | 'sourceOnly' | 'destOnly';
}

// 【補足】git のコミット ID（SHA-1 の 40 桁、または SHA-256 の 64 桁の小文字 16 進）の形式チェック用。
const COMMIT_OID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const MAX_SNAPSHOT_META_BYTES = 64 * 1024;

// 【補足】移動元/移動先ディレクトリにある組の状態を分類し、安全に収束できる形なら状態配列
// （[アーカイブ本体, メタ] の順）を返す。安全でない・該当なしなら null。
// 安全条件: archiveKey にパス区切りや `..` が無く sessionId で始まる、両ディレクトリが実ディレクトリ
// （シンボリックリンクでない）で別物、各メンバーが linked/sourceOnly/destOnly のいずれか、かつ
// 少なくとも 1 つが linked（= 中断された移動の痕跡がある）。他所へのハードリンク（nlink が想定外）があれば null。
async function classifyInterruptedSnapshotMove(
  sourceDirectory: string,
  destinationDirectory: string,
  sessionId: string,
  archiveKey: string,
): Promise<InterruptedMemberState[] | null> {
  if (
    archiveKey.includes('/') ||
    archiveKey.includes('\\') ||
    archiveKey.includes('..') ||
    !archiveKey.startsWith(`${sessionId}.`) ||
    !archiveKey.endsWith('.worktree-snapshot.tar.gz')
  ) {
    return null;
  }
  const [srcDirLstat, dstDirLstat] = await Promise.all([
    statOrNull(sourceDirectory),
    statOrNull(destinationDirectory),
  ]);
  // Never follow a directory-level symlink at either endpoint (matches
  // selectWorktreeSnapshot's directory boundary), and skip if both paths
  // resolve to the same physical directory.
  //
  // 日本語
  // どちらの端点でもディレクトリ単位のシンボリックリンクは決して辿らない（selectWorktreeSnapshot の
  // ディレクトリ境界と同じ扱い）。また両パスが同じ物理ディレクトリに解決される場合はスキップする。
  if (
    !srcDirLstat?.isDirectory() ||
    !dstDirLstat?.isDirectory() ||
    (srcDirLstat.dev === dstDirLstat.dev && srcDirLstat.ino === dstDirLstat.ino)
  ) {
    return null;
  }
  const metaName = `${archiveKey.slice(0, -'.tar.gz'.length)}.json`;
  const members = [archiveKey, metaName].map((name) => ({
    source: path.join(sourceDirectory, name),
    target: path.join(destinationDirectory, name),
  }));
  const states: InterruptedMemberState[] = [];
  for (const member of members) {
    const src = await statOrNull(member.source);
    const dst = await statOrNull(member.target);
    if (
      src?.isFile() &&
      dst?.isFile() &&
      src.dev === dst.dev &&
      src.ino === dst.ino &&
      src.nlink === 2n
    ) {
      states.push({ ...member, kind: 'linked' });
    } else if (src?.isFile() && dst === null && src.nlink === 1n) {
      states.push({ ...member, kind: 'sourceOnly' });
    } else if (src === null && dst?.isFile() && dst.nlink === 1n) {
      states.push({ ...member, kind: 'destOnly' });
    } else {
      return null;
    }
  }
  if (!states.some((entry) => entry.kind === 'linked')) {
    return null;
  }
  return states;
}

/**
 * Read-only probe used by session list preview: returns true when an
 * interrupted two-phase move between `sourceDirectory` and
 * `destinationDirectory` can be safely converged by
 * `finishInterruptedSnapshotMove` and its metadata matches the owning session.
 *
 * 日本語
 * セッション一覧のプレビューが使う読み取り専用の判定: `sourceDirectory` と `destinationDirectory` の間で
 * 中断された 2 段階移動を `finishInterruptedSnapshotMove` で安全に収束でき、かつそのメタ情報が
 * 所有セッションと一致する場合に true を返す。
 */
// 【補足】ファイルを一切変更しない（一覧表示で「リストア可能」と表示してよいかの判断にだけ使う）。
// メタファイルはサイズ上限（64KiB）を確認してから読み、sessionId/slug/コミット ID の形式を検証する。
export async function canConvergeInterruptedSnapshotMove(
  sourceDirectory: string,
  destinationDirectory: string,
  sessionId: string,
  slug: string,
  archiveKey: string,
): Promise<boolean> {
  const states = await classifyInterruptedSnapshotMove(
    sourceDirectory,
    destinationDirectory,
    sessionId,
    archiveKey,
  );
  if (!states || states.length !== 2) return false;
  const metaEntry = states[1]!;
  const metaPath =
    metaEntry.kind === 'destOnly' ? metaEntry.target : metaEntry.source;
  const metaStat = await statOrNull(metaPath);
  if (!metaStat?.isFile() || metaStat.size > BigInt(MAX_SNAPSHOT_META_BYTES)) {
    return false;
  }
  try {
    const meta = await readWorktreeSnapshotMeta(metaPath);
    return (
      meta.sessionId === sessionId &&
      meta.slug === slug &&
      COMMIT_OID_PATTERN.test(meta.baseCommit) &&
      COMMIT_OID_PATTERN.test(meta.headCommit)
    );
  } catch {
    return false;
  }
}

/**
 * Completes an interrupted two-phase snapshot move left behind by a crash
 * between Phase 1 `fs.link` and Phase 2 `fs.unlink`. Only acts when at least
 * one pair member is an exact same-inode twin (`nlink === 2n`) across source
 * and destination and the other member is either also a twin, unmoved
 * (`nlink === 1n` in source only), or already moved (`nlink === 1n` in
 * destination only). Any foreign hardlink or conflicting destination file is
 * left untouched so downstream validation fails closed.
 *
 * 日本語
 * Phase 1 の `fs.link` と Phase 2 の `fs.unlink` の間でのクラッシュにより残された、中断された 2 段階の
 * スナップショット移動を完了させる。動作するのは、組のメンバーの少なくとも 1 つが移動元と移動先に
 * またがる完全に同じ inode の双子（`nlink === 2n`）であり、もう一方のメンバーも双子であるか、
 * 未移動（移動元にだけあり `nlink === 1n`）か、移動済み（移動先にだけあり `nlink === 1n`）である場合だけ。
 * 他所へのハードリンクや競合する移動先ファイルがある場合は手を付けず、後段の検証がフェイルクローズする。
 */
// 【補足】手順: (1) sourceOnly のメンバーを移動先へリンクする（Phase 1 の残り）→ (2) destOnly 以外の
// 移動元を unlink する（Phase 2）。(1) の途中で失敗した場合だけ、作ったリンクをロールバックする。
export async function finishInterruptedSnapshotMove(
  sourceDirectory: string,
  destinationDirectory: string,
  sessionId: string,
  archiveKey: string,
): Promise<void> {
  const states = await classifyInterruptedSnapshotMove(
    sourceDirectory,
    destinationDirectory,
    sessionId,
    archiveKey,
  );
  if (!states) {
    return;
  }
  const createdLinks: SnapshotLink[] = [];
  let phase1Complete = false;
  try {
    for (const entry of states) {
      if (entry.kind !== 'sourceOnly') continue;
      const sourceIdentity = await fs.lstat(entry.source, { bigint: true });
      if (!sourceIdentity.isFile() || sourceIdentity.nlink !== 1n) {
        throw new Error(`Snapshot source changed during move: ${entry.source}`);
      }
      await fs.link(entry.source, entry.target);
      const link: SnapshotLink = {
        source: entry.source,
        target: entry.target,
        dev: sourceIdentity.dev,
        ino: sourceIdentity.ino,
      };
      createdLinks.push(link);
      const targetIdentity = await fs.lstat(entry.target, { bigint: true });
      // 【補足】lstat(source) と link() の間に移動元がすり替わった場合、target は新しい inode の双子になる。
      // その場合はロールバックで自分が作った target を安全に消せるよう、記録する inode を更新してから失敗させる
      // （moveWorktreeSnapshotsWithSession 内の同じ処理の英語コメントを参照）。
      if (targetIdentity.dev !== link.dev || targetIdentity.ino !== link.ino) {
        const currentSource = await statOrNull(entry.source);
        if (
          currentSource?.isFile() &&
          currentSource.dev === targetIdentity.dev &&
          currentSource.ino === targetIdentity.ino &&
          targetIdentity.nlink === 2n
        ) {
          link.dev = targetIdentity.dev;
          link.ino = targetIdentity.ino;
        }
        throw new Error(`Snapshot source changed during move: ${entry.source}`);
      }
    }
    // Every pair member now exists in destinationDirectory. Do not roll back
    // createdLinks once source unlinks begin, otherwise a second-member unlink
    // error would unlink the new destination twin without restoring the already
    // unlinked first source member and permanently split the pair.
    //
    // 日本語
    // これで組のすべてのメンバーが destinationDirectory に存在する。移動元の unlink を始めた後は
    // createdLinks をロールバックしてはならない。さもないと、2 つ目のメンバーの unlink エラーで、
    // 既に unlink 済みの 1 つ目の移動元を復元しないまま新しい移動先の双子を unlink してしまい、
    // 組を永久に分断してしまう。
    phase1Complete = true;
    for (const entry of states) {
      if (entry.kind === 'destOnly') continue;
      await fs.unlink(entry.source);
    }
  } catch (error) {
    if (phase1Complete) {
      throw error;
    }
    const rollbackErrors = await rollbackSnapshotLinks(createdLinks);
    if (rollbackErrors.length > 0) {
      // 【補足】AggregateError は複数のエラーをまとめて 1 つの例外として投げる標準クラス。
      throw new AggregateError(
        [error, ...rollbackErrors],
        'Worktree snapshot move failed and rollback was incomplete',
      );
    }
    throw error;
  }
}

// 【補足】セッションを destination（'active' か 'archived'）へ移すときに、そのセッションが所有する
// スナップショットの組も一緒に移動する。呼び出し元: session-archive.ts（アーカイブ/アーカイブ解除処理）。
// 手順:
// 1. 移動先側のサイドカーを読み、worktreeRemoved（削除済み + archiveKey）が未記録なら
//    reconcileUnrecordedRemovedWorktree() で履歴の結び付けを試みる。
// 2. サイドカーの workspaceCwd が現在のプロジェクトルートと一致することを確認する（他ワークスペースの組は動かさない）。
// 3. 以前の中断された移動があれば finishInterruptedSnapshotMove() で収束させる。
// 4. 移動元で組を選択（無ければ移動先に既にあるか確認して終了）し、移動先に同名ファイルが無いことを確認する。
// 5. Phase 1（ハードリンク作成）→ Phase 2（移動元 unlink）→ 移動先で組を選び直して検証する。
//    途中で失敗したらロールバックする。
/** Move an owned exact pair after reconciling any eligible historical binding. （対象となる履歴上の結び付けを整合させた後、所有する完全な組を移動する） */
export async function moveWorktreeSnapshotsWithSession(
  service: SessionService,
  sessionId: string,
  destination: SessionArchiveState,
  isSessionLive?: (sessionId: string) => boolean,
  worktreeRoot?: string,
): Promise<void> {
  const destinationSidecar = service.getWorktreeSessionPathForArchiveState(
    sessionId,
    destination,
  );
  let record = await readWorktreeSessionStrict(destinationSidecar);
  // Arbitrary orphan files still carry no move authority. When the surviving
  // record lost its post-removal binding, first prove a unique exact pair on
  // either side of the same archive, then let the normal move protocol proceed.
  //
  // 日本語
  // 任意の孤児ファイルには依然として移動の権限は無い。生き残ったレコードが削除後の結び付けを失っている
  // 場合は、まず同じアーカイブのどちらか一方の側に一意の完全な組があることを証明し、その後で通常の
  // 移動プロトコルを進める。
  if (record.state !== 'valid') return;
  if (record.session.worktreeRemoved === undefined) {
    let expectedManagedRoot: string | undefined;
    try {
      expectedManagedRoot = canonicalPathForTesting(
        new GitWorktreeService(record.session.originalCwd, {
          worktreeRoot,
        }).getUserWorktreesDir(),
      );
    } catch {
      expectedManagedRoot = undefined;
    }
    if (expectedManagedRoot !== undefined) {
      await reconcileUnrecordedRemovedWorktree(
        service,
        sessionId,
        destinationSidecar,
        canonicalPathForTesting(record.session.worktreePath),
        expectedManagedRoot,
        isSessionLive,
        worktreeRoot,
      );
    }
    record = await readWorktreeSessionStrict(destinationSidecar);
    if (record.state !== 'valid') return;
  }
  const removal = record.session.worktreeRemoved;
  if (!removal) return;
  if (
    record.session.workspaceCwd === undefined ||
    canonicalPathForTesting(record.session.workspaceCwd) !==
      canonicalPathForTesting(service.getProjectRoot())
  ) {
    throw new Error(
      'Cannot verify the workspace owner of the archived snapshot',
    );
  }
  const sourceSidecar = service.getWorktreeSessionPathForArchiveState(
    sessionId,
    otherState(destination),
  );
  if (sourceSidecar === destinationSidecar) return;
  const sourceDirectory = path.dirname(sourceSidecar);
  const destinationDirectory = path.dirname(destinationSidecar);
  await finishInterruptedSnapshotMove(
    sourceDirectory,
    destinationDirectory,
    sessionId,
    removal.archiveKey,
  );
  const selected = await selectWorktreeSnapshot({
    directory: sourceDirectory,
    sessionId,
    slug: record.session.slug,
    archiveKey: removal.archiveKey,
  });
  if (!selected) {
    const alreadyMoved = await selectWorktreeSnapshot({
      directory: destinationDirectory,
      sessionId,
      slug: record.session.slug,
      archiveKey: removal.archiveKey,
    });
    if (alreadyMoved) return;
    throw new Error('The owned snapshot pair is missing');
  }
  for (const source of [selected.snapshotPath, selected.metaPath]) {
    const target = path.join(destinationDirectory, path.basename(source));
    if (
      await fs.lstat(target).then(
        () => true,
        (error: NodeJS.ErrnoException) =>
          error.code === 'ENOENT' ? false : Promise.reject(error),
      )
    ) {
      throw new Error(
        `Cannot replace an existing archived snapshot: ${target}`,
      );
    }
  }
  const existingDestDir = await statOrNull(destinationDirectory);
  if (existingDestDir !== null && !existingDestDir.isDirectory()) {
    throw new Error(
      `Snapshot directory is not a real directory: ${destinationDirectory}`,
    );
  }
  await fs.mkdir(destinationDirectory, { recursive: true });
  const links: SnapshotLink[] = [];
  try {
    // Phase 1: hardlink every pair member into the destination before removing
    // any source entry, so a mid-move failure or crash never splits the pair
    // across source and destination directories.
    //
    // 日本語
    // Phase 1: 移動元のエントリを 1 つでも消す前に、組のすべてのメンバーを移動先へハードリンクする。
    // これにより、移動途中の失敗やクラッシュで組が移動元と移動先のディレクトリに分断されることはない。
    for (const source of [selected.snapshotPath, selected.metaPath]) {
      const target = path.join(destinationDirectory, path.basename(source));
      // link() cannot overwrite a destination created after the preflight.
      // link() は事前確認の後に作られた移動先を上書きできない（EEXIST で失敗する）。
      const sourceIdentity = await fs.lstat(source, { bigint: true });
      await fs.link(source, target);
      const link = {
        source,
        target,
        dev: sourceIdentity.dev,
        ino: sourceIdentity.ino,
      };
      // Register a successful attempt before a later identity probe can fail.
      // 後続の同一性確認が失敗し得る前に、成功したリンク作成を登録しておく（ロールバック対象にするため）。
      links.push(link);
      const targetIdentity = await fs.lstat(target, { bigint: true });
      if (targetIdentity.dev !== link.dev || targetIdentity.ino !== link.ino) {
        // If `source` was replaced between `lstat(source)` and `link(source,
        // target)`, `target` is a hardlink twin of the new source inode; record
        // that inode so rollback can safely unlink our twin instead of leaving
        // the replacement poisoned at nlink === 2.
        //
        // 日本語
        // `lstat(source)` と `link(source, target)` の間に `source` がすり替えられた場合、`target` は新しい
        // 移動元 inode のハードリンクの双子になる。その inode を記録しておくことで、ロールバックは自分が作った
        // 双子を安全に unlink でき、すり替え後のファイルを nlink === 2 の汚染された状態で残さずに済む。
        const currentSource = await statOrNull(source);
        if (
          currentSource?.isFile() &&
          currentSource.dev === targetIdentity.dev &&
          currentSource.ino === targetIdentity.ino &&
          targetIdentity.nlink === 2n
        ) {
          link.dev = targetIdentity.dev;
          link.ino = targetIdentity.ino;
        }
        throw new Error(`Snapshot source changed during move: ${source}`);
      }
    }
    // Phase 2: remove source aliases only after both destination entries exist.
    // Phase 2: 移動先のエントリが両方とも存在するようになってから、移動元の別名を削除する。
    for (const link of links) {
      await fs.unlink(link.source);
    }
    const moved = await selectWorktreeSnapshot({
      directory: destinationDirectory,
      sessionId,
      slug: record.session.slug,
      archiveKey: removal.archiveKey,
    });
    const expectedTargets = new Set(
      [selected.snapshotPath, selected.metaPath].map((source) =>
        path.join(destinationDirectory, path.basename(source)),
      ),
    );
    if (
      !moved ||
      ![moved.snapshotPath, moved.metaPath].every((candidate) =>
        expectedTargets.has(candidate),
      )
    ) {
      throw new Error('The moved snapshot pair is unavailable');
    }
  } catch (error) {
    const rollbackErrors = await rollbackSnapshotLinks(links);
    if (rollbackErrors.length > 0) {
      throw new AggregateError(
        [error, ...rollbackErrors],
        'Worktree snapshot move failed and rollback was incomplete',
      );
    }
    throw error;
  }
}
