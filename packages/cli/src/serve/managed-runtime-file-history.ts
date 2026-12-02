/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { RetainedFileHistoryStorage } from '@qwen-code/qwen-code-core/services/fileHistoryService.js';
import { digestFileReadSource } from '@qwen-code/qwen-code-core/utils/file-read-source.js';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { ManagedToolFileHistory } from '@qwen-code/qwen-code-core/tools/managed-tool-file-history.js';
import {
  historyPath,
  type HostedFileHistoryState,
} from './hosted-file-history-protocol.js';

// 【補足】このファイルの役割: Managed Runtime（ホスト型ワークスペース）上でツールがファイルを書き換える際の
// 「変更前バックアップ（ファイル履歴）」を管理し、プロンプト単位での巻き戻し（rewind）を可能にする。
// コアの ManagedToolFileHistory（packages/core/src/tools/managed-tool-file-history.ts）を内部に持ち、
// それに「各ファイルの指紋（SHA-256 ダイジェスト + パーミッション）」を加えて、
// 履歴の管理外でファイルが変更されていないか（外部改変の検出）を常に検証するのがこのクラスの追加責務。
// 主な利用元:
//   - packages/cli/src/serve/managed-runtime-tool-executor.ts（raw-file-history 操作の bind/prepare/rewind と、
//     ファイル変更ツール実行時の execute()）
//   - packages/cli/src/serve/managed-csi-file-composer.ts（CSI ファイルストレージ構成時の生成）
// 状態は HostedFileHistoryState（hosted-file-history-protocol.ts）として外部へシリアライズ・復元される。
// パスは外部表現では常に '/' 区切りのワークスペース相対パス、内部（ManagedToolFileHistory）では OS 依存の path.sep 区切り。

// 【補足】フィールドの意味:
//   - history: 実際のバックアップ・スナップショットを扱うコア側オブジェクト。prepare() 失敗時に差し替えるため readonly ではない。
//   - files: ワークスペース相対パス → 最後に確認した指紋（存在しなければ null）。外部改変検出の基準値。
//   - prepared: 現在のプロンプトでバックアップ準備済み（＝変更を許可された）ファイルの集合。
export class ManagedRuntimeFileHistory {
  history: ManagedToolFileHistory;
  private readonly files: HostedFileHistoryState['files'];
  private readonly prepared = new Set<string>();

  // 【補足】state が null なら空の履歴から開始。state があれば、スナップショット内のパスを
  // '/' 区切り → OS の区切り文字（path.sep）へ変換してコアの ManagedToolFileHistory に渡す。
  // retainedStorage が渡された場合は、ローカル FS を直接読まず、保持型ストレージ経由で作業ファイルを読む
  // （【推測】CSI マウント等、ファイルをディスクリプタ経由で安全に扱う構成向け）。
  constructor(
    readonly ownerSessionId: string,
    readonly directory: string,
    state: HostedFileHistoryState | null,
    private readonly retainedStorage?: RetainedFileHistoryStorage,
  ) {
    this.history = new ManagedToolFileHistory(
      ownerSessionId,
      directory,
      state?.snapshots.map((s) => ({
        ...s,
        trackedFileBackups: Object.fromEntries(
          Object.entries(s.trackedFileBackups).map(([file, backup]) => [
            file.split('/').join(path.sep),
            backup,
          ]),
        ),
      })) ?? [],
      retainedStorage,
    );
    // 【補足】Object.create(null) はプロトタイプを持たない素のオブジェクトを作る。
    // "__proto__" や "constructor" のようなファイル名がキーになっても Object.prototype と衝突しないようにするため。
    // structuredClone で深いコピーを取り、呼び出し元の state と参照を共有しないようにしている。
    this.files = Object.assign(
      Object.create(null),
      structuredClone(state?.files ?? {}),
    );
  }

  // 【補足】履歴が使用可能な状態かを検証する。
  //   1. コア側の初期化（バックアップ復元の検証）完了を待つ
  //   2. 復元済みスナップショットのバックアップファイルが揃っているか検証する
  //   3. バックアップ失敗（failed）のエントリが 1 つでもあれば例外（巻き戻し不能なため）
  //   4. checkPaths が true なら、追跡中の各パスが通常ファイル（シンボリックリンク等でない）かを resolve() で確認
  // rewind() からは checkPaths=false で呼ばれる（巻き戻し前はパス検証を省略）。
  async ready(checkPaths = true): Promise<void> {
    await this.history.ready();
    await this.history.service.validateRestoredSnapshots();
    const checked = new Set<string>();
    for (const snapshot of this.history.state().snapshots) {
      for (const [file, backup] of Object.entries(
        snapshot.trackedFileBackups,
      )) {
        if (backup.failed)
          throw new Error('Hosted file history backup is unavailable.');
        if (checkPaths && !checked.has(file)) {
          await this.resolve(file.split(path.sep).join('/'));
          checked.add(file);
        }
      }
    }
  }

