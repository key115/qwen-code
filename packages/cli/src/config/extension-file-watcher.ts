/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 拡張機能（extension）のファイルを chokidar（ファイル監視ライブラリ）で監視し、
// 変更を 2 種類に分類して ExtensionRefreshState に知らせる。
// - 'auto'  : commands / skills / agents / workflows の中身の変更 → 実行中のまま自動で読み直せる。
// - 'stale' : マニフェスト（qwen-extension.json）、hooks、コンテキストファイル、拡張の追加・削除など
//             → 自動では反映できないので「再読み込みが必要」とユーザーに知らせる（/reload-plugins 等）。
// 監視対象: ユーザーの拡張ディレクトリ、`link` インストールされた拡張のリンク元、拡張ストアの state.json。
// 生成元: packages/cli/src/llm.tsx（対話モード起動時に new ExtensionFileWatcher(...)）。
// 通知を受ける側: packages/cli/src/ui/hooks/slashCommandProcessor.ts などが ExtensionRefreshState のイベントを購読する。
import { closeFileWatcher } from '@qwen-code/qwen-code-core/utils/file-watcher-cleanup.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { watch as watchFs, type FSWatcher } from 'chokidar';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { getExtensionContextFileNames } from '@qwen-code/qwen-code-core/extension/context-files.js';
import type { ExtensionMutationEvent } from '@qwen-code/qwen-code-core/extension/extensionManager.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { isSubpath } from '@qwen-code/qwen-code-core/utils/paths.js';
import { ExtensionRefreshState } from './extension-refresh-state.js';

const debugLogger = createDebugLogger('EXTENSION_FILE_WATCHER');

// 【補足】拡張ディレクトリ直下にあり、変わると再読み込みが必要なファイル（拡張の有効/無効の状態）。
const TOP_LEVEL_FILES = new Set(['extension-enablement.json']);

// 【補足】各拡張のルートにあり、変わると再読み込みが必要なファイル（マニフェストとインストール情報）。
const EXTENSION_FILES = new Set([
  'qwen-extension.json',
  '.qwen-extension-install.json',
]);

// Keep these sets in sync with extension directory conventions. New runtime
// directories must be classified here as either content-auto-refreshable or
// package-stale.
//
// 日本語
// これらの集合を拡張機能のディレクトリ規約とそろえる。
// 新しい実行時ディレクトリを追加する場合は、ここで内容を自動更新できるものか、
// パッケージの再読み込みが必要なものかを分類する。
const AUTO_REFRESH_DIRS = new Set([
  'commands',
  'skills',
  'agents',
  'workflows',
]);
const STALE_DIRS = new Set(['hooks']);

// 【補足】chokidar が通知するイベント名と、分類結果の型（どちらも文字列リテラルのユニオン型）。
type WatchEvent = 'add' | 'addDir' | 'change' | 'unlink' | 'unlinkDir';
type RefreshAction = 'auto' | 'stale';

// 【補足】主なフィールド:
// - watcher: 本体の監視。bootstrapWatcher: 拡張ディレクトリがまだ無いとき、その作成を親ディレクトリで待つ監視。
// - watchGeneration: 監視を張り直すたびに増やす世代番号。古い監視から遅れて届いたイベントを無視するために使う。
// - mutationSuppressionEnds: 拡張マネージャー自身がインストール等で書き換え中の間、通知を抑止する仕組みの終了関数。
// - staleFiles: 変わると再読み込みが必要な個別ファイル（コンテキストファイル、hooks / lspServers の参照ファイル）。
// - generationPoller / observedStoreGeneration: 拡張ストアの state.json の generation を 30 秒ごとに確認する。
export class ExtensionFileWatcher {
  private watcher?: FSWatcher;
  private bootstrapWatcher?: FSWatcher;
  private mutationListenerDisposer?: () => void;
  private mutationSuppressionEnds = new Map<number, () => void>();
  private staleFiles = new Set<string>();
  private watching = false;
  private watchGeneration = 0;
  private readonly storeStatePath: string;
  private generationPoller?: ReturnType<typeof setInterval>;
  private observedStoreGeneration?: number;

