/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: git-remotes.ts（リモートの一覧/追加/削除）のうち、
// 「git プロセスが強制終了（kill）された」場合の挙動だけを検証するユニットテスト。
// - 実際の git ではタイムアウト kill を再現できないため、runGit（git-branches.ts の execFile ラッパー）を
//   vi.mock で差し替え、queue() で「各 git 呼び出しが返す答え（文字列=成功、Error=失敗）」を順番に仕込む。
// - 検証の柱は 2 つ: (1) kill された読み取りを「該当なし（空）」と誤解して処理を進めない（fail-closed）、
//   (2) kill 時に stdout に溜まった config ダンプ（global の URL や認証情報を含み得る）をエラーから
//   消してからクライアントへ返す（stripConfigDump）。
// - 多くのテストは spawned（実行された git コマンド列）の件数や中身まで固定し、「どの読み取りで kill が
//   起きたか」「その後に破壊的な処理が走っていないか」を確かめている。
// - 実 git を使う通常ケースのテストは git-remotes.test.ts にある。
import { describe, expect, it, vi } from 'vitest';

// The kill/no-match discriminator cannot be reached through real git (a
// killed read is a host-condition), so stub the exec wrapper: the probe
// succeeds and the config read rejects with the two shapes.
//
// 日本語
// kill と「マッチなし」の判別は実際の git では再現できない（読み取りが kill されるのはホスト側の
// 状況による）ので、exec ラッパーをスタブ化する: プローブは成功させ、config の読み取りは
// 2 種類のエラー形で reject させる。
// 【補足】vi.mock はファイル先頭に巻き上げ（hoist）られる。runGit をモジュールスコープの vi.fn() にして
// 各テストから戻り値を差し込めるようにしている。gitEnv は環境変数をそのまま返すダミー。
const runGit = vi.fn();
vi.mock('./git-branches.js', () => ({
  runGit: (...args: unknown[]) => runGit(...args),
  gitEnv: (base?: unknown) => base,
}));
// 【補足】モックを登録した後でテスト対象を動的 import（top-level await）する。こうすると
// git-remotes.js が読み込む ./git-branches.js が確実にモック版になる。

const { fetchGitRemotes, gitRemoteAdd, gitRemoteRemove } = await import(
  './git-remotes.js'
);

/** An exec rejection; stdout and stderr are empty unless `fields` sets them. （execFile が投げる reject エラーを模したもの。`fields` で指定しない限り stdout/stderr は空文字） */
function gitError(message: string, fields: Record<string, unknown>): Error {
  return Object.assign(new Error(message), {
    stdout: '',
    stderr: '',
    ...fields,
  });
}

// 【補足】DIAG は git が stderr に出す診断メッセージの例。LEAK は kill 時に stdout に残り得る
// 「漏れてはいけない」global スコープの config ダンプの例（\u0000 は `-z` 出力の NUL 区切り）。
const DIAG = 'fatal: unable to read config file';
const LEAK = 'global\u0000remote.leak.url\nhttps://global.example/x.git\u0000';

// 【補足】タイムアウトで SIGTERM により kill された典型的なエラー形（code は null、killed=true）。
const killError = (): Error =>
  gitError('spawn git SIGTERM', {
    code: null,
    signal: 'SIGTERM',
    killed: true,
  });

// 【補足】git config が「該当キーなし」で終わった形: 終了コード 1、出力なし、kill されていない。
const noMatchError = (): Error => gitError('exit 1', { code: 1 });

// A timeout kill whose child still exits 1: only the killed/signal guards
// separate it from the no-match shape.
// （日本語）タイムアウトで kill されたのに子プロセスが終了コード 1 で終わった形: 「マッチなし」と区別できるのは
// killed/signal のガードだけ。
const killedExit1Error = (): Error =>
  gitError('spawn git SIGTERM', { code: 1, signal: null, killed: true });

// A genuine git failure: only the empty-output guards separate it from the
// no-match shape.
// （日本語）本物の git の失敗: 「マッチなし」と区別できるのは「出力が空であること」のガードだけ。
const exit1WithStderr = (): Error =>
  gitError('exit 1', { stderr: `${DIAG}\n`, code: 1 });

// git's own no-such-remote answer (a removal retry whose section is
// already gone): exits 2 (probed on 2.50.1), stderr carries the line.
// （日本語）git 自身の「そのリモートは無い」応答（セクションが既に消えた状態での削除の再試行）:
// 終了コード 2（git 2.50.1 で確認）、stderr にその行が出る。
const noSuchRemoteError = (): Error =>
  gitError('exit 2', { stderr: "error: No such remote: 'x'\n", code: 2 });

// A killed read that already dumped partial config (every scope included)
// to stdout: the route forwards error text to the client, so the dump must
// not leave the module. stderr carries git's diagnostics and must SURVIVE
// the strip — the anchored classifier shapes match on it.
//
// 日本語
// 部分的な config（全スコープ分）を既に stdout に吐き出した後で kill された読み取り: ルートはエラー文を
// クライアントへ転送するので、ダンプはモジュールの外に出てはならない。stderr には git の診断が入っており、
// 除去（strip）後も「残らなければならない」— 先頭一致で分類する classifier がそれを見るため。
const killedDumpError = (): Error =>
  gitError('spawn git SIGTERM', {
    stdout: LEAK,
    stderr: DIAG,
    code: null,
    signal: 'SIGTERM',
    killed: true,
  });

// 【補足】git が config セクションを削除できなかったときの形（終了コード 128）。include されたファイル等で起きる。
const sectionRefusal = (): Error =>
  gitError('exit 128', {
    stderr: "error: Could not remove config section 'remote.dup'\n",
    code: 128,
  });

type Answer = string | Error;

/** Queues runGit answers in order: a string resolves, an Error rejects. （runGit の応答を順番に積む: 文字列なら成功（resolve）、Error なら失敗（reject）） */
function queue(...answers: Answer[]): void {
  for (const answer of answers) {
    if (answer instanceof Error) runGit.mockRejectedValueOnce(answer);
    else runGit.mockResolvedValueOnce(answer);
  }
}

