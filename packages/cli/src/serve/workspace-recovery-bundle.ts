/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ワークスペースリカバリーの「ローカルバンドル」（ディスク上のディレクトリ）を
// 安全に作成・検証するためのファイル操作層。./workspace-recovery-worker.ts の runRecoveryWorker() から使われる。
// バンドルのディレクトリ構成:
//   workspace/            … 元ワークスペースのコピー（コピー自体は外部で行われ、ここでは元と比較・記録する）【推測】
//   file-history/<id>/    … セッションごとのファイル履歴（バックアップ）
//   authority/objects/    … SHA-256 名で保存する内容アドレス型（content-addressed）の blob
//   .w1-recovery/         … sessions.ndjson / assets.ndjson / manifest.json（メタデータ）
// 各ファイル・ディレクトリ・シンボリックリンクは BundleEntry（種類・パーミッション・サイズ・ダイジェスト）として
// 親プロセス（Java 側）の「asset」ストアに記録され、検証時は記録と実物を突き合わせる。
// セキュリティ上の要点: O_NOFOLLOW でシンボリックリンクを辿らない、ハードリンク（nlink !== 1）を拒否、
// ツリー外を指すシンボリックリンクや絶対パスのリンクを拒否、読み込み中の変更を検出する。

import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import {
  lstat,
  mkdir,
  open,
  opendir,
  readlink,
  realpath,
  rename,
  unlink,
} from 'node:fs/promises';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from 'node:path';

// 【補足】親プロセスへの RPC 呼び出し関数の型（実装は workspace-recovery-worker.ts の createRecoveryRpc）。
export type RecoveryRpc = (method: string, params: unknown) => Promise<unknown>;
// 【補足】バンドル内（または元ツリー内）の 1 エントリの記述。path はバンドルルートからの相対パス。
// file なら byteLength と digest（SHA-256）、symlink なら target（リンク先の相対パス）を持つ。
export interface BundleEntry {
  type: 'entry';
  path: string;
  entryType: 'file' | 'directory' | 'symlink';
  mode: number;
  byteLength?: number;
  digest?: string;
  target?: string;
}
// 【補足】publish() で書き出したファイル（ndjson 等）の索引: パス・チャンク（行）数・バイト数・ダイジェスト。
export interface BundleIndex {
  path: string;
  count: number;
  byteLength: number;
  digest: string;
}

// 【補足】SHA-256 の 16 進文字列を返す。
export function recoveryDigest(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

// 【補足】正規化 JSON（canonical JSON）を作る: オブジェクトのキーを再帰的にソートして直列化する。
// JSON.stringify はキーの挿入順に依存するため、そのまま比較すると同じ内容でも不一致になり得る。
// 記録済みメタデータと実測値の比較（recoveryJson(a) !== recoveryJson(b)）に多用される。
// undefined や関数など JSON にできない値は invalid_metadata 例外にする。
export function recoveryJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(recoveryJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${recoveryJson(record[key])}`)
      .join(',')}}`;
  }
  const result = JSON.stringify(value);
  if (result === undefined) throw new Error('invalid_metadata');
  return result;
}

// 【補足】asset（親に記録するメタデータ）のキーを、種類と識別子列から決定的に作る（バージョン文字列入りのハッシュ）。
// 例: recoveryAssetKey('entry', 'workspace/a.txt')。`...identity` は可変長引数（Java の String... に相当）。
export function recoveryAssetKey(type: string, ...identity: string[]): string {
  return recoveryDigest(
    JSON.stringify(['qwen-workspace-recovery-asset-v1', type, ...identity]),
  );
}

// 【補足】path が root 自身またはその配下にあるか（相対パスが '..' で始まらないか）を判定する。
function inside(root: string, path: string): boolean {
  const name = relative(root, path);
  return (
    name === '' ||
    (!isAbsolute(name) && name !== '..' && !name.startsWith('../'))
  );
}

// 【補足】バンドル内の相対パスとして安全か検証する（パストラバーサル対策）。
// 空・NUL 文字・絶対パス・空セグメント（'a//b'）・'.' や '..' を含むものは invalid_bundle_path。
function safeRelative(name: string): void {
  if (
    !name ||
    name.includes('\0') ||
    isAbsolute(name) ||
    name.split('/').some((part) => !part || part === '.' || part === '..')
  ) {
    throw new Error('invalid_bundle_path');
  }
}