  // 【補足】コンストラクター引数に `private readonly` を付けると、その引数が同名のフィールドとして自動で定義・代入される
  // （TypeScript のパラメータープロパティ。Java ならフィールド宣言と this.x = x を省略した形）。
  // 引数の既定値（Storage.getUserExtensionsDir() など）はテストで差し替えるためのもの。
  constructor(
    private readonly config: Config,
    private readonly extensionsDir = Storage.getUserExtensionsDir(),
    private readonly refreshState = new ExtensionRefreshState(),
    storeStatePath?: string,
  ) {
    this.storeStatePath =
      storeStatePath ??
      path.join(
        path.dirname(this.extensionsDir),
        'extension-store',
        'state.json',
      );
    this.observedStoreGeneration = this.readStoreGeneration();
  }

  // 【補足】監視を開始する（既存の監視は止めてから張り直す）。手順:
  // 1. 世代番号を進め、拡張マネージャーの書き換えイベントを購読し、staleFiles と監視ルートを計算する。
  // 2. chokidar で監視する。ignoreInitial で起動時の既存ファイルは通知しない。awaitWriteFinish で
  //    書き込みが 200ms 落ち着くまで待ってから通知する（書きかけのファイルを読まないため）。
  // 3. イベントごとに getRefreshAction() で分類し、ExtensionRefreshState に通知する。
  // 4. 拡張ディレクトリが無ければ親ディレクトリで作成を待ち、ストアの generation のポーリングも開始する。
  startWatching(): void {
    this.stopWatching();
    this.watching = true;
    const generation = ++this.watchGeneration;
    this.subscribeExtensionManagerMutations();
    this.staleFiles = this.getStaleFiles();
    const roots = this.getWatchRoots();

    if (roots.length > 0) {
      this.watcher = watchFs(roots, {
        ignoreInitial: true,
        followSymlinks: false,
        awaitWriteFinish: {
          stabilityThreshold: 200,
          pollInterval: 50,
        },
        ignored: (filePath: string) => this.isIgnored(filePath),
      })
        .on('all', (event: string, changedPath: string) => {
          if (generation !== this.watchGeneration) return;
          const resolvedPath = path.resolve(changedPath);
          const action = this.getRefreshAction(
            event as WatchEvent,
            resolvedPath,
          );
          let marked = false;
          if (action === 'auto') {
            marked = this.refreshState.markExtensionContentChanged(
              'extension content files changed',
            );
          } else if (action === 'stale') {
            marked = this.refreshState.markExtensionsChanged(
              'extension files changed',
            );
          }
          debugLogger.debug('Extension file event classified', {
            event,
            path: resolvedPath,
            action,
            marked,
          });
        })
        .on('error', (error: unknown) => {
          debugLogger.warn('Extension file watcher error:', error);
        });
    }

    if (!fs.existsSync(this.extensionsDir)) {
      this.watchExtensionsParent();
    }
    this.startGenerationPolling();
  }

  // 【補足】監視を止める。世代番号を進めるので、閉じる前に届いたイベントも無視される。
  // closeFileWatcher() は非同期なので、失敗はログに出すだけにする（呼び出し元を待たせない）。
  stopWatching(): void {
    const watcher = this.watcher;
    const bootstrapWatcher = this.bootstrapWatcher;
    this.watcher = undefined;
    this.bootstrapWatcher = undefined;
    this.watching = false;
    this.watchGeneration++;
    if (this.generationPoller) clearInterval(this.generationPoller);
    this.generationPoller = undefined;
    this.mutationListenerDisposer?.();
    this.mutationListenerDisposer = undefined;
    this.endPendingMutationSuppressions();
    closeFileWatcher(watcher).catch((error: unknown) => {
      debugLogger.warn('Extension file watcher close error:', error);
    });
    closeFileWatcher(bootstrapWatcher).catch((error: unknown) => {
      debugLogger.warn('Extension bootstrap watcher close error:', error);
    });
  }

  restartWatching(): void {
    this.startWatching();
  }

