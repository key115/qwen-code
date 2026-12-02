/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import {
  accessSync,
  constants,
  lstatSync,
  readlinkSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { watch, type FSWatcher } from 'chokidar';
import { closeFileWatcher } from '../utils/file-watcher-cleanup.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import type { FileChangeEvent } from './types.js';

const debugLogger = createDebugLogger('FILE_CHANGED_WATCHER');

// 【補足】このファイルの役割: FileChanged フックイベントのためのファイル監視（chokidar ライブラリを利用）。
// 指定されたパス（ファイルやディレクトリ）に追加・変更・削除が起きたら、コンストラクタで渡された notify コールバックを
// 1 件ずつ順番に呼ぶ。主な呼び出し元: packages/core/src/hooks/hookSystem.ts（new FileChangedWatcher(...) で生成し、
// notify の中で fireFileChangedEvent() を呼んで FileChanged フックを発火、setPaths() で監視対象を更新）。
// 用語:
//   - paths: 監視を要求されたパス（ユーザー指定の表記のまま、絶対パス化したもの）。
//   - staticFiles: 「そのファイル自体」だけを監視する静的ファイル（ディレクトリ配下は見ない）。それ以外は dynamic（配下も監視）。
//   - observed（observationPath）: シンボリックリンクを解決した実体パス。実際の監視は実体に対して行い、
//     通知時には要求された表記（alias）のパスに戻して notify に渡す。
// 設計上の工夫: 監視対象がまだ存在しない/削除されても再出現を検知できるよう、存在する祖先ディレクトリ（＋その親）を監視する。
// 非同期処理は reconfiguration（Promise チェーン）で直列化し、setPaths の連続呼び出しが競合しないようにしている。

// 【補足】filePath が root 自身または root 配下にあるか（root 自身なら relative は '' で true）。
function isWithin(root: string, filePath: string): boolean {
  const relative = path.relative(root, filePath);
  return (
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

// 【補足】filePath の親から上へ遡り、実在する最も近い祖先ディレクトリを返す（監視の起点にする）。
// ENOENT 以外のエラー（権限など）やルートまで遡っても見つからない場合は undefined。
function discoveryRoot(filePath: string): string | undefined {
  let directory = path.dirname(filePath);
  while (true) {
    try {
      return statSync(directory).isDirectory() ? directory : undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        debugLogger.warn(
          `Could not inspect watch directory ${directory}:`,
          error,
        );
        return undefined;
      }
      const parent = path.dirname(directory);
      if (parent === directory) return undefined;
      directory = parent;
    }
  }
}

// 【補足】実際に監視すべき実体パスを求める。手順:
//   1. realpath で解決できればそれを返す。
//   2. 存在しない（ENOENT）場合、filePath 自体が壊れたシンボリックリンクなら、リンク先を再帰的に解決する。
//   3. それも無理なら、親ディレクトリを再帰的に解決し、末尾の名前を付け足す（まだ存在しないファイル用）。
function observationPath(filePath: string): string {
  try {
    return realpathSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return filePath;
  }
  try {
    return observationPath(
      path.resolve(path.dirname(filePath), readlinkSync(filePath)),
    );
  } catch {
    const parent = path.dirname(filePath);
    return parent === filePath
      ? filePath
      : path.join(observationPath(parent), path.basename(filePath));
  }
}

// 【補足】フィールドの役割:
//   - lifetime: close() で中断される AbortController。以後の処理を止め、notify にも signal として渡す。
//   - changes: notify 待ちの変更キュー。draining: キューを処理中の Promise（同時に 1 つだけ）。
//   - reconfiguration: setPaths の処理を直列化する Promise チェーン。
//   - settleReady: chokidar の 'ready' 待ちを close() 時に強制解除するための resolve 関数。
//   - closing: close() の多重呼び出しで同じ Promise を返すためのもの。
export class FileChangedWatcher {
  private watcher?: FSWatcher;
  private paths: string[] = [];
  private staticFiles: string[] = [];
  private observedPaths: string[] = [];
  private readonly lifetime = new AbortController();
  private changes: Array<{ filePath: string; event: FileChangeEvent }> = [];
  private draining?: Promise<void>;
  private reconfiguration: Promise<void> = Promise.resolve();
  private settleReady?: () => void;
  private closing?: Promise<void>;

  constructor(
    private readonly notify: (
      filePath: string,
      event: FileChangeEvent,
      signal: AbortSignal,
    ) => Promise<void>,
  ) {}

  // 【補足】監視対象を（再）設定する。手順:
  //   1. パスを絶対化・重複除去・ソートし、staticFiles は paths に含まれるものだけ残す。
  //   2. 前回の設定と完全に同じなら何もしない（不要な監視の張り直しを避ける）。
  //   3. 既存の watcher を停止し（対象外になった変更はキューから捨てる）、新しい設定を保存する。
  //   4. 監視起点（実在する祖先、可能ならその親）を計算し、chokidar で監視を開始して 'ready' を待つ。
  // 処理全体を this.reconfiguration に連結するので、前回の setPaths が終わってから実行される。
  setPaths(
    paths: readonly string[],
    staticFiles: readonly string[] = [],
  ): Promise<void> {
    const next = [
      ...new Set(paths.map((filePath) => path.resolve(filePath))),
    ].sort();
    const files = [...new Set(staticFiles.map((file) => path.resolve(file)))]
      .filter((file) => next.includes(file))
      .sort();
    const staticSet = new Set(files);
    this.reconfiguration = this.reconfiguration.then(async () => {
      if (this.lifetime.signal.aborted) return;
      const observed = next.map(observationPath);
      const staticTargets = new Set(
        observed.filter((_, index) => staticSet.has(next[index])),
      );
      const dynamic = observed.filter(
        (_, index) => !staticSet.has(next[index]),
      );
      if (
        next.length === this.paths.length &&
        next.every((filePath, index) => filePath === this.paths[index]) &&
        files.length === this.staticFiles.length &&
        files.every(
          (filePath, index) => filePath === this.staticFiles[index],
        ) &&
        observed.every(
          (filePath, index) => filePath === this.observedPaths[index],
        ) &&
        (next.length > 0 || !this.watcher)
      ) {
        return;
      }
      await this.stopWatcher(next, staticSet);
      if (this.lifetime.signal.aborted) return;
      this.paths = next;
      this.staticFiles = files;
      this.observedPaths = observed;
      if (next.length === 0) return;
      try {
        // Observe surviving ancestors so missing or replaced roots can reappear.
        // 存在している祖先を監視し、存在しない/置き換えられた監視対象が再出現したときに検知できるようにする。
        // 【補足】起点が見つからないパスがある場合は this.paths を空にし、次回の setPaths で必ず張り直されるようにする。
        const anchors = observed.map(discoveryRoot);
        if (anchors.some((root) => root === undefined)) this.paths = [];
        // Keep a ready parent observer when an anchor's unlinkDir is missed.
        // 起点ディレクトリの unlinkDir（ディレクトリ削除）イベントを取りこぼしても大丈夫なよう、
        // 準備済みの親ディレクトリの監視を維持しておく（読み取り可能な親があればそちらを監視起点にする）。
        const watchRoots = [
          ...new Set(
            anchors
              .filter((root) => root !== undefined)
              .map((root) => {
                const parent = discoveryRoot(root);
                if (!parent) return root;
                try {
                  if (!lstatSync(parent).isDirectory()) return root;
                  accessSync(parent, constants.R_OK);
                  return parent;
                } catch {
                  return root;
                }
              }),
          ),
        ];
        if (watchRoots.length === 0) return;
        const watcher = watch(watchRoots, {
          ignoreInitial: true,
          // 【補足】ignored は「このパスを監視対象から外すか」を返す関数（true = 無視）。判定順:
          //   1. 通常ファイル/ディレクトリ以外（ソケット等）は無視。
          //   2. `.<12 桁の16進>.tmp` 形式の一時ファイル（アトミック書き込みの途中ファイル）は、明示的な対象でなければ無視。
          //   3. dynamic な対象の配下は監視する（ただし .git / node_modules 配下は除く）。
          //   4. 静的ファイルそのものは監視（ただしディレクトリなら無視）。
          //   5. それ以外は、要求パスの祖先（下へ辿る必要がある道筋）だけ監視し、他はすべて無視。
          ignored: (candidate, stats) => {
            if (stats && !stats.isFile() && !stats.isDirectory()) return true;
            const file = path.resolve(candidate);
            if (
              stats?.isFile() &&
              /\.[0-9a-f]{12}\.tmp$/.test(path.basename(file)) &&
              !observed.includes(file)
            )
              return true;
            if (
              dynamic.some(
                (root) =>
                  isWithin(root, file) &&
                  !path
                    .relative(root, file)
                    .split(path.sep)
                    .some((part) => part === '.git' || part === 'node_modules'),
              )
            )
              return false;
            if (staticTargets.has(file)) return stats?.isDirectory() ?? false;
            // Only ancestors of requested paths may lead discovery downward.
            // 下位へ辿って探索してよいのは、要求されたパスの祖先だけ。
            return !observed.some((root) => isWithin(file, root));
          },
          // 【補足】シンボリックリンクは辿らない（実体パスは observationPath で解決済み）。
          // awaitWriteFinish: ファイルサイズが 200ms 変化しなくなるまで（50ms 間隔で確認）イベントを遅らせ、書き込み途中の通知を防ぐ。
          followSymlinks: false,
          awaitWriteFinish: { stabilityThreshold: 200, pollInterval: 50 },
        });
        this.watcher = watcher;
        // 【補足】chokidar の 'ready'（初回スキャン完了）またはエラーまで待つ。close() が先に呼ばれた場合は
        // settleReady 経由で強制的に解決される。'all' はすべての種類のイベントを受け取るリスナー。
        await new Promise<void>((resolve) => {
          this.settleReady = resolve;
          watcher
            .on('all', (event, filePath) => {
              if (this.lifetime.signal.aborted || this.watcher !== watcher) {
                return;
              }
              const resolved = path.resolve(filePath);
              if (event === 'unlinkDir' && watchRoots.includes(resolved)) {
                this.paths = [];
                const parent = discoveryRoot(resolved);
                if (parent && !watchRoots.includes(parent)) {
                  watchRoots.push(parent);
                  // Keep the watcher alive so pending file unlinks still drain.
                  // watcher を生かしたままにし、保留中のファイル削除イベントが引き続き処理されるようにする。
                  watcher.add(parent);
                }
                return;
              }
              if (event !== 'add' && event !== 'change' && event !== 'unlink')
                return;
              // 【補足】実体パス（resolved）を、要求された表記（alias）のパスに変換する。
              // 例: 要求 `/proj/link` → 実体 `/data/real` のとき、`/data/real/a.txt` の変更は `/proj/link/a.txt` として通知する。
              // 同じ実体を複数の alias が指す場合は、それぞれの alias で通知する（Set で重複は除去）。
              const aliases = next.flatMap((alias, index) => {
                const target = observed[index];
                if (
                  staticSet.has(alias)
                    ? resolved !== target
                    : !isWithin(target, resolved)
                )
                  return [];
                return [path.join(alias, path.relative(target, resolved))];
              });
              for (const filePath of new Set(aliases)) {
                this.changes.push({ filePath, event });
              }
              this.drain();
            })
            .on('error', (error) => {
              if (this.watcher === watcher) this.paths = [];
              debugLogger.warn('File watcher failed:', error);
              resolve();
            })
            .once('ready', resolve);
        });
        this.settleReady = undefined;
      } catch (error) {
        this.paths = [];
        debugLogger.warn('Could not start file watcher:', error);
      }
    });
    return this.reconfiguration;
  }

  // 【補足】監視を終了する。lifetime を中断してキューを捨て、'ready' 待ちを解除したうえで、
  // 進行中の再設定 → watcher の停止 → 処理中の notify の完了、の順に待つ。何度呼んでも同じ Promise を返す（冪等）。
  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.lifetime.abort();
    this.changes = [];
    this.settleReady?.();
    this.closing = (async () => {
      await this.reconfiguration;
      await this.stopWatcher();
      await this.draining;
    })();
    return this.closing;
  }

  // 【補足】現在の watcher を停止する。キュー内の変更のうち、新しい監視対象（retainedPaths）に含まれないものは捨てる。
  private async stopWatcher(
    retainedPaths: readonly string[] = [],
    staticFiles: ReadonlySet<string> = new Set(),
  ): Promise<void> {
    this.changes = this.changes.filter(({ filePath }) =>
      retainedPaths.some((root) =>
        staticFiles.has(root) ? root === filePath : isWithin(root, filePath),
      ),
    );
    const watcher = this.watcher;
    this.watcher = undefined;
    // macOS exit cleanup may leave the native watcher open; keep its error handler.
    // macOS では終了時の後片付けでネイティブの watcher が開いたまま残ることがあるので、error ハンドラーは外さずに残す。
    // 【補足】ハンドラーの無い 'error' イベントは Node.js では例外としてプロセスを落とすため。
    watcher?.removeAllListeners('all');
    watcher?.removeAllListeners('ready');
    try {
      await closeFileWatcher(watcher);
    } catch (error) {
      debugLogger.warn('Could not close file watcher:', error);
    }
  }

  // 【補足】変更キューを先頭から 1 件ずつ notify に渡す（並列実行しない＝ FileChanged フックは直列に発火）。
  // すでに処理中なら何もしない。処理ループ終了後（finally）にキューへ新たな変更が積まれていれば、再度 drain する
  // （ループ終了判定と finally の間に push された変更を取りこぼさないため）。notify の例外はログに出して続行する。
  private drain(): void {
    if (this.draining) return;
    this.draining = (async () => {
      while (!this.lifetime.signal.aborted) {
        const change = this.changes.shift();
        if (!change) break;
        try {
          await this.notify(
            change.filePath,
            change.event,
            this.lifetime.signal,
          );
        } catch (error) {
          if (!this.lifetime.signal.aborted) {
            debugLogger.warn('FileChanged hook failed:', error);
          }
        }
      }
    })().finally(() => {
      this.draining = undefined;
      if (this.changes.length > 0 && !this.lifetime.signal.aborted)
        this.drain();
    });
  }
}
