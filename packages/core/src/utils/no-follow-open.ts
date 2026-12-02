/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: シンボリックリンクを辿らずにファイルを開く（読み取り専用）ためのヘルパー。
// セッションファイルや一時ファイル等を読む際に、攻撃者が置いたシンボリックリンク経由で
// 別のファイル（例: ~/.ssh の秘密鍵）を読まされるのを防ぐセキュリティ対策。
// 主な利用元: packages/core/src/services/sessionService.ts、services/backgroundShellRegistry.ts、
// services/usageHistoryService.ts、managed-runtime/local-managed-tool-result-store.ts 等。

/**
 * Cross-platform "open without following symlinks".
 *
 * POSIX provides `O_NOFOLLOW`: the kernel refuses to open a path whose final
 * component is a symlink (`ELOOP`). Windows has no such flag —
 * `fs.constants.O_NOFOLLOW` is `undefined` there — so flag expressions like
 * `(flags | (O_NOFOLLOW ?? 0))` silently collapse into a plain open that
 * follows symlinks (issue #8227). Callers must therefore never OR the flag
 * in themselves; they should open through this helper instead.
 *
 * When `O_NOFOLLOW` is unavailable, the helper compensates with an
 * lstat → open → fstat identity check:
 *
 *  1. `lstat` the path and refuse it when the final component is a symlink.
 *  2. Open the path.
 *  3. `fstat` the opened handle and require dev/ino to still match the
 *     `lstat` from step 1. If the path was replaced between the two calls
 *     (for example swapped for a symlink), the identities differ and the
 *     open is rejected after closing the handle again.
 *
 * Filesystems that do not expose inode numbers (`ino === 0`: FAT/exFAT,
 * some SMB shares) make step 3 vacuous, so the helper refuses the open
 * there rather than degrade to a plain open — the same fail-closed posture
 * used for unverifiable inode identities elsewhere (#8290, #9857).
 *
 * Symlink refusals and identity races are reported as errors with
 * `code: 'ELOOP'` — the same code POSIX `O_NOFOLLOW` produces — so
 * existing `ELOOP` handling in callers applies to the fallback path
 * unchanged. The inode-0 refusal, where identity was never provable in the
 * first place, carries {@link UNVERIFIABLE_IDENTITY_CODE} instead, so a
 * legitimate file on an inode-0 volume is not misclassified by
 * ELOOP-specific handling as a symlink escape.
 *
 * `node:fs` is bound through the DEFAULT import (not a namespace import)
 * so suites that spy the fs object — the way `sessionService.rename.test.ts`
 * spies `openSync`/`readSync` for its fabricated session paths — intercept
 * this helper's calls too: vitest hands namespace imports their own copy of
 * an externalized CJS module, which escapes those spies (#8227).
 *
 * 日本語
 * クロスプラットフォームな「シンボリックリンクを辿らない open」。
 *
 * POSIX には `O_NOFOLLOW` がある。パスの最後の要素がシンボリックリンクなら、カーネルが open を拒否する
 * （`ELOOP`）。Windows にはこのフラグが無く、`fs.constants.O_NOFOLLOW` が `undefined` になるため、
 * `(flags | (O_NOFOLLOW ?? 0))` のようなフラグ式は黙ってシンボリックリンクを辿る通常の open に
 * なってしまう（issue #8227）。したがって呼び出し側は自分でこのフラグを OR してはならず、
 * 必ずこのヘルパー経由で開くこと。
 *
 * `O_NOFOLLOW` が使えない場合、ヘルパーは lstat → open → fstat の同一性チェックで補う:
 *
 *  1. パスを `lstat` し、最後の要素がシンボリックリンクなら拒否する。
 *  2. パスを開く。
 *  3. 開いたハンドルを `fstat` し、dev/ino が手順 1 の `lstat` と一致することを要求する。
 *     2 つの呼び出しの間にパスが差し替えられた場合（例: シンボリックリンクにすり替えられた）、
 *     同一性が異なるので、ハンドルを閉じてから open を拒否する。
 *
 * inode 番号を公開しないファイルシステム（`ino === 0`: FAT/exFAT、一部の SMB 共有）では
 * 手順 3 が無意味になるため、通常の open に格下げするのではなく open を拒否する。
 * これは他所で検証不能な inode 同一性に対して取っている、フェイルクローズ（fail-closed）の方針と同じ
 * （#8290, #9857）。
 *
 * シンボリックリンクの拒否や同一性の競合は `code: 'ELOOP'`（POSIX の `O_NOFOLLOW` が出すのと同じコード）の
 * エラーとして報告するので、呼び出し側の既存の `ELOOP` 処理がフォールバック経路にもそのまま適用される。
 * そもそも同一性を証明できない inode 0 の拒否は、代わりに {@link UNVERIFIABLE_IDENTITY_CODE} を持つ。
 * これにより、inode 0 のボリューム上の正当なファイルが、ELOOP 専用の処理でシンボリックリンク脱出と
 * 誤分類されないようにする。
 *
 * `node:fs` は名前空間 import ではなく DEFAULT import で束縛している。そのため fs オブジェクトを
 * スパイするテストスイート（`sessionService.rename.test.ts` が架空のセッションパスのために
 * `openSync`/`readSync` をスパイするように）が、このヘルパーの呼び出しも横取りできる。vitest は
 * 外部化された CJS モジュールの名前空間 import に別のコピーを渡すため、それらのスパイを逃れてしまう（#8227）。
 * 【補足】lstat と open の間に差し替えられる問題は TOCTOU（Time-of-check to time-of-use）競合と呼ばれる。
 */