  // 【補足】監視するルートの一覧。`link` 型の拡張（ローカルのディレクトリを直接参照する開発用インストール）は
  // 実体が拡張ディレクトリの外にあるので、リンク元も監視対象に加える。
  private getWatchRoots(): string[] {
    const roots = new Set<string>();
    if (fs.existsSync(this.extensionsDir)) {
      roots.add(this.extensionsDir);
    }
    roots.add(this.storeStatePath);
    for (const extension of this.config.getActiveExtensions()) {
      if (extension.installMetadata?.type === 'link') {
        const rawSource = extension.installMetadata.source;
        const source = rawSource ? path.resolve(rawSource) : undefined;
        if (source && fs.existsSync(source)) {
          roots.add(source);
        }
      }
    }
    return [...roots];
  }

  // 【補足】有効な拡張それぞれについて、変わったら再読み込みが必要になるファイルの絶対パスを集める。
  private getStaleFiles(): Set<string> {
    const files = new Set<string>();
    for (const extension of this.config.getActiveExtensions()) {
      for (const filePath of extension.contextFiles) {
        files.add(path.resolve(filePath));
      }
      for (const name of getExtensionContextFileNames(extension)) {
        files.add(path.resolve(extension.path, name));
      }
      this.addManifestFileReference(
        files,
        extension.path,
        extension.config.hooks,
      );
      this.addManifestFileReference(
        files,
        extension.path,
        extension.config.lspServers,
      );
    }
    return files;
  }

  // 【補足】マニフェストの hooks / lspServers がファイルパス（文字列）で指定されている場合だけ、そのファイルを追加する
  // （オブジェクトで直接定義されている場合はマニフェスト自体の変更で検知できる）。
  private addManifestFileReference(
    files: Set<string>,
    extensionPath: string,
    value: unknown,
  ): void {
    if (typeof value !== 'string') return;
    files.add(
      path.isAbsolute(value)
        ? path.resolve(value)
        : path.resolve(extensionPath, value),
    );
  }

  // 【補足】拡張ディレクトリがまだ存在しない（または削除された）とき、親ディレクトリを深さ 0 で監視し、
  // 拡張ディレクトリが作られたら再読み込みを要求して監視を張り直す。
  // queueMicrotask() で張り直しを現在のイベント処理の後に回し、コールバック中に自身の監視を閉じないようにしている。
  private watchExtensionsParent(): void {
    this.closeBootstrapWatcher();
    const parentDir = path.dirname(this.extensionsDir);
    const dirBasename = path.basename(this.extensionsDir);
    const generation = this.watchGeneration;
    this.bootstrapWatcher = watchFs(parentDir, {
      ignoreInitial: true,
      followSymlinks: false,
      depth: 0,
      ignored: (filePath: string) =>
        filePath !== parentDir && path.basename(filePath) !== dirBasename,
    })
      .on('all', (_event: string, changedPath: string) => {
        if (generation !== this.watchGeneration) return;
        if (path.basename(changedPath) !== dirBasename) return;
        if (!fs.existsSync(this.extensionsDir)) return;
        this.refreshState.markExtensionsChanged('extension directory created');
        queueMicrotask(() => {
          if (this.watching) {
            this.restartWatching();
          }
        });
      })
      .on('error', (error: unknown) => {
        debugLogger.warn('Extension bootstrap watcher error:', error);
      });
  }