// 【補足】ファイルを 1 MiB ずつ読みながら SHA-256 とバイト数を計算する。
// O_NOFOLLOW でシンボリックリンクを開かず、通常ファイルかつハードリンク数 1 のもののみ対象。
// 読み込み前後で size / mtime / ctime が変わっていたら file_changed_during_read（読み込み中に書き換えられた）。
async function fileDigest(
  path: string,
): Promise<{ byteLength: number; digest: string }> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.nlink !== 1)
      throw new Error('unsupported_file_type');
    const hash = createHash('sha256');
    const chunk = Buffer.alloc(1024 * 1024);
    let byteLength = 0;
    for (;;) {
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (!bytesRead) break;
      byteLength += bytesRead;
      hash.update(chunk.subarray(0, bytesRead));
    }
    const after = await handle.stat();
    if (
      before.size !== byteLength ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs
    ) {
      throw new Error('file_changed_during_read');
    }
    return { byteLength, digest: hash.digest('hex') };
  } finally {
    await handle.close();
  }
}

// 【補足】内部用: 扱えないエントリ（特殊ファイル、ハードリンク、外部を指すシンボリックリンク等）を表す例外。
// constructor 引数の `readonly entryPath` はパラメータプロパティ（宣言とフィールド代入を兼ねる TS 構文）。
class UnsupportedEntryError extends Error {
  constructor(
    code: string,
    readonly entryPath: string,
  ) {
    super(code);
  }
}

// 【補足】公開用: 元ワークスペースに、まだ記録（pin）されていない扱えないエントリがあったことを表す。
// ワーカーはこれを受けて capture を invalidate し、理由とパスを標準エラーに出す。
export class UnsupportedSourceEntryError extends Error {
  constructor(
    readonly entryPath: string,
    readonly reason: string,
  ) {
    super('unsupported_source_entry');
  }
}

// 【補足】root/name の 1 エントリを lstat（リンク自体の情報）で調べ、BundleEntry を作る。
// - ディレクトリ: 種類とパーミッションのみ。
// - 通常ファイル: fileDigest でサイズとダイジェストを付ける。
// - シンボリックリンク: 相対パスのリンクで、解決先が boundary（比較対象ツリーのルート）内にある場合のみ許可。
//   リンク切れ・ループ（ENOENT / ENOTDIR / ELOOP）も unsupported_symlink とする。
// - それ以外（デバイス・FIFO 等）: unsupported_file_type。
async function entry(
  root: string,
  name: string,
  boundary = root,
): Promise<BundleEntry> {
  safeRelative(name);
  const path = join(root, name);
  const stat = await lstat(path);
  const common = {
    type: 'entry' as const,
    path: name,
    mode: stat.mode & 0o7777,
  };
  if (stat.isDirectory()) return { ...common, entryType: 'directory' };
  if (stat.isFile()) {
    try {
      return { ...common, entryType: 'file', ...(await fileDigest(path)) };
    } catch (error) {
      if (error instanceof Error && error.message === 'unsupported_file_type')
        throw new UnsupportedEntryError(error.message, name);
      throw error;
    }
  }
  if (stat.isSymbolicLink()) {
    const target = await readlink(path);
    if (isAbsolute(target))
      throw new UnsupportedEntryError('unsupported_symlink', name);
    let resolved: string;
    try {
      resolved = await realpath(path);
    } catch (error) {
      if (
        ['ENOENT', 'ENOTDIR', 'ELOOP'].includes(
          (error as NodeJS.ErrnoException).code ?? '',
        ) &&
        (await lstat(path)).isSymbolicLink()
      )
        throw new UnsupportedEntryError('unsupported_symlink', name);
      throw error;
    }
    if (!inside(boundary, resolved))
      throw new UnsupportedEntryError('unsupported_symlink', name);
    return { ...common, entryType: 'symlink', target };
  }
  throw new UnsupportedEntryError('unsupported_file_type', name);
}

