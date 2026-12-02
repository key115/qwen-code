/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FileChangedWatcher } from './file-changed-watcher.js';

// 【補足】このファイルの役割: file-changed-watcher.ts の FileChangedWatcher のライフサイクル（監視の開始・再試行・停止・再設定）のテスト。
// FileChangedWatcher は hookSystem.ts から生成され、FileChanged フックのために chokidar でファイル変更を監視し、
// 変更を 1 件ずつ notify コールバックへ渡す。ここでは chokidar をモックし、ignored 関数の判定（探索範囲の制限）、
// エラー後の再試行、エラー状態の watcher の後片付け、ready 前の close、コールバック内での再設定時のキュー保持を検証する。
// （実ファイルシステムを使う詳細な挙動のテストは file-changed-watcher.test.ts 側）
//
// 【補足】chokidar.watch をモックに差し替える。vi.mock はファイル先頭へ巻き上げられるため、参照する watch は vi.hoisted で作る。
const { watch } = vi.hoisted(() => ({ watch: vi.fn() }));
vi.mock('chokidar', () => ({ watch }));

// 【補足】chokidar が返す FSWatcher の代わりの偽オブジェクト。EventEmitter なので emit('ready') / emit('error') /
// emit('all', ...) でテストから任意のイベントを発生させられる。close() は解決済み Promise を返すモック。
function nativeWatcher() {
  return Object.assign(new EventEmitter(), {
    close: vi.fn().mockResolvedValue(undefined),
  });
}

