/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { FSWatcher } from 'chokidar';
import { isSlowTestHost } from '../test-utils/slow-test-host.js';
import { FileChangedWatcher } from './file-changed-watcher.js';

// 【補足】このファイルの役割: file-changed-watcher.ts の FileChangedWatcher を、実際の一時ディレクトリと実ファイルで動かす結合テスト。
// FileChangedWatcher は hookSystem.ts から生成され、FileChanged フック用に chokidar でファイル変更を監視し、
// notify(filePath, event, signal) を 1 件ずつ直列に呼ぶ。ここでは次を検証する:
// - 初回スキャンを通知しない／将来作られる入れ子のファイルの add・change・unlink を通知する
// - 監視対象の差し替え・静的ファイル（そのファイルだけ監視）と動的ルート（配下を再帰監視）の違い
// - .git / node_modules やアトミック書き込みの一時ファイルを無視する
// - 存在しないパス・削除後の再作成・シンボリックリンク（別名での通知、リンク先の差し替え）への追従
// - コールバック失敗後も継続、直列実行、close 時の中断とキュー破棄、ready 前の close
// （chokidar をモックした単体寄りのテストは file-changed-watcher-lifecycle.test.ts 側）
// ファイルシステムイベントは OS 依存で非同期に届くため、delay() で待ったり vi.waitFor() でポーリングしたりしている。

// The macOS nightly legs run on contended 3-core hosts: FSEvents delivery
// plus the watcher's awaitWriteFinish stability polling (200ms threshold,
// 50ms poll) can stretch past 5s under saturation, and the real-file cases
// then read zero notifications (three different cases across the 11-10 to
// 11-13 nightlies). 15s matches the repo's other contended-host waits. An
// idle host keeps the original 5s so a genuinely lost event still fails
// fast instead of burning the contended budget on every machine. Sampled
// once so the wait budget and the ceiling above it cannot disagree if the
// load average crosses the threshold between two reads.
//
// 日本語
// macOS の夜間 CI ジョブは混雑した 3 コアのホストで動く: FSEvents（macOS のファイル変更通知）の配信に加え、
// watcher の awaitWriteFinish による安定待ちポーリング（閾値 200ms、間隔 50ms）が、負荷が飽和すると 5 秒を超えることがあり、
// 実ファイルを使うケースで通知が 0 件と読まれてしまった（11-10〜11-13 の夜間実行で 3 つの異なるケース）。
// 15 秒はリポジトリ内の他の混雑ホスト向け待機時間と揃えている。アイドルなホストでは元の 5 秒のままにし、
// 本当にイベントが失われた場合はすべてのマシンで混雑用の予算を使い切るのではなく素早く失敗させる。
// 判定は 1 回だけ行う（サンプリング）。2 回読む間にロードアベレージが閾値をまたいで、待機予算とその上の上限が食い違うのを防ぐため。
const SLOW_HOST = isSlowTestHost();
const waitOptions = { timeout: SLOW_HOST ? 15_000 : 5_000, interval: 25 };

