/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Managed Runtime で CSI（Container Storage Interface）ドライバーが
// マウントしたディスク（ACK Disk。【推測】ACK = Alibaba Cloud Container Service for Kubernetes）を検証・監視する。
// - parseManagedCsiMount(): /proc/self/mountinfo を解析し、マウントルートが「書き込み可能な ext4 の
//   NVMe デバイス 1 つ」で、配下に入れ子マウントが無いことを確認する。
// - ManagedCsiMount: 上記の観測 + ディスクのシリアル番号照合 + ルートディレクトリの FD 固定
//   （managed-csi-root-directory.ts）を組み合わせ、毎回「操作の前後でマウントが同一か」を検証する。
// 利用元: managed-csi-file-worker.ts の startManagedCsiFileWorker()、
// managed-runtime-attestation-worker.ts（CSI ディスク付きコンテキストの起動時に new ManagedCsiMount）。
// 少しでも想定と違えば例外を投げて close() する「フェイルクローズド」設計。
import { constants, promises as fs, type BigIntStats } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { normalizeWorkspaceRelativePath } from './managed-workspace-binding.js';
import { ManagedContextMount } from './managed-context-worker.js';
import {
  ManagedCsiRootDirectory,
  ManagedCsiRootDirectoryCleanupError,
} from './managed-csi-root-directory.js';
import {
  linuxDeviceNumber,
  type ManagedCsiMountReceipt,
} from './managed-csi-envelope.js';

const UNAVAILABLE = 'Managed CSI mount is unavailable.';
const MOUNTINFO_LIMIT = 1024 * 1024;

// 【補足】resolve() でルートから子ディレクトリを 1 段ずつ開いたときの記録。
// handle は開いた FD、address は /proc/self/fd/<親FD>/<名前> 形式のパス、stats は開く直前の lstat 結果。
// 後で verifyChildren() が「開いたものと名前で引いたものが同じ dev/ino か」を再確認するのに使う。
interface BorrowedDirectory {
  handle: FileHandle;
  address: string;
  stats: BigIntStats;
}

// 【補足】mountinfo から得たマウントの観測値。mountId は mountinfo 第 1 列のマウント ID、
// device は "major:minor" 形式のデバイス番号、source はマウント元デバイスのパス（/dev/nvmeXnY）。
export interface ManagedCsiMountObservation {
  readonly mountId: string;
  readonly device: string;
  readonly source: string;
}

/** ACK Disk profile: one complete writable ext4 NVMe mount without nested mounts. （ACK Disk プロファイル: 入れ子マウントを持たない、書き込み可能な ext4 NVMe マウントが丸ごと 1 つあること。） */
// 【補足】mountinfo の 1 行は空白区切りで
//   [0]マウントID [1]親ID [2]major:minor [3]ルート [4]マウントポイント [5]マウントオプション
//   [6..]任意フィールド "-" [fs種別] [マウント元] [スーパーブロックオプション]
// という形式（proc(5) 参照）。"-" の位置 separator から後ろがちょうど 3 フィールドであることを確認する。
// 検証内容: マウントルート配下の入れ子マウントがあれば拒否、マウントルートの行はちょうど 1 つ、
// ルート列が '/'（ファイルシステム全体をマウント = "complete"）、ext4、/dev/nvme*n* デバイス、
// マウント・スーパーブロック両方のオプションが rw。どれか 1 つでも外れれば UNAVAILABLE を投げる。
export function parseManagedCsiMount(
  mountinfo: string,
  mountRoot: string,
): ManagedCsiMountObservation {
  if (
    !isMountRoot(mountRoot) ||
    Buffer.byteLength(mountinfo) > MOUNTINFO_LIMIT ||
    mountinfo.includes('\r') ||
    mountinfo.includes('\0')
  ) {
    throw new Error(UNAVAILABLE);
  }
  let observed: ManagedCsiMountObservation | undefined;
  for (const line of mountinfo.split('\n')) {
    if (!line) continue;
    const fields = line.split(' ');
    const separator = fields.indexOf('-');
    if (separator < 6 || fields.length !== separator + 4) {
      throw new Error(UNAVAILABLE);
    }
    const target = unescapeField(fields[4]);
    if (target.startsWith(`${mountRoot}/`)) throw new Error(UNAVAILABLE);
    if (target !== mountRoot) continue;
    const source = unescapeField(fields[separator + 2]);
    if (
      observed !== undefined ||
      !/^[1-9][0-9]{0,9}$/.test(fields[0]) ||
      !/^(?:0|[1-9][0-9]{0,9}):(?:0|[1-9][0-9]{0,9})$/.test(fields[2]) ||
      BigInt(fields[0]) > 0xffff_ffffn ||
      unescapeField(fields[3]) !== '/' ||
      fields[separator + 1] !== 'ext4' ||
      !/^\/dev\/nvme(?:0|[1-9][0-9]*)n[1-9][0-9]*$/.test(source) ||
      !writable(fields[5]) ||
      !writable(fields[separator + 3])
    ) {
      throw new Error(UNAVAILABLE);
    }
    observed = Object.freeze({
      mountId: fields[0],
      device: fields[2],
      source,
    });
    try {
      linuxDeviceNumber(observed.device);
    } catch {
      throw new Error(UNAVAILABLE);
    }
  }
  if (observed === undefined) throw new Error(UNAVAILABLE);
  return observed;
}