describe('FileChangedWatcher lifecycle', () => {
  let watcher: FileChangedWatcher;
  let nativeWatchers: Array<ReturnType<typeof nativeWatcher>>;
  const root = path.resolve('retained');

  // 【補足】watch() が呼ばれるたびに新しい偽 watcher を作って配列に記録し、何回目の watch() かで個別に操作できるようにする。
  beforeEach(() => {
    nativeWatchers = [];
    watch.mockReset().mockImplementation(() => {
      const next = nativeWatcher();
      nativeWatchers.push(next);
      return next;
    });
  });

  // 【補足】`watcher?.close()` のオプショナルチェーンで、watcher 未生成のテストでも安全に後片付けする。
  afterEach(async () => {
    await watcher?.close();
  });

  // 【補足】chokidar に渡した ignored 関数（第 2 引数のオプション）を取り出し、探索範囲の判定を直接検証する。
  // - 無視される: ディレクトリ監視配下の .git / node_modules、無関係な兄弟パス（`${root}-other`）。
  // - 無視されない: 監視ルート自身と祖先（再出現の検知用）、深い配下のファイル、.github や node_modules-old のような似た名前、
  //   明示的に指定された .git/HEAD や node_modules/selected 自体とその配下・祖先。
  // - 静的ファイル（setPaths の第 2 引数）がディレクトリとして現れた場合や、ソケット等の特殊ファイルは無視される。
  // 大きなリポジトリで .git や node_modules を丸ごと監視して OS の監視上限を使い切るのを防ぐための制限。
  it('bounds dynamic traversal while preserving explicit paths and discovery ancestors', async () => {
    watcher = new FileChangedWatcher(vi.fn().mockResolvedValue(undefined));
    const explicitRoot = path.join(root, 'node_modules', 'selected');
    const explicitFile = path.join(root, '.git', 'HEAD');
    const registration = watcher.setPaths(
      [root, explicitRoot, explicitFile],
      [explicitFile],
    );
    await vi.waitFor(() => expect(watch).toHaveBeenCalledOnce());
    const ignored = watch.mock.calls[0][1].ignored;
    const file = { isFile: () => true, isDirectory: () => false };
    const directory = { isFile: () => false, isDirectory: () => true };
    for (const candidate of [
      path.join(root, '.git', 'objects', 'pack'),
      path.join(root, 'node_modules', 'other', 'index.js'),
      path.join(root, 'deep', 'node_modules', 'package'),
      path.join(root, 'deep', '.git'),
      `${root}-other`,
    ]) {
      expect(ignored(candidate)).toBe(true);
      expect(ignored(candidate, directory)).toBe(true);
    }
    for (const candidate of [
      root,
      path.dirname(root),
      path.join(root, 'first', 'second', 'third', 'topic.md'),
      path.join(root, '.github', 'workflows', 'ci.yml'),
      path.join(root, 'node_modules-old', 'topic.md'),
      path.dirname(explicitFile),
      explicitFile,
      path.dirname(explicitRoot),
      explicitRoot,
      path.join(explicitRoot, 'lib', 'index.js'),
    ]) {
      expect(ignored(candidate)).toBe(false);
      expect(ignored(candidate, file)).toBe(false);
    }
    expect(ignored(explicitFile, directory)).toBe(true);
    expect(
      ignored(path.join(root, 'socket'), {
        isFile: () => false,
        isDirectory: () => false,
      }),
    ).toBe(true);
    nativeWatchers[0].emit('ready');
    await registration;
  });

  // 【補足】ready の前後どちらで chokidar がエラー（例: 監視数上限 watch limit exceeded）を出しても、
  // 同じパスで setPaths() を再度呼べば新しい watcher で張り直される（エラー時に内部の paths を空にして「変更なし」判定を回避する）。
  // 古い watcher は close され、古い watcher から遅れて届いたエラーでは再度張り直さない（watch は 2 回のまま）ことも確認する。
  it.each(['before ready', 'after ready'])(
    'retries unchanged paths after an error %s',
    async (timing) => {
      watcher = new FileChangedWatcher(vi.fn().mockResolvedValue(undefined));
      const registration = watcher.setPaths([root]);
      await vi.waitFor(() => expect(watch).toHaveBeenCalledTimes(1));
      if (timing === 'after ready') {
        nativeWatchers[0].emit('ready');
        await registration;
      }
      nativeWatchers[0].emit('error', new Error('watch limit exceeded'));
      await registration;

      const retry = watcher.setPaths([root]);
      await vi.waitFor(() => expect(watch).toHaveBeenCalledTimes(2));
      nativeWatchers[1].emit('ready');
      await retry;
      expect(nativeWatchers[0].close).toHaveBeenCalledOnce();

      nativeWatchers[0].emit('error', new Error('late error from old watcher'));
      await watcher.setPaths([root]);
      expect(watch).toHaveBeenCalledTimes(2);
    },
  );

  // 【補足】エラーで止まった watcher も、空のパスを設定したときに close され、その後に届いたイベントは notify されないことを確認する。
  it('closes a failed watcher when clearing its paths', async () => {
    const notify = vi.fn().mockResolvedValue(undefined);
    watcher = new FileChangedWatcher(notify);
    const registration = watcher.setPaths([root]);
    await vi.waitFor(() => expect(watch).toHaveBeenCalledOnce());
    nativeWatchers[0].emit('error', new Error('watch limit exceeded'));
    await registration;

    await watcher.setPaths([]);
    expect(nativeWatchers[0].close).toHaveBeenCalledOnce();
    nativeWatchers[0].emit('all', 'change', path.join(root, 'late.md'));
    expect(notify).not.toHaveBeenCalled();
  });

  // 【補足】ready を待っている途中で close() しても setPaths() の Promise が永久に待ち続けない（解決される）ことを確認する。
  // close 後の setPaths() は新しい watcher を作らない。
  it('settles registration when closing before the native ready event', async () => {
    watcher = new FileChangedWatcher(vi.fn().mockResolvedValue(undefined));
    const registration = watcher.setPaths([root]);
    await vi.waitFor(() => expect(watch).toHaveBeenCalledOnce());
    await Promise.all([registration, watcher.close()]);
    await watcher.setPaths([root]);
    expect(nativeWatchers[0].close).toHaveBeenCalledOnce();
    expect(watch).toHaveBeenCalledOnce();
  });

  // 【補足】notify（＝FileChanged フック）の中から setPaths() で監視対象を変更した場合のキューの扱いを検証する。
  // 手順: 1) 1 件目の notify を gate（手動で解決する Promise）で止める。2) その間に 4 件のイベントを発生させる。
  // 3) gate を開けると notify 内で [root, added] に再設定される。4) 監視が続く root 配下の queued.md は保持されて通知され、
  // 監視から外れた removed 配下や無関係なパスのイベントは捨てられる。notify が直列に呼ばれることも確認している。
  it('preserves queued events in retained roots when a callback reconfigures paths', async () => {
    // 【補足】`!`（明確な代入アサーション）は「後で必ず代入される」とコンパイラに伝える記法。Promise のコンストラクタ内で代入するため必要。
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const removed = path.resolve('removed');
    const added = path.resolve('added');
    const notify = vi
      .fn()
      .mockImplementationOnce(async () => {
        await gate;
        await watcher.setPaths([root, added]);
      })
      .mockResolvedValue(undefined);
    watcher = new FileChangedWatcher(notify);
    try {
      const registration = watcher.setPaths([root, removed]);
      await vi.waitFor(() => expect(watch).toHaveBeenCalledOnce());
      nativeWatchers[0].emit('ready');
      await registration;

      const running = path.join(root, 'running.md');
      const queued = path.join(root, 'queued.md');
      nativeWatchers[0].emit('all', 'change', running);
      nativeWatchers[0].emit('all', 'change', queued);
      nativeWatchers[0].emit('all', 'change', path.join(removed, 'dropped.md'));
      nativeWatchers[0].emit('all', 'change', `${root}-other/dropped.md`);
      expect(notify).toHaveBeenCalledTimes(1);
      release();

      await vi.waitFor(() => expect(watch).toHaveBeenCalledTimes(2));
      nativeWatchers[1].emit('ready');
      await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(2));
      expect(notify.mock.calls.map(([filePath]) => filePath)).toEqual([
        running,
        queued,
      ]);
    } finally {
      // 【補足】テストが途中で失敗しても gate を開け、notify が永久に待ち続けて後片付け（close）が終わらない事態を防ぐ。
      release();
    }
  });
});