// Config dumps without any remote record (NONE_ORIGIN origin-annotated).
// （日本語）リモートのレコードを含まない config ダンプ（NONE_ORIGIN は origin 注釈付き = `--show-origin` 形式）。
// 【補足】以下の定数は git config `--show-scope -z` 出力（スコープ\0キー\n値\0 …）を模したもの。
// GONE_PREFLIGHT=削除前の事前読み取り、PUSH_ALIAS=pushInsteadOf エイリアス、WORKTREE_DUP=worktree スコープの
// セクション。SURVIVOR_WRITE などは spawned に含まれるか判定する git 引数文字列。
const NONE = 'local\u0000core.x\ny\u0000';
const WT_NONE = 'worktree\u0000core.x\ny\u0000';
const NONE_ORIGIN = 'local\u0000file:.git/config\u0000core.x\ny\u0000';
const GONE_PREFLIGHT =
  'local\u0000file:.git/config\u0000remote.gone.url\nhttps://example.com/g\u0000';
const PUSH_ALIAS =
  'local\u0000url.https://example.com/.pushinsteadof\ngone\u0000';
const WORKTREE_DUP =
  'worktree\u0000file:.git/config.worktree\u0000remote.dup.url\nhttps://example.com/w.git\u0000';
const SURVIVOR_WRITE = 'config --local --add branch.feat.remote survivor';
const MERGE_READ = 'config --local --includes --get-all -z branch.feat.merge';
const REFS_READ = 'for-each-ref --format=%(refname) refs/remotes/';
const STILL_CONFIGURED = /remote still configured after removal/;

/** Snapshot: `branch` tracks `name` in worktree scope, `survivor` locally. （スナップショット: `branch` が worktree スコープでは `name` を、local では `survivor` を追跡している状態） */
const shadowed = (branch: string, name: string) =>
  `local\u0000branch.${branch}.remote\nsurvivor\u0000worktree\u0000branch.${branch}.remote\n${name}\u0000`;

// 【補足】削除処理の冒頭で行われる rev-parse の 3 つのプローブ（リポジトリ位置の確認）への応答。
const PROBES: Answer[] = [
  '.git\n', // rev-parse --git-dir （git ディレクトリ）
  '.git\n', // rev-parse --git-common-dir （共通 git ディレクトリ）
  '/repo\n', // rev-parse --show-toplevel （作業ツリーのルート）
];

type Start = { preflight?: string; snapshot?: string };

/** Reads before `git remote remove`: pre-flight, the probes, the snapshot. （`git remote remove` 前の読み取り: 事前チェック、プローブ、スナップショット） */
function removalStart({
  preflight = NONE_ORIGIN,
  snapshot = NONE,
}: Start = {}) {
  return [preflight, ...PROBES, snapshot];
}

/** removalStart, then a successful `git remote remove`. （removalStart の後に `git remote remove` が成功する流れ） */
const removed = (start?: Start) => [...removalStart(start), ''];

// After the removal: the listing and its all-scope verification find
// nothing and ls-remote echoes the bare name back.
// （日本語）削除後: 一覧と全スコープ検証は何も見つけず、ls-remote は裸の名前をそのまま返す
// （= もう解決されない）。
const LISTED_GONE: Answer[] = [
  '.git\n', // rev-parse probe （rev-parse プローブ）
  NONE, // listing read （一覧の読み取り）
  NONE, // all-scope section verify （全スコープのセクション検証）
  'origin\n', // ls-remote --get-url: name echoed = gone （名前がそのまま返る = 消えた）
];

/** A tracking-refs read (or re-verify) that finds nothing. （何も見つけない追跡 ref の読み取り（または再検証）） */
const noRefs = (): Answer[] => [
  '', // for-each-ref (empty) （空で返る）
  '', // remote list (empty) （リモート一覧は空）
  noMatchError(), // fetch refspec dests (none) （fetch refspec の宛先なし）
];

// Tracking-refs sweep, then its re-verify (for-each-ref, git remote, fetch
// dest namespaces): every read empty.
// （日本語）追跡 ref の掃除とその再検証（for-each-ref、git remote、fetch 宛先の名前空間）: すべての読み取りが空。
const EMPTY_REF_SWEEPS: Answer[] = ['', '', '', '', '', ''];

/** A clean certified removal of origin up to the sibling-worktree list. （origin の削除がきれいに検証（certify）され、兄弟ワークツリー一覧の直前まで進む流れ） */
function throughSweep(): Answer[] {
  return [
    ...removed(),
    ...LISTED_GONE,
    ...noRefs(), // tracking-refs read （追跡 ref の読み取り）
    ...noRefs(), // tracking-refs re-verify （追跡 ref の再検証）
    NONE, // (worktree) sweep read （worktree スコープの掃除読み取り）
    NONE, // (worktree) sweep re-verify （同・再検証）
  ];
}

/**
 * Removes `name` from the shadowed snapshot (feat pointed in worktree
 * scope, local survivor backup); the restore's presence reads then find
 * an include-held residue (--get-all frames values bare) and no pushremote.
 *
 * 日本語
 * shadowed スナップショット（feat が worktree スコープで対象を指し、local には survivor のバックアップ）から
 * `name` を削除する流れ。その後の復元処理の存在確認読み取りは、include ファイルが保持する残骸
 * （--get-all は値を裸で返す）を見つけ、pushremote は見つけない。
 */
function shadowRemoved(name: string, preflight: string): Answer[] {
  return [
    ...removed({ preflight, snapshot: shadowed('feat', name) }),
    `${name}\u0000`, // restore remote presence read （復元時の remote 存在確認）
    '', // restore pushremote presence read （復元時の pushremote 存在確認）
  ];
}

// 【補足】settle は Promise の reject を値として受け取るヘルパー（expect で中身を検査するため）。
// stdio はエラーを stdout/stderr を持つ形として扱うための型アサーション。
const settle = (p: Promise<unknown>) => p.catch((e: unknown) => e);
const stdio = (err: unknown) => err as { stdout?: unknown; stderr?: unknown };

/** fetchGitRemotes after a good rev-parse probe, then `reads`. （rev-parse プローブ成功の後、`reads` を返す前提で fetchGitRemotes を呼ぶ） */
function listing(...reads: Answer[]) {
  queue('.git\n', ...reads);
  return fetchGitRemotes('/repo');
}

/**
 * Removes `name`: what it rejected with, and the git argument lines it
 * spawned. Sliced from this call's own start: the mock is module-level and
 * accumulates across tests, so an earlier test's spawns (its `remote
 * remove`) would otherwise satisfy index lookups.
 *
 * 日本語
 * `name` を削除し、reject された値と、実行された git 引数（1 行ずつ）を返す。この呼び出しの開始位置から
 * 切り出す: モックはモジュールレベルでテストをまたいで呼び出し記録が溜まるため、前のテストの実行
 * （その `remote remove`）がインデックス検索に誤ってヒットしてしまうのを防ぐ。
 */
