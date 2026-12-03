/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: loop-task-file.ts の readLoopTaskFile()（`/loop` の各ティックで
// `.qwen/loop.md` を読み、内容をモデルへのプロンプトとして返す関数）のテスト。
// loop.md の内容はそのままモデルに渡るため、テストの大半はセキュリティ上の防御の検証になっている:
// - 探索順（プロジェクト → ホーム）と、信頼されていないフォルダーではプロジェクト側を読まないこと
// - シンボリックリンク／ハードリンクで .env や SSH 鍵などの機密を読ませる攻撃（exfiltration）の拒否
// - FIFO などの特殊ファイルで fs.open がブロックしてティックが固まらないこと
// - 25KB 上限で巨大ファイルを全読みせず、UTF-8 の文字境界で安全に切り詰めること
// テストは OS の一時ディレクトリに実ファイルを作って本物の fs で動かし、異常系だけ fs をモックする。
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LOOP_TASK_FILE_MAX_BYTES as CAP,
  readLoopTaskFile,
  type LoopTaskFileResult,
  type LoopTaskFileSource,
  type ReadLoopTaskFileOptions,
} from './loop-task-file.js';

// Only open is controllable (the bounded reader's injection point: fs.open +
// filehandle.read); it and every other fs call default to the real impl.
// 制御可能にするのは open だけ（上限付き読み込み処理の差し込み口: fs.open + filehandle.read）。
// open もそれ以外の fs 呼び出しも、既定では本物の実装を使う。
// 【補足】vi.mock はファイル先頭に巻き上げ（hoist）られ、import より先に評価される。`vi.fn(actual.open)` は
// 「本物を呼ぶが、テストごとに mockImplementationOnce で差し替え可能なスパイ」を作る。
vi.mock('node:fs/promises', async (importActual) => {
  const actual = await importActual<typeof import('node:fs/promises')>();
  return { ...actual, open: vi.fn(actual.open) };
});