  // 【補足】現在の履歴を外部保存用の HostedFileHistoryState に変換して返す。
  // コンストラクタと逆に、パス区切りを OS 依存 → '/' に戻す。files は深いコピーを返す。
  state(): HostedFileHistoryState {
    return {
      ownerSessionId: this.ownerSessionId,
      snapshots: this.history.state().snapshots.map((s) => ({
        ...s,
        trackedFileBackups: Object.fromEntries(
          Object.entries(s.trackedFileBackups).map(([file, backup]) => [
            file.split(path.sep).join('/'),
            backup,
          ]),
        ),
      })),
      files: structuredClone(this.files),
    };
  }

  // 【補足】プロンプト promptId の中で paths のファイルを変更する前に、バックアップを準備する。
  // managed-runtime-tool-executor.ts の raw-file-history 'prepare' 操作から呼ばれる。処理の流れ:
  //   1. スナップショットが 100 件に達していて、かつ新しいプロンプトなら拒否（上限）
  //   2. 新しいプロンプトなら既知の全ファイル＋paths、同じプロンプトの続きなら paths だけの現在の指紋を取る。
  //      同一プロンプトの続きで、既知ファイルの指紋が記録と異なれば「管理外で変更された」として拒否
  //   3. 失敗時に戻せるよう、現在のスナップショットから別の ManagedToolFileHistory（previous）を作っておく
  //   4. checkpoint() でプロンプトの区切りを作り、各ファイルを trackEdit() でバックアップ。バックアップが無い/失敗なら中断
  //   5. バックアップ中にファイルが変わっていないか指紋を再確認し、問題なければ files と prepared を更新
  // 失敗したら history を previous に差し戻して例外を再送出する。
  async prepare(promptId: string, paths: string[]): Promise<void> {
    await this.ready();
    const snapshots = this.history.state().snapshots;
    if (snapshots.length >= 100 && snapshots.at(-1)?.promptId !== promptId)
      throw new Error(
        'Hosted file history has reached its 100 snapshot limit.',
      );
    const newPrompt = snapshots.at(-1)?.promptId !== promptId;
    const observed: HostedFileHistoryState['files'] = Object.create(null);
    for (const file of new Set([
      ...(newPrompt ? Object.keys(this.files) : []),
      ...paths,
    ])) {
      observed[file] = await this.fingerprint(file);
      if (
        !newPrompt &&
        Object.hasOwn(this.files, file) &&
        !isDeepStrictEqual(observed[file], this.files[file])
      )
        throw new Error('Hosted file changed outside tracked mutations.');
    }
    // Initialize before preparation can fail while backup storage is unavailable.
    // バックアップ用ストレージが使えない状態で準備が失敗し得るより前に、（復元用の）初期化を済ませておく。
    const previous = new ManagedToolFileHistory(
      this.ownerSessionId,
      this.directory,
      snapshots,
      this.retainedStorage,
    );
    await previous.ready();
    try {
      await this.history.checkpoint(promptId);
      // 【補足】history.run() は内部の Promise チェーンで操作を直列化する（同時に 1 つだけ実行）。
      // Java の synchronized ブロックに近いが、スレッドではなく非同期処理の順序を保証する仕組み。
      await this.history.run(async () => {
        for (const file of paths) {
          const absolute = await this.resolve(file);
          await this.history.service.trackEdit(absolute);
          const backups = this.history.service
            .getSnapshots()
            .at(-1)?.trackedFileBackups;
          const key = file.split('/').join(path.sep);
          if (!backups || !Object.hasOwn(backups, key) || backups[key].failed)
            throw new Error(
              'Hosted file backup failed; mutation was not started.',
            );
        }
        await this.ready();
        for (const [file, expected] of Object.entries(observed))
          if (!isDeepStrictEqual(await this.fingerprint(file), expected))
            throw new Error('Hosted file changed during backup preparation.');
        Object.assign(this.files, observed);
        if (newPrompt) this.prepared.clear();
        for (const file of paths) this.prepared.add(file);
      });
    } catch (error) {
      // Restore prompt bookkeeping too, so the refused prompt can be retried.
      // プロンプトの管理情報（開始済みプロンプトの記録など）も元に戻し、拒否されたプロンプトを再試行できるようにする。
      // 【補足】差し戻さないと、失敗したプロンプトのスナップショット（バックアップ失敗のエントリを含み得る）や
      // 開始済みプロンプトの記録（startedPrompts）が残る。【推測】その場合 ready() が例外を投げ続けたり、
      // 再試行が「同じプロンプトの続き」として扱われたりして、正しく再試行できなくなる。
      this.history = previous;
      throw error;
    }
  }

