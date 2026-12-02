/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CSI マウントされたディスク上で、AI ツール（read_file / write_file / edit）の
// ファイル I/O と、ファイル編集履歴のバックアップ保存を「改ざん・すり替えに強い」形で実装する
// バックエンド ManagedCsiFileBackend。core の FileSystemService（ツールのファイル読み書きの抽象）と
// RetainedFileHistoryStorage（履歴バックアップの保存先の抽象）の両方を実装する。
// 生成元: managed-csi-file-composer.ts の composeManagedCsiFiles()（ManagedCsiFileBackend.open）。
// 設計上の要点:
//   - パスは文字列で辿らず、親ディレクトリの FD を /proc/self/fd/<fd>/<name> 経由で 1 段ずつ開く
//     （O_NOFOLLOW でシンボリックリンクを拒否）。途中ですり替えられても検出できる。
//   - 開いた FD の stat と名前で引いた lstat の dev/ino（デバイス番号/inode）を突き合わせ、
//     操作の前後で同じ実体であることを繰り返し検証する。
//   - 履歴バックアップは <root>/.qwen-csi-file-history/<ownerSessionId>/ に置き、ツールからは
//     この予約ディレクトリに触れさせない。
//   - 想定外の状態を検出したら fault() で「故障状態」に入り、以後の操作をすべて拒否して自動 close する
//     （フェイルクローズド）。
import { createHash, randomUUID } from 'node:crypto';
import {
  constants,
  promises as fs,
  type BigIntStats,
  type Stats,
} from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import {
  encodeTextFileContentAsync,
  detectLineEnding,
  type CoreReadTextFileRequest,
  type CoreWriteTextFileRequest,
  type FileSystemService,
  type ReadTextFileResponse,
  type TextFileIo,
  type TextFileMutation,
  type TextFileObservation,
} from '@qwen-code/qwen-code-core/services/fileSystemService.js';
import type {
  FileHistoryBackup,
  RetainedFileHistoryStorage,
} from '@qwen-code/qwen-code-core/services/fileHistoryService.js';
import {
  digestFileReadSource,
  FileReadOpenError,
  readFileHandleBytes,
  type DescriptorFileReadSource,
  type FileReadRequest,
  type FileReadSource,
} from '@qwen-code/qwen-code-core/utils/file-read-source.js';
import { decodeBufferWithEncodingInfoAsync } from '@qwen-code/qwen-code-core/utils/fileUtils.js';
import { readTextContentRangeFromHandle } from '@qwen-code/qwen-code-core/utils/read-text-range.js';
import type { ManagedCsiMountReceipt } from './managed-csi-envelope.js';
import type { ManagedCsiMount } from './managed-csi-mount.js';

// 【補足】PREFIX: 履歴バックアップ用の予約ディレクトリ名（作業ルート直下）。
// DIR_FLAGS: ディレクトリを読み取り専用・ディレクトリ限定・シンボリックリンク非追従で開くフラグ。
// UUID: 所有セッション ID の形式（RFC 4122 系 UUID）。
const PREFIX = '.qwen-csi-file-history';
const UNAVAILABLE = 'Managed CSI file backend is unavailable.';
const DIR_FLAGS =
  constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// 【補足】開いたファイル/ディレクトリ 1 件分の記録。address は /proc/self/fd 経由の名前、
// stats は開いた時点の stat（BigInt 版。64 ビットの dev/ino やナノ秒時刻を精度を失わずに扱う）。
interface Entry {
  handle: FileHandle;
  address: string;
  stats: BigIntStats;
}

// 【補足】保持中バックアップファイルの「固定（pin）」情報。名前・dev/ino・サイズ・SHA-256・
// パーミッション（mode の下位 12 ビット）を記録し、後で中身や実体が変わっていないかを照合する。
// ManagedCsiWorkingPin は同様の情報を作業ファイル（ツールが編集するファイル）について記録したもの
// （退役時の棚卸し retirementInventory で使う。digest には "sha256:" 接頭辞が付く）。
export interface ManagedCsiBackupPin {
  readonly name: string;
  readonly device: string;
  readonly inode: string;
  readonly byteLength: number;
  readonly digest: string;
  readonly mode: number;
}

export interface ManagedCsiWorkingPin {
  readonly path: string;
  readonly device: string;
  readonly inode: string;
  readonly byteLength: number;
  readonly digest: string;
  readonly mode: number;
}

// 【補足】バックアップ作成の試み（attempt）。作成途中でも #attempts に登録しておき、
// ディレクトリ内の想定外ファイル検出（verifyStorage）や後片付けの対象にする。完了すると pin が入る。
interface Attempt {
  readonly name: string;
  handle?: FileHandle;
  stats?: BigIntStats;
  pin?: ManagedCsiBackupPin;
}

// 【補足】ツールが操作する作業ファイル 1 件のパス探索状態。
//   parents: 途中まで開けた親ディレクトリ群 / parent: 現在の最深の親ディレクトリ FD
//   missing: まだ存在しないパス要素（新規作成時に mkdir する分）/ leaf: 既存ファイルを開いた結果
//   owned: この操作で開いた FD（操作終了時に closeEphemeral で閉じる）
interface WorkingFile {
  readonly root: FileHandle;
  readonly receipt: ManagedCsiMountReceipt;
  readonly parents: Entry[];
  readonly owned: FileHandle[];
  parent: FileHandle;
  missing: string[];
  leaf?: Entry;
}

