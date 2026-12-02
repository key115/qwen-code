/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as crypto from 'node:crypto';
import * as fsSync from 'node:fs';
import type { Stats } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createDebugLogger } from './debugLogger.js';
import { isNodeError } from './errors.js';

// 【補足】このファイルの役割: ファイルを「アトミックに」書き込むユーティリティ（非同期版と同期版）。
// 基本手順は「同じディレクトリの一時ファイル（<target>.<乱数>.tmp）に書く → fsync → rename で置き換える」。
// rename は同一ファイルシステム内ならアトミックなので、書き込み途中でプロセスが落ちても
// 元のファイルが壊れた中途半端な状態で残らない（古い内容か新しい内容のどちらかになる）。
// 加えて以下を扱う:
// - シンボリックリンクの追跡（既定）または非追跡（noFollow: 認証情報ファイル向けのセキュリティ対策）
// - 既存ファイルのパーミッション維持、または forceMode による強制（例: 0o600）
// - 所有者（uid）が変わってしまう場合や別デバイス間（EXDEV）の場合の、非アトミックな直接書き込みへのフォールバック
// - Windows でウイルス対策ソフト等によりファイルがロックされた際の EPERM/EACCES に対するリトライ
// 主な呼び出し元: packages/core/src/qwen/sharedTokenManager.ts（OAuth トークン）、
// packages/core/src/services/sessionService.ts、packages/cli/src/config/trustedFolders.ts など多数。

const debugLogger = createDebugLogger('ATOMIC_WRITE');

// 【補足】リトライ関連のオプション。
export interface AtomicWriteOptions {
  /** Number of rename retries on EPERM/EACCES (default: 3). （EPERM/EACCES 時の rename リトライ回数（既定: 3）。） */
  retries?: number;
  /** Base delay in ms for exponential backoff (default: 50). （指数バックオフの基準待ち時間（ミリ秒、既定: 50）。） */
  delayMs?: number;
}

// 【補足】atomicWriteFile / atomicWriteFileSync のオプション。すべて任意（`?`）。
export interface AtomicWriteFileOptions extends AtomicWriteOptions {
  /** File permission mode (e.g. 0o600). Preserves original if target exists. （ファイルのパーミッション（例: 0o600）。対象が既に存在する場合は元のパーミッションを維持する。） */
  mode?: number;
  /** Whether to fsync the temp file before rename. Default: true. （rename の前に一時ファイルを fsync（ディスクへ確実に書き出す）するか。既定: true。） */
  flush?: boolean;
  /** Encoding for string content. Default: 'utf-8'. （文字列データのエンコーディング。既定: 'utf-8'。） */
  encoding?: BufferEncoding;
  /**
   * Ignore the existing target's permission bits and apply `mode`
   * regardless. Use for secrets that must heal historically over-permissive
   * files (e.g. a credential file accidentally restored from backup at
   * 0o644 must be forced back to 0o600). No effect when `mode` is unset.
   * Default: false.
   *
   * 日本語
   * 既存ファイルのパーミッションビットを無視し、どんな場合も `mode` を適用する。過去に緩すぎる権限に
   * なってしまったファイルを修復すべき機密情報に使う（例: バックアップから誤って 0o644 で復元された
   * 認証情報ファイルを 0o600 に強制的に戻す）。`mode` が未指定なら効果はない。既定: false。
   */
  forceMode?: boolean;
  /**
   * Do NOT follow symlinks at `filePath` — write to / replace the link
   * itself rather than its target. Pre-`atomicWriteFile` migration code
   * used `fs.rename(tmp, filePath)`, which atomically *replaces* a
   * symlink with the new regular file. The default behavior resolves
   * the chain and writes through, which is a security regression for
   * credential files on shared hosts (a pre-placed symlink could
   * redirect tokens to an attacker-controlled path). Credential write
   * sites pass `noFollow: true` to match the old replace-the-symlink
   * semantics. Default: false (follow symlinks). See PR #4333 review.
   *
   * 日本語
   * `filePath` のシンボリックリンクをたどらない。リンク先ではなくリンク自体に書き込む／リンク自体を置き換える。
   * `atomicWriteFile` 導入前の移行前コードは `fs.rename(tmp, filePath)` を使っており、これはシンボリックリンクを
   * 新しい通常ファイルでアトミックに *置き換える*。既定の挙動はリンクの連鎖を解決してその先に書き込むため、
   * 共有ホスト上の認証情報ファイルにとってはセキュリティ上の後退になる（事前に置かれたシンボリックリンクにより、
   * トークンが攻撃者の管理するパスへ書き込まれうる）。認証情報を書き込む箇所は、従来の「シンボリックリンクを
   * 置き換える」意味論に合わせるため `noFollow: true` を渡す。既定: false（シンボリックリンクをたどる）。
   * PR #4333 のレビューを参照。
   */
  noFollow?: boolean;
  /** Reject the write immediately before its irreversible commit step. （取り消し不能なコミット手順（rename や直接書き込み）の直前に書き込みを拒否するためのフック。） */
  // 【補足】この関数が例外を投げると書き込みは中止される（一時ファイルは削除される）。
  assertCanCommit?: () => void;
}

