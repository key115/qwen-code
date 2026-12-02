/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CSI マウントのルートディレクトリを O_DIRECTORY | O_NOFOLLOW で開いて
// ファイルディスクリプタ（FD）を保持し続け、以後の各操作の前後で「パス名で引いたディレクトリ」と
// 「保持している FD」が同じ dev/ino を指しているかを検証する。ディレクトリのすり替え（別ディスクの
// マウントやシンボリックリンクへの差し替え）を検知したら即座にフェンス（以後使用不可）する。
// 利用元: managed-csi-mount.ts の ManagedCsiMount.withVerifiedRoot()（ManagedCsiRootDirectory.open()）。
import { constants, promises as fs, type BigIntStats } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';

const UNAVAILABLE = 'Managed CSI root directory is unavailable.';

// 【補足】open() の途中失敗後、後片付け（FD の close）まで失敗したことを表すエラー。
// FD が閉じられずに残った可能性があるため、呼び出し側（ManagedCsiMount.close()）はこのエラーだけは
// 握りつぶさずに伝播させる。AggregateError は複数のエラーをまとめて持てる組み込みエラー型。
export class ManagedCsiRootDirectoryCleanupError extends AggregateError {
  constructor(openError: unknown, closeError: unknown) {
    super(
      [openError, closeError],
      'Managed CSI root directory cleanup failed.',
    );
    this.name = 'ManagedCsiRootDirectoryCleanupError';
  }
}

// 【補足】マウントルートディレクトリの FD を保持し、検証付きで貸し出すクラス。
// rootDevice / rootInode は open 時に固定した dev/ino（BigInt を 10 進文字列化したもの）。
// fenced が true になると以後すべての操作を拒否する（一方向の状態遷移）。
export class ManagedCsiRootDirectory {
  readonly rootDevice: string;
  readonly rootInode: string;
  private fenced = false;
  private readonly operations = new Set<Promise<void>>();
  private closing: Promise<void> | undefined;

  // 【補足】コンストラクタは private で、生成は非同期のファクトリ static open() 経由に限定する
  // （コンストラクタでは await できないため）。`private readonly root: string` のように引数に修飾子を
  // 付けると、同名フィールドの宣言と代入を同時に行う TypeScript の「パラメータプロパティ」になる。
  private constructor(
    private readonly root: string,
    private readonly handle: FileHandle,
    stats: BigIntStats,
  ) {
    this.rootDevice = stats.dev.toString();
    this.rootInode = stats.ino.toString();
  }