import fs from 'node:fs';
import type { FileHandle } from 'node:fs/promises';

import { hasVerifiableInode } from './file-identity.js';

/**
 * Error code carried by the refusal raised when the fallback cannot even
 * attempt the identity proof — the filesystem reports inode 0 (FAT/exFAT,
 * some SMB shares), so the opened file cannot be proven identical to the
 * one the pre-open check saw.
 *
 * The refusal itself is the documented fail-closed posture (#8290, #9857).
 * What must stay distinguishable is the reason: callers with ELOOP-specific
 * handling (symlink-escape flags, "not a regular file" errors, binary-row
 * collapses) would otherwise misfire on LEGITIMATE files that merely live
 * on an inode-0 volume. Genuine symlink refusals and identity races keep
 * `code: 'ELOOP'`.
 *
 * 日本語
 * フォールバック経路が同一性の証明を試みることすらできない場合（ファイルシステムが inode 0 を報告する:
 * FAT/exFAT、一部の SMB 共有）に投げる拒否エラーのコード。開いたファイルが事前チェックで見たものと
 * 同一であることを証明できない。
 *
 * 拒否そのものは文書化されたフェイルクローズの方針（#8290, #9857）。区別できなければならないのは理由の方で、
 * ELOOP 専用の処理を持つ呼び出し側（シンボリックリンク脱出フラグ、「通常ファイルではない」エラー、
 * バイナリ行の畳み込み）が、単に inode 0 のボリュームにあるだけの「正当な」ファイルに誤反応してしまう。
 * 本物のシンボリックリンク拒否と同一性の競合は `code: 'ELOOP'` のまま。
 */
export const UNVERIFIABLE_IDENTITY_CODE = 'EUNVERIFIABLE';

/**
 * True iff `error` is the inode-unverifiable refusal described by
 * {@link UNVERIFIABLE_IDENTITY_CODE}.
 *
 * 日本語
 * `error` が {@link UNVERIFIABLE_IDENTITY_CODE} で説明される inode 検証不能による拒否である場合に限り true。
 * 【補足】catch した値は unknown 型なので、オブジェクトかどうかを確認してから code を読む。
 */
export function isUnverifiableIdentityError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as NodeJS.ErrnoException).code === UNVERIFIABLE_IDENTITY_CODE
  );
}