/**
 * Rename a file with retry on EPERM/EACCES (common on Windows under
 * concurrent access). Uses exponential backoff.
 *
 * @param _renameImpl Internal test seam — defaults to `fs.rename`. Tests
 *   inject a mock to exercise retry, give-up, and non-retryable paths
 *   that vitest cannot otherwise spy on (ESM exports of `node:fs` are
 *   non-configurable).
 *
 * 日本語
 * EPERM/EACCES（Windows で同時アクセス時によく起きる）の場合にリトライしながらファイルを rename する。
 * 指数バックオフ（exponential backoff）を使う。
 * 【補足】待ち時間は delayMs × 2^attempt（既定なら 50, 100, 200ms）。それ以外のエラーや最終試行の失敗はそのまま投げる。
 *
 * （@param _renameImpl の訳）内部のテスト用差し込み口（test seam）。既定は `fs.rename`。テストはモックを注入して、
 * リトライ・断念・リトライ不能の各経路を検証する。そうしないと vitest では spy できないため
 * （`node:fs` の ESM エクスポートは再定義不可）。
 */
export async function renameWithRetry(
  src: string,
  dest: string,
  retries: number,
  delayMs: number,
  _renameImpl: (s: string, d: string) => Promise<void> = fs.rename,
): Promise<void> {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      await _renameImpl(src, dest);
      return;
    } catch (error: unknown) {
      const isRetryable =
        isNodeError(error) &&
        (error.code === 'EPERM' || error.code === 'EACCES');
      if (!isRetryable || attempt === retries) {
        throw error;
      }
      await new Promise((resolve) =>
        setTimeout(resolve, delayMs * 2 ** attempt),
      );
    }
  }
}

/**
 * Follow a symlink chain to its final target, supporting broken links.
 *
 * Unlike `fs.realpath()`, this resolves even when the final target does
 * not exist (broken symlink). Returns the original path for non-symlinks.
 *
 * 日本語
 * シンボリックリンクの連鎖を最終的なリンク先までたどる。リンク切れにも対応する。
 *
 * `fs.realpath()` と違い、最終的なリンク先が存在しない（リンク切れの）場合でも解決できる。
 * シンボリックリンクでなければ元のパスを返す。
 * 【補足】リンク切れでも解決したいのは、「リンク先にまだファイルがない状態で初めて書き込む」ケースで
 * リンク先に新規作成するため。
 */
async function resolveSymlinkChain(filePath: string): Promise<string> {
  const maxHops = 40; // matches POSIX SYMLOOP_MAX （POSIX の SYMLOOP_MAX に合わせた最大ホップ数）
  let current = filePath;
  for (let i = 0; i < maxHops; i++) {
    let lstats: Awaited<ReturnType<typeof fs.lstat>>;
    try {
      lstats = await fs.lstat(current);
    } catch (err) {
      if (isNodeError(err) && err.code === 'ENOENT') {
        return current;
      }
      throw err;
    }
    if (!lstats.isSymbolicLink()) {
      return current;
    }
    const linkTarget = await fs.readlink(current);
    if (path.isAbsolute(linkTarget)) {
      current = linkTarget;
    } else {
      // Resolve relative targets against the kernel-resolved parent dir.
      // path.dirname() is purely string-based and would mis-resolve when
      // intermediate path components are themselves directory symlinks.
      //
      // 日本語
      // 相対パスのリンク先は、カーネルが解決した親ディレクトリを基準に解決する。
      // path.dirname() は純粋に文字列ベースなので、途中のパス要素自体がディレクトリへのシンボリックリンクだと
      // 誤った解決になってしまう。
      const parentDir = await fs.realpath(path.dirname(current));
      current = path.resolve(parentDir, linkTarget);
    }
  }
  // 【補足】ホップ数の上限を超えた（循環リンクなど）場合は、OS と同じ ELOOP コードのエラーを投げる。
  const err = new Error(
    `ELOOP: too many levels of symbolic links, resolve '${filePath}'`,
  );
  (err as NodeJS.ErrnoException).code = 'ELOOP';
  throw err;
}

/**
 * Atomically write content to a file (write-to-temp + rename).
 *
 * Falls back to in-place write when the existing file's uid differs
 * from the process's euid — POSIX rename would reset ownership.
 * Also falls back on EXDEV (cross-device). Both fallbacks lose crash
 * atomicity but preserve the existing inode's uid.
 *
 * The parent directory of `filePath` must already exist.
 *
 * 日本語
 * 内容をファイルにアトミックに書き込む（一時ファイルに書いてから rename する）。
 *
 * 既存ファイルの uid がプロセスの実効 uid（euid）と異なる場合は、その場での直接書き込みにフォールバックする
 * （POSIX の rename では所有者がリセットされてしまうため）。EXDEV（デバイスをまたぐ rename）の場合も
 * フォールバックする。どちらのフォールバックもクラッシュ時のアトミック性は失うが、既存 inode の uid は維持される。
 *
 * `filePath` の親ディレクトリは事前に存在している必要がある。
 *
 * 【補足】処理の流れ:
 * 1. 書き込み先を決める（noFollow でなければシンボリックリンクを解決）。
 * 2. 既存ファイルの stat を取り、維持すべきパーミッション（desiredMode）を決める。
 * 3. 所有者が変わってしまうなら直接書き込みして終了。
 * 4. 一時ファイルに書き込み → chmod → rename（リトライ付き）。
 * 5. 失敗したら一時ファイルを削除。EXDEV なら直接書き込みにフォールバック（noFollow 時は O_EXCL で安全に作成）。
 * 6. エラーメッセージには `atomicWriteFile("パス"): ` という接頭辞を付けて投げ直す。
 */