// 【補足】root/name 以下を深さ優先で再帰的に走査し、BundleEntry を順に返す非同期ジェネレーター。
// `yield*` は別のジェネレーターの出力をそのまま委譲する構文。boundary は既定でツリーのルート（シンボリックリンクの許容範囲）。
async function* tree(
  root: string,
  name: string,
  boundary = join(root, name),
): AsyncGenerator<BundleEntry> {
  const current = await entry(root, name, boundary);
  yield current;
  if (current.entryType !== 'directory') return;
  const directory = await opendir(join(root, name));
  for await (const child of directory) {
    yield* tree(root, `${name}/${child.name}`, boundary);
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

// 【補足】元ツリーの読み込みで出たエラーが「作業中に元が変化した（drift）」ことを示す種類かを判定する。
// ファイル消失・パス構造の変化・リンクループ、および読み込み中の変更や扱えないエントリの出現などが該当。
// 呼び出し側はこれを 'source_drift' エラーに変換し、capture を無効化する判断材料にする。
function sourceReadDrift(error: unknown): boolean {
  return (
    ['ENOENT', 'ENOTDIR', 'ELOOP'].includes(
      (error as NodeJS.ErrnoException).code ?? '',
    ) ||
    (error instanceof Error &&
      [
        'missing_bundle_asset',
        'file_changed_during_read',
        'unsupported_symlink',
        'unsupported_file_type',
        'invalid_source_root',
      ].includes(error.message))
  );
}

// 【補足】元ツリー（ワークスペースやファイル履歴）を走査する tree() のラッパー。
// 扱えないエントリが、まだ記録（pin）されていないパスなら UnsupportedSourceEntryError に変換する
// （＝元からサポート外のファイルがあった）。それ以外の drift 系エラーは 'source_drift' に変換する。
async function* sourceTree(
  root: string,
  unpinned?: (entryPath: string) => Promise<boolean>,
): AsyncGenerator<BundleEntry> {
  try {
    yield* tree(dirname(root), basename(root));
  } catch (error) {
    if (
      error instanceof UnsupportedEntryError &&
      (await unpinned?.(error.entryPath))
    )
      throw new UnsupportedSourceEntryError(error.entryPath, error.message);
    if (sourceReadDrift(error)) throw new Error('source_drift');
    throw error;
  }
}

async function sourceExists(path: string): Promise<boolean> {
  try {
    return await exists(path);
  } catch (error) {
    if (sourceReadDrift(error)) throw new Error('source_drift');
    throw error;
  }
}

// 【補足】ローカルディスク上のリカバリーバンドル 1 つを表すクラス。
// root: バンドルのルート（実パスであること）、operationId: 一時ファイル名に使う操作 ID、
// mode: capture（作成）/ verify（検証）、rpc: 親プロセスへの RPC（asset の記録・参照に使う）。
// メタデータの正（source of truth）は親側の asset ストアにあり、このクラスはディスク上の実物と突き合わせる役割。
export class LocalRecoveryBundle {
  constructor(
    readonly root: string,
    readonly operationId: string,
    readonly mode: 'capture' | 'verify',
    private readonly rpc: RecoveryRpc,
  ) {}

  // 【補足】バンドルの前提条件を検証し、capture 時は必要なディレクトリを準備する。
  //   1. バンドルルートが実パスのディレクトリであること。
  //   2. sourceRoot / historyRoot が正規化済み絶対パスで、バンドルと互いに入れ子でないこと（overlapping_roots）。
  //   3. capture 時は元ルートが実パスのディレクトリであることを確認。失敗した場合、既に記録済みの asset が
  //      あれば（以前の試行で見えていた元が消えた）source_drift とする。
  //   4. capture 時は file-history / authority / authority/objects / .w1-recovery を 0o700 で作成し、
  //      ディレクトリの entry を記録、前回の同じ操作 ID の一時ファイル（.partial-<id>）を削除する。
  //   5. verify 時は必要なディレクトリが全て揃っていることだけを確認する。
  async initialize(sourceRoot: string, historyRoot: string): Promise<void> {
    if ((await realpath(this.root)) !== this.root)
      throw new Error('invalid_bundle_root');
    if (!(await lstat(this.root)).isDirectory())
      throw new Error('invalid_bundle_root');
    for (const source of [sourceRoot, historyRoot]) {
      if (
        resolve(source) !== source ||
        inside(source, this.root) ||
        inside(this.root, source)
      )
        throw new Error('overlapping_roots');
      if (this.mode === 'capture') {
        try {
          if (source !== sourceRoot && !(await exists(source))) continue;
          if (
            (await realpath(source)) !== source ||
            !(await lstat(source)).isDirectory()
          )
            throw new Error('invalid_source_root');
        } catch (error) {
          if (
            source === sourceRoot &&
            sourceReadDrift(error) &&
            (await this.rpc('assetLookup', {
              key: recoveryAssetKey('entry', 'workspace'),
            })) !== null
          )
            throw new Error('source_drift');
          if (source === historyRoot && sourceReadDrift(error)) {
            let afterKey: string | null = null;
            do {
              const page = (await this.rpc('assetPage', { afterKey })) as {
                assets: Array<{ metadata: Record<string, unknown> }>;
                nextKey: string | null;
              };
              if (
                page.assets.some(
                  ({ metadata }) =>
                    metadata['type'] === 'entry' &&
                    typeof metadata['path'] === 'string' &&
                    metadata['path'].startsWith('file-history/'),
                )
              )
                throw new Error('source_drift');
              afterKey = page.nextKey;
            } while (afterKey !== null);
          }
          throw error;
        }
      }
    }
    if (inside(sourceRoot, historyRoot) || inside(historyRoot, sourceRoot))
      throw new Error('overlapping_roots');
    if (this.mode === 'capture') {
      for (const path of [
        'file-history',
        'authority',
        'authority/objects',
        '.w1-recovery',
      ]) {
        await mkdir(join(this.root, path), { mode: 0o700 }).catch(
          (error: NodeJS.ErrnoException) => {
            if (error.code !== 'EEXIST') throw error;
          },
        );
        if (!(await lstat(join(this.root, path))).isDirectory())
          throw new Error('invalid_bundle_path');
      }
      for (const path of ['file-history', 'authority', 'authority/objects'])
        await this.recordEntry(await entry(this.root, path));
      for (const name of [
        'sessions.ndjson',
        'assets.ndjson',
        'manifest.json',
      ]) {
        const temporary = join(
          this.root,
          '.w1-recovery',
          `${name}.partial-${this.operationId}`,
        );
        if (await exists(temporary)) {
          const stat = await lstat(temporary);
          if (!stat.isFile() || stat.nlink !== 1)
            throw new Error('invalid_temporary_file');
          await unlink(temporary);
        }
      }
    } else {
      for (const path of [
        'workspace',
        'file-history',
        'authority',
        'authority/objects',
        '.w1-recovery',
      ]) {
        if (!(await lstat(join(this.root, path))).isDirectory())
          throw new Error('invalid_bundle_path');
      }
    }
  }

  // 【補足】asset（メタデータ）を親に記録する。親（Java の persistence/.../WorkspaceRecoveryStore.asset()）は
  // 同じキーに既存の値があれば一致を確認し（不一致なら親側で asset_conflict エラー）、verify 時は capture 時に
  // 記録された値との一致も確認したうえで、受け取ったメタデータを返す。ワーカー側でも返された値が渡した値と
  // （正規化 JSON で）一致するか再確認し、不一致なら asset_conflict。同じキーに異なる内容を書かせない。
  async asset(
    type: string,
    identity: string[],
    metadata: unknown,
  ): Promise<void> {
    const key = recoveryAssetKey(type, ...identity);
    const saved = await this.rpc('asset', { key, metadata });
    if (recoveryJson(saved) !== recoveryJson(metadata))
      throw new Error('asset_conflict');
  }

  // 【補足】記録済み asset を取得する。無ければ（またはオブジェクトでなければ）missing_bundle_asset。
  async lookup(
    type: string,
    ...identity: string[]
  ): Promise<Record<string, unknown>> {
    const saved = await this.rpc('assetLookup', {
      key: recoveryAssetKey(type, ...identity),
    });
    if (saved === null || typeof saved !== 'object' || Array.isArray(saved))
      throw new Error('missing_bundle_asset');
    return saved as Record<string, unknown>;
  }

  private async recordEntry(value: BundleEntry): Promise<void> {
    await this.asset('entry', [value.path], value);
  }

  // 【補足】元ツリー sourceRoot と、バンドル内のコピー candidate（例: 'workspace'）を比較し、各エントリを記録する。
  //   1. 既に tree asset があれば（再試行時）recheckTree で元が変わっていないか確認。
  //      tree は無いが entry が一部記録済みなら、記録済みの各 entry が元と一致するか確認。
  //   2. 元ツリーを走査し、各エントリについて「記録済みなら一致すること」「コピー側に同じものがあること」を確認して記録。
  //   3. 逆方向に、コピー側にしか無いエントリが無いことを確認（元に無ければ snapshot_source_mismatch か source_drift）。
  //   4. 最後に件数入りの tree asset を記録する。
  // エラーの使い分け: source_drift = 元が作業中に変わった、snapshot_source_mismatch = コピーが元と一致しない。
  async compareTree(sourceRoot: string, candidate: string): Promise<void> {
    const candidateRoot = join(this.root, candidate);
    if (!(await lstat(candidateRoot)).isDirectory())
      throw new Error('missing_bundle_tree');
    if (
      (await this.rpc('assetLookup', {
        key: recoveryAssetKey('tree', candidate),
      })) !== null
    )
      await this.recheckTree(sourceRoot, candidate);
    else if (
      (await this.rpc('assetLookup', {
        key: recoveryAssetKey('entry', candidate),
      })) !== null
    ) {
      let afterKey: string | null = null;
      do {
        const page = (await this.rpc('assetPage', { afterKey })) as {
          assets: Array<{ metadata: Record<string, unknown> }>;
          nextKey: string | null;
        };
        for (const { metadata: saved } of page.assets) {
          const path = saved['path'];
          if (
            saved['type'] !== 'entry' ||
            typeof path !== 'string' ||
            !(path === candidate || path.startsWith(`${candidate}/`))
          )
            continue;
          let original: BundleEntry;
          try {
            original = await entry(
              dirname(sourceRoot),
              `${basename(sourceRoot)}${path.slice(candidate.length)}`,
              sourceRoot,
            );
          } catch (error) {
            if (sourceReadDrift(error)) throw new Error('source_drift');
            throw error;
          }
          if (recoveryJson(saved) !== recoveryJson({ ...original, path }))
            throw new Error('source_drift');
        }
        afterKey = page.nextKey;
      } while (afterKey !== null);
    }
    let count = 0;
    const unpinned = async (entryPath: string) =>
      (await this.rpc('assetLookup', {
        key: recoveryAssetKey(
          'entry',
          `${candidate}${entryPath.slice(basename(sourceRoot).length)}`,
        ),
      })) === null;
    // Symlink resolution is relative to the complete tree, not to each parent.
    // （シンボリックリンクの解決範囲は、各親ディレクトリではなくツリー全体を基準とする）
    for await (const original of sourceTree(sourceRoot, unpinned)) {
      const suffix = original.path.slice(basename(sourceRoot).length);
      const name = `${candidate}${suffix}`;
      const saved = await this.rpc('assetLookup', {
        key: recoveryAssetKey('entry', name),
      });
      if (
        saved !== null &&
        recoveryJson(saved) !== recoveryJson({ ...original, path: name })
      )
        throw new Error('source_drift');
      let copy: BundleEntry;
      try {
        copy = await entry(this.root, name, candidateRoot);
      } catch (error) {
        if (
          ['ENOENT', 'ENOTDIR'].includes(
            (error as NodeJS.ErrnoException).code ?? '',
          )
        )
          throw new Error('snapshot_source_mismatch');
        throw error;
      }
      if (recoveryJson({ ...original, path: name }) !== recoveryJson(copy))
        throw new Error('snapshot_source_mismatch');
      await this.recordEntry(copy);
      count++;
    }
    // Each candidate-only path must already have an original entry.
    // （コピー（candidate）側にあるパスは、それぞれ対応する元側のエントリを持っていなければならない＝コピーだけのパスは不可）
    for await (const copy of tree(this.root, candidate)) {
      const suffix = copy.path.slice(candidate.length);
      let original: BundleEntry;
      try {
        original = await entry(
          dirname(sourceRoot),
          `${basename(sourceRoot)}${suffix}`,
          sourceRoot,
        );
      } catch (error) {
        if (sourceReadDrift(error)) {
          const pinned = await this.rpc('assetLookup', {
            key: recoveryAssetKey('entry', copy.path),
          });
          throw new Error(
            pinned === null ? 'snapshot_source_mismatch' : 'source_drift',
          );
        }
        throw error;
      }
      if (recoveryJson({ ...original, path: copy.path }) !== recoveryJson(copy))
        throw new Error('snapshot_source_mismatch');
    }
    await this.asset('tree', [candidate], {
      type: 'tree',
      path: candidate,
      count,
    });
  }

  // 【補足】セッション 1 件分のファイル履歴（historyRoot/<sessionId>）を、バンドルの file-history/<sessionId> と比較・記録する。
  // 元が無い場合: 以前は記録されていた → source_drift、コピーだけ存在する → snapshot_source_mismatch。
  async history(sessionId: string, historyRoot: string): Promise<void> {
    safeRelative(sessionId);
    if (sessionId.includes('/')) throw new Error('invalid_session_id');
    const source = join(historyRoot, sessionId);
    const candidate = `file-history/${sessionId}`;
    if (await sourceExists(source)) await this.compareTree(source, candidate);
    else if (
      (await this.rpc('assetLookup', {
        key: recoveryAssetKey('entry', candidate),
      })) !== null
    )
      throw new Error('source_drift');
    else if (await exists(join(this.root, candidate)))
      throw new Error('snapshot_source_mismatch');
  }

  // 【補足】元ツリーを再走査し、すべてのエントリが記録済み entry と一致し、件数も tree asset と一致するか確認する。
  // capture の最後に呼ばれ、比較後に元が変更されていないこと（source_drift でないこと）を保証する。
  async recheckTree(sourceRoot: string, candidate: string): Promise<void> {
    let count = 0;
    for await (const original of sourceTree(sourceRoot)) {
      const name = `${candidate}${original.path.slice(basename(sourceRoot).length)}`;
      let saved: Record<string, unknown>;
      try {
        saved = await this.lookup('entry', name);
      } catch (error) {
        if (sourceReadDrift(error)) throw new Error('source_drift');
        throw error;
      }
      if (recoveryJson(saved) !== recoveryJson({ ...original, path: name }))
        throw new Error('source_drift');
      count++;
    }
    const expected = await this.lookup('tree', candidate);
    if (count !== expected['count']) throw new Error('source_drift');
  }

  // 【補足】ファイル履歴版の再確認。元が存在すれば recheckTree、存在しないのに記録があれば source_drift。
  async recheckHistory(sessionId: string, historyRoot: string): Promise<void> {
    safeRelative(sessionId);
    if (sessionId.includes('/')) throw new Error('invalid_session_id');
    const source = join(historyRoot, sessionId);
    const candidate = `file-history/${sessionId}`;
    const saved = await this.rpc('assetLookup', {
      key: recoveryAssetKey('entry', candidate),
    });
    if (await sourceExists(source)) await this.recheckTree(source, candidate);
    else if (saved !== null) throw new Error('source_drift');
  }

  // 【補足】ワークスペース移行時、root（移行元または移行先）が記録済みの candidate ツリーと一致するか検証する。
  // marker 指定時（移行先）は、workspace/.qwen-managed-storage.json だけは移行で書き換わる想定なので、
  // 元と異なる場合は marker の digest / byteLength で上書きした期待値と比較する。
  // 不一致は移行先なら migration_tree_mismatch、移行元なら source_drift。
  async verifyMigrationTree(
    root: string,
    candidate: string,
    marker?: { digest: string; byteLength: number },
  ): Promise<void> {
    const mismatch = marker ? 'migration_tree_mismatch' : 'source_drift';
    try {
      if ((await realpath(root)) !== root || !(await lstat(root)).isDirectory())
        throw new Error('invalid_source_root');
      let count = 0;
      for await (const actual of tree(dirname(root), basename(root), root)) {
        const name = `${candidate}${actual.path.slice(basename(root).length)}`;
        const saved = await this.lookup('entry', name);
        let expected = saved;
        if (marker && name === 'workspace/.qwen-managed-storage.json') {
          const original =
            recoveryJson({ ...actual, path: name }) === recoveryJson(saved);
          if (!original) expected = { ...saved, ...marker };
        }
        if (recoveryJson(expected) !== recoveryJson({ ...actual, path: name }))
          throw new Error(mismatch);
        count++;
      }
      const expected = await this.lookup('tree', candidate);
      if (expected['count'] !== count) throw new Error(mismatch);
    } catch (error) {
      if (sourceReadDrift(error)) throw new Error(mismatch);
      throw error;
    }
  }

  // 【補足】セッション検証中に参照されたファイル履歴のバックアップファイルが、バンドル内に記録どおり存在するか確認する。
  // 呼び出し元: workspace-recovery-worker.ts の sessionIO().verifyBackup。
  async backup(ownerSessionId: string, backupFileName: string): Promise<void> {
    safeRelative(ownerSessionId);
    safeRelative(backupFileName);
    if (ownerSessionId.includes('/') || backupFileName.includes('/'))
      throw new Error('invalid_backup_path');
    const name = `file-history/${ownerSessionId}/${backupFileName}`;
    const actual = await entry(this.root, name);
    if (actual.entryType !== 'file') throw new Error('missing_history_backup');
    const expected = await this.lookup('entry', name);
    if (recoveryJson(expected) !== recoveryJson(actual))
      throw new Error('history_backup_mismatch');
    await this.recordEntry(actual);
  }

  // 【補足】バイト列を内容アドレス（authority/objects/<sha256>）で保存し、そのパスを返す。
  // capture 時のみ書き込み（同名が既にあれば内容一致を確認して再利用）、その後どちらのモードでも実物を検証・記録する。
  async blob(bytes: Buffer): Promise<string> {
    const name = `authority/objects/${recoveryDigest(bytes)}`;
    if (this.mode === 'capture')
      await this.publish(
        name,
        (async function* () {
          yield bytes;
        })(),
      );
    const actual = await entry(this.root, name);
    if (
      actual.entryType !== 'file' ||
      actual.byteLength !== bytes.length ||
      actual.digest !== recoveryDigest(bytes)
    )
      throw new Error('bundle_digest_mismatch');
    await this.recordEntry(actual);
    return name;
  }

  // 【補足】記録済みパスの blob を読み込み、パスがダイジェスト名と一致すること、サイズ上限（16 MiB）、
  // 通常ファイル・ハードリンク数 1・サイズ・ダイジェストを検証してから返す。verify モードで使われる。
  async readBlob(
    name: unknown,
    digest: string,
    byteLength: number,
  ): Promise<Buffer> {
    if (
      typeof name !== 'string' ||
      name !== `authority/objects/${digest}` ||
      byteLength < 0 ||
      byteLength > 16 * 1024 * 1024
    )
      throw new Error('invalid_bundle_blob');
    const handle = await open(
      join(this.root, name),
      constants.O_RDONLY | constants.O_NOFOLLOW,
    );
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.nlink !== 1 || stat.size !== byteLength)
        throw new Error('bundle_digest_mismatch');
      const bytes = await handle.readFile();
      if (bytes.length !== byteLength || recoveryDigest(bytes) !== digest)
        throw new Error('bundle_digest_mismatch');
      await this.recordEntry(await entry(this.root, name));
      return bytes;
    } finally {
      await handle.close();
    }
  }

  // 【補足】非同期イテラブルなチャンク列をファイルに書き出し、索引（BundleIndex）を返す。クラッシュ安全な手順:
  //   1. 残っている同名の一時ファイル（<name>.partial-<operationId>）を削除。
  //   2. O_CREAT | O_EXCL | O_NOFOLLOW（新規作成のみ・リンク不可）、0o600 で一時ファイルを開く。
  //   3. チャンクを書きつつハッシュとサイズを計算し、fsync（handle.sync）で永続化。
  //   4. 本ファイルが既にあれば内容一致を確認（不一致は bundle_object_conflict）、無ければ rename で原子的に配置。
  //   5. 親ディレクトリも fsync して rename 自体を永続化する。
  //   6. finally で一時ファイルを必ず片付ける。
  async publish(
    name: string,
    chunks: AsyncIterable<Buffer>,
  ): Promise<BundleIndex> {
    safeRelative(name);
    const target = join(this.root, name);
    const temporary = `${target}.partial-${this.operationId}`;
    if (await exists(temporary)) {
      if (
        !(await lstat(temporary)).isFile() ||
        (await lstat(temporary)).nlink !== 1
      )
        throw new Error('invalid_temporary_file');
      await unlink(temporary);
    }
    const handle = await open(
      temporary,
      constants.O_CREAT |
        constants.O_EXCL |
        constants.O_WRONLY |
        constants.O_NOFOLLOW,
      0o600,
    );
    const hash = createHash('sha256');
    let byteLength = 0;
    let count = 0;
    try {
      for await (const bytes of chunks) {
        hash.update(bytes);
        byteLength += bytes.length;
        count++;
        await handle.writeFile(bytes);
      }
      await handle.sync();
      await handle.close();
      const digest = hash.digest('hex');
      if (await exists(target)) {
        const saved = await fileDigest(target);
        if (saved.digest !== digest || saved.byteLength !== byteLength)
          throw new Error('bundle_object_conflict');
        await unlink(temporary);
      } else await rename(temporary, target);
      const directory = await open(
        dirname(target),
        constants.O_RDONLY | constants.O_DIRECTORY,
      );
      try {
        await directory.sync();
      } finally {
        await directory.close();
      }
      return { path: name, count, byteLength, digest };
    } finally {
      await handle.close().catch(() => undefined);
      if (await exists(temporary)) await unlink(temporary);
    }
  }

  // 【補足】バンドル全体の棚卸し。トップレベルは workspace / file-history / authority / .w1-recovery 以外を許さず、
  // .w1-recovery 内も宣言済みの 3 ファイルのみ許可（undeclared_bundle_entry）。各エントリが記録済み entry と一致するかを確認し、
  // 実物の件数が親に記録された entry の総数と一致しなければ missing_bundle_entry。エントリ数を返す。
  async census(): Promise<number> {
    let count = 0;
    const directory = await opendir(this.root);
    for await (const child of directory) {
      if (child.name === '.w1-recovery') {
        if (!child.isDirectory()) throw new Error('invalid_metadata_directory');
        for await (const metadata of await opendir(
          join(this.root, child.name),
        )) {
          if (
            !['manifest.json', 'sessions.ndjson', 'assets.ndjson'].includes(
              metadata.name,
            ) ||
            !metadata.isFile()
          )
            throw new Error('undeclared_bundle_entry');
        }
        continue;
      }
      if (!['workspace', 'file-history', 'authority'].includes(child.name))
        throw new Error('undeclared_bundle_entry');
      for await (const actual of tree(this.root, child.name)) {
        const saved = await this.lookup('entry', actual.path);
        if (recoveryJson(saved) !== recoveryJson(actual))
          throw new Error('bundle_entry_mismatch');
        await this.recordEntry(actual);
        count++;
      }
    }
    let expectedCount = 0;
    let afterKey: string | null = null;
    do {
      const page = (await this.rpc('assetPage', { afterKey })) as {
        assets: Array<{ key: string; metadata: Record<string, unknown> }>;
        nextKey: string | null;
      };
      for (const asset of page.assets)
        if (asset.metadata['type'] === 'entry') expectedCount++;
      afterKey = page.nextKey;
    } while (afterKey !== null);
    if (count !== expectedCount) throw new Error('missing_bundle_entry');
    return count;
  }

  // 【補足】索引どおりのファイル（ダイジェストとサイズ）がバンドル内に存在するか確認する（verify 用）。
  async checkIndex(expected: BundleIndex): Promise<void> {
    safeRelative(expected.path);
    const actual = await fileDigest(join(this.root, expected.path));
    if (
      actual.digest !== expected.digest ||
      actual.byteLength !== expected.byteLength
    )
      throw new Error('bundle_index_mismatch');
  }

  // 【補足】.w1-recovery/manifest.json を読み、ダイジェストが期待値（親が保持する封印時の値）と一致すれば JSON として返す。
  async readManifest(digest: string): Promise<Record<string, unknown>> {
    const path = join(this.root, '.w1-recovery/manifest.json');
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024)
        throw new Error('invalid_manifest');
      const bytes = await handle.readFile();
      if (recoveryDigest(bytes) !== digest)
        throw new Error('bundle_manifest_mismatch');
      return JSON.parse(bytes.toString('utf8')) as Record<string, unknown>;
    } finally {
      await handle.close();
    }
  }
}