// 【補足】拒否用のエラーを作る。Node の fs エラーと同じく `code` プロパティを持たせ、
// 呼び出し側が error.code で分岐できるようにする。
function noFollowRejection(
  filePath: string,
  reason: string,
  code: string = 'ELOOP',
): NodeJS.ErrnoException {
  const error = new Error(
    `Refusing to open '${filePath}' without a no-follow guarantee: ${reason}`,
  ) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

/**
 * Verify that the handle opened in step (2) still refers to the file seen by
 * the pre-open `lstat` (step 1). Throws an `ELOOP`-coded error when the
 * identity changed, and an {@link UNVERIFIABLE_IDENTITY_CODE}-coded error
 * when it was never provable (inode 0).
 *
 * 日本語
 * 手順 (2) で開いたハンドルが、open 前の `lstat`（手順 1）で見たファイルをまだ指しているか検証する。
 * 同一性が変わっていれば `ELOOP` コードのエラーを、そもそも証明不能（inode 0）なら
 * {@link UNVERIFIABLE_IDENTITY_CODE} コードのエラーを投げる。
 * 【補足】dev（デバイス番号）と ino（inode 番号）の組でファイルを一意に識別する。
 * number と bigint が混在しうるため BigInt に揃えて比較している。
 */
function assertSameIdentity(
  filePath: string,
  before: { dev: number | bigint; ino: number | bigint },
  after: { dev: number | bigint; ino: number | bigint },
): void {
  if (!hasVerifiableInode(before.ino)) {
    throw noFollowRejection(
      filePath,
      'the filesystem reports inode 0, so the opened file cannot be ' +
        'proven identical to the one that was checked',
      UNVERIFIABLE_IDENTITY_CODE,
    );
  }
  if (
    BigInt(before.dev) !== BigInt(after.dev) ||
    BigInt(before.ino) !== BigInt(after.ino)
  ) {
    throw noFollowRejection(
      filePath,
      'the file identity changed between the pre-open check and the open ' +
        '(possible symlink race)',
    );
  }
}

/**
 * The platform's O_NOFOLLOW flag, or `undefined` when the runtime does not
 * expose it (Windows) — the caller then takes the compensating path.
 *
 * 日本語
 * プラットフォームの O_NOFOLLOW フラグ。ランタイムが公開していない場合（Windows）は `undefined` で、
 * 呼び出し側は補償経路（lstat → open → fstat）を取る。
 */
function getNoFollowFlag(): number | undefined {
  return fs.constants?.O_NOFOLLOW;
}

/**
 * Synchronous variant of {@link openNoFollow}. Returns a raw fd; the caller
 * owns closing it.
 *
 * 日本語
 * {@link openNoFollow} の同期版。生のファイルディスクリプタ（fd）を返す。閉じるのは呼び出し側の責任。
 */
export function openSyncNoFollow(filePath: string): number {
  // Optional chain so strict vitest mocks of node:fs that omit `constants`
  // degrade to plain O_RDONLY (= 0) instead of throwing at call time.
  // オプショナルチェーンにより、`constants` を省いた厳格な node:fs の vitest モックでも
  // 呼び出し時に例外を投げず、通常の O_RDONLY（= 0）に格下げされる。
  const baseFlags = fs.constants?.O_RDONLY ?? 0;
  const noFollowFlag = getNoFollowFlag();
  // 【補足】POSIX: カーネルに任せる（最後の要素がシンボリックリンクなら ELOOP で失敗する）。
  if (typeof noFollowFlag === 'number') {
    return fs.openSync(filePath, baseFlags | noFollowFlag);
  }

  // 【補足】ここから Windows 等の補償経路（手順 1〜3）。

  const before = fs.lstatSync(filePath, { bigint: true });
  if (before.isSymbolicLink()) {
    throw noFollowRejection(filePath, 'the path is a symlink');
  }
  const fd = fs.openSync(filePath, baseFlags);
  try {
    assertSameIdentity(filePath, before, fs.fstatSync(fd, { bigint: true }));
  } catch (error) {
    try {
      fs.closeSync(fd);
    } catch {
      // The rejection below is the primary error; closing is best-effort.
      // 下で投げ直す拒否エラーが主たるエラーで、クローズはベストエフォート。
    }
    throw error;
  }
  return fd;
}

/**
 * Open `filePath` for reading without following a symlink in the final path
 * component.
 *
 * On platforms with `O_NOFOLLOW` the guarantee is enforced by the kernel at
 * open time. Elsewhere an lstat → open → fstat identity check compensates
 * (see the module docs). Symlink refusals and identity races carry
 * `code: 'ELOOP'`; an unverifiable identity carries
 * {@link UNVERIFIABLE_IDENTITY_CODE}. The caller owns closing the returned
 * handle.
 *
 * `nonBlocking` adds `O_NONBLOCK` where available so callers can check the
 * opened handle's type before reading. The helper always opens read-only.
 *
 * 日本語
 * `filePath` を、パスの最後の要素のシンボリックリンクを辿らずに読み取り用に開く。
 *
 * `O_NOFOLLOW` のあるプラットフォームでは open 時にカーネルが保証を強制する。それ以外では
 * lstat → open → fstat の同一性チェックで補う（モジュールの説明を参照）。シンボリックリンクの拒否と
 * 同一性の競合は `code: 'ELOOP'`、同一性の検証不能は {@link UNVERIFIABLE_IDENTITY_CODE} を持つ。
 * 返されたハンドルを閉じるのは呼び出し側の責任。
 *
 * `nonBlocking` は利用可能な環境で `O_NONBLOCK` を付け、呼び出し側が読み取り前に開いたハンドルの種類を
 * 確認できるようにする。このヘルパーは常に読み取り専用で開く。
 * 【補足】FIFO（名前付きパイプ）等を通常の open で開くと書き手が現れるまでブロックするため、
 * 非ブロッキングで開いてから fstat で通常ファイルか確認する用途【推測】。
 */
export async function openNoFollow(
  filePath: string,
  { nonBlocking = false }: { nonBlocking?: boolean } = {},
): Promise<FileHandle> {
  // Optional chain so strict vitest mocks of node:fs that omit `constants`
  // degrade to plain O_RDONLY (= 0) instead of throwing at call time.
  // オプショナルチェーンにより、`constants` を省いた厳格な node:fs の vitest モックでも
  // 呼び出し時に例外を投げず、通常の O_RDONLY（= 0）に格下げされる。
  const baseFlags =
    (fs.constants?.O_RDONLY ?? 0) |
    (nonBlocking ? (fs.constants?.O_NONBLOCK ?? 0) : 0);
  const noFollowFlag = getNoFollowFlag();
  if (typeof noFollowFlag === 'number') {
    return fs.promises.open(filePath, baseFlags | noFollowFlag);
  }

  const before = await fs.promises.lstat(filePath, { bigint: true });
  if (before.isSymbolicLink()) {
    throw noFollowRejection(filePath, 'the path is a symlink');
  }
  const handle = await fs.promises.open(filePath, baseFlags);
  try {
    assertSameIdentity(filePath, before, await handle.stat({ bigint: true }));
  } catch (error) {
    await handle.close().catch(() => {
      // The rejection below is the primary error; closing is best-effort.
      // 下で投げ直す拒否エラーが主たるエラーで、クローズはベストエフォート。
    });
    throw error;
  }
  return handle;
}