export async function atomicWriteFile(
  filePath: string,
  data: string | Buffer,
  options?: AtomicWriteFileOptions,
  /**
   * Internal test seam — defaults to real `fs.rename` / `fs.writeFile` /
   * `fs.open`. Tests inject overrides to exercise EXDEV fallback and
   * rename-retry paths that vitest cannot spy on (ESM exports of `node:fs`
   * are non-configurable). The `open` seam additionally lets tests assert
   * the O_EXCL no-clobber create flag on the noFollow EXDEV path.
   * Production callers never pass this.
   *
   * 日本語
   * 内部のテスト用差し込み口。既定は本物の `fs.rename` / `fs.writeFile` / `fs.open`。テストは差し替えを注入して、
   * vitest では spy できない EXDEV フォールバックや rename リトライの経路を検証する（`node:fs` の ESM
   * エクスポートは再定義不可）。`open` の差し込み口により、noFollow の EXDEV 経路で O_EXCL（上書き禁止）の
   * 作成フラグが使われていることもテストで確認できる。本番の呼び出し元はこれを渡さない。
   */
  _testFs?: {
    rename?: (s: string, d: string) => Promise<void>;
    writeFile?: typeof fs.writeFile;
    open?: typeof fs.open;
    chmod?: typeof fs.chmod;
    fchmod?: (fh: fs.FileHandle, mode: number) => Promise<void>;
    unlink?: typeof fs.unlink;
  },
): Promise<void> {
  const retries = options?.retries ?? 3;
  const delayMs = options?.delayMs ?? 50;
  const flush = options?.flush ?? true;
  const encoding = options?.encoding ?? 'utf-8';
  const renameImpl = _testFs?.rename ?? fs.rename;
  const writeFileImpl = _testFs?.writeFile ?? fs.writeFile;
  const openImpl = _testFs?.open ?? fs.open;
  const chmodImpl = _testFs?.chmod ?? fs.chmod;
  const fchmodImpl =
    _testFs?.fchmod ?? ((fh: fs.FileHandle, mode: number) => fh.chmod(mode));
  const unlinkImpl = _testFs?.unlink ?? fs.unlink;
  // 【補足】上の `??`（Null 合体演算子）は左辺が null/undefined のときだけ右辺を使う。テスト用の差し替えが
  // 無ければ本物の fs 関数を使う、という切り替え。

  // Annotate symlink resolution failures (EACCES on intermediate dir,
  // ELOOP on circular chain) with the logical filePath so they share
  // the `atomicWriteFile("path"): ...` prefix the rest of the function
  // applies — otherwise incident-response logs reference an
  // intermediate path component that the caller never asked about.
  //
  // 日本語
  // シンボリックリンク解決の失敗（途中ディレクトリでの EACCES、循環チェーンでの ELOOP）に、論理的な filePath を
  // 注記する。こうすると、この関数の他の箇所で付ける `atomicWriteFile("path"): ...` という接頭辞が揃う。
  // そうしないと、障害対応のログが呼び出し元の知らない途中のパス要素を参照することになる。
  const targetPath = options?.noFollow
    ? filePath
    : await resolveSymlinkChain(filePath).catch((err) => {
        throw annotateWriteError(err, filePath);
      });

  // Inspect the target to preserve existing permissions and detect
  // ownership-changing renames (see the ownership-preservation note in
  // the function doc). noFollow must inspect the directory entry itself:
  // following a symlink here can select the in-place write fallback below.
  //
  // 日本語
  // 既存のパーミッションを維持し、所有者が変わってしまう rename を検出するため、対象を調べる（関数ドキュメントの
  // 所有者維持の説明を参照）。noFollow の場合はディレクトリエントリ自体を調べなければならない。ここで
  // シンボリックリンクをたどると、下の「その場での直接書き込み」フォールバックが選ばれてしまう可能性がある。
  // 【補足】lstat はリンク自体の情報、stat はリンク先の情報を返す。
  let existingStat: Stats | undefined;
  try {
    existingStat = options?.noFollow
      ? await fs.lstat(targetPath)
      : await fs.stat(targetPath);
  } catch (err) {
    if (!isNodeError(err) || err.code !== 'ENOENT') {
      throw err;
    }
  }

  // forceMode skips permission preservation only when an explicit mode is
  // supplied — otherwise we'd silently downgrade an existing file's perms
  // to the process umask. forceMode without mode falls back to preservation.
  //
  // 日本語
  // forceMode がパーミッション維持をスキップするのは、明示的な mode が指定されている場合だけ。そうでないと、
  // 既存ファイルのパーミッションがプロセスの umask へ黙って格下げされてしまう。mode なしの forceMode は維持にフォールバックする。
  // 【補足】`& 0o7777` で stat.mode からファイル種別のビットを除き、パーミッション（setuid 等含む）だけを取り出す。
  // noFollow 時に既存エントリがシンボリックリンク等（通常ファイル以外）なら、その権限は引き継がない。
  let existingMode: number | undefined;
  if (!options?.forceMode || options?.mode === undefined) {
    existingMode =
      existingStat !== undefined &&
      (!options?.noFollow || existingStat.isFile())
        ? existingStat.mode & 0o7777
        : undefined;
  }
  const desiredMode = existingMode ?? options?.mode;

  // 【補足】fs.writeFile に渡すオプション。flush: true で書き込み後に fsync される（Node.js 21 以降の機能）。
  // mode は新規作成時にのみ効く（既存ファイルには効かない）ため、別途 chmod も行う。
  const writeOptions: {
    encoding?: BufferEncoding;
    flush?: boolean;
    mode?: number;
  } = {};
  if (typeof data === 'string') writeOptions.encoding = encoding;
  if (flush) writeOptions.flush = true;
  if (desiredMode !== undefined) writeOptions.mode = desiredMode;

  // chmod fails on filesystems without POSIX permissions (FAT/exFAT) —
  // narrow the catch to ENOSYS/ENOTSUP so security-relevant errors
  // (sandbox EPERM, transient EIO, read-only EROFS) propagate. This
  // matters specifically on the EXDEV non-noFollow fallback below,
  // where tryChmod is the *sole* mode-setting mechanism for an
  // existing target (writeFile ignores `mode` when the target exists).
  // Non-credential callers don't pass `mode`, so `desiredMode ===
  // undefined` short-circuits before any chmod is attempted.
  //
  // 日本語
  // POSIX パーミッションのないファイルシステム（FAT/exFAT）では chmod が失敗する。catch を ENOSYS/ENOTSUP に
  // 絞り込み、セキュリティ上重要なエラー（サンドボックスの EPERM、一時的な EIO、読み取り専用の EROFS）は
  // 伝播させる。これが特に重要なのは下の「noFollow でない EXDEV フォールバック」で、そこでは既存の対象に対して
  // tryChmod が *唯一の* パーミッション設定手段になる（対象が既に存在する場合 writeFile は `mode` を無視する）。
  // 認証情報以外の呼び出し元は `mode` を渡さないので、`desiredMode === undefined` で chmod を試みる前に打ち切られる。
  const tryChmod = async (target: string): Promise<void> => {
    if (desiredMode === undefined) return;
    try {
      await chmodImpl(target, desiredMode);
    } catch (chmodErr) {
      if (
        !isNodeError(chmodErr) ||
        (chmodErr.code !== 'ENOSYS' && chmodErr.code !== 'ENOTSUP')
      ) {
        throw chmodErr;
      }
    }
  };

  // Detect when atomic rename would silently change ownership. POSIX
  // rename creates a new inode owned by the process's euid:egid; if the
  // existing file has a different uid, fall back to in-place write which
  // preserves the inode and therefore uid. Only uid is compared — gid
  // is intentionally skipped because macOS inherits the parent
  // directory's GID for new files, making egid !== file.gid a
  // false positive on the most common dev platform.
  //
  // 日本語
  // アトミックな rename によって所有者が黙って変わってしまう場合を検出する。POSIX の rename はプロセスの
  // euid:egid が所有する新しい inode を作るので、既存ファイルの uid が異なる場合は、inode（したがって uid）を
  // 維持できる「その場での書き込み」にフォールバックする。比較するのは uid だけ。gid は意図的に比較しない。
  // macOS では新規ファイルが親ディレクトリの GID を継承するため、最も一般的な開発プラットフォームで
  // egid !== file.gid が誤検知になってしまうから。
  // 【補足】典型例: root 所有のファイルを sudo なしのユーザーが書き換える／その逆。process.geteuid は
  // Windows には存在しないので `?.()` で呼ぶ（存在しなければ undefined）。
  const ownershipWouldChange = (): boolean => {
    if (existingStat === undefined) return false;
    if (process.platform === 'win32') return false;
    const euid = process.geteuid?.();
    if (euid === undefined) return false;
    return existingStat.uid !== euid;
  };

  if (
    existingStat !== undefined &&
    existingStat.isFile() &&
    ownershipWouldChange()
  ) {
    options?.assertCanCommit?.();
    await fs.writeFile(targetPath, data, writeOptions);
    await tryChmod(targetPath);
    return;
  }

  // 【補足】一時ファイルは対象と同じディレクトリに作る（同一ファイルシステム上でないと rename がアトミックにならないため）。
  // 乱数サフィックスで並行書き込み同士の衝突を避ける。
  const tmpPath = `${targetPath}.${crypto.randomBytes(6).toString('hex')}.tmp`;

  try {
    await writeFileImpl(tmpPath, data, writeOptions);
    await tryChmod(tmpPath);
    await renameWithRetry(
      tmpPath,
      targetPath,
      retries,
      delayMs,
      async (src, dest) => {
        options?.assertCanCommit?.();
        await renameImpl(src, dest);
      },
    );
  } catch (error) {
    // Clean up temp file. Routed through unlinkImpl so the test
    // seam covers every fs.unlink call site in this function (pre-open,
    // tmp cleanup, orphan cleanup) — keeps the seam abstraction
    // consistent for future test authors even though this branch is
    // best-effort.
    //
    // 日本語
    // 一時ファイルを削除する。unlinkImpl を経由させることで、この関数内のすべての fs.unlink 呼び出し箇所
    // （事前の削除、一時ファイルの掃除、孤児ファイルの掃除）がテスト用差し込み口の対象になる。この分岐は
    // ベストエフォートだが、将来テストを書く人のために差し込み口の抽象化を一貫させておく。
    try {
      await unlinkImpl(tmpPath);
    } catch {
      // Ignore cleanup errors.
      // 掃除のエラーは無視する。
    }

    // EXDEV: cross-device rename not supported — fall back to direct write.
    // EXDEV: デバイスをまたぐ rename は未サポート。直接書き込みにフォールバックする。
    if (isNodeError(error) && error.code === 'EXDEV') {
      try {
        options?.assertCanCommit?.();
        if (options?.noFollow) {
          // Naive fallback `writeFile(targetPath)` follows symlinks,
          // defeating the entire purpose of noFollow on credential
          // paths. Unlink any existing entry (matches the rename
          // happy path that atomically replaces a symlink), then
          // open with O_EXCL to refuse writing through a symlink
          // that races back into existence. Non-ENOENT errors
          // (EACCES on parent dir, EROFS, etc.) propagate so the
          // caller sees the real cause instead of a downstream
          // EEXIST from O_EXCL.
          //
          // 日本語
          // 素朴なフォールバック `writeFile(targetPath)` はシンボリックリンクをたどってしまい、認証情報のパスで
          // noFollow を使う意味が完全になくなる。既存のエントリを削除し（シンボリックリンクをアトミックに置き換える
          // rename の正常系と合わせる）、競合して再び作られたシンボリックリンク越しに書き込むことを拒否するため
          // O_EXCL 付きで開く。ENOENT 以外のエラー（親ディレクトリの EACCES、EROFS など）は伝播させ、
          // O_EXCL による後続の EEXIST ではなく本当の原因が呼び出し側に見えるようにする。
          // 【補足】O_CREAT | O_EXCL は「存在しない場合のみ新規作成、既に存在すれば（シンボリックリンクでも）EEXIST で失敗」。
          try {
            await unlinkImpl(targetPath);
          } catch (unlinkErr) {
            if (!isNodeError(unlinkErr) || unlinkErr.code !== 'ENOENT') {
              throw unlinkErr;
            }
          }
          const fd = await openImpl(
            targetPath,
            fsSync.constants.O_WRONLY |
              fsSync.constants.O_CREAT |
              fsSync.constants.O_EXCL,
            desiredMode ?? 0o666,
          );
          let writeOk = false;
          try {
            try {
              await fd.writeFile(
                typeof data === 'string' ? Buffer.from(data, encoding) : data,
              );
              if (flush) await fd.sync();
              // fchmod via the open fd — immune to symlink swap between
              // close and a path-based chmod, which would otherwise redirect
              // the 0o600 onto an attacker-pointed target and silently
              // defeat noFollow on the EXDEV fallback path.
              //
              // Narrow the catch to FAT/exFAT signatures (ENOSYS / ENOTSUP).
              // Operations on credential files are security-sensitive enough
              // that a sandbox EPERM, transient EIO, or read-only EROFS
              // should fail loudly rather than leave the file at the
              // umask-masked open() mode with no diagnostic trail.
              //
              // 日本語
              // 開いているファイルディスクリプタ（fd）経由で fchmod する。close とパス指定の chmod の間に
              // シンボリックリンクがすり替えられる攻撃の影響を受けない。パス指定だと 0o600 が攻撃者の指すファイルに
              // 適用され、EXDEV フォールバック経路での noFollow が黙って無効化されてしまう。
              //
              // catch は FAT/exFAT 特有のエラー（ENOSYS / ENOTSUP）に絞る。認証情報ファイルの操作は十分に
              // セキュリティ上重要なので、サンドボックスの EPERM・一時的な EIO・読み取り専用の EROFS の場合は、
              // umask で制限された open() 時のモードのまま診断の痕跡もなく放置するより、はっきり失敗させるべき。
              if (desiredMode !== undefined) {
                try {
                  await fchmodImpl(fd, desiredMode);
                } catch (chmodErr) {
                  if (
                    !isNodeError(chmodErr) ||
                    (chmodErr.code !== 'ENOSYS' && chmodErr.code !== 'ENOTSUP')
                  ) {
                    throw chmodErr;
                  }
                }
              }
              writeOk = true;
            } finally {
              await fd.close();
            }
          } catch (writeErr) {
            // O_EXCL created targetPath; if any of write/sync/fchmod
            // threw, remove the orphan so the next retry doesn't
            // deadlock on EEXIST (e.g. credential refresh loop after
            // a transient seccomp EPERM on `fchmod`).
            //
            // 日本語
            // O_EXCL で targetPath を作成済みなので、write/sync/fchmod のどれかが例外を投げた場合は孤児ファイルを
            // 削除し、次のリトライが EEXIST で行き詰まらないようにする（例: `fchmod` での一時的な seccomp EPERM の後の
            // 認証情報リフレッシュのループ）。
            if (!writeOk) {
              try {
                await unlinkImpl(targetPath);
              } catch (orphanErr) {
                // Best-effort cleanup, but log so incident response
                // can correlate the original write error with a
                // subsequent EEXIST loop.
                //
                // 日本語
                // ベストエフォートの掃除だが、障害対応で元の書き込みエラーと後続の EEXIST ループを
                // 関連付けられるようにログは残す。
                debugLogger.debug(
                  `orphan unlink failed for ${targetPath}:`,
                  orphanErr,
                );
              }
            }
            throw writeErr;
          }
        } else {
          await writeFileImpl(targetPath, data, writeOptions);
          await tryChmod(targetPath);
        }
        return;
      } catch (fallbackError) {
        // Preserve the function's error-shape contract even on the
        // non-atomic fallback path (e.g. ENOSPC writing directly).
        //
        // 日本語
        // 非アトミックなフォールバック経路でも（例: 直接書き込み時の ENOSPC）、この関数のエラー形式の約束
        // （メッセージ接頭辞）を守る。
        throw annotateWriteError(fallbackError, targetPath);
      }
    }

    throw annotateWriteError(error, targetPath);
  }
}