/** A permanent local fence; this observer never obtains or transfers SQL ownership. （恒久的なローカルフェンス。この監視役は SQL の所有権を取得も移譲もしない。） */
// 【補足】ManagedContextMount（managed-context-worker.ts）を継承し、CSI ディスク向けの厳格な検証を足したクラス。
// 「フェンス」とは、一度でも異常を検知したら close() されて以後二度と利用可能に戻らないこと（permanent）。
// 【推測】「SQL の所有権」はコントロールプレーン側の DB に記録されるディスクの所有権（どのワーカーが
// 使ってよいか）を指し、このクラスはローカル観測だけを行いその管理には関与しない、という意味。
// `#name` は ECMAScript のプライベートフィールド（Java の private に近いが実行時にも隠蔽される）。
export class ManagedCsiMount extends ManagedContextMount {
  readonly #mountRoot: string;
  readonly #serial: string;
  #pinned: string | undefined;
  #closed = false;
  readonly #observations = new Set<Promise<void>>();
  #directory: Promise<ManagedCsiRootDirectory> | undefined;
  #closing: Promise<void> | undefined;
  #closeFailure: AggregateError | undefined;

  // 【補足】trustedDiskSerial は boot 文書で渡される「信頼できる」ディスクシリアル番号。
  // 実際にマウントされているデバイスの /sys/.../serial と照合し、別ディスクの取り違えを防ぐ。
  constructor(mountRoot: string, trustedDiskSerial: string) {
    super(mountRoot);
    if (
      !isMountRoot(mountRoot) ||
      !/^[A-Za-z0-9._:-]{1,128}$/.test(trustedDiskSerial)
    ) {
      throw new Error(UNAVAILABLE);
    }
    this.#mountRoot = mountRoot;
    this.#serial = trustedDiskSerial;
  }

  // 【補足】close されておらず、かつ一度は検証に成功して識別情報が固定（pinned）されていれば利用可能。
  override get isAvailable(): boolean {
    return !this.#closed && this.#pinned !== undefined;
  }

  // 【補足】検証だけ行い、マウントの受領証（receipt: mountId/device/source/serial/rootDevice/rootInode）を返す。
  async observe(): Promise<ManagedCsiMountReceipt> {
    return this.withVerifiedRoot(async (_handle, receipt) => receipt);
  }

  // 【補足】ワーカー退役（finalize）時の在庫確認用に、受付状態・実行中操作数・close 失敗の有無・
  // ルートディレクトリの状態を返す。呼び出し元: managed-csi-file-composer.ts の retirementInventory /
  // retirementCloseInspection（finalize 時の在庫確認）。
  async retirementInspection() {
    const root = await this.#directory;
    if (!root) throw new Error(UNAVAILABLE);
    return {
      admissionClosed: this.#closed,
      pendingOperations: this.#observations.size,
      closeFailed: this.#closeFailure !== undefined,
      root: root.retirementInspection(),
    };
  }