// 【補足】#xxx は ECMAScript のプライベートフィールド（Java の private に近いが、実行時にも外部から
// 一切アクセスできない真の非公開）。主な状態:
//   #directories: [0] = 予約ディレクトリ PREFIX、[1] = 所有セッション用ディレクトリ
//   #attempts: バックアップ名 → Attempt / #pending: 実行中の操作（idle 判定に使う）
//   #inventoryTail: 在庫（#attempts）に触る処理を直列化するための Promise チェーン
//   #binding: 初回の bind() 処理（一度だけ実行）/ #failure: 故障状態の原因（一度入ると戻らない）
export class ManagedCsiFileBackend
  implements FileSystemService, RetainedFileHistoryStorage
{
  readonly textFileIo: TextFileIo;
  readonly #directories: Entry[] = [];
  readonly #directoryHandles: FileHandle[] = [];
  readonly #attempts = new Map<string, Attempt>();
  readonly #pending = new Set<Promise<void>>();
  #inventoryTail: Promise<void> = Promise.resolve();
  #binding: Promise<void> | undefined;
  #receipt: ManagedCsiMountReceipt | undefined;
  #closed = false;
  #failure: Error | undefined;
  #closing: Promise<void> | undefined;

  // 【補足】コンストラクタは private で、生成は static open() 経由に限定する（非同期初期化のため）。
  // textFileIo は core のツール（write_file / edit）が「検査 → 書き込み」を 1 つの操作として
  // 行うためのインターフェースで、inspect / withMutation をこのクラスの実装に結び付けている。
  private constructor(
    readonly mount: ManagedCsiMount,
    readonly directory: string,
    readonly ownerSessionId: string,
  ) {
    this.textFileIo = {
      inspect: (file, signal) => this.inspect(file, signal),
      withMutation: <T>(
        file: string,
        signal: AbortSignal,
        operation: (mutation: TextFileMutation) => Promise<T>,
      ) => this.withMutation(file, signal, operation),
    };
  }

  // 【補足】バックエンドを開く。Linux 以外や不正なセッション ID は拒否。空の run() を 1 回実行して
  // 初回 bind（予約ディレクトリと所有ディレクトリの作成・検証）を済ませる。失敗時は close して再送出し、
  // close も失敗したら両方を AggregateError にまとめる。
  static async open(
    mount: ManagedCsiMount,
    ownerSessionId: string,
  ): Promise<ManagedCsiFileBackend> {
    if (process.platform !== 'linux' || !UUID.test(ownerSessionId))
      throw new Error(UNAVAILABLE);
    const directory = await mount.rootDirectory();
    if (!directory) throw new Error(UNAVAILABLE);
    const backend = new ManagedCsiFileBackend(mount, directory, ownerSessionId);
    try {
      await backend.run(async () => {});
      return backend;
    } catch (error) {
      try {
        await backend.close();
      } catch (closeError) {
        throw new AggregateError([error, closeError], UNAVAILABLE);
      }
      throw error;
    }
  }

  // 【補足】ドレイン（排出）状況の照会: 実行中操作数・故障しているか・クローズ済みか。
  // managed-csi-file-composer.ts の isActive() がツール実行可否の判定に使う。
  getDrainInspection(): {
    pendingOperations: number;
    blocked: boolean;
    closed: boolean;
  } {
    return {
      pendingOperations: this.#pending.size,
      blocked: this.#failure !== undefined,
      closed: this.#closed,
    };
  }

  // 【補足】保持中バックアップと履歴ディレクトリの観測値を返す。他の操作が実行中なら拒否する
  // （run() 内では自分自身が #pending に 1 件入るため、内部では size !== 1 で再確認している）。
  // 各バックアップは authenticate() で pin どおりか再検証してから返す。
  async observeRetained(): Promise<{
    backupDirectory: {
      volumeDevice: string;
      volumeInode: string;
      directoryDevice: string;
      directoryInode: string;
    };
    retainedBackups: ManagedCsiBackupPin[];
  }> {
    if (this.#pending.size)
      throw new Error('Retained observation requires an idle backend.');
    return this.run(async () => {
      const retainedBackups: ManagedCsiBackupPin[] = [];
      for (const name of [...this.#attempts.keys()].sort()) {
        const attempt = this.#attempts.get(name)!;
        await this.authenticate(attempt);
        retainedBackups.push({ ...attempt.pin! });
      }
      if (this.#pending.size !== 1)
        throw new Error('Retained observation requires an idle backend.');
      const directory = this.#directories[1];
      return {
        backupDirectory: {
          volumeDevice: this.#receipt!.rootDevice,
          volumeInode: this.#receipt!.rootInode,
          directoryDevice: directory.stats.dev.toString(),
          directoryInode: directory.stats.ino.toString(),
        },
        retainedBackups,
      };
    });
  }

  // 【補足】退役前の棚卸し。履歴が追跡する各作業ファイル（最大 4096 件）の pin（存在しなければ null）、
  // 保持中バックアップの観測値、開いているディレクトリ/バックアップ FD の一覧を返す。
  // 呼び出し元: managed-csi-file-composer.ts の retirementInventory()。
  async retirementInventory(paths: readonly string[]) {
    if (
      this.#pending.size ||
      this.#closed ||
      this.#failure ||
      paths.length > 4096
    )
      throw new Error('CSI retirement requires an idle, available backend.');
    const files: Array<{ path: string; pin: ManagedCsiWorkingPin | null }> = [];
    for (const file of [...paths].sort()) {
      const pin = await this.withWorkingFile(
        path.join(this.directory, file),
        async (source) =>
          source
            ? {
                path: file,
                device: String(source.stats.dev),
                inode: String(source.stats.ino),
                byteLength: source.stats.size,
                digest: `sha256:${await digestFileReadSource(source)}`,
                mode: source.stats.mode & 0o7777,
              }
            : null,
      );
      files.push({ path: file, pin });
    }
    const retained = await this.observeRetained();
    const directories = this.#directories.map((entry, index) => ({
      name: index === 0 ? 'prefix' : 'owner',
      fd: entry.handle.fd,
      device: entry.stats.dev.toString(),
      inode: entry.stats.ino.toString(),
    }));
    const backups = [...this.#attempts.values()]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((attempt) => {
        if (!attempt.handle || !attempt.stats || !attempt.pin)
          throw new Error(UNAVAILABLE);
        return {
          name: attempt.name,
          fd: attempt.handle.fd,
          device: attempt.stats.dev.toString(),
          inode: attempt.stats.ino.toString(),
        };
      });
    if (
      directories.length !== 2 ||
      [...directories, ...backups].some((entry) => entry.fd < 0)
    )
      throw new Error(UNAVAILABLE);
    return { retained, directories, backups, files };
  }

  // 【補足】退役のクローズ後確認用。まだ開いている FD（fd >= 0）の番号一覧を返す。
  // FileHandle は close 後に fd が -1 になるため、空なら全 FD が閉じられたことを意味する。
  retirementCloseInspection() {
    return {
      ...this.getDrainInspection(),
      openDescriptors: [
        ...this.#directoryHandles,
        ...[...this.#attempts.values()].flatMap((attempt) =>
          attempt.handle ? [attempt.handle] : [],
        ),
      ]
        .filter((handle) => handle.fd >= 0)
        .map((handle) => handle.fd)
        .sort((a, b) => a - b),
    };
  }

  // 【補足】クローズ。実行中操作の完了を待ってから、バックアップ FD とディレクトリ FD（逆順に並べる）を
  // Promise.allSettled でまとめて閉じる。
  // 故障原因があればエラー一覧の先頭に入れて AggregateError で通知する。??= により 2 回目以降は同じ Promise。
  close(): Promise<void> {
    this.#closed = true;
    this.#closing ??= (async () => {
      await Promise.all(this.#pending);
      const handles = [
        ...[...this.#attempts.values()].flatMap((attempt) =>
          attempt.handle ? [attempt.handle] : [],
        ),
        ...this.#directoryHandles.slice().reverse(),
      ];
      const results = await Promise.allSettled(
        handles.map(async (handle) => handle.close()),
      );
      const errors = results.flatMap((result) =>
        result.status === 'rejected' ? [result.reason] : [],
      );
      if (this.#failure) errors.unshift(this.#failure);
      if (errors.length) throw new AggregateError(errors, UNAVAILABLE);
    })();
    return this.#closing;
  }

  // 【補足】作業ファイルを読み取り専用で開き、ソース（存在しなければ null）を operation に渡す。
  // file はこのバックエンドの作業ディレクトリ配下の正規化済み絶対パスでなければならない。
  withWorkingFile<T>(
    file: string,
    operation: (source: DescriptorFileReadSource | null) => Promise<T>,
  ): Promise<T> {
    const components = this.components(file);
    return this.run((root, receipt) =>
      this.working(root, receipt, components, false, async (working) =>
        operation(working.leaf ? await this.source(working.leaf) : null),
      ),
    );
  }

  // 【補足】保持中バックアップを読み取り用に渡す（RetainedFileHistoryStorage の実装）。
  // 操作の前後で authenticate() し、読み取り中に中身が変わっていないことを保証する。
  withBackupFile<T>(
    name: string,
    operation: (source: DescriptorFileReadSource) => Promise<T>,
  ): Promise<T> {
    if (!validLeaf(name))
      return Promise.reject(new Error('Invalid retained backup name.'));
    return this.run(async () => {
      const attempt = this.#attempts.get(name);
      if (!attempt) throw this.fault(new Error('Unknown retained backup.'));
      await this.authenticate(attempt);
      try {
        return await operation(await this.backupSource(attempt));
      } finally {
        await this.authenticate(attempt);
      }
    });
  }

  // 【補足】作業ファイルのバックアップを作る（RetainedFileHistoryStorage の実装。ファイル履歴サービスが
  // 編集前に呼ぶ）。手順:
  //   1. 作業ファイルが存在しなければ backupFileName: null を返す（「元は無かった」という記録）。
  //   2. "<UUID>@v<version>" という名前で O_EXCL により新規作成（既存ファイルの上書きを防ぐ）。
  //   3. 64 KiB ずつ読みながら SHA-256 を計算しつつ書き込み、最後に元ファイルを再ハッシュして
  //      コピー中に元が変わっていないことを確認。
  //   4. mode をコピーし fsync（ファイルと親ディレクトリ）、同一 inode・サイズ一致・ハードリンク数 1 を確認。
  //   5. pin を作って authenticate()。途中の失敗はすべて fault()（故障状態へ）。
  createBackup(file: string, version: number): Promise<FileHistoryBackup> {
    const components = this.components(file);
    if (!Number.isSafeInteger(version) || version < 1)
      return Promise.reject(new Error('Invalid backup version.'));
    return this.run((root, receipt) =>
      this.working(root, receipt, components, false, async (working) => {
        if (!working.leaf)
          return { backupFileName: null, version, backupTime: new Date() };
        const source = await this.source(working.leaf);
        const name = `${randomUUID()}@v${version}`;
        const attempt: Attempt = { name };
        const address = this.backupAddress(name);
        try {
          await this.withInventory(async () => {
            this.#attempts.set(name, attempt);
            attempt.handle = await fs.open(
              address,
              constants.O_RDWR |
                constants.O_CREAT |
                constants.O_EXCL |
                constants.O_NOFOLLOW |
                constants.O_NONBLOCK,
              0o600,
            );
            attempt.stats = await attempt.handle.stat({ bigint: true });
            this.requireFile(attempt.stats, receipt.rootDevice);
          });
          const handle = attempt.handle!;
          const digest = createHash('sha256');
          const bytes = Buffer.allocUnsafe(64 * 1024);
          let position = 0;
          while (position < source.stats.size) {
            const { bytesRead } = await source.fileHandle.read(
              bytes,
              0,
              Math.min(bytes.length, source.stats.size - position),
              position,
            );
            if (bytesRead === 0)
              throw new Error('Source changed during backup.');
            const chunk = bytes.subarray(0, bytesRead);
            digest.update(chunk);
            await this.writeBytes(handle, chunk, position);
            position += bytesRead;
          }
          const rawDigest = digest.digest('hex');
          if ((await digestFileReadSource(source)) !== rawDigest)
            throw new Error('Source changed during backup.');
          await handle.chmod(source.stats.mode & 0o7777);
          await handle.sync();
          await this.#directories[1].handle.sync();
          const final = await handle.stat({ bigint: true });
          if (
            !sameInode(final, attempt.stats!) ||
            final.size !== BigInt(source.stats.size) ||
            final.nlink !== 1n
          )
            throw new Error(UNAVAILABLE);
          const pin = Object.freeze({
            name,
            device: final.dev.toString(),
            inode: final.ino.toString(),
            byteLength: source.stats.size,
            digest: rawDigest,
            mode: Number(final.mode & 0o7777n),
          });
          attempt.pin = pin;
          await this.authenticate(attempt);
          return { backupFileName: name, version, backupTime: new Date() };
        } catch (error) {
          throw this.fault(error);
        }
      }),
    );
  }

  // 【補足】core の file-read-source.ts の読み取り要求を処理する。ファイルが無い・ディレクトリ・
  // シンボリックリンク・権限不足は FileReadOpenError に包み、ツール側で通常の「開けない」エラーとして扱わせる。
  withReadFile<T>(
    request: FileReadRequest,
    operation: (source: FileReadSource) => Promise<T>,
  ): Promise<T> {
    request.signal?.throwIfAborted();
    return this.withWorkingFile(request.path, async (source) => {
      request.signal?.throwIfAborted();
      if (!source)
        throw new FileReadOpenError(
          Object.assign(new Error('File not found.'), { code: 'ENOENT' }),
        );
      return operation(source);
    }).catch((error: unknown) => {
      const code =
        error instanceof Error
          ? (error as NodeJS.ErrnoException).code
          : undefined;
      if (['EISDIR', 'ENOTDIR', 'ELOOP', 'EACCES'].includes(code ?? ''))
        throw new FileReadOpenError(error);
      throw error;
    });
  }

  // 【補足】テキスト読み取り。行オフセット・行数上限・出力バイト上限のいずれかが指定されたら
  // 範囲読み取り（readTextContentRangeFromHandle）、そうでなければ全体をデコードして返す。
  readTextFile(params: CoreReadTextFileRequest): Promise<ReadTextFileResponse> {
    return this.withWorkingFile(params.path, async (source) => {
      if (!source)
        throw Object.assign(new Error('File not found.'), { code: 'ENOENT' });
      if (
        (params.line ?? 0) > 0 ||
        Number.isFinite(params.limit) ||
        params.maxOutputBytes !== undefined
      ) {
        const { content, ...metadata } = await readTextContentRangeFromHandle(
          source.fileHandle,
          {
            fileSize: source.stats.size,
            offset: params.line ?? 0,
            limit: params.limit ?? Infinity,
            maxOutputBytes: params.maxOutputBytes ?? 256 * 1024,
            maxScanBytes: source.stats.size,
            signal: params.signal,
          },
        );
        return { content, _meta: metadata };
      }
      return this.text(source, params.signal);
    });
  }

  // 【補足】通常の書き込み API は意図的に無効化。書き込みは textFileIo.withMutation（検査と書き込みを
  // 同じ FD・同じ検証範囲で行う）経由に限定している。glob 検索（findFiles）も非対応。
  // 戻り値型 never は「決して正常に戻らない」ことを表す。
  async writeTextFile(_params: CoreWriteTextFileRequest): Promise<never> {
    throw new Error(
      'Managed CSI text writes require the scoped mutation writer.',
    );
  }

  findFiles(_fileName: string, _searchPaths: readonly string[]): string[] {
    throw new Error('Managed CSI file tools do not support pathname glob.');
  }

  // 【補足】textFileIo.inspect の実装。ファイルの現在内容と stat、または missing を返す。
  private inspect(
    file: string,
    signal?: AbortSignal,
  ): Promise<TextFileObservation> {
    signal?.throwIfAborted();
    return this.withWorkingFile(file, async (source) =>
      source
        ? {
            kind: 'file',
            response: await this.text(source, signal),
            stats: source.stats,
          }
        : { kind: 'missing' },
    );
  }

  // 【補足】textFileIo.withMutation の実装。書き込み可能モードで作業ファイルを開き、元の内容（original）と
  // 1 回だけ使える write 関数を operation に渡す。write は operation 実行中かつ同じパスに対してのみ有効。
  // `void write.catch(() => {})` は未処理 rejection 警告を抑えるためで、エラー自体は呼び出し側に返る。
  // finally で write の完了を待ってから作業ファイルの検証・FD クローズに進む。
  private withMutation<T>(
    file: string,
    signal: AbortSignal,
    operation: (mutation: TextFileMutation) => Promise<T>,
  ): Promise<T> {
    const components = this.components(file);
    signal.throwIfAborted();
    return this.run((root, receipt) =>
      this.working(root, receipt, components, true, async (working) => {
        const source = working.leaf ? await this.source(working.leaf) : null;
        const original: TextFileObservation = source
          ? {
              kind: 'file',
              response: await this.text(source, signal),
              stats: source.stats,
            }
          : { kind: 'missing' };
        let active = true;
        let write: Promise<Stats> | undefined;
        try {
          return await operation({
            original,
            write: (params) => {
              if (!active || write || params.path !== file)
                return Promise.reject(
                  new Error('CSI mutation writer is not available.'),
                );
              write = this.commit(working, params, signal);
              void write.catch(() => {});
              return write;
            },
          });
        } finally {
          active = false;
          await write;
        }
      }),
    );
  }

  // 【補足】実際の書き込み。手順:
  //   1. 内容を元のエンコーディング等（_meta）に従ってバイト列化。
  //   2. 既存ファイルなら、ロールバック用に元のバイト列を読み、読む前後で実体が不変か確認。
  //      新規なら、途中の不足ディレクトリを mkdir（0o700）し、ファイルを O_EXCL で作成（0o600）。
  //   3. バックアップと同一 inode でないこと（checkAlias）を確認してから、先頭から書き込み・切り詰め・fsync。
  //   4. inode・mode・サイズが期待どおりか確認して新しい stat を返す。
  // 失敗時のロールバック: 既存ファイルなら元のバイト列を書き戻し、新規なら unlink する。
  // ロールバック自体が失敗したら AggregateError で故障状態へ。中断（AbortSignal）による失敗は
  // ロールバック後にそのまま再送出し、故障扱いにしない。
  // 【補足】途中で mkdir したディレクトリはロールバックで削除されない（ファイルのみ戻す）。
  private async commit(
    working: WorkingFile,
    params: CoreWriteTextFileRequest,
    signal: AbortSignal,
  ): Promise<Stats> {
    signal.throwIfAborted();
    const bytes = await encodeTextFileContentAsync(
      params.path,
      params.content,
      params._meta,
    );
    signal.throwIfAborted();
    let original: Buffer | undefined;
    let changed = false;
    const originalName = working.missing.at(-1);
    try {
      if (working.leaf) {
        await this.verifyEntry(working.leaf, true);
        original = await readFileHandleBytes(
          working.leaf.handle,
          Number(working.leaf.stats.size),
          signal,
        );
        if (BigInt(original.length) !== working.leaf.stats.size)
          throw new Error(UNAVAILABLE);
        await this.verifyEntry(working.leaf, true);
      } else {
        if (await this.lstat(addressOf(working.parent, working.missing[0])))
          throw new Error('CSI target appeared before mutation.');
        while (working.missing.length > 1) {
          const component = working.missing[0];
          const address = addressOf(working.parent, component);
          await fs.mkdir(address, { mode: 0o700 });
          const entry = await this.openDirectory(
            address,
            working.receipt.rootDevice,
            working.owned,
          );
          working.parents.push(entry);
          await entry.handle.sync();
          await working.parent.sync();
          working.parent = entry.handle;
          working.missing.shift();
        }
        const address = addressOf(working.parent, working.missing[0]);
        const handle = await fs.open(
          address,
          constants.O_RDWR |
            constants.O_CREAT |
            constants.O_EXCL |
            constants.O_NOFOLLOW |
            constants.O_NONBLOCK,
          0o600,
        );
        working.owned.push(handle);
        const stats = await handle.stat({ bigint: true });
        this.requireFile(stats, working.receipt.rootDevice);
        working.leaf = { handle, address, stats };
        working.missing = [];
        changed = true;
      }
      const leaf = working.leaf;
      await this.checkAlias(leaf.stats);
      changed = true;
      await this.writeBytes(leaf.handle, bytes, 0, signal);
      await leaf.handle.truncate(bytes.length);
      await leaf.handle.sync();
      await working.parent.sync();
      const committed = await leaf.handle.stat({ bigint: true });
      if (
        !sameInode(leaf.stats, committed) ||
        committed.mode !== leaf.stats.mode ||
        committed.size !== BigInt(bytes.length)
      )
        throw new Error(UNAVAILABLE);
      leaf.stats = committed;
      await this.verifyEntry(leaf, true);
      return (await this.source(leaf)).stats;
    } catch (error) {
      if (changed && working.leaf) {
        try {
          const leaf = working.leaf;
          const named = await fs.lstat(leaf.address, { bigint: true });
          const opened = await leaf.handle.stat({ bigint: true });
          if (
            !named.isFile() ||
            !sameInode(leaf.stats, named) ||
            !sameInode(leaf.stats, opened) ||
            named.mode !== leaf.stats.mode ||
            opened.mode !== leaf.stats.mode
          )
            throw new Error(UNAVAILABLE);
          await this.checkAlias(opened);
          if (original) {
            await this.writeBytes(leaf.handle, original, 0);
            await leaf.handle.truncate(original.length);
            await leaf.handle.sync();
            leaf.stats = await leaf.handle.stat({ bigint: true });
            await this.verifyEntry(leaf, true);
          } else {
            await fs.unlink(leaf.address);
            working.leaf = undefined;
            working.missing = [originalName!];
          }
          await working.parent.sync();
        } catch (rollbackError) {
          throw this.fault(
            new AggregateError(
              [error, rollbackError],
              'CSI write rollback failed.',
            ),
          );
        }
      }
      if (signal.aborted && error === signal.reason) throw error;
      throw this.fault(error);
    }
  }

  // 【補足】ファイル全体を読み、文字コード（BOM 含む）を判定してデコードし、行末形式・行数などの
  // メタ情報を付けて返す。読めたバイト数が stat のサイズと違えば読み取り中の変更として故障扱い。
  private async text(
    source: DescriptorFileReadSource,
    signal?: AbortSignal,
  ): Promise<ReadTextFileResponse> {
    const bytes = await readFileHandleBytes(
      source.fileHandle,
      source.stats.size,
      signal,
    );
    if (bytes.length !== source.stats.size)
      throw this.fault(new Error('CSI file changed while reading.'));
    const { content, encoding, bom } =
      await decodeBufferWithEncodingInfoAsync(bytes);
    signal?.throwIfAborted();
    return {
      content,
      _meta: {
        encoding,
        bom,
        lineEnding: detectLineEnding(content),
        originalLineCount: content.split('\n').length,
        originalLineCountExact: true,
        truncatedByBytes: false,
      },
    };
  }

  // 【補足】絶対パスを作業ディレクトリからの相対要素に分解する。正規化されていないパス、
  // ディレクトリ外のパス、不正な要素名、予約ディレクトリ（PREFIX）配下は拒否する。
  private components(file: string): string[] {
    if (
      !path.isAbsolute(file) ||
      path.resolve(file) !== file ||
      !file.startsWith(this.directory + '/')
    )
      throw new Error('CSI file path is not canonical.');
    const components = file.slice(this.directory.length + 1).split('/');
    if (!components.every(validLeaf) || components[0] === PREFIX)
      throw new Error('CSI file path is reserved or invalid.');
    return components;
  }

  // 【補足】全操作の共通ラッパー。
  //   1. クローズ済み・故障中なら即拒否。
  //   2. 実行中操作として #pending に登録（close() や idle 判定がこれを待つ）。
  //   3. マウントルートが検証済みの間（withVerifiedRoot）に、初回 bind・ストレージ検証・操作・
  //      再度のストレージ検証を行う。
  //   4. 例外時、操作以外の箇所（検証や bind）での失敗、マウント喪失、I/O 系の致命的エラー
  //      （EIO / ENOSPC / ESTALE など）なら故障状態にする。操作自体の通常エラー（ENOENT 等）は故障にしない。
  // `let complete!: () => void` の ! は「確実に代入される」ことをコンパイラに伝える明確な代入アサーション。
  private async run<T>(
    operation: (
      root: FileHandle,
      receipt: ManagedCsiMountReceipt,
    ) => Promise<T>,
  ): Promise<T> {
    if (this.#closed || this.#failure)
      throw this.#failure ?? new Error(UNAVAILABLE);
    let complete!: () => void;
    const pending = new Promise<void>((resolve) => {
      complete = resolve;
    });
    this.#pending.add(pending);
    let operationFailed = false;
    try {
      return await this.mount.withVerifiedRoot(async (root, receipt) => {
        this.#binding ??= this.bind(root, receipt);
        await this.#binding;
        await this.verifyStorage();
        try {
          return await operation(root, receipt);
        } catch (error) {
          operationFailed = true;
          throw error;
        } finally {
          await this.verifyStorage();
        }
      });
    } catch (error) {
      const code =
        error instanceof Error
          ? (error as NodeJS.ErrnoException).code
          : undefined;
      if (
        !operationFailed ||
        this.mount.isAvailable === false ||
        ['EIO', 'ENOSPC', 'EDQUOT', 'ENODEV', 'ESTALE', 'EBADF'].includes(
          code ?? '',
        )
      )
        this.fault(error);
      throw error;
    } finally {
      this.#pending.delete(pending);
      complete();
    }
  }

  // 【補足】初回のみ実行される結び付け処理。予約ディレクトリ（無ければ作成）と所有セッション用
  // ディレクトリ（必ず新規作成。既存なら mkdir が失敗する）を開いて保持し、後者が空であることを確認する。
  // つまり 1 つのセッションにつき履歴ディレクトリの初期化は 1 回きりで、再利用は許さない。
  private async bind(
    root: FileHandle,
    receipt: ManagedCsiMountReceipt,
  ): Promise<void> {
    this.#receipt = receipt;
    try {
      const prefixAddress = addressOf(root, PREFIX);
      if (!(await this.lstat(prefixAddress))) {
        await fs.mkdir(prefixAddress, { mode: 0o700 });
        await root.sync();
      }
      const prefix = await this.openDirectory(
        prefixAddress,
        receipt.rootDevice,
        this.#directoryHandles,
      );
      this.#directories.push(prefix);
      const ownerAddress = addressOf(prefix.handle, this.ownerSessionId);
      await fs.mkdir(ownerAddress, { mode: 0o700 });
      await prefix.handle.sync();
      const owner = await this.openDirectory(
        ownerAddress,
        receipt.rootDevice,
        this.#directoryHandles,
      );
      this.#directories.push(owner);
      await owner.handle.sync();
      if ((await fs.readdir(`/proc/self/fd/${owner.handle.fd}`)).length)
        throw new Error(
          'CSI history initial bind requires an empty directory.',
        );
    } catch (error) {
      throw this.fault(error);
    }
  }

  // 【補足】履歴ストレージ全体の検証（各操作の前後で実行）。保持ディレクトリが同じ実体のままで、
  // 所有ディレクトリ内のファイル名集合が #attempts と完全一致し、各バックアップの名前と FD が
  // 同じ inode を指していることを確認する。想定外のファイルが増えていれば故障扱い。
  private verifyStorage(): Promise<void> {
    return this.withInventory(async () => {
      try {
        if (this.#failure) throw this.#failure;
        for (const directory of this.#directories)
          await this.verifyEntry(directory, false);
        const owner = this.#directories[1];
        const names = (
          await fs.readdir(`/proc/self/fd/${owner.handle.fd}`)
        ).sort();
        const expected = [...this.#attempts.keys()].sort();
        if (
          names.length !== expected.length ||
          names.some((name, i) => name !== expected[i])
        )
          throw new Error('CSI history contains unknown or missing leaves.');
        for (const attempt of this.#attempts.values()) {
          if (!attempt.handle || !attempt.stats)
            throw new Error('CSI backup registration is incomplete.');
          const named = await fs.lstat(this.backupAddress(attempt.name), {
            bigint: true,
          });
          const opened = await attempt.handle.stat({ bigint: true });
          this.requireFile(named, this.#receipt!.rootDevice);
          if (
            !sameInode(named, attempt.stats) ||
            !sameInode(opened, attempt.stats)
          )
            throw new Error(UNAVAILABLE);
        }
      } catch (error) {
        throw this.fault(error);
      }
    });
  }

  // 【補足】パス要素を 1 段ずつ FD ベースで辿って WorkingFile を作り、operation を実行する。
  //   - 存在する親ディレクトリは openDirectory で開き、履歴用ディレクトリと同一 inode なら拒否。
  //   - 途中で存在しない要素があればそこで打ち切り、残りを missing に入れる（新規作成用）。
  //   - 末端ファイルが存在すれば、lstat と開いた FD の stat が一致すること、バックアップの別名
  //     （ハードリンク）でないことを確認して leaf にする。
  // finally で、操作後も構造が変わっていないか検証（verifyWorking）し、開いた FD を逆順に閉じる。
  private async working<T>(
    root: FileHandle,
    receipt: ManagedCsiMountReceipt,
    components: string[],
    writable: boolean,
    operation: (working: WorkingFile) => Promise<T>,
  ): Promise<T> {
    const working: WorkingFile = {
      root,
      receipt,
      parent: root,
      parents: [],
      owned: [],
      missing: components,
    };
    let observed = false;
    try {
      for (let index = 0; index < components.length - 1; index++) {
        const address = addressOf(working.parent, components[index]);
        if (!(await this.lstat(address))) break;
        const entry = await this.openDirectory(
          address,
          receipt.rootDevice,
          working.owned,
        );
        if (
          this.#directories.some((directory) =>
            sameInode(directory.stats, entry.stats),
          )
        )
          throw this.fault(
            new Error('CSI retained directory alias is forbidden.'),
          );
        working.parents.push(entry);
        working.parent = entry.handle;
        working.missing = components.slice(index + 1);
      }
      if (working.missing.length === 1) {
        const address = addressOf(working.parent, working.missing[0]);
        const before = await this.lstat(address);
        if (before) {
          this.requireFile(before, receipt.rootDevice);
          const handle = await fs.open(
            address,
            (writable ? constants.O_RDWR : constants.O_RDONLY) |
              constants.O_NOFOLLOW |
              constants.O_NONBLOCK,
          );
          working.owned.push(handle);
          const opened = await handle.stat({ bigint: true });
          if (!stableFile(before, opened))
            throw this.fault(new Error(UNAVAILABLE));
          await this.checkAlias(opened);
          working.leaf = { handle, address, stats: opened };
          working.missing = [];
        }
      }
      observed = true;
      return await operation(working);
    } finally {
      try {
        if (observed) await this.verifyWorking(working);
        else
          for (const parent of working.parents)
            await this.verifyEntry(parent, false);
      } finally {
        await this.closeEphemeral(working.owned.reverse());
      }
    }
  }

  // 【補足】操作後の作業ファイル検証。leaf があれば実体・内容メタ情報が不変か、無ければ
  // 「存在しないはずのパス」に何も出現していないかを確認し、親ディレクトリ群も再検証する。
  private async verifyWorking(working: WorkingFile): Promise<void> {
    if (working.leaf) {
      await this.verifyEntry(working.leaf, true);
      await this.checkAlias(working.leaf.stats);
    } else if (await this.lstat(addressOf(working.parent, working.missing[0])))
      throw this.fault(
        new Error('CSI missing path changed during observation.'),
      );
    for (const parent of working.parents) await this.verifyEntry(parent, false);
  }

  // 【補足】ディレクトリを安全に開く。lstat でディレクトリかつ元のデバイス上にあることを確認し、
  // O_NOFOLLOW で開いた後の stat と同一 inode であることを確認（lstat と open の間のすり替え対策）。
  // シンボリックリンクなら ELOOP、それ以外の非ディレクトリなら ENOTDIR のコードを付けて投げる。
  private async openDirectory(
    address: string,
    device: string,
    owned: FileHandle[],
  ): Promise<Entry> {
    const before = await fs.lstat(address, { bigint: true });
    if (!before.isDirectory())
      throw Object.assign(new Error('CSI path parent is not a directory.'), {
        code: before.isSymbolicLink() ? 'ELOOP' : 'ENOTDIR',
      });
    if (before.dev.toString() !== device)
      throw this.fault(new Error(UNAVAILABLE));
    const handle = await fs.open(address, DIR_FLAGS);
    owned.push(handle);
    try {
      const opened = await handle.stat({ bigint: true });
      if (!opened.isDirectory() || !sameInode(before, opened))
        throw new Error(UNAVAILABLE);
      return { handle, address, stats: opened };
    } catch (error) {
      throw this.fault(error);
    }
  }

  // 【補足】記録済みエントリの再検証。名前で引いた lstat と開いている FD の stat の両方が、
  // 記録時の stat と一致する（ファイルならサイズ・mode・mtime/ctime まで、ディレクトリなら inode）か確認。
  private async verifyEntry(entry: Entry, file: boolean): Promise<void> {
    try {
      const named = await fs.lstat(entry.address, { bigint: true });
      const opened = await entry.handle.stat({ bigint: true });
      if (
        file
          ? !stableFile(entry.stats, named) || !stableFile(entry.stats, opened)
          : !named.isDirectory() ||
            !opened.isDirectory() ||
            !sameInode(entry.stats, named) ||
            !sameInode(entry.stats, opened)
      )
        throw new Error(UNAVAILABLE);
    } catch (error) {
      throw this.fault(error);
    }
  }

  // 【補足】FD を core の読み取りソース（DescriptorFileReadSource）に変換する。
  // stat のサイズが記録値と違えば変更されたとみなして故障扱い。
  private async source(entry: Entry): Promise<DescriptorFileReadSource> {
    const stats = await entry.handle.stat();
    if (
      !Number.isSafeInteger(stats.size) ||
      stats.size < 0 ||
      BigInt(stats.size) !== entry.stats.size
    )
      throw this.fault(new Error(UNAVAILABLE));
    return { kind: 'descriptor', fileHandle: entry.handle, stats };
  }

  private async backupSource(
    attempt: Attempt,
  ): Promise<DescriptorFileReadSource> {
    return {
      kind: 'descriptor',
      fileHandle: attempt.handle!,
      stats: await attempt.handle!.stat(),
    };
  }

  // 【補足】保持中バックアップが pin どおりか認証する。FD と名前が同じ inode、通常ファイル、
  // サイズ・mode 一致、ハードリンク数 1（別名が作られていない）、内容の SHA-256 一致をすべて確認する。
  private async authenticate(attempt: Attempt): Promise<void> {
    try {
      const pin = attempt.pin;
      if (!pin || !attempt.handle || !attempt.stats)
        throw new Error('CSI retained backup is incomplete.');
      const opened = await attempt.handle.stat({ bigint: true });
      const named = await fs.lstat(this.backupAddress(attempt.name), {
        bigint: true,
      });
      this.requireFile(opened, pin.device);
      if (
        !sameInode(opened, attempt.stats) ||
        !sameInode(named, attempt.stats) ||
        !named.isFile() ||
        opened.size !== BigInt(pin.byteLength) ||
        named.size !== opened.size ||
        opened.mode !== named.mode ||
        Number(opened.mode & 0o7777n) !== pin.mode ||
        opened.nlink !== 1n ||
        (await digestFileReadSource(await this.backupSource(attempt))) !==
          pin.digest
      )
        throw new Error('CSI retained backup pin changed.');
    } catch (error) {
      throw this.fault(error);
    }
  }

  // 【補足】作業ファイルがバックアップファイルと同じ inode（ハードリンクによる別名）でないか確認する。
  // 別名を許すと、ツールの書き込みでバックアップが書き換えられてしまうため。
  private checkAlias(stats: BigIntStats): Promise<void> {
    return this.withInventory(async () => {
      if (
        [...this.#attempts.values()].some(
          (attempt) => attempt.stats && sameInode(attempt.stats, stats),
        )
      )
        throw this.fault(new Error('CSI retained backup alias is forbidden.'));
    });
  }

  // 【補足】#attempts（在庫）に関わる処理を直列化する簡易ミューテックス。前の処理の Promise に
  // then で繋ぎ、成功・失敗どちらでもチェーンが途切れないよう tail 側では例外を握りつぶす
  // （呼び出し元へ返す result 側には例外がそのまま伝わる）。故障中なら実行せずに拒否する。
  private withInventory<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#inventoryTail.then(() => {
      if (this.#failure) throw this.#failure;
      return operation();
    });
    this.#inventoryTail = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  // 【補足】通常ファイルであることを要求する。ディレクトリなら EISDIR、それ以外（シンボリックリンク等）は
  // ELOOP のコード付きで投げる（ツール側で分かりやすいエラーにするため）。さらに元のデバイス上にあり、
  // サイズが安全な整数範囲であることを確認し、違えば故障扱いにする。
  private requireFile(stats: BigIntStats, device: string): void {
    if (!stats.isFile())
      throw Object.assign(new Error('CSI tools require an ordinary file.'), {
        code: stats.isDirectory() ? 'EISDIR' : 'ELOOP',
      });
    if (
      stats.dev.toString() !== device ||
      stats.size < 0n ||
      stats.size > BigInt(Number.MAX_SAFE_INTEGER)
    ) {
      throw this.fault(
        Object.assign(
          new Error(
            'CSI tools require an ordinary file on the original device.',
          ),
          stats.isDirectory() ? { code: 'EISDIR' } : {},
        ),
      );
    }
  }

  private backupAddress(name: string): string {
    return addressOf(this.#directories[1].handle, name);
  }

  // 【補足】存在しなければ null を返す lstat。ENOENT 以外のエラーは故障扱い。
  private async lstat(address: string): Promise<BigIntStats | null> {
    try {
      return await fs.lstat(address, { bigint: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw this.fault(error);
    }
  }

  // 【補足】指定位置から全バイトを書き切るまで write を繰り返す（部分書き込み対策）。
  // 進まない・範囲外の書き込み量は異常として投げる。各ループで中断シグナルを確認する。
  private async writeBytes(
    handle: FileHandle,
    bytes: Buffer,
    position: number,
    signal?: AbortSignal,
  ): Promise<void> {
    let offset = 0;
    while (offset < bytes.length) {
      signal?.throwIfAborted();
      const { bytesWritten } = await handle.write(
        bytes,
        offset,
        bytes.length - offset,
        position + offset,
      );
      if (
        !Number.isSafeInteger(bytesWritten) ||
        bytesWritten <= 0 ||
        bytesWritten > bytes.length - offset
      )
        throw new Error('CSI file write did not progress.');
      offset += bytesWritten;
    }
    signal?.throwIfAborted();
  }

  // 【補足】1 回の操作で開いた一時的な FD をすべて閉じる。1 つでも失敗したら故障扱い。
  private async closeEphemeral(handles: FileHandle[]): Promise<void> {
    const results = await Promise.allSettled(
      handles.map(async (handle) => handle.close()),
    );
    const errors = results.flatMap((result) =>
      result.status === 'rejected' ? [result.reason] : [],
    );
    if (errors.length)
      throw this.fault(new AggregateError(errors, UNAVAILABLE));
  }

  // 【補足】故障状態へ移行する。最初のエラーだけを #failure に記録し（??=）、非同期で close() を開始する。
  // 戻り値は記録済みの故障原因なので、呼び出し側は `throw this.fault(e)` の形で使う
  // （2 回目以降は新しいエラーではなく最初の故障原因が投げられる点に注意）。
  private fault(error: unknown): Error {
    this.#failure ??= error instanceof Error ? error : new Error(String(error));
    void this.close().catch(() => {});
    return this.#failure;
  }
}

// 【補足】パス要素 1 つとして妥当か: 空・'.'・'..'・区切り文字（/ と \）・制御文字（0〜31, 127）を拒否。
function validLeaf(name: string): boolean {
  return (
    name.length > 0 &&
    name !== '.' &&
    name !== '..' &&
    !name.includes('/') &&
    !name.includes('\\') &&
    [...name].every(
      (character) =>
        character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127,
    )
  );
}
// 【補足】親ディレクトリ FD を起点にしたパス。/proc/self/fd/<fd> は開いているディレクトリそのものを指すので、
// 親の途中のパスがすり替えられても影響を受けない（Linux 専用）。
// sameInode: 同じデバイス・inode なら同一実体。stableFile: さらにサイズ・mode・mtime/ctime（ナノ秒）も不変。
function addressOf(parent: FileHandle, name: string): string {
  return `/proc/self/fd/${parent.fd}/${name}`;
}
function sameInode(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}
function stableFile(a: BigIntStats, b: BigIntStats): boolean {
  return (
    b.isFile() &&
    sameInode(a, b) &&
    a.size === b.size &&
    a.mode === b.mode &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  );
}
