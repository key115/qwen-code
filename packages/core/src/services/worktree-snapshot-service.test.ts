/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: worktree-snapshot-service.ts（worktree のスナップショット取得／復元）
// のテスト。スナップショットとは、管理対象の worktree を削除する前に、その作業内容を `tar.gz` と
// JSON メタデータ（HEAD・ブランチ・未コミットの削除一覧など）として保存したもの。チャットを開き直した
// ときに、記録された HEAD で worktree を作り直し、その上にアーカイブを展開して作業を復元する。
// 本番の主な呼び出し元は packages/cli/src/serve/server/ 配下の worktree-orphan-cleanup.ts（取得）と
// session-worktree-restore.ts（選択・復元・検証）。
// テストの主な観点:
//   1. 往復の正しさ: 取得 → 復元で、変更済み・未追跡・ファイルモード・削除が正しく戻る。
//      node_modules などの再生成可能な出力、`.git`、セッションマーカーは含めない。
//   2. 安全性: 改ざんされたアーカイブ／メタデータ（`..`、絶対パス、シンボリックリンク経由の脱出、
//      `.git` の上書きなど）を拒否する。アーカイブは作成時から 0600 で他ユーザーに読ませない。
//   3. 競合: 取得中にファイルが変わった場合などに、検証が「チェックアウトと一致しない」と正しく報告する。
//   4. 性能: 大量ファイルでもイベントループを長時間止めない。
// 本物の git リポジトリと本物の node-tar を使い、一部の内部関数だけを観測用にラップしている。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { gzipSync } from 'node:zlib';
import * as tar from 'tar';
import {
  captureWorktreeSnapshot,
  readWorktreeSnapshotMeta,
  restoreWorktreeSnapshot,
  selectWorktreeSnapshot,
  verifyRestoredWorktreeSnapshot,
  buildWorktreeSnapshotMeta,
  WORKTREE_SNAPSHOT_SCHEMA_VERSION,
  type WorktreeSnapshotMeta,
} from './worktree-snapshot-service.js';
import {
  WORKTREE_SESSION_FILE,
  worktreeHasWork,
} from './gitWorktreeService.js';

// R5-1: record the output file's mode at the moment node-tar is invoked. A
// post-write chmod ends at the same 0600 mode (the P2 cell below) but leaves
// the archive world-readable for the whole capture; only a pre-created 0600
// temp file is private from the first byte. -1 means the file did not exist
// when tar was called (node-tar would create it at 0666 & ~umask).
// R5-1: node-tar が呼ばれた瞬間の出力ファイルのモード（パーミッション）を記録する。書き込み後に
// chmod しても最終的には同じ 0600（下の P2 のケース）になるが、取得処理の間ずっとアーカイブが
// 誰でも読める状態になってしまう。最初の 1 バイト目から非公開にできるのは、事前に 0600 で作成した
// 一時ファイルだけ。-1 は tar 呼び出し時にファイルが存在しなかったことを意味する（その場合 node-tar は
// 0666 & ~umask で作成してしまう）。
// 【補足】以下の 3 つはいずれも vi.hoisted() で作るので、下の vi.mock() ファクトリから参照できる。
//   - tarCreateEntryModes: tar.create 呼び出し時点の出力ファイルのモードを記録する配列
//   - lsFilesProbeBuffers: `git ls-files -v` 実行時に runGit へ渡された第 4 引数
//     （maxBuffer: 子プロセス出力の上限バイト数）を記録する配列
//   - captureTiming: tar がファイルを読んだ直後・アーカイブ作成の直前・直後に呼ばれるフック。
//     テストがここに関数を入れると、取得の途中でファイルを書き換えて競合を再現できる。
const tarCreateEntryModes = vi.hoisted(() => [] as number[]);
const lsFilesProbeBuffers = vi.hoisted(() => [] as Array<number | undefined>);
const captureTiming = vi.hoisted(() => ({
  afterRead: undefined as undefined | ((relativePath: string) => void),
  beforeCreate: undefined as undefined | (() => void),
  afterCreate: undefined as undefined | (() => Promise<unknown>),
}));
// 【補足】runGit を「ラップ」して、`ls-files -v` の呼び出しだけ引数を記録し、実際の処理は本物に委ねる。
vi.mock('../utils/git-branches.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../utils/git-branches.js')>();
  return {
    ...actual,
    runGit: (...args: Parameters<typeof actual.runGit>) => {
      if (args[1].includes('ls-files') && args[1].includes('-v')) {
        lsFilesProbeBuffers.push(args[3]);
      }
      return actual.runGit(...args);
    },
  };
});
// Wrapped (not replaced) so every other case keeps the real implementation;
// the scaling case below swaps in repeated genuine identities for one call.
// 置き換えではなくラップにしているので、他のケースはすべて本物の実装のまま動く。下の
// 規模（スケーリング）のケースだけが、1 回の呼び出しで本物の識別子を繰り返したものに差し替える。
// 【補足】vi.fn(本物の関数) は「本物を呼ぶが呼び出しを記録でき、後で mockImplementation で差し替え可能」なスパイ。
vi.mock('./gitWorktreeService.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./gitWorktreeService.js')>();
  return {
    ...actual,
    computeCarriedIdentities: vi.fn(actual.computeCarriedIdentities),
  };
});
// 【補足】node-tar（'tar' パッケージ）の部分モック。目的は 2 つ:
//   1. WriteEntry（アーカイブに 1 ファイルを書き込む内部クラス）の非公開メソッド `onread`
//      （Symbol をキーにしたメソッド）を探してラップし、ファイルを読んだ直後に
//      captureTiming.afterRead を呼ぶ。取得の途中でファイルを書き換える競合テストに使う。
//      見つからなければ（node-tar の内部構造が変わったら）即座に例外を投げ、テストが黙って
//      無意味にならないようにしている。
//   2. tar.create をラップし、呼び出し時点の出力ファイルのモードを記録し、作成の前後にフックを呼ぶ。
//      afterRead が設定されているときは maxReadSize を 4 MiB にして、1 ファイルを複数回に分けて
//      読むように（途中で割り込めるように）する【推測】。
vi.mock('tar', async (importOriginal) => {
  const actual = await importOriginal<typeof import('tar')>();
  const { statSync } = await import('node:fs');
  const onRead = Object.getOwnPropertySymbols(actual.WriteEntry.prototype).find(
    (symbol) => symbol.description === 'onread',
  );
  if (!onRead) throw new Error('Missing WriteEntry onread probe');
  const descriptor = Object.getOwnPropertyDescriptor(
    actual.WriteEntry.prototype,
    onRead,
  );
  if (typeof descriptor?.value !== 'function') {
    throw new Error('WriteEntry onread is not a function');
  }
  const originalRead = descriptor.value as (
    this: { absolute?: string },
    bytesRead: number,
  ) => void;
  const nodePath = await import('node:path');
  const readWrapper = function (
    this: { absolute?: string },
    bytesRead: number,
  ): void {
    if (this.absolute) {
      captureTiming.afterRead?.(nodePath.basename(this.absolute));
    }
    return originalRead.call(this, bytesRead);
  };
  Object.defineProperty(actual.WriteEntry.prototype, onRead, {
    ...descriptor,
    value: readWrapper,
  });
  // The service only ever calls create(options-with-file, entries); narrow
  // the overloaded command to that shape for the delegating call.
  // サービスは create(file を含む options, entries) の形でしか呼ばないので、委譲呼び出しのために
  // オーバーロードされた関数型をその形に絞り込む。
  // 【補足】tar.create は関数でありながら syncFile 等のプロパティも持つので、Object.assign で
  // それらを付け直し、本物と同じ形に見せている。
  const createFile = actual.create as (
    options: { file: string; maxReadSize?: number },
    entries: string[],
  ) => Promise<void>;
  const create = Object.assign(
    (options: { file: string; maxReadSize?: number }, entries: string[]) => {
      try {
        tarCreateEntryModes.push(statSync(options.file).mode & 0o777);
      } catch {
        tarCreateEntryModes.push(-1);
      }
      captureTiming.beforeCreate?.();
      const completed = createFile(
        captureTiming.afterRead
          ? { ...options, maxReadSize: 4 * 1024 * 1024 }
          : options,
        entries,
      );
      return captureTiming.afterCreate
        ? completed.then(async () => captureTiming.afterCreate?.())
        : completed;
    },
    {
      syncFile: actual.create.syncFile,
      asyncFile: actual.create.asyncFile,
      syncNoFile: actual.create.syncNoFile,
      asyncNoFile: actual.create.asyncNoFile,
    },
  ) as unknown as typeof actual.create;
  return { ...actual, create };
});

// 【補足】git を実行するときの環境変数。システム設定と利用者のグローバル設定（~/.gitconfig）を
// 無効化し、開発者や CI の設定（core.autocrlf、デフォルトブランチ名など）にテストが左右されないようにする。
const gitEnv = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: gitEnv,
  }).trim();
}

// 【補足】tar の 1 エントリ分のバイト列（512 バイトのヘッダー＋内容＋512 境界までのパディング）を
// 手で組み立てる。node-tar の作成 API では作れない「悪意あるアーカイブ」（`../` を含む名前、
// シンボリックリンク '2'、ハードリンク '1'、ディレクトリ '5' など）を作って、復元処理が拒否するかを
// 検証するために使う。type は tar のエントリ種別（'0' = 通常ファイル）。ヘッダーの各オフセット
// （100=モード、124=サイズ（8 進数）、148=チェックサム、156=種別、157=リンク先、257='ustar'）は
// POSIX ustar 形式の仕様どおり。チェックサムは、その欄を空白で埋めた状態で全バイトを合計して書き戻す。
function rawTarMember(
  name: string,
  type: '0' | '1' | '2' | '5' = '0',
  linkpath = '',
  contents?: Buffer,
): Buffer[] {
  const header = Buffer.alloc(512);
  header.write(name, 0);
  header.write('0000644\0', 100);
  header.write('0000000\0', 108);
  header.write('0000000\0', 116);
  header.write(
    `${(contents?.length ?? 0).toString(8).padStart(11, '0')}\0`,
    124,
  );
  header.write('00000000000\0', 136);
  header.write('        ', 148);
  header.write(type, 156);
  header.write(linkpath, 157);
  header.write('ustar', 257);
  header.write('00', 263);
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148);
  const chunks: Buffer[] = [header];
  if (contents) {
    chunks.push(contents);
    const padding = (512 - (contents.length % 512)) % 512;
    if (padding > 0) chunks.push(Buffer.alloc(padding));
  }
  return chunks;
}