// Captures debug calls so a test can assert WHY a candidate was skipped (the
// whitespace-only branch); production debug() no-ops without a session anyway.
// debug 呼び出しを捕捉し、候補がスキップされた「理由」（空白のみの分岐）をテストで検証できるようにする。
// 本番の debug() はどのみちセッションが無ければ何もしない。
// 【補足】vi.mock のファクトリはモジュール読み込み時に実行されるため、そこで参照する変数は vi.hoisted() で
// 先に作っておく必要がある（AGENTS.md の Test gotchas 参照）。
const debugSpy = vi.hoisted(() => vi.fn());
vi.mock('../../../utils/debugLogger.js', () => ({
  createDebugLogger: () => ({
    isEnabled: () => true,
    debug: debugSpy,
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

// 【補足】以下はテスト用の小さなヘルパー群。
// - Found: 結果のユニオン型から status が 'found' のものだけを取り出した型（Extract は条件型ユーティリティ）
// - realFs: モックされていない本物の fs/promises を取得する
// - fsError: Node の fs エラーと同じく code プロパティ（'ENOENT' 等）を持つ Error を作る
// - bytes: 文字列の UTF-8 バイト数（文字数ではない点に注意。上限はバイト単位）
type Found = Extract<LoopTaskFileResult, { status: 'found' }>;
const realFs = () =>
  vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
const fsError = (message: string, code: string) =>
  Object.assign(new Error(message), { code });
const bytes = (s: string) => Buffer.byteLength(s, 'utf8');
// `n` bytes of 'a' followed by the given raw bytes.
// `n` バイトの 'a' の後に、指定した生のバイト列を続けたバッファ（UTF-8 の文字境界での切り詰めを試すため）。
const aThen = (n: number, tail: number[]) =>
  Buffer.concat([Buffer.alloc(n, 0x61), Buffer.from(tail)]);

// Asserts a `found` result and narrows it for the content/truncated checks.
// 結果が `found` であることを検証し、content / truncated を参照できるよう型を絞り込む。
// 【補足】戻り値型 `asserts result is Found` はアサーション関数の宣言で、この関数が例外なく戻れば
// 以降 TypeScript は result を Found 型として扱う（Java には無い、型の絞り込みを関数に委ねる仕組み）。
function expectFound(result: LoopTaskFileResult): asserts result is Found {
  expect(result.status).toBe('found');
  if (result.status !== 'found') {
    throw new Error('expected loop.md to be found');
  }
}

describe('readLoopTaskFile', () => {
  let tempDir: string;
  let projectRoot: string;
  let homeDir: string;

  // 【補足】各テストごとに一時ディレクトリの下へ project/ と home/ を作り、テスト後に丸ごと削除する。
  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'loop-task-file-'));
    projectRoot = path.join(tempDir, 'project');
    homeDir = path.join(tempDir, 'home');
    await fs.mkdir(projectRoot, { recursive: true });
    await fs.mkdir(homeDir, { recursive: true });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  // 【補足】loop.md の作成・読み込み・期待値生成のヘルパー。read() は既定で allowProjectFile: true
  // （信頼済みフォルダー）として呼び、オプションで上書きできる。found()/missing() は期待される結果オブジェクトを作る。
  const loopIn = (dir: string) => path.join(dir, '.qwen', 'loop.md');
  const mkQwen = (dir: string) =>
    fs.mkdir(path.join(dir, '.qwen'), { recursive: true });
  const writeLoop = (dir: string, content: string | Buffer) =>
    mkQwen(dir).then(() => fs.writeFile(loopIn(dir), content));
  const writeProject = (content: string | Buffer) =>
    writeLoop(projectRoot, content);
  const writeHome = (content: string) => writeLoop(homeDir, content);
  const read = (opts: Partial<ReadLoopTaskFileOptions> = {}) =>
    readLoopTaskFile({ projectRoot, homeDir, allowProjectFile: true, ...opts });
  const found = (
    source: LoopTaskFileSource,
    content: string,
    filePath = loopIn(source === 'project' ? projectRoot : homeDir),
  ) => ({ status: 'found', path: filePath, source, content, truncated: false });
  const missing = (...checkedPaths: string[]) => ({
    status: 'missing',
    checkedPaths,
  });
  const missingBoth = () => missing(loopIn(projectRoot), loopIn(homeDir));

  // Reads with defaults, asserts `found` + truncation flag; returns content.
  // 既定オプションで読み、`found` と切り詰めフラグを検証して内容を返す。
  const readFound = async (truncated: boolean) => {
    const result = await read();
    expectFound(result);
    expect(result.truncated).toBe(truncated);
    return result.content;
  };

  // Fake one fs function for `target` only; every other path stays real.
  // 指定した 1 つの fs 関数を `target` のパスに対してだけ偽装する。それ以外のパスは本物のまま。
  // 【補足】`as never` は、引数の型が厳密なオーバーロードを持つ fs 関数のモックに型を合わせるための強制キャスト。
  const fakeFor = async (
    name: 'lstat' | 'stat' | 'realpath',
    target: string,
    fake: () => Promise<unknown>,
  ) => {
    const actual = await realFs();
    const real = actual[name] as (p: string) => Promise<unknown>;
    vi.spyOn(fs, name).mockImplementation(((p: string) =>
      String(p) === target ? fake() : real(p)) as never);
  };

  // Records each handle.read() length on the next (real) fs.open handle, so a
  // "read the whole file, then slice" regression trips the per-read/cumulative
  // cap assertions. Returns the array, filled by reference.
  // 次の（本物の）fs.open で得たハンドルについて、handle.read() ごとの読み込み長を記録する。
  // 「ファイル全体を読んでから切り出す」という退行があれば、1 回ごと／累計の上限検証で検出できる。
  // 配列を返し、中身は参照経由で後から埋まる。
  const recordHandleReadLengths = async (): Promise<number[]> => {
    const lengths: number[] = [];
    const actual = await realFs();
    vi.mocked(fs.open).mockImplementationOnce(async (p) => {
      const handle = await actual.open(
        p as Parameters<typeof actual.open>[0],
        'r',
      );
      const realRead = handle.read.bind(handle);
      handle.read = ((...readArgs: Parameters<typeof handle.read>) => {
        // Impl calls read(buffer, offset, length, position); record length.
        // 実装は read(buffer, offset, length, position) を呼ぶので、length を記録する。
        lengths.push((readArgs as unknown[])[2] as number);
        return realRead(...(readArgs as Parameters<typeof handle.read>));
      }) as typeof handle.read;
      return handle;
    });
    return lengths;
  };

  // Every read stays within the cap budget (cap + 1 detects truncation).
  // すべての読み込みが上限の範囲内であること（上限 + 1 バイト読むのは、切り詰めが必要かを検出するため）。
  const expectReadsBounded = (lengths: number[]) => {
    expect(lengths.length).toBeGreaterThan(0);
    for (const length of lengths) expect(length).toBeLessThanOrEqual(CAP + 1);
  };

  // 【補足】両方にあるときはプロジェクト側が優先される。
  it('reads the project loop task file first', async () => {
    await writeProject('project tasks');
    await writeHome('user tasks');

    expect(await read()).toEqual(found('project', 'project tasks'));
  });

  it('falls back to the user loop task file', async () => {
    await writeHome('user tasks');

    expect(await read()).toEqual(found('home', 'user tasks'));
  });

  // 【補足】プロジェクト側の loop.md がシンボリックリンクなら拒否し、ホーム側にフォールバックする。
  it('does not follow symlinked project loop task files', async () => {
    await mkQwen(projectRoot);
    const outside = path.join(tempDir, 'secret.txt');
    await fs.writeFile(outside, 'secret tasks');
    await fs.symlink(outside, loopIn(projectRoot));
    await writeHome('user tasks');

    expect(await read()).toEqual(found('home', 'user tasks'));
  });

  it('refuses a project loop.md whose .qwen ancestor symlinks outside the workspace', async () => {
    // `.qwen -> <outside>` makes a final-component lstat pass while the file
    // resolves outside the project; realpath must catch the ancestor symlink.
    // `.qwen -> <外部>` だと、最後のパス要素に対する lstat は通るのに、ファイルはプロジェクト外に解決される。
    // 祖先ディレクトリのシンボリックリンクは realpath で捕まえなければならない。
    const outside = path.join(tempDir, 'outside');
    await fs.mkdir(outside, { recursive: true });
    await fs.writeFile(path.join(outside, 'loop.md'), 'escaped tasks');
    await fs.symlink(outside, path.join(projectRoot, '.qwen'));
    await writeHome('user tasks');

    expect(await read()).toEqual(found('home', 'user tasks'));
  });

  it('refuses a project loop.md resolving to a SIBLING dir that shares a name prefix', async () => {
    // isWithin appends path.sep before startsWith, so root `<ws>/foo` must NOT
    // accept a candidate under the sibling `<ws>/foobar`: symlink foo's `.qwen`
    // to `<ws>/foobar/.qwen`, whose canonical path bare-startsWith `<ws>/foo`
    // yet is NOT a descendant. A regression to a bare `real.startsWith(root)`
    // (no separator) would wave this cross-workspace read through.
    // isWithin は startsWith の前に path.sep を付け足すので、ルート `<ws>/foo` が兄弟ディレクトリ `<ws>/foobar`
    // 配下の候補を受け入れてはならない: foo の `.qwen` を `<ws>/foobar/.qwen` へリンクすると、その正規パスは
    // 単純な startsWith では `<ws>/foo` に一致するが、子孫ではない。区切り文字なしの `real.startsWith(root)` に
    // 退行すると、このワークスペース越えの読み込みを素通りさせてしまう。
    const fooRoot = path.join(tempDir, 'foo');
    const siblingQwen = path.join(tempDir, 'foobar', '.qwen');
    await fs.mkdir(fooRoot, { recursive: true });
    await fs.mkdir(siblingQwen, { recursive: true });
    await fs.writeFile(path.join(siblingQwen, 'loop.md'), 'sibling tasks');
    await fs.symlink(siblingQwen, path.join(fooRoot, '.qwen'));
    await writeHome('user tasks');

    // Refused → falls through to home; the sibling content is never returned.
    // 拒否 → ホームへフォールバック。兄弟ディレクトリの内容は決して返らない。
    expect(await read({ projectRoot: fooRoot })).toEqual(
      found('home', 'user tasks'),
    );
  });

  it('does not read a project loop.md symlinked to an in-workspace file (exfiltration guard)', async () => {
    // What confinement alone misses: a repo-committed `.qwen/loop.md -> ../.env`
    // resolves INSIDE the workspace, so confinement passes — yet it must NOT be
    // read. A symlinked project loop.md is refused outright; only a real
    // regular file at the literal path is read.
    // 閉じ込め（confinement）だけでは見逃すケース: リポジトリにコミットされた `.qwen/loop.md -> ../.env` は
    // ワークスペース「内」に解決されるので閉じ込め検査は通る — それでも読んではならない。シンボリックリンクの
    // プロジェクト loop.md は無条件に拒否し、そのパスに実在する通常ファイルだけを読む。
    await mkQwen(projectRoot);
    await fs.writeFile(
      path.join(projectRoot, '.env'),
      'SECRET=should-not-be-read',
    );
    await fs.symlink(path.join('..', '.env'), loopIn(projectRoot));
    await writeHome('user tasks');

    expect(await read()).toEqual(found('home', 'user tasks'));
  });

  it('does not read a HARD-LINKED project loop.md (exfiltration guard)', async () => {
    // What the symlink guard misses: `ln <secret> .qwen/loop.md` is an ordinary
    // regular file (no symlink, isFile() true) SHARING the secret's inode
    // (nlink 2) and resolving to itself in the workspace, so confinement passes
    // too — only the `nlink > 1` guard refuses it. Mutation check: drop that
    // guard and the secret is returned as the project source.
    // シンボリックリンク対策では見逃すケース: `ln <secret> .qwen/loop.md` は普通の通常ファイル（シンボリック
    // リンクではなく isFile() が true）で、機密ファイルと inode を共有し（nlink 2）、ワークスペース内の自分自身に
    // 解決されるので閉じ込め検査も通る — 拒否できるのは `nlink > 1` のガードだけ。ミューテーション確認:
    // そのガードを外すと、機密がプロジェクト由来の内容として返ってしまう。
    // 【補足】ハードリンクは同じファイル実体（inode）に複数の名前を付ける仕組みで、nlink はその名前の数。
    await mkQwen(projectRoot);
    const secret = path.join(tempDir, 'secret-env');
    await fs.writeFile(secret, 'SECRET=should-not-be-read');
    const projectLoop = loopIn(projectRoot);
    await fs.link(secret, projectLoop); // hard link → nlink 2, same inode （ハードリンク → nlink 2、同じ inode）
    // Precondition: the link really is a hard link to the secret, not a symlink.
    // 前提条件: これは本当に機密へのハードリンクであり、シンボリックリンクではない。
    const linkStat = await fs.lstat(projectLoop);
    expect(linkStat.isSymbolicLink()).toBe(false);
    expect(linkStat.nlink).toBeGreaterThan(1);
    await writeHome('user tasks');

    // Skipped → home is read; the secret is never returned from any candidate.
    // スキップ → ホームが読まれる。どの候補からも機密は返らない。
    const result = await read();
    expect(result).toEqual(found('home', 'user tasks'));
    expect((result as Found).content).not.toContain('SECRET');
  });

  it('does not read a HARD-LINKED home loop.md (exfiltration guard)', async () => {
    // Same vector on the home candidate: fs.stat follows to a regular file with
    // nlink 2, so isFile()/confinement pass — only `nlink > 1` refuses it. No
    // project file here, so the result is `missing`; the secret never returns.
    // ホーム側の候補でも同じ攻撃経路: fs.stat はリンクを辿って nlink 2 の通常ファイルに到達するので、
    // isFile() と閉じ込め検査は通る — 拒否できるのは `nlink > 1` だけ。ここではプロジェクト側のファイルが無いので
    // 結果は `missing` で、機密は決して返らない。
    await mkQwen(homeDir);
    const secret = path.join(tempDir, 'home-secret');
    await fs.writeFile(secret, 'SECRET=should-not-be-read');
    await fs.link(secret, loopIn(homeDir));
    expect((await fs.lstat(loopIn(homeDir))).nlink).toBeGreaterThan(1);

    expect(await read()).toEqual(missingBoth());
  });

  it('does not falsely refuse a project loop.md when the workspace root is a filesystem root', async () => {
    // From a filesystem root realRoot is `/` (or `C:\`), so the old
    // `realRoot + path.sep` prefix became `//` (`C:\\`), which no descendant
    // startsWith — wrongly refusing every project loop.md. Mock realpath so the
    // root resolves to the filesystem root; loop.md must be read, not refused.
    // ファイルシステムのルートから実行すると realRoot は `/`（または `C:\`）になり、以前の
    // `realRoot + path.sep` という接頭辞は `//`（`C:\\`）になって、どの子孫もそれで始まらない —
    // 結果としてすべてのプロジェクト loop.md を誤って拒否していた。realpath をモックしてルートが
    // ファイルシステムのルートに解決されるようにし、loop.md が拒否されず読まれることを確認する。
    await writeProject('- root-level tasks');
    const root = path.parse(projectRoot).root; // '/' on POSIX, e.g. 'C:\\' on Windows （POSIX では '/'、Windows では例えば 'C:\\'）
    await fakeFor('realpath', projectRoot, async () => root);

    expect(await read()).toMatchObject({
      status: 'found',
      source: 'project',
      content: '- root-level tasks',
    });
  });

  it('skips a FIFO/non-regular project loop.md before opening it (does not hang)', async () => {
    // A FIFO must be rejected BEFORE the blocking fs.open: open() on a FIFO
    // blocks until a writer appears, wedging the tick forever. A mocked lstat
    // stands in for a (platform-fragile) real mkfifo; the load-bearing proof is
    // that fs.open is never called on the project path.
    // FIFO（名前付きパイプ）はブロックする fs.open の「前に」拒否しなければならない: FIFO に対する open() は
    // 書き込み側が現れるまでブロックし、ティックを永遠に止めてしまう。プラットフォーム依存で壊れやすい
    // 本物の mkfifo の代わりに lstat をモックしている。決定的な証拠は、プロジェクトのパスに対して
    // fs.open が一度も呼ばれないこと。
    await writeHome('user tasks');
    const projectLoop = loopIn(projectRoot);
    await fakeFor('lstat', projectLoop, async () => ({
      isSymbolicLink: () => false,
      isFile: () => false,
      isFIFO: () => true,
    }));
    vi.mocked(fs.open).mockClear();

    expect(await read()).toMatchObject({
      source: 'home',
      content: 'user tasks',
    });
    // The project FIFO path is never opened — proof there is no blocking open().
    // プロジェクトの FIFO のパスは一度も open されない — ブロックする open() が無いことの証拠。
    for (const call of vi.mocked(fs.open).mock.calls) {
      expect(String(call[0])).not.toBe(projectLoop);
    }
  });

  it('reads a home loop.md that is a symlink to a real regular file inside $HOME', async () => {
    // The user's own dotfile may legitimately be a symlink (e.g. into a synced
    // dotfiles repo). Follow it, as long as the target is a real regular file
    // that resolves WITHIN $HOME (the confinement added for escapes).
    // ユーザー自身のドットファイルが正当にシンボリックリンクであることはありうる（例: 同期している
    // dotfiles リポジトリへのリンク）。リンク先が $HOME「内」に解決される実在の通常ファイルである限り
    // （脱出対策として追加した閉じ込め）、それを辿って読む。
    await mkQwen(homeDir);
    const target = path.join(homeDir, 'dotfiles', 'loop.md');
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, 'symlinked user tasks');
    await fs.symlink(target, loopIn(homeDir));

    expect(await read()).toEqual(found('home', 'symlinked user tasks'));
  });

  it('skips a home loop.md whose symlink target escapes $HOME', async () => {
    // Home symlinks are allowed (dotfiles repos), but only if they resolve
    // WITHIN $HOME. A `~/.qwen/loop.md -> /etc/passwd`-style escape (here a
    // sibling outside homeDir) must be skipped, not read and fed to the model.
    // ホーム側のシンボリックリンクは許可するが（dotfiles リポジトリ）、$HOME 内に解決される場合だけ。
    // `~/.qwen/loop.md -> /etc/passwd` のような脱出（ここでは homeDir 外の兄弟ファイル）はスキップし、
    // 読んでモデルに渡してはならない。
    await mkQwen(homeDir);
    const outside = path.join(tempDir, 'outside-secret');
    await fs.writeFile(outside, 'SECRET=should-not-be-read');
    await fs.symlink(outside, loopIn(homeDir));

    expect(await read()).toEqual(missingBoth());
  });

  it('reads the home loop.md from a relocated homeQwenDir (QWEN_HOME)', async () => {
    // The home candidate lives in the QWEN_HOME-aware global dir, not always
    // <homeDir>/.qwen — loop.md in a relocated global dir is read as the `home`
    // source from <homeQwenDir>/loop.md.
    // ホーム側の候補は QWEN_HOME を考慮したグローバルディレクトリにあり、常に <homeDir>/.qwen とは限らない —
    // 移設されたグローバルディレクトリの loop.md は <homeQwenDir>/loop.md から `home` ソースとして読まれる。
    const relocated = path.join(tempDir, 'relocated-qwen');
    await fs.mkdir(relocated, { recursive: true });
    await fs.writeFile(path.join(relocated, 'loop.md'), 'relocated user tasks');

    // Caller passes the global dir as both candidate dir and confinement root
    // when QWEN_HOME is set (see Session.#getLoopTickResolver).
    // QWEN_HOME が設定されている場合、呼び出し側はグローバルディレクトリを候補ディレクトリと閉じ込めルートの両方として渡す（Session.#getLoopTickResolver を参照）。
    expect(await read({ homeDir: relocated, homeQwenDir: relocated })).toEqual(
      found('home', 'relocated user tasks', path.join(relocated, 'loop.md')),
    );
  });

  it('keeps confinement for a relocated homeQwenDir (escaping symlink refused)', async () => {
    // Relocation must not loosen the earlier confinement: a symlink whose target
    // escapes the home confinement root is still refused, not read.
    // 移設しても以前の閉じ込めを緩めてはならない: リンク先がホームの閉じ込めルート外へ出るシンボリックリンクは、引き続き読まずに拒否する。
    const relocated = path.join(tempDir, 'relocated-qwen');
    await fs.mkdir(relocated, { recursive: true });
    const outside = path.join(tempDir, 'outside-secret');
    await fs.writeFile(outside, 'SECRET=should-not-be-read');
    await fs.symlink(outside, path.join(relocated, 'loop.md'));

    expect(await read({ homeDir: relocated, homeQwenDir: relocated })).toEqual(
      missing(loopIn(projectRoot), path.join(relocated, 'loop.md')),
    );
  });

  it('skips a home loop.md that is a self-referential symlink (ELOOP) instead of throwing', async () => {
    // fs.stat follows the home symlink; a self-referential link raises ELOOP,
    // which must skip the candidate (→ missing), not crash the tick — without
    // ELOOP in the skip whitelist this rethrows and aborts.
    // fs.stat はホーム側のシンボリックリンクを辿る。自己参照するリンクは ELOOP を起こすが、これは候補を
    // スキップ（→ missing）すべきでティックをクラッシュさせてはならない — スキップ許可リストに ELOOP が
    // 無いと、例外が再送出されて中断してしまう。
    await mkQwen(homeDir);
    const loop = loopIn(homeDir);
    await fs.symlink(loop, loop); // points at itself → ELOOP on stat （自分自身を指す → stat で ELOOP）

    expect(await read()).toEqual(missing(loopIn(projectRoot), loop));
  });

  it('skips a home loop.md that resolves to a non-regular file (directory/FIFO)', async () => {
    // The home candidate follows symlinks via fs.stat; a directory/FIFO target
    // must be skipped. The project path proves this via lstat, but the home
    // path's fs.stat needs its own coverage so a blocking open / directory
    // read never happens.
    // ホーム側の候補は fs.stat でシンボリックリンクを辿る。ディレクトリや FIFO が対象ならスキップしなければならない。
    // プロジェクト側は lstat でこれを確認済みだが、ホーム側の fs.stat にも独自のテストが必要で、
    // ブロックする open やディレクトリの読み込みが決して起きないことを保証する。
    const homeLoop = loopIn(homeDir);
    await writeHome('- user tasks'); // real file so realpath resolves （realpath が解決できるよう実ファイルを置く）
    await fakeFor('stat', homeLoop, async () => ({
      isFile: () => false,
      isDirectory: () => true,
    }));
    vi.mocked(fs.open).mockClear();

    expect((await read()).status).toBe('missing');
    // The non-regular guard fired before any open() on the home path.
    // 通常ファイル以外のガードが、ホームのパスに対する open() より前に働いた。
    for (const call of vi.mocked(fs.open).mock.calls) {
      expect(String(call[0])).not.toBe(homeLoop);
    }
  });

  // 【補足】ここから 3 つは「信頼されていないフォルダー」の扱い。プロジェクトの loop.md はリポジトリ作成者が書けるため、プロンプトインジェクションの経路になりうる。
  it('defaults to fail-secure: omitting allowProjectFile skips the project file', async () => {
    // Re-exported from the core barrel: an external caller that forgets the
    // option must NOT read the repo-controlled project loop.md from an untrusted
    // workspace. The default is false — callers opt IN to trust.
    // コアのバレル（index.ts）から再エクスポートされている: オプションを渡し忘れた外部の呼び出し元が、
    // 信頼されていないワークスペースのリポジトリ管理下の loop.md を読んではならない。既定値は false —
    // 呼び出し側が明示的に信頼を選択（opt-in）する。
    await writeProject('repo-controlled tasks');
    await writeHome('user tasks');

    expect(await readLoopTaskFile({ projectRoot, homeDir })).toEqual(
      found('home', 'user tasks'),
    );
  });

  it('skips the project candidate entirely when allowProjectFile is false', async () => {
    // Untrusted folder: the repo-controlled project loop.md is not read even
    // when present; the user-owned home loop.md still is.
    // 信頼されていないフォルダー: リポジトリ管理下のプロジェクト loop.md は存在しても読まない。ユーザー自身のホーム loop.md は引き続き読む。
    await writeProject('repo-controlled tasks');
    await writeHome('user tasks');

    expect(await read({ allowProjectFile: false })).toEqual(
      found('home', 'user tasks'),
    );
  });

  it('reports only the home path as missing when allowProjectFile is false', async () => {
    expect(await read({ allowProjectFile: false })).toEqual(
      missing(loopIn(homeDir)),
    );
  });

  it('skips a non-directory component at .qwen (ENOTDIR) and falls through', async () => {
    // A regular file where the `.qwen` dir should be → reading .qwen/loop.md
    // raises ENOTDIR; skip to home rather than throwing.
    // `.qwen` ディレクトリがあるべき場所に通常ファイルがある → .qwen/loop.md の読み込みで ENOTDIR が起きる。例外にせずホームへ進む。
    await fs.writeFile(path.join(projectRoot, '.qwen'), 'not a dir');
    await writeHome('user tasks');

    expect(await read()).toEqual(found('home', 'user tasks'));
  });

  it('skips a directory at the loop.md path and falls through', async () => {
    // A directory at the project path yields EISDIR on read — skip it, not throw.
    // プロジェクトのパスにディレクトリがあると読み込みで EISDIR になる — 例外にせずスキップする。
    await fs.mkdir(loopIn(projectRoot), { recursive: true });
    await writeHome('user tasks');

    expect(await read()).toEqual(found('home', 'user tasks'));
  });

  it('rethrows non-whitelisted fs errors (e.g. EACCES)', async () => {
    // Only ENOENT/EISDIR/ENOTDIR fall through to the next candidate; a real
    // error such as a permission denial must surface, not be swallowed.
    // 次の候補へ進むのは ENOENT / EISDIR / ENOTDIR だけ。権限拒否のような本物のエラーは握りつぶさず表に出さなければならない。
    await writeProject('project tasks');
    vi.mocked(fs.open).mockRejectedValueOnce(
      fsError('EACCES: permission denied', 'EACCES'),
    );

    await expect(read()).rejects.toThrow(/EACCES/);
  });

  it('evicts the cached project-root realpath after a transient failure and retries on the next tick', async () => {
    // The project-root realpath is cached per process. A TRANSIENT failure
    // (EACCES/ENOENT) must NOT be pinned: the entry is evicted on rejection so
    // the next tick re-resolves instead of replaying a cached rejection. Drop
    // that eviction and one transient error breaks loop.md resolution for this
    // root forever. Driven purely via the realpath mock.
    // プロジェクトルートの realpath はプロセス単位でキャッシュされる。一時的な失敗（EACCES / ENOENT）を
    // 固定してはならない: 失敗（reject）時にエントリを追い出し、次のティックで失敗をキャッシュから再生する
    // のではなく解決し直す。この追い出しを消すと、一時的なエラー 1 回でこのルートの loop.md 解決が永久に
    // 壊れる。realpath のモックだけで駆動する。
    // 【補足】Promise をキャッシュする実装でよくある落とし穴（失敗した Promise ごとキャッシュしてしまう）の回帰テスト。
    await writeProject('project tasks');
    const actual = await realFs();
    const realpathSpy = vi.spyOn(fs, 'realpath');
    // Fail the first project-root resolution, then resolve normally.
    // 最初のプロジェクトルート解決だけ失敗させ、以降は通常どおり解決する。
    realpathSpy.mockRejectedValueOnce(
      fsError('EACCES: permission denied', 'EACCES'),
    );
    realpathSpy.mockImplementation((p) => actual.realpath(p as string));

    // First tick: the transient error surfaces (current per-tick semantics).
    // 1 回目のティック: 一時的なエラーが表に出る（現在のティック単位の仕様）。
    await expect(read()).rejects.toThrow(/EACCES/);

    // Second tick: the poisoned entry was evicted, so realpath is retried and
    // the project loop.md resolves — proving the rejection was not cached.
    // 2 回目のティック: 汚染されたエントリは追い出されているので realpath が再試行され、プロジェクトの loop.md が解決される — 失敗がキャッシュされていないことの証明。
    expect(await read()).toEqual(found('project', 'project tasks'));
    // The root was re-resolved on the retry (call #2), not served from a
    // poisoned cache entry; #3 is the loop.md realpath on the successful tick.
    // ルートは再試行時（2 回目の呼び出し）に解決し直されており、汚染されたキャッシュからは返されていない。3 回目は成功したティックでの loop.md 自体の realpath。
    expect(realpathSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('skips an empty or whitespace-only file and falls through', async () => {
    await writeProject('   \n\t  \n');
    await writeHome('user tasks');

    expect(await read()).toEqual(found('home', 'user tasks'));
  });

  it('logs a debug line when it skips a whitespace-only loop.md', async () => {
    // The whitespace-only skip was the ONLY skip branch with no debug log, so a
    // present-but-empty file looked like an absent one in logs. Assert the
    // labelled skip line fires for the project candidate before falling
    // through to home.
    // 空白のみの場合のスキップは、唯一デバッグログの無いスキップ分岐だったため、存在するが空のファイルが
    // ログ上は存在しないファイルと区別できなかった。ホームへ進む前に、プロジェクト候補についてラベル付きの
    // スキップ行が出力されることを検証する。
    await writeProject('   \n\t  \n');
    await writeHome('user tasks');
    debugSpy.mockClear();

    expect(await read()).toMatchObject({
      source: 'home',
      content: 'user tasks',
    });
    expect(debugSpy).toHaveBeenCalledWith('skipping whitespace-only loop.md', {
      source: 'project',
      filePath: loopIn(projectRoot),
    });
  });

  it('returns missing when every candidate is empty', async () => {
    await writeProject('');
    await writeHome('\n  \n');

    expect(await read()).toEqual(missingBoth());
  });

  it('returns a missing result when no task file exists', async () => {
    await expect(read()).resolves.toEqual(missingBoth());
  });

  // 【補足】ここから下はサイズ上限（CAP = 25,000 バイト）と、上限での UTF-8 安全な切り詰めのテスト。
  it('byte-caps task files above the cap and flags them truncated', async () => {
    await writeProject('x'.repeat(CAP + 5));

    expect(bytes(await readFound(true))).toBe(CAP);
  });

  it('bounds the read for a very large file (never reads past the cap)', async () => {
    // A multi-MB file must not be fully read/decoded every tick. Observe the
    // actual handle.read() calls: neither any single read nor their sum may
    // exceed the cap budget — so a "read the whole file, then slice" regression
    // (which would pull all 2 MB through these reads) fails this test.
    // 数 MB のファイルをティックごとに全部読んでデコードしてはならない。実際の handle.read() 呼び出しを観測する:
    // 1 回の読み込みもその合計も上限の範囲を超えてはならない — したがって「全部読んでから切り出す」退行
    // （これらの読み込みで 2 MB すべてを取り込む）はこのテストで失敗する。
    await writeProject('x'.repeat(2_000_000));
    vi.mocked(fs.open).mockClear();
    const readLengths = await recordHandleReadLengths();

    expect(bytes(await readFound(true))).toBe(CAP);
    // A single bounded fs.open handle, not fs.readFile of the whole.
    // 上限付きの fs.open ハンドル 1 つだけを使い、ファイル全体の fs.readFile はしない。
    expect(fs.open).toHaveBeenCalledTimes(1);
    // Load-bearing: every read, and the total bytes requested, stay within cap.
    // 要の検証: すべての読み込みと、要求した総バイト数が上限内に収まる。
    expectReadsBounded(readLengths);
    expect(readLengths.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(CAP + 1);
  });

  it('reads a short file fully via bounded reads that never exceed the cap', async () => {
    // The EOF path: a sub-cap file is returned whole (not truncated), and the
    // bounded reader still never requests past the cap on any read.
    // EOF の経路: 上限未満のファイルは切り詰めずに丸ごと返り、上限付きの読み込み処理はどの読み込みでも上限を超えて要求しない。
    const body = 'short tasks\n';
    await writeProject(body);
    const readLengths = await recordHandleReadLengths();

    expect(await read()).toMatchObject({
      status: 'found',
      content: body,
      truncated: false,
    });
    expectReadsBounded(readLengths);
    // Load-bearing: the buffer is sized to the file (+1 for truncation
    // detection), NOT the 25 KB cap — so a tiny loop.md doesn't zero-fill 25 KB
    // every tick. The first read requests exactly that bounded length.
    // 要の検証: バッファはファイルサイズ（+ 切り詰め検出用の 1）に合わせて確保され、25 KB の上限ではない —
    // 小さな loop.md のためにティックごとに 25 KB をゼロ埋めしないため。最初の読み込みはちょうどその長さを要求する。
    expect(readLengths[0]).toBe(body.length + 1);
  });

  it('does not truncate task files at exactly the byte cap', async () => {
    await writeProject('x'.repeat(CAP));

    expect(bytes(await readFound(false))).toBe(CAP);
  });

  // 【補足】UTF-8 では 1 文字が 1〜4 バイト。上限バイト数でそのまま切ると文字の途中で切れ、デコード時に
  // 置換文字（U+FFFD、'�'）が混入する。以下のテストは、先頭バイトのビットパターンから文字幅を判定し、
  // 不完全な末尾の文字を丸ごと落とす実装を、2/3/4 バイト各分岐と不正なバイト列で検証している。
  // aThen(n, [...]) で「'a' を n バイト + 任意の生バイト」を作り、問題のバイトがちょうど上限付近に来るようにする。
  it('truncates on a UTF-8 boundary without exceeding the cap or inserting a replacement char', async () => {
    // 3-byte chars make the raw byte cap land mid-character.
    // 3 バイト文字にすることで、生のバイト上限が文字の途中に来るようにする。
    await writeProject('一'.repeat(CAP));

    const content = await readFound(true);
    expect(bytes(content)).toBeLessThanOrEqual(CAP);
    expect(content).not.toContain('�');
  });

  it('drops an INCOMPLETE trailing multi-byte sequence at the cap (no orphan lead / U+FFFD)', async () => {
    // A cut mid-4-byte-sequence whose final byte is NOT a continuation defeats
    // the continuation-only back-off: it would keep `f0 9f a6` and decode a
    // trailing U+FFFD. The orphan lands exactly on the cap so the byte-length
    // re-clamp can't mask it; only dropping the whole incomplete lead keeps the
    // tail clean. Bytes: 3 of a 4-byte char, then 'b' (cap + 1 in total).
    // 4 バイト文字の途中で切れ、かつ最後のバイトが継続バイトでない場合、「継続バイトだけ戻る」処理では
    // 不十分: `f0 9f a6` が残り、末尾に U+FFFD がデコードされる。孤立したバイトがちょうど上限に来るので
    // バイト長による再クランプでは隠せず、不完全な先頭バイトごと落とすことでしか末尾をきれいにできない。
    // バイト列: 4 バイト文字のうち 3 バイト、続いて 'b'（合計で上限 + 1）。
    await writeProject(aThen(CAP - 3, [0xf0, 0x9f, 0xa6, 0x62]));

    const content = await readFound(true);
    expect(bytes(content)).toBeLessThanOrEqual(CAP);
    // The incomplete sequence is gone entirely — no replacement char, and the
    // body ends on the last complete ('a') char.
    // 不完全なバイト列は完全に消える — 置換文字は無く、本文は最後の完全な文字（'a'）で終わる。
    expect(content).not.toContain('�');
    expect(content.endsWith('a')).toBe(true);
  });

  it('drops an INCOMPLETE trailing 2-byte lead at the cap (covers the 2-byte width branch)', async () => {
    // A lone 2-byte lead (0xc3, then a non-continuation) must be dropped by the
    // width branch ((b & 0xe0) === 0xc0 → width 2), not kept as an orphan
    // decoding to U+FFFD. The two trailing continuations put a width-table
    // regression's (0xc3 as width 1) U+FFFD exactly at the cap, where the
    // byte-length re-clamp can't hide it. Bytes: lead, 'A', 2 conts (cap + 1).
    // 単独の 2 バイト先頭バイト（0xc3 の後に継続バイト以外）は、幅判定の分岐（(b & 0xe0) === 0xc0 → 幅 2）で
    // 落とさなければならず、U+FFFD になる孤立バイトとして残してはならない。末尾の 2 つの継続バイトは、
    // 幅テーブルの退行（0xc3 を幅 1 とする）で生じる U+FFFD をちょうど上限位置に置き、バイト長の再クランプで
    // 隠せないようにする。バイト列: 先頭バイト、'A'、継続バイト 2 つ（上限 + 1）。
    await writeProject(aThen(CAP - 3, [0xc3, 0x41, 0x80, 0x80]));

    const content = await readFound(true);
    expect(content).not.toContain('�');
    expect(content).toBe('a'.repeat(CAP - 3));
  });

  it('drops an INCOMPLETE trailing 3-byte lead at the cap (covers the 3-byte width branch)', async () => {
    // A 3-byte lead with only ONE of its two continuations (0xe4 0xb8), then a
    // non-continuation, must be dropped by the width branch ((b & 0xf0) ===
    // 0xe0 → width 3). A width-table regression (0xe4 as width 1 or 2) leaves
    // its U+FFFD below the cap, surviving the re-clamp, so it is observable.
    // Bytes: lead + 1 cont, 'A', 2 conts (cap + 1).
    // 2 つの継続バイトのうち 1 つしか無い 3 バイト先頭バイト（0xe4 0xb8）の後に継続バイト以外が続く場合、
    // 幅判定の分岐（(b & 0xf0) === 0xe0 → 幅 3）で落とさなければならない。幅テーブルの退行（0xe4 を幅 1 や 2 と
    // する）では U+FFFD が上限より手前に残り、再クランプを生き延びるので観測できる。
    // バイト列: 先頭バイト + 継続 1 つ、'A'、継続 2 つ（上限 + 1）。
    await writeProject(aThen(CAP - 4, [0xe4, 0xb8, 0x41, 0x80, 0x80]));

    const content = await readFound(true);
    expect(content).not.toContain('�');
    expect(content).toBe('a'.repeat(CAP - 4));
  });

  it('drops an ORPHAN lead followed by an ASCII byte and stray continuations (no U+FFFD)', async () => {
    // The continuation back-off walks `lead` to the LAST non-continuation byte,
    // so a `> end` width check alone stops at the complete ASCII `0x41` and
    // keeps the orphan `0xc3` before it plus the three stray `0x80`s after it,
    // all decoding to trailing U+FFFD. Re-checking the boundary against the
    // EXACT char width (re-run after each trim) strips the whole tail. The
    // trailing `0x61` defeats the initial back-off, so only the boundary loop
    // removes the `0x80`s. Bytes: orphan lead, 'A', 3 conts, 'a' (cap + 1).
    // 継続バイトの後退処理は `lead` を「最後の非継続バイト」まで戻すので、`> end` の幅判定だけでは完全な
    // ASCII の `0x41` で止まり、その前の孤立した `0xc3` と後ろの 3 つの迷子の `0x80` を残してしまい、
    // すべて末尾の U+FFFD としてデコードされる。正確な文字幅に対して境界を再確認する（削るたびに再実行）ことで
    // 末尾全体を取り除く。末尾の `0x61` が最初の後退処理を無効にするので、`0x80` を取り除けるのは境界ループだけ。
    // バイト列: 孤立先頭バイト、'A'、継続 3 つ、'a'（上限 + 1）。
    await writeProject(aThen(CAP - 5, [0xc3, 0x41, 0x80, 0x80, 0x80, 0x61]));

    const content = await readFound(true);
    expect(bytes(content)).toBeLessThanOrEqual(CAP);
    // The whole malformed tail is gone: no replacement char, and the body ends
    // on the last complete ('a') char — a clean UTF-8 boundary.
    // 不正な末尾はすべて消える: 置換文字は無く、本文は最後の完全な文字（'a'）で終わる — きれいな UTF-8 境界。
    expect(content).not.toContain('�');
    expect(content).toBe('a'.repeat(CAP - 5));
  });

  it('skips a candidate that raises ENAMETOOLONG and falls through instead of throwing', async () => {
    // The over-long-path code is in the skip whitelist but otherwise untested; a
    // typo'd entry would start throwing on a real ENAMETOOLONG instead of falling
    // through. Drive it via a mocked lstat on the project path; home still reads.
    // 長すぎるパスのエラーコードはスキップ許可リストにあるが、他ではテストされていない。綴りを間違えると、
    // 本物の ENAMETOOLONG で次へ進まず例外になってしまう。プロジェクトのパスへの lstat をモックして駆動し、ホームは引き続き読まれる。
    await writeHome('user tasks');
    await fakeFor('lstat', loopIn(projectRoot), () =>
      Promise.reject(fsError('ENAMETOOLONG', 'ENAMETOOLONG')),
    );

    expect(await read()).toMatchObject({
      status: 'found',
      source: 'home',
      content: 'user tasks',
    });
  });

  it('lets the original read error propagate when handle.close() also throws', async () => {
    // readBoundedTaskFile closes the handle in a `finally`. If read() throws
    // (e.g. EIO) AND close() also throws (e.g. EBADF), an unguarded `finally`
    // would replace the original I/O error with the close error, masking the
    // real cause. The close is guarded, so the ORIGINAL read error must survive.
    // readBoundedTaskFile は `finally` でハンドルを閉じる。read() が例外（例: EIO）を投げ、さらに close() も
    // 例外（例: EBADF）を投げると、ガードの無い `finally` は元の I/O エラーを close のエラーで置き換えて
    // 本当の原因を隠してしまう。close はガードされているので、元の read エラーが残らなければならない。
    await writeProject('project tasks'); // real file so lstat/realpath/confine pass （lstat / realpath / 閉じ込め検査を通すため実ファイルを置く）
    const eio = fsError('EIO: i/o error, read', 'EIO');
    const close = vi
      .fn()
      .mockRejectedValue(fsError('EBADF: bad file descriptor, close', 'EBADF'));
    const fakeHandle = {
      stat: async () => ({ isFile: () => true, size: 100 }),
      read: vi.fn().mockRejectedValue(eio),
      close,
    } as unknown as Awaited<ReturnType<typeof fs.open>>;
    // The first fs.open is the project candidate (read first); hand it the
    // fake handle. lstat/realpath above this still run against the real file.
    // 最初の fs.open はプロジェクト候補（先に読まれる）なので、それに偽のハンドルを渡す。それより前の lstat / realpath は引き続き実ファイルに対して動く。
    vi.mocked(fs.open).mockImplementationOnce(async () => fakeHandle);

    await expect(read()).rejects.toBe(eio);
    // The close was still attempted (we swallow its failure, not skip it).
    // close は実行はされている（失敗を握りつぶすのであって、呼び出しを省略するのではない）。
    expect(close).toHaveBeenCalled();
  });
});