  // 【補足】マウントを検証した状態で operation を実行する中核メソッド。手順:
  //   1. close 済み、または Linux 以外なら即拒否（/proc や /sys に依存するため）
  //   2. kernelObservation() で mountinfo とシリアル番号を観測（before）
  //   3. 初回だけルートディレクトリを FD で開いて固定（??= で Promise をキャッシュ）
  //   4. ルートディレクトリの検証付きで、前後に inspect() を挟んで operation を実行
  // 実行中の呼び出しは #observations に登録され、close() はそれらの完了を待つ。
  // `let complete!:` の `!` は「代入前に使われない」ことをコンパイラに約束する明確な代入アサーション。
  async withVerifiedRoot<T>(
    operation: (
      handle: FileHandle,
      receipt: ManagedCsiMountReceipt,
    ) => Promise<T>,
  ): Promise<T> {
    if (this.#closed || process.platform !== 'linux') {
      void this.close().catch(() => {});
      throw new Error(UNAVAILABLE);
    }
    let complete!: () => void;
    const pending = new Promise<void>((resolve) => {
      complete = resolve;
    });
    this.#observations.add(pending);
    try {
      const before = await this.kernelObservation();
      let directory: ManagedCsiRootDirectory;
      try {
        this.#directory ??= ManagedCsiRootDirectory.open(
          this.#mountRoot,
          linuxDeviceNumber(before.device),
        );
        directory = await this.#directory;
      } catch {
        void this.close().catch(() => {});
        throw new Error(UNAVAILABLE);
      }
      try {
        return await directory.withVerifiedDirectory(async (handle) => {
          const receipt = await this.inspect(before, directory);
          try {
            return await operation(handle, receipt);
          } finally {
            await this.inspect(before, directory);
          }
        });
      } catch (error) {
        if (!directory.isAvailable) void this.close().catch(() => {});
        throw error;
      }
    } finally {
      this.#observations.delete(pending);
      complete();
    }
  }

  // 【補足】冪等な終了処理。#closed を立てて新規受付を止め、実行中の観測の完了を待ってから
  // ルートディレクトリの FD を閉じる。ルートディレクトリの open 自体が失敗していた場合は、
  // その後片付けの失敗（ManagedCsiRootDirectoryCleanupError）だけを伝播し、通常の open 失敗は無視する。
  close(): Promise<void> {
    this.#closed = true;
    this.#closing ??= (async () => {
      await Promise.all(this.#observations);
      try {
        await this.#directory?.then(
          (directory) => directory.close(),
          (error: unknown) => {
            if (error instanceof ManagedCsiRootDirectoryCleanupError)
              throw error;
          },
        );
      } catch (error) {
        if (this.#closeFailure)
          throw new AggregateError([this.#closeFailure, error], UNAVAILABLE);
        throw error;
      }
      if (this.#closeFailure) throw this.#closeFailure;
    })();
    return this.#closing;
  }

  // 【補足】ワークスペース相対パス cwdRelative（例: 'src/app'）を、マウントルート配下の絶対パスに解決する。
  // 文字列のパス結合ではなく、親ディレクトリの FD を起点に /proc/self/fd/<fd>/<名前> を O_NOFOLLOW で
  // 1 段ずつ開くことで、途中にシンボリックリンクを挟んだ脱出（パストラバーサル）や、検証と使用の間の
  // すり替え（TOCTOU）を防ぐ。各段で dev/ino が一致し同じデバイス上にあることを確認する。
  // 解決できない・検証に失敗した場合は例外ではなく undefined を返す（基底クラスと同じ契約）。
  override async resolve(cwdRelative: string): Promise<string | undefined> {
    try {
      if (normalizeWorkspaceRelativePath(cwdRelative) !== cwdRelative)
        return undefined;
      return await this.withVerifiedRoot(async (root, receipt) => {
        const children: BorrowedDirectory[] = [];
        try {
          let parent = root;
          for (const component of cwdRelative === '.'
            ? []
            : cwdRelative.split('/')) {
            const address = `/proc/self/fd/${parent.fd}/${component}`;
            const before = await fs.lstat(address, { bigint: true });
            const handle = await fs.open(
              address,
              constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
            );
            const child = { handle, address, stats: before };
            children.push(child);
            if (
              !sameDirectory(
                before,
                await handle.stat({ bigint: true }),
                receipt.rootDevice,
              )
            )
              throw new Error(UNAVAILABLE);
            parent = handle;
          }
          await fs.access(
            `/proc/self/fd/${parent.fd}`,
            constants.R_OK | constants.X_OK,
          );
          return cwdRelative === '.'
            ? this.#mountRoot
            : path.join(this.#mountRoot, ...cwdRelative.split('/'));
        } finally {
          try {
            await verifyChildren(children, receipt.rootDevice);
          } finally {
            await this.closeChildren(
              children.map(({ handle }) => handle).reverse(),
            );
          }
        }
      });
    } catch {
      return undefined;
    }
  }

  // 【補足】検証に成功したときだけマウントルートのパスを返す。失敗時は undefined。
  override async rootDirectory(): Promise<string | undefined> {
    try {
      return await this.withVerifiedRoot(async () => this.#mountRoot);
    } catch {
      return undefined;
    }
  }

  // 【補足】resolve() で開いた子ディレクトリの FD をすべて閉じる。1 つでも閉じられなければ
  // FD リークの可能性があるため、マウント全体を close して以後の利用を止める。
  private async closeChildren(handles: FileHandle[]): Promise<void> {
    const results = await Promise.allSettled(
      handles.map(async (handle) => handle.close()),
    );
    const errors = results.flatMap((result) =>
      result.status === 'rejected' ? [result.reason] : [],
    );
    if (errors.length > 0) {
      this.#closeFailure ??= new AggregateError(errors, UNAVAILABLE);
      // The current root borrow must leave before close can join it.
      // 現在のルート借用（withVerifiedRoot の実行中）が抜けるまで close は合流できないため、ここでは await しない。
      // 【補足】close() は #observations の完了を待つので、ここで await すると自分自身を待ってデッドロックする。
      void this.close().catch(() => {});
      throw this.#closeFailure;
    }
  }

  // 【補足】カーネルからの観測: /proc/self/mountinfo（上限 1MiB）を解析し、そのデバイスの
  // /sys/dev/block/<major:minor>/device/serial を読んで信頼済みシリアルと一致するか確認する。
  // 失敗したら close して UNAVAILABLE を投げる。
  private async kernelObservation(): Promise<ManagedCsiMountObservation> {
    try {
      const observation = parseManagedCsiMount(
        await readBounded('/proc/self/mountinfo', MOUNTINFO_LIMIT),
        this.#mountRoot,
      );
      const serial = await readBounded(
        `/sys/dev/block/${observation.device}/device/serial`,
        256,
      );
      if (this.#closed || serial.replace(/\n$/, '') !== this.#serial)
        throw new Error(UNAVAILABLE);
      return observation;
    } catch {
      void this.close().catch(() => {});
      throw new Error(UNAVAILABLE);
    }
  }

  // 【補足】操作の前後で呼ばれる整合性チェック。再観測した after が before と同一か、ルート FD の
  // デバイス番号がマウントのデバイスと一致するか、初回に固定した識別情報（#pinned）から変わっていないか
  // を確認する。初回成功時に #pinned を設定し、以後この識別情報から外れたら永久に利用不可にする。
  private async inspect(
    before: ManagedCsiMountObservation,
    directory: ManagedCsiRootDirectory,
  ): Promise<ManagedCsiMountReceipt> {
    const after = await this.kernelObservation();
    const identity = JSON.stringify([
      before.mountId,
      before.device,
      before.source,
      directory.rootDevice,
      directory.rootInode,
    ]);
    if (
      this.#closed ||
      directory.rootDevice !== linuxDeviceNumber(before.device) ||
      JSON.stringify(before) !== JSON.stringify(after) ||
      (this.#pinned !== undefined && this.#pinned !== identity)
    ) {
      void this.close().catch(() => {});
      throw new Error(UNAVAILABLE);
    }
    this.#pinned = identity;
    return Object.freeze({
      ...before,
      diskSerial: this.#serial,
      rootDevice: directory.rootDevice,
      rootInode: directory.rootInode,
    });
  }
}

// 【補足】resolve() 終了時に、開いた子ディレクトリそれぞれについて
// 「開く前の lstat」「FD に対する stat」「パスで引き直した lstat」の 3 つが同じディレクトリかを再確認する。
// 処理中にディレクトリが差し替えられていないことの確認。
async function verifyChildren(
  children: BorrowedDirectory[],
  device: string,
): Promise<void> {
  for (const child of children) {
    if (
      !sameDirectory(
        child.stats,
        await child.handle.stat({ bigint: true }),
        device,
      ) ||
      !sameDirectory(
        child.stats,
        await fs.lstat(child.address, { bigint: true }),
        device,
      )
    )
      throw new Error(UNAVAILABLE);
  }
}

// 【補足】両方がディレクトリで、dev（デバイス番号）と ino（inode 番号）が一致し、期待デバイス上にあるか。
// dev/ino は 64 ビットになりうるため bigint: true で取得した BigIntStats を使う。
function sameDirectory(
  left: BigIntStats,
  right: BigIntStats,
  device: string,
): boolean {
  return (
    left.isDirectory() &&
    right.isDirectory() &&
    left.dev.toString() === device &&
    right.dev === left.dev &&
    right.ino === left.ino
  );
}

// 【補足】マウントルートとして妥当な絶対パスか: '/' 始まり、2048 文字以内、バックスラッシュや
// 制御文字（C0/C1）・孤立サロゲートを含まない、空要素・'.'・'..' を含まない正規化済みパス。
function isMountRoot(value: string): boolean {
  return (
    value.startsWith('/') &&
    value.length <= 2048 &&
    !value.includes('\\') &&
    !Array.from(value).some(
      (char) =>
        char.charCodeAt(0) <= 31 ||
        (char.charCodeAt(0) >= 127 && char.charCodeAt(0) <= 159),
    ) &&
    !/[\ud800-\udfff]/u.test(value) &&
    value
      .slice(1)
      .split('/')
      .every((part) => part !== '' && part !== '.' && part !== '..')
  );
}

// 【補足】カンマ区切りのマウントオプションに 'rw' がちょうど 1 回あり、'ro' が無いこと。
function writable(options: string): boolean {
  const fields = options.split(',');
  return (
    fields.filter((field) => field === 'rw').length === 1 &&
    !fields.includes('ro')
  );
}

// 【補足】mountinfo ではパス中の空白・タブ・改行・バックスラッシュが 8 進エスケープ
// （\040, \011, \012, \134）で表現される。それ以外のバックスラッシュがあれば不正として拒否し、
// 4 種類のエスケープだけを元の文字に戻す。
function unescapeField(value: string): string {
  if (/\\(?!040|011|012|134)/.test(value)) throw new Error(UNAVAILABLE);
  return value.replace(/\\(040|011|012|134)/g, (_, octal: string) =>
    String.fromCharCode(Number.parseInt(octal, 8)),
  );
}

// 【補足】ファイルを最大 limit バイトまで読み、UTF-8 として厳格（fatal: true = 不正バイトで例外）に
// デコードして返す。limit を 1 バイトでも超えたら例外。/proc 等の巨大・異常な内容への防御。
async function readBounded(file: string, limit: number): Promise<string> {
  const handle = await fs.open(file, 'r');
  try {
    const chunks: Buffer[] = [];
    let size = 0;
    while (size <= limit) {
      const buffer = Buffer.alloc(Math.min(8192, limit + 1 - size));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) {
        return new TextDecoder('utf-8', { fatal: true }).decode(
          Buffer.concat(chunks),
        );
      }
      chunks.push(buffer.subarray(0, bytesRead));
      size += bytesRead;
    }
    throw new Error(UNAVAILABLE);
  } finally {
    await handle.close();
  }
}