// 【補足】P6 U1 は【推測】設計ドキュメント上のフェーズ／作業単位の番号。
describe('worktreeSnapshotService (P6 U1)', () => {
  let root: string;
  let worktree: string;
  let snapshotDir: string;

  // 【補足】各テストの前に、一時ディレクトリに `wt`（main ブランチ、committed.txt を 1 コミット）と
  // スナップショット保存先 `snapshots` を用意する。afterEach でフックを解除し一時ディレクトリごと消す。
  beforeEach(async () => {
    root = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-wt-snap-')),
    );
    worktree = path.join(root, 'wt');
    snapshotDir = path.join(root, 'snapshots');
    await fs.mkdir(worktree);
    git(worktree, 'init', '-q', '-b', 'main');
    git(worktree, 'config', 'user.email', 't@e.com');
    git(worktree, 'config', 'user.name', 't');
    git(worktree, 'config', 'commit.gpgsign', 'false');
    await fs.writeFile(path.join(worktree, 'committed.txt'), 'base\n');
    git(worktree, 'add', '.');
    git(worktree, 'commit', '-qm', 'init', '--no-verify');
  });

  afterEach(async () => {
    captureTiming.afterRead = undefined;
    captureTiming.beforeCreate = undefined;
    captureTiming.afterCreate = undefined;
    await fs.rm(root, { recursive: true, force: true });
  });

  // 【補足】captureWorktreeSnapshot に渡すメタデータの標準形。HEAD は呼び出し時点の値を取る。
  const meta = () => ({
    sessionId: 'session-snap',
    slug: 'snap',
    baseCommit: git(worktree, 'rev-parse', 'HEAD'),
    headCommit: git(worktree, 'rev-parse', 'HEAD'),
    branch: 'main',
    dirty: { tracked: 1, untracked: 1, deleted: [] as string[] },
  });

  // Recreate a checkout at the recorded HEAD the way U5 restore will, then
  // lay the archive over it and re-apply deletions.
  // U5 の復元処理と同じやり方で、記録された HEAD にチェックアウトを作り直し、その上にアーカイブを
  // 展開して、削除を再適用する。
  // 【補足】`git worktree add --detach` で新しい worktree（ブランチ無し）を作り、メタデータを読んで
  // restoreWorktreeSnapshot を呼ぶ。戻り値は復元先のパス。
  async function restoreOverHead(
    snapshotPath: string,
    metaPath: string,
    name: string,
  ): Promise<string> {
    const restored = path.join(root, name);
    git(worktree, 'worktree', 'add', '--detach', restored, 'HEAD');
    const m = await readWorktreeSnapshotMeta(metaPath);
    await restoreWorktreeSnapshot(snapshotPath, restored, m);
    return restored;
  }

  // 【補足】基本の往復テスト: 変更した追跡ファイルと未追跡ファイルは復元される。無視された
  // node_modules、セッションマーカー（WORKTREE_SESSION_FILE）は復元されない。`.git` は作り直した
  // worktree 自身のものが残る（アーカイブで上書きされない）。メタデータファイルも作られている。
  it('captures work and excludes ignored regenerable dirs, .git, and the marker', async () => {
    await fs.writeFile(path.join(worktree, 'committed.txt'), 'dirty-tracked\n');
    await fs.writeFile(
      path.join(worktree, 'untracked.txt'),
      'dirty-untracked\n',
    );
    await fs.writeFile(path.join(worktree, '.gitignore'), 'node_modules/\n');
    await fs.mkdir(path.join(worktree, 'node_modules', 'x'), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(worktree, 'node_modules', 'x', 'i.js'),
      '//\n',
    );
    await fs.writeFile(path.join(worktree, WORKTREE_SESSION_FILE), 'marker\n');

    const { snapshotPath, metaPath } = await captureWorktreeSnapshot({
      worktreePath: worktree,
      snapshotDir,
      meta: meta(),
    });

    const restored = await restoreOverHead(snapshotPath, metaPath, 'restored');
    await expect(
      fs.readFile(path.join(restored, 'committed.txt'), 'utf8'),
    ).resolves.toBe('dirty-tracked\n');
    await expect(
      fs.readFile(path.join(restored, 'untracked.txt'), 'utf8'),
    ).resolves.toBe('dirty-untracked\n');
    await expect(
      fs.access(path.join(restored, 'node_modules', 'x', 'i.js')),
    ).rejects.toThrow();
    await expect(
      fs.access(path.join(restored, '.git')),
    ).resolves.toBeUndefined();
    await expect(
      fs.access(path.join(restored, WORKTREE_SESSION_FILE)),
    ).rejects.toThrow();
    await expect(fs.access(metaPath)).resolves.toBeUndefined();
  });

  // 【補足】実行ビットの往復: コミット時と取得時でモード（0644 ⇔ 0755）が違う場合、復元後は
  // 取得時のモードになること（HEAD のモードで上書きされたままにならないこと）。
  // Windows には POSIX のモードが無いのでスキップ。`$committedMode` はテスト名に値を埋め込む書式。
  it.skipIf(process.platform === 'win32').each([
    { committedMode: 0o644, capturedMode: 0o755 },
    { committedMode: 0o755, capturedMode: 0o644 },
  ])(
    'restores the captured mode when the committed file is $committedMode and the captured file is $capturedMode',
    async ({ committedMode, capturedMode }) => {
      const tracked = path.join(worktree, 'committed.txt');
      await fs.chmod(tracked, committedMode);
      git(
        worktree,
        'update-index',
        `--chmod=${committedMode === 0o755 ? '+x' : '-x'}`,
        'committed.txt',
      );
      git(
        worktree,
        'commit',
        '--allow-empty',
        '-qm',
        'initial mode',
        '--no-verify',
      );

      await fs.writeFile(tracked, 'captured mode\n');
      await fs.chmod(tracked, capturedMode);
      const { snapshotPath, metaPath } = await captureWorktreeSnapshot({
        worktreePath: worktree,
        snapshotDir,
        meta: meta(),
      });

      const restored = await restoreOverHead(
        snapshotPath,
        metaPath,
        'restored-mode',
      );
      expect(
        (await fs.stat(path.join(restored, 'committed.txt'))).mode & 0o777,
      ).toBe(capturedMode);
    },
  );

  it('verifies a large capture without an O(N^2) synchronous membership scan', async () => {
    // The post-capture check used `regularFiles.includes(entry.path)` per
    // entry: O(N^2) inside one microtask with no yield point, which froze the
    // daemon event loop for minutes on a 300k-file checkout. A tick counter is
    // not evidence of the fix — the capture's own async work (git status,
    // hashing, tar) ticks the timer regardless, so `ticks > 0` held with the
    // scan reverted too. What the fix changes is the *longest* synchronous gap.
    // 取得後の検査では、エントリごとに `regularFiles.includes(entry.path)` を使っていた: これは
    // 1 つのマイクロタスク内で中断点の無い O(N^2) の処理で、30 万ファイルのチェックアウトでは
    // デーモンのイベントループを数分間止めていた。タイマーが何回動いたか（tick 数）は修正の証拠に
    // ならない ── 取得処理自身の非同期処理（git status、ハッシュ計算、tar）の合間にタイマーは
    // どうせ動くので、走査を元に戻しても `ticks > 0` は成り立ってしまう。修正で変わるのは
    // 「同期的に止まっている時間の *最大値*」である。
    // 【補足】Node.js はシングルスレッドのイベントループで動くため、長い同期ループは他の全処理
    // （HTTP 応答など）を止めてしまう。20ms 間隔の setInterval が実際に何 ms 間隔で動けたかを測り、
    // 最大の間隔（maxGapMs）が 200ms 未満であることを確認する。
    const bulk = path.join(worktree, 'bulk');
    await fs.mkdir(bulk);
    const FILES = 3000;
    for (let i = 0; i < FILES; i += 250) {
      await Promise.all(
        Array.from({ length: Math.min(250, FILES - i) }, (_, offset) =>
          fs.writeFile(path.join(bulk, `f${i + offset}`), 'x'),
        ),
      );
    }

    // Hand the membership check far more identities than files by repeating
    // the genuine ones: the hashes stay real (the capture still completes and
    // the archive comparison still matches) while the loop runs
    // FILES * REPEAT times. A 300k-file checkout is large in both factors;
    // this fixture reproduces the quadratic factor at a size that stays fast.
    // 本物の識別子を繰り返して、メンバーシップ検査（含まれるかの判定）にファイル数よりはるかに多くの
    // 識別子を渡す: ハッシュは本物のままなので（取得は完了し、アーカイブとの比較も一致する）、ループは
    // FILES * REPEAT 回まわる。30 万ファイルのチェックアウトは両方の因子が大きい。このフィクスチャは
    // 速く終わる規模で 2 乗の因子を再現する。
    const REPEAT = 100;
    const gitService = await import('./gitWorktreeService.js');
    const genuineImpl = (
      await vi.importActual<typeof import('./gitWorktreeService.js')>(
        './gitWorktreeService.js',
      )
    ).computeCarriedIdentities;
    let genuine: Awaited<ReturnType<typeof genuineImpl>> | undefined;
    let ticks = 0;
    let maxGapMs = 0;
    let last = Date.now();
    let timer: ReturnType<typeof setInterval> | undefined;
    const armMembershipTimer = () => {
      if (timer) return;
      last = Date.now();
      timer = setInterval(() => {
        ticks += 1;
        const now = Date.now();
        maxGapMs = Math.max(maxGapMs, now - last);
        last = now;
      }, 20);
    };
    vi.mocked(gitService.computeCarriedIdentities).mockImplementation(
      async (worktreePath, paths) => {
        genuine ??= await genuineImpl(worktreePath, paths);
        const repeated = Array.from({ length: REPEAT }, () => genuine!).flat();
        // Arm only once the genuine hash-object batch and the 300k-element
        // array are already in memory, so the timer window spans ONLY the
        // membership check loop + tar verification rather than disk I/O or
        // child-process scheduling under heavy CI contention (R1-3).
        // 本物の hash-object 一括処理と 30 万要素の配列が既にメモリ上にある段階で初めてタイマーを
        // 起動する。こうするとタイマーの計測範囲がメンバーシップ検査のループと tar の検証「だけ」に
        // なり、CI が高負荷のときのディスク I/O や子プロセスのスケジューリングを含まない（R1-3）。
        // 【補足】`genuine ??= ...` は「genuine が null/undefined のときだけ代入」（初回だけ本物を計算）。
        armMembershipTimer();
        return repeated;
      },
    );

    try {
      const result = await captureWorktreeSnapshot({
        worktreePath: worktree,
        snapshotDir,
        meta: meta(),
      });
      expect(result.checkoutMatchesCapture).toBe(true);
    } finally {
      if (timer) clearInterval(timer);
      vi.mocked(gitService.computeCarriedIdentities).mockImplementation(
        genuineImpl,
      );
    }
    expect(ticks).toBeGreaterThan(0);
    // With `regularFileSet.has` the membership loop is ~15-40ms; mutating it
    // back to `regularFiles.includes` blocks synchronously for >500ms.
    // `regularFileSet.has`（Set による O(1) 検索）ならメンバーシップのループは約 15〜40ms。
    // `regularFiles.includes`（配列の線形探索）に戻すと 500ms 超、同期的に止まる。
    expect(maxGapMs).toBeLessThan(200);
    // The assertion above bounds a STALL, not the test's duration: total time
    // scales with the fixture and the capture path, so the runner's default
    // timeout must not become a second, implicit assertion. Explicit headroom
    // keeps a slow host from reading as a regression to the linear scan.
    // 上のアサーションが制限するのは「停止時間」であって、テスト全体の所要時間ではない: 全体時間は
    // フィクスチャと取得処理の経路に比例するので、テストランナーの既定タイムアウトが 2 つ目の暗黙の
    // アサーションになってはいけない。明示的に余裕（60 秒）を取り、遅いマシンが線形走査への退行と
    // 誤読されないようにする。
  }, 60_000);

  // 【補足】`git add -f` で無視ディレクトリ（dist/）の中のファイルを強制的に追跡させた場合、それは
  // 作業なので取得・復元される。一方、同じく無視された coverage/ の中の未追跡ファイルは取得されず、
  // 検証でも「余分なファイル」として扱わない（チェックアウトとの一致判定を壊さない）。
  it.skipIf(process.platform === 'win32')(
    'verifies force-added ignored bytes without adopting ignored extra files',
    async () => {
      await fs.writeFile(
        path.join(worktree, '.gitignore'),
        'dist/\ncoverage/\n',
      );
      await fs.mkdir(path.join(worktree, 'dist'));
      await fs.writeFile(
        path.join(worktree, 'dist', 'forced.txt'),
        'captured ignored bytes\n',
      );
      git(worktree, 'add', '-f', 'dist/forced.txt');
      await fs.mkdir(path.join(worktree, 'coverage'));
      await fs.writeFile(
        path.join(worktree, 'coverage', 'extra.txt'),
        'not captured\n',
      );

      const { snapshotPath, metaPath } = await captureWorktreeSnapshot({
        worktreePath: worktree,
        snapshotDir,
        meta: meta(),
      });
      const restored = await restoreOverHead(
        snapshotPath,
        metaPath,
        'restored-ignored',
      );
      const verificationMeta = {
        ...(await readWorktreeSnapshotMeta(metaPath)),
        branch: git(restored, 'branch', '--show-current'),
      };
      await expect(
        fs.readFile(path.join(restored, 'dist', 'forced.txt'), 'utf8'),
      ).resolves.toBe('captured ignored bytes\n');
      await expect(
        verifyRestoredWorktreeSnapshot({
          worktreePath: restored,
          snapshotPath,
          meta: verificationMeta,
        }),
      ).resolves.toBe(true);

      // 【補足】復元後の検証（verifyRestoredWorktreeSnapshot）の挙動を順に確かめる:
      //   1. 名前付きパイプ（FIFO）のような通常ファイル以外のエントリがあれば例外で拒否する
      //      （読むとブロックしうる特殊ファイルを扱わない）。
      //   2. 取得されなかった無視ディレクトリ coverage/ を消しても一致（true）のまま。
      //   3. 取得したファイル（dist/forced.txt）を後から書き換えると不一致（false）。
      execFileSync('mkfifo', [path.join(restored, 'dist', 'late-pipe')]);
      await expect(
        verifyRestoredWorktreeSnapshot({
          worktreePath: restored,
          snapshotPath,
          meta: verificationMeta,
        }),
      ).rejects.toThrow('non-regular filesystem entry');
      await fs.rm(path.join(restored, 'dist', 'late-pipe'));

      await fs.rm(path.join(restored, 'coverage'), {
        recursive: true,
        force: true,
      });
      await expect(
        verifyRestoredWorktreeSnapshot({
          worktreePath: restored,
          snapshotPath,
          meta: verificationMeta,
        }),
      ).resolves.toBe(true);
      await fs.writeFile(
        path.join(restored, 'dist', 'forced.txt'),
        'late change\n',
      );
      await expect(
        verifyRestoredWorktreeSnapshot({
          worktreePath: restored,
          snapshotPath,
          meta: verificationMeta,
        }),
      ).resolves.toBe(false);
    },
  );

  // 【補足】空ディレクトリも作業の一部として検証対象になる。取得した空ディレクトリが消えると不一致、
  // 戻すと一致、取得に無かった空ディレクトリが増えると不一致、消すと再び一致。
  it('verifies missing and newly added empty directories', async () => {
    await fs.mkdir(path.join(worktree, 'empty', 'nested'), {
      recursive: true,
    });
    const { snapshotPath, metaPath } = await captureWorktreeSnapshot({
      worktreePath: worktree,
      snapshotDir,
      meta: meta(),
    });
    const restored = await restoreOverHead(
      snapshotPath,
      metaPath,
      'restored-empty-dirs',
    );
    const verificationMeta = {
      ...(await readWorktreeSnapshotMeta(metaPath)),
      branch: git(restored, 'branch', '--show-current'),
    };
    const verify = () =>
      verifyRestoredWorktreeSnapshot({
        worktreePath: restored,
        snapshotPath,
        meta: verificationMeta,
      });

    await expect(verify()).resolves.toBe(true);
    await fs.rmdir(path.join(restored, 'empty', 'nested'));
    await expect(verify()).resolves.toBe(false);
    await fs.mkdir(path.join(restored, 'empty', 'nested'));
    await expect(verify()).resolves.toBe(true);
    await fs.mkdir(path.join(restored, 'late-empty'));
    await expect(verify()).resolves.toBe(false);
    await fs.rmdir(path.join(restored, 'late-empty'));
    await expect(verify()).resolves.toBe(true);
  });

  // 【補足】selectWorktreeSnapshot: 保存先ディレクトリにある同じセッション・slug のスナップショット組
  // （`<sessionId>.<stem>.worktree-snapshot.tar.gz` と `.json` のペア）から復元に使う 1 組を選ぶ。
  // 選択順は (1) ヘッダーの createdAt が新しい順、(2) 同点ならアーカイブの mtime が新しい順、
  // (3) それも同点ならフルパスで決める（決定的にするため）。未対応のスキーマ版を持つ組があれば
  // 黙って無視せず例外にする。mtimeNs はナノ秒精度のため bigint で返る。
  it('selects the newest pair by header time, mtime, then full path', async () => {
    const writePair = async (
      stem: string,
      createdAt: number,
      overrides: Record<string, unknown> = {},
    ) => {
      await fs.mkdir(snapshotDir, { recursive: true });
      const snapshotPath = path.join(
        snapshotDir,
        `session-snap.${stem}.worktree-snapshot.tar.gz`,
      );
      const metaPath = path.join(
        snapshotDir,
        `session-snap.${stem}.worktree-snapshot.json`,
      );
      await fs.writeFile(snapshotPath, 'selector-test-bytes');
      await fs.writeFile(
        metaPath,
        JSON.stringify({
          ...meta(),
          version: WORKTREE_SNAPSHOT_SCHEMA_VERSION,
          baseCommit: 'a'.repeat(40),
          headCommit: 'b'.repeat(40),
          createdAt,
          ...overrides,
        }),
      );
      return { snapshotPath, metaPath };
    };
    const older = await writePair('older', 1);
    const newer = await writePair('newer', 2);
    await fs.utimes(newer.snapshotPath, 1, 1);
    await fs.utimes(older.snapshotPath, 2, 2);
    await expect(
      selectWorktreeSnapshot({
        directory: snapshotDir,
        sessionId: 'session-snap',
        slug: 'snap',
      }),
    ).resolves.toMatchObject({ snapshotPath: newer.snapshotPath });

    const tiedA = await writePair('a', 3);
    const tiedB = await writePair('b', 3);
    await fs.utimes(tiedA.snapshotPath, 1, 1);
    await fs.utimes(tiedB.snapshotPath, 2, 2);
    await expect(
      selectWorktreeSnapshot({
        directory: snapshotDir,
        sessionId: 'session-snap',
        slug: 'snap',
      }),
    ).resolves.toMatchObject({ snapshotPath: tiedB.snapshotPath });
    await fs.utimes(tiedB.snapshotPath, 1, 1);
    const tied = await selectWorktreeSnapshot({
      directory: snapshotDir,
      sessionId: 'session-snap',
      slug: 'snap',
    });
    expect(tied?.snapshotPath).toBe(tiedA.snapshotPath);
    expect(typeof tied?.mtimeNs).toBe('bigint');

    await writePair('bad', 4, {
      version: WORKTREE_SNAPSHOT_SCHEMA_VERSION + 1,
    });
    await expect(
      selectWorktreeSnapshot({
        directory: snapshotDir,
        sessionId: 'session-snap',
        slug: 'snap',
      }),
    ).rejects.toThrow(/Unsupported worktree snapshot version/);
  });

  // 【補足】archiveKey（サイドカーの worktreeRemoved.archiveKey に記録されたファイル名）を指定した
  // 場合の選択規則を順に確認する:
  //   1. 指定したキーの組だけを選ぶ。`../` を含むキーは拒否（パストラバーサル防止）。
  //   2. .json だけで .tar.gz が無い片割れがあると、キー無しの選択は ENOENT で失敗するが、
  //      キー指定ならその片割れに影響されず目的の組を選べる。壊れた JSON の組も同様。
  //   3. ファイル名はこのセッションのものでもヘッダーの slug が違う組（他所の組）をキーで指定すると
  //      'identity mismatch' で拒否。キー無しなら正しい組が選ばれる。
  it('selects only the exact archive key and rejects missing or foreign pairs', async () => {
    for (let index = 0; index < 2; index++) {
      await fs.writeFile(path.join(worktree, 'committed.txt'), `edit-${index}`);
      await captureWorktreeSnapshot({
        worktreePath: worktree,
        snapshotDir,
        meta: { ...meta(), dirty: { tracked: 1, untracked: 1, deleted: [] } },
      });
    }
    const files = (await fs.readdir(snapshotDir))
      .filter((file) => file.endsWith('.tar.gz'))
      .sort();
    expect(files).toHaveLength(2);
    const first = files[0]!;
    await expect(
      selectWorktreeSnapshot({
        directory: snapshotDir,
        sessionId: 'session-snap',
        slug: 'snap',
        archiveKey: first,
      }),
    ).resolves.toMatchObject({
      snapshotPath: path.join(snapshotDir, first!),
    });
    await expect(
      selectWorktreeSnapshot({
        directory: snapshotDir,
        sessionId: 'session-snap',
        slug: 'snap',
        archiveKey: '../escape.worktree-snapshot.tar.gz',
      }),
    ).rejects.toThrow(/archive key/);
    await fs.writeFile(
      path.join(snapshotDir, 'session-snap.alone.worktree-snapshot.json'),
      '{}',
    );
    await expect(
      selectWorktreeSnapshot({
        directory: snapshotDir,
        sessionId: 'session-snap',
        slug: 'snap',
      }),
    ).rejects.toThrow(/ENOENT/);
    await expect(
      selectWorktreeSnapshot({
        directory: snapshotDir,
        sessionId: 'session-snap',
        slug: 'snap',
        archiveKey: first,
      }),
    ).resolves.toMatchObject({
      snapshotPath: path.join(snapshotDir, first),
    });
    await fs.rm(
      path.join(snapshotDir, 'session-snap.alone.worktree-snapshot.json'),
    );
    const malformed = path.join(
      snapshotDir,
      'session-snap.000-malformed.worktree-snapshot',
    );
    await fs.writeFile(`${malformed}.tar.gz`, 'unrelated-bytes');
    await fs.writeFile(`${malformed}.json`, '{not-json');
    await expect(
      selectWorktreeSnapshot({
        directory: snapshotDir,
        sessionId: 'session-snap',
        slug: 'snap',
        archiveKey: first,
      }),
    ).resolves.toMatchObject({
      snapshotPath: path.join(snapshotDir, first),
    });
    await expect(
      selectWorktreeSnapshot({
        directory: snapshotDir,
        sessionId: 'session-snap',
        slug: 'snap',
      }),
    ).rejects.toThrow();
    await fs.rm(`${malformed}.tar.gz`);
    await fs.rm(`${malformed}.json`);
    const wrongSlug = path.join(
      snapshotDir,
      'session-snap.wrong.worktree-snapshot',
    );
    await fs.copyFile(path.join(snapshotDir, first), `${wrongSlug}.tar.gz`);
    const header = JSON.parse(
      await fs.readFile(
        path.join(snapshotDir, first.replace(/\.tar\.gz$/, '.json')),
        'utf8',
      ),
    );
    header.slug = 'another-slug';
    await fs.writeFile(`${wrongSlug}.json`, JSON.stringify(header));
    const otherOwnedPair = files.find((file) => file !== first)!;
    await fs.rm(path.join(snapshotDir, otherOwnedPair));
    await fs.rm(
      path.join(snapshotDir, otherOwnedPair.replace(/\.tar\.gz$/, '.json')),
    );
    const key = path.basename(`${wrongSlug}.tar.gz`);
    await expect(
      selectWorktreeSnapshot({
        directory: snapshotDir,
        sessionId: 'session-snap',
        slug: 'snap',
        archiveKey: key,
      }),
    ).rejects.toThrow(/identity mismatch/);
    await expect(
      selectWorktreeSnapshot({
        directory: snapshotDir,
        sessionId: 'session-snap',
        slug: 'snap',
      }),
    ).resolves.toMatchObject({
      snapshotPath: path.join(snapshotDir, first),
    });
  });

  // 【補足】メタデータの .json が外部ファイルへのシンボリックリンクなら 'owned regular file'
  // （自分が所有する通常ファイル）ではないとして拒否する。
  it.skipIf(process.platform === 'win32')(
    'rejects linked snapshot pair inputs',
    async () => {
      await fs.mkdir(snapshotDir, { recursive: true });
      const archive = path.join(
        snapshotDir,
        'session-snap.linked.worktree-snapshot.tar.gz',
      );
      const metaPath = path.join(
        snapshotDir,
        'session-snap.linked.worktree-snapshot.json',
      );
      const outside = path.join(root, 'outside.json');
      await fs.writeFile(archive, 'bytes');
      await fs.writeFile(outside, '{}');
      await fs.symlink(outside, metaPath);
      await expect(
        selectWorktreeSnapshot({
          directory: snapshotDir,
          sessionId: 'session-snap',
          slug: 'snap',
        }),
      ).rejects.toThrow(/owned regular file/);
    },
  );

  // 【補足】復元先が意図的に detached HEAD（branch: ''）でも、内容が一致すれば検証は true。
  // 復元後にファイルを編集すると false になる。
  it('verifies restored content and accepts an intentional detached branch', async () => {
    await fs.writeFile(path.join(worktree, 'committed.txt'), 'draft\n');
    await fs.writeFile(path.join(worktree, 'untracked.txt'), 'new.txt\n');
    const { snapshotPath, metaPath } = await captureWorktreeSnapshot({
      worktreePath: worktree,
      snapshotDir,
      meta: meta(),
    });
    const header = await readWorktreeSnapshotMeta(metaPath);
    const restored = await restoreOverHead(
      snapshotPath,
      metaPath,
      'restored-verification',
    );
    expect(
      await verifyRestoredWorktreeSnapshot({
        worktreePath: restored,
        snapshotPath,
        meta: { ...header, branch: '' },
      }),
    ).toBe(true);
    await fs.writeFile(path.join(restored, 'committed.txt'), 'late-edit\n');
    expect(
      await verifyRestoredWorktreeSnapshot({
        worktreePath: restored,
        snapshotPath,
        meta: { ...header, branch: '' },
      }),
    ).toBe(false);
  });

  // 【補足】同じ実体（inode）を共有するハードリンクの 2 ファイルは、tar 内で片方が通常ファイル（File）、
  // もう片方がそれを指すハードリンク（Link）として格納され、復元後も同じ inode を共有し、内容（8 MiB の
  // ランダムデータ）も一致すること。tar.t() はアーカイブの中身を一覧する（展開はしない）。
  it('captures and restores hardlinked file pairs correctly', async () => {
    const left = path.join(worktree, 'left-hardlink.bin');
    const right = path.join(worktree, 'right-hardlink.bin');
    const payload = randomBytes(8 * 1024 * 1024);
    await fs.writeFile(left, payload);
    await fs.link(left, right);
    expect((await fs.stat(left)).ino).toBe((await fs.stat(right)).ino);

    const result = await captureWorktreeSnapshot({
      worktreePath: worktree,
      snapshotDir,
      meta: {
        ...meta(),
        dirty: { tracked: 0, untracked: 2, deleted: [] },
      },
    });
    expect(result.checkoutMatchesCapture).toBe(true);
    const members = new Map<string, { type: string; linkpath?: string }>();
    await tar.t({
      file: result.snapshotPath,
      onReadEntry: (entry) => {
        if (entry.path.includes('hardlink.bin')) {
          members.set(path.posix.normalize(entry.path), {
            type: entry.type,
            linkpath: entry.linkpath,
          });
        }
      },
    });
    expect(members.size).toBe(2);
    const fileName =
      members.get('left-hardlink.bin')?.type === 'File'
        ? 'left-hardlink.bin'
        : 'right-hardlink.bin';
    const linkName =
      fileName === 'left-hardlink.bin'
        ? 'right-hardlink.bin'
        : 'left-hardlink.bin';
    expect(members.get(fileName)?.type).toBe('File');
    expect(members.get(linkName)?.type).toBe('Link');
    expect(path.posix.normalize(members.get(linkName)?.linkpath ?? '')).toBe(
      fileName,
    );

    const restored = await restoreOverHead(
      result.snapshotPath,
      result.metaPath,
      'restored-hardlinks',
    );
    for (const name of ['left-hardlink.bin', 'right-hardlink.bin']) {
      expect(
        (await fs.readFile(path.join(restored, name))).equals(payload),
      ).toBe(true);
    }
    expect((await fs.stat(path.join(restored, 'left-hardlink.bin'))).ino).toBe(
      (await fs.stat(path.join(restored, 'right-hardlink.bin'))).ino,
    );
  });

  // 【補足】アーカイブ作成の直後（captureTiming.afterCreate）に HEAD を進める／ブランチを切り替えると、
  // メタデータに記録した HEAD・ブランチと実際のチェックアウトがずれる。その場合、取得結果を
  // 「チェックアウトと一致」と認定（certify）してはいけない。
  // `as const` は配列を読み取り専用のリテラル型（'HEAD' | 'branch'）として扱わせる指定。
  it.each(['HEAD', 'branch'] as const)(
    'does not certify a late %s change',
    async (scenario) => {
      const before = meta();
      captureTiming.afterCreate = async () => {
        if (scenario === 'HEAD') {
          git(worktree, 'commit', '--allow-empty', '-qm', 'move head');
        } else {
          git(worktree, 'checkout', '-q', '-b', 'after-snapshot');
        }
      };
      const result = await captureWorktreeSnapshot({
        worktreePath: worktree,
        snapshotDir,
        meta: before,
      });

      const head = git(worktree, 'rev-parse', 'HEAD');
      const branch = git(worktree, 'branch', '--show-current');
      if (scenario === 'HEAD') {
        expect(head).not.toBe(before.headCommit);
        expect(branch).toBe(before.branch);
      } else {
        expect(head).toBe(before.headCommit);
        expect(branch).toBe('after-snapshot');
      }
      expect(result.checkoutMatchesCapture).toBe(false);
    },
  );

  // 【補足】シンボリックリンク（alias.txt → committed.txt）はリンクとして取得され、一致と認定される。
  // ところがアーカイブ作成直後にリンク先を alternate.txt に差し替えると、不一致と判定されること。
  // シンボリックリンクを作れない環境（Windows の非特権ユーザー）では ctx.skip() で実行時にスキップする。
  it('captures symlinks and rejects a later target change', async (ctx) => {
    const alias = path.join(worktree, 'alias.txt');
    const alternate = path.join(worktree, 'alternate.txt');
    await fs.writeFile(alternate, 'alternate\n');
    try {
      await fs.symlink('committed.txt', alias);
    } catch (error) {
      if (process.platform === 'win32') ctx.skip();
      throw error;
    }
    const metadata = {
      ...meta(),
      dirty: { tracked: 0, untracked: 2, deleted: [] },
    };
    const original = await captureWorktreeSnapshot({
      worktreePath: worktree,
      snapshotDir,
      meta: metadata,
    });
    expect(original.checkoutMatchesCapture).toBe(true);

    captureTiming.afterCreate = async () => {
      await fs.unlink(alias);
      await fs.symlink('alternate.txt', alias);
    };
    const changed = await captureWorktreeSnapshot({
      worktreePath: worktree,
      snapshotDir,
      meta: metadata,
    });
    expect(await fs.readlink(alias)).toBe('alternate.txt');
    expect(changed.checkoutMatchesCapture).toBe(false);
  });

  // 【補足】手作りの tar で、名前の末尾が `/`（ディレクトリのように見える）なのに種別はハードリンク
  // ('1') またはシンボリックリンク ('2') のエントリ `ghost/` を作る。worktree 側の ghost は本物の
  // ディレクトリだが、名前の見た目でディレクトリ扱いして「一致」としてはいけない（false を期待）。
  it.each(['1', '2'] as const)(
    'does not treat a type-%s link with a directory suffix as a directory',
    async (type) => {
      await fs.mkdir(path.join(worktree, 'ghost'));
      await fs.mkdir(snapshotDir, { recursive: true });
      const archive = path.join(snapshotDir, 'link-geometry.tar.gz');
      await fs.writeFile(
        archive,
        gzipSync(
          Buffer.concat([
            ...rawTarMember('committed.txt', '0', '', Buffer.from('base\n')),
            ...rawTarMember('ghost/', type, 'committed.txt'),
            Buffer.alloc(1024),
          ]),
        ),
      );

      await expect(
        verifyRestoredWorktreeSnapshot({
          worktreePath: worktree,
          snapshotPath: archive,
          meta: meta(),
        }),
      ).resolves.toBe(false);
    },
  );

  // 【補足】同じ論理パスを指す 2 エントリ（`ghost/` のシンボリックリンクと `ghost` のディレクトリ）が
  // あるとき、後のディレクトリでリンクを「隠して」一致と判定してはいけない（false）。対照として、
  // ディレクトリ 1 つだけのアーカイブなら一致（true）になることも確認する。
  it('does not let a directory alias hide a link with the same logical path', async () => {
    await fs.mkdir(path.join(worktree, 'ghost'));
    await fs.mkdir(snapshotDir, { recursive: true });
    const archive = path.join(snapshotDir, 'link-directory-alias.tar.gz');
    const base = rawTarMember('committed.txt', '0', '', Buffer.from('base\n'));
    await fs.writeFile(
      archive,
      gzipSync(
        Buffer.concat([
          ...base,
          ...rawTarMember('ghost/', '2', 'committed.txt'),
          ...rawTarMember('ghost', '5'),
          Buffer.alloc(1024),
        ]),
      ),
    );
    await expect(
      verifyRestoredWorktreeSnapshot({
        worktreePath: worktree,
        snapshotPath: archive,
        meta: meta(),
      }),
    ).resolves.toBe(false);

    await fs.writeFile(
      archive,
      gzipSync(
        Buffer.concat([
          ...base,
          ...rawTarMember('ghost/', '5'),
          Buffer.alloc(1024),
        ]),
      ),
    );
    await expect(
      verifyRestoredWorktreeSnapshot({
        worktreePath: worktree,
        snapshotPath: archive,
        meta: meta(),
      }),
    ).resolves.toBe(true);
  });

  // 【補足】リンク先が UTF-8 として不正なバイト列（latin1 の 0xFF）のシンボリックリンクは、tar に
  // バイト単位で正確に保存できないため、アーカイブ作成前に例外で拒否する。元のリンクはそのまま、
  // 保存先ディレクトリも作られない（readdir が失敗する）ことを確認する。
  it.skipIf(process.platform === 'win32')(
    'refuses a non-UTF-8 symlink target before archiving',
    async () => {
      const alias = path.join(worktree, 'alias.txt');
      const rawTarget = Buffer.from('outside-\u00FF', 'latin1');
      await fs.symlink(rawTarget, alias);

      await expect(
        captureWorktreeSnapshot({
          worktreePath: worktree,
          snapshotDir,
          meta: meta(),
        }),
      ).rejects.toThrow('symlink target cannot be preserved byte-for-byte');
      await expect(fs.readlink(alias, { encoding: 'buffer' })).resolves.toEqual(
        rawTarget,
      );
      await expect(fs.readdir(snapshotDir)).rejects.toThrow();
    },
  );

  // 【補足】同じ不正リンクがアーカイブ作成の「後」に現れた場合も拒否し、既に作ったアーカイブは
  // 削除して保存先を空に戻す。'�' は不正バイトを文字列として読んだときの置換文字。
  it.skipIf(process.platform === 'win32')(
    'refuses a non-UTF-8 symlink target introduced after capture',
    async () => {
      const alias = path.join(worktree, 'late-alias.txt');
      captureTiming.afterCreate = async () => {
        await fs.symlink(Buffer.from('outside-\u00FF', 'latin1'), alias);
      };

      await expect(
        captureWorktreeSnapshot({
          worktreePath: worktree,
          snapshotDir,
          meta: meta(),
        }),
      ).rejects.toThrow('symlink target cannot be preserved byte-for-byte');
      await expect(fs.readlink(alias)).resolves.toBe('outside-\uFFFD');
      await expect(fs.readdir(snapshotDir)).resolves.toEqual([]);
    },
  );

  // 【補足】内容は同じでも、所有者の実行ビット（0o100）がアーカイブ作成後に変わったら不一致と判定する。
  it.skipIf(process.platform === 'win32')(
    'does not certify a changed owner-exec bit',
    async () => {
      const target = path.join(worktree, 'payload.txt');
      await fs.writeFile(target, 'mode-only\n');
      await fs.chmod(target, 0o755);
      expect((await fs.stat(target)).mode & 0o100).toBe(0o100);
      captureTiming.afterCreate = async () => {
        await fs.chmod(target, 0o644);
      };

      const result = await captureWorktreeSnapshot({
        worktreePath: worktree,
        snapshotDir,
        meta: {
          ...meta(),
          dirty: { tracked: 0, untracked: 1, deleted: [] },
        },
      });

      expect((await fs.stat(target)).mode & 0o100).toBe(0);
      expect(result.checkoutMatchesCapture).toBe(false);
    },
  );

  // 【補足】worktree に FIFO（名前付きパイプ）があると、黙ってアーカイブから省くのではなく取得自体を
  // 拒否する。省いて「取得成功」とすると、後で worktree を削除したときに内容が失われるため。
  it.skipIf(process.platform === 'win32')(
    'refuses a FIFO rather than silently omitting it from the archive',
    async () => {
      await fs.writeFile(path.join(worktree, 'untracked.txt'), 'real work\n');
      execFileSync('mkfifo', [path.join(worktree, 'session-pipe')]);
      await expect(
        captureWorktreeSnapshot({
          worktreePath: worktree,
          snapshotDir,
          meta: meta(),
        }),
      ).rejects.toThrow('non-regular filesystem entry');
      await expect(fs.readdir(snapshotDir)).rejects.toThrow();
    },
  );

  // 【補足】アーカイブ作成後（この時点で保存先にファイルが 1 つある）に FIFO が現れた場合も拒否し、
  // 作成済みのアーカイブを片付けて保存先を空にする。
  it.skipIf(process.platform === 'win32')(
    'refuses a FIFO and cleans the archive created before its arrival',
    async () => {
      captureTiming.afterCreate = async () => {
        await expect(fs.readdir(snapshotDir)).resolves.toHaveLength(1);
        execFileSync('mkfifo', [path.join(worktree, 'late-pipe')]);
      };
      await expect(
        captureWorktreeSnapshot({
          worktreePath: worktree,
          snapshotDir,
          meta: meta(),
        }),
      ).rejects.toThrow('non-regular filesystem entry');
      await expect(fs.readdir(snapshotDir)).resolves.toEqual([]);
    },
  );

  // 【補足】ABA 問題の検出: ファイルが A → B → A と変わると、前後で比べるだけでは「変化なし」に見える。
  // 手順:
  //   1. 20 MiB の original（A）を置く。tar は 4 MiB ずつ読む（モックで maxReadSize を設定）。
  //   2. tar が最初の塊を読んだ直後（afterRead）に intermediate（B）へ書き換える。
  //   3. 5 回目の読み取りの後で original（A）に戻す。
  // 結果、アーカイブには A の先頭と B の後半が混ざった内容が入るが、取得後のファイルは A に戻っている。
  // それでも checkoutMatchesCapture は false になること（アーカイブの中身自体と比較して検出する）。
  it('detects when tar captures an intermediate ABA file version', async () => {
    const target = path.join(worktree, '000-target.txt');
    const original = randomBytes(20 * 1024 * 1024);
    const intermediate = randomBytes(20 * 1024 * 1024);
    await fs.writeFile(target, original);
    await fs.writeFile(path.join(worktree, '.gitignore'), 'node_modules\n');
    await fs.mkdir(path.join(worktree, 'node_modules'));
    await fs.writeFile(
      path.join(worktree, 'node_modules', 'ignored.txt'),
      'ignored\n',
    );
    await fs.writeFile(
      path.join(worktree, 'zzz-payload.txt'),
      Buffer.alloc(1024 * 1024, 0x78),
    );
    const targetVersions: string[] = [];
    captureTiming.afterRead = (relativePath) => {
      if (relativePath !== '000-target.txt') return;
      targetVersions.push(readFileSync(target).subarray(0, 6).toString('hex'));
      if (targetVersions.length === 1) {
        writeFileSync(target, intermediate);
      } else if (targetVersions.length === 5) {
        writeFileSync(target, original);
      }
    };
    const result = await captureWorktreeSnapshot({
      worktreePath: worktree,
      snapshotDir,
      meta: meta(),
    });
    expect(targetVersions).toEqual([
      original.subarray(0, 6).toString('hex'),
      intermediate.subarray(0, 6).toString('hex'),
      intermediate.subarray(0, 6).toString('hex'),
      intermediate.subarray(0, 6).toString('hex'),
      intermediate.subarray(0, 6).toString('hex'),
    ]);
    expect(readFileSync(target).equals(original)).toBe(true);
    const chunks: Buffer[] = [];
    await tar.t({
      file: result.snapshotPath,
      strict: true,
      onReadEntry: (entry) => {
        if (entry.path.replace(/^\.\//, '') === '000-target.txt') {
          entry.on('data', (chunk: Buffer) => chunks.push(chunk));
        }
      },
    });
    const captured = Buffer.concat(chunks);
    expect(chunks.length).toBeGreaterThan(0);
    expect(captured.length).toBe(original.length);
    expect(captured.equals(original)).toBe(false);
    expect(captured.subarray(-6).equals(intermediate.subarray(-6))).toBe(true);
    expect(result.checkoutMatchesCapture).toBe(false);
  });

  // 【補足】アーカイブ作成の直前に `.GIT`（大文字小文字を区別しないファイルシステムでは `.git` と
  // 同一視される保護対象のパス）を作る。これが取得に紛れ込んだ場合でも、一致と認定してはいけない。
  // 既に `.GIT` が存在する（大文字小文字を区別しない FS で `.git` が見える）環境ではスキップ。
  it('does not let a late protected path escape through an archive callback', async (ctx) => {
    const upperGit = path.join(worktree, '.GIT');
    const aliasExists = await fs.lstat(upperGit).then(
      () => true,
      () => false,
    );
    if (aliasExists) ctx.skip();
    captureTiming.beforeCreate = () => {
      writeFileSync(upperGit, 'late protected path\n');
    };
    const result = await captureWorktreeSnapshot({
      worktreePath: worktree,
      snapshotDir,
      meta: meta(),
    });
    expect(result.checkoutMatchesCapture).toBe(false);
  });

  // 【補足】20 MiB のゼロ埋めファイルは極端に圧縮される（圧縮率が非常に高い）。復元時は「zip 爆弾」
  // 対策として展開後サイズ／圧縮率に上限を設けているので、その上限を超えるアーカイブは取得時点で
  // 拒否し、保存先に何も残さない（後で復元できないスナップショットを作らないため）。
  it('does not return an archive that exceeds the bounded restore ratio', async () => {
    await fs.writeFile(
      path.join(worktree, 'zeros.bin'),
      Buffer.alloc(20 * 1024 * 1024),
    );
    await expect(
      captureWorktreeSnapshot({
        worktreePath: worktree,
        snapshotDir,
        meta: meta(),
      }),
    ).rejects.toThrow(/ratio|decompress/i);
    await expect(fs.readdir(snapshotDir)).resolves.toEqual([]);
    await expect(
      selectWorktreeSnapshot({
        directory: snapshotDir,
        sessionId: 'session-snap',
        slug: 'snap',
      }),
    ).resolves.toBeUndefined();
  });

  // 【補足】対照ケース: ランダムな（圧縮できない）20 MiB のファイルは上限内なので、取得・復元・検証が
  // すべて成功する。
  it('captures and restores a large file within bounded decompression limits', async () => {
    const payload = randomBytes(20 * 1024 * 1024);
    await fs.writeFile(path.join(worktree, 'large.bin'), payload);
    const result = await captureWorktreeSnapshot({
      worktreePath: worktree,
      snapshotDir,
      meta: meta(),
    });
    expect(result.checkoutMatchesCapture).toBe(true);
    const restored = await restoreOverHead(
      result.snapshotPath,
      result.metaPath,
      'restored-large-bounded',
    );
    expect(
      (await fs.readFile(path.join(restored, 'large.bin'))).equals(payload),
    ).toBe(true);
    const header = await readWorktreeSnapshotMeta(result.metaPath);
    await expect(
      verifyRestoredWorktreeSnapshot({
        worktreePath: restored,
        snapshotPath: result.snapshotPath,
        meta: { ...header, branch: '' },
      }),
    ).resolves.toBe(true);
  });

  // 【補足】900 個の長いパスのファイルを削除すると、メタデータの削除一覧（dirty.deleted）が 64 KiB を
  // 超える。その場合はアーカイブを作る前に例外で拒否し、保存先も worktree も変更しない。
  it('rejects oversized metadata before creating an archive', async () => {
    const files = Array.from(
      { length: 900 },
      (_, index) =>
        `vendor/${'p'.repeat(64)}/component-${index.toString().padStart(3, '0')}.txt`,
    );
    for (const relativePath of files) {
      const file = path.join(worktree, relativePath);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, 'delete me\n');
    }
    git(worktree, 'add', '--', 'vendor');
    git(worktree, 'commit', '-qm', 'mass-delete', '--no-verify');
    for (const relativePath of files) {
      await fs.unlink(path.join(worktree, relativePath));
    }
    const capturedMeta = await buildWorktreeSnapshotMeta(worktree, {
      sessionId: 'large-deletion-set',
      slug: 'large-deletion-set',
      baseCommit: git(worktree, 'rev-parse', 'HEAD'),
    });
    expect(capturedMeta.dirty.deleted).toHaveLength(900);
    await fs.mkdir(snapshotDir, { recursive: true });

    await expect(
      captureWorktreeSnapshot({
        worktreePath: worktree,
        snapshotDir,
        meta: capturedMeta,
      }),
    ).rejects.toThrow('Worktree snapshot metadata exceeds 64 KiB');
    await expect(fs.readdir(snapshotDir)).resolves.toEqual([]);
    await expect(
      fs.readFile(path.join(worktree, 'committed.txt'), 'utf8'),
    ).resolves.toBe('base\n');
  });

  // 【補足】キー指定で選んだ組が存在しない、または .tar.gz だけで .json が無い場合は、例外ではなく
  // undefined（スナップショット無し）を返す。
  it('returns undefined for an explicitly requested missing pair', async () => {
    const archiveKey = 'session-snap.1.1.worktree-snapshot.tar.gz';
    await fs.mkdir(snapshotDir, { recursive: true });
    const select = () =>
      selectWorktreeSnapshot({
        directory: snapshotDir,
        sessionId: 'session-snap',
        slug: 'snap',
        archiveKey,
      });
    await expect(select()).resolves.toBeUndefined();
    await fs.writeFile(path.join(snapshotDir, archiveKey), '', 'utf-8');
    await expect(select()).resolves.toBeUndefined();
  });

  // 【補足】オブジェクト ID が SHA-1（40 桁）ではなく SHA-256（64 桁）のリポジトリでも、取得と
  // 一致判定が正しく動くこと（ハッシュ長を 40 桁と決め打ちしていないことの確認）。
  it('matches an unchanged sha256 repository', async () => {
    const shaRepo = path.join(root, 'sha256-repo');
    await fs.mkdir(shaRepo);
    git(shaRepo, 'init', '-q', '-b', 'main', '--object-format=sha256');
    git(shaRepo, 'config', 'user.email', 't@e.com');
    git(shaRepo, 'config', 'user.name', 't');
    git(shaRepo, 'config', 'commit.gpgsign', 'false');
    await fs.writeFile(path.join(shaRepo, 'committed.txt'), 'base\n');
    git(shaRepo, 'add', '.');
    git(shaRepo, 'commit', '-qm', 'init', '--no-verify');
    await fs.appendFile(path.join(shaRepo, 'committed.txt'), 'dirty\n');
    const head = git(shaRepo, 'rev-parse', 'HEAD');
    expect(git(shaRepo, 'rev-parse', '--show-object-format')).toBe('sha256');
    const result = await captureWorktreeSnapshot({
      worktreePath: shaRepo,
      snapshotDir,
      meta: {
        ...meta(),
        baseCommit: head,
        headCommit: head,
        dirty: { tracked: 1, untracked: 0, deleted: [] },
      },
    });
    expect(result.checkoutMatchesCapture).toBe(true);
  });

  // 【補足】対照（control）ケース: デーモンのマーカーだけが未追跡でも取得自体は成功し、
  // 復元結果にマーカーは含まれない。
  it('captures the checkout when only the daemon marker is untracked (R8-7 control)', async () => {
    await fs.writeFile(path.join(worktree, WORKTREE_SESSION_FILE), 'marker\n');
    const { snapshotPath, metaPath } = await captureWorktreeSnapshot({
      worktreePath: worktree,
      snapshotDir,
      meta: {
        ...meta(),
        dirty: { tracked: 0, untracked: 0, deleted: [] },
      },
    });
    const restored = await restoreOverHead(
      snapshotPath,
      metaPath,
      'restored-marker-control',
    );
    await expect(
      fs.access(path.join(restored, WORKTREE_SESSION_FILE)),
    ).rejects.toThrow();
  });

  // 【補足】メタデータヘッダーが現在のスキーマ版で書かれ、書いた値がそのまま読み戻せること。
  it('round-trips the metadata header with the current schema version', async () => {
    const m = meta();
    const { metaPath } = await captureWorktreeSnapshot({
      worktreePath: worktree,
      snapshotDir,
      meta: m,
    });
    const read = await readWorktreeSnapshotMeta(metaPath);
    expect(read.version).toBe(WORKTREE_SNAPSHOT_SCHEMA_VERSION);
    expect(read.sessionId).toBe(m.sessionId);
    expect(read.slug).toBe(m.slug);
    expect(read.baseCommit).toBe(m.baseCommit);
    expect(read.branch).toBe('main');
    expect(read.dirty).toEqual({ tracked: 1, untracked: 1, deleted: [] });
    expect(typeof read.createdAt).toBe('number');
  });

  // 【補足】未来の（未知の）スキーマ版のヘッダーは、解釈を誤って壊れた復元をしないよう読み取りを拒否する。
  it('refuses an unknown schema version', async () => {
    const { metaPath } = await captureWorktreeSnapshot({
      worktreePath: worktree,
      snapshotDir,
      meta: meta(),
    });
    const parsed = JSON.parse(await fs.readFile(metaPath, 'utf8'));
    parsed.version = WORKTREE_SNAPSHOT_SCHEMA_VERSION + 99;
    await fs.writeFile(metaPath, JSON.stringify(parsed), 'utf8');
    await expect(readWorktreeSnapshotMeta(metaPath)).rejects.toThrow(
      /Unsupported worktree snapshot version/,
    );
  });

  // 【補足】旧版（version 1）のヘッダーには削除一覧（dirty.deleted）が無く、削除したファイルが復元で
  // 復活してしまうため、忠実に復元できないとして拒否する。
  it('refuses a version 1 header (cannot faithfully restore deletions)', async () => {
    const { metaPath } = await captureWorktreeSnapshot({
      worktreePath: worktree,
      snapshotDir,
      meta: meta(),
    });
    const parsed = JSON.parse(await fs.readFile(metaPath, 'utf8'));
    parsed.version = 1;
    delete parsed.dirty.deleted;
    await fs.writeFile(metaPath, JSON.stringify(parsed), 'utf8');
    await expect(readWorktreeSnapshotMeta(metaPath)).rejects.toThrow(
      /Unsupported worktree snapshot version/,
    );
  });

  // 【補足】削除一覧に `../escape.txt` のような worktree 外を指すパスがあれば、復元時に外部ファイルを
  // 消されかねないので、ヘッダー自体を malformed（不正）として拒否する。
  it('refuses a header with a traversal path in dirty.deleted', async () => {
    const { metaPath } = await captureWorktreeSnapshot({
      worktreePath: worktree,
      snapshotDir,
      meta: meta(),
    });
    const parsed = JSON.parse(await fs.readFile(metaPath, 'utf8'));
    parsed.dirty.deleted = ['../escape.txt'];
    await fs.writeFile(metaPath, JSON.stringify(parsed), 'utf8');
    await expect(readWorktreeSnapshotMeta(metaPath)).rejects.toThrow(
      /malformed/,
    );
  });

  // 【補足】ここから「(audit security)」の付いたテストは、セキュリティ監査で指摘された攻撃パターンへの防御。
  // このケース: 復元先に既に `link` → 外部ディレクトリのシンボリックリンクがある状態で、アーカイブの
  // `link/victim.txt` を展開すると、リンクを辿って外部の victim.txt を上書きしてしまう。
  // これを 'outside worktree root' として拒否し、外部ファイルが無傷であることを確認する。
  // （アーカイブに `link/` ディレクトリのエントリ自体は含まれないことも前提として確かめている。）
  it.skipIf(process.platform === 'win32')(
    'refuses to extract a file through a pre-existing parent symlink (audit security)',
    async () => {
      const source = path.join(root, 'symlink-archive-source');
      const archive = path.join(root, 'symlink-archive.tar.gz');
      const outside = path.join(root, 'outside-target');
      const restored = path.join(root, 'restore-parent-link');
      await fs.mkdir(path.join(source, 'link'), { recursive: true });
      await fs.mkdir(outside);
      await fs.mkdir(restored);
      await fs.writeFile(path.join(source, 'link', 'victim.txt'), 'attacker\n');
      await fs.writeFile(path.join(outside, 'victim.txt'), 'outside-safe\n');
      await fs.symlink(outside, path.join(restored, 'link'), 'dir');
      await tar.create({ cwd: source, file: archive, gzip: true }, [
        'link/victim.txt',
      ]);
      const names: string[] = [];
      await tar.t({
        file: archive,
        onReadEntry: (entry) => names.push(entry.path),
      });
      expect(names).toContain('link/victim.txt');
      expect(names).not.toContain('link/');
      await expect(
        restoreWorktreeSnapshot(archive, restored, {
          ...meta(),
          version: WORKTREE_SNAPSHOT_SCHEMA_VERSION,
          createdAt: Date.now(),
        }),
      ).rejects.toThrow(/outside worktree root/);
      await expect(
        fs.readFile(path.join(outside, 'victim.txt'), 'utf8'),
      ).resolves.toBe('outside-safe\n');
    },
  );

  // 【補足】アーカイブ自身が先に `link` → `../outside-created-link` のシンボリックリンクを作り、続く
  // エントリ `link/victim.txt` でそのリンク越しに外部へ書き込もうとする 2 段階攻撃。これも拒否する。
  it.skipIf(process.platform === 'win32')(
    'refuses to write through an archive-created parent symlink (audit security)',
    async () => {
      const archive = path.join(root, 'created-link-archive.tar');
      const outside = path.join(root, 'outside-created-link');
      const restored = path.join(root, 'restore-created-link');
      await fs.mkdir(restored, { recursive: true });
      await fs.mkdir(outside, { recursive: true });
      await fs.writeFile(path.join(outside, 'victim.txt'), 'outside-safe\n');
      await fs.writeFile(
        archive,
        Buffer.concat([
          ...rawTarMember('link', '2', '../outside-created-link'),
          ...rawTarMember(
            'link/victim.txt',
            '0',
            '',
            Buffer.from('attacker\n'),
          ),
          Buffer.alloc(1024),
        ]),
      );
      await expect(
        restoreWorktreeSnapshot(archive, restored, {
          ...meta(),
          version: WORKTREE_SNAPSHOT_SCHEMA_VERSION,
          createdAt: Date.now(),
        }),
      ).rejects.toThrow();
      await expect(
        fs.readFile(path.join(outside, 'victim.txt'), 'utf8'),
      ).resolves.toBe('outside-safe\n');
    },
  );

  // 【補足】`../outside-directory` のようなディレクトリだけのエントリ（中身のファイル無し）でも、
  // 展開を始める前に 'Unsafe path' で拒否し、復元先には何も書かない。
  it('refuses a directory-only traversal member before extraction (audit security)', async () => {
    const source = path.join(root, 'directory-archive-source');
    const outside = path.join(root, 'outside-directory');
    const archive = path.join(root, 'directory-archive.tar.gz');
    const restored = path.join(root, 'restore-directory-traversal');
    await fs.mkdir(source);
    await fs.mkdir(outside);
    await fs.mkdir(restored);
    await tar.create({ cwd: source, file: archive, gzip: true }, [
      '../outside-directory',
    ]);
    const names: string[] = [];
    await tar.t({
      file: archive,
      onReadEntry: (entry) => names.push(entry.path),
    });
    expect(names.some((name) => name.startsWith('..'))).toBe(true);
    await expect(
      restoreWorktreeSnapshot(archive, restored, {
        ...meta(),
        version: WORKTREE_SNAPSHOT_SCHEMA_VERSION,
        createdAt: Date.now(),
      }),
    ).rejects.toThrow(/Unsafe path/);
    await expect(fs.readdir(restored)).resolves.toEqual([]);
  });

  // 【補足】ハードリンクのリンク先が復元先の外（`../outside-link-target`）を指すエントリを拒否する。
  // 許すと外部ファイルと実体を共有するファイルが worktree 内にでき、後の書き込みで外部が書き換わる。
  it('refuses a hardlink target escaping the restore root (audit security)', async () => {
    const archive = path.join(root, 'hardlink-escape.tar');
    const outsideTarget = path.join(root, 'outside-link-target');
    await fs.writeFile(outsideTarget, 'outside-bytes\n');
    await fs.writeFile(
      archive,
      Buffer.concat([
        ...rawTarMember('member', '1', '../outside-link-target'),
        Buffer.alloc(1024),
      ]),
    );
    await expect(
      restoreWorktreeSnapshot(archive, path.join(root, 'hardlink-restore'), {
        ...meta(),
        version: WORKTREE_SNAPSHOT_SCHEMA_VERSION,
        createdAt: Date.now(),
      }),
    ).rejects.toThrow(/Unsafe path/);
    await expect(fs.readFile(outsideTarget, 'utf8')).resolves.toBe(
      'outside-bytes\n',
    );
  });

  it.skipIf(process.platform === 'win32' || process.platform === 'darwin')(
    'refuses a clean tracked protected path case-variant before capture (audit security)',
    async () => {
      // The marker is protected case-folded on restore but can be tracked in
      // a real Git tree, so a clean variant reaches tar without any status row.
      // マーカーは復元時に大文字小文字を同一視して保護されるが、実際の Git ツリーでは（大文字小文字
      // 違いの名前で）追跡できてしまう。そのため変更の無い（clean な）変種は、git status に 1 行も
      // 出ないまま tar に到達しうる。
      // 【補足】`.QWEN-SESSION` を追跡させた状態での取得は 'case-variant protected path' で拒否し、
      // worktree の他の作業（unique-work.txt）は変更せず、保存先も作らない。大文字小文字を区別しない
      // ファイルシステムが既定の Windows と macOS ではこの状況を作れないのでスキップする。
      await fs.writeFile(
        path.join(worktree, '.QWEN-SESSION'),
        'tracked variant\n',
      );
      git(worktree, 'add', '.QWEN-SESSION');
      git(worktree, 'commit', '-qm', 'track protected variant', '--no-verify');
      expect(git(worktree, 'status', '--porcelain')).toBe('');
      await fs.writeFile(path.join(worktree, 'unique-work.txt'), 'unique\n');
      await expect(
        captureWorktreeSnapshot({
          worktreePath: worktree,
          snapshotDir,
          meta: meta(),
        }),
      ).rejects.toThrow(/case-variant protected path/);
      await expect(
        fs.readFile(path.join(worktree, 'unique-work.txt'), 'utf8'),
      ).resolves.toBe('unique\n');
      await expect(fs.readdir(snapshotDir)).rejects.toThrow();
    },
  );

  it('rejects a capture from a worktree path that does not exist', async () => {
    await expect(
      captureWorktreeSnapshot({
        worktreePath: path.join(root, 'missing'),
        snapshotDir,
        meta: meta(),
      }),
    ).rejects.toThrow();
    // A failed capture must not leave a final archive behind, whatever its
    // unique per-capture suffix is.
    // 失敗した取得は、取得ごとに付く一意な接尾辞が何であれ、最終的なアーカイブを残してはならない。
    // 【補足】ここでは保存先ディレクトリ自体が作られていない（readdir が失敗する）ことで確認している。
    await expect(fs.readdir(snapshotDir)).rejects.toThrow();
  });

  // 【補足】変更の無い（コミット済みのままの）ツリーでも、取得・復元で内容が変わらないこと。
  it('restores a clean committed tree faithfully', async () => {
    const { snapshotPath, metaPath } = await captureWorktreeSnapshot({
      worktreePath: worktree,
      snapshotDir,
      meta: meta(),
    });
    const restored = await restoreOverHead(
      snapshotPath,
      metaPath,
      'restored-clean',
    );
    await expect(
      fs.readFile(path.join(restored, 'committed.txt'), 'utf8'),
    ).resolves.toBe('base\n');
  });

  // 【補足】buildWorktreeSnapshotMeta: git の状態から HEAD・ブランチ・変更数（追跡ファイルの変更数、
  // 未追跡ファイル数、削除一覧）を集計してメタデータを作る。マーカーは未追跡として数えない。
  it('builds a meta header from HEAD and dirty counts, excluding the marker (P6 U3)', async () => {
    await fs.writeFile(path.join(worktree, 'committed.txt'), 'dirty\n');
    await fs.writeFile(path.join(worktree, 'untracked.txt'), 'new\n');
    await fs.writeFile(path.join(worktree, WORKTREE_SESSION_FILE), 'marker\n');
    const head = git(worktree, 'rev-parse', 'HEAD');

    const m = await buildWorktreeSnapshotMeta(worktree, {
      sessionId: 'session-meta',
      slug: 'meta',
      baseCommit: head,
    });

    expect(m.headCommit).toBe(head);
    expect(m.baseCommit).toBe(head);
    expect(m.branch).toBe('main');
    // One tracked edit + one untracked file; the marker is not counted.
    // 追跡ファイルの編集 1 件 + 未追跡ファイル 1 件。マーカーは数えない。
    expect(m.dirty).toEqual({ tracked: 1, untracked: 1, deleted: [] });
  });

  // F2: an uncommitted tracked deletion must survive restore — extraction
  // over a recreated HEAD would otherwise resurrect the deleted file.
  // F2: 未コミットの追跡ファイル削除は復元後も保たれなければならない ── そうしないと、作り直した
  // HEAD（削除前のファイルを含む）の上に展開するだけでは、削除したファイルが復活してしまう。
  // 【補足】tar には「削除」を表現できないので、削除一覧をメタデータに記録し、展開後に再適用する。
  it('records and re-applies an unstaged tracked deletion on restore', async () => {
    await fs.rm(path.join(worktree, 'committed.txt'));
    await fs.writeFile(path.join(worktree, 'keep.txt'), 'kept\n');
    const m = await buildWorktreeSnapshotMeta(worktree, {
      sessionId: 'session-del',
      slug: 'del',
      baseCommit: git(worktree, 'rev-parse', 'HEAD'),
    });
    expect(m.dirty.deleted).toEqual(['committed.txt']);
    const { snapshotPath, metaPath } = await captureWorktreeSnapshot({
      worktreePath: worktree,
      snapshotDir,
      meta: m,
    });
    const restored = await restoreOverHead(
      snapshotPath,
      metaPath,
      'restored-del',
    );
    await expect(
      fs.access(path.join(restored, 'committed.txt')),
    ).rejects.toThrow();
    await expect(
      fs.readFile(path.join(restored, 'keep.txt'), 'utf8'),
    ).resolves.toBe('kept\n');
  });

  // 【補足】削除を再適用するとき、削除したファイルの親ディレクトリ（deletion-dir/nested）も空になれば
  // 片付けるが、アーカイブに含まれていた空ディレクトリ（preserved-empty）や、他のファイルを含む
  // ディレクトリ（keep-dir）は消さない。結果は検証でも一致（true）になること。
  it('removes only empty, unarchived ancestors of tracked deletions on restore', async () => {
    await fs.mkdir(path.join(worktree, 'deletion-dir', 'nested'), {
      recursive: true,
    });
    await fs.mkdir(path.join(worktree, 'preserved-empty'));
    await fs.mkdir(path.join(worktree, 'keep-dir'));
    await fs.writeFile(
      path.join(worktree, 'deletion-dir', 'nested', 'to-delete.txt'),
      'deleted\n',
    );
    await fs.writeFile(path.join(worktree, 'keep-dir', 'keep.txt'), 'keep\n');
    git(worktree, 'add', '.');
    git(worktree, 'commit', '-qm', 'deleted parent fixture', '--no-verify');
    await fs.rm(path.join(worktree, 'deletion-dir'), {
      recursive: true,
      force: true,
    });
    const m = await buildWorktreeSnapshotMeta(worktree, {
      sessionId: 'session-delete-parent',
      slug: 'delete-parent',
      baseCommit: git(worktree, 'rev-parse', 'HEAD'),
    });
    expect(m.dirty.deleted).toEqual(['deletion-dir/nested/to-delete.txt']);
    const { snapshotPath, metaPath } = await captureWorktreeSnapshot({
      worktreePath: worktree,
      snapshotDir,
      meta: m,
    });

    const restored = await restoreOverHead(
      snapshotPath,
      metaPath,
      'restored-delete-parent',
    );

    await expect(
      fs.access(path.join(restored, 'deletion-dir')),
    ).rejects.toThrow();
    await expect(
      fs.access(path.join(restored, 'preserved-empty')),
    ).resolves.toBe(undefined);
    await expect(
      fs.readFile(path.join(restored, 'keep-dir', 'keep.txt'), 'utf8'),
    ).resolves.toBe('keep\n');
    await expect(
      verifyRestoredWorktreeSnapshot({
        worktreePath: restored,
        snapshotPath,
        meta: {
          ...(await readWorktreeSnapshotMeta(metaPath)),
          branch: git(restored, 'branch', '--show-current'),
        },
      }),
    ).resolves.toBe(true);
  });

  // 【補足】作業ツリーでの削除だけでなく、`git add` でステージ済みの削除も削除一覧に記録される。
  it('records a staged tracked deletion on restore', async () => {
    await fs.rm(path.join(worktree, 'committed.txt'));
    git(worktree, 'add', 'committed.txt');
    const m = await buildWorktreeSnapshotMeta(worktree, {
      sessionId: 'session-staged-del',
      slug: 'staged-del',
      baseCommit: git(worktree, 'rev-parse', 'HEAD'),
    });
    expect(m.dirty.deleted).toEqual(['committed.txt']);
    const { snapshotPath, metaPath } = await captureWorktreeSnapshot({
      worktreePath: worktree,
      snapshotDir,
      meta: m,
    });
    const restored = await restoreOverHead(
      snapshotPath,
      metaPath,
      'restored-staged-del',
    );
    await expect(
      fs.access(path.join(restored, 'committed.txt')),
    ).rejects.toThrow();
  });

  // 【補足】`git mv` によるリネームは、元の名前（committed.txt）を削除として記録する。復元後は
  // 新しい名前だけが存在し、元の名前は復活しない。
  it('records a rename source as a deletion so restore does not resurrect it', async () => {
    git(worktree, 'mv', 'committed.txt', 'renamed.txt');
    const m = await buildWorktreeSnapshotMeta(worktree, {
      sessionId: 'session-rename',
      slug: 'rename',
      baseCommit: git(worktree, 'rev-parse', 'HEAD'),
    });
    expect(m.dirty.deleted).toEqual(['committed.txt']);
    const { snapshotPath, metaPath } = await captureWorktreeSnapshot({
      worktreePath: worktree,
      snapshotDir,
      meta: m,
    });
    const restored = await restoreOverHead(
      snapshotPath,
      metaPath,
      'restored-rename',
    );
    await expect(
      fs.access(path.join(restored, 'committed.txt')),
    ).rejects.toThrow();
    await expect(
      fs.readFile(path.join(restored, 'renamed.txt'), 'utf8'),
    ).resolves.toBe('base\n');
  });

  it('preserves archived content when a deleted tracked path became a directory', async () => {
    // file→directory replacement: the tracked file is deleted and a folder of
    // the same name holds new untracked work. Restore must not delete the
    // folder while re-applying the recorded deletion.
    // ファイル → ディレクトリへの置き換え: 追跡ファイルが削除され、同じ名前のフォルダーに新しい
    // 未追跡の作業がある。復元では、記録された削除を再適用するときにそのフォルダーを消してはいけない。
    await fs.rm(path.join(worktree, 'committed.txt'));
    await fs.mkdir(path.join(worktree, 'committed.txt', 'drafts'), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(worktree, 'committed.txt', 'drafts', 'one.txt'),
      'folder-work\n',
    );
    const m = await buildWorktreeSnapshotMeta(worktree, {
      sessionId: 'session-filedir',
      slug: 'filedir',
      baseCommit: git(worktree, 'rev-parse', 'HEAD'),
    });
    expect(m.dirty.deleted).toEqual(['committed.txt']);
    const { snapshotPath, metaPath } = await captureWorktreeSnapshot({
      worktreePath: worktree,
      snapshotDir,
      meta: m,
    });
    const restored = await restoreOverHead(
      snapshotPath,
      metaPath,
      'restored-filedir',
    );
    await expect(
      fs.readFile(
        path.join(restored, 'committed.txt', 'drafts', 'one.txt'),
        'utf8',
      ),
    ).resolves.toBe('folder-work\n');
  });

  it('keeps session content when a deleted tracked path was recreated', async () => {
    // git rm stages the deletion; writing the path again creates untracked
    // content at the same name. The recorded deletion must not remove the
    // archive's new content on restore.
    // git rm は削除をステージする。その後同じパスに書き込むと、同名の未追跡の内容ができる。
    // 記録された削除によって、復元時にアーカイブの新しい内容を消してはいけない。
    git(worktree, 'rm', '-q', 'committed.txt');
    await fs.writeFile(path.join(worktree, 'committed.txt'), 'session-new\n');
    const m = await buildWorktreeSnapshotMeta(worktree, {
      sessionId: 'session-recreate',
      slug: 'recreate',
      baseCommit: git(worktree, 'rev-parse', 'HEAD'),
    });
    expect(m.dirty.deleted).toEqual(['committed.txt']);
    const { snapshotPath, metaPath } = await captureWorktreeSnapshot({
      worktreePath: worktree,
      snapshotDir,
      meta: m,
    });
    const restored = await restoreOverHead(
      snapshotPath,
      metaPath,
      'restored-recreate',
    );
    await expect(
      fs.readFile(path.join(restored, 'committed.txt'), 'utf8'),
    ).resolves.toBe('session-new\n');
  });

  // 【補足】ディレクトリ → ファイルへの置き換え: 追跡ディレクトリ dir/（中に a.txt）を消して同名の
  // ファイル dir を作った場合、削除一覧には dir/a.txt が記録され、復元後は dir がファイルとして戻る。
  it('restores a file that replaced a tracked directory (dir→file)', async () => {
    await fs.mkdir(path.join(worktree, 'dir'));
    await fs.writeFile(path.join(worktree, 'dir', 'a.txt'), 'base\n');
    git(worktree, 'add', 'dir/a.txt');
    git(worktree, 'commit', '-qm', 'add dir', '--no-verify');
    await fs.rm(path.join(worktree, 'dir'), { recursive: true, force: true });
    await fs.writeFile(path.join(worktree, 'dir'), 'session-file\n');
    const m = await buildWorktreeSnapshotMeta(worktree, {
      sessionId: 'session-dirfile',
      slug: 'dirfile',
      baseCommit: git(worktree, 'rev-parse', 'HEAD'),
    });
    expect(m.dirty.deleted).toEqual(['dir/a.txt']);
    const { snapshotPath, metaPath } = await captureWorktreeSnapshot({
      worktreePath: worktree,
      snapshotDir,
      meta: m,
    });
    const restored = await restoreOverHead(
      snapshotPath,
      metaPath,
      'restored-dirfile',
    );
    await expect(fs.readFile(path.join(restored, 'dir'), 'utf8')).resolves.toBe(
      'session-file\n',
    );
  });

  // 【補足】上の入れ子版（deep/nested/leaf.txt → ファイル deep）。復元・検証とも成功すること。
  it('restores a file that replaced a nested tracked directory (deep dir→file)', async () => {
    await fs.mkdir(path.join(worktree, 'deep', 'nested'), { recursive: true });
    await fs.writeFile(
      path.join(worktree, 'deep', 'nested', 'leaf.txt'),
      'base\n',
    );
    git(worktree, 'add', 'deep/nested/leaf.txt');
    git(worktree, 'commit', '-qm', 'add nested dir', '--no-verify');
    await fs.rm(path.join(worktree, 'deep'), { recursive: true, force: true });
    await fs.writeFile(path.join(worktree, 'deep'), 'replaced-with-file\n');
    const m = await buildWorktreeSnapshotMeta(worktree, {
      sessionId: 'session-deep-dirfile',
      slug: 'deep-dirfile',
      baseCommit: git(worktree, 'rev-parse', 'HEAD'),
    });
    expect(m.dirty.deleted).toEqual(['deep/nested/leaf.txt']);
    const { snapshotPath, metaPath } = await captureWorktreeSnapshot({
      worktreePath: worktree,
      snapshotDir,
      meta: m,
    });
    const restored = await restoreOverHead(
      snapshotPath,
      metaPath,
      'restored-deep-dirfile',
    );
    await expect(
      fs.readFile(path.join(restored, 'deep'), 'utf8'),
    ).resolves.toBe('replaced-with-file\n');
    await expect(
      verifyRestoredWorktreeSnapshot({
        worktreePath: restored,
        snapshotPath,
        meta: {
          ...(await readWorktreeSnapshotMeta(metaPath)),
          branch: git(restored, 'branch', '--show-current'),
        },
      }),
    ).resolves.toBe(true);
  });

  // 【補足】追跡ディレクトリ deep/ を消して、同名のシンボリックリンク deep → other に置き換えた場合。
  // 削除（deep/nested/leaf.txt）を再適用する際にリンクを辿って other/nested を「空になった親」として
  // 消してしまわないこと（リンク先のサブディレクトリを刈り取らない）を確認する。
  it.skipIf(process.platform === 'win32')(
    'restores a symlink replacing a nested tracked directory without pruning target subdirectories',
    async () => {
      await fs.mkdir(path.join(worktree, 'deep', 'nested'), {
        recursive: true,
      });
      await fs.writeFile(
        path.join(worktree, 'deep', 'nested', 'leaf.txt'),
        'base\n',
      );
      git(worktree, 'add', 'deep/nested/leaf.txt');
      git(worktree, 'commit', '-qm', 'add nested dir for link', '--no-verify');
      await fs.rm(path.join(worktree, 'deep'), {
        recursive: true,
        force: true,
      });
      await fs.mkdir(path.join(worktree, 'other', 'nested'), {
        recursive: true,
      });
      await fs.symlink('other', path.join(worktree, 'deep'));
      const m = await buildWorktreeSnapshotMeta(worktree, {
        sessionId: 'session-deep-dirlink',
        slug: 'deep-dirlink',
        baseCommit: git(worktree, 'rev-parse', 'HEAD'),
      });
      expect(m.dirty.deleted).toEqual(['deep/nested/leaf.txt']);
      const { snapshotPath, metaPath } = await captureWorktreeSnapshot({
        worktreePath: worktree,
        snapshotDir,
        meta: m,
      });
      const restored = await restoreOverHead(
        snapshotPath,
        metaPath,
        'restored-deep-dirlink',
      );
      await expect(fs.readlink(path.join(restored, 'deep'))).resolves.toBe(
        'other',
      );
      expect(
        (await fs.lstat(path.join(restored, 'other', 'nested'))).isDirectory(),
      ).toBe(true);
      await expect(
        verifyRestoredWorktreeSnapshot({
          worktreePath: restored,
          snapshotPath,
          meta: {
            ...(await readWorktreeSnapshotMeta(metaPath)),
            branch: git(restored, 'branch', '--show-current'),
          },
        }),
      ).resolves.toBe(true);
    },
  );

  // 【補足】コミット済みのシンボリックリンク（ファイルを指す link-file、ディレクトリを指す link-dir）を
  // 同名の実ディレクトリに置き換えた場合。作り直した HEAD ではまだリンクなので、そのまま展開すると
  // リンクを辿ってリンク先（target-dir）に書き込んでしまう。復元後はリンクではなくディレクトリになり、
  // リンク先の target-dir は変更されていない（note.txt が紛れ込まない）ことを確認する。
  it.skipIf(process.platform === 'win32')(
    'restores a directory that replaced an in-root committed symlink (file target and directory target)',
    async () => {
      await fs.mkdir(path.join(worktree, 'target-dir', 'sub'), {
        recursive: true,
      });
      await fs.writeFile(
        path.join(worktree, 'target-dir', 'sub', 'keep.txt'),
        'inside-target-intact\n',
      );
      await fs.symlink('committed.txt', path.join(worktree, 'link-file'));
      await fs.symlink('target-dir', path.join(worktree, 'link-dir'));
      git(worktree, 'add', 'target-dir/sub/keep.txt', 'link-file', 'link-dir');
      git(worktree, 'commit', '-qm', 'add committed symlinks', '--no-verify');

      for (const name of ['link-file', 'link-dir']) {
        await fs.unlink(path.join(worktree, name));
        await fs.mkdir(path.join(worktree, name, 'sub'), { recursive: true });
        await fs.writeFile(
          path.join(worktree, name, 'sub', 'note.txt'),
          `replaced-${name}\n`,
        );
      }

      const m = await buildWorktreeSnapshotMeta(worktree, {
        sessionId: 'session-symlink-to-dir',
        slug: 'symlink-to-dir',
        baseCommit: git(worktree, 'rev-parse', 'HEAD'),
      });
      const { snapshotPath, metaPath } = await captureWorktreeSnapshot({
        worktreePath: worktree,
        snapshotDir,
        meta: m,
      });
      const restored = await restoreOverHead(
        snapshotPath,
        metaPath,
        'restored-symlink-to-dir',
      );

      for (const name of ['link-file', 'link-dir']) {
        expect((await fs.lstat(path.join(restored, name))).isDirectory()).toBe(
          true,
        );
        await expect(
          fs.readFile(path.join(restored, name, 'sub', 'note.txt'), 'utf8'),
        ).resolves.toBe(`replaced-${name}\n`);
      }
      // The in-repo target directory was not traversed or modified.
      // リポジトリ内のリンク先ディレクトリは辿られず、変更もされていない。
      await expect(
        fs.readFile(
          path.join(restored, 'target-dir', 'sub', 'keep.txt'),
          'utf8',
        ),
      ).resolves.toBe('inside-target-intact\n');
      await expect(
        fs.access(path.join(restored, 'target-dir', 'sub', 'note.txt')),
      ).rejects.toThrow();
      await expect(
        verifyRestoredWorktreeSnapshot({
          worktreePath: restored,
          snapshotPath,
          meta: {
            ...(await readWorktreeSnapshotMeta(metaPath)),
            branch: git(restored, 'branch', '--show-current'),
          },
        }),
      ).resolves.toBe(true);
    },
  );

  // 【補足】自分自身（worktree ルート '.'）を指すコミット済みのリンク `link` を実ディレクトリに置き換えた
  // ケース。リンクのままだと link/draft.txt はルートの draft.txt と同じ場所になってしまうが、復元後は
  // link が実ディレクトリとして作り直され、その中に draft.txt が戻ること。
  it.skipIf(process.platform === 'win32')(
    'restores a directory that replaced a recursive symlink alias',
    async () => {
      await fs.symlink('.', path.join(worktree, 'link'));
      git(worktree, 'add', 'link');
      git(worktree, 'commit', '-qm', 'directory alias', '--no-verify');
      await fs.unlink(path.join(worktree, 'link'));
      await fs.mkdir(path.join(worktree, 'link'));
      await fs.writeFile(
        path.join(worktree, 'link', 'draft.txt'),
        'nested-draft\n',
      );
      const m = await buildWorktreeSnapshotMeta(worktree, {
        sessionId: 'session-alias-file',
        slug: 'alias-file',
        baseCommit: git(worktree, 'rev-parse', 'HEAD'),
      });
      const { snapshotPath, metaPath } = await captureWorktreeSnapshot({
        worktreePath: worktree,
        snapshotDir,
        meta: m,
      });
      const restored = await restoreOverHead(
        snapshotPath,
        metaPath,
        'restored-alias-file',
      );
      await expect(
        fs.readFile(path.join(restored, 'link', 'draft.txt'), 'utf8'),
      ).resolves.toBe('nested-draft\n');
      expect((await fs.lstat(path.join(restored, 'link'))).isDirectory()).toBe(
        true,
      );
    },
  );

  // 【補足】上と同じ置き換えだが、置き換えたディレクトリ link の中で `git init` しているため、
  // アーカイブに `link/.git` が含まれる。作り直した HEAD では link はまだルートへのリンクなので、
  // そのまま展開すると link/.git ＝ 復元先の `.git`（worktree の gitfile）を上書きしてしまう。
  // 'protected path' として拒否し、復元先の `.git` と link のリンクが元のままであることを確認する。
  it.skipIf(process.platform === 'win32')(
    'refuses a directory alias that targets the worktree gitfile',
    async () => {
      await fs.symlink('.', path.join(worktree, 'link'));
      git(worktree, 'add', 'link');
      git(worktree, 'commit', '-qm', 'symlink to worktree root', '--no-verify');
      await fs.unlink(path.join(worktree, 'link'));
      await fs.mkdir(path.join(worktree, 'link'));
      git(path.join(worktree, 'link'), 'init', '-q');
      await fs.writeFile(
        path.join(worktree, 'link', 'draft.txt'),
        'nested-repository-work\n',
      );
      const m = await buildWorktreeSnapshotMeta(worktree, {
        sessionId: 'session-directory-alias',
        slug: 'directory-alias',
        baseCommit: git(worktree, 'rev-parse', 'HEAD'),
      });
      const { snapshotPath, metaPath } = await captureWorktreeSnapshot({
        worktreePath: worktree,
        snapshotDir,
        meta: m,
      });
      const members: string[] = [];
      await tar.t({
        file: snapshotPath,
        onReadEntry: (entry) => {
          members.push(entry.path);
        },
      });
      expect(
        members.some(
          (name) =>
            path.posix.normalize(name).replace(/\/$/, '') === 'link/.git',
        ),
      ).toBe(true);
      const restored = path.join(root, 'restored-directory-alias');
      git(worktree, 'worktree', 'add', '--detach', restored, 'HEAD');
      const originalGitfile = await fs.readFile(
        path.join(restored, '.git'),
        'utf8',
      );
      expect(
        (await fs.lstat(path.join(restored, 'link'))).isSymbolicLink(),
      ).toBe(true);
      const metadata = await readWorktreeSnapshotMeta(metaPath);
      let resultError: unknown;
      await restoreWorktreeSnapshot(snapshotPath, restored, metadata).catch(
        (error) => {
          resultError = error;
        },
      );
      await expect(
        fs.readFile(path.join(restored, '.git'), 'utf8'),
      ).resolves.toBe(originalGitfile);
      expect(resultError instanceof Error && resultError.message).toMatch(
        /protected path/,
      );
      expect(
        (await fs.lstat(path.join(restored, 'link'))).isSymbolicLink(),
      ).toBe(true);
    },
  );

  // 【補足】コミット済みのリンク link → '.' を経由して `.git` を狙う 2 つの攻撃をどちらも拒否する:
  //   1) 細工したアーカイブに通常ファイル `link/.git` を入れて上書きさせる。
  //   2) 空のアーカイブだが、メタデータの削除一覧に `link/.git` を入れて削除させる。
  // どちらでも復元先の `.git` は変更されない。
  it.skipIf(process.platform === 'win32')(
    'refuses a file archive member or tracked deletion that targets .git through a committed symlink',
    async () => {
      await fs.symlink('.', path.join(worktree, 'link'));
      git(worktree, 'add', 'link');
      git(worktree, 'commit', '-qm', 'add root alias symlink', '--no-verify');
      const restored = path.join(root, 'restored-symlink-git-bypass');
      git(worktree, 'worktree', 'add', '--detach', restored, 'HEAD');
      const originalGitfile = await fs.readFile(
        path.join(restored, '.git'),
        'utf8',
      );
      const headCommit = git(restored, 'rev-parse', 'HEAD');
      const baseMeta: WorktreeSnapshotMeta = {
        version: WORKTREE_SNAPSHOT_SCHEMA_VERSION,
        createdAt: Date.now(),
        sessionId: 'session-symlink-git-bypass',
        slug: 'symlink-git-bypass',
        baseCommit: headCommit,
        branch: '',
        headCommit,
        dirty: { tracked: 0, untracked: 0, deleted: [] },
      };

      // 1) A crafted archive containing a regular File member at link/.git.
      // 1) link/.git に通常ファイルのエントリを含む、細工したアーカイブ。
      await fs.mkdir(snapshotDir, { recursive: true });
      const staging = path.join(root, 'staging-symlink-git-bypass');
      await fs.mkdir(path.join(staging, 'link'), { recursive: true });
      await fs.writeFile(path.join(staging, 'link', '.git'), 'pwned-gitfile\n');
      const fileTar = path.join(snapshotDir, 'crafted-link-git-file.tar.gz');
      await tar.c({ file: fileTar, cwd: staging, gzip: true }, ['link/.git']);
      await expect(
        restoreWorktreeSnapshot(fileTar, restored, baseMeta),
      ).rejects.toThrow(/protected path/);
      await expect(
        fs.readFile(path.join(restored, '.git'), 'utf8'),
      ).resolves.toBe(originalGitfile);

      // 2) A clean archive whose meta.dirty.deleted names link/.git.
      // 2) 中身は無害だが、meta.dirty.deleted に link/.git を挙げたアーカイブ。
      const emptyStaging = path.join(root, 'staging-empty-bypass');
      await fs.mkdir(emptyStaging, { recursive: true });
      const emptyTar = path.join(snapshotDir, 'crafted-link-git-delete.tar.gz');
      await tar.c({ file: emptyTar, cwd: emptyStaging, gzip: true }, ['.']);
      await expect(
        restoreWorktreeSnapshot(emptyTar, restored, {
          ...baseMeta,
          dirty: { tracked: 0, untracked: 0, deleted: ['link/.git'] },
        }),
      ).rejects.toThrow(/protected path/);
      await expect(
        fs.readFile(path.join(restored, '.git'), 'utf8'),
      ).resolves.toBe(originalGitfile);
    },
  );

  // 【補足】ルート "/" そのものを指すディレクトリエントリ（絶対パス）を含む細工したアーカイブは、
  // 展開前に 'Unsafe path in snapshot archive' で拒否する。
  it('refuses a crafted archive with an absolute root "/" directory entry before extraction', async () => {
    await fs.mkdir(snapshotDir, { recursive: true });
    const restored = path.join(root, 'restored-root-slash-entry');
    git(worktree, 'worktree', 'add', '--detach', restored, 'HEAD');
    const craftedTar = path.join(snapshotDir, 'crafted-root-slash.tar.gz');
    const payload = Buffer.concat([
      ...rawTarMember('/', '5'),
      Buffer.alloc(1024),
    ]);
    await fs.writeFile(craftedTar, gzipSync(payload));
    const headCommit = git(restored, 'rev-parse', 'HEAD');
    const baseMeta: WorktreeSnapshotMeta = {
      version: WORKTREE_SNAPSHOT_SCHEMA_VERSION,
      createdAt: Date.now(),
      sessionId: 'session-root-slash',
      slug: 'root-slash',
      baseCommit: headCommit,
      branch: '',
      headCommit,
      dirty: { tracked: 0, untracked: 0, deleted: [] },
    };

    await expect(
      restoreWorktreeSnapshot(craftedTar, restored, baseMeta),
    ).rejects.toThrow(/Unsafe path in snapshot archive/);
  });

  it.skipIf(process.platform === 'win32')(
    'refuses capture when a deleted path is not valid UTF-8',
    async (ctx) => {
      const badName = Buffer.from('bad-\xff.txt', 'latin1');
      const badPath = Buffer.concat([
        Buffer.from(`${worktree}${path.sep}`),
        badName,
      ]);
      // Some filesystems (e.g. APFS) reject non-UTF-8 names with EILSEQ before
      // the snapshot code runs; that is an unsupported fixture, not a failure
      // of the guard. Skip there, keep the rejection assertion where the
      // fixture can be created (P2 macOS).
      // 一部のファイルシステム（例: APFS）は、スナップショットのコードが動く前に UTF-8 でない名前を
      // EILSEQ で拒否する。それは対応外のフィクスチャであってガードの失敗ではない。そこではスキップし、
      // フィクスチャを作れる環境では拒否のアサーションを維持する（P2 macOS）。
      // 【補足】削除されたファイル名が UTF-8 として不正だと、メタデータ（JSON）に正確に記録できず
      // 復元で再適用できないので、buildWorktreeSnapshotMeta が 'not valid UTF-8' で拒否する。
      try {
        await fs.writeFile(badPath, 'x\n');
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'EILSEQ' || code === 'EINVAL' || code === 'ENOTSUP') {
          ctx.skip();
        }
        throw error;
      }
      git(worktree, 'add', '-A');
      git(worktree, 'commit', '-qm', 'bad name', '--no-verify');
      await fs.rm(badPath);
      await expect(
        buildWorktreeSnapshotMeta(worktree, {
          sessionId: 'session-badutf8',
          slug: 'badutf8',
          baseCommit: git(worktree, 'rev-parse', 'HEAD'),
        }),
      ).rejects.toThrow(/not valid UTF-8/);
    },
  );

  it('refuses capture when staged content differs from the worktree (N1)', async () => {
    // git add stages A, then the worktree is edited to B (status MM). The tar
    // would hold only B; the staged A lives only in the index, so the capture
    // must refuse and let the caller preserve the checkout.
    // git add で A をステージし、その後作業ツリーを B に編集する（status は MM）。tar に入るのは B だけで、
    // ステージした A はインデックスにしか存在しない。だから取得は拒否し、呼び出し側にチェックアウトを
    // 残させなければならない（取得して worktree を消すと A が失われる）。
    await fs.writeFile(path.join(worktree, 'committed.txt'), 'staged-A\n');
    git(worktree, 'add', 'committed.txt');
    await fs.writeFile(path.join(worktree, 'committed.txt'), 'worktree-B\n');
    await expect(
      buildWorktreeSnapshotMeta(worktree, {
        sessionId: 'session-mm',
        slug: 'mm',
        baseCommit: git(worktree, 'rev-parse', 'HEAD'),
      }),
    ).rejects.toThrow(/staged content differs/);
  });

  // 【補足】モノレポの入れ子の node_modules（packages/app/node_modules）も、無視された使い捨て出力として
  // アーカイブから除外される。
  it('excludes nested ignored disposable output from the archive (R2-1)', async () => {
    await fs.writeFile(path.join(worktree, '.gitignore'), 'node_modules/\n');
    git(worktree, 'add', '.gitignore');
    git(worktree, 'commit', '-qm', 'ignore', '--no-verify');
    await fs.mkdir(
      path.join(worktree, 'packages', 'app', 'node_modules', 'x'),
      { recursive: true },
    );
    await fs.writeFile(
      path.join(worktree, 'packages', 'app', 'node_modules', 'x', 'y.js'),
      '//\n',
    );
    const m = await buildWorktreeSnapshotMeta(worktree, {
      sessionId: 'session-nested',
      slug: 'nested',
      baseCommit: git(worktree, 'rev-parse', 'HEAD'),
    });
    const { snapshotPath, metaPath } = await captureWorktreeSnapshot({
      worktreePath: worktree,
      snapshotDir,
      meta: m,
    });
    const restored = await restoreOverHead(
      snapshotPath,
      metaPath,
      'restored-nested',
    );
    await expect(
      fs.access(
        path.join(restored, 'packages', 'app', 'node_modules', 'x', 'y.js'),
      ),
    ).rejects.toThrow();
  });

  // 【補足】削除一覧に `.git`、`.git/config`、マーカー、`../escape.txt` のいずれかがあれば、
  // 復元はすべて例外で拒否する（保護対象の削除・worktree 外の削除を防ぐ）。
  it('refuses restore deletion paths naming .git, the marker, or escaping the root (R2-4)', async () => {
    const m = await buildWorktreeSnapshotMeta(worktree, {
      sessionId: 'session-confine',
      slug: 'confine',
      baseCommit: git(worktree, 'rev-parse', 'HEAD'),
    });
    const { snapshotPath } = await captureWorktreeSnapshot({
      worktreePath: worktree,
      snapshotDir,
      meta: m,
    });
    const restored = path.join(root, 'restored-confine');
    git(worktree, 'worktree', 'add', '--detach', restored, 'HEAD');
    for (const bad of [
      '.git',
      '.git/config',
      WORKTREE_SESSION_FILE,
      '../escape.txt',
    ]) {
      const meta = {
        ...m,
        version: WORKTREE_SNAPSHOT_SCHEMA_VERSION,
        createdAt: Date.now(),
        dirty: { tracked: 0, untracked: 0, deleted: [bad] },
      };
      await expect(
        restoreWorktreeSnapshot(snapshotPath, restored, meta),
      ).rejects.toThrow();
    }
  });

  it('refuses a deletion that resolves outside the root via a committed symlink (R3-1)', async () => {
    // A committed symlink points outside the worktree; a deletion path under
    // it is lexically inside but resolves outside. The guard must refuse and
    // the outside file must survive (fs.rm would otherwise follow the link).
    // コミット済みのシンボリックリンクが worktree の外を指している。その下の削除パスは字面上は内側だが、
    // 解決すると外側になる。ガードは拒否しなければならず、外部のファイルは残っていなければならない
    // （そうしないと fs.rm がリンクを辿ってしまう）。
    const outside = path.join(root, 'outside');
    await fs.mkdir(outside);
    await fs.writeFile(path.join(outside, 'victim.txt'), 'PRECIOUS\n');
    await fs.symlink(outside, path.join(worktree, 'link'));
    git(worktree, 'add', 'link');
    git(worktree, 'commit', '-qm', 'symlink', '--no-verify');
    const m = await buildWorktreeSnapshotMeta(worktree, {
      sessionId: 'session-symlink',
      slug: 'symlink',
      baseCommit: git(worktree, 'rev-parse', 'HEAD'),
    });
    const { snapshotPath } = await captureWorktreeSnapshot({
      worktreePath: worktree,
      snapshotDir,
      meta: m,
    });
    const restored = path.join(root, 'restored-symlink');
    git(worktree, 'worktree', 'add', '--detach', restored, 'HEAD');
    const meta = {
      ...m,
      version: WORKTREE_SNAPSHOT_SCHEMA_VERSION,
      createdAt: Date.now(),
      dirty: { tracked: 0, untracked: 0, deleted: ['link/victim.txt'] },
    };
    await expect(
      restoreWorktreeSnapshot(snapshotPath, restored, meta),
    ).rejects.toThrow(/via symlink/);
    await expect(
      fs.readFile(path.join(outside, 'victim.txt'), 'utf8'),
    ).resolves.toBe('PRECIOUS\n');
  });

  // 【補足】`./.git/config` のように `./` を前置して保護対象の判定（文字列比較）をすり抜けようとする
  // 削除パスも、正規化した上で 'protected' として拒否する。
  it('refuses ./-prefixed protected deletion paths (F4-0)', async () => {
    const m = await buildWorktreeSnapshotMeta(worktree, {
      sessionId: 'session-dotgit',
      slug: 'dotgit',
      baseCommit: git(worktree, 'rev-parse', 'HEAD'),
    });
    const { snapshotPath } = await captureWorktreeSnapshot({
      worktreePath: worktree,
      snapshotDir,
      meta: m,
    });
    const restored = path.join(root, 'restored-dotgit');
    git(worktree, 'worktree', 'add', '--detach', restored, 'HEAD');
    for (const bad of ['./.git/config', '././.git/config', './.git']) {
      const meta = {
        ...m,
        version: WORKTREE_SNAPSHOT_SCHEMA_VERSION,
        createdAt: Date.now(),
        dirty: { tracked: 0, untracked: 0, deleted: [bad] },
      };
      await expect(
        restoreWorktreeSnapshot(snapshotPath, restored, meta),
      ).rejects.toThrow(/protected/);
    }
    // The worktree's .git link survives (no deletion detached the checkout).
    // worktree の .git リンクは残っている（どの削除もチェックアウトを git から切り離していない）。
    await expect(
      fs.access(path.join(restored, '.git')),
    ).resolves.toBeUndefined();
  });

  it('refuses capture when an index flag hides a second file version (P1)', async () => {
    // Stage a draft, set assume-unchanged, then edit again: status hides the
    // worktree column, so the tar + header cannot represent the staged draft.
    // 下書きをステージし、assume-unchanged を設定してから再び編集する: status は作業ツリー側の列を
    // 隠すので、tar とヘッダーではステージした下書きを表現できない。
    // 【補足】assume-unchanged は「このファイルは変更されていないとみなせ」という git のインデックスフラグ。
    // 変更が見えないまま取得すると作業を取りこぼすので、'index flag hides' として拒否する。
    await fs.writeFile(path.join(worktree, 'committed.txt'), 'staged-draft\n');
    git(worktree, 'add', 'committed.txt');
    git(worktree, 'update-index', '--assume-unchanged', 'committed.txt');
    await fs.writeFile(path.join(worktree, 'committed.txt'), 'later-edit\n');
    await expect(
      buildWorktreeSnapshotMeta(worktree, {
        sessionId: 'session-hiddenver',
        slug: 'hiddenver',
        baseCommit: git(worktree, 'rev-parse', 'HEAD'),
      }),
    ).rejects.toThrow(/index flag hides/);
  });

  it('refuses archive-clearing that resolves outside the root via a symlink (R4-2)', async () => {
    // link -> outside (which holds a directory x). The session replaces link
    // with a real directory containing a FILE x; the archive carries link/x as
    // a File. The conflict-clearing loop lstat follows the intermediate symlink
    // and sees outside/x as a directory — it must refuse, not rm outside/x.
    // link -> outside（中にディレクトリ x がある）。セッションは link を実ディレクトリに置き換え、その中に
    // ファイル x を作った。アーカイブは link/x を通常ファイルとして持つ。競合を片付けるループの lstat は
    // 途中のシンボリックリンク（作り直した HEAD ではまだ link はリンク）を辿り、outside/x をディレクトリと
    // 見てしまう ── そこで outside/x を rm するのではなく、拒否しなければならない。
    const outside = path.join(root, 'outside-conflict');
    await fs.mkdir(path.join(outside, 'x'), { recursive: true });
    await fs.writeFile(path.join(outside, 'x', 'inner.txt'), 'OUTSIDE\n');
    await fs.symlink(outside, path.join(worktree, 'link'));
    git(worktree, 'add', 'link');
    git(worktree, 'commit', '-qm', 'link', '--no-verify');
    await fs.rm(path.join(worktree, 'link'));
    await fs.mkdir(path.join(worktree, 'link'));
    await fs.writeFile(path.join(worktree, 'link', 'x'), 'SESSION\n');
    const m = await buildWorktreeSnapshotMeta(worktree, {
      sessionId: 'session-conflict',
      slug: 'conflict',
      baseCommit: git(worktree, 'rev-parse', 'HEAD'),
    });
    const { snapshotPath } = await captureWorktreeSnapshot({
      worktreePath: worktree,
      snapshotDir,
      meta: m,
    });
    const restored = path.join(root, 'restored-conflict');
    git(worktree, 'worktree', 'add', '--detach', restored, 'HEAD');
    const fullMeta = {
      ...m,
      version: WORKTREE_SNAPSHOT_SCHEMA_VERSION,
      createdAt: Date.now(),
    };
    await expect(
      restoreWorktreeSnapshot(snapshotPath, restored, fullMeta),
    ).rejects.toThrow(/via symlink/);
    await expect(
      fs.readFile(path.join(outside, 'x', 'inner.txt'), 'utf8'),
    ).resolves.toBe('OUTSIDE\n');
  });

  // 【補足】アーカイブとメタデータは umask（新規ファイルの既定権限を決めるマスク）にかかわらず 0600
  // （所有者だけ読み書き可）で作られる。秘密情報を含みうる作業内容を他ユーザーに読ませないため。
  it.skipIf(process.platform === 'win32')(
    'creates snapshot files owner-only regardless of umask (P2)',
    async () => {
      await fs.writeFile(path.join(worktree, 'secret.txt'), 'private\n');
      await fs.chmod(path.join(worktree, 'secret.txt'), 0o600);
      const m = await buildWorktreeSnapshotMeta(worktree, {
        sessionId: 'session-perms',
        slug: 'perms',
        baseCommit: git(worktree, 'rev-parse', 'HEAD'),
      });
      const { snapshotPath, metaPath } = await captureWorktreeSnapshot({
        worktreePath: worktree,
        snapshotDir,
        meta: m,
      });
      expect((await fs.stat(snapshotPath)).mode & 0o777).toBe(0o600);
      expect((await fs.stat(metaPath)).mode & 0o777).toBe(0o600);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'the archive is owner-only before the first byte is written (R5-1)',
    async () => {
      await fs.writeFile(path.join(worktree, 'secret.txt'), 'private\n');
      tarCreateEntryModes.length = 0;
      const m = await buildWorktreeSnapshotMeta(worktree, {
        sessionId: 'session-precreate',
        slug: 'precreate',
        baseCommit: git(worktree, 'rev-parse', 'HEAD'),
      });
      await captureWorktreeSnapshot({
        worktreePath: worktree,
        snapshotDir,
        meta: m,
      });
      // The temp archive must already exist at 0600 when tar opens it; a
      // chmod only after the write would record -1 (or a umask-derived mode)
      // here while still ending at 0600.
      // tar がファイルを開く時点で、一時アーカイブは既に 0600 で存在していなければならない。書き込み後に
      // 初めて chmod する実装だと、最終的には 0600 になっても、ここには -1（または umask 由来のモード）が
      // 記録される（ファイル冒頭の tar モックが記録している）。
      expect(tarCreateEntryModes.length).toBeGreaterThan(0);
      expect(tarCreateEntryModes.every((mode) => mode === 0o600)).toBe(true);
    },
  );

  it('archives ignored content the gate counts as work under a contents-matching rule (R6-1)', async () => {
    // `packages/app/node_modules/**` ignores the CONTENTS: the gate's
    // status --ignored=matching collapses at .../node_modules/x/ (last
    // segment 'x' is not disposable → work), while ls-files --directory
    // would collapse at .../node_modules/ (disposable → excluded). The
    // capture must use the gate's own geometry or it drops the very content
    // that made the gate say "work", and the checkout is then deleted.
    // `packages/app/node_modules/**` は「中身」を無視する。ゲート（worktreeHasWork）の
    // status --ignored=matching は .../node_modules/x/ で畳む（末尾セグメント 'x' は使い捨てではない →
    // 作業あり）が、ls-files --directory なら .../node_modules/ で畳む（使い捨て → 除外）。取得はゲートと
    // 同じ畳み方を使わなければならない。さもないと、ゲートに「作業あり」と言わせた内容そのものを取りこぼし、
    // その後チェックアウトが削除されてしまう。
    // 【補足】つまり「残す/消すの判定」と「何を保存するか」の基準を一致させることが要点。
    await fs.writeFile(
      path.join(worktree, '.gitignore'),
      'packages/app/node_modules/**\n',
    );
    git(worktree, 'add', '.gitignore');
    git(worktree, 'commit', '-qm', 'ignore contents', '--no-verify');
    await fs.mkdir(
      path.join(worktree, 'packages', 'app', 'node_modules', 'x'),
      { recursive: true },
    );
    await fs.writeFile(
      path.join(worktree, 'packages', 'app', 'node_modules', 'x', 'y.js'),
      '// work\n',
    );
    await expect(worktreeHasWork(worktree)).resolves.toBe(true);
    const m = await buildWorktreeSnapshotMeta(worktree, {
      sessionId: 'session-r61',
      slug: 'r61',
      baseCommit: git(worktree, 'rev-parse', 'HEAD'),
    });
    const { snapshotPath, metaPath } = await captureWorktreeSnapshot({
      worktreePath: worktree,
      snapshotDir,
      meta: m,
    });
    const restored = await restoreOverHead(
      snapshotPath,
      metaPath,
      'restored-r61',
    );
    await expect(
      fs.readFile(
        path.join(restored, 'packages', 'app', 'node_modules', 'x', 'y.js'),
        'utf8',
      ),
    ).resolves.toBe('// work\n');
  });

  it('refuses case-variant protected deletion paths (round-6 containment)', async () => {
    // On APFS/NTFS '.GIT/config' aliases '.git/config'; the reader and the
    // restore confine must refuse it case-insensitively so a restore cannot
    // remove the git link through a case variant.
    // APFS/NTFS では '.GIT/config' は '.git/config' の別名になる。読み取り側と復元時の閉じ込め検査は、
    // 大文字小文字を区別せずにこれを拒否しなければならない。さもないと、大文字小文字違いの名前を通じて
    // 復元が git リンクを削除できてしまう。
    const m = await buildWorktreeSnapshotMeta(worktree, {
      sessionId: 'session-case',
      slug: 'case',
      baseCommit: git(worktree, 'rev-parse', 'HEAD'),
    });
    const { snapshotPath, metaPath } = await captureWorktreeSnapshot({
      worktreePath: worktree,
      snapshotDir,
      meta: m,
    });
    const full = {
      ...m,
      version: WORKTREE_SNAPSHOT_SCHEMA_VERSION,
      createdAt: Date.now(),
      dirty: { tracked: 0, untracked: 0, deleted: ['.GIT/config'] },
    };
    await fs.writeFile(metaPath, `${JSON.stringify(full, null, 2)}\n`);
    await expect(readWorktreeSnapshotMeta(metaPath)).rejects.toThrow();
    const restored = path.join(root, 'restored-case');
    git(worktree, 'worktree', 'add', '--detach', restored, 'HEAD');
    await expect(
      restoreWorktreeSnapshot(snapshotPath, restored, full),
    ).rejects.toThrow(/protected/);
  });

  it('never records a protected rename source in the header (round-6 witness)', async () => {
    // A tracked marker renamed away: the source is a deletion, but recording
    // it would make the reader refuse the whole header (protected path).
    // 追跡されていたマーカーを別名にリネームした場合: 元の名前は削除にあたるが、それを記録すると
    // 読み取り側がヘッダー全体を拒否してしまう（保護パスのため）。だから書き込み側は記録しない。
    await fs.writeFile(path.join(worktree, WORKTREE_SESSION_FILE), 'marker\n');
    git(worktree, 'add', WORKTREE_SESSION_FILE);
    git(worktree, 'commit', '-qm', 'track marker', '--no-verify');
    git(worktree, 'mv', WORKTREE_SESSION_FILE, 'renamed-marker');
    const m = await buildWorktreeSnapshotMeta(worktree, {
      sessionId: 'session-rensrc',
      slug: 'rensrc',
      baseCommit: git(worktree, 'rev-parse', 'HEAD'),
    });
    expect(m.dirty.deleted).not.toContain(WORKTREE_SESSION_FILE);
    const { metaPath } = await captureWorktreeSnapshot({
      worktreePath: worktree,
      snapshotDir,
      meta: m,
    });
    await expect(readWorktreeSnapshotMeta(metaPath)).resolves.toBeTruthy();
  });

  it('never records a protected case-variant deletion in the header (round-7)', async () => {
    // A tracked case-variant of the marker, deleted: the reader refuses
    // protected deletions case-insensitively, so the writer must apply the
    // same policy or it produces a header its own reader rejects.
    // 追跡されていたマーカーの大文字小文字違い（.QWEN-SESSION）を削除した場合: 読み取り側は保護パスの
    // 削除を大文字小文字を区別せずに拒否するので、書き込み側も同じ方針を適用しなければならない。
    // さもないと、自分の読み取り側が拒否するヘッダーを作ってしまう。
    await fs.writeFile(
      path.join(worktree, '.QWEN-SESSION'),
      'tracked-marker\n',
    );
    git(worktree, 'add', '.QWEN-SESSION');
    git(worktree, 'commit', '-qm', 'track marker variant', '--no-verify');
    await fs.rm(path.join(worktree, '.QWEN-SESSION'));
    const m = await buildWorktreeSnapshotMeta(worktree, {
      sessionId: 'session-variant',
      slug: 'variant',
      baseCommit: git(worktree, 'rev-parse', 'HEAD'),
    });
    expect(m.dirty.deleted).not.toContain('.QWEN-SESSION');
    const { metaPath } = await captureWorktreeSnapshot({
      worktreePath: worktree,
      snapshotDir,
      meta: m,
    });
    await expect(readWorktreeSnapshotMeta(metaPath)).resolves.toBeTruthy();
  });

  // 【補足】インデックスフラグ（assume-unchanged / skip-worktree）を調べる `git ls-files -v` は、
  // 大きなリポジトリでは出力が既定の上限（10 MiB）を超えうるので、64 MiB の出力バッファを渡していること。
  // 上限を超えると子プロセスの出力が切り捨てられ、検査が失敗する。
  it('gives the hidden-index ls-files probe a 64 MiB capture buffer (R8-8)', async () => {
    lsFilesProbeBuffers.length = 0;
    await buildWorktreeSnapshotMeta(worktree, {
      sessionId: 'session-buffer',
      slug: 'buffer',
      baseCommit: git(worktree, 'rev-parse', 'HEAD'),
    });
    expect(lsFilesProbeBuffers).toEqual([64 * 1024 * 1024]);
  });

  // 【補足】sparse-checkout（リポジトリの一部のディレクトリだけをチェックアウトする機能）で、
  // チェックアウト範囲外（skip-worktree）の one/note にステージ済みの編集がある場合、その内容は
  // ディスク上に無く tar に入らないので、取得を拒否する。対照として、何もステージしていない
  // sparse worktree は取得できる（回収対象のまま）。
  it('refuses a staged edit hidden on a skip-worktree path (P1 sparse cone)', async () => {
    await fs.mkdir(path.join(worktree, 'one'));
    await fs.mkdir(path.join(worktree, 'two'));
    await fs.writeFile(path.join(worktree, 'one', 'note'), 'original\n');
    await fs.writeFile(path.join(worktree, 'two', 'b.txt'), 'two\n');
    git(worktree, 'add', '.');
    git(worktree, 'commit', '-qm', 'span', '--no-verify');
    await fs.writeFile(path.join(worktree, 'one', 'note'), 'staged design\n');
    git(worktree, 'add', 'one/note');
    git(worktree, 'sparse-checkout', 'init', '--cone');
    git(worktree, 'sparse-checkout', 'set', 'two');
    // The sparse worktree never materialized the edit: Y=' ' cannot prove
    // the index matches the disk, so the capture must refuse (P1).
    // sparse worktree はその編集を一度もディスクに展開していない: 作業ツリー側の列 Y=' ' は
    // インデックスとディスクが一致する証明にならないので、取得は拒否しなければならない（P1）。
    expect(git(worktree, 'status', '--porcelain')).toContain('M  one/note');
    await expect(
      buildWorktreeSnapshotMeta(worktree, {
        sessionId: 'session-sparse',
        slug: 'sparse',
        baseCommit: git(worktree, 'rev-parse', 'HEAD'),
      }),
    ).rejects.toThrow(/skip-worktree/);
    // A clean sparse worktree with nothing staged stays collectible.
    // 何もステージされていないクリーンな sparse worktree は、引き続き回収できる。
    git(worktree, 'reset', '--hard', 'HEAD');
    git(worktree, 'clean', '-fdx');
    await captureWorktreeSnapshot({
      worktreePath: worktree,
      snapshotDir,
      meta: {
        sessionId: 'session-sparse-clean',
        slug: 'sparse-clean',
        baseCommit: git(worktree, 'rev-parse', 'HEAD'),
        headCommit: git(worktree, 'rev-parse', 'HEAD'),
        branch: 'main',
        dirty: { tracked: 0, untracked: 0, deleted: [] },
      },
    });
  });

  // 【補足】上と同様に、範囲外へのステージ済みの「追加」（`git add --sparse` 後に reapply で
  // ディスクから消えたファイル）も拒否する。
  it('refuses a staged addition hidden on a skip-worktree path (R8-3)', async () => {
    await fs.mkdir(path.join(worktree, 'two'));
    await fs.writeFile(path.join(worktree, 'two', 'b.txt'), 'two\n');
    git(worktree, 'add', '.');
    git(worktree, 'commit', '-qm', 'span', '--no-verify');
    git(worktree, 'sparse-checkout', 'init', '--cone');
    git(worktree, 'sparse-checkout', 'set', 'two');
    await fs.mkdir(path.join(worktree, 'one'));
    await fs.writeFile(path.join(worktree, 'one', 'new.txt'), 'outside cone\n');
    git(worktree, 'add', '--sparse', 'one/new.txt');
    git(worktree, 'sparse-checkout', 'reapply');
    expect(git(worktree, 'status', '--porcelain')).toContain('A  one/new.txt');
    await expect(
      buildWorktreeSnapshotMeta(worktree, {
        sessionId: 'session-sparse-add',
        slug: 'sparse-add',
        baseCommit: git(worktree, 'rev-parse', 'HEAD'),
      }),
    ).rejects.toThrow(/skip-worktree/);
    // Removing the staged addition must preserve the clean-sparse carve-out:
    // the same skip-worktree set is not itself a reason to refuse collection.
    // ステージした追加を取り除けば、クリーンな sparse の例外扱いは保たれなければならない:
    // skip-worktree の集合があること自体は、回収を拒否する理由にならない。
    git(worktree, 'reset', '--hard', 'HEAD');
    await expect(
      buildWorktreeSnapshotMeta(worktree, {
        sessionId: 'session-sparse-add-clean',
        slug: 'sparse-add-clean',
        baseCommit: git(worktree, 'rev-parse', 'HEAD'),
      }),
    ).resolves.toMatchObject({ dirty: { tracked: 0, untracked: 0 } });
  });

  // 【補足】絶対パスや `../` を含むリンク先を持つシンボリックリンクも、リンク先の文字列をそのまま
  // 保って復元する（node-tar の既定のサニタイズで書き換えられたり、拒否されたりしないこと）。
  // リンクを作るだけでリンク先へ書き込むわけではないので、安全上の問題はない。
  it.skipIf(process.platform === 'win32')(
    'preserves absolute and parent-relative symlink targets on restore (R8-5)',
    async () => {
      const absoluteTarget = path.join(root, 'absolute-target');
      await fs.writeFile(absoluteTarget, 'outside\n');
      await fs.symlink(absoluteTarget, path.join(worktree, 'absolute-link'));
      await fs.symlink(
        '../relative-target',
        path.join(worktree, 'parent-link'),
      );
      const { snapshotPath, metaPath } = await captureWorktreeSnapshot({
        worktreePath: worktree,
        snapshotDir,
        meta: {
          ...meta(),
          dirty: { tracked: 0, untracked: 2, deleted: [] },
        },
      });
      const restored = await restoreOverHead(
        snapshotPath,
        metaPath,
        'restored-link-targets',
      );
      for (const [name, target] of [
        ['absolute-link', absoluteTarget],
        ['parent-link', '../relative-target'],
      ] as const) {
        const link = path.join(restored, name);
        expect((await fs.lstat(link)).isSymbolicLink()).toBe(true);
        expect(await fs.readlink(link)).toBe(target);
      }
    },
  );

  // 【補足】未追跡の `.GIT` ファイル（大文字小文字違いで `.git` と衝突しうる保護パス）があると、取得を
  // 拒否する。復元先が大文字小文字を区別しない FS だと `.git` を上書きしかねないため。ユーザーの
  // ファイル自体は変更しない。大文字小文字を区別しない Windows/macOS では作れないのでスキップ。
  it.skipIf(process.platform === 'win32' || process.platform === 'darwin')(
    'refuses to archive a case-variant protected path (R8-7)',
    async () => {
      await fs.writeFile(path.join(worktree, '.GIT'), 'real user content\n');
      await expect(
        captureWorktreeSnapshot({
          worktreePath: worktree,
          snapshotDir,
          meta: {
            ...meta(),
            dirty: { tracked: 0, untracked: 1, deleted: [] },
          },
        }),
      ).rejects.toThrow(/case-variant protected path/);
      await expect(
        fs.readFile(path.join(worktree, '.GIT'), 'utf8'),
      ).resolves.toBe('real user content\n');
    },
  );

  // 【補足】同じセッション ID で 2 回取得しても、ファイル名に取得ごとの一意な接尾辞が付くので、
  // 先のアーカイブが上書きされず 2 組とも残り、それぞれ復元できること。
  // 15ms の待機は【推測】ファイル名に含まれる時刻を確実に変えるため。
  it('keeps both archives when a session UUID is reused (P1 collision)', async () => {
    await fs.writeFile(path.join(worktree, 'first.txt'), 'first\n');
    const m1 = await buildWorktreeSnapshotMeta(worktree, {
      sessionId: 'session-reused',
      slug: 'reused',
      baseCommit: git(worktree, 'rev-parse', 'HEAD'),
    });
    await captureWorktreeSnapshot({
      worktreePath: worktree,
      snapshotDir,
      meta: m1,
    });
    await new Promise((resolve) => setTimeout(resolve, 15));
    await fs.writeFile(path.join(worktree, 'second.txt'), 'second\n');
    const m2 = await buildWorktreeSnapshotMeta(worktree, {
      sessionId: 'session-reused',
      slug: 'reused',
      baseCommit: git(worktree, 'rev-parse', 'HEAD'),
    });
    await captureWorktreeSnapshot({
      worktreePath: worktree,
      snapshotDir,
      meta: m2,
    });
    const archives = (await fs.readdir(snapshotDir)).filter(
      (n) => n.startsWith('session-reused.') && n.endsWith('.tar.gz'),
    );
    // Never overwrite an earlier archive pair of the same sessionId.
    // 同じ sessionId の以前のアーカイブ組を決して上書きしない。
    expect(archives.length).toBe(2);
    const firstContents: string[] = [];
    for (const name of archives) {
      const restored = await restoreOverHead(
        path.join(snapshotDir, name),
        path.join(snapshotDir, name.replace(/\.tar\.gz$/, '.json')),
        name.replace(/\.tar\.gz$/, ''),
      );
      firstContents.push(...(await fs.readdir(restored)));
    }
    expect(firstContents).toContain('first.txt');
    expect(firstContents).toContain('second.txt');
  });

  // 【補足】`git status --porcelain -z` の出力解析を悪用する攻撃の検証。ファイル名 `!! node_modules`
  // （無視エントリの行と同じ見た目）のディレクトリから作業ツリー側でリネームすると、出力は
  // ` R renamed.txt\0!! node_modules/source.txt\0` になる。2 つ目の NUL 区切りは「リネーム元」だが、
  // パーサーがこれを独立した行と誤読すると「`!! node_modules` ＝ 無視された使い捨て出力」とみなし、
  // 本物の node_modules/source.txt の編集までアーカイブから除外してしまう。
  // 復元後に両方の内容（edited / rename-me）が戻ることで、誤読していないことを確認する。
  it('does not let a Y=R bare source inject disposable exclusions (audit capture)', async () => {
    await fs.mkdir(path.join(worktree, '!! node_modules'));
    await fs.mkdir(path.join(worktree, 'node_modules'));
    await fs.writeFile(
      path.join(worktree, '!! node_modules', 'source.txt'),
      'rename-me\n',
    );
    await fs.writeFile(
      path.join(worktree, 'node_modules', 'source.txt'),
      'base\n',
    );
    git(
      worktree,
      'add',
      '--',
      '!! node_modules/source.txt',
      'node_modules/source.txt',
    );
    git(worktree, 'commit', '-qm', 'rename sources', '--no-verify');
    await fs.writeFile(
      path.join(worktree, 'node_modules', 'source.txt'),
      'edited\n',
    );
    await fs.rename(
      path.join(worktree, '!! node_modules', 'source.txt'),
      path.join(worktree, 'renamed.txt'),
    );
    git(worktree, 'add', '-N', 'renamed.txt');
    expect(
      execFileSync('git', ['status', '--porcelain', '-z'], {
        cwd: worktree,
        encoding: 'utf8',
        env: gitEnv,
      }),
    ).toContain(' R renamed.txt\0!! node_modules/source.txt\0');
    const snapshotMeta = await buildWorktreeSnapshotMeta(worktree, {
      sessionId: 'session-source-injection',
      slug: 'source-injection',
      baseCommit: git(worktree, 'rev-parse', 'HEAD'),
    });
    const { snapshotPath, metaPath } = await captureWorktreeSnapshot({
      worktreePath: worktree,
      snapshotDir,
      meta: snapshotMeta,
    });
    const restored = await restoreOverHead(
      snapshotPath,
      metaPath,
      'restored-source-injection',
    );
    await expect(
      fs.readFile(path.join(restored, 'node_modules', 'source.txt'), 'utf8'),
    ).resolves.toBe('edited\n');
    await expect(
      fs.readFile(path.join(restored, 'renamed.txt'), 'utf8'),
    ).resolves.toBe('rename-me\n');
  });

  it('records a worktree-side rename source so restore does not resurrect it', async () => {
    // `mv` + `git add -N` yields Y='R' with a source record, not X='R': the
    // parser must consume both forms or the old name is resurrected (P1).
    // `mv` + `git add -N` は X='R'（インデックス側のリネーム）ではなく、リネーム元の記録付きの
    // Y='R'（作業ツリー側のリネーム）になる: パーサーは両方の形を処理しなければならず、さもないと
    // 古い名前が復活してしまう（P1）。
    // 【補足】`git add -N`（intent-to-add）は「中身は追加せず、追跡予定であることだけ登録する」操作。
    await fs.rename(
      path.join(worktree, 'committed.txt'),
      path.join(worktree, 'renamed.txt'),
    );
    git(worktree, 'add', '-N', 'renamed.txt');
    // Pin the worktree-side R/C arm itself; a plain D plus ?? pair would
    // exercise the ordinary deletion path instead (round-8 deferred witness).
    // 作業ツリー側の R/C（リネーム/コピー）の分岐そのものを固定する。単なる D と ?? の組だと、
    // 代わりに通常の削除の経路を通ってしまう（round-8 で後回しにした検証）。
    expect(
      execFileSync('git', ['status', '--porcelain', '-z'], {
        cwd: worktree,
        encoding: 'utf8',
        env: gitEnv,
      }),
    ).toContain(' R renamed.txt\0committed.txt\0');
    const m = await buildWorktreeSnapshotMeta(worktree, {
      sessionId: 'session-rename-wt',
      slug: 'rename-wt',
      baseCommit: git(worktree, 'rev-parse', 'HEAD'),
    });
    expect(m.dirty.deleted).toContain('committed.txt');
    const { snapshotPath, metaPath } = await captureWorktreeSnapshot({
      worktreePath: worktree,
      snapshotDir,
      meta: m,
    });
    const restored = await restoreOverHead(
      snapshotPath,
      metaPath,
      'restored-rename-wt',
    );
    expect(await fs.readdir(restored)).toContain('renamed.txt');
    expect(await fs.readdir(restored)).not.toContain('committed.txt');
  });

  it('refuses capture when the worktree .git is gone (F4 direct)', async () => {
    // Without its own .git, git's upward discovery would answer about the
    // enclosing repository; the capture must refuse rather than archive a
    // tree it cannot describe (the reaper then preserves the checkout).
    // Build the enclosing repository so the guard is witnessed against the
    // actual discovery hazard, not a bare directory.
    // 自分の .git が無いと、git は上位ディレクトリへ遡って外側のリポジトリについて答えてしまう。取得は、
    // 記述できないツリーをアーカイブするのではなく拒否しなければならない（そうすれば回収処理は
    // チェックアウトを残す）。外側のリポジトリを実際に作り、ただのディレクトリではなく本物の
    // 「遡って見つけてしまう」危険に対してガードが働くことを確認する。
    git(root, 'init', '-q', '-b', 'main');
    git(root, 'config', 'user.email', 't@e.com');
    git(root, 'config', 'user.name', 't');
    git(root, 'commit', '-qm', 'enclosing', '--allow-empty', '--no-verify');
    await fs.rm(path.join(worktree, '.git'), { recursive: true, force: true });
    await expect(
      captureWorktreeSnapshot({
        worktreePath: worktree,
        snapshotDir,
        meta: {
          sessionId: 'session-nogit',
          slug: 'nogit',
          baseCommit: 'a'.repeat(40),
          headCommit: 'a'.repeat(40),
          branch: '',
          dirty: { tracked: 0, untracked: 0, deleted: [] },
        },
      }),
    ).rejects.toThrow();
  });

  it('records the branch actually checked out at capture (P2)', async () => {
    // A session created detached may `git switch -c` later; the header must
    // record the real branch even though the sidecar still says detached ('').
    // detached で作られたセッションが後で `git switch -c` するかもしれない。サイドカーがまだ detached（''）
    // と言っていても、ヘッダーには実際のブランチを記録しなければならない。
    git(worktree, 'switch', '-c', 'real-branch');
    const m = await buildWorktreeSnapshotMeta(worktree, {
      sessionId: 'session-branch',
      slug: 'branch',
      baseCommit: git(worktree, 'rev-parse', 'HEAD'),
    });
    expect(m.branch).toBe('real-branch');
  });

  // F3: the exclusion must match the gate's ignored-only geometry — a
  // tracked or non-ignored file under a regenerable directory name is work
  // and must be archived, not silently dropped.
  // F3: 除外はゲートの「無視されたものだけ」という形に一致しなければならない ── 再生成可能な
  // ディレクトリ名（dist など）の下にあっても、追跡済みまたは無視されていないファイルは作業であり、
  // 黙って捨てずにアーカイブしなければならない。
  it('archives a tracked edit under dist/ instead of dropping it', async () => {
    await fs.mkdir(path.join(worktree, 'dist'));
    await fs.writeFile(path.join(worktree, 'dist', 'tracked.js'), 'base\n');
    git(worktree, 'add', 'dist/tracked.js');
    git(worktree, 'commit', '-qm', 'track dist', '--no-verify');
    await fs.writeFile(path.join(worktree, 'dist', 'tracked.js'), 'edited\n');
    const m = await buildWorktreeSnapshotMeta(worktree, {
      sessionId: 'session-dist',
      slug: 'dist',
      baseCommit: git(worktree, 'rev-parse', 'HEAD'),
    });
    const { snapshotPath, metaPath } = await captureWorktreeSnapshot({
      worktreePath: worktree,
      snapshotDir,
      meta: m,
    });
    const restored = await restoreOverHead(
      snapshotPath,
      metaPath,
      'restored-dist',
    );
    await expect(
      fs.readFile(path.join(restored, 'dist', 'tracked.js'), 'utf8'),
    ).resolves.toBe('edited\n');
  });

  it('archives a non-ignored untracked file under dist/', async () => {
    await fs.mkdir(path.join(worktree, 'dist'));
    await fs.writeFile(path.join(worktree, 'dist', 'work.js'), 'mine\n');
    const m = await buildWorktreeSnapshotMeta(worktree, {
      sessionId: 'session-dist-untracked',
      slug: 'dist-untracked',
      baseCommit: git(worktree, 'rev-parse', 'HEAD'),
    });
    const { snapshotPath, metaPath } = await captureWorktreeSnapshot({
      worktreePath: worktree,
      snapshotDir,
      meta: m,
    });
    const restored = await restoreOverHead(
      snapshotPath,
      metaPath,
      'restored-dist-untracked',
    );
    await expect(
      fs.readFile(path.join(restored, 'dist', 'work.js'), 'utf8'),
    ).resolves.toBe('mine\n');
  });

  // 【補足】無視されていても使い捨てでないもの（*.secret の秘密ファイル）はアーカイブし、無視された
  // 使い捨て出力（node_modules）だけを除外する。「無視＝捨ててよい」ではない点が重要。
  it('archives ignored non-disposable work but excludes ignored disposable output', async () => {
    await fs.writeFile(
      path.join(worktree, '.gitignore'),
      'node_modules/\n*.secret\n',
    );
    await fs.mkdir(path.join(worktree, 'node_modules'), { recursive: true });
    await fs.writeFile(
      path.join(worktree, 'node_modules', 'dep.js'),
      'regenerable\n',
    );
    await fs.writeFile(path.join(worktree, 'token.secret'), 'keep-me\n');
    const m = await buildWorktreeSnapshotMeta(worktree, {
      sessionId: 'session-ignored',
      slug: 'ignored',
      baseCommit: git(worktree, 'rev-parse', 'HEAD'),
    });
    const { snapshotPath, metaPath } = await captureWorktreeSnapshot({
      worktreePath: worktree,
      snapshotDir,
      meta: m,
    });
    const restored = await restoreOverHead(
      snapshotPath,
      metaPath,
      'restored-ignored',
    );
    await expect(
      fs.readFile(path.join(restored, 'token.secret'), 'utf8'),
    ).resolves.toBe('keep-me\n');
    await expect(
      fs.access(path.join(restored, 'node_modules', 'dep.js')),
    ).rejects.toThrow();
  });

  // F4: a worktree whose own .git is gone must reject capture. An enclosing
  // repository is present so that, without the .git pin, git would discover
  // it and capture would proceed about the wrong repo — the refusal must come
  // from the pin itself, not from git simply failing to find any repository.
  // F4: 自分の .git を失った worktree は取得を拒否しなければならない。外側のリポジトリを置いてあるので、
  // .git の固定（pin）が無ければ git はそれを見つけ、誤ったリポジトリについて取得が進んでしまう ──
  // 拒否は、git がリポジトリを見つけられずに単に失敗したことではなく、固定そのものから来なければならない。
  it('rejects capture and meta build when the worktree .git is missing', async () => {
    git(root, 'init', '-q', '-b', 'main');
    git(root, 'config', 'user.email', 't@e.com');
    git(root, 'config', 'user.name', 't');
    await fs.writeFile(path.join(root, 'enclosing.txt'), 'outer\n');
    git(root, 'add', 'enclosing.txt');
    git(root, 'commit', '-qm', 'outer', '--no-verify');
    await fs.writeFile(path.join(worktree, 'work.txt'), 'mine\n');
    await fs.rm(path.join(worktree, '.git'), { recursive: true, force: true });
    await expect(
      buildWorktreeSnapshotMeta(worktree, {
        sessionId: 'session-nogit',
        slug: 'nogit',
        baseCommit: 'x',
      }),
    ).rejects.toThrow();
    await expect(
      captureWorktreeSnapshot({
        worktreePath: worktree,
        snapshotDir,
        meta: {
          sessionId: 'session-snap',
          slug: 'snap',
          baseCommit: 'x',
          headCommit: 'x',
          branch: 'main',
          dirty: { tracked: 0, untracked: 0, deleted: [] },
        },
      }),
    ).rejects.toThrow();
    await expect(fs.readdir(snapshotDir)).rejects.toThrow();
  });

  // F5: the meta builder must not execute a repository-configured fsmonitor
  // hook (NO_EXEC_CONFIG hardening), unlike a plain `git status`.
  // F5: メタデータ作成処理は、普通の `git status` と違い、リポジトリに設定された fsmonitor フックを
  // 実行してはいけない（NO_EXEC_CONFIG による堅牢化）。
  // 【補足】core.fsmonitor はリポジトリの .git/config に書ける任意コマンドで、git status 時に実行される。
  // 細工されたリポジトリでデーモンが任意コード実行されるのを防ぐ。canary（PWNED ファイル）が作られない
  // ことで確認し、対照として通常の git status ではフックが実行されることも先に確かめている。
  it('does not execute a core.fsmonitor hook when building meta', async () => {
    const canary = path.join(root, 'PWNED');
    const helper = path.join(root, 'plant.sh');
    await fs.writeFile(helper, `#!/bin/sh\ntouch '${canary}'\nexit 1\n`);
    await fs.chmod(helper, 0o755);
    git(worktree, 'config', 'core.fsmonitor', helper);
    // Positive control: a plain status refreshes the index and runs the hook.
    // 陽性対照: 普通の status はインデックスを更新し、フックを実行する。
    git(worktree, 'status');
    await expect(fs.access(canary)).resolves.toBeUndefined();
    await fs.rm(canary, { force: true });

    await buildWorktreeSnapshotMeta(worktree, {
      sessionId: 'session-fsmonitor',
      slug: 'fsmonitor',
      baseCommit: git(worktree, 'rev-parse', 'HEAD'),
    });
    await expect(fs.access(canary)).rejects.toThrow();
  });

  // 【補足】アーカイブに `<マーカー名>/evil.txt`（マーカーのパスをディレクトリとして使うエントリ）が
  // あれば 'protected' で拒否し、マーカーのパスに何も作らない。
  it('refuses an archive member nested under the protected session marker path', async () => {
    const stage = path.join(root, 'marker-subdir-stage');
    await fs.mkdir(path.join(stage, WORKTREE_SESSION_FILE), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(stage, WORKTREE_SESSION_FILE, 'evil.txt'),
      'nope\n',
    );
    await fs.mkdir(snapshotDir, { recursive: true });
    const archivePath = path.join(snapshotDir, 'marker-subdir.tar.gz');
    await tar.create({ gzip: true, cwd: stage, file: archivePath }, [
      `${WORKTREE_SESSION_FILE}/evil.txt`,
    ]);
    const meta: WorktreeSnapshotMeta = {
      version: 1,
      createdAt: Date.now(),
      sessionId: 'session-marker-subdir',
      slug: 'marker-subdir',
      baseCommit: git(worktree, 'rev-parse', 'HEAD'),
      headCommit: git(worktree, 'rev-parse', 'HEAD'),
      branch: '',
      dirty: { tracked: 0, untracked: 1, deleted: [] },
    };

    await expect(
      restoreWorktreeSnapshot(archivePath, worktree, meta),
    ).rejects.toThrow(/protected/i);
    await expect(
      fs.lstat(path.join(worktree, WORKTREE_SESSION_FILE)),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // 【補足】tar のハードリンク（Link）エントリが、コミット済みの相対シンボリックリンク
  // （a/b/c/rel → ../../.. や sub/self → .）や、アーカイブに含まれないファイルを指す場合は拒否する。
  // ハードリンク経由でシンボリックリンクを複製し、その下にファイルを書いて worktree 外へ脱出する攻撃を防ぐ。
  it('refuses tar Link entries targeting committed relative symlinks or non-archived files', async () => {
    await fs.mkdir(path.join(worktree, 'a', 'b', 'c'), { recursive: true });
    await fs.symlink('../../..', path.join(worktree, 'a', 'b', 'c', 'rel'));
    await fs.mkdir(path.join(worktree, 'sub'), { recursive: true });
    await fs.symlink('.', path.join(worktree, 'sub', 'self'));
    git(worktree, 'add', 'a/b/c/rel', 'sub/self');
    git(worktree, 'commit', '-qm', 'add relative symlinks', '--no-verify');

    const head = git(worktree, 'rev-parse', 'HEAD');
    const meta: WorktreeSnapshotMeta = {
      version: WORKTREE_SNAPSHOT_SCHEMA_VERSION,
      createdAt: Date.now(),
      sessionId: 'session-hardlink-symlink-escape',
      slug: 'hardlink-symlink-escape',
      baseCommit: head,
      headCommit: head,
      branch: '',
      dirty: { tracked: 0, untracked: 2, deleted: [] },
    };

    const escapeTar = path.join(root, 'hardlink-escape-rel.tar');
    await fs.writeFile(
      escapeTar,
      Buffer.concat([
        ...rawTarMember('escape', '1', 'a/b/c/rel'),
        ...rawTarMember('escape/pwned.txt', '0', '', Buffer.from('OWNED\n')),
        Buffer.alloc(1024),
      ]),
    );
    await expect(
      restoreWorktreeSnapshot(escapeTar, worktree, meta),
    ).rejects.toThrow(/not an archived regular file/i);
    await expect(
      fs.lstat(path.join(path.dirname(worktree), 'pwned.txt')),
    ).rejects.toMatchObject({ code: 'ENOENT' });

    // 【補足】2 つ目の攻撃: sub/self（→ '.'、worktree ルート自身）へのハードリンク escape を作り、
    // escape/<マーカー名> を書いてルートのマーカーを乗っ取ろうとする。これも拒否され、マーカーは
    // 作られず、`.git` もディレクトリのまま残る。
    const gitOverwriteTar = path.join(root, 'hardlink-overwrite-git.tar');
    await fs.writeFile(
      gitOverwriteTar,
      Buffer.concat([
        ...rawTarMember('escape', '1', 'sub/self'),
        ...rawTarMember(
          `escape/${WORKTREE_SESSION_FILE}`,
          '0',
          '',
          Buffer.from('hijacked-session\n'),
        ),
        Buffer.alloc(1024),
      ]),
    );
    await expect(
      restoreWorktreeSnapshot(gitOverwriteTar, worktree, meta),
    ).rejects.toThrow(/not an archived regular file/i);
    await expect(
      fs.lstat(path.join(worktree, WORKTREE_SESSION_FILE)),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await fs.lstat(path.join(worktree, '.git'))).isDirectory()).toBe(
      true,
    );
  });

  // 【補足】`sub/./file.txt` のように途中に `.` を含むエントリは、`sub/file.txt` と同じ場所を別名で
  // 指せてしまい（同じパスへの 2 回目の書き込みで検証をすり抜けうる）、'Unsafe path' として拒否する。
  it('refuses archive members containing internal dot segments', async () => {
    const head = git(worktree, 'rev-parse', 'HEAD');
    const meta: WorktreeSnapshotMeta = {
      version: WORKTREE_SNAPSHOT_SCHEMA_VERSION,
      createdAt: Date.now(),
      sessionId: 'session-dot-segment',
      slug: 'dot-segment',
      baseCommit: head,
      headCommit: head,
      branch: '',
      dirty: { tracked: 0, untracked: 1, deleted: [] },
    };
    const dotTar = path.join(root, 'internal-dot.tar');
    await fs.writeFile(
      dotTar,
      Buffer.concat([
        ...rawTarMember('sub/file.txt', '0', '', Buffer.from('first\n')),
        ...rawTarMember('sub/./file.txt', '0', '', Buffer.from('second\n')),
        Buffer.alloc(1024),
      ]),
    );
    await expect(
      restoreWorktreeSnapshot(dotTar, worktree, meta),
    ).rejects.toThrow(/Unsafe path/i);
  });

  // 【補足】baseCommit が空文字などの不正なコミット ID なら、メタデータ作成も取得も拒否し、
  // スナップショット保存先ディレクトリすら作らない（後で復元できないスナップショットを残さない）。
  it('rejects invalid or empty baseCommit before writing any snapshot files', async () => {
    await expect(
      buildWorktreeSnapshotMeta(worktree, {
        sessionId: 'session-empty-base',
        slug: 'empty-base',
        baseCommit: '',
      }),
    ).rejects.toThrow(/invalid baseCommit/i);

    const head = git(worktree, 'rev-parse', 'HEAD');
    const emptySnapDir = path.join(root, 'empty-commit-snaps');
    await expect(
      captureWorktreeSnapshot({
        worktreePath: worktree,
        snapshotDir: emptySnapDir,
        meta: {
          sessionId: 'session-empty-base',
          slug: 'empty-base',
          baseCommit: '',
          headCommit: head,
          branch: '',
          dirty: { tracked: 0, untracked: 0, deleted: [] },
        },
      }),
    ).rejects.toThrow(/invalid commit id/i);
    await expect(fs.lstat(emptySnapDir)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });
});