  // 【補足】ルートを開く手順:
  //   1. プラットフォームが O_DIRECTORY / O_NOFOLLOW をサポートするか確認（Windows 等では undefined）
  //   2. パス名で lstat し、realpath と一致（シンボリックリンクでない）かつ期待デバイス上にあるか確認
  //   3. O_NOFOLLOW で開き、FD の stat が手順 2 と同じディレクトリかを確認
  //   4. verify() で一度検証を通す
  // 途中で失敗したら FD を閉じて元のエラーを投げる。閉じるのにも失敗したら CleanupError で両方を報告する。
  static async open(
    root: string,
    device: string,
  ): Promise<ManagedCsiRootDirectory> {
    if (
      typeof constants.O_DIRECTORY !== 'number' ||
      typeof constants.O_NOFOLLOW !== 'number'
    )
      throw new Error(UNAVAILABLE);
    const before = await namedDirectory(root);
    if (before.dev.toString() !== device) throw new Error(UNAVAILABLE);
    const handle = await fs.open(
      root,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    let directory: ManagedCsiRootDirectory | undefined;
    try {
      const stats = await handle.stat({ bigint: true });
      if (!sameDirectory(before, stats)) throw new Error(UNAVAILABLE);
      directory = new ManagedCsiRootDirectory(root, handle, stats);
      await directory.verify();
      return directory;
    } catch (error) {
      try {
        await (directory ? directory.close() : handle.close());
      } catch (closeError) {
        throw new ManagedCsiRootDirectoryCleanupError(error, closeError);
      }
      throw error;
    }
  }

  // 【補足】何もしない操作を検証付きで実行する = 現在ルートが固定時と同一かだけを確認する。
  verify(): Promise<void> {
    return this.withVerifiedDirectory(async () => {});
  }

  get isAvailable(): boolean {
    return !this.fenced;
  }

  // 【補足】退役時の在庫確認用スナップショット。fd は閉じ済みなら（負値になるため）null を返す。
  retirementInspection() {
    return {
      admissionClosed: this.fenced,
      pendingOperations: this.operations.size,
      fd: this.handle.fd >= 0 ? this.handle.fd : null,
      device: this.rootDevice,
      inode: this.rootInode,
    };
  }

  // 【補足】operation の前後で inspect() を実行し、ルートがすり替わっていないことを保証した上で
  // 保持中の FD を operation に渡す。実行中の操作は operations に登録し、close() はその完了を待つ。
  async withVerifiedDirectory<T>(
    operation: (handle: FileHandle) => Promise<T>,
  ): Promise<T> {
    if (this.fenced) throw new Error(UNAVAILABLE);
    let complete!: () => void;
    const pending = new Promise<void>((resolve) => {
      complete = resolve;
    });
    this.operations.add(pending);
    try {
      await this.inspect();
      try {
        return await operation(this.handle);
      } finally {
        await this.inspect();
      }
    } finally {
      this.operations.delete(pending);
      complete();
    }
  }

  // 【補足】パス名で lstat → FD を stat → もう一度パス名で lstat し、3 つが同一ディレクトリで、かつ
  // open 時に固定した dev/ino と一致するかを確認する。FD の stat を前後の lstat で挟むことで、
  // 確認の最中に差し替えが起きた場合も検知できる。不一致なら close（フェンス）して例外を投げる。
  private async inspect(): Promise<void> {
    if (this.fenced) throw new Error(UNAVAILABLE);
    try {
      const before = await namedDirectory(this.root);
      const descriptor = await this.handle.stat({ bigint: true });
      const after = await namedDirectory(this.root);
      if (
        this.fenced ||
        !sameDirectory(before, descriptor) ||
        !sameDirectory(after, descriptor) ||
        descriptor.dev.toString() !== this.rootDevice ||
        descriptor.ino.toString() !== this.rootInode
      )
        throw new Error(UNAVAILABLE);
    } catch (error) {
      // Closing joins this operation too; awaiting it here would self-wait.
      // close はこの操作の完了も待つので、ここで await すると自分自身を待つことになる（だから void で投げっぱなし）。
      void this.close().catch(() => {});
      throw error;
    }
  }

  // 【補足】冪等な終了処理。fenced を立てて新規操作を拒否し、実行中の操作がすべて終わってから FD を閉じる。
  // 2 回目以降の呼び出しは同じ closing Promise を返す（`??=` は未設定のときだけ代入）。
  close(): Promise<void> {
    this.fenced = true;
    this.closing ??= (async () => {
      await Promise.all(this.operations);
      await this.handle.close();
    })();
    return this.closing;
  }
}

// 【補足】パス名でディレクトリを引く。realpath がそのまま一致すること（途中にシンボリックリンクが無い）、
// lstat がディレクトリであること、dev/ino が 64 ビット符号なし整数の範囲内であることを確認する。
async function namedDirectory(root: string): Promise<BigIntStats> {
  if ((await fs.realpath(root)) !== root) throw new Error(UNAVAILABLE);
  const stats = await fs.lstat(root, { bigint: true });
  if (
    !stats.isDirectory() ||
    stats.dev < 0n ||
    stats.dev > 0xffff_ffff_ffff_ffffn ||
    stats.ino <= 0n ||
    stats.ino > 0xffff_ffff_ffff_ffffn
  )
    throw new Error(UNAVAILABLE);
  return stats;
}

// 【補足】right がディレクトリで、dev（デバイス番号）と ino（inode 番号）が left と一致するか。
function sameDirectory(left: BigIntStats, right: BigIntStats): boolean {
  return (
    right.isDirectory() && left.dev === right.dev && left.ino === right.ino
  );
}