async function remove(name: string) {
  const base = runGit.mock.calls.length;
  const err = await settle(gitRemoteRemove('/repo', name));
  const spawned = runGit.mock.calls
    .slice(base)
    .map((c) => (c[1] as string[]).join(' '));
  return { err, spawned };
}

/** A killed read rethrown with its stdout stripped (and `stderr` kept). （kill された読み取りが stdout を除去（`stderr` は保持）されて再スローされたことを確認する） */
function expectStrippedKill(err: unknown, stderr?: string): void {
  expect(err).toMatchObject({ killed: true });
  expect(stdio(err).stdout).toBe('');
  if (stderr !== undefined) expect(stdio(err).stderr).toBe(stderr);
}

// 【補足】削除後もリモートが解決され続けるため拒否された（"remote still configured after removal"）ことを確認する。
function expectStillConfigured(err: unknown): void {
  expect((err as Error | undefined)?.message).toMatch(STILL_CONFIGURED);
}

// 【補足】fetchGitRemotes と削除処理で、config 読み取りの失敗を「kill」「マッチなし」「本物の失敗」に
// 正しく振り分けられるかをまとめて検証する describe。
describe('fetchGitRemotes config-read failure discrimination', () => {
  // 【補足】kill された一覧読み取りを空リストとして返さず、エラーとして再スローすることを確認。
  it('rethrows a killed config read instead of answering an empty list', async () => {
    await expect(listing(killError())).rejects.toMatchObject({ killed: true });
  });

  // 【補足】本当の「マッチなし」（exit 1・出力なし）なら空リストを返す（リモートの無いリポジトリ）。
  it('answers an empty list for git no-match (exit 1, no output)', async () => {
    await expect(listing(noMatchError())).resolves.toEqual([]);
  });

  // 【補足】exit 1 でも killed=true なら「マッチなし」と誤認しないこと。
  it('rethrows a timeout kill that exits 1 instead of reading no-match', async () => {
    await expect(listing(killedExit1Error())).rejects.toMatchObject({
      killed: true,
    });
  });

  // 【補足】exit 1 でも stderr に診断があれば本物の失敗として再スローする。
  it('rethrows an exit-1 read that carries stderr', async () => {
    await expect(listing(exit1WithStderr())).rejects.toMatchObject({ code: 1 });
  });

  // 【補足】kill 時の stdout ダンプは消え、stderr の診断は残ることを確認（情報漏えい防止）。
  it('strips the config dump from a killed read before rethrowing', async () => {
    const err = await settle(listing(killedDumpError()));
    expect(err).toBeInstanceOf(Error);
    expect(stdio(err).stdout).toBe('');
    expect(stdio(err).stderr).toBe(DIAG);
  });

  it('fails the add pre-flight closed on a killed scope read', async () => {
    // A killed scope read must not read as "no inherited collision", and
    // its partial all-scope dump must not reach the client.
    // （日本語）kill されたスコープ読み取りを「継承スコープとの衝突なし」と読んではならず、
    // その部分的な全スコープダンプもクライアントに届いてはならない。
    queue('.git\n', killedDumpError()); // rev-parse probe, scope read （rev-parse プローブ、スコープ読み取り）
    const add = gitRemoteAdd('/repo', 'origin', 'https://example.com/o/r.git');
    expectStrippedKill(await settle(add), DIAG);
  });

  it('fails the removal closed on a killed toplevel probe', async () => {
    // A killed --show-toplevel is not a bare-repo answer: reading the
    // origins against the wrong base would refuse every removal from a
    // subdir cwd, so the kill must surface.
    // Origin pre-flight, --git-dir and --git-common-dir, then the kill.
    // （日本語）--show-toplevel が kill されたのは「bare リポジトリ」という答えではない: 誤った基準で origin を読むと
    // サブディレクトリを cwd とする削除がすべて拒否されてしまうので、kill は表に出さなければならない。
    // （キューは）origin の事前チェック、--git-dir と --git-common-dir、そして kill の順。
    queue(NONE_ORIGIN, ...PROBES.slice(0, 2), killedDumpError());
    expectStrippedKill((await remove('origin')).err);
  });

  it('refuses a removal over an unknown-scope upstream survivor', async () => {
    // Apple Git labels its runtime-prefix defaults file scope `unknown`:
    // the records are real and git resolves them, so the survivor fold
    // must see them — a record the fold drops would certify a dangling
    // upstream this gate exists to refuse.
    // （日本語）Apple Git は runtime-prefix のデフォルト設定ファイルのスコープを `unknown` と表示する:
    // そのレコードは実在し git も解決するので、生き残り（survivor）の集約はそれを見なければならない —
    // 集約が落としたレコードは、このゲートが拒否するために存在する「宙ぶらりんの upstream」を認定してしまう。
    // 【補足】spawned が 20 件 = 最後の survivor 読み取りまで進んでから拒否したことを固定している。
    queue(
      ...throughSweep(),
      '', // worktree list --porcelain （ワークツリー一覧）
      'unknown\u0000branch.main.remote\norigin\u0000', // survivor read （生き残り upstream の読み取り）
    );
    const { err, spawned } = await remove('origin');
    expectStillConfigured(err);
    expect(spawned).toHaveLength(20);
  });

  it('fails the removal closed on a killed worktree-list read', async () => {
    // The sibling sweep's enumeration is a read like any other: a kill
    // must not certify while a sibling's config.worktree goes unread.
    // （日本語）兄弟ワークツリー掃除の列挙も他と同じ読み取り: 兄弟の config.worktree が未読のまま
    // kill を理由に検証完了としてはならない。
    queue(...throughSweep(), killedDumpError()); // worktree list --porcelain -z （ワークツリー一覧）
    const { err, spawned } = await remove('origin');
    expectStrippedKill(err);
    expect(spawned).toHaveLength(19);
  });

  it('fails the removal closed on a killed sibling worktree read', async () => {
    // A live sibling in the list, then its config.worktree read dies:
    // the sweep cannot certify what it never read.
    // （日本語）一覧に生きた兄弟ワークツリーがあり、その config.worktree の読み取りが死ぬ:
    // 読んでいないものを掃除済みと認定することはできない。
    queue(
      ...throughSweep(),
      'worktree /other\0\0', // one sibling （兄弟が 1 つ）
      '/repo\n', // rev-parse --show-toplevel (lazy) （遅延して実行される）
      '/repo/.git\n', // sibling common-dir probe (at /other) （兄弟の common-dir プローブ）
      '.git\n', // own common-dir probe (lazy, at cwd) （自身の common-dir プローブ（遅延、cwd で実行））
      killedDumpError(), // sibling config read （兄弟の config 読み取り）
    );
    const { err, spawned } = await remove('origin');
    expectStrippedKill(err);
    expect(spawned).toHaveLength(23);
    // Pin WHERE the kill landed: the sibling's config.worktree read, not
    // one of the ownership probes — otherwise the test passes while
    // testing a different spawn.
    // （日本語）kill が「どこで」起きたかを固定する: 所有権プローブのどれかではなく兄弟の config.worktree 読み取り —
    // さもないと別の spawn をテストしているのに合格してしまう。
    expect(spawned.at(-1)).toBe('config --worktree --list -z');
  });

  it('fails the converge arm closed on a killed repo-path probe', async () => {
    // The converge gate's last conjunct probes whether a bare-word name
    // resolves as a local-path upstream — a killed probe must not read
    // as "not a repo" and let the sweep run over a blind answer.
    // （日本語）収束ゲートの最後の条件は、裸の単語の名前がローカルパスの upstream として解決されるかを
    // プローブする — kill されたプローブを「リポジトリではない」と読んで、見えていない答えのまま掃除を走らせてはならない。
    // 【補足】収束（converge）アーム = git が「No such remote」を返したとき、前回の途中失敗の残骸を片付ける経路。
    queue(
      ...removalStart(), // x pre-flight read, probes, snapshot （x の事前読み取り、プローブ、スナップショット）
      noSuchRemoteError(), // git remote remove （No such remote で失敗する）
      NONE, // scope read (empty of x) （スコープ読み取り（x は無い））
      'x\n', // ls-remote --get-url: echo = unresolved （そのまま返る = 未解決）
      killedDumpError(), // ls-remote -- x (path leg) （パスとして解決されるかのプローブ）
    );
    const { err, spawned } = await remove('x');
    expectStrippedKill(err);
    // The kill stops the chain: no sweep spawn (for-each-ref, config
    // --unset, worktree list) ever follows the blind probe.
    // （日本語）kill で連鎖は止まる: 見えない答えのプローブの後に、掃除の spawn（for-each-ref、config --unset、
    // worktree list）は一切続かない。
    expect(spawned).toHaveLength(9);
  });

  it('rethrows a killed restore read on the error path instead of answering the 404', async () => {
    // The error-path restore runs BEFORE the converge classification:
    // with a non-empty local backup its presence read spawns, and a
    // killed read there masks git's original No-such-remote (the
    // client's stale-row convergence key) with the kill — fail-closed:
    // a rollback that cannot run must not surface as a plain 404.
    // （日本語）エラー経路の復元（restore）は収束の分類より「前に」走る: local のバックアップが空でなければ
    // その存在確認読み取りが実行され、そこで kill されると git 本来の No-such-remote（クライアントが古い行を
    // 収束させる判定キー）が kill で覆い隠される — フェイルクローズ: 実行できないロールバックを
    // ただの 404 として見せてはならない。
    queue(
      // x pre-flight read; snapshot: main effectively tracks x, local copy
      // names survivor
      // （日本語）x の事前読み取り。スナップショット: main は実質 x を追跡し、local のコピーは survivor を指す
      ...removalStart({ preflight: NONE, snapshot: shadowed('main', 'x') }),
      noSuchRemoteError(), // git remote remove （No such remote で失敗）
      killError(), // restore presence read （復元の存在確認読み取り）
    );
    const { err, spawned } = await remove('x');
    expect(err).toMatchObject({ killed: true });
    expect(spawned).toHaveLength(7);
    // The 7th spawn must be the error-path RESTORE's presence read, not
    // the converge gate's scope read (on a module without the
    // error-path restore the kill lands there instead and this
    // assertion is what separates the two).
    // （日本語）7 番目の spawn はエラー経路の「復元」の存在確認でなければならず、収束ゲートのスコープ読み取りで
    // あってはならない（エラー経路の復元が無いモジュールでは kill がそちらに当たり、このアサーションが
    // 両者を見分ける）。
    expect(spawned[6]).toBe(
      'config --local --includes --get-all -z branch.main.remote',
    );
  });

  it('refuses when the worktree-section completion spawn itself is killed', async () => {
    // removeWorktreeScopeSection's catch swallows the completion
    // failure into `false`: the removal must then surface git's own
    // refusal (409), never certify a half-completed removal.
    // （日本語）removeWorktreeScopeSection の catch は完了処理の失敗を `false` に飲み込む: その場合、削除は
    // git 自身の拒否（409）を表に出さなければならず、半端に終わった削除を完了と認定してはならない。
    queue(
      // pre-flight origin read: worktree record, editable
      // （日本語）origin の事前読み取り: worktree スコープのレコードで、編集可能
      ...removalStart({ preflight: WORKTREE_DUP, snapshot: WT_NONE }),
      sectionRefusal(), // git remote remove （セクション削除で拒否）
      'worktree\u0000remote.dup.url\nhttps://example.com/w.git\u0000', // completion scope read: worktree only （完了処理のスコープ読み取り: worktree のみ）
      killedDumpError(), // the --worktree --remove-section completion （完了処理自体が kill される）
    );
    const { err, spawned } = await remove('dup');
    expect(String(stdio(err).stderr)).toContain(
      'Could not remove config section',
    );
    expect(stdio(err).stdout).toBe('');
    expect(spawned).toHaveLength(8);
  });

  it('refuses over an inherited record that races in after the pre-flight', async () => {
    // The certify-path union gate's section half is the backstop for a
    // survivor the pre-flight could not see (a concurrent global edit,
    // or the pre-flight's no-match fall-through): the post-removal
    // scope read grows an inherited record the pre-flight never saw.
    // （日本語）certify 経路の和集合ゲート（union gate）のセクション側は、事前チェックで見えなかった生き残り
    // （並行した global の編集や、事前チェックの no-match 素通り）に対する最後の防衛線: 削除後のスコープ
    // 読み取りに、事前チェックが見ていない継承レコードが現れる。
    queue(
      ...removed({
        preflight:
          'local\u0000file:.git/config\u0000remote.origin.url\nhttps://example.com/o/r.git\u0000',
      }), // pre-flight origin read: repository record only （事前読み取り: リポジトリのレコードのみ）
      '.git\n', // listing probe （一覧のプローブ）
      '', // listing read: the row is gone （一覧読み取り: 行は消えた）
      'global\u0000remote.origin.pushurl\nhttps://global.example/p.git\u0000', // union gate scope read: the inherited record raced in （union gate のスコープ読み取り: 継承レコードが競合して現れた）
    );
    const { err, spawned } = await remove('origin');
    expectStillConfigured(err);
    expect(spawned).toHaveLength(9);
  });

  it('does not complete a worktree section when an inherited record shares it', async () => {
    // removeWorktreeScopeSection's `scopes.size !== 1` conjunct: a worktree
    // survivor shadowed by an inherited record must NOT be completed (the
    // per-worktree URL would be deleted with no in-product recovery).
    // （日本語）removeWorktreeScopeSection の `scopes.size !== 1` 条件: 継承レコードと重なっている worktree の
    // 生き残りは完了処理してはならない（ワークツリー単位の URL が、製品内で復旧できない形で消えてしまう）。
    queue(
      // pre-flight origin read: worktree record, editable
      // （日本語）origin の事前読み取り: worktree スコープのレコードで、編集可能
      ...removalStart({ preflight: WORKTREE_DUP, snapshot: WT_NONE }),
      sectionRefusal(), // git remote remove （セクション削除で拒否）
      'worktree\u0000remote.dup.url\nhttps://example.com/w.git\u0000global\u0000remote.dup.url\nhttps://global.example/d.git\u0000', // completion scope read: worktree AND global （完了処理のスコープ読み取り: worktree と global の両方）
    );
    const { err, spawned } = await remove('dup');
    expect(String(stdio(err).stderr)).toContain(
      'Could not remove config section',
    );
    // The completion's `--worktree --remove-section` never spawned.
    // （日本語）完了処理の `--worktree --remove-section` は実行されていない。
    expect(spawned).toHaveLength(7);
  });

  it('restores the shadowed local copy BEFORE any post-removal gate can fail', async () => {
    // The destroy shape: worktree-scope copy names the removed remote,
    // the local copy names a survivor. The listing read after rm is
    // killed — the restore must already have run (a gate failure must
    // not skip the rollback of git's own destruction).
    // （日本語）破壊が起きる形: worktree スコープのコピーは削除されたリモートを指し、local のコピーは生き残りを
    // 指す。rm 後の一覧読み取りが kill される — その時点で復元は既に済んでいなければならない（ゲートの失敗が、
    // git 自身による破壊のロールバックを飛ばしてはならない）。
    queue(
      ...removed({ snapshot: shadowed('feat', 'origin') }),
      '', // restore: branch.feat.remote read (absent) （復元: branch.feat.remote 読み取り（無し））
      '', // restore: pushremote read (absent) （復元: pushremote 読み取り（無し））
      '', // restore: the --add write （復元: --add による書き戻し）
      '', // restore: merge read (absent) （復元: merge 読み取り（無し））
      killedDumpError(), // rev-parse probe （rev-parse プローブ（kill））
    );
    const { err, spawned } = await remove('origin');
    expect(err).toMatchObject({ killed: true });
    const rmAt = spawned.indexOf('remote remove -- origin');
    const addAt = spawned.findIndex((c) =>
      c.includes('--local --add branch.feat.remote'),
    );
    // The restore's write landed after the removal and before the final
    // (killed) gate read — no post-removal gate can skip it.
    // （日本語）復元の書き込みは、削除の後かつ最後の（kill された）ゲート読み取りより前に行われた —
    // 削除後のどのゲートもそれを飛ばせない。
    expect(rmAt).toBeGreaterThan(-1);
    expect(addAt).toBeGreaterThan(rmAt);
    expect(addAt).toBeLessThan(spawned.length - 1);
  });

  it('never puts a scp-like removed name on the network via the discount gate', async () => {
    // The discount gate's path leg probes `ls-remote -- <name>`; a scp-like
    // NAME (colon before the first slash) is a network transport git resolves
    // with no config record, so the gate must answer it on the string test (no
    // discount) and never spawn the probe — the include-held residue then
    // refuses through the swept-resolving re-verify, exactly as the bare-word
    // twin does. The name needs more than one character before the colon: on
    // win32 a single-character prefix (`h:p`) IS a drive path — git's
    // has_dos_drive_prefix takes any non-NUL char plus a colon — so the gate
    // must probe it as a local transport, and the assertion below would read
    // that probe as a leak.
    //
    // 日本語
    // discount ゲートのパス側は `ls-remote -- <name>` をプローブする。scp 形式の名前（最初のスラッシュより前に
    // コロン）は git が config レコード無しで解決するネットワーク転送なので、ゲートは文字列判定だけで答え
    // （discount しない）、プローブを決して起動してはならない — その後 include が保持する残骸は、
    // swept-resolving の再検証で拒否される（裸の単語版と同じ）。名前のコロン前は 2 文字以上必要: win32 では
    // 1 文字の接頭辞（`h:p`）はドライブパスであり — git の has_dos_drive_prefix は NUL 以外の任意の 1 文字 +
    // コロンを受け付ける — ゲートはそれをローカル転送としてプローブしなければならず、下のアサーションが
    // そのプローブを漏えいと誤読してしまうから。
    // 【補足】要点: 削除した名前を ls-remote に渡すと、`host:path` は SSH 接続先として解釈され実際にネットワークへ
    // 出てしまう。それを防ぐことを spawned に 'ls-remote -- host:path' が含まれないことで確認している。
    queue(
      ...shadowRemoved(
        'host:path',
        'local\u0000file:.git/config\u0000remote.host:path.url\nhttps://example.com/h\u0000',
      ),
      NONE, // gate scope read (no section) （ゲートのスコープ読み取り（セクション無し））
      'host:path\n', // fixed: the merge read; a mutant without the sectionless skip spends this on the gate resolver echo and then spawns the path probe （修正版では merge 読み取りが消費する。セクション無しスキップの無い改変版はこれをゲートの解決エコーに使い、パスプローブを起動してしまう）
      '.git\n', // listing probe （一覧のプローブ）
      '', // listing read: the row is gone （一覧読み取り: 行は消えた）
      '', // union gate scope read （union gate のスコープ読み取り）
      'host:path\n', // union gate resolver echo （union gate の解決エコー）
      ...EMPTY_REF_SWEEPS,
      'local\u0000branch.feat.remote\nhost:path\u0000', // sweep dump （掃除用ダンプ）
      '', // the fixed-value unset （値指定の unset）
      'local\u0000branch.feat.remote\nhost:path\u0000', // swept-resolving re-verify: the residue stands （swept-resolving 再検証: 残骸が残っている）
    );
    const { err, spawned } = await remove('host:path');
    expectStillConfigured(err);
    // Drain discipline: a mutant that spends extra spawns here would
    // otherwise leak its unconsumed queue into the next witness.
    // （日本語）キューの後始末: ここで余分な spawn を使う改変版（mutant）は、消費されなかったキューを
    // 次のテストに漏らしてしまうため mockReset で捨てる。
    runGit.mockReset();
    expect(spawned).not.toContain('ls-remote -- host:path');
  });

  it('refuses the removal when a pushInsteadOf alias raced into the union gate dump', async () => {
    // The fetch-side resolver is blind to push aliases (git has no
    // push-side resolver probe), so the union gate reads them from the
    // same all-scope dump the section half uses — zero extra spawns.
    // The pre-flight owns the steady-state shape; this is the backstop
    // for an alias racing in after the pre-flight read.
    //
    // 日本語
    // fetch 側の解決器は push エイリアスを見られない（git には push 側の解決プローブが無い）ので、
    // union gate はセクション側と同じ全スコープダンプからエイリアスを読む — 追加の spawn はゼロ。
    // 定常状態の形は事前チェックが担当し、これは事前読み取りの後にエイリアスが割り込んだ場合の最後の防衛線。
    queue(
      ...removed({ preflight: GONE_PREFLIGHT }), // pre-flight: no alias yet （事前チェック時点ではエイリアス無し）
      '.git\n', // listing probe （一覧のプローブ）
      '', // listing read: the row is gone （一覧読み取り: 行は消えた）
      PUSH_ALIAS, // union gate dump: a push alias raced in, keeping `gone` push-live （union gate のダンプ: push エイリアスが割り込み、`gone` が push 側で生きたまま）
      // Mutant path only (the alias conjunct dropped): the removal
      // continues into the resolver, the sweep and the surviving-keys
      // reads instead of refusing.
      // （日本語）以下は改変版（エイリアス条件を落としたもの）でのみ消費される: 拒否せずに解決器、掃除、
      // 残存キーの読み取りへ進んでしまう。
      'gone\n', // union gate resolver echo （union gate の解決エコー）
      ...EMPTY_REF_SWEEPS,
      '', // sweep dump （掃除用ダンプ）
      '', // swept-resolving read （swept-resolving 読み取り）
      '', // sibling worktree list （兄弟ワークツリー一覧）
      '', // surviving-keys dump （残存キーのダンプ）
    );
    const { err, spawned } = await remove('gone');
    expectStillConfigured(err);
    runGit.mockReset();
    expect(spawned).toContain('config --list --show-scope -z');
    expect(spawned).not.toContain(REFS_READ);
  });

  it('swallows a killed gate probe into no-discount and lets a later gate surface the kill', async () => {
    // The discount gate's probe legs answer no-discount on ANY failure
    // (a kill included) instead of aborting the rollback loop: the kill
    // must still surface — the union gate re-runs the same resolver
    // read and rethrows it there — and the swallowed kill must not have
    // discounted the residue (no survivor write-back lands).
    // （日本語）discount ゲートのプローブ側は、どんな失敗（kill を含む）でもロールバックのループを中断せず
    // 「discount しない」と答える: それでも kill は表に出なければならず — union gate が同じ解決器の読み取りを
    // 再実行してそこで再スローする — 飲み込まれた kill が残骸を discount してしまってもいけない
    // （survivor の書き戻しは行われない）。
    // 【補足】discount = 「この残骸は実害がない（もう解決されない）ので削除を拒否する理由から外す」という判定。
    queue(
      ...shadowRemoved('gone', GONE_PREFLIGHT),
      NONE, // gate scope read: the section is gone （ゲートのスコープ読み取り: セクションは消えている）
      killError(), // gate resolver probe: killed -> no-discount inside the gate （ゲートの解決プローブ: kill → ゲート内では no-discount）
      '', // restore merge read （復元の merge 読み取り）
      '.git\n', // listing probe （一覧のプローブ）
      '', // listing read: the row is gone （一覧読み取り: 行は消えた）
      '', // union gate scope read （union gate のスコープ読み取り）
      killError(), // union gate resolver probe: the kill surfaces here （union gate の解決プローブ: ここで kill が表に出る）
    );
    const { err, spawned } = await remove('gone');
    expect(err).toMatchObject({ killed: true });
    runGit.mockReset();
    expect(spawned).not.toContain(SURVIVOR_WRITE);
    // The rollback loop ran past the swallowed kill (a gate that
    // rethrew it would have aborted before the merge arm).
    // （日本語）ロールバックのループは飲み込まれた kill を越えて進んだ（kill を再スローするゲートなら
    // merge アームの前で中断していたはず）。
    expect(spawned).toContain(MERGE_READ);
  });

  it('does not discount a push-side-live residue when the gate dump carries a pushInsteadOf alias', async () => {
    // Same push-alias leg inside the discount gate: with the section
    // gone, a `url.*.pushInsteadOf` prefix keeping the bare name
    // resolving push-side makes the include-held residue a LIVE push
    // upstream — the write-back must not shadow it under the refusal.
    // （日本語）discount ゲート内の同じ push エイリアス判定: セクションが消えていても `url.*.pushInsteadOf` の
    // 接頭辞が裸の名前を push 側で解決させ続けるなら、include が保持する残骸は「生きた」push の upstream —
    // 拒否の陰で書き戻し（write-back）がそれを覆い隠してはならない。
    queue(
      ...shadowRemoved('gone', GONE_PREFLIGHT), // pre-flight: no alias yet （事前チェック時点ではエイリアス無し）
      PUSH_ALIAS, // gate dump: no section, but a push alias raced in — push-live （ゲートのダンプ: セクション無し、ただし push エイリアスが割り込み push 側で生きている）
      '', // restore merge read （復元の merge 読み取り）
      '.git\n', // listing probe （一覧のプローブ）
      '', // listing read: the row is gone （一覧読み取り: 行は消えた）
      PUSH_ALIAS, // union gate dump: same alias — refuses here （union gate のダンプ: 同じエイリアス — ここで拒否）
      // Mutant path only (the gate's alias conjunct dropped): the gate
      // runs the resolver + path probes and discounts the residue.
      // （日本語）以下は改変版（ゲートのエイリアス条件を落としたもの）でのみ消費: ゲートが解決器とパスの
      // プローブを走らせ、残骸を discount してしまう。
      'gone\n', // gate resolver echo （ゲートの解決エコー）
      gitError('exit 128', {
        stderr: "fatal: 'gone' does not appear to be a git repository",
        code: 128,
      }), // gate path probe: no such repo （ゲートのパスプローブ: そのリポジトリは無い）
    );
    const { err, spawned } = await remove('gone');
    expectStillConfigured(err);
    runGit.mockReset();
    expect(spawned).not.toContain(SURVIVOR_WRITE);
  });

  it('rethrows a killed gate scope read before any destructive cleanup', async () => {
    // The discount gate's SCOPE leg sits outside its try on purpose: a
    // killed config read there aborts the whole removal BEFORE the
    // destructive certified-removal cleanup, while a killed PROBE leg
    // answers no-discount inside the gate (witnessed beside this one).
    // Moving the scope leg into the try would swallow the kill and run
    // the merge arm, the listing, the union gate and — with a non-empty
    // downstream queue — the tracking-ref sweep and upstream-key unset
    // on a host condition the pristine code treats as stop-everything.
    //
    // 日本語
    // discount ゲートのスコープ側は意図的に try の外に置かれている: そこで config 読み取りが kill されると、
    // 破壊的な certify 後の後始末より「前に」削除全体を中断する。一方、プローブ側の kill はゲート内で
    // 「discount しない」と答える（隣のテストで確認）。スコープ側を try の中に移すと kill が飲み込まれ、
    // merge アーム、一覧、union gate、そして — 後続のキューが空でなければ — 追跡 ref の掃除や upstream キーの
    // unset まで、元のコードなら「全停止」として扱うホスト状況のもとで実行されてしまう。
    queue(
      ...shadowRemoved('gone', GONE_PREFLIGHT),
      killError(), // gate SCOPE read: killed -> rethrow, stop everything （ゲートのスコープ読み取り: kill → 再スローして全停止）
    );
    const { err, spawned } = await remove('gone');
    expect(err).toMatchObject({ killed: true });
    runGit.mockReset();
    // Neither the rollback loop nor any destructive cleanup ran past
    // the killed scope read.
    // （日本語）ロールバックのループも破壊的な後始末も、kill されたスコープ読み取りより先へは進んでいない。
    expect(spawned).not.toContain(MERGE_READ);
    expect(spawned).not.toContain(REFS_READ);
  });

  it('fails the removal closed on a killed restore read', async () => {
    // The restore runs right after rm (before every post-removal gate):
    // a killed read mid-restore must not certify the branch as handled.
    // （日本語）復元は rm の直後（削除後のどのゲートよりも前）に走る: 復元途中の読み取りが kill されたら、
    // そのブランチを処理済みと認定してはならない。
    queue(
      ...removed({ snapshot: 'local\u0000branch.feat.remote\norigin\u0000' }), // snapshot: feat pointed （スナップショット: feat がこのリモートを指す）
      killedDumpError(), // restore read （復元の読み取り）
    );
    const { err, spawned } = await remove('origin');
    expectStrippedKill(err);
    expect(spawned).toHaveLength(7);
  });

  it('fails the removal closed on a killed resolver read', async () => {
    // A killed ls-remote is not a negative answer: a legacy
    // .git/remotes/<name> file could still resolve the removed name,
    // so the read must surface the kill (stripped), not certify.
    // （日本語）kill された ls-remote は否定の答えではない: 古い形式の .git/remotes/<name> ファイルが、削除した
    // 名前をまだ解決し得るので、読み取りは kill を（stdout 除去済みで）表に出すべきで、認定してはならない。
    queue(
      ...removed(),
      '.git\n', // rev-parse probe （rev-parse プローブ）
      NONE, // listing read （一覧の読み取り）
      NONE, // all-scope section verify （全スコープのセクション検証）
      killedDumpError(), // ls-remote --get-url （ここで kill）
    );
    const { err, spawned } = await remove('origin');
    expectStrippedKill(err);
    expect(spawned).toHaveLength(10);
  });

  it('fails the removal verification closed on a killed scope read', async () => {
    // pointing-branches snapshot ok → remove ok → probe ok → repo-scope
    // re-read lists nothing → the all-scope verification read is killed:
    // reject, never certify, and never leak the partial dump.
    // （日本語）ブランチのスナップショット成功 → 削除成功 → プローブ成功 → リポジトリスコープの再読み取りは何も
    // 無い → 全スコープ検証の読み取りが kill される: reject し、決して認定せず、部分ダンプも漏らさない。
    queue(
      ...removed(),
      '.git\n', // rev-parse probe （rev-parse プローブ）
      NONE, // listing read （一覧の読み取り）
      killedDumpError(), // all-scope verification （全スコープ検証（kill））
    );
    const { err, spawned } = await remove('origin');
    expectStrippedKill(err, DIAG);
    // The exact call count pins the sequencing: an added or removed read
    // must not silently retarget the kill.
    // （日本語）呼び出し回数を厳密に固定して順序を縛る: 読み取りが増減しても、kill の当たる場所が黙って
    // 変わってしまわないようにするため。
    expect(spawned).toHaveLength(9);
  });

  it('strips the dump from a killed pre-removal snapshot read', async () => {
    // The snapshot read precedes the mutation: a killed read must reject
    // stripped before `git remote remove` ever runs.
    // （日本語）スナップショット読み取りは変更より前: kill されたら `git remote remove` が走る前に、stdout を除去して reject する。
    queue(NONE_ORIGIN, ...PROBES, killedDumpError()); // snapshot read （スナップショット読み取り）
    const { err, spawned } = await remove('origin');
    expectStrippedKill(err, DIAG);
    expect(spawned).toHaveLength(5);
  });

  it('strips the dump from a killed origin pre-flight read before rm runs', async () => {
    // The include-origin pre-flight is the FIRST read of a removal: a
    // killed dump must reject stripped, and `git remote remove` must
    // never run on a blind answer.
    // （日本語）include 元を確認する事前チェックは削除の「最初の」読み取り: kill されたダンプは除去して reject し、
    // 見えていない答えのまま `git remote remove` を実行してはならない。
    queue(killedDumpError());
    const { err, spawned } = await remove('origin');
    expectStrippedKill(err, DIAG);
    expect(spawned).toHaveLength(1);
  });

  it('strips the dump from a killed branch-key read after removal', async () => {
    // snapshot finds one pointing branch → remove ok → probe ok →
    // listing empty → all-scope verification empty → tracking-refs read
    // empty → re-verify empty → the branch-key sweep read is killed
    // mid-dump: reject stripped, never certify past the guard.
    // （日本語）スナップショットで指しているブランチが 1 つ → 削除成功 → プローブ成功 → 一覧は空 → 全スコープ検証も空
    // → 追跡 ref の読み取りも空 → 再検証も空 → ブランチキー掃除の読み取りがダンプ途中で kill: 除去して reject し、
    // このガードを越えて認定しない。
    queue(
      ...removed({
        snapshot: 'worktree\u0000branch.feat.remote\norigin\u0000',
      }),
      '', // restore: local remote read (absent) （復元: local の remote 読み取り（無し））
      '', // restore: local pushremote read (absent) （復元: local の pushremote 読み取り（無し））
      ...LISTED_GONE,
      ...noRefs(), // tracking-refs read （追跡 ref の読み取り）
      ...noRefs(), // tracking-refs re-verify （追跡 ref の再検証）
      killedDumpError(), // branch-key sweep read （ブランチキー掃除の読み取り（kill））
    );
    const { err, spawned } = await remove('origin');
    expectStrippedKill(err, DIAG);
    expect(spawned).toHaveLength(19);
  });

  it('strips the dump from a killed upstream-survivor read after cleanup', async () => {
    // snapshot (no branch keys) → remove ok → probe ok → listing empty →
    // all-scope verification empty → tracking-refs read empty → re-verify empty
    // → worktree sweep read → worktree re-verify → the upstream-survivor read
    // is killed mid-dump: reject stripped, never certify past the guard.
    // （日本語）スナップショット（ブランチキー無し）→ 削除成功 → プローブ成功 → 一覧は空 → 全スコープ検証も空 →
    // 追跡 ref 読み取りも空 → 再検証も空 → worktree 掃除の読み取り → その再検証 → upstream の生き残り読み取りが
    // ダンプ途中で kill: 除去して reject し、このガードを越えて認定しない。
    queue(
      ...throughSweep(),
      '', // worktree list --porcelain （ワークツリー一覧）
      killedDumpError(), // upstream-survivor read （upstream 生き残りの読み取り（kill））
    );
    const { err, spawned } = await remove('origin');
    expectStrippedKill(err, DIAG);
    expect(spawned).toHaveLength(20);
  });

  it('fails the listing closed on a killed promisor badge read', async () => {
    // A promisor-carrying section costs one extra read; a KILLED badge
    // read is not a negative answer — the listing must reject rather
    // than render the remote without the badge the remove confirm
    // relies on, and the partial dump must not leave the module.
    // （日本語）promisor を持つセクションは読み取りが 1 回増える。kill されたバッジ読み取りは否定の答えではない —
    // 削除確認ダイアログが頼るバッジ無しでリモートを表示するのではなく一覧ごと reject し、部分ダンプも
    // モジュールの外へ出さない。
    // 【補足】promisor = 部分クローン（partial clone）で不足オブジェクトを後から取りに行く先のリモート。
    // 削除すると以後の遅延 fetch が失敗するため、UI はバッジで警告する。
    const read = listing(
      'local\u0000remote.origin.url\nhttps://example.com/x.git\u0000local\u0000remote.origin.promisor\ntrue\u0000', // listing dump: one promisor-carrying section （一覧ダンプ: promisor を持つセクションが 1 つ）
      killedDumpError(), // the badge read （バッジの読み取り（kill））
    );
    expectStrippedKill(await settle(read), DIAG);
  });

  it('does not read exit 1 with output on stdout as a no-match', async () => {
    // The empty-stdout arm is the deciding one here: a genuine git
    // failure carrying ANY output must surface, never answer [] .
    // （日本語）ここで決め手になるのは「stdout が空」の条件: 何らかの出力を伴う本物の git の失敗は
    // 表に出すべきで、決して [] を返してはならない。
    const exit1 = gitError('exit 1', {
      stdout: 'unexpected output on stdout\n',
      code: 1,
    });
    await expect(listing(exit1)).rejects.toMatchObject({ code: 1 });
  });

  it('strips the dump from a killed read whose stderr is empty too', async () => {
    // The real timeout-kill shape has stderr: '' — the strip must still
    // leave nothing but the error itself (no dump, no diagnostics).
    // （日本語）実際のタイムアウト kill の形は stderr: '' — それでも除去後に残るのはエラー自体だけ
    // （ダンプも診断も無し）でなければならない。
    const kill = gitError('spawn git SIGTERM', {
      stdout: LEAK,
      code: null,
      signal: 'SIGTERM',
      killed: true,
    });
    expectStrippedKill(await settle(listing(kill)), '');
  });

  it('strips the dump from a killed tracking-refs read', async () => {
    // snapshot (no branch keys) → remove ok → probe ok → listing empty →
    // all-scope verification empty → the tracking-refs read is killed mid-dump:
    // reject stripped — "no refs" is not an answer a killed read may produce.
    // （日本語）スナップショット（ブランチキー無し）→ 削除成功 → プローブ成功 → 一覧は空 → 全スコープ検証も空 →
    // 追跡 ref の読み取りがダンプ途中で kill: 除去して reject — 「ref 無し」は kill された読み取りが出してよい答えではない。
    queue(
      ...removed(),
      ...LISTED_GONE,
      killedDumpError(), // tracking-refs read （追跡 ref の読み取り（kill））
      '', // remote list (spawned alongside the killed for-each-ref) （リモート一覧（kill された for-each-ref と並行して起動））
      '', // fetch refspec dests (spawned alongside the killed for-each-ref) （fetch refspec の宛先（同上、並行起動））
    );
    const { err, spawned } = await remove('origin');
    expectStrippedKill(err, DIAG);
    expect(spawned).toHaveLength(13);
  });

  it('strips the dump from a killed tracking-refs re-verification', async () => {
    // … tracking-refs read finds ONE ref → the delete runs → the
    // re-verify read is killed mid-dump: reject stripped, never certify
    // the phantom group as cleaned.
    // （日本語）… 追跡 ref の読み取りで ref が 1 つ見つかる → 削除が走る → 再検証の読み取りがダンプ途中で kill:
    // 除去して reject し、幻のグループを掃除済みと認定しない。
    queue(
      ...removed(),
      ...LISTED_GONE,
      'refs/remotes/origin/main\n', // refs read （ref の読み取り）
      '', // remote list (empty) （リモート一覧は空）
      noMatchError(), // fetch refspec dests (none) （fetch refspec の宛先なし）
      '', // update-ref -d （ref の削除）
      killedDumpError(), // re-verify for-each-ref （再検証の for-each-ref（kill））
      '', // remote list (spawned alongside the killed for-each-ref) （リモート一覧（並行起動））
      '', // fetch refspec dests (spawned alongside the killed for-each-ref) （fetch refspec の宛先（並行起動））
    );
    const { err, spawned } = await remove('origin');
    expectStrippedKill(err, DIAG);
    expect(spawned).toHaveLength(17);
  });
});