// The per-wait budget must stay UNDER the case ceiling, or vitest decides
// the outcome first and the diagnostic becomes an opaque runner timeout
// (packages/core/src/test-utils/latency-budget.ts). The multi-wait cases
// chain three to four waits, so the ceiling is lifted above them rather
// than the config ternary (same shape as AuthDialog.test.tsx's
// describe-level timeout). The slow arm covers four 15s waits; the fast arm
// is left undefined so it inherits whatever the lane grants (the 15s off-ECS
// default, or the autofix gate's --testTimeout=60000) instead of outranking
// it with a lower per-file figure (R4-1) — on an idle host the waits resolve
// in milliseconds, so the inherited ceiling is ample.
//
// 日本語
// 1 回の待機予算はテストケース全体の上限より小さくなければならない。さもないと vitest が先に結果を決めてしまい、
// 診断情報が中身のわからないランナーのタイムアウトになる（packages/core/src/test-utils/latency-budget.ts 参照）。
// 複数回待つケースは 3〜4 回の待機を連ねるので、設定ファイル側の三項演算子ではなく、ここでケース上限をそれより上に引き上げる
// （AuthDialog.test.tsx の describe 単位のタイムアウトと同じ形）。低速側は 15 秒の待機 4 回分をカバーする。
// 高速側は undefined のままにして、実行レーンが与える値（ECS 以外での既定 15 秒、または autofix ゲートの --testTimeout=60000）を
// 継承させ、ファイル単位のより小さい値で上書きしないようにする（R4-1）。アイドルなホストでは待機は数ミリ秒で終わるので、継承した上限で十分。
// 【補足】describe の第 2 引数 { timeout } で、この describe 内の全テストのタイムアウトを指定している。
const CEILING_MS = SLOW_HOST ? 90_000 : undefined;
describe('FileChangedWatcher with real files', { timeout: CEILING_MS }, () => {
  let root: string;
  let watcher: FileChangedWatcher;

  // 【補足】テストごとに OS の一時ディレクトリ配下へ専用ディレクトリを作り、afterEach で watcher を閉じてから削除する。
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'file-changed-watcher-'));
  });

  afterEach(async () => {
    await watcher?.close();
    vi.restoreAllMocks();
    await fs.rm(root, { recursive: true, force: true });
  });

  // 【補足】監視開始前から存在する existing.md は通知されず（ignoreInitial）、監視開始後に作られた
  // 存在しなかった入れ子ディレクトリ内のファイルの add → change → unlink が順に通知されることを確認する。
  it('does not replay the initial scan and reports future nested add, change and unlink', async () => {
    await fs.writeFile(path.join(root, 'existing.md'), 'initial');
    // Let pending native write events settle before testing scan suppression.
    // 初回スキャン抑止をテストする前に、保留中のネイティブな書き込みイベントを落ち着かせる。
    await delay(500);
    const notify = vi.fn().mockResolvedValue(undefined);
    watcher = new FileChangedWatcher(notify);
    await watcher.setPaths([root]);
    // Let the native watch finish attaching before mutating the tree: on a
    // contended macOS host chokidar's 'ready' can fire before FSEvents is
    // watching deeply, and a mkdir in that window loses the add permanently
    // (0 notifications, not a slow one). Settle so the future-nested add is
    // observed deterministically.
    // ツリーを変更する前に、ネイティブの監視が張り終わるのを待つ: 混雑した macOS ホストでは、FSEvents が深い階層まで
    // 監視し始める前に chokidar の 'ready' が発火することがあり、その隙間での mkdir は add を永久に失う（遅いのではなく 0 件になる）。
    // 待機を入れることで、将来作られる入れ子ファイルの add を確実に観測できるようにする。
    await delay(500);

    const nested = path.join(root, 'future', 'nested');
    const file = path.join(nested, 'topic.md');
    await fs.mkdir(nested, { recursive: true });
    await fs.writeFile(file, 'created');
    await vi.waitFor(() => {
      expect(notify).toHaveBeenCalledWith(file, 'add', expect.any(AbortSignal));
    }, waitOptions);
    await fs.writeFile(file, 'updated');
    await vi.waitFor(() => {
      expect(notify).toHaveBeenCalledWith(
        file,
        'change',
        expect.any(AbortSignal),
      );
    }, waitOptions);
    await fs.unlink(file);
    await vi.waitFor(() => {
      expect(notify).toHaveBeenCalledWith(
        file,
        'unlink',
        expect.any(AbortSignal),
      );
    }, waitOptions);
    expect(notify.mock.calls.map(([filePath]) => filePath)).toEqual([
      file,
      file,
      file,
    ]);
  });

  // 【補足】setPaths() を呼ぶたびに監視対象が置き換わる（first は監視から外れる）こと、重複指定は 1 つにまとめられること、
  // 空配列で監視を全解除できることを確認する。
  it('replaces watched paths, retains a supplied static file and clears all paths', async () => {
    const first = path.join(root, 'first');
    const second = path.join(root, 'second');
    const staticFile = path.join(root, 'static.txt');
    await Promise.all([fs.mkdir(first), fs.mkdir(second)]);
    await fs.writeFile(staticFile, 'initial');
    const notify = vi.fn().mockResolvedValue(undefined);
    watcher = new FileChangedWatcher(notify);
    await watcher.setPaths([first, staticFile]);
    await watcher.setPaths([second, staticFile]);
    await watcher.setPaths([staticFile, second, second]);

    await fs.writeFile(path.join(first, 'ignored.md'), 'ignored');
    await fs.writeFile(staticFile, 'updated');
    await fs.writeFile(path.join(second, 'included.md'), 'included');
    await vi.waitFor(() => {
      expect(notify).toHaveBeenCalledWith(
        staticFile,
        'change',
        expect.any(AbortSignal),
      );
      expect(notify).toHaveBeenCalledWith(
        path.join(second, 'included.md'),
        'add',
        expect.any(AbortSignal),
      );
    }, waitOptions);
    await delay(300);
    expect(notify.mock.calls).toHaveLength(2);

    await watcher.setPaths([]);
    notify.mockClear();
    await fs.writeFile(staticFile, 'after clearing');
    await fs.writeFile(path.join(second, 'after-clear.md'), 'after clearing');
    await delay(400);
    expect(notify).not.toHaveBeenCalled();
  });

  // 【補足】監視ルート配下でも .git と node_modules の中の変更は通知しない（明示指定されていないため）。
  // 大量のファイルを監視して OS の監視上限を使い切るのを防ぐため。通常の入れ子ファイルは通知される。
  it('ignores implicit VCS and dependency subtrees while observing ordinary nested files', async () => {
    const excluded = [
      path.join(root, '.git', 'objects', 'pack'),
      path.join(root, 'node_modules', 'package', 'index.js'),
    ];
    for (const file of excluded) {
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, 'initial');
    }
    const notify = vi.fn().mockResolvedValue(undefined);
    watcher = new FileChangedWatcher(notify);
    await watcher.setPaths([root]);
    // FSEvents-attachment settle (see the future-nested case): the nested
    // mkdir below must not land in the readdir-then-watch window.
    // FSEvents の監視が張り終わるのを待つ（future-nested のケース参照）: 下の入れ子 mkdir が、
    // 「readdir してから watch する」までの隙間に入ってはならない。
    await delay(500);
    for (const file of excluded) await fs.writeFile(file, 'updated');
    const nested = path.join(root, 'memory', 'deep', 'topic.md');
    await fs.mkdir(path.dirname(nested), { recursive: true });
    await fs.writeFile(nested, 'included');
    await vi.waitFor(
      () =>
        expect(notify).toHaveBeenCalledWith(
          nested,
          'add',
          expect.any(AbortSignal),
        ),
      waitOptions,
    );
    await delay(400);
    expect(notify.mock.calls.map(([file]) => file)).toEqual([nested]);
  });

  // 【補足】アトミック書き込み（一時ファイル `<名前>.<12 桁の16進>.tmp` に書いてから rename する方式）の一時ファイルは通知しない。
  // rename 後の本来のファイル（target）は add として通知される。12 桁でない接尾辞や単なる .tmp は通常のファイルとして通知される。
  it('ignores atomic-write temporary siblings, including delayed renames and orphans', async () => {
    const notify = vi.fn().mockResolvedValue(undefined);
    watcher = new FileChangedWatcher(notify);
    await watcher.setPaths([root]);
    const target = path.join(root, 'topic.md');
    const temporary = `${target}.a1b2c3d4e5f6.tmp`;
    const orphan = path.join(root, 'orphan.md.0123456789ab.tmp');
    const ordinary = path.join(root, 'ordinary.tmp');
    const differentSuffix = path.join(root, 'topic.md.0123456789abc.tmp');
    for (const file of [temporary, orphan, ordinary, differentSuffix]) {
      await fs.writeFile(file, 'created');
    }
    await vi.waitFor(() => {
      for (const file of [ordinary, differentSuffix]) {
        expect(notify).toHaveBeenCalledWith(
          file,
          'add',
          expect.any(AbortSignal),
        );
      }
    }, waitOptions);
    await delay(700);
    expect(notify.mock.calls.map(([file]) => file).sort()).toEqual(
      [ordinary, differentSuffix].sort(),
    );

    await fs.rename(temporary, target);
    await fs.unlink(orphan);
    await vi.waitFor(() => {
      expect(notify).toHaveBeenCalledWith(
        target,
        'add',
        expect.any(AbortSignal),
      );
    }, waitOptions);
    await delay(300);
    expect(notify.mock.calls.map(([file]) => file).sort()).toEqual(
      [ordinary, differentSuffix, target].sort(),
    );
  });

  // 【補足】一時ファイル形式の名前でも、明示的に監視対象として登録されたもの（静的・動的どちらでも）は通知される。
  // また `.<12 桁>.tmp` で終わる名前のディレクトリの中のファイルは、一時ファイル扱いされずに通知される。
  it.each(['static', 'dynamic'])(
    'preserves %s temporary-file registrations and similarly named directories',
    async (registration) => {
      const explicit = path.join(root, 'selected.md.a1b2c3d4e5f6.tmp');
      const nested = path.join(root, 'directory.a1b2c3d4e5f6.tmp', 'topic.md');
      const notify = vi.fn().mockResolvedValue(undefined);
      watcher = new FileChangedWatcher(notify);
      // Create the directory before the watcher starts so the ready scan
      // attaches its watch. Writing into a directory created after setPaths
      // races chokidar's readdir-then-watch window, which can drop the add
      // permanently (#16626, #16668).
      // watcher の開始前にディレクトリを作っておき、ready 時のスキャンでそのディレクトリにも監視が張られるようにする。
      // setPaths の後に作ったディレクトリへの書き込みは chokidar の「readdir してから watch する」隙間と競合し、
      // add が永久に失われることがある（#16626, #16668）。
      await fs.mkdir(path.dirname(nested));
      await watcher.setPaths(
        [root, explicit],
        registration === 'static' ? [explicit] : [],
      );
      for (const file of [explicit, nested])
        await fs.writeFile(file, 'created');
      await vi.waitFor(() => {
        for (const file of [explicit, nested]) {
          expect(notify).toHaveBeenCalledWith(
            file,
            'add',
            expect.any(AbortSignal),
          );
        }
      }, waitOptions);
      expect(notify.mock.calls).toHaveLength(2);
    },
  );

  // 【補足】まだ存在しない静的ファイル（.env と .envrc）が作られたら通知されるが、同じ親ディレクトリの他のファイルや
  // サブディレクトリは監視しない。一方、動的ルート（dynamic）配下は再帰的に監視される。
  it('watches both missing static files without traversing siblings and retains dynamic recursion', async () => {
    const parent = path.join(root, 'static');
    const dynamic = path.join(root, 'dynamic');
    await Promise.all([fs.mkdir(parent), fs.mkdir(dynamic)]);
    const files = ['.env', '.envrc'].map((name) => path.join(parent, name));
    const notify = vi.fn().mockResolvedValue(undefined);
    watcher = new FileChangedWatcher(notify);
    await watcher.setPaths([...files, dynamic], files);
    // FSEvents-attachment settle before the mkdirs below (readdir-then-watch).
    // 下の mkdir の前に、FSEvents の監視が張り終わるのを待つ（「readdir してから watch する」隙間を避けるため）。
    await delay(500);
    await fs.writeFile(files[1], 'rc');
    await fs.writeFile(files[0], 'env');
    await fs.mkdir(path.join(parent, 'unrelated'));
    await fs.writeFile(path.join(parent, 'unrelated', 'deep.md'), 'ignored');
    await fs.writeFile(path.join(parent, 'other.md'), 'ignored');
    await fs.mkdir(path.join(dynamic, 'nested'));
    const nested = path.join(dynamic, 'nested', 'topic.md');
    await fs.writeFile(nested, 'included');
    await vi.waitFor(() => {
      for (const file of [...files, nested]) {
        expect(notify).toHaveBeenCalledWith(
          file,
          'add',
          expect.any(AbortSignal),
        );
      }
    }, waitOptions);
    await delay(300);
    expect(notify.mock.calls.map(([file]) => file).sort()).toEqual(
      [...files, nested].sort(),
    );
  });

  // 【補足】同じパスでも、静的（そのもの自体だけ）から動的（配下を再帰）に登録が変われば監視を張り直すことを確認する。
  // パスの一覧が同じでも静的/動的の区別が変われば「変更あり」と判定される必要がある。
  it('reconfigures when a static-only path becomes a recursive dynamic root', async () => {
    const directory = path.join(root, 'role');
    await fs.mkdir(directory);
    const notify = vi.fn().mockResolvedValue(undefined);
    watcher = new FileChangedWatcher(notify);
    await watcher.setPaths([directory], [directory]);
    await fs.writeFile(path.join(directory, 'ignored.md'), 'ignored');
    await delay(400);
    expect(notify).not.toHaveBeenCalled();
    await watcher.setPaths([directory]);
    const file = path.join(directory, 'included.md');
    await fs.writeFile(file, 'included');
    await vi.waitFor(
      () =>
        expect(notify).toHaveBeenCalledWith(
          file,
          'add',
          expect.any(AbortSignal),
        ),
      waitOptions,
    );
  });

  // 【補足】静的指定のない（動的扱いの）存在しないパス群でも、作成されれば通知される。無関係な兄弟パスは通知されない。
  it('discovers missing dynamic siblings and future nested files without observing unrelated paths', async () => {
    const files = ['.env', '.envrc'].map((name) => path.join(root, name));
    const directory = path.join(root, 'future');
    const notify = vi.fn().mockResolvedValue(undefined);
    watcher = new FileChangedWatcher(notify);
    await watcher.setPaths([...files, directory]);
    // FSEvents-attachment settle before the mkdirs below (readdir-then-watch).
    // 下の mkdir の前に、FSEvents の監視が張り終わるのを待つ（「readdir してから watch する」隙間を避けるため）。
    await delay(500);
    await fs.writeFile(files[1], 'rc');
    await fs.writeFile(files[0], 'env');
    await fs.mkdir(path.join(directory, 'nested'), { recursive: true });
    const nested = path.join(directory, 'nested', 'topic.md');
    await fs.writeFile(nested, 'included');
    await fs.mkdir(path.join(root, 'unrelated'));
    await fs.writeFile(path.join(root, 'unrelated', 'deep.md'), 'ignored');
    await fs.writeFile(path.join(root, 'other.md'), 'ignored');
    await vi.waitFor(() => {
      for (const file of [...files, nested]) {
        expect(notify).toHaveBeenCalledWith(
          file,
          'add',
          expect.any(AbortSignal),
        );
      }
    }, waitOptions);
    await delay(300);
    expect(notify.mock.calls.map(([file]) => file).sort()).toEqual(
      [...files, nested].sort(),
    );
  });

  // 【補足】監視対象の祖先が何階層も存在しない場合でも、存在する最も近い祖先から監視し、後で作られた対象の中のファイルを通知できる。
  it('discovers a dynamic root with multiple missing ancestors', async () => {
    const directory = path.join(root, 'first', 'second', 'third', 'memory');
    const notify = vi.fn().mockResolvedValue(undefined);
    watcher = new FileChangedWatcher(notify);
    await watcher.setPaths([directory]);
    // Same FSEvents-attachment settle as the future-nested case: the discovery
    // observer must be live before the missing ancestors are created, or the
    // add is lost in the readdir-then-watch window on a contended macOS host.
    // future-nested のケースと同じ FSEvents の待機: 存在しない祖先が作られる前に探索用の監視が有効になっていないと、
    // 混雑した macOS ホストでは「readdir してから watch する」隙間で add が失われる。
    await delay(500);
    await fs.mkdir(directory, { recursive: true });
    const file = path.join(directory, 'topic.md');
    await fs.writeFile(file, 'new memory');
    await vi.waitFor(
      () =>
        expect(notify).toHaveBeenCalledWith(
          file,
          'add',
          expect.any(AbortSignal),
        ),
      waitOptions,
    );
  });

  // 【補足】祖先がディレクトリではなくファイルだった（監視を張れなかった）場合でも、内部の paths を空にしておくことで、
  // 次に同じパスで setPaths() を呼んだときに監視を張り直せることを確認する。
  it('retries a path whose discovery parent was not a directory', async () => {
    const parent = path.join(root, 'blocked');
    await fs.writeFile(parent, 'not a directory');
    const directory = path.join(parent, 'memory');
    const notify = vi.fn().mockResolvedValue(undefined);
    watcher = new FileChangedWatcher(notify);
    await watcher.setPaths([directory]);
    await fs.unlink(parent);
    await fs.mkdir(directory, { recursive: true });
    await watcher.setPaths([directory]);
    // FSEvents-attachment settle before the write that must be observed.
    // 観測すべき書き込みの前に FSEvents の監視が張り終わるのを待つ。
    await delay(500);
    const file = path.join(directory, 'topic.md');
    await fs.writeFile(file, 'retry');
    await vi.waitFor(
      () =>
        expect(notify).toHaveBeenCalledWith(
          file,
          'add',
          expect.any(AbortSignal),
        ),
      waitOptions,
    );
  });

  // 【補足】祖先ディレクトリが読み取り不可（chmod 0o111 ＝実行のみ）でも、親ディレクトリへの昇格をやめて
  // 起点ディレクトリ自体を監視し、ファイルの変更を通知し続けることを確認する。finally で権限を戻して後片付けを可能にする。
  it('keeps observing a file when its discovery parent has an unreadable parent', async () => {
    const parent = path.join(root, 'parent');
    const anchor = path.join(parent, 'anchor');
    const file = path.join(anchor, 'topic.md');
    await fs.mkdir(anchor, { recursive: true });
    await fs.writeFile(file, 'initial');
    const notify = vi.fn().mockResolvedValue(undefined);
    watcher = new FileChangedWatcher(notify);
    await fs.chmod(parent, 0o111);
    try {
      await watcher.setPaths([file], [file]);
      await fs.writeFile(file, 'changed');
      await vi.waitFor(
        () =>
          expect(notify).toHaveBeenCalledWith(
            file,
            'change',
            expect.any(AbortSignal),
          ),
        waitOptions,
      );
    } finally {
      await fs.chmod(parent, 0o700);
    }
  });

  // 【補足】祖先がシンボリックリンク（Windows ではジャンクション）でも、実体パスで監視しつつ、通知は要求されたリンク側のパスで行う。
  it('keeps observing a file below a symlinked ancestor', async () => {
    const directory = path.join(root, 'real');
    const alias = path.join(root, 'alias');
    await fs.mkdir(path.join(directory, 'child'), { recursive: true });
    await fs.symlink(
      directory,
      alias,
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    const file = path.join(alias, 'child', 'topic.md');
    await fs.writeFile(file, 'initial');
    const notify = vi.fn().mockResolvedValue(undefined);
    watcher = new FileChangedWatcher(notify);
    await watcher.setPaths([file], [file]);
    await fs.writeFile(file, 'changed');
    await vi.waitFor(
      () =>
        expect(notify).toHaveBeenCalledWith(
          file,
          'change',
          expect.any(AbortSignal),
        ),
      waitOptions,
    );
  });

  // 【補足】ワークスペース外の 1 つのファイルを 2 つのシンボリックリンクが指している場合、実体の変更をそれぞれの別名（alias）で通知する。
  // 実体の隣の無関係なファイルは通知しない。監視対象を 1 つの別名に減らせば、その別名だけで通知される。
  it.each(['static', 'dynamic'])(
    'reports an external file through each %s symlink alias',
    async (registration) => {
      const workspace = path.join(root, 'workspace');
      const external = path.join(root, 'external');
      await Promise.all([fs.mkdir(workspace), fs.mkdir(external)]);
      const target = path.join(external, 'target.md');
      const aliases = ['first.md', 'second.md'].map((name) =>
        path.join(workspace, name),
      );
      await fs.writeFile(target, 'initial');
      for (const alias of aliases) await fs.symlink(target, alias);
      await delay(500);
      const notify = vi.fn().mockResolvedValue(undefined);
      watcher = new FileChangedWatcher(notify);
      const staticFiles = registration === 'static' ? aliases : [];
      await watcher.setPaths(aliases, staticFiles);
      await fs.writeFile(target, 'changed through real path');
      await vi.waitFor(() => {
        for (const alias of aliases) {
          expect(notify).toHaveBeenCalledWith(
            alias,
            'change',
            expect.any(AbortSignal),
          );
        }
      }, waitOptions);
      await fs.writeFile(path.join(external, 'unrelated.md'), 'ignored');
      await delay(400);
      expect(notify.mock.calls.map(([file]) => file).sort()).toEqual(aliases);

      await watcher.setPaths([aliases[0]], staticFiles.slice(0, 1));
      notify.mockClear();
      await fs.writeFile(target, 'only the retained alias');
      await vi.waitFor(() => {
        expect(notify.mock.calls.map(([file]) => file)).toEqual([aliases[0]]);
      }, waitOptions);
    },
  );

  // 【補足】リンクで指されたディレクトリを監視する場合、実体配下の変更は別名側と実体側の両方のパスで通知される。
  // ただし配下の別のシンボリックリンク（linked → unrelated）は辿らない（followSymlinks: false）。
  // .git / node_modules / 一時ファイル、実体の兄弟ファイルも通知されない。
  it('maps a symlinked directory root without following implicit child links', async () => {
    const workspace = path.join(root, 'workspace');
    const target = path.join(root, 'external', 'memory');
    const unrelated = path.join(root, 'unrelated');
    await Promise.all(
      [workspace, target, unrelated].map((directory) =>
        fs.mkdir(directory, { recursive: true }),
      ),
    );
    const alias = path.join(workspace, 'data');
    const directoryLinkType = process.platform === 'win32' ? 'junction' : 'dir';
    await fs.symlink(target, alias, directoryLinkType);
    await fs.symlink(unrelated, path.join(target, 'linked'), directoryLinkType);
    const notify = vi.fn().mockResolvedValue(undefined);
    watcher = new FileChangedWatcher(notify);
    await watcher.setPaths([alias, target]);
    // FSEvents-attachment settle before the mkdirs below (readdir-then-watch).
    // 下の mkdir の前に、FSEvents の監視が張り終わるのを待つ（「readdir してから watch する」隙間を避けるため）。
    await delay(500);

    for (const relative of [
      '.git/config',
      'node_modules/package/index.js',
      'topic.md.a1b2c3d4e5f6.tmp',
    ]) {
      const file = path.join(target, relative);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, 'ignored');
    }
    await fs.writeFile(path.join(unrelated, 'linked.md'), 'ignored');
    await fs.writeFile(
      path.join(path.dirname(target), 'sibling.md'),
      'ignored',
    );
    const relative = path.join('nested', 'topic.md');
    await fs.mkdir(path.join(target, 'nested'));
    await fs.writeFile(path.join(target, relative), 'included');
    const expected = [path.join(alias, relative), path.join(target, relative)];
    await vi.waitFor(() => {
      for (const file of expected) {
        expect(notify).toHaveBeenCalledWith(
          file,
          'add',
          expect.any(AbortSignal),
        );
      }
    }, waitOptions);
    await delay(400);
    expect(notify.mock.calls.map(([file]) => file).sort()).toEqual(
      expected.sort(),
    );
  });

  // 【補足】設定パス（リンク）は同じまま、リンク先だけを差し替えて setPaths() を呼び直した場合、監視が新しいリンク先に張り替わる。
  // パスの文字列が同じでも、解決後の実体パスが変われば「変更あり」と判定される必要がある。古いリンク先の変更は通知されない。
  it.each(['file', 'directory'])(
    'refreshes a symlinked %s target with the same configured path',
    async (kind) => {
      const workspace = path.join(root, 'workspace');
      const first = path.join(root, 'first');
      const second = path.join(root, 'second');
      await Promise.all([workspace, first, second].map((dir) => fs.mkdir(dir)));
      const firstFile = path.join(first, 'topic.md');
      const secondFile = path.join(second, 'topic.md');
      await fs.writeFile(firstFile, 'initial first');
      await fs.writeFile(secondFile, 'initial second');
      const alias = path.join(workspace, 'alias');
      const linkType =
        kind === 'file'
          ? 'file'
          : process.platform === 'win32'
            ? 'junction'
            : 'dir';
      await fs.symlink(kind === 'file' ? firstFile : first, alias, linkType);
      await delay(500);
      const notify = vi.fn().mockResolvedValue(undefined);
      watcher = new FileChangedWatcher(notify);
      const staticFiles = kind === 'file' ? [alias] : [];
      await watcher.setPaths([alias], staticFiles);
      await fs.unlink(alias);
      await fs.symlink(kind === 'file' ? secondFile : second, alias, linkType);
      await watcher.setPaths([alias], staticFiles);

      await fs.writeFile(firstFile, 'old target is no longer watched');
      await delay(400);
      expect(notify).not.toHaveBeenCalled();
      await fs.writeFile(secondFile, 'new target');
      const expected = kind === 'file' ? alias : path.join(alias, 'topic.md');
      await vi.waitFor(() => {
        expect(notify).toHaveBeenCalledWith(
          expected,
          'change',
          expect.any(AbortSignal),
        );
      }, waitOptions);
      expect(notify.mock.calls).toHaveLength(1);
    },
  );

  // 【補足】リンク先のファイルが削除されても（unlink を通知）、同じ設定で監視を続け、リンク先が再作成されたら add を通知する。
  it('keeps a symlinked file armed while its real target is missing', async () => {
    const target = path.join(root, 'target.md');
    const alias = path.join(root, 'alias.md');
    await fs.writeFile(target, 'initial');
    await fs.symlink(target, alias);
    await delay(500);
    const notify = vi.fn().mockResolvedValue(undefined);
    watcher = new FileChangedWatcher(notify);
    await watcher.setPaths([alias], [alias]);
    await fs.unlink(target);
    await vi.waitFor(() => {
      expect(notify).toHaveBeenCalledWith(
        alias,
        'unlink',
        expect.any(AbortSignal),
      );
    }, waitOptions);
    await watcher.setPaths([alias], [alias]);
    await fs.writeFile(target, 'recreated');
    await vi.waitFor(() => {
      expect(notify).toHaveBeenCalledWith(
        alias,
        'add',
        expect.any(AbortSignal),
      );
    }, waitOptions);
  });

  // 【補足】監視ルートのディレクトリ自体が削除され、しばらくしてから再作成されても、新しい中身の変更を通知し続ける。
  // （存在する祖先を監視しているので、再出現を検知できる）
  it('continues observing a root deleted and recreated after a gap', async () => {
    const directory = path.join(root, 'memory');
    await fs.mkdir(directory);
    const notify = vi.fn().mockResolvedValue(undefined);
    watcher = new FileChangedWatcher(notify);
    await watcher.setPaths([directory]);
    const before = path.join(directory, 'before.md');
    await fs.writeFile(before, 'before');
    await vi.waitFor(
      () =>
        expect(notify).toHaveBeenCalledWith(
          before,
          'add',
          expect.any(AbortSignal),
        ),
      waitOptions,
    );
    await fs.rm(directory, { recursive: true });
    await delay(200);
    await fs.mkdir(directory);
    const after = path.join(directory, 'after.md');
    await fs.writeFile(after, 'after');
    await vi.waitFor(
      () =>
        expect(notify).toHaveBeenCalledWith(
          after,
          'add',
          expect.any(AbortSignal),
        ),
      waitOptions,
    );
  });

  // 【補足】探索の起点（anchor）ディレクトリが削除・再作成されても、静的/動的どちらの対象も監視が回復することを確認する。
  // `suppress unlinkDir: true` では FSWatcher.prototype.emit を spy で差し替え、起点の unlinkDir イベントを握りつぶす。
  // これは OS によって unlinkDir の通知を取りこぼすケースの再現で、その場合でも親ディレクトリの監視で回復できることを検証する。
  // 最後に同一の設定で setPaths() を呼び直し、監視が二重にならず変更が通知されることも確認する。
  // `as const` は配列をタプル型（読み取り専用・各要素がリテラル型）として推論させる指定。
  it.each([
    ['dynamic', false],
    ['static', false],
    ['dynamic', true],
    ['static', true],
  ] as const)(
    'recovers a %s target when its discovery anchor is deleted and recreated (suppress unlinkDir: %s)',
    async (kind, suppressUnlinkDir) => {
      const anchor = path.join(root, 'anchor');
      const emit = FSWatcher.prototype.emit;
      vi.spyOn(FSWatcher.prototype, 'emit').mockImplementation(function (
        this: FSWatcher,
        event,
        ...args
      ) {
        if (
          suppressUnlinkDir &&
          event === 'all' &&
          args[0] === 'unlinkDir' &&
          args[1] === anchor
        ) {
          return false;
        }
        // 【補足】握りつぶさないイベントは、退避しておいた元の emit をそのまま呼んで通常どおり配送する。
        return Reflect.apply(emit, this, [event, ...args]);
      });
      const directory = kind === 'static' ? anchor : path.join(anchor, 'out');
      await fs.mkdir(directory, { recursive: true });
      const file = path.join(directory, 'topic.md');
      await fs.writeFile(file, 'initial');
      const target = kind === 'static' ? file : directory;
      const staticFiles = kind === 'static' ? [file] : [];
      const notify = vi.fn().mockResolvedValue(undefined);
      watcher = new FileChangedWatcher(notify);
      await watcher.setPaths([target], staticFiles);
      await fs.writeFile(file, 'before deletion');
      await vi.waitFor(
        () =>
          expect(notify).toHaveBeenCalledWith(
            file,
            'change',
            expect.any(AbortSignal),
          ),
        waitOptions,
      );
      await fs.rm(anchor, { recursive: true });
      await vi.waitFor(
        () =>
          expect(notify).toHaveBeenCalledWith(
            file,
            'unlink',
            expect.any(AbortSignal),
          ),
        waitOptions,
      );
      notify.mockClear();
      await fs.mkdir(directory, { recursive: true });
      await fs.writeFile(file, 'recreated');
      await vi.waitFor(
        () =>
          expect(notify).toHaveBeenCalledWith(
            file,
            'add',
            expect.any(AbortSignal),
          ),
        waitOptions,
      );
      await watcher.setPaths([target], staticFiles);
      await fs.writeFile(file, 'after identical refresh');
      await vi.waitFor(
        () =>
          expect(notify).toHaveBeenCalledWith(
            file,
            'change',
            expect.any(AbortSignal),
          ),
        waitOptions,
      );
      expect(notify.mock.calls.every(([changed]) => changed === file)).toBe(
        true,
      );
    },
  );

  // 【補足】notify（フック発火）が 1 回例外で失敗しても、ログに出すだけで次の変更の通知は続けることを確認する。
  it('continues delivering after a callback failure', async () => {
    const notify = vi
      .fn()
      .mockRejectedValueOnce(new Error('hook failed'))
      .mockResolvedValue(undefined);
    watcher = new FileChangedWatcher(notify);
    await watcher.setPaths([root]);
    const first = path.join(root, 'first.md');
    const second = path.join(root, 'second.md');
    await fs.writeFile(first, 'first');
    await vi.waitFor(
      () => expect(notify).toHaveBeenCalledTimes(1),
      waitOptions,
    );
    await fs.writeFile(second, 'second');
    await vi.waitFor(
      () => expect(notify).toHaveBeenCalledTimes(2),
      waitOptions,
    );
    expect(notify.mock.calls.map(([filePath]) => filePath)).toEqual([
      first,
      second,
    ]);
  });

  // 【補足】notify は中断シグナルが来るまで終わらない実装にしてある。その間に起きた 2 件目の変更は並列に呼ばれず待たされる（直列化）。
  // close() すると実行中の notify に渡された AbortSignal が中断され、待機中のイベントは捨てられる。close 後の setPaths() でも監視は再開しない。
  it('serializes callbacks and aborts the running one while dropping queued events on close', async () => {
    let signal: AbortSignal | undefined;
    const notify = vi.fn(
      async (_file: string, _event: string, currentSignal: AbortSignal) => {
        signal = currentSignal;
        await new Promise<void>((resolve) =>
          currentSignal.addEventListener('abort', () => resolve(), {
            once: true,
          }),
        );
      },
    );
    watcher = new FileChangedWatcher(notify);
    await watcher.setPaths([root]);
    await fs.writeFile(path.join(root, 'first.md'), 'first');
    await vi.waitFor(
      () => expect(notify).toHaveBeenCalledTimes(1),
      waitOptions,
    );
    await fs.writeFile(path.join(root, 'second.md'), 'second');
    await delay(500);
    expect(notify).toHaveBeenCalledTimes(1);
    await watcher.close();
    expect(signal?.aborted).toBe(true);
    await fs.writeFile(path.join(root, 'third.md'), 'third');
    await watcher.setPaths([root]);
    await delay(400);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  // 【補足】実行中の notify は完了まで走らせつつ、監視から外したルート（first）の待機中イベント（queued.md）は捨てる。
  // 新しいルート（second）の変更は通常どおり通知される。finally で必ず finishFirst() を呼び、テスト失敗時に notify が残らないようにする。
  it('discards queued events from removed roots while allowing the running callback to finish', async () => {
    const first = path.join(root, 'first');
    const second = path.join(root, 'second');
    await Promise.all([fs.mkdir(first), fs.mkdir(second)]);
    let finishFirst!: () => void;
    const firstFinished = new Promise<void>((resolve) => {
      finishFirst = resolve;
    });
    const notify = vi
      .fn()
      .mockImplementationOnce(() => firstFinished)
      .mockResolvedValue(undefined);
    watcher = new FileChangedWatcher(notify);
    try {
      await watcher.setPaths([first]);
      await fs.writeFile(path.join(first, 'running.md'), 'first');
      await vi.waitFor(
        () => expect(notify).toHaveBeenCalledTimes(1),
        waitOptions,
      );
      await fs.writeFile(path.join(first, 'queued.md'), 'queued');
      await delay(500);
      await watcher.setPaths([second]);
      finishFirst();
      const replacement = path.join(second, 'replacement.md');
      await fs.writeFile(replacement, 'new root');
      await vi.waitFor(
        () => expect(notify).toHaveBeenCalledTimes(2),
        waitOptions,
      );
      expect(notify.mock.calls.map(([filePath]) => filePath)).toEqual([
        path.join(first, 'running.md'),
        replacement,
      ]);
    } finally {
      finishFirst();
    }
  });

  // 【補足】初回の setPaths()（ready 待ち）と close() を同時に行っても、どちらの Promise も解決してハングしないこと、
  // close 後の setPaths() で監視が再開しないことを確認する。
  it('can close during initial registration without hanging or restarting', async () => {
    const notify = vi.fn().mockResolvedValue(undefined);
    watcher = new FileChangedWatcher(notify);
    const registration = watcher.setPaths([root]);
    await Promise.all([registration, watcher.close()]);
    await watcher.setPaths([root]);
    await fs.writeFile(path.join(root, 'after-close.md'), 'after close');
    await delay(400);
    expect(notify).not.toHaveBeenCalled();
  });
});