// 【補足】エラーメッセージの先頭に `関数名("パス"): ` を付ける（既に付いていれば二重に付けない）。
// Error オブジェクトの message を直接書き換えるのでスタックトレースや code などはそのまま保たれる。
function annotateWriteError(
  error: unknown,
  targetPath: string,
  fnName: string = 'atomicWriteFile',
): unknown {
  if (error instanceof Error && !error.message.startsWith(`${fnName}(`)) {
    error.message = `${fnName}(${JSON.stringify(targetPath)}): ${error.message}`;
  }
  return error;
}

/** Atomically write a JSON value to a file. Delegates to {@link atomicWriteFile}. （JSON 値をファイルにアトミックに書き込む。処理は {@link atomicWriteFile} に委譲する。） */
// 【補足】JSON は 2 スペースインデントで整形される。options に encoding があればスプレッドの後勝ちで上書きされる。
export async function atomicWriteJSON(
  filePath: string,
  data: unknown,
  options?: AtomicWriteFileOptions,
): Promise<void> {
  await atomicWriteFile(filePath, JSON.stringify(data, null, 2), {
    encoding: 'utf-8',
    ...options,
  });
}

// --- Synchronous variants ----------------------------------------------------
// --- ここから同期版 -------------------------------------------------------------

/**
 * True blocking sleep without busy-wait. Backed by a tiny SharedArrayBuffer
 * since Atomics.wait requires an Int32Array view of shared memory.
 *
 * 日本語
 * ビジーウェイト（busy-wait）なしの本物のブロッキング sleep。Atomics.wait は共有メモリの Int32Array ビューを
 * 必要とするので、小さな SharedArrayBuffer を使う。
 * 【補足】値が変わらない限り指定ミリ秒だけスレッドを停止させるという Atomics.wait の性質を、単なる sleep として流用している。
 * Java の Thread.sleep に相当するが、イベントループ全体が止まる点に注意（同期版の rename リトライ専用）。
 */