  // 【補足】準備済み（prepare 済み）ファイル file に対する変更処理 action を実行する。
  // managed-runtime-tool-executor.ts のファイル変更ツール実行経路から呼ばれる。
  // 実行前に指紋が記録と一致するか（準備後に外部で変更されていないか）を確認し、
  // 実行後は成功・失敗にかかわらず（finally）新しい指紋を記録して、次回の外部改変検出の基準を更新する。
  // ジェネリクス <T> は action の戻り値型をそのまま返すため（Java のジェネリックメソッドと同じ）。
  async execute<T>(file: string, action: () => Promise<T>): Promise<T> {
    historyPath(file);
    if (!this.prepared.has(file))
      throw new Error('Hosted file mutation has no prepared backup.');
    return this.history.run(async () => {
      await this.ready();
      if (!isDeepStrictEqual(await this.fingerprint(file), this.files[file]))
        throw new Error('Hosted file changed after backup preparation.');
      try {
        return await action();
      } finally {
        this.files[file] = await this.fingerprint(file);
      }
    });
  }

  async rewind(promptId: string): Promise<{
    state: HostedFileHistoryState;
    filesChanged: string[];
    filesFailed: string[];
    conflict: boolean;
  }> {
    // 【補足】プロンプト promptId 開始時点の状態へファイルを巻き戻す。
    // 保持型ストレージ（retainedStorage）構成では巻き戻しは非対応。
    // 追跡中ファイルのどれかが記録と異なる（または読めない）場合は、何も変更せず conflict: true を返す
    // （ユーザーや外部プロセスの変更を上書きしないための安全策）。
    // 成功時は変更されたファイルと失敗したファイルを '/' 区切りのワークスペース相対パスで返す。
    if (this.retainedStorage)
      throw new Error('Retained history cannot rewind.');
    await this.ready(false);
    return this.history.run(async () => {
      let conflict = false;
      try {
        for (const file of Object.keys(this.files)) {
          if (
            !isDeepStrictEqual(await this.fingerprint(file), this.files[file])
          ) {
            conflict = true;
            break;
          }
        }
      } catch {
        conflict = true;
      }
      if (conflict)
        return {
          state: this.state(),
          filesChanged: [],
          filesFailed: [],
          conflict: true,
        };
      const result = await this.history.service.rewind(promptId, false);
      for (const file of Object.keys(this.files))
        this.files[file] = await this.fingerprint(file);
      return {
        state: this.state(),
        filesChanged: result.filesChanged.map((file) =>
          path.relative(this.directory, file).split(path.sep).join('/'),
        ),
        filesFailed: result.filesFailed.map((file) =>
          path.relative(this.directory, file).split(path.sep).join('/'),
        ),
        conflict: false,
      };
    });
  }

  // 【補足】ワークスペース相対パスを絶対パスに解決する（パストラバーサル対策を兼ねる）。
  // historyPath() で '..' を含むなど不正な相対パスを拒否した上で、パスを 1 セグメントずつ lstat し、
  // 途中にシンボリックリンクがある・途中がディレクトリでない・末端が通常ファイルでない場合は拒否する。
  // （シンボリックリンク経由でワークスペース外のファイルを書き換えられるのを防ぐため。）
  // ENOENT（まだ存在しない）は新規作成ファイルとして許容する。
  private async resolve(file: string): Promise<string> {
    historyPath(file);
    if (this.retainedStorage) {
      const absolute = path.join(this.directory, file);
      return this.retainedStorage.withWorkingFile(
        absolute,
        async () => absolute,
      );
    }
    let current = this.directory;
    const segments = file.split('/');
    for (const [index, segment] of segments.entries()) {
      current = path.join(current, segment);
      try {
        const info = await lstat(current);
        if (
          info.isSymbolicLink() ||
          (index < segments.length - 1 ? !info.isDirectory() : !info.isFile())
        )
          throw new Error(
            'Hosted file history requires ordinary Workspace files.',
          );
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    return current;
  }

  // 【補足】ファイルの指紋（SHA-256 ダイジェストとパーミッションビット）を計算する。存在しなければ null。
  // ローカル FS の場合は、読み込み前後で lstat を比較し（inode・サイズ・更新時刻・モード）、
  // 読んでいる最中に変更された場合は不整合な指紋を返さないよう例外にする。
  // `mode & 0o7777` はファイル種別ビットを除いたパーミッション部分（setuid 等を含む）だけを取り出す。
  private async fingerprint(
    file: string,
  ): Promise<HostedFileHistoryState['files'][string]> {
    historyPath(file);
    if (this.retainedStorage)
      return this.retainedStorage.withWorkingFile(
        path.join(this.directory, file),
        async (source) =>
          source
            ? {
                digest: `sha256:${await digestFileReadSource(source)}`,
                mode: source.stats.mode & 0o7777,
              }
            : null,
      );
    const absolute = await this.resolve(file);
    try {
      const before = await lstat(absolute);
      const digest = createHash('sha256');
      for await (const chunk of createReadStream(absolute))
        digest.update(chunk as Buffer);
      const after = await lstat(absolute);
      if (
        before.ino !== after.ino ||
        before.size !== after.size ||
        before.mtimeMs !== after.mtimeMs ||
        before.mode !== after.mode
      )
        throw new Error('Hosted file changed while reading history.');
      return {
        digest: `sha256:${digest.digest('hex')}`,
        mode: after.mode & 0o7777,
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }
}