  // 【補足】変更されたパスを分類する。戻り値 false は「何もしない」。判定順:
  // 1. ストアの state.json → generation を読み、変化を通知（ここで直接通知するので false を返す）。
  // 2. staleFiles に含まれる → 'stale'。
  // 3. 拡張ディレクトリ自体 → 削除されたら親の監視に切り替えて 'stale'。
  // 4. 拡張ディレクトリ配下 → getUserExtensionRefreshAction()、それ以外 → link 型拡張として判定。
  private getRefreshAction(
    event: WatchEvent,
    changedPath: string,
  ): RefreshAction | false {
    if (changedPath === path.resolve(this.storeStatePath)) {
      const generation = this.readStoreGeneration();
      if (generation !== undefined) {
        this.markStoreGenerationChanged(generation, true);
      } else {
        this.refreshState.markExtensionsChanged(
          'extension store generation changed',
        );
      }
      return false;
    }
    if (this.staleFiles.has(changedPath)) {
      return 'stale';
    }
    if (changedPath === path.resolve(this.extensionsDir)) {
      if (event === 'unlinkDir') {
        this.watchExtensionsParent();
        return 'stale';
      }
      return false;
    }
    if (isSubpath(this.extensionsDir, changedPath)) {
      return this.getUserExtensionRefreshAction(event, changedPath);
    }
    return this.getLinkedExtensionRefreshAction(changedPath);
  }

  // 【補足】ユーザー拡張ディレクトリ配下の変更を分類する。
  // - 直下（parts が 1 要素）: extension-enablement.json か、拡張ディレクトリの追加・削除なら 'stale'。
  // - 拡張の中: マニフェストが無い（インストール途中や削除中）なら 'stale'、あれば拡張内の相対パスで判定する。
  private getUserExtensionRefreshAction(
    event: WatchEvent,
    changedPath: string,
  ): RefreshAction | false {
    const relative = path.relative(this.extensionsDir, changedPath);
    const parts = relative.split(path.sep).filter(Boolean);
    if (parts.length === 1) {
      if (TOP_LEVEL_FILES.has(parts[0])) return 'stale';
      if (event === 'addDir' || event === 'unlinkDir') return 'stale';
      return false;
    }
    if (
      !fs.existsSync(
        path.join(this.extensionsDir, parts[0], 'qwen-extension.json'),
      )
    ) {
      return 'stale';
    }
    const runtimePath = parts.slice(1);
    return this.getRuntimePathRefreshAction(runtimePath);
  }

  // 【補足】link 型拡張のリンク元配下の変更を分類する。リンク元ディレクトリ自体の変更は 'stale'。
  private getLinkedExtensionRefreshAction(
    changedPath: string,
  ): RefreshAction | false {
    for (const extension of this.config.getActiveExtensions()) {
      if (extension.installMetadata?.type !== 'link') continue;
      const rawSource = extension.installMetadata.source;
      const source = rawSource ? path.resolve(rawSource) : undefined;
      if (!source || !isSubpath(source, changedPath)) continue;
      const relative = path.relative(source, changedPath);
      const parts = relative.split(path.sep).filter(Boolean);
      return parts.length === 0
        ? 'stale'
        : this.getRuntimePathRefreshAction(parts);
    }
    return false;
  }

  // 【補足】拡張ルートからの相対パスの先頭要素で分類する（例: ['skills', 'foo', 'SKILL.md'] → 'auto'）。
  private getRuntimePathRefreshAction(parts: string[]): RefreshAction | false {
    if (EXTENSION_FILES.has(parts[0]) || STALE_DIRS.has(parts[0])) {
      return 'stale';
    }
    if (AUTO_REFRESH_DIRS.has(parts[0])) {
      return 'auto';
    }
    return false;
  }

  // 【補足】監視しないパス: node_modules、.git、エディターの一時ファイルなど。
  // Windows の区切り文字 \ を / にそろえ、前後に / を付けてから部分一致で調べる。
  private isIgnored(filePath: string): boolean {
    const normalized = filePath.replace(/\\/g, '/');
    const searchablePath = `/${normalized}/`;
    if (
      searchablePath.includes('/node_modules/') ||
      searchablePath.includes('/.git/')
    ) {
      return true;
    }
    const basename = normalized.split('/').pop() ?? '';
    return (
      basename === '.DS_Store' ||
      basename.endsWith('~') ||
      basename.endsWith('.swp') ||
      basename.endsWith('.tmp')
    );
  }