function blockingSleep(ms: number): void {
  if (ms <= 0) return;
  const sab = new SharedArrayBuffer(4);
  const i32 = new Int32Array(sab);
  Atomics.wait(i32, 0, 0, ms);
}

/**
 * Sync mirror of {@link renameWithRetry}. Retries on EPERM/EACCES with
 * exponential backoff (common on Windows under concurrent AV scans).
 *
 * @param _renameImpl Internal test seam — see {@link renameWithRetry}. （内部のテスト用差し込み口。{@link renameWithRetry} を参照。）
 *
 * 日本語
 * {@link renameWithRetry} の同期版。EPERM/EACCES（Windows でウイルス対策ソフトのスキャンと同時アクセスした際によく起きる）
 * の場合に指数バックオフでリトライする。
 */
export function renameWithRetrySync(
  src: string,
  dest: string,
  retries: number,
  delayMs: number,
  _renameImpl: (s: string, d: string) => void = fsSync.renameSync,
): void {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      _renameImpl(src, dest);
      return;
    } catch (error: unknown) {
      const isRetryable =
        isNodeError(error) &&
        (error.code === 'EPERM' || error.code === 'EACCES');
      if (!isRetryable || attempt === retries) {
        throw error;
      }
      blockingSleep(delayMs * 2 ** attempt);
    }
  }
}

