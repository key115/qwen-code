/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { existsSync, realpathSync } from 'node:fs';
import {
  copyFile,
  chmod,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import {
  createNativeVersionStore,
  type NativePaths,
} from './nativeVersionStore.js';
import { downloadFile, verifySHA256 } from './update/manifest.js';
import type { ManifestFile } from './update/updateTypes.js';

// 【補足】このファイルの役割: ネイティブ版（単体実行ファイル）の install / update / rollback /
// cleanup を実行する、製品に依存しない共通サービス。
// - 「どのバージョンを入れるか」は ReleasePolicy（Qwen 版は qwen/releasePolicy.ts）が決め、
//   このサービスは「ダウンロード → SHA256 検証 → 展開 → 配置 → 起動用エントリーの切り替え」を行う。
// - ファイル操作の実体は nativeVersionStore.ts（createNativeVersionStore）に委ねる。
// - 主な呼び出し元: qwen/operations.ts の service()（createNativeInstallation を呼ぶ）。
//   packages/harness/cli/installation.ts からパッケージ外にも公開されている。
// - 進捗は deps.events に NativeEvent（stage と start/success/failure）として通知する。
//   手動更新の表示は manualUpdateProgress.ts がこのイベントを使う。
// - 排他制御（ロック）は呼び出し元が担当する（qwen/operations.ts の withLock()）。

// 【補足】NativeOperation / NativeStage などは文字列リテラルのユニオン型（Java の enum 相当）。
export type NativeOperation = 'install' | 'update' | 'rollback';
export type NativeStage =
  | 'manifest'
  | 'prepare'
  | 'download'
  | 'checksum'
  | 'extract'
  | 'install'
  | 'marker'
  | 'link'
  | 'cleanup'
  | 'stale'
  | 'temp';
export type NativeBinarySource = 'installed' | 'bootstrap' | 'download';

// 【補足】ReleasePolicy.resolve() が返す「選んだリリース」。
// - version: 導入するバージョン。
// - getArtifact(): マニフェスト上の実行ファイル情報（URL・SHA256）を返す。必要になるまで
//   呼ばれないので、ローカルに既にある版へのロールバックではネットワークに触れずに済む。
// - reuseLocal: ローカルに同じ版があれば再ダウンロードせず再利用してよいか（--force で false）。
// - privateUrl / guard: 非公開 URL の候補成果物を扱う場合の追加の安全策（リダイレクト禁止、
//   ダウンロード中の権限確認など）。Qwen 版のポリシーは設定しない。
// - record.beforeActivate(): 起動用エントリーを切り替える直前のフック。
// readonly は Java の final フィールドに近い（再代入を型で禁止する）。
export interface NativeReleaseSelection {
  readonly version: string;
  getArtifact(): Promise<ManifestFile>;
  readonly reuseLocal: boolean;
  readonly privateUrl?: boolean;
  readonly guard?: {
    assertIdentity(): void;
    assertAuthorized(): void;
    renewBeforeInstall(): Promise<void>;
  };
  readonly record?: { beforeActivate(binaryPath: string): Promise<void> };
}

/** Product selection may return a lazy artifact so rollback can remain offline. */
// ロールバックをオフラインで行えるよう、製品側の選択処理は必要時に取得する成果物を返せる。
//
// 【補足】resolve(): 操作の種類（と直前の更新履歴）から導入するリリースを決める。
// allows(): 対象バージョンがこの製品の許可範囲か。サービスは配置や切り替えの直前に
// 何度も呼び直し（assertAllowed）、範囲外なら例外で中止する。
export interface ReleasePolicy {
  resolve(
    operation: NativeOperation,
    previousUpdate?: PreviousUpdate,
  ): Promise<NativeReleaseSelection>;
  allows(version: string, operation: NativeOperation): boolean;
}

// 【補足】直前の更新（fromVersion → toVersion）の記録。binDir/previous-update.json に保存し、
// `qwen rollback`（--to なし）で「1 つ前の版」に戻すために使う。
interface PreviousUpdate {
  readonly fromVersion: string;
  readonly toVersion: string;
}

// 【補足】進捗イベント。stage（段階）と phase（開始・成功・失敗）は必須で、それ以外の
// 所要時間やバイト数などは段階に応じて任意に付く。
export interface NativeEvent {
  readonly stage: NativeStage;
  readonly phase: 'start' | 'success' | 'failure';
  readonly source?: NativeBinarySource;
  readonly binaryPath?: string;
  readonly artifact?: ManifestFile;
  readonly archiveType?: string;
  readonly method?: 'symlink' | 'copy';
  readonly durationMs?: number;
  readonly bytes?: number;
  readonly error?: unknown;
  readonly versionsRemoved?: number;
  readonly versionsKept?: number;
}

export interface NativeInstallationResult {
  readonly version: string;
  readonly binaryPath: string;
  readonly reused: boolean;
}

// 【補足】sourceMarker はインストール元を示す文字列（Qwen 版は 'curl-bash'）で、
// binDir/.<binaryName>-install-resource に書き込まれる。
// bootstrap は「今動いている実行ファイル自身」をそのまま配置に使うための仕組みで、
// バージョンが一致すればダウンロードを省ける（qwen/operations.ts の install() を参照）。
export interface NativeInstallOptions {
  readonly sourceMarker: string;
  /** Installer-verified bootstrap; evaluated only when installed-version reuse did not apply. */
  // インストーラーで検証した起動処理。インストール済みバージョンを再利用できなかった場合だけ評価する。
  readonly bootstrap?: () => Promise<
    { version: string; binaryPath: string } | undefined
  >;
}

// 【補足】サービスに注入する依存（DI）。paths は配置先、keepVersions は残す旧版の数、
// policy はリリース選択、events は進捗通知の受け口（任意）。
export interface NativeInstallationDependencies {
  readonly paths: NativePaths;
  readonly keepVersions: number;
  readonly policy: ReleasePolicy;
  readonly events?: (event: NativeEvent) => void;
}

export interface NativeInstallationService {
  install(options: NativeInstallOptions): Promise<NativeInstallationResult>;
  update(): Promise<NativeInstallationResult>;
  rollback(options?: { previous?: boolean }): Promise<NativeInstallationResult>;
  /** Installation calls this after product PATH/entry maintenance; cached installs skip it. */
  // インストールでは製品の PATH と起動用エントリーの更新後に呼ぶ。キャッシュを再利用した場合は省略する。
  cleanup(version: string): Promise<void>;
}

/** Explicit instance, finite paths, no dispatcher or product runtime dependency. */
// 明示的なインスタンスと限定したパスだけを使い、ディスパッチャーや製品の実行環境に依存しない。
export function createNativeInstallation(
  deps: NativeInstallationDependencies,
): NativeInstallationService {
  // 【補足】Java のクラスの代わりに、クロージャ（関数内関数が外側の変数 store / deps を
  // 捕捉する）で状態を持つファクトリー関数。最後に公開メソッドだけを持つオブジェクトを返す。
  // emit は deps.events が未指定なら何もしない（?. のオプショナル呼び出し）。
  // targetPath は版ごとの配置先（例: ~/.qwen/bin/qwen/qwen-1.2.3、Windows は .exe 付き）。
  const store = createNativeVersionStore(deps.paths);
  const historyPath = join(deps.paths.binDir, 'previous-update.json');
  const emit = (
    stage: NativeStage,
    phase: NativeEvent['phase'],
    facts: Omit<NativeEvent, 'stage' | 'phase'> = {},
  ) => deps.events?.({ stage, phase, ...facts });
  const targetPath = (version: string) =>
    join(
      deps.paths.binDir,
      `${deps.paths.binaryName}-${version}${process.platform === 'win32' ? '.exe' : ''}`,
    );

  // 【補足】ポリシーの許可範囲と guard の権限を確認し、外れていれば例外で処理を止める。
  // 選択直後だけでなく、ダウンロード前・切り替え直前など副作用の手前で繰り返し呼ばれる。
  function assertAllowed(
    selection: NativeReleaseSelection,
    operation: NativeOperation,
  ) {
    if (!deps.policy.allows(selection.version, operation))
      throw new Error(
        'Installation target is outside the product version line',
      );
    selection.guard?.assertAuthorized();
  }
  async function select(
    operation: NativeOperation,
    previousUpdate?: PreviousUpdate,
  ) {
    emit('manifest', 'start');
    const selection = previousUpdate
      ? await deps.policy.resolve(operation, previousUpdate)
      : await deps.policy.resolve(operation);
    assertAllowed(selection, operation);
    return selection;
  }

  async function clearPreviousUpdate(): Promise<void> {
    await rm(historyPath, { force: true }).catch(() => {});
  }

  // 【補足】previous-update.json を読み、記録の toVersion が現在有効な版と一致する場合だけ返す。
  // 一致しなければ（その後に別の更新やロールバックがあった等）古い記録とみなし undefined。
  async function readPreviousUpdate(
    activeVersion?: string,
  ): Promise<PreviousUpdate | undefined> {
    try {
      const { fromVersion, toVersion } = JSON.parse(
        await readFile(historyPath, 'utf8'),
      ) as Partial<PreviousUpdate>;
      if (
        typeof fromVersion === 'string' &&
        typeof toVersion === 'string' &&
        fromVersion !== toVersion &&
        toVersion === (activeVersion ?? (await store.getActiveVersion()))
      )
        return { fromVersion, toVersion };
    } catch {
      // Missing or invalid history is expected on existing installations.
      // 既存のインストールでは履歴の欠落や不正な履歴も想定内。
    }
    return undefined;
  }

  // 【補足】更新時の切り替え処理。
  // 1. 切り替え前の有効版（previous）を控え、起動用エントリーを新しい実行ファイルへ向ける。
  // 2. 同じ版への切り替えなら既存の履歴を保ち、その fromVersion を返す。
  // 3. 別の版なら履歴を消し、previous がローカルに残っていれば {from, to} を一時ファイル経由で
  //    原子的に書き込む（rename による置き換え）。
  // 戻り値の版は cleanupOldVersions() で削除対象から外す（ロールバック先を残すため）。
  async function activateUpdate(
    selection: NativeReleaseSelection,
    binaryPath: string,
  ): Promise<string | undefined> {
    const previous = await store.getActiveVersion();
    assertAllowed(selection, 'update');
    await store.updateLink(binaryPath, deps.paths.linkPath);
    if (previous === selection.version)
      return (await readPreviousUpdate(previous))?.fromVersion;

    await clearPreviousUpdate();
    if (!previous || !(await store.findLocalVersion(previous)))
      return undefined;

    const temporary = `${historyPath}.tmp.${randomUUID()}`;
    try {
      await writeFile(
        temporary,
        JSON.stringify({ fromVersion: previous, toVersion: selection.version }),
        { mode: 0o600 },
      );
      await rename(temporary, historyPath);
      return previous;
    } catch {
      // Rollback history is best effort after the entry has already switched.
      // 起動用エントリーを切り替えた後のロールバック履歴は、可能な範囲で記録する。
      return undefined;
    } finally {
      await rm(temporary, { force: true }).catch(() => {});
    }
  }
  // 【補足】1 つの段階を実行し、前後に start / success / failure のイベントを出す共通ラッパー。
  // ジェネリクス <T> で run() の戻り値の型をそのまま返す（Java の <T> T stage(...) と同様）。
  // resultFacts は成功時の結果からバイト数などの追加情報を作る任意の関数。
  // 失敗時はイベントを出したうえで例外をそのまま投げ直す。
  async function stage<T>(
    name: NativeStage,
    run: () => Promise<T>,
    facts: Omit<NativeEvent, 'stage' | 'phase'> = {},
    resultFacts?: (
      result: T,
    ) =>
      | Omit<NativeEvent, 'stage' | 'phase'>
      | Promise<Omit<NativeEvent, 'stage' | 'phase'>>,
  ): Promise<T> {
    emit(name, 'start', facts);
    const started = Date.now();
    try {
      const result = await run();
      emit(name, 'success', {
        ...facts,
        ...(await resultFacts?.(result)),
        durationMs: Date.now() - started,
      });
      return result;
    } catch (error) {
      emit(name, 'failure', {
        ...facts,
        durationMs: Date.now() - started,
        bytes: 0,
        error,
      });
      throw error;
    }
  }
  async function size(path: string): Promise<number> {
    try {
      return (await stat(path)).size;
    } catch {
      return 0;
    }
  }

  /** Own temporary resources even when checksum, extraction or activation fails. */
  // チェックサム検証、展開、有効化のいずれに失敗した場合も、一時リソースの後片付けを担う。
  //
  // 【補足】成果物の取得から展開までを行い、展開した実行ファイルのパスを consume に渡す。
  // 手順: getArtifact() → 権限確認 → ダウンロード（OS の一時ディレクトリへ）→ SHA256 検証 →
  // 展開 → consume(binary)。finally で一時ファイルを必ず削除する（install が成功した場合だけ
  // 'temp' 段階のイベント付きで削除する）。
  // ダウンロードの呼び分け: privateUrl なら識別確認付きで呼ぶ。それ以外の 2 通り
  // （options に undefined を渡す / 省略する）は JavaScript では同じ意味になる。
  // 成功時のバイト数は、update では stat()（ファイルが無ければ例外）、他は size()（無ければ 0）で測る。
  async function withArtifact<T>(
    selection: NativeReleaseSelection,
    operation: NativeOperation,
    consume: (binary: string) => Promise<T>,
  ): Promise<T> {
    const file = await selection.getArtifact();
    const temporary = join(
      tmpdir(),
      `${deps.paths.binaryName}-${operation}-${randomUUID()}`,
    );
    const archivePath = temporary + store.getArchiveExtension(file.url);
    const extractDir = `${temporary}-extract`;
    const facts = { artifact: file };
    assertAllowed(selection, operation);
    let completed = false;
    try {
      await stage(
        'download',
        () =>
          selection.privateUrl
            ? downloadFile(file.url, archivePath, {
                privateUrl: true,
                assertAllowed: () => selection.guard?.assertIdentity(),
              })
            : operation === 'update'
              ? downloadFile(file.url, archivePath, undefined)
              : downloadFile(file.url, archivePath),
        facts,
        async () => ({ bytes: operation === 'update' ? (await stat(archivePath)).size : await size(archivePath) }),
      );
      await stage('checksum', () => verifySHA256(archivePath, file.sha256));
      const binary = await stage(
        'extract',
        async () => {
          await mkdir(extractDir, { recursive: true });
          return store.extractArchive(archivePath, extractDir, file);
        },
        { archiveType: store.getArchiveExtension(file.url).replace(/^\./, '') },
        async (binary) => ({ bytes: await size(binary) }),
      );
      const result = await consume(binary);
      completed = true;
      return result;
    } finally {
      if (operation === 'install' && completed)
        await stage('temp', () => store.cleanupTemp(archivePath, extractDir));
      else await store.cleanupTemp(archivePath, extractDir);
    }
  }

  // 【補足】install の流れ:
  // A) reuseLocal かつ対象版の実行ファイルが既にある → リンクを張り直し、マーカーと
  //    version.txt を書いて終了（reused: true。ダウンロードもクリーンアップもしない）。
  // B) それ以外 → bootstrap（実行中の自分自身）の版が一致すればそれを、一致しなければ
  //    ダウンロードした成果物を place() で配置する。place() は
  //    配置（install）→ マーカー書き込み（marker）→ version.txt → 切り替え（link）の順。
  //    store.updateLink() は内部でもシンボリックリンク失敗時にコピーへ切り替えるが、それも
  //    失敗して例外になった場合は、ここで改めてコピーを試し method を 'copy' として報告する。
  async function install(
    options: NativeInstallOptions,
  ): Promise<NativeInstallationResult> {
    const selection = await select('install');
    const binaryPath = targetPath(selection.version);
    if (selection.reuseLocal && existsSync(binaryPath)) {
      emit('prepare', 'success', { source: 'installed', binaryPath });
      await selection.record?.beforeActivate(binaryPath);
      assertAllowed(selection, 'install');
      await store.updateLink(binaryPath, deps.paths.linkPath);
      const marker = join(
        deps.paths.binDir,
        `.${deps.paths.binaryName}-install-resource`,
      );
      if (!existsSync(marker))
        await writeFile(marker, `${options.sourceMarker}\n`, { mode: 0o644 });
      await store.writeLocalVersion(selection.version);
      return { version: selection.version, binaryPath, reused: true };
    }
    const bootstrap = await options.bootstrap?.();
    const source =
      bootstrap?.version === selection.version ? 'bootstrap' : 'download';
    emit('prepare', 'success', { source, binaryPath });
    await store.ensureDirectories();
    const place = async (binary: string) => {
      await stage(
        'install',
        async () => {
          await selection.guard?.renewBeforeInstall();
          if (
            !existsSync(binaryPath) ||
            realpathSync(binary) !== realpathSync(binaryPath)
          )
            await store.installVersionBinary(binary, binaryPath);
        },
        { binaryPath },
        async () => ({ bytes: await size(binaryPath) }),
      );
      await stage('marker', () =>
        writeFile(
          join(deps.paths.binDir, `.${deps.paths.binaryName}-install-resource`),
          `${options.sourceMarker}\n`,
          { mode: 0o644 },
        ),
      );
      await store.writeLocalVersion(selection.version);
      await selection.record?.beforeActivate(binaryPath);
      let method: 'symlink' | 'copy' = 'symlink';
      await stage(
        'link',
        async () => {
          assertAllowed(selection, 'install');
          try {
            await store.updateLink(binaryPath, deps.paths.linkPath);
          } catch {
            method = 'copy';
            await copyFile(binaryPath, deps.paths.linkPath);
            await chmod(deps.paths.linkPath, 0o755);
          }
          await clearPreviousUpdate();
        },
        {},
        () => ({ method }),
      );
      return { version: selection.version, binaryPath, reused: false };
    };
    return source === 'bootstrap'
      ? place(bootstrap!.binaryPath)
      : withArtifact(selection, 'install', place);
  }

  // 【補足】update の流れ: 対象版がローカルにあれば切り替えだけ行う。なければ
  // withArtifact でダウンロード・検証・展開し、配置 → activateUpdate で切り替え →
  // 実行中バイナリのディレクトリからインストール元マーカーを引き継ぎ → 古い版を削除する。
  // 古い版の削除では、新しい版と直前の版（ロールバック先）を残す。
  async function update(): Promise<NativeInstallationResult> {
    await store.ensureDirectories();
    const selection = await select('update');
    const binaryPath = targetPath(selection.version);
    if (selection.reuseLocal && existsSync(binaryPath)) {
      emit('link', 'start');
      await selection.record?.beforeActivate(binaryPath);
      await activateUpdate(selection, binaryPath);
      await store.writeLocalVersion(selection.version);
      return { version: selection.version, binaryPath, reused: true };
    }
    return withArtifact(selection, 'update', async (binary) => {
      emit('install', 'start');
      await selection.guard?.renewBeforeInstall();
      await store.installVersionBinary(binary, binaryPath);
      await selection.record?.beforeActivate(binaryPath);
      emit('link', 'start');
      const previousVersion = await activateUpdate(selection, binaryPath);
      await store.writeLocalVersion(selection.version);
      try {
        const current = dirname(realpathSync(process.execPath));
        if (current !== deps.paths.binDir)
          await store.copyInstallMarker(current, deps.paths.binDir);
      } catch {
        /* best-effort marker propagation */
        // マーカーは可能な範囲で引き継ぐ。
      }
      emit('cleanup', 'start');
      await store.cleanupOldVersions(
        deps.paths.binDir,
        deps.keepVersions,
        selection.version,
        previousVersion,
      );
      return { version: selection.version, binaryPath, reused: false };
    });
  }

  // 【補足】rollback の 2 つのモード:
  // - previous: true（`qwen rollback` で --to なし）: previous-update.json の fromVersion に戻す。
  //   履歴がない・ポリシー外・ローカルにその版がない場合は、ネットワークを使わずにエラーにする。
  // - バージョン指定（--to）: ローカルにあれば切り替え、なければダウンロードして配置する。
  // どちらも成功したら履歴を消す（同じ履歴で二重に戻らないように）。
  async function rollback(options?: {
    previous?: boolean;
  }): Promise<NativeInstallationResult> {
    const previous = options?.previous ? await readPreviousUpdate() : undefined;
    const noPrevious =
      'No previous local version is available. Specify a version with --to.';
    if (
      options?.previous &&
      (!previous || !deps.policy.allows(previous.fromVersion, 'rollback'))
    )
      throw new Error(noPrevious);
    const selection = await select('rollback', previous);
    if (previous && selection.version !== previous.fromVersion)
      throw new Error(noPrevious);
    const local = selection.reuseLocal
      ? await store.findLocalVersion(selection.version)
      : null;
    if (previous && !local) throw new Error(noPrevious);
    const binaryPath = local ?? targetPath(selection.version);
    if (local) {
      emit('prepare', 'success', { source: 'installed', binaryPath });
      await selection.record?.beforeActivate(binaryPath);
      assertAllowed(selection, 'rollback');
      await store.updateLink(binaryPath, deps.paths.linkPath);
      await clearPreviousUpdate();
      return { version: selection.version, binaryPath, reused: true };
    }
    await store.ensureDirectories();
    return withArtifact(selection, 'rollback', async (binary) => {
      await selection.guard?.renewBeforeInstall();
      await store.installVersionBinary(binary, binaryPath);
      await selection.record?.beforeActivate(binaryPath);
      assertAllowed(selection, 'rollback');
      await store.updateLink(binaryPath, deps.paths.linkPath);
      await clearPreviousUpdate();
      return { version: selection.version, binaryPath, reused: false };
    });
  }

  // 【補足】install 後の後片付け（qwen/operations.ts の install() が再利用でなかった場合に呼ぶ）。
  // 1. 'cleanup' 段階: keepVersions を超える古い版を削除し、削除数・残存数をイベントで報告する。
  // 2. 'stale' 段階: 途中で残った一時ファイル（名前に .tmp. を含む）や、名前が .old. で始まる
  //    ファイルを可能な範囲で削除する（失敗は無視）。
  //    なお nativeVersionStore.ts の removeOrRename() が Windows で作る `<名前>.old.<時刻>` は
  //    「.old. で始まる」条件には一致しない。
  async function cleanup(version: string): Promise<void> {
    if (!deps.policy.allows(version, 'install'))
      throw new Error(
        'Installation target is outside the product version line',
      );
    const entries = async () => {
      try {
        return await readdir(deps.paths.binDir);
      } catch {
        return [];
      }
    };
    const count = (files: string[]) =>
      files.filter(
        (f) =>
          f.startsWith(`${deps.paths.binaryName}-`) && !f.includes('.tmp.'),
      ).length;
    const before = count(await entries());
    const remaining = await stage(
      'cleanup',
      async () => {
        await store.cleanupOldVersions(
          deps.paths.binDir,
          deps.keepVersions,
          version,
        );
        return entries();
      },
      {},
      (files) => ({
        versionsRemoved: before - count(files),
        versionsKept: count(files),
      }),
    );
    await stage('stale', async () => {
      for (const entry of remaining) {
        if (entry.includes('.tmp.') || entry.startsWith('.old.'))
          await rm(join(deps.paths.binDir, entry), { force: true }).catch(
            () => {},
          );
      }
    });
  }

  return {
    install,
    update,
    rollback,
    cleanup,
  };
}