  // 【補足】拡張マネージャー（インストール・更新・削除を行う core 側のクラス）の書き換え開始/終了イベントを購読する。
  // 開始時に通知の抑止を始め、終了時に抑止を解除する。CLI 自身による変更を「外部での変更」と誤って通知しないため。
  // すべての抑止が終わったら（onSettle）、新しい拡張構成に合わせて監視を張り直す。
  private subscribeExtensionManagerMutations(): void {
    const manager = this.config.getExtensionManager();
    this.mutationListenerDisposer = manager.addMutationListener(
      (event: ExtensionMutationEvent) => {
        if (event.phase === 'start') {
          this.mutationSuppressionEnds.set(
            event.id,
            this.refreshState.beginSuppression(() =>
              this.restartAfterMutation(),
            ),
          );
          return;
        }
        const endSuppression = this.mutationSuppressionEnds.get(event.id);
        if (!endSuppression) {
          return;
        }
        this.mutationSuppressionEnds.delete(event.id);
        endSuppression();
      },
    );
  }

  private endPendingMutationSuppressions(): void {
    const endSuppressions = [...this.mutationSuppressionEnds.values()];
    this.mutationSuppressionEnds.clear();
    for (const endSuppression of endSuppressions) {
      endSuppression();
    }
  }

  private restartAfterMutation(): void {
    if (this.watching) {
      this.restartWatching();
    }
  }

  private closeBootstrapWatcher(): void {
    const bootstrapWatcher = this.bootstrapWatcher;
    this.bootstrapWatcher = undefined;
    closeFileWatcher(bootstrapWatcher).catch((error: unknown) => {
      debugLogger.warn('Extension bootstrap watcher close error:', error);
    });
  }

  // 【補足】ファイル監視の取りこぼしに備えて、ストアの generation を 30 秒ごとにも確認する。
  // unref() により、このタイマーがプロセスの終了を妨げないようにする。
  private startGenerationPolling(): void {
    if (this.generationPoller) clearInterval(this.generationPoller);
    this.pollStoreGeneration();
    this.generationPoller = setInterval(
      () => this.pollStoreGeneration(),
      30_000,
    );
    this.generationPoller.unref?.();
  }

  private pollStoreGeneration(): void {
    const generation = this.readStoreGeneration();
    if (generation === undefined) return;
    this.markStoreGenerationChanged(generation);
  }

  private markStoreGenerationChanged(generation: number, force = false): void {
    const previous = this.observedStoreGeneration;
    // First observed generation — establish baseline without firing a change
    // notification. On a fresh install, state.json doesn't exist yet so the
    // baseline is undefined; the store then writes generation:0 and the next
    // poll sees undefined→0. That transition is baseline establishment, not
    // a real extension change (see #7029).
    //
    // 日本語
    // 最初に取得した世代は比較の基準として使い、変更を通知しない。
    // 新規インストールでは state.json がまだ存在しないため、
    // 基準は undefined。その後ストアが generation:0 を書き、次のポーリングでは
    // undefined → 0 の変化が見える。これは比較の基準を作っただけで、
    // 拡張機能が変わったわけではない（#7029 を参照）。
    if (previous === undefined) {
      this.observedStoreGeneration = generation;
      return;
    }
    // 【補足】同じ世代なら何もしない（ただしファイル監視から呼ばれた force=true のときは通知する）。
    // 抑止中は観測値を更新せずに戻る（その世代は次回の確認で改めて比較される）。
    // 通知できた、または既に再読み込み待ちのときだけ観測値を更新する。
    if (!force && previous === generation) return;
    if (this.refreshState.isSuppressed()) return;
    const marked = this.refreshState.markExtensionsChanged(
      'extension store generation changed',
    );
    if (marked || this.refreshState.needsExtensionRefresh()) {
      this.observedStoreGeneration = generation;
    }
  }

  // 【補足】state.json の generation（拡張ストアが更新のたびに増やす番号）を読む。無い・壊れている場合は undefined。
  private readStoreGeneration(): number | undefined {
    try {
      const parsed = JSON.parse(
        fs.readFileSync(this.storeStatePath, 'utf8'),
      ) as { generation?: unknown };
      return typeof parsed.generation === 'number'
        ? parsed.generation
        : undefined;
    } catch {
      return undefined;
    }
  }
}