/**
 * Sync mirror of {@link resolveSymlinkChain}. Walks symlinks (including
 * broken ones) up to POSIX SYMLOOP_MAX. Returns the original path for
 * non-symlinks.
 *
 * 日本語
 * {@link resolveSymlinkChain} の同期版。POSIX の SYMLOOP_MAX までシンボリックリンク（リンク切れも含む）をたどる。
 * シンボリックリンクでなければ元のパスを返す。
 */
function resolveSymlinkChainSync(filePath: string): string {
  const maxHops = 40;
  let current = filePath;
  for (let i = 0; i < maxHops; i++) {
    let lstats: fsSync.Stats;
    try {
      lstats = fsSync.lstatSync(current);
    } catch (err) {
      if (isNodeError(err) && err.code === 'ENOENT') {
        return current;
      }
      throw err;
    }
    if (!lstats.isSymbolicLink()) {
      return current;
    }
    const linkTarget = fsSync.readlinkSync(current);
    if (path.isAbsolute(linkTarget)) {
      current = linkTarget;
    } else {
      const parentDir = fsSync.realpathSync(path.dirname(current));
      current = path.resolve(parentDir, linkTarget);
    }
  }
  const err = new Error(
    `ELOOP: too many levels of symbolic links, resolve '${filePath}'`,
  );
  (err as NodeJS.ErrnoException).code = 'ELOOP';
  throw err;
}

/**
 * Synchronous variant of {@link atomicWriteFile}. Same semantics: symlink
 * resolution, permission preservation (or `forceMode` override), fsync via
 * `flush: true`, EPERM/EACCES rename retry, EXDEV fallback to direct write.
 *
 * Use for code paths that cannot await (e.g. settings persistence on
 * `process.exit`). Prefer the async variant when possible.
 *
 * 日本語
 * {@link atomicWriteFile} の同期版。意味論は同じ: シンボリックリンクの解決、パーミッションの維持（または `forceMode`
 * による上書き）、`flush: true` による fsync、EPERM/EACCES での rename リトライ、EXDEV 時の直接書き込みへのフォールバック。
 *
 * await できないコード経路（例: `process.exit` 時の設定の永続化）で使う。可能なら非同期版を優先すること。
 *
 * 【注意: 実装との差異】「意味論は同じ」とあるが、非同期版にある次の処理は同期版にはない:
 * (1) 既存ファイルの uid が euid と異なる場合の「その場での書き込み」フォールバック（所有者の維持）、
 * (2) noFollow 時に lstat でリンク自体を調べる処理（同期版は常に statSync でリンク先を調べてパーミッションを取得する）。
 */
export function atomicWriteFileSync(
  filePath: string,
  data: string | Buffer,
  options?: AtomicWriteFileOptions,
  /** Internal test seam — see {@link atomicWriteFile}. （内部のテスト用差し込み口。{@link atomicWriteFile} を参照。） */
  _testFs?: {
    rename?: (s: string, d: string) => void;
    writeFile?: typeof fsSync.writeFileSync;
    open?: typeof fsSync.openSync;
    chmod?: typeof fsSync.chmodSync;
    fchmod?: (fd: number, mode: number) => void;
    unlink?: typeof fsSync.unlinkSync;
  },
): void {
  const retries = options?.retries ?? 3;
  const delayMs = options?.delayMs ?? 50;
  const flush = options?.flush ?? true;
  const encoding = options?.encoding ?? 'utf-8';
  const renameImpl = _testFs?.rename ?? fsSync.renameSync;
  const writeFileImpl = _testFs?.writeFile ?? fsSync.writeFileSync;
  const openImpl = _testFs?.open ?? fsSync.openSync;
  const chmodImpl = _testFs?.chmod ?? fsSync.chmodSync;
  const fchmodImpl = _testFs?.fchmod ?? fsSync.fchmodSync;
  const unlinkImpl = _testFs?.unlink ?? fsSync.unlinkSync;

  // Annotate symlink-resolution failures with the logical filePath
  // (see atomicWriteFile for rationale).
  // シンボリックリンク解決の失敗に論理的な filePath を注記する（理由は atomicWriteFile を参照）。
  let targetPath: string;
  if (options?.noFollow) {
    targetPath = filePath;
  } else {
    try {
      targetPath = resolveSymlinkChainSync(filePath);
    } catch (err) {
      throw annotateWriteError(err, filePath, 'atomicWriteFileSync');
    }
  }
  const tmpPath = `${targetPath}.${crypto.randomBytes(6).toString('hex')}.tmp`;

  // forceMode without mode falls back to permission preservation — otherwise
  // we'd silently downgrade an existing file's perms to the process umask.
  // mode なしの forceMode はパーミッション維持にフォールバックする。そうしないと既存ファイルの
  // パーミッションがプロセスの umask へ黙って格下げされてしまう。
  let existingMode: number | undefined;
  if (!options?.forceMode || options?.mode === undefined) {
    try {
      const stat = fsSync.statSync(targetPath);
      existingMode = stat.mode & 0o7777;
    } catch (err) {
      if (!isNodeError(err) || err.code !== 'ENOENT') {
        throw err;
      }
    }
  }

  const desiredMode = existingMode ?? options?.mode;

  const writeOptions: {
    encoding?: BufferEncoding;
    flush?: boolean;
    mode?: number;
  } = {};
  if (typeof data === 'string') writeOptions.encoding = encoding;
  if (flush) writeOptions.flush = true;
  if (desiredMode !== undefined) writeOptions.mode = desiredMode;

  // See tryChmod in atomicWriteFile for rationale on the narrowed catch.
  // catch を絞り込んでいる理由は atomicWriteFile の tryChmod を参照。
  const tryChmodSync = (target: string): void => {
    if (desiredMode === undefined) return;
    try {
      chmodImpl(target, desiredMode);
    } catch (chmodErr) {
      if (
        !isNodeError(chmodErr) ||
        (chmodErr.code !== 'ENOSYS' && chmodErr.code !== 'ENOTSUP')
      ) {
        throw chmodErr;
      }
    }
  };

  try {
    writeFileImpl(tmpPath, data, writeOptions);
    tryChmodSync(tmpPath);
    renameWithRetrySync(tmpPath, targetPath, retries, delayMs, (src, dest) => {
      options?.assertCanCommit?.();
      renameImpl(src, dest);
    });
  } catch (error) {
    // See atomicWriteFile for the unlinkImpl-seam routing rationale.
    // unlinkImpl の差し込み口を経由させる理由は atomicWriteFile を参照。
    try {
      unlinkImpl(tmpPath);
    } catch {
      // Ignore cleanup errors.
      // 掃除のエラーは無視する。
    }

    if (isNodeError(error) && error.code === 'EXDEV') {
      try {
        options?.assertCanCommit?.();
        if (options?.noFollow) {
          // See atomicWriteFile for the rationale — noFollow must not
          // be silently dropped on the cross-device fallback path.
          // Non-ENOENT errors propagate.
          //
          // 日本語
          // 理由は atomicWriteFile を参照。デバイスをまたぐフォールバック経路で noFollow を黙って無視してはならない。
          // ENOENT 以外のエラーは伝播させる。
          try {
            unlinkImpl(targetPath);
          } catch (unlinkErr) {
            if (!isNodeError(unlinkErr) || unlinkErr.code !== 'ENOENT') {
              throw unlinkErr;
            }
          }
          const fd = openImpl(
            targetPath,
            fsSync.constants.O_WRONLY |
              fsSync.constants.O_CREAT |
              fsSync.constants.O_EXCL,
            desiredMode ?? 0o666,
          );
          let writeOk = false;
          try {
            try {
              const buf =
                typeof data === 'string' ? Buffer.from(data, encoding) : data;
              // writeFileSync(fd, buf) loops until the full buffer is
              // written. Plain `fsSync.writeSync(fd, buf)` returns the
              // bytes-actually-written and can short-write, which would
              // silently truncate the credential file while still
              // reaching fsync + fchmod. The async sibling
              // (`fd.writeFile`) handles short-writes internally; the
              // sync path now matches.
              //
              // 日本語
              // writeFileSync(fd, buf) はバッファ全体が書き込まれるまでループする。素の `fsSync.writeSync(fd, buf)` は
              // 実際に書き込めたバイト数を返し、部分書き込み（short-write）が起こりうる。そうなると fsync と fchmod までは
              // 到達しつつ、認証情報ファイルが黙って途中で切り詰められてしまう。非同期の兄弟（`fd.writeFile`）は
              // 部分書き込みを内部で処理しており、同期経路もこれでそろった。
              fsSync.writeFileSync(fd, buf);
              if (flush) fsSync.fsyncSync(fd);
              // fchmod on the open fd (see atomicWriteFile for rationale).
              // Narrow the catch to FAT/exFAT signatures so EPERM/EIO/EROFS
              // surface instead of leaving a credential file at the
              // umask-masked open() mode silently.
              //
              // 日本語
              // 開いている fd に対して fchmod する（理由は atomicWriteFile を参照）。catch を FAT/exFAT 特有のエラーに
              // 絞り、EPERM/EIO/EROFS を表面化させる。そうしないと認証情報ファイルが umask で制限された open() 時の
              // モードのまま黙って残ってしまう。
              if (desiredMode !== undefined) {
                try {
                  fchmodImpl(fd, desiredMode);
                } catch (chmodErr) {
                  if (
                    !isNodeError(chmodErr) ||
                    (chmodErr.code !== 'ENOSYS' && chmodErr.code !== 'ENOTSUP')
                  ) {
                    throw chmodErr;
                  }
                }
              }
              writeOk = true;
            } finally {
              fsSync.closeSync(fd);
            }
          } catch (writeErr) {
            // O_EXCL created targetPath; remove the orphan on failure
            // so subsequent retries don't deadlock on EEXIST.
            //
            // 日本語
            // O_EXCL で targetPath を作成済み。失敗時は孤児ファイルを削除し、以降のリトライが EEXIST で行き詰まらないようにする。
            if (!writeOk) {
              try {
                unlinkImpl(targetPath);
              } catch (orphanErr) {
                debugLogger.debug(
                  `orphan unlink failed for ${targetPath}:`,
                  orphanErr,
                );
              }
            }
            throw writeErr;
          }
        } else {
          writeFileImpl(targetPath, data, writeOptions);
          tryChmodSync(targetPath);
        }
        return;
      } catch (fallbackError) {
        throw annotateWriteError(
          fallbackError,
          targetPath,
          'atomicWriteFileSync',
        );
      }
    }

    throw annotateWriteError(error, targetPath, 'atomicWriteFileSync');
  }
}
